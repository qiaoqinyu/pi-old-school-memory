import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getMeta, openMemoryDb, runInTransaction, setMeta, compactMemoryDb, prepareMemoryStatements } from "./db.ts";
import type { MemoryStatements } from "./db.ts";
import {
  getGitRefsFingerprint,
  readGitCommits,
  resolveProjectLocation,
} from "./git.ts";
import { findLegacyDatabases, importLegacyDatabases } from "./legacy.ts";
import { ingestNoteLogs, notesLogPath } from "./notes.ts";
import { ensureDatabaseIgnored, getPiSessionDir } from "./paths.ts";
import { parseSessionJsonlFile } from "./session-parser.ts";
import type {
  GitCommitRecord,
  ParsedSessionEntry,
  ParsedSessionFile,
  ProjectLocation,
  SyncStats,
} from "./types.ts";

export interface SyncOptions {
  cwd: string;
  agentDir?: string;
  /** Additional session directories to scan (e.g., current sessionManager.getSessionDir()) */
  extraSessionDirs?: Array<{ cwd: string; sessionDir: string }>;
  force?: boolean;
  syncGit?: boolean;
  maxGitCommits?: number;
}

function listJsonlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(dir, name))
      .sort();
  } catch {
    return [];
  }
}

interface SessionWriteContext {
  sessionId: string;
  startedAt: string | null;
}

function writeSessionRow(
  stmts: MemoryStatements,
  parsed: ParsedSessionFile,
  effectiveBranch: string | null,
  mtimeMs: number,
  fileSize: number,
  syncedAt: string,
): void {
  stmts.upsertSession.run(
    parsed.sessionId,
    parsed.cwd,
    parsed.filePath,
    effectiveBranch,
    parsed.sessionName,
    parsed.parentSession,
    parsed.startedAt,
    parsed.endedAt,
    parsed.entryCount,
    parsed.turnCount,
    parsed.branchCount,
    parsed.firstUserMsg,
    JSON.stringify(parsed.touchedFiles),
    mtimeMs,
    fileSize,
    syncedAt,
  );
}

