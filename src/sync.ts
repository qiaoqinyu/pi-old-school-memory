import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  compactMemoryDb,
  deleteFtsByDocId,
  deleteFtsBySession,
  deleteFtsByWhere,
  getMeta,
  openMemoryDb,
  prepareMemoryStatements,
  reconcileSupersessions,
  runInTransaction,
  setMeta,
  upsertFtsDoc,
  type MemoryStatements,
} from "./db.ts";
import {
  getGitRefsFingerprint,
  readGitCommits,
  resolveProjectLocation,
} from "./git.ts";
import { findLegacyDatabases, importLegacyDatabases } from "./legacy.ts";
import { ingestNoteLogs, notesLogPath } from "./notes.ts";
import { ensureDatabaseIgnored, getPiSessionDir } from "./paths.ts";
import {
  computeActiveBranchState,
  firstLine,
  hashRawLine,
  parseSessionJsonlFile,
  parseSessionTail,
  readRawLineAtOffset,
  type ParsedTailResult,
} from "./session-parser.ts";
import {
  isNoteKind,
  type GitCommitRecord,
  type ParsedMilestone,
  type ParsedSessionEntry,
  type ParsedSessionFile,
  type ProjectLocation,
  type SyncStats,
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

function parseJsonStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

interface SessionWriteContext {
  sessionId: string;
  startedAt: string | null;
  gitBranch: string | null;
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
    parsed.syncedByteOffset,
    parsed.firstEntryHash ?? "",
    parsed.lastEntryHash ?? "",
    syncedAt,
  );
}

function writeEntry(
  stmts: MemoryStatements,
  ctx: SessionWriteContext,
  entry: ParsedSessionEntry,
): void {
  const filesJson = JSON.stringify(entry.targetFiles);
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
    filesJson,
    entry.isError ? 1 : 0,
    entry.errorSummary,
    entry.model,
    entry.byteOffset,
    entry.byteLength,
    entry.lineHash,
  );

  const ts = entry.timestamp ?? ctx.startedAt ?? "";

  // High-signal dialogue FTS (user / assistant / custom_message)
  if (
    entry.textContent.trim().length > 0 &&
    (entry.role === "user" ||
      entry.role === "assistant" ||
      entry.role === "custom")
  ) {
    upsertFtsDoc(stmts, {
      docId: `entry:${ctx.sessionId}:${entry.entryId}`,
      scope: "dialogue",
      sessionId: ctx.sessionId,
      entryId: entry.entryId,
      seq: entry.seq,
      role: entry.role,
      gitBranch: ctx.gitBranch,
      timestamp: ts,
      isActiveBranch: entry.isActiveBranch,
      filesJson,
      title: entry.role ?? "",
      body: entry.textContent,
    });
  }

  // Thinking blocks indexed under separate 'thinking' scope
  if (entry.thinkingContent.trim().length > 0) {
    upsertFtsDoc(stmts, {
      docId: `thinking:${ctx.sessionId}:${entry.entryId}`,
      scope: "thinking",
      sessionId: ctx.sessionId,
      entryId: entry.entryId,
      seq: entry.seq,
      role: entry.role,
      gitBranch: ctx.gitBranch,
      timestamp: ts,
      isActiveBranch: entry.isActiveBranch,
      filesJson,
      title: "thinking",
      body: entry.thinkingContent,
    });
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
      upsertFtsDoc(stmts, {
        docId: `tool:${ctx.sessionId}:${entry.entryId}`,
        scope: "tool",
        sessionId: ctx.sessionId,
        entryId: entry.entryId,
        seq: entry.seq,
        role: entry.role,
        gitBranch: ctx.gitBranch,
        timestamp: ts,
        isActiveBranch: entry.isActiveBranch,
        filesJson,
        title: entry.toolName ?? "tool",
        body: toolBody,
      });
    }
  }
}

function writeMilestone(
  stmts: MemoryStatements,
  ms: ParsedMilestone,
  sessionId: string,
  effectiveBranch: string | null,
  seqByEntryId?: ReadonlyMap<string, number>,
): void {
  const msBranch = ms.gitBranch ?? effectiveBranch;
  const filesJson = JSON.stringify(ms.files);
  const status = ms.status ?? "active";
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
    filesJson,
    status,
    ms.supersedesId ?? null,
  );

  upsertFtsDoc(stmts, {
    docId: `milestone:${ms.milestoneId}`,
    scope:
      ms.kind === "compaction" || ms.kind === "branch_summary"
        ? "summary"
        : "note",
    sessionId,
    entryId: ms.entryId ?? "",
    seq: ms.entryId ? (seqByEntryId?.get(ms.entryId) ?? null) : null,
    role: ms.kind,
    gitBranch: msBranch,
    timestamp: ms.timestamp,
    isActiveBranch: true,
    filesJson,
    title: ms.title,
    body: ms.summary,
    status,
  });
}

