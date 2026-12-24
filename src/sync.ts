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
import {
  discoverAgySessions,
  discoverCodexSessions,
  parseAgyTranscriptFile,
  parseCodexRolloutFile,
  resolveAgyDir,
  resolveCodexDir,
} from "./adapters/index.ts";
import type { ExternalDiscoveryResult } from "./adapters/types.ts";
import { findLegacyDatabases, importLegacyDatabases } from "./legacy.ts";
import {
  ingestNoteLogs,
  notesLogPath,
  readNoteLogDeclaredStatuses,
} from "./notes.ts";
import { ensureDatabaseIgnored, getPiSessionDir } from "./paths.ts";
import {
  computeActiveBranchState,
  firstLine,
  hashRawLine,
  MEMORY_NOTE_CUSTOM_TYPE,
  parseSessionJsonlFile,
  parseSessionTail,
  readRawLineAtOffset,
  type ParsedTailResult,
} from "./session-parser.ts";
import {
  isNoteKind,
  isNoteStatus,
  type GitCommitRecord,
  type NoteStatus,
  type ParsedMilestone,
  type ParsedSessionEntry,
  type ParsedSessionFile,
  type ProjectLocation,
  type SessionSource,
  type SyncStats,
  type ExternalSourceSyncSummary,
} from "./types.ts";

export interface SyncOptions {
  cwd: string;
  agentDir?: string;
  agyDir?: string | null;
  codexDir?: string | null;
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
    parsed.source ?? "pi",
    parsed.isSubagent ? 1 : 0,
  );
}

function writeEntry(
  stmts: MemoryStatements,
  ctx: SessionWriteContext,
  entry: ParsedSessionEntry,
): void {
  const filesJson = JSON.stringify(entry.targetFiles);
  const isSubstantiveUser =
    entry.isSubstantiveUser ??
    (entry.role === "user" && entry.textContent.trim().length > 0);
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
    isSubstantiveUser ? 1 : 0,
  );

  const ts = entry.timestamp ?? ctx.startedAt ?? "";

  // High-signal dialogue FTS (user / assistant / custom_message)
  if (
    !entry.skipDialogueFts &&
    entry.textContent.trim().length > 0 &&
    !(entry.role === "user" && !isSubstantiveUser) &&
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

interface PendingPinNote {
  note: ParsedMilestone;
  sessionId: string | null;
}

interface SupersessionContext {
  affectedTargets: Set<string>;
  supersedesAliases: Map<string, string>;
  /** L2-derived stable pinId -> real entry milestone id cache. */
  pinIdMap: Map<string, string>;
  /** Legacy/no-pinId notes eligible for one-to-one provisional pin cleanup. */
  pendingPinNotes: PendingPinNote[];
}

const PIN_ID_MAP_META_KEY = "pin_id_map";

function newSupersessionContext(): SupersessionContext {
  return {
    affectedTargets: new Set(),
    supersedesAliases: new Map(),
    pinIdMap: new Map(),
    pendingPinNotes: [],
  };
}

function parsePinIdMap(raw: string | null): Map<string, string> {
  const result = new Map<string, string>();
  if (!raw) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    for (const [pinId, targetId] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        typeof pinId === "string" &&
        pinId &&
        typeof targetId === "string" &&
        targetId
      ) {
        result.set(pinId, targetId);
      }
    }
  } catch {
    // Corrupt cache is ignored; it is rebuilt from L2 notes.
  }
  return result;
}

function loadPinIdMapIntoContext(
  db: DatabaseSync,
  ctx: SupersessionContext,
): void {
  const loaded = parsePinIdMap(getMeta(db, PIN_ID_MAP_META_KEY));
  for (const [pinId, targetId] of loaded) {
    ctx.pinIdMap.set(pinId, targetId);
    ctx.supersedesAliases.set(pinId, targetId);
  }
}

function registerPinIdentities(
  ctx: SupersessionContext,
  milestones: ReadonlyArray<ParsedMilestone>,
): void {
  for (const ms of milestones) {
    const pinId =
      typeof ms.pinId === "string" && ms.pinId.trim() ? ms.pinId.trim() : null;
    if (!pinId) continue;
    if (ctx.pinIdMap.get(pinId) === ms.milestoneId) continue;
    ctx.pinIdMap.set(pinId, ms.milestoneId);
    ctx.supersedesAliases.set(pinId, ms.milestoneId);
  }
}

function removePinMappingsForTargets(
  ctx: SupersessionContext,
  targetIds: ReadonlySet<string>,
): void {
  if (targetIds.size === 0) return;
  for (const [pinId, targetId] of Array.from(ctx.pinIdMap.entries())) {
    if (!targetIds.has(targetId)) continue;
    ctx.pinIdMap.delete(pinId);
    ctx.supersedesAliases.delete(pinId);
  }
}