function writeEntry(
  stmts: MemoryStatements,
  ctx: SessionWriteContext,
  entry: ParsedSessionEntry,
): void {
  stmts.insertEntry.run(
    ctx.sessionId,
    entry.seq,
    entry.entryId,
    entry.parentId,
    entry.entryType,
    entry.role,
    entry.timestamp,
    entry.isActiveBranch ? 1 : 0,
    entry.textContent,
    entry.thinkingContent,
    entry.toolName,
    JSON.stringify(entry.targetFiles),
    entry.isError ? 1 : 0,
    entry.errorSummary,
    entry.model,
    entry.rawJson,
  );

  const activeFlag = entry.isActiveBranch ? "1" : "0";
  const ts = entry.timestamp ?? ctx.startedAt ?? "";

  // High-signal dialogue FTS (user / assistant / custom_message)
  if (
    entry.textContent.trim().length > 0 &&
    (entry.role === "user" ||
      entry.role === "assistant" ||
      entry.role === "custom")
  ) {
    stmts.insertFts.run(
      `entry:${ctx.sessionId}:${entry.entryId}`,
      "dialogue",
      ctx.sessionId,
      entry.entryId,
      ts,
      activeFlag,
      entry.role ?? "",
      entry.textContent,
    );
  }

  // Thinking blocks indexed under separate 'thinking' scope
  if (entry.thinkingContent.trim().length > 0) {
    stmts.insertFts.run(
      `thinking:${ctx.sessionId}:${entry.entryId}`,
      "thinking",
      ctx.sessionId,
      entry.entryId,
      ts,
      activeFlag,
      "thinking",
      entry.thinkingContent,
    );
  }

  // Tool calls (names + touched files + errors only — no noisy raw stdout)
  if (entry.toolName || entry.targetFiles.length > 0 || entry.errorSummary) {
    const toolBody = [
      entry.toolName ? `tools: ${entry.toolName}` : "",
      entry.targetFiles.length > 0
        ? `files: ${entry.targetFiles.join(" ")}`
        : "",
      entry.errorSummary ? `error: ${entry.errorSummary}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    if (toolBody) {
      stmts.insertFts.run(
        `tool:${ctx.sessionId}:${entry.entryId}`,
        "tool",
        ctx.sessionId,
        entry.entryId,
        ts,
        activeFlag,
        entry.toolName ?? "tool",
        toolBody,
      );
    }
  }
}

// SQLite caps bound parameters per statement; a large /tree switch or a session
// with many milestones must not exceed it.
const MAX_IN_LIST = 500;

function forEachChunk<T>(items: T[], fn: (chunk: T[]) => void): void {
  for (let i = 0; i < items.length; i += MAX_IN_LIST) {
    fn(items.slice(i, i + MAX_IN_LIST));
  }
}

interface ExistingSessionInfo {
  sessionId: string;
  gitBranch: string | null;
  entryCount: number;
  mtimeMs: number;
  fileSize: number;
}

const SESSION_BATCH_SIZE = 20;

/**
 * Raw line stored at `seq`. Comparing the whole line rather than the entry id also
 * catches rewritten legacy logs, whose synthetic `seq_N` ids match regardless of
 * content.
 */
function storedRawJson(
  stmts: MemoryStatements,
  sessionId: string,
  seq: number,
): string | null {
  const row = stmts.selectRawJsonAtSeq.get(sessionId, seq) as
    | { raw_json: string }
    | undefined;
  return row?.raw_json ?? null;
}

/**
 * Flip `is_active_branch` on entries whose branch membership changed. A normal
 * append moves the active leaf, so this touches one entry; a /tree switch can
 * move a whole chain.
 */
function applyActiveFlags(
  db: DatabaseSync,
  stmts: MemoryStatements,
  sessionId: string,
  entryIds: string[],
  active: boolean,
): void {
  if (entryIds.length === 0) return;

  for (const entryId of entryIds) {
    stmts.updateEntryActive.run(active ? 1 : 0, sessionId, entryId);
  }

  // FTS columns are unindexed, so one statement per chunk costs a single scan
  // instead of one scan per entry. Milestone documents share the entry_id of the
  // entry they annotate but always stay active, as a full rebuild writes them, so
  // only the per-entry scopes are touched.
  forEachChunk(entryIds, (chunk) => {
    db.prepare(
      `UPDATE memory_fts SET is_active_branch = ?
       WHERE session_id = ? AND scope IN ('dialogue', 'thinking', 'tool')
         AND entry_id IN (${chunk.map(() => "?").join(", ")})`,
    ).run(active ? "1" : "0", sessionId, ...chunk);
  });
}

function syncActiveFlags(
  db: DatabaseSync,
  stmts: MemoryStatements,
  parsed: ParsedSessionFile,
): void {
  const storedActive = new Set(
    (
      stmts.selectActiveEntryIds.all(parsed.sessionId) as Array<{
        entry_id: string;
      }>
    ).map((row) => row.entry_id),
  );
  const parsedActive = new Set(
    parsed.entries.filter((e) => e.isActiveBranch).map((e) => e.entryId),
  );

  applyActiveFlags(
    db,
    stmts,
    parsed.sessionId,
    Array.from(storedActive).filter((id) => !parsedActive.has(id)),
    false,
  );
  applyActiveFlags(
    db,
    stmts,
    parsed.sessionId,
    Array.from(parsedActive).filter((id) => !storedActive.has(id)),
    true,
  );
}

function writeSessionMilestones(
  stmts: MemoryStatements,
  parsed: ParsedSessionFile,
  effectiveBranch: string | null,
): void {
  for (const ms of parsed.milestones) {
    const msBranch = ms.gitBranch ?? effectiveBranch;
    stmts.upsertMilestone.run(
      ms.milestoneId,
      ms.kind,
      ms.timestamp,
      ms.sessionId,
      ms.entryId,
      msBranch,
      ms.commitSha,
      ms.title,
      ms.summary,
      JSON.stringify(ms.files),
    );

    stmts.insertFts.run(
      `milestone:${ms.milestoneId}`,
      ms.kind === "compaction" || ms.kind === "branch_summary"
        ? "summary"
        : "note",
      parsed.sessionId,
      ms.entryId ?? "",
      ms.timestamp,
      "1",
      ms.title,
      ms.summary,
    );
  }
}

function syncMilestones(
  db: DatabaseSync,
  stmts: MemoryStatements,
  parsed: ParsedSessionFile,
  effectiveBranch: string | null,
): void {
  // A relabel keeps the milestone id and changes only its text, so compare the
  // content as well as the ids.
  const signature = (id: string, entryId: string | null, title: string, summary: string) =>
    JSON.stringify([id, entryId, title, summary]);
  const stored = stmts.selectSessionMilestones.all(parsed.sessionId) as Array<{
    milestone_id: string;
    entry_id: string | null;
    title: string;
    summary: string;
  }>;
  const storedSignatures = new Set(
    stored.map((row) => signature(row.milestone_id, row.entry_id, row.title, row.summary)),
  );

  const unchanged =
    stored.length === parsed.milestones.length &&
    parsed.milestones.every((ms) =>
      storedSignatures.has(signature(ms.milestoneId, ms.entryId, ms.title, ms.summary)),
    );
  if (unchanged) return;

  if (stored.length > 0) {
    stmts.deleteMilestones.run(parsed.sessionId);
    const docIds = stored.map((row) => `milestone:${row.milestone_id}`);
    forEachChunk(docIds, (chunk) => {
      db.prepare(
        `DELETE FROM memory_fts WHERE doc_id IN (${chunk.map(() => "?").join(", ")})`,
      ).run(...chunk);
    });
  }

  writeSessionMilestones(stmts, parsed, effectiveBranch);
}

/**
 * Index one session. Session JSONL files are append-only, so when the stored rows
 * are a prefix of the freshly parsed entries only the new tail is written. A full
 * rewrite of a 2.85MB session measured ~220ms because it deletes and re-inserts
 * every row; appending costs roughly the parse plus a few inserts.
 */
function indexSessionIntoDb(
  db: DatabaseSync,
  stmts: MemoryStatements,
  parsed: ParsedSessionFile,
  existing: ExistingSessionInfo | undefined,
  gitBranch: string | null,
  mtimeMs: number,
  fileSize: number,
  syncedAt: string,
  alreadyCleared: boolean,
): void {
  // Preserve previously captured git branch on historical sessions
  const effectiveBranch = existing?.gitBranch ?? gitBranch;

  const ctx: SessionWriteContext = {
    sessionId: parsed.sessionId,
    startedAt: parsed.startedAt,
  };

  if (alreadyCleared) {
    writeSessionRow(stmts, parsed, effectiveBranch, mtimeMs, fileSize, syncedAt);
    for (const entry of parsed.entries) {
      writeEntry(stmts, ctx, entry);
    }
    writeSessionMilestones(stmts, parsed, effectiveBranch);
    return;
  }

  if (existing && existing.sessionId !== parsed.sessionId) {
    deleteSessionData(stmts, existing.sessionId);
  }

  const storedCount =
    existing?.sessionId === parsed.sessionId ? existing.entryCount : 0;
  const appendable =
    storedCount > 0 &&
    parsed.entryCount >= storedCount &&
    storedRawJson(stmts, parsed.sessionId, storedCount) ===
      parsed.entries[storedCount - 1]?.rawJson;

  if (!appendable) {
    deleteSessionData(stmts, parsed.sessionId);
    writeSessionRow(stmts, parsed, effectiveBranch, mtimeMs, fileSize, syncedAt);
    for (const entry of parsed.entries) {
      writeEntry(stmts, ctx, entry);
    }
  } else {
    // The parser skips a half-written trailing line, so stored entries are
    // complete and never need rewriting; only the new tail is written.
    writeSessionRow(stmts, parsed, effectiveBranch, mtimeMs, fileSize, syncedAt);
    for (let i = storedCount; i < parsed.entries.length; i++) {
      writeEntry(stmts, ctx, parsed.entries[i]!);
    }
    syncActiveFlags(db, stmts, parsed);
  }

  syncMilestones(db, stmts, parsed, effectiveBranch);
}

function deleteSessionData(stmts: MemoryStatements, sessionId: string): void {
  stmts.deleteEntries.run(sessionId);
  stmts.deleteMilestones.run(sessionId);
  stmts.deleteFts.run(sessionId);
  stmts.deleteSession.run(sessionId);
}

function indexGitCommitsIntoDb(
  db: DatabaseSync,
  stmts: MemoryStatements,
  commits: GitCommitRecord[],
  force: boolean,
): number {
  if (force) {
    // A forced sync rebuilds git rows from `git log`, which also applies format
    // changes to old rows and drops commits that were force-pushed away.
    db.exec("DELETE FROM git_commits;");
    db.exec("DELETE FROM milestones WHERE kind = 'git_commit';");
    db.exec("DELETE FROM memory_fts WHERE scope = 'git';");
  }

  const existingRefs = new Map<string, string>();
  if (!force) {
    for (const row of db
      .prepare("SELECT sha, refs FROM git_commits")
      .all() as Array<{ sha: string; refs: string }>) {
      existingRefs.set(row.sha, row.refs);
    }
  }

  let addedOrUpdated = 0;

  for (const commit of commits) {
    const prevRefs = existingRefs.get(commit.sha);
    if (prevRefs !== undefined) {
      if (prevRefs !== commit.refs) {
        stmts.updateGitCommitRefs.run(commit.refs, commit.sha);
        stmts.updateGitMilestoneBranch.run(commit.refs || null, `git:${commit.sha}`);
      }
      continue;
    }

    addedOrUpdated++;
    const filesJson = JSON.stringify(commit.files);
    stmts.upsertGitCommit.run(
      commit.sha,
      commit.shortSha,
      commit.timestamp,
      commit.author,
      commit.refs,
      commit.subject,
      commit.body,
      filesJson,
    );

    const summary = [
      commit.subject,
      commit.body,
      commit.files.length > 0 ? `Files: ${commit.files.slice(0, 30).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const milestoneId = `git:${commit.sha}`;
    stmts.upsertMilestone.run(
      milestoneId,
      "git_commit",
      commit.timestamp,
      null,
      null,
      commit.refs || null,
      commit.sha,
      `[${commit.shortSha}] ${commit.subject}`,
      summary,
      filesJson,
    );

    stmts.insertFts.run(
      milestoneId,
      "git",
      "",
      commit.shortSha,
      commit.timestamp,
      "1",
      `[${commit.shortSha}] ${commit.subject}`,
      summary,
    );
  }

  return addedOrUpdated;
}

function syncProjectMemoryOnDb(
  db: DatabaseSync,
  location: ProjectLocation,
  options: SyncOptions,
  start: number,
): SyncStats {
  const nowIso = new Date().toISOString();
  const stmts = prepareMemoryStatements(db);

  // 1. Register discovered worktrees + any explicit session dirs (skip write tx if unchanged)
  const existingWorktrees = new Map<
    string,
    { sessionDir: string; lastBranch: string | null }
  >();
  for (const row of db
    .prepare("SELECT cwd, session_dir, last_branch FROM worktrees")
    .all() as Array<{
    cwd: string;
    session_dir: string;
    last_branch: string | null;
  }>) {
    existingWorktrees.set(row.cwd, {
      sessionDir: row.session_dir,
      lastBranch: row.last_branch,
    });
  }

  const desiredWorktrees = new Map<
    string,
    { sessionDir: string; branch: string | null }
  >();
  for (const wtCwd of location.worktreeCwds) {
    const resolved = resolve(wtCwd);
    desiredWorktrees.set(resolved, {
      sessionDir: getPiSessionDir(wtCwd, options.agentDir),
      branch: resolved === location.cwd ? location.gitBranch : null,
    });
  }
  if (options.extraSessionDirs) {
    for (const extra of options.extraSessionDirs) {
      const resolved = resolve(extra.cwd);
      desiredWorktrees.set(resolved, {
        sessionDir: resolve(extra.sessionDir),
        branch: resolved === location.cwd ? location.gitBranch : null,
      });
    }
  }

  const worktreesToUpsert: Array<{
    cwd: string;
    sessionDir: string;
    branch: string | null;
  }> = [];
  for (const [cwd, desired] of desiredWorktrees) {
    const current = existingWorktrees.get(cwd);
    const branchChanged =
      desired.branch !== null && desired.branch !== current?.lastBranch;
    if (!current || current.sessionDir !== desired.sessionDir || branchChanged) {
      worktreesToUpsert.push({ cwd, ...desired });
    }
  }

  if (worktreesToUpsert.length > 0) {
    runInTransaction(db, () => {
      for (const wt of worktreesToUpsert) {
        stmts.upsertWorktree.run(wt.cwd, wt.sessionDir, wt.branch, nowIso);
      }
    });
  }

  // 2. Fold in pre-repository registrations and external agent notes in one pass.
  const legacyDbs = findLegacyDatabases(location);
  const legacyImport = importLegacyDatabases(db, location, legacyDbs);

  ingestNoteLogs(db, stmts, [
    notesLogPath(location.dbPath),
    ...legacyDbs.map(notesLogPath),
  ]);

  // 3. Scan all registered worktrees (including deleted worktrees whose Pi JSONL logs remain!)
  const watchedWorktrees = db
    .prepare("SELECT cwd, session_dir, last_branch FROM worktrees")
    .all() as Array<{
    cwd: string;
    session_dir: string;
    last_branch: string | null;
  }>;

  const existingSessions = new Map<string, ExistingSessionInfo>();
  for (const row of db
    .prepare(
      "SELECT session_id, file_path, git_branch, entry_count, file_mtime_ms, file_size FROM sessions",
    )
    .all() as Array<{
    session_id: string;
    file_path: string;
    git_branch: string | null;
    entry_count: number;
    file_mtime_ms: number;
    file_size: number;
  }>) {
    existingSessions.set(row.file_path, {
      sessionId: row.session_id,
      gitBranch: row.git_branch,
      entryCount: row.entry_count,
      mtimeMs: row.file_mtime_ms,
      fileSize: row.file_size,
    });
  }

  const force = options.force === true;
  if (force) {
    runInTransaction(db, () => {
      db.exec("DELETE FROM entries;");
      db.exec("DELETE FROM sessions;");
      db.exec("DELETE FROM milestones WHERE session_id IS NOT NULL;");
      db.exec(
        "DELETE FROM memory_fts WHERE scope IN ('dialogue', 'thinking', 'tool', 'summary') OR (scope = 'note' AND session_id != '');",
      );
    });
  }

  const seenFilePaths = new Set<string>();
  let sessionsSynced = 0;
  let sessionsSkipped = 0;
  let sessionsRemoved = 0;

  interface PendingSessionWrite {
    parsed: ParsedSessionFile;
    existing: ExistingSessionInfo | undefined;
    branchGuess: string | null;
    mtimeMs: number;
    fileSize: number;
  }

  const pendingWrites: PendingSessionWrite[] = [];
  const flushWrites = (): void => {
    if (pendingWrites.length === 0) return;
    runInTransaction(db, () => {
      for (const item of pendingWrites) {
        indexSessionIntoDb(
          db,
          stmts,
          item.parsed,
          item.existing,
          item.branchGuess,
          item.mtimeMs,
          item.fileSize,
          nowIso,
          force,
        );
      }
    });
    pendingWrites.length = 0;
  };

  const scannedDirs = new Set<string>();
  for (const wt of watchedWorktrees) {
    if (scannedDirs.has(wt.session_dir)) continue;
    scannedDirs.add(wt.session_dir);
    const files = listJsonlFiles(wt.session_dir);
    for (const filePath of files) {
      seenFilePaths.add(filePath);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }

      const prev = existingSessions.get(filePath);
      if (
        !force &&
        prev &&
        prev.mtimeMs === st.mtimeMs &&
        prev.fileSize === st.size
      ) {
        sessionsSkipped++;
        continue;
      }

      const branchGuess =
        resolve(wt.cwd) === location.cwd
          ? location.gitBranch
          : wt.last_branch;
      const parsed = parseSessionJsonlFile(filePath, wt.cwd, branchGuess);

      pendingWrites.push({
        parsed,
        existing: prev,
        branchGuess,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
      });
      sessionsSynced++;
      if (pendingWrites.length >= SESSION_BATCH_SIZE) {
        flushWrites();
      }
    }
  }
  flushWrites();

  // Remove sessions whose source JSONL file was deleted from disk
  const removedIds: string[] = [];
  for (const [filePath, info] of existingSessions.entries()) {
    if (!seenFilePaths.has(filePath) && !existsSync(filePath)) {
      removedIds.push(info.sessionId);
    }
  }
  sessionsRemoved = removedIds.length;
  if (!force && removedIds.length > 0) {
    runInTransaction(db, () => {
      for (const sessionId of removedIds) {
        deleteSessionData(stmts, sessionId);
      }
    });
  }

  // 4. Incrementally sync git commits when refs change
  let gitCommitsSynced = 0;
  if (options.syncGit !== false && location.isGitRepo) {
    const fingerprint = getGitRefsFingerprint(location.cwd);
    const prevFingerprint = getMeta(db, "git_refs_fingerprint");
    if (fingerprint && (force || fingerprint !== prevFingerprint)) {
      const commits = readGitCommits(
        location.cwd,
        options.maxGitCommits ?? 1000,
      );
      runInTransaction(db, () => {
        gitCommitsSynced = indexGitCommitsIntoDb(db, stmts, commits, force);
        setMeta(db, "git_refs_fingerprint", fingerprint);
      });
    }
  }

  // A forced re-index rewrites every row, which leaves superseded FTS segments
  // behind. Merge them and vacuum once, only on an explicit request.
  if (force) {
    compactMemoryDb(db);
  }

  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM sessions) AS total_sessions,
        (SELECT COUNT(*) FROM entries) AS total_entries,
        (SELECT COUNT(*) FROM milestones) AS total_milestones,
        (SELECT COUNT(*) FROM git_commits) AS total_git_commits`,
    )
    .get() as {
    total_sessions: number;
    total_entries: number;
    total_milestones: number;
    total_git_commits: number;
  };

  return {
    dbPath: location.dbPath,
    worktreesScanned: watchedWorktrees.length,
    sessionsSynced,
    sessionsSkipped,
    sessionsRemoved,
    gitCommitsSynced,
    legacyWorktreesImported: legacyImport?.registeredWorktrees ?? 0,
    legacyDatabases: legacyImport?.databases ?? [],
    totalSessions: counts.total_sessions,
    totalEntries: counts.total_entries,
    totalMilestones: counts.total_milestones,
    totalGitCommits: counts.total_git_commits,
    durationMs: Date.now() - start,
  };
}

export function withSyncedMemoryDb<T>(
  options: SyncOptions,
  fn: (db: DatabaseSync, location: ProjectLocation, stats: SyncStats) => T,
  preResolvedLocation?: ProjectLocation,
): T {
  const start = Date.now();
  const location = preResolvedLocation ?? resolveProjectLocation(options.cwd);
  // A fallback database sits inside the working tree, so keep it out of Git
  // before a `git init` can pick it up.
  if (!location.isGitRepo) {
    ensureDatabaseIgnored(location.dbPath);
  }

  const db = openMemoryDb(location.dbPath);
  try {
    const stats = syncProjectMemoryOnDb(db, location, options, start);
    return fn(db, location, stats);
  } finally {
    db.close();
  }
}

export function syncProjectMemory(
  options: SyncOptions,
  preResolvedLocation?: ProjectLocation,
): { location: ProjectLocation; stats: SyncStats } {
  return withSyncedMemoryDb(
    options,
    (_db, location, stats) => ({ location, stats }),
    preResolvedLocation,
  );
}