/**
 * When a flushed session note arrives, remove any obsolete `pin:standalone:...`
 * fallback row (`session_id IS NULL`) matching `(kind, summary)` so notes pinned
 * before a sessionId existed never duplicate once flushed.
 */
function removeObsoleteStandalonePins(
  stmts: MemoryStatements,
  milestones: ReadonlyArray<ParsedMilestone>,
): void {
  for (const ms of milestones) {
    if (!isNoteKind(ms.kind)) continue;
    const standalonePins = stmts.selectStandalonePinMilestones.all(
      ms.kind,
      ms.summary,
    ) as Array<{ milestone_id: string }>;
    for (const pin of standalonePins) {
      stmts.deleteMilestoneById.run(pin.milestone_id);
      deleteFtsByDocId(stmts, `milestone:${pin.milestone_id}`);
    }
  }
}

// SQLite caps bound parameters per statement; a large /tree switch must not exceed it.
const MAX_IN_LIST = 500;

function forEachChunk<T>(items: T[], fn: (chunk: T[]) => void): void {
  for (let i = 0; i < items.length; i += MAX_IN_LIST) {
    fn(items.slice(i, i + MAX_IN_LIST));
  }
}

interface ExistingSessionInfo {
  sessionId: string;
  gitBranch: string | null;
  sessionName: string | null;
  startedAt: string | null;
  endedAt: string | null;
  entryCount: number;
  turnCount: number;
  branchCount: number;
  firstUserMsg: string | null;
  touchedFilesJson: string;
  mtimeMs: number;
  fileSize: number;
  syncedByteOffset: number;
  firstEntryHash: string;
  lastEntryHash: string;
}

interface EntryLocatorRow {
  entry_id: string;
  byte_offset: number;
  byte_length: number;
  line_hash: string;
  is_active_branch: number;
}

const SESSION_BATCH_SIZE = 20;

/**
 * Verifies head (`seq = 1`) and tail (`seq = prev.entryCount`) entry hashes at
 * their recorded byte offsets so an append-only tail sync never trusts a
 * rewritten or truncated file.
 */
function verifyTailSyncEligibility(
  stmts: MemoryStatements,
  filePath: string,
  prev: ExistingSessionInfo,
  fileSize: number,
): EntryLocatorRow | null {
  if (
    prev.entryCount <= 0 ||
    prev.syncedByteOffset <= 0 ||
    fileSize <= prev.syncedByteOffset
  ) {
    return null;
  }

  const headLoc = stmts.selectEntryLocatorAtSeq.get(prev.sessionId, 1) as
    | EntryLocatorRow
    | undefined;
  if (!headLoc) return null;

  const tailLoc =
    prev.entryCount === 1
      ? headLoc
      : (stmts.selectEntryLocatorAtSeq.get(prev.sessionId, prev.entryCount) as
          | EntryLocatorRow
          | undefined);
  if (!tailLoc) return null;

  if (tailLoc.byte_offset + tailLoc.byte_length > prev.syncedByteOffset) {
    return null;
  }

  const headRaw = readRawLineAtOffset(
    filePath,
    headLoc.byte_offset,
    headLoc.byte_length,
  );
  if (headRaw === null) return null;
  const headHash = hashRawLine(headRaw.trim());
  if (
    headHash !== headLoc.line_hash ||
    (prev.firstEntryHash && headHash !== prev.firstEntryHash)
  ) {
    return null;
  }

  if (prev.entryCount > 1) {
    const tailRaw = readRawLineAtOffset(
      filePath,
      tailLoc.byte_offset,
      tailLoc.byte_length,
    );
    if (tailRaw === null) return null;
    const tailHash = hashRawLine(tailRaw.trim());
    if (
      tailHash !== tailLoc.line_hash ||
      (prev.lastEntryHash && tailHash !== prev.lastEntryHash)
    ) {
      return null;
    }
  }

  return tailLoc;
}