function resolveSupersedesAlias(
  ctx: SupersessionContext | undefined,
  id: string | null | undefined,
): string | null {
  if (!id) return null;
  if (!ctx) return id;
  let current = id;
  const seen = new Set<string>();
  while (ctx.supersedesAliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = ctx.supersedesAliases.get(current)!;
  }
  return current || null;
}

function addAffectedTarget(
  ctx: SupersessionContext,
  target: string | null | undefined,
): void {
  const resolved = resolveSupersedesAlias(ctx, target);
  if (resolved) ctx.affectedTargets.add(resolved);
}

function removeMilestoneAndFts(
  stmts: MemoryStatements,
  milestoneId: string,
): void {
  deleteFtsByDocId(stmts, `milestone:${milestoneId}`);
  stmts.deleteMilestoneById.run(milestoneId);
}

function collectSessionSupersedesTargets(
  stmts: MemoryStatements,
  ctx: SupersessionContext,
  sessionId: string,
  includeProvisionalPins = false,
): void {
  for (const row of stmts.selectSessionSupersedesTargets.all(sessionId) as Array<{
    supersedes_id: string | null;
  }>) {
    addAffectedTarget(ctx, row.supersedes_id);
  }
  if (includeProvisionalPins) {
    for (const pin of stmts.selectProvisionalSessionPins.all(
      sessionId,
    ) as unknown as ProvisionalPinRow[]) {
      addAffectedTarget(ctx, pin.supersedes_id);
    }
  }
}

interface ProvisionalPinRow {
  milestone_id: string;
  kind: string;
  timestamp: string;
  session_id: string | null;
  entry_id: string | null;
  git_branch: string | null;
  commit_sha: string | null;
  title: string;
  summary: string;
  files_json: string;
  status: string;
  supersedes_id: string | null;
}

function pinTargetMatches(ms: ParsedMilestone, pin: ProvisionalPinRow): boolean {
  const pinEntry =
    typeof pin.entry_id === "string" && pin.entry_id.trim()
      ? pin.entry_id
      : null;
  const msEntry =
    typeof ms.entryId === "string" && ms.entryId.trim() ? ms.entryId : null;
  if (pinEntry !== null) {
    if (msEntry === null || pinEntry !== msEntry) return false;
  }
  return true;
}

function queueLegacyPinNote(
  ctx: SupersessionContext,
  note: ParsedMilestone,
  sessionId: string | null,
): void {
  if (!isNoteKind(note.kind)) return;
  const pinId =
    typeof note.pinId === "string" && note.pinId.trim() ? note.pinId.trim() : null;
  if (pinId) {
    // Stable L2 pin identity is handled exactly through the pinId map; never
    // fall back to fuzzy same-text consumption for these notes.
    registerPinIdentities(ctx, [note]);
    return;
  }
  ctx.pendingPinNotes.push({ note, sessionId });
}

function processPinIdentitiesAndReconcile(
  db: DatabaseSync,
  stmts: MemoryStatements,
  ctx: SupersessionContext,
  notesLogPaths: string[],
): void {
  runInTransaction(db, () => {
    const existingMilestones = new Set(
      (
        db
          .prepare("SELECT milestone_id FROM milestones")
          .all() as Array<{ milestone_id: string }>
      ).map((row) => row.milestone_id),
    );
    for (const [pinId, targetId] of Array.from(ctx.pinIdMap.entries())) {
      if (!existingMilestones.has(targetId)) {
        ctx.pinIdMap.delete(pinId);
        ctx.supersedesAliases.delete(pinId);
      } else {
        ctx.supersedesAliases.set(pinId, targetId);
      }
    }

    const referencedPinIds = new Set<string>();
    for (const row of db
      .prepare(
        "SELECT DISTINCT supersedes_id FROM milestones WHERE supersedes_id IS NOT NULL AND supersedes_id != '' AND supersedes_id LIKE 'pin:%'",
      )
      .all() as Array<{ supersedes_id: string }>) {
      referencedPinIds.add(row.supersedes_id);
    }

    const pinRows = db
      .prepare(
        `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch,
                commit_sha, title, summary, files_json, status, supersedes_id
         FROM milestones
         WHERE milestone_id LIKE 'pin:%'
         ORDER BY timestamp ASC, milestone_id ASC`,
      )
      .all() as unknown as ProvisionalPinRow[];

    // A provisional pin whose exact ID is carried by an L2 note is proven to be
    // the same identity; remove it in favor of the real entry milestone.
    const remainingPins: ProvisionalPinRow[] = [];
    for (const pin of pinRows) {
      if (ctx.pinIdMap.has(pin.milestone_id)) {
        addAffectedTarget(ctx, pin.supersedes_id);
        removeMilestoneAndFts(stmts, pin.milestone_id);
      } else {
        remainingPins.push(pin);
      }
    }

    const isProtectedLegacyPin = (pin: ProvisionalPinRow): boolean =>
      pin.milestone_id.startsWith("pin:") &&
      referencedPinIds.has(pin.milestone_id) &&
      !ctx.pinIdMap.has(pin.milestone_id);

    for (const { note, sessionId } of ctx.pendingPinNotes) {
      if (note.pinId) continue;
      const sessionIndices: number[] = [];
      const standaloneIndices: number[] = [];
      for (let i = 0; i < remainingPins.length; i++) {
        const pin = remainingPins[i]!;
        if (pin.kind !== note.kind || pin.summary !== note.summary) continue;
        if (!pinTargetMatches(note, pin)) continue;
        if (pin.session_id === null) {
          standaloneIndices.push(i);
        } else if (sessionId !== null && pin.session_id === sessionId) {
          sessionIndices.push(i);
        }
      }

      // A note may consume at most one source pool. Prefer the explicit
      // session pool over standalone fallback candidates.
      const rawPool = sessionIndices.length > 0 ? sessionIndices : standaloneIndices;
      const available = rawPool.filter(
        (idx) => !isProtectedLegacyPin(remainingPins[idx]!),
      );
      if (available.length === 0) continue;
      const exactEntry = (pin: ProvisionalPinRow): boolean => {
        const pinEntry =
          typeof pin.entry_id === "string" && pin.entry_id.trim()
            ? pin.entry_id.trim()
            : null;
        const noteEntry =
          typeof note.entryId === "string" && note.entryId.trim()
            ? note.entryId.trim()
            : null;
        return pinEntry !== null && noteEntry !== null && pinEntry === noteEntry;
      };
      available.sort((a, b) => {
        const pa = remainingPins[a]!;
        const pb = remainingPins[b]!;
        const ea = exactEntry(pa) ? 0 : 1;
        const eb = exactEntry(pb) ? 0 : 1;
        if (ea !== eb) return ea - eb;
        return (
          pa.timestamp.localeCompare(pb.timestamp) ||
          pa.milestone_id.localeCompare(pb.milestone_id)
        );
      });
      const chosenIndex = available[0]!;
      const pin = remainingPins[chosenIndex]!;
      addAffectedTarget(ctx, pin.supersedes_id);
      removeMilestoneAndFts(stmts, pin.milestone_id);
      remainingPins.splice(chosenIndex, 1);
    }

    // Resolve every supersedes reference through the L2-derived pinId cache
    // before reconciliation so tail, rewrite, force and rebuild agree.
    for (const [pinId, targetId] of ctx.pinIdMap.entries()) {
      db.prepare(
        "UPDATE milestones SET supersedes_id = ? WHERE supersedes_id = ? AND milestone_id != ?",
      ).run(targetId, pinId, pinId);
    }

    const serializedMap = JSON.stringify(
      Object.fromEntries(
        Array.from(ctx.pinIdMap.entries()).sort(([a], [b]) =>
          a.localeCompare(b),
        ),
      ),
    );
    if (getMeta(db, PIN_ID_MAP_META_KEY) !== serializedMap) {
      setMeta(db, PIN_ID_MAP_META_KEY, serializedMap);
    }

    restoreOrphanedSupersessionTargets(
      db,
      stmts,
      ctx,
      notesLogPaths,
    );
    ctx.affectedTargets.clear();
    reconcileSupersessions(db, true);
  });
}