/**
 * Flip `is_active_branch` on entries whose branch membership changed.
 * Updates `entries` and `fts_docs` (indexed on `(session_id, entry_id)`) without
 * touching `memory_fts`. Milestone docs keep `is_active_branch = 1`.
 */
function applyActiveFlags(
  db: DatabaseSync,
  stmts: MemoryStatements,
  sessionId: string,
  entryIds: string[],
  active: boolean,
): void {
  if (entryIds.length === 0) return;

  const flag = active ? 1 : 0;
  for (const entryId of entryIds) {
    stmts.updateEntryActive.run(flag, sessionId, entryId);
  }

  forEachChunk(entryIds, (chunk) => {
    db.prepare(
      `UPDATE fts_docs SET is_active_branch = ?
       WHERE session_id = ? AND scope IN ('dialogue', 'thinking', 'tool')
         AND entry_id IN (${chunk.map(() => "?").join(", ")})`,
    ).run(flag, sessionId, ...chunk);
  });
}

function applySessionTailIntoDb(
  db: DatabaseSync,
  stmts: MemoryStatements,
  prev: ExistingSessionInfo,
  tail: ParsedTailResult,
  tailLoc: EntryLocatorRow,
  mtimeMs: number,
  fileSize: number,
  syncedAt: string,
): void {
  const effectiveBranch = prev.gitBranch;
  const ctx: SessionWriteContext = {
    sessionId: prev.sessionId,
    startedAt: prev.startedAt,
    gitBranch: effectiveBranch,
  };

  let newBranchCount = prev.branchCount;

  if (tail.entries.length > 0) {
    // Fast path: every new entry chains linearly off the previous active leaf.
    let isLinear = tailLoc.is_active_branch === 1;
    if (isLinear) {
      let expectedParent = tailLoc.entry_id;
      for (const entry of tail.entries) {
        if (entry.parentId !== expectedParent) {
          isLinear = false;
          break;
        }
        expectedParent = entry.entryId;
      }
    }

    if (isLinear) {
      for (const entry of tail.entries) {
        entry.isActiveBranch = true;
        writeEntry(stmts, ctx, entry);
      }
    } else {
      const existingGraph = stmts.selectSessionEntryGraph.all(
        prev.sessionId,
      ) as Array<{
        entry_id: string;
        parent_id: string | null;
        entry_type: string;
        is_active_branch: number;
      }>;

      const allNodes = [
        ...existingGraph.map((row) => ({
          entryId: row.entry_id,
          parentId: row.parent_id,
          entryType: row.entry_type,
        })),
        ...tail.entries.map((entry) => ({
          entryId: entry.entryId,
          parentId: entry.parentId,
          entryType: entry.entryType,
        })),
      ];

      const { activeBranchIds, branchCount } =
        computeActiveBranchState(allNodes);
      newBranchCount = branchCount;

      for (const entry of tail.entries) {
        entry.isActiveBranch = activeBranchIds.has(entry.entryId);
        writeEntry(stmts, ctx, entry);
      }

      const toDeactivate: string[] = [];
      const toActivate: string[] = [];
      for (const row of existingGraph) {
        const shouldBeActive = activeBranchIds.has(row.entry_id);
        if (row.is_active_branch === 1 && !shouldBeActive) {
          toDeactivate.push(row.entry_id);
        } else if (row.is_active_branch === 0 && shouldBeActive) {
          toActivate.push(row.entry_id);
        }
      }
      applyActiveFlags(db, stmts, prev.sessionId, toDeactivate, false);
      applyActiveFlags(db, stmts, prev.sessionId, toActivate, true);
    }

    const seqByEntryId = new Map<string, number>();
    for (const entry of tail.entries) {
      seqByEntryId.set(entry.entryId, entry.seq);
    }

    // If a flushed custom note arrives for a session that had a temporary `pin:`
    // fallback row, remove obsolete `pin:` rows so notes never duplicate.
    if (tail.milestones.some((ms) => isNoteKind(ms.kind))) {
      const pins = stmts.selectPinMilestonesBySession.all(
        prev.sessionId,
      ) as Array<{ milestone_id: string }>;
      for (const pin of pins) {
        stmts.deleteMilestoneById.run(pin.milestone_id);
        deleteFtsByDocId(stmts, `milestone:${pin.milestone_id}`);
      }
      removeObsoleteStandalonePins(stmts, tail.milestones);
    }

    for (const ms of tail.milestones) {
      writeMilestone(stmts, ms, prev.sessionId, effectiveBranch, seqByEntryId);
    }

    for (const [targetId, info] of tail.labelUpdates.entries()) {
      const milestoneId = `label:${prev.sessionId}:${targetId}`;
      const docId = `milestone:${milestoneId}`;
      if (info.label === null) {
        stmts.deleteMilestoneById.run(milestoneId);
        deleteFtsByDocId(stmts, docId);
      } else {
        writeMilestone(
          stmts,
          {
            milestoneId,
            kind: "label",
            timestamp: info.timestamp,
            sessionId: prev.sessionId,
            entryId: targetId,
            gitBranch: effectiveBranch,
            commitSha: null,
            title: `[label] ${firstLine(info.label, 100)}`,
            summary: info.label,
            files: [],
          },
          prev.sessionId,
          effectiveBranch,
          seqByEntryId,
        );
      }
    }
  }

  let touchedFilesJson = prev.touchedFilesJson;
  if (tail.newTouchedFiles.length > 0) {
    const merged = Array.from(
      new Set([
        ...parseJsonStringArray(prev.touchedFilesJson),
        ...tail.newTouchedFiles,
      ]),
    ).slice(0, 200);
    touchedFilesJson = JSON.stringify(merged);
  }

  const nextEndedAt =
    tail.newEndedAt && (!prev.endedAt || tail.newEndedAt > prev.endedAt)
      ? tail.newEndedAt
      : prev.endedAt;

  stmts.updateSessionTail.run(
    tail.sessionName ?? prev.sessionName,
    nextEndedAt,
    prev.entryCount + tail.entries.length,
    prev.turnCount + tail.newTurnCount,
    newBranchCount,
    prev.firstUserMsg ?? tail.firstUserMsg,
    touchedFilesJson,
    mtimeMs,
    fileSize,
    tail.newSyncedByteOffset,
    tail.newLastEntryHash ?? prev.lastEntryHash,
    syncedAt,
    prev.sessionId,
  );
}

function indexFullSessionIntoDb(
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
    gitBranch: effectiveBranch,
  };

  if (!alreadyCleared) {
    if (existing && existing.sessionId !== parsed.sessionId) {
      deleteSessionData(stmts, existing.sessionId);
    }
    deleteSessionData(stmts, parsed.sessionId);
  }

  writeSessionRow(stmts, parsed, effectiveBranch, mtimeMs, fileSize, syncedAt);

  const seqByEntryId = new Map<string, number>();
  for (const entry of parsed.entries) {
    seqByEntryId.set(entry.entryId, entry.seq);
    writeEntry(stmts, ctx, entry);
  }

  removeObsoleteStandalonePins(stmts, parsed.milestones);

  for (const ms of parsed.milestones) {
    writeMilestone(stmts, ms, parsed.sessionId, effectiveBranch, seqByEntryId);
  }
}

function deleteSessionData(stmts: MemoryStatements, sessionId: string): void {
  stmts.deleteEntries.run(sessionId);
  stmts.deleteMilestones.run(sessionId);
  deleteFtsBySession(stmts, sessionId);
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
    deleteFtsByWhere(db, "scope = 'git'");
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
        const branchVal = commit.refs || null;
        stmts.updateGitCommitRefs.run(commit.refs, commit.sha);
        stmts.updateGitMilestoneBranch.run(branchVal, `git:${commit.sha}`);
        stmts.updateGitFtsBranch.run(branchVal, `git:${commit.sha}`);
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
      commit.files.length > 0
        ? `Files: ${commit.files.slice(0, 30).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    const milestoneId = `git:${commit.sha}`;
    const title = `[${commit.shortSha}] ${commit.subject}`;
    const gitBranch = commit.refs || null;

    stmts.upsertMilestone.run(
      milestoneId,
      "git_commit",
      commit.timestamp,
      null,
      null,
      gitBranch,
      commit.sha,
      title,
      summary,
      filesJson,
      "active",
      null,
    );

    upsertFtsDoc(stmts, {
      docId: milestoneId,
      scope: "git",
      sessionId: "",
      entryId: commit.shortSha,
      seq: null,
      role: "git_commit",
      gitBranch,
      timestamp: commit.timestamp,
      isActiveBranch: true,
      filesJson,
      title,
      body: summary,
    });
  }

  return addedOrUpdated;
}

type PendingSessionWrite =
  | {
      kind: "full";
      parsed: ParsedSessionFile;
      existing: ExistingSessionInfo | undefined;
      branchGuess: string | null;
      mtimeMs: number;
      fileSize: number;
    }
  | {
      kind: "tail";
      prev: ExistingSessionInfo;
      tail: ParsedTailResult;
      tailLoc: EntryLocatorRow;
      mtimeMs: number;
      fileSize: number;
    };

function syncProjectMemoryOnDb(
  db: DatabaseSync,
  location: ProjectLocation,
  options: SyncOptions,
  start: number,
): SyncStats {
  const nowIso = new Date().toISOString();
  const force = options.force === true;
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

  ingestNoteLogs(
    db,
    stmts,
    [notesLogPath(location.dbPath), ...legacyDbs.map(notesLogPath)],
    force,
  );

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
      `SELECT session_id, file_path, git_branch, session_name, started_at, ended_at,
              entry_count, turn_count, branch_count, first_user_msg, touched_files_json,
              file_mtime_ms, file_size, synced_byte_offset, first_entry_hash, last_entry_hash
       FROM sessions`,
    )
    .all() as Array<{
    session_id: string;
    file_path: string;
    git_branch: string | null;
    session_name: string | null;
    started_at: string | null;
    ended_at: string | null;
    entry_count: number;
    turn_count: number;
    branch_count: number;
    first_user_msg: string | null;
    touched_files_json: string;
    file_mtime_ms: number;
    file_size: number;
    synced_byte_offset: number;
    first_entry_hash: string;
    last_entry_hash: string;
  }>) {
    existingSessions.set(row.file_path, {
      sessionId: row.session_id,
      gitBranch: row.git_branch,
      sessionName: row.session_name,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      entryCount: row.entry_count,
      turnCount: row.turn_count,
      branchCount: row.branch_count,
      firstUserMsg: row.first_user_msg,
      touchedFilesJson: row.touched_files_json,
      mtimeMs: row.file_mtime_ms,
      fileSize: row.file_size,
      syncedByteOffset: row.synced_byte_offset,
      firstEntryHash: row.first_entry_hash,
      lastEntryHash: row.last_entry_hash,
    });
  }

  if (force) {
    runInTransaction(db, () => {
      db.exec("DELETE FROM entries;");
      db.exec("DELETE FROM sessions;");
      db.exec("DELETE FROM milestones WHERE session_id IS NOT NULL;");
      deleteFtsByWhere(
        db,
        "scope IN ('dialogue', 'thinking', 'tool', 'summary') OR (scope = 'note' AND session_id != '')",
      );
    });
  }

  const seenFilePaths = new Set<string>();
  let sessionsSynced = 0;
  let sessionsSkipped = 0;
  let sessionsRemoved = 0;

  const pendingWrites: PendingSessionWrite[] = [];
  const flushWrites = (): void => {
    if (pendingWrites.length === 0) return;
    runInTransaction(db, () => {
      for (const item of pendingWrites) {
        if (item.kind === "tail") {
          applySessionTailIntoDb(
            db,
            stmts,
            item.prev,
            item.tail,
            item.tailLoc,
            item.mtimeMs,
            item.fileSize,
            nowIso,
          );
        } else {
          indexFullSessionIntoDb(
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

      const tailLoc =
        !force && prev
          ? verifyTailSyncEligibility(stmts, filePath, prev, st.size)
          : null;

      if (tailLoc && prev) {
        const tail = parseSessionTail({
          filePath,
          startByteOffset: prev.syncedByteOffset,
          startSeq: prev.entryCount + 1,
          prevLegacyId: tailLoc.entry_id,
          sessionId: prev.sessionId,
          cwd: wt.cwd,
          gitBranch: prev.gitBranch ?? branchGuess,
        });
        pendingWrites.push({
          kind: "tail",
          prev,
          tail,
          tailLoc,
          mtimeMs: st.mtimeMs,
          fileSize: st.size,
        });
      } else {
        const parsed = parseSessionJsonlFile(filePath, wt.cwd, branchGuess);
        pendingWrites.push({
          kind: "full",
          parsed,
          existing: prev,
          branchGuess,
          mtimeMs: st.mtimeMs,
          fileSize: st.size,
        });
      }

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

  // Reconcile note supersession across sessions and external note logs.
  // Only opens a write transaction when rows actually need flipping.
  reconcileSupersessions(db);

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