function writeMilestone(
  stmts: MemoryStatements,
  ms: ParsedMilestone,
  sessionId: string,
  effectiveBranch: string | null,
  seqByEntryId?: ReadonlyMap<string, number>,
  ctx?: SupersessionContext,
): void {
  const msBranch = ms.gitBranch ?? effectiveBranch;
  const filesJson = JSON.stringify(ms.files);
  const status = ms.status ?? "active";
  const supersedesId = resolveSupersedesAlias(ctx, ms.supersedesId ?? null);
  if (ctx) {
    const old = stmts.selectMilestoneSupersedes.get(ms.milestoneId) as
      | { supersedes_id: string | null }
      | undefined;
    if (
      old?.supersedes_id &&
      resolveSupersedesAlias(ctx, old.supersedes_id) !== supersedesId
    ) {
      addAffectedTarget(ctx, old.supersedes_id);
    }
  }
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
    supersedesId,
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

// SQLite caps bound parameters per statement; a large /tree switch must not exceed it.
const MAX_IN_LIST = 500;

function forEachChunk<T>(items: T[], fn: (chunk: T[]) => void): void {
  for (let i = 0; i < items.length; i += MAX_IN_LIST) {
    fn(items.slice(i, i + MAX_IN_LIST));
  }
}

interface ExistingSessionInfo {
  sessionId: string;
  source: SessionSource;
  isSubagent: boolean;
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
  supersessionCtx: SupersessionContext,
): void {
  const effectiveBranch = prev.gitBranch;
  const nextStartedAt = tail.newStartedAt ?? prev.startedAt;
  const ctx: SessionWriteContext = {
    sessionId: prev.sessionId,
    startedAt: nextStartedAt,
    gitBranch: effectiveBranch,
  };

  let newBranchCount = prev.branchCount;

  if (tail.entries.length > 0) {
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
  }

  // Resolve target entries that live earlier in the session (labels, notes) so
  // tail milestones carry the same seq as a full parse without re-reading L2.
  const seqByEntryId = new Map<string, number>();
  for (const entry of tail.entries) {
    seqByEntryId.set(entry.entryId, entry.seq);
  }
  const neededSeqs = new Set<string>();
  for (const ms of tail.milestones) {
    if (ms.entryId) neededSeqs.add(ms.entryId);
  }
  for (const targetId of tail.labelUpdates.keys()) {
    neededSeqs.add(targetId);
  }
  for (const entryId of neededSeqs) {
    if (seqByEntryId.has(entryId)) continue;
    const row = stmts.selectEntrySeq.get(prev.sessionId, entryId) as
      | { seq: number }
      | undefined;
    if (row) seqByEntryId.set(entryId, row.seq);
  }

  registerPinIdentities(supersessionCtx, tail.milestones);
  for (const ms of tail.milestones) {
    if (isNoteKind(ms.kind)) {
      queueLegacyPinNote(supersessionCtx, ms, prev.sessionId);
    }
  }

  for (const ms of tail.milestones) {
    writeMilestone(
      stmts,
      ms,
      prev.sessionId,
      effectiveBranch,
      seqByEntryId,
      supersessionCtx,
    );
  }

  for (const [targetId, info] of tail.labelUpdates.entries()) {
    const milestoneId = `label:${prev.sessionId}:${targetId}`;
    if (info.label === null) {
      const old = stmts.selectMilestoneSupersedes.get(milestoneId) as
        | { supersedes_id: string | null }
        | undefined;
      if (old?.supersedes_id) {
        addAffectedTarget(supersessionCtx, old.supersedes_id);
      }
      removeMilestoneAndFts(stmts, milestoneId);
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
        supersessionCtx,
      );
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
    nextStartedAt,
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
  supersessionCtx: SupersessionContext,
  preIndexedMilestoneIds?: ReadonlySet<string>,
): void {
  // Preserve previously captured git branch on historical sessions
  const effectiveBranch = existing?.gitBranch ?? gitBranch;

  const ctx: SessionWriteContext = {
    sessionId: parsed.sessionId,
    startedAt: parsed.startedAt,
    gitBranch: effectiveBranch,
  };

  const indexedBefore = new Set<string>();
  if (alreadyCleared) {
    if (preIndexedMilestoneIds) {
      for (const id of preIndexedMilestoneIds) indexedBefore.add(id);
    }
  } else {
    if (existing && existing.sessionId !== parsed.sessionId) {
      for (const row of stmts.selectSessionMilestoneIds.all(
        existing.sessionId,
      ) as Array<{ milestone_id: string }>) {
        indexedBefore.add(row.milestone_id);
      }
      collectSessionSupersedesTargets(
        stmts,
        supersessionCtx,
        existing.sessionId,
      );
      deleteSessionData(stmts, existing.sessionId, true);
    }
    for (const row of stmts.selectSessionMilestoneIds.all(
      parsed.sessionId,
    ) as Array<{ milestone_id: string }>) {
      indexedBefore.add(row.milestone_id);
    }
    collectSessionSupersedesTargets(stmts, supersessionCtx, parsed.sessionId);
    removePinMappingsForTargets(supersessionCtx, indexedBefore);
    deleteSessionData(stmts, parsed.sessionId, true);
  }

  registerPinIdentities(supersessionCtx, parsed.milestones);
  writeSessionRow(stmts, parsed, effectiveBranch, mtimeMs, fileSize, syncedAt);

  const seqByEntryId = new Map<string, number>();
  for (const entry of parsed.entries) {
    seqByEntryId.set(entry.entryId, entry.seq);
    writeEntry(stmts, ctx, entry);
  }

  const noteMilestones = parsed.milestones.filter((ms) => isNoteKind(ms.kind));
  // A rewritten session replays notes that were already indexed before this
  // pass; only newly flushed note entries should consume provisional pins.
  const newNoteMilestones = noteMilestones.filter(
    (ms) => !indexedBefore.has(ms.milestoneId),
  );
  for (const ms of newNoteMilestones) {
    queueLegacyPinNote(supersessionCtx, ms, parsed.sessionId);
  }

  for (const ms of parsed.milestones) {
    writeMilestone(
      stmts,
      ms,
      parsed.sessionId,
      effectiveBranch,
      seqByEntryId,
      supersessionCtx,
    );
  }
}

function deleteSessionData(
  stmts: MemoryStatements,
  sessionId: string,
  preserveProvisionalPins = false,
): void {
  stmts.deleteEntries.run(sessionId);
  if (preserveProvisionalPins) {
    stmts.deleteMilestonesExceptPins.run(sessionId);
  } else {
    stmts.deleteMilestones.run(sessionId);
  }
  deleteFtsBySession(stmts, sessionId, preserveProvisionalPins);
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

function readSessionNoteDeclaredStatus(
  db: DatabaseSync,
  targetId: string,
  sessionId: string | null,
): NoteStatus | null {
  if (!sessionId) return null;
  const prefix = `entry:${sessionId}:`;
  if (!targetId.startsWith(prefix)) return null;
  const entryId = targetId.slice(prefix.length);
  if (!entryId) return null;
  const sessionRow = db
    .prepare("SELECT file_path FROM sessions WHERE session_id = ?")
    .get(sessionId) as { file_path: string } | undefined;
  if (!sessionRow) return null;
  const entryRow = db
    .prepare(
      "SELECT byte_offset, byte_length FROM entries WHERE session_id = ? AND entry_id = ?",
    )
    .get(sessionId, entryId) as
    | { byte_offset: number; byte_length: number }
    | undefined;
  if (!entryRow) return null;
  const raw = readRawLineAtOffset(
    sessionRow.file_path,
    entryRow.byte_offset,
    entryRow.byte_length,
  );
  if (raw === null) return null;
  try {
    const rec = JSON.parse(raw) as {
      id?: unknown;
      type?: string;
      customType?: string;
      data?: unknown;
    };
    if (rec.id !== entryId) return null;
    if (
      rec.type !== "custom" ||
      (rec.customType !== MEMORY_NOTE_CUSTOM_TYPE &&
        rec.customType !== "pi-memory:note")
    ) {
      return null;
    }
    const data =
      rec.data && typeof rec.data === "object"
        ? (rec.data as Record<string, unknown>)
        : null;
    if (!data) return null;
    return typeof data.status === "string" && isNoteStatus(data.status)
      ? data.status
      : "active";
  } catch {
    return null;
  }
}

function restoreOrphanedSupersessionTargets(
  db: DatabaseSync,
  stmts: MemoryStatements,
  ctx: SupersessionContext,
  notesLogPaths: string[],
): void {
  if (ctx.affectedTargets.size === 0) return;
  const targets = new Set<string>();
  for (const id of ctx.affectedTargets) {
    const resolved = resolveSupersedesAlias(ctx, id);
    if (resolved) targets.add(resolved);
  }

  let standaloneStatuses: Map<string, NoteStatus> | null = null;
  for (const targetId of targets) {
    const target = stmts.selectMilestoneForRestore.get(targetId) as
      | {
          milestone_id: string;
          kind: string;
          session_id: string | null;
          status: string;
        }
      | undefined;
    if (!target) continue;
    const incoming = stmts.countSuperseders.get(targetId, targetId) as {
      n: number;
    };
    if (incoming.n > 0) continue;

    let declared: NoteStatus | null = null;
    if (targetId.startsWith("agent-note:")) {
      if (!standaloneStatuses) {
        standaloneStatuses = readNoteLogDeclaredStatuses(notesLogPaths);
      }
      declared = standaloneStatuses.get(targetId) ?? null;
    } else if (targetId.startsWith("entry:")) {
      declared = readSessionNoteDeclaredStatus(db, targetId, target.session_id);
    }
    if (declared === null) continue;

    stmts.updateMilestoneStatus.run(declared, targetId);
    stmts.updateFtsStatusByDocId.run(declared, `milestone:${targetId}`);
  }
}

type PendingSessionWrite =
  | {
      kind: "full";
      parsed: ParsedSessionFile;
      existing: ExistingSessionInfo | undefined;
      branchGuess: string | null;
      mtimeMs: number;
      fileSize: number;
      alreadyCleared?: boolean;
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
  const supersessionCtx = newSupersessionContext();
  loadPinIdMapIntoContext(db, supersessionCtx);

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

  const branchForCwd = (
    cwd: string,
  ): { branch: string | null; branchKnown: boolean } => {
    if (cwd === location.cwd) {
      return { branch: location.gitBranch, branchKnown: true };
    }
    if (location.worktreeBranches.has(cwd)) {
      return {
        branch: location.worktreeBranches.get(cwd) ?? null,
        branchKnown: true,
      };
    }
    if (location.gitTopLevel && cwd === location.gitTopLevel) {
      return { branch: location.gitBranch, branchKnown: true };
    }
    return { branch: null, branchKnown: false };
  };

  const desiredWorktrees = new Map<
    string,
    { sessionDir: string; branch: string | null; branchKnown: boolean }
  >();
  for (const wtCwd of location.worktreeCwds) {
    const resolved = resolve(wtCwd);
    desiredWorktrees.set(resolved, {
      sessionDir: getPiSessionDir(wtCwd, options.agentDir),
      ...branchForCwd(resolved),
    });
  }
  if (options.extraSessionDirs) {
    for (const extra of options.extraSessionDirs) {
      const resolved = resolve(extra.cwd);
      const known = desiredWorktrees.get(resolved) ?? branchForCwd(resolved);
      desiredWorktrees.set(resolved, {
        sessionDir: resolve(extra.sessionDir),
        branch: known.branch,
        branchKnown: known.branchKnown,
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
      desired.branchKnown && desired.branch !== (current?.lastBranch ?? null);
    if (!current || current.sessionDir !== desired.sessionDir || branchChanged) {
      worktreesToUpsert.push({
        cwd,
        sessionDir: desired.sessionDir,
        branch: desired.branchKnown
          ? desired.branch
          : (current?.lastBranch ?? null),
      });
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

  const notesLogPaths = [
    notesLogPath(location.dbPath),
    ...legacyDbs.map(notesLogPath),
  ];
  ingestNoteLogs(db, stmts, notesLogPaths, force);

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
      `SELECT session_id, source, is_subagent, file_path, git_branch, session_name, started_at, ended_at,
              entry_count, turn_count, branch_count, first_user_msg, touched_files_json,
              file_mtime_ms, file_size, synced_byte_offset, first_entry_hash, last_entry_hash
       FROM sessions`,
    )
    .all() as Array<{
    session_id: string;
    source: string;
    is_subagent: number;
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
      source:
        row.source === "agy" || row.source === "codex" ? row.source : "pi",
      isSubagent: row.is_subagent === 1,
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
  const existingSessionsById = new Map<string, ExistingSessionInfo>();
  for (const info of existingSessions.values()) {
    existingSessionsById.set(info.sessionId, info);
  }

  const seenFilePaths = new Set<string>();
  let sessionsSynced = 0;
  let sessionsSkipped = 0;
  let sessionsRemoved = 0;

  const emptyExternalSummary = (
    incomplete = false,
  ): ExternalSourceSyncSummary => ({
    discovered: 0,
    matched: 0,
    indexed: 0,
    skipped: 0,
    metadataOnly: 0,
    incomplete,
  });
  const agyDir = resolveAgyDir(options.agyDir);
  const codexDir = resolveCodexDir(options.codexDir);
  const discoverSafely = (
    fn: () => ExternalDiscoveryResult,
  ): ExternalDiscoveryResult => {
    try {
      return fn();
    } catch {
      return {
        sessions: [],
        summary: emptyExternalSummary(true),
        authoritative: false,
      };
    }
  };
  const agyDiscovery = discoverSafely(() => discoverAgySessions(location, agyDir));
  const codexDiscovery = discoverSafely(() =>
    discoverCodexSessions(location, codexDir),
  );
  const agySummary: ExternalSourceSyncSummary = {
    ...agyDiscovery.summary,
    indexed: 0,
  };
  const codexSummary: ExternalSourceSyncSummary = {
    ...codexDiscovery.summary,
    indexed: 0,
  };
  const enabledSources = new Set<SessionSource>(["pi"]);
  if (agyDir) enabledSources.add("agy");
  if (codexDir) enabledSources.add("codex");
  const authoritativeSources = new Set<SessionSource>(["pi"]);
  if (agyDiscovery.authoritative) authoritativeSources.add("agy");
  if (codexDiscovery.authoritative) authoritativeSources.add("codex");
  const incompleteSources = new Set<SessionSource>();
  if (agySummary.incomplete) incompleteSources.add("agy");
  if (codexSummary.incomplete) incompleteSources.add("codex");

  interface PreparedExternalWrite {
    candidate: ExternalDiscoveryResult["sessions"][number];
    parsed: ParsedSessionFile;
    mtimeMs: number;
    fileSize: number;
    source: Exclude<SessionSource, "pi">;
  }
  const preparedExternal: PreparedExternalWrite[] = [];
  const prepareExternal = (
    source: Exclude<SessionSource, "pi">,
    discovery: ExternalDiscoveryResult,
    summary: ExternalSourceSyncSummary,
  ): void => {
    if (!discovery.authoritative || summary.incomplete) return;
    const local: PreparedExternalWrite[] = [];
    for (const candidate of discovery.sessions) {
      seenFilePaths.add(candidate.filePath);
      const existingById = existingSessionsById.get(candidate.sessionId);
      const liveRow = db
        .prepare("SELECT source FROM sessions WHERE session_id = ?")
        .get(candidate.sessionId) as { source: string } | undefined;
      const conflictSource =
        existingById && existingById.source !== candidate.source
          ? existingById.source
          : liveRow && liveRow.source !== candidate.source
            ? liveRow.source
            : null;
      if (conflictSource) {
        process.stderr.write(
          `pi-old-school-memory: skipping ${candidate.source} session ${candidate.sessionId}: session_id already belongs to source ${conflictSource}\n`,
        );
        summary.skipped++;
        continue;
      }
      let stat;
      try {
        stat = statSync(candidate.filePath);
      } catch (error) {
        summary.incomplete = true;
        incompleteSources.add(source);
        summary.skipped++;
        local.length = 0;
        process.stderr.write(
          `pi-old-school-memory: failed to stat ${candidate.source} session ${candidate.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return;
      }
      const prev = existingSessions.get(candidate.filePath);
      if (
        !force &&
        prev &&
        prev.sessionId === candidate.sessionId &&
        prev.source === candidate.source &&
        prev.mtimeMs === stat.mtimeMs &&
        prev.fileSize === stat.size
      ) {
        sessionsSkipped++;
        summary.skipped++;
        continue;
      }
      try {
        const parsed =
          source === "agy"
            ? parseAgyTranscriptFile(
                candidate,
                candidate.gitBranch ?? location.gitBranch,
              )
            : parseCodexRolloutFile(candidate);
        const malformedInterior = parsed.malformedInteriorLines ?? 0;
        const trailingPartial = parsed.hasTrailingPartialLine === true;
        const previousEntryCount = Math.max(
          prev?.entryCount ?? 0,
          existingById?.entryCount ?? 0,
        );
        const zeroByteOverwrite =
          previousEntryCount > 0 && parsed.entryCount === 0;
        if (
          malformedInterior > 0 ||
          zeroByteOverwrite ||
          (trailingPartial &&
            (parsed.entryCount === 0 ||
              (previousEntryCount > 0 &&
                parsed.entryCount < previousEntryCount)))
        ) {
          summary.incomplete = true;
          incompleteSources.add(source);
          summary.skipped++;
          local.length = 0;
          process.stderr.write(
            `pi-old-school-memory: incomplete ${candidate.source} transcript for ${candidate.sessionId}; preserving existing indexed rows\n`,
          );
          return;
        }
        local.push({
          candidate,
          parsed,
          mtimeMs: stat.mtimeMs,
          fileSize: stat.size,
          source,
        });
      } catch (error) {
        summary.incomplete = true;
        incompleteSources.add(source);
        summary.skipped++;
        local.length = 0;
        process.stderr.write(
          `pi-old-school-memory: failed to parse ${candidate.source} session ${candidate.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return;
      }
    }
    preparedExternal.push(...local);
  };

  prepareExternal("agy", agyDiscovery, agySummary);
  prepareExternal("codex", codexDiscovery, codexSummary);

  const deletableSources = Array.from(enabledSources).filter(
    (source) =>
      source === "pi" ||
      (authoritativeSources.has(source) &&
        !incompleteSources.has(source)),
  );
  const deletableSql = deletableSources.map(() => "?").join(", ");

  const forceIndexedMilestoneIds = new Set<string>();
  if (force) {
    runInTransaction(db, () => {
      for (const row of stmts.selectAllSessionSupersedesTargets.all() as Array<{
        supersedes_id: string | null;
      }>) {
        addAffectedTarget(supersessionCtx, row.supersedes_id);
      }
      for (const row of db
        .prepare(
          `SELECT milestone_id FROM milestones
           WHERE session_id IS NOT NULL
             AND milestone_id NOT LIKE 'pin:%'
             AND session_id IN (SELECT session_id FROM sessions WHERE source IN (${deletableSql}))`,
        )
        .all(...deletableSources) as Array<{ milestone_id: string }>) {
        forceIndexedMilestoneIds.add(row.milestone_id);
      }
      supersessionCtx.pinIdMap.clear();
      supersessionCtx.supersedesAliases.clear();
      db.prepare("DELETE FROM meta WHERE key = ?").run(PIN_ID_MAP_META_KEY);
      deleteFtsByWhere(
        db,
        `((scope IN ('dialogue', 'thinking', 'tool', 'summary') OR (scope = 'note' AND session_id != ''))
          AND doc_id NOT LIKE 'milestone:pin:%'
          AND session_id IN (SELECT session_id FROM sessions WHERE source IN (${deletableSql})))`,
        deletableSources,
      );
      db
        .prepare(
          `DELETE FROM entries WHERE session_id IN (SELECT session_id FROM sessions WHERE source IN (${deletableSql}))`,
        )
        .run(...deletableSources);
      db
        .prepare(
          `DELETE FROM milestones
           WHERE session_id IS NOT NULL
             AND milestone_id NOT LIKE 'pin:%'
             AND session_id IN (SELECT session_id FROM sessions WHERE source IN (${deletableSql}))`,
        )
        .run(...deletableSources);
      db
        .prepare(`DELETE FROM sessions WHERE source IN (${deletableSql})`)
        .run(...deletableSources);
      restoreOrphanedSupersessionTargets(
        db,
        stmts,
        supersessionCtx,
        notesLogPaths,
      );
      supersessionCtx.affectedTargets.clear();
    });
  }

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
            supersessionCtx,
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
            item.alreadyCleared ?? force,
            supersessionCtx,
            forceIndexedMilestoneIds,
          );
        }
      }
      restoreOrphanedSupersessionTargets(
        db,
        stmts,
        supersessionCtx,
        notesLogPaths,
      );
      supersessionCtx.affectedTargets.clear();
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
          prevStartedAt: prev.startedAt,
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
        const collision = db
          .prepare("SELECT source FROM sessions WHERE session_id = ?")
          .get(parsed.sessionId) as { source: string } | undefined;
        const snapshotOwner = existingSessionsById.get(parsed.sessionId);
        const collisionSource =
          collision && collision.source !== "pi"
            ? collision.source
            : snapshotOwner && snapshotOwner.source !== "pi"
              ? snapshotOwner.source
              : null;
        if (collisionSource) {
          process.stderr.write(
            `pi-old-school-memory: skipping Pi session ${parsed.sessionId}: session_id already belongs to source ${collisionSource}\n`,
          );
          sessionsSkipped++;
          continue;
        }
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

  // Write prepared external sessions after Pi worktree scanning and the force clear.
  for (const item of preparedExternal) {
    const liveRow = db
      .prepare("SELECT source FROM sessions WHERE session_id = ?")
      .get(item.candidate.sessionId) as { source: string } | undefined;
    if (liveRow && liveRow.source !== item.source) {
      process.stderr.write(
        `pi-old-school-memory: skipping ${item.source} session ${item.candidate.sessionId}: session_id already belongs to source ${liveRow.source}\n`,
      );
      (item.source === "agy" ? agySummary : codexSummary).skipped++;
      continue;
    }
    pendingWrites.push({
      kind: "full",
      parsed: item.parsed,
      existing: existingSessions.get(item.candidate.filePath),
      branchGuess: item.candidate.gitBranch ?? location.gitBranch,
      mtimeMs: item.mtimeMs,
      fileSize: item.fileSize,
      alreadyCleared: force && deletableSources.includes(item.source),
    });
    (item.source === "agy" ? agySummary : codexSummary).indexed++;
    sessionsSynced++;
    if (pendingWrites.length >= SESSION_BATCH_SIZE) flushWrites();
  }
  flushWrites();

  // Remove sessions whose source JSONL file was deleted from disk
  const currentSessionRows = new Map<
    string,
    { filePath: string; source: string }
  >();
  for (const row of db
    .prepare("SELECT session_id, source, file_path FROM sessions")
    .all() as Array<{ session_id: string; source: string; file_path: string }>) {
    currentSessionRows.set(row.session_id, {
      filePath: row.file_path,
      source: row.source,
    });
  }
  const removedIds: string[] = [];
  for (const [filePath, info] of existingSessions.entries()) {
    if (info.source !== "pi") {
      if (
        !enabledSources.has(info.source) ||
        !authoritativeSources.has(info.source) ||
        incompleteSources.has(info.source)
      ) {
        continue;
      }
    }
    if (seenFilePaths.has(filePath) || existsSync(filePath)) continue;
    const current = currentSessionRows.get(info.sessionId);
    if (!current || current.filePath !== filePath) continue;
    removedIds.push(info.sessionId);
  }
  sessionsRemoved = removedIds.length;
  if (!force && removedIds.length > 0) {
    runInTransaction(db, () => {
      for (const sessionId of removedIds) {
        collectSessionSupersedesTargets(stmts, supersessionCtx, sessionId, true);
        deleteSessionData(stmts, sessionId);
      }
      restoreOrphanedSupersessionTargets(
        db,
        stmts,
        supersessionCtx,
        notesLogPaths,
      );
      supersessionCtx.affectedTargets.clear();
    });
  }

  processPinIdentitiesAndReconcile(
    db,
    stmts,
    supersessionCtx,
    notesLogPaths,
  );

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
      if (commits !== null) {
        runInTransaction(db, () => {
          gitCommitsSynced = indexGitCommitsIntoDb(db, stmts, commits, force);
          setMeta(db, "git_refs_fingerprint", fingerprint);
        });
      }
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
    externalSources: {
      agy: agySummary,
      codex: codexSummary,
    },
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
