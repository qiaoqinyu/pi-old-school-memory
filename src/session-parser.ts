import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename } from "node:path";
import {
  isNoteKind,
  isNoteStatus,
  type NoteKind,
  type NoteStatus,
  type ParsedMilestone,
  type ParsedSessionEntry,
  type ParsedSessionFile,
} from "./types.ts";

export const MEMORY_NOTE_CUSTOM_TYPE = "pi-old-school-memory:note";
const LEGACY_NOTE_CUSTOM_TYPE = "pi-memory:note";

export const TREE_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "message",
  "compaction",
  "branch_summary",
  "custom_message",
]);

interface RawRecord {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
  name?: string;
  summary?: string;
  targetId?: string;
  label?: string;
  customType?: string;
  data?: unknown;
  content?: unknown;
  details?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    toolName?: string;
    isError?: boolean;
    model?: string;
  };
}

interface ScannedRecord {
  rec: RawRecord;
  byteOffset: number;
  byteLength: number;
  lineHash: string;
}

export function hashRawLine(trimmedLine: string): string {
  return createHash("sha256")
    .update(trimmedLine, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function readRawLineAtOffset(
  filePath: string,
  byteOffset: number,
  byteLength: number,
): string | null {
  if (byteOffset < 0 || byteLength < 0) return null;
  if (byteLength === 0) return "";
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(byteLength);
    let totalRead = 0;
    while (totalRead < byteLength) {
      const n = readSync(
        fd,
        buf,
        totalRead,
        byteLength - totalRead,
        byteOffset + totalRead,
      );
      if (n <= 0) return null;
      totalRead += n;
    }
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function truncateText(text: string, maxLen: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function firstLine(text: string, maxLen = 140): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return truncateText(line ?? "", maxLen);
}

export function extractTextFromContent(content: unknown): {
  text: string;
  thinking: string;
  toolNames: string[];
  files: string[];
} {
  if (typeof content === "string") {
    return { text: content, thinking: "", toolNames: [], files: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", thinking: "", toolNames: [], files: [] };
  }

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolNames: string[] = [];
  const files: string[] = [];

  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    const blockType = item.type;

    if (blockType === "text" && typeof item.text === "string") {
      textParts.push(item.text);
    } else if (blockType === "thinking" && typeof item.thinking === "string") {
      thinkingParts.push(item.thinking);
    } else if (blockType === "toolCall") {
      if (typeof item.name === "string" && item.name) {
        toolNames.push(item.name);
      }
      if (item.arguments && typeof item.arguments === "object") {
        extractFilePathsFromArgs(
          item.arguments as Record<string, unknown>,
          files,
        );
      }
    }
  }

  return {
    text: textParts.join("\n").trim(),
    thinking: thinkingParts.join("\n").trim(),
    toolNames: Array.from(new Set(toolNames)),
    files: Array.from(new Set(files)),
  };
}

const FILE_ARG_KEYS = [
  "path",
  "file_path",
  "filePath",
  "file",
  "target_file",
  "targetFile",
  "source",
  "destination",
];

function extractFilePathsFromArgs(
  args: Record<string, unknown>,
  out: string[],
): void {
  for (const key of FILE_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0 && val.length < 300) {
      out.push(val.trim());
    }
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === "string" && p.trim().length > 0 && p.length < 300) {
        out.push(p.trim());
      }
    }
  }
}

function extractFilesFromDetails(details: unknown): string[] {
  if (!details || typeof details !== "object") return [];
  const d = details as Record<string, unknown>;
  const files: string[] = [];
  for (const key of ["modifiedFiles", "readFiles", "files"]) {
    const arr = d[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === "string" && item.trim()) {
          files.push(item.trim());
        }
      }
    }
  }
  return Array.from(new Set(files));
}

const SUMMARY_TITLE_PREFIX: Record<"compaction" | "branch_summary", string> = {
  compaction: "Compaction",
  branch_summary: "Abandoned branch",
};

function deriveSessionIdFromPath(filePath: string): string {
  const base = basename(filePath, ".jsonl");
  const idx = base.lastIndexOf("_");
  return idx >= 0 && idx + 1 < base.length ? base.slice(idx + 1) : base;
}

export interface EntryGraphNode {
  entryId: string;
  parentId: string | null;
  entryType: string;
}

/**
 * Computes active-branch membership and branch count from an ordered entry list.
 * A trailing metadata record (`session_info`, `label`, or `custom`) with
 * `parentId === null` or an unknown parent is ignored as an active-leaf
 * candidate so it cannot mark the entire conversation abandoned.
 */
export function computeActiveBranchState(nodes: ReadonlyArray<EntryGraphNode>): {
  activeLeafId: string | null;
  activeBranchIds: Set<string>;
  branchCount: number;
} {
  const idToParent = new Map<string, string | null>();
  const hasChildren = new Set<string>();
  for (const node of nodes) {
    idToParent.set(node.entryId, node.parentId);
    if (node.parentId) {
      hasChildren.add(node.parentId);
    }
  }

  let activeLeafId: string | null = null;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    if (
      TREE_ENTRY_TYPES.has(node.entryType) ||
      (node.parentId !== null && idToParent.has(node.parentId))
    ) {
      activeLeafId = node.entryId;
      break;
    }
  }
  if (activeLeafId === null && nodes.length > 0) {
    activeLeafId = nodes[nodes.length - 1]!.entryId;
  }

  const activeBranchIds = new Set<string>();
  let cursor: string | null = activeLeafId;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    activeBranchIds.add(cursor);
    cursor = idToParent.get(cursor) ?? null;
  }

  let leafCount = 0;
  for (const node of nodes) {
    const isTreeNode =
      TREE_ENTRY_TYPES.has(node.entryType) ||
      (node.parentId !== null && idToParent.has(node.parentId));
    if (isTreeNode && !hasChildren.has(node.entryId)) {
      leafCount++;
    }
  }
  const branchCount = Math.max(1, leafCount);
  return { activeLeafId, activeBranchIds, branchCount };
}

function scanJsonlBuffer(
  buf: Buffer,
  baseOffset: number,
  onHeader?: (rec: RawRecord) => void,
): { records: ScannedRecord[]; syncedByteOffset: number } {
  const records: ScannedRecord[] = [];
  let syncedByteOffset = baseOffset;
  let pos = 0;

  while (pos < buf.length) {
    const lineStart = pos;
    const nlIndex = buf.indexOf(0x0a, pos);
    const hasNewline = nlIndex !== -1;
    const rawEnd = hasNewline ? nlIndex : buf.length;
    const contentEnd =
      rawEnd > lineStart && buf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd;
    const nextPos = hasNewline ? nlIndex + 1 : buf.length;
    pos = nextPos;

    if (contentEnd <= lineStart) continue;
    const rawLine = buf.subarray(lineStart, contentEnd).toString("utf8");
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let rec: RawRecord;
    try {
      rec = JSON.parse(trimmed) as RawRecord;
    } catch {
      // Tolerate a partially flushed trailing line during concurrent writes:
      // do NOT advance syncedByteOffset so it is picked up once complete.
      continue;
    }

    syncedByteOffset = baseOffset + nextPos;

    if (rec.type === "session") {
      onHeader?.(rec);
      continue;
    }

    records.push({
      rec,
      byteOffset: baseOffset + lineStart,
      byteLength: contentEnd - lineStart,
      lineHash: hashRawLine(trimmed),
    });
  }

  return { records, syncedByteOffset };
}

interface NormalizeEntryOutcome {
  entry: ParsedSessionEntry;
  milestone: ParsedMilestone | null;
  labelUpdate: { targetId: string; timestamp: string; label: string | null } | null;
  sessionName: string | null;
  isUserTurn: boolean;
  userFirstLine: string | null;
}

function normalizeScannedRecord(params: {
  scanned: ScannedRecord;
  seq: number;
  entryId: string;
  parentId: string | null;
  isActiveBranch: boolean;
  sessionId: string;
  fallbackTimestamp: string;
  gitBranch: string | null;
}): NormalizeEntryOutcome {
  const {
    scanned,
    seq,
    entryId,
    parentId,
    isActiveBranch,
    sessionId,
    fallbackTimestamp,
    gitBranch,
  } = params;
  const { rec, byteOffset, byteLength, lineHash } = scanned;
  const entryType = typeof rec.type === "string" ? rec.type : "unknown";
  const timestamp =
    typeof rec.timestamp === "string" && rec.timestamp ? rec.timestamp : null;

  let role: string | null = null;
  let textContent = "";
  let thinkingContent = "";
  let toolName: string | null = null;
  let targetFiles: string[] = [];
  let isError = false;
  let errorSummary = "";
  let model: string | null = null;
  let milestone: ParsedMilestone | null = null;
  let labelUpdate: {
    targetId: string;
    timestamp: string;
    label: string | null;
  } | null = null;
  let sessionName: string | null = null;
  let isUserTurn = false;
  let userFirstLine: string | null = null;

  if (entryType === "message" && rec.message && typeof rec.message === "object") {
    const msg = rec.message;
    role = typeof msg.role === "string" ? msg.role : null;
    model = typeof msg.model === "string" ? msg.model : null;

    if (role === "user") {
      isUserTurn = true;
      const extracted = extractTextFromContent(msg.content);
      textContent = extracted.text;
      if (textContent.trim()) {
        userFirstLine = firstLine(textContent, 180);
      }
    } else if (role === "assistant") {
      const extracted = extractTextFromContent(msg.content);
      textContent = extracted.text;
      thinkingContent = extracted.thinking;
      toolName =
        extracted.toolNames.length > 0 ? extracted.toolNames.join(",") : null;
      targetFiles = extracted.files;
    } else if (role === "toolResult") {
      toolName = typeof msg.toolName === "string" ? msg.toolName : null;
      isError = Boolean(msg.isError);
      const extracted = extractTextFromContent(msg.content);
      // Keep raw tool output out of dialogue text_content to prevent FTS noise;
      // preserve concise error summary when a tool fails.
      if (isError && extracted.text) {
        errorSummary = truncateText(extracted.text, 600);
      }
    } else if (role === "system") {
      // System prompt checkpoints stay in the JSONL file only (not indexed in dialogue FTS)
      textContent = "";
    } else {
      const extracted = extractTextFromContent(msg.content);
      textContent = extracted.text;
    }
  } else if (entryType === "compaction" || entryType === "branch_summary") {
    role = "summary";
    textContent = typeof rec.summary === "string" ? rec.summary.trim() : "";
    targetFiles = extractFilesFromDetails(rec.details);
    if (textContent) {
      milestone = {
        milestoneId: `entry:${sessionId}:${entryId}`,
        kind: entryType,
        timestamp: timestamp ?? fallbackTimestamp,
        sessionId,
        entryId,
        gitBranch,
        commitSha: null,
        title: `${SUMMARY_TITLE_PREFIX[entryType]}: ${firstLine(textContent, 100)}`,
        summary: textContent,
        files: targetFiles,
      };
    }
  } else if (entryType === "label") {
    const targetId =
      typeof rec.targetId === "string" ? rec.targetId : entryId;
    if (typeof rec.label === "string" && rec.label.trim()) {
      textContent = rec.label.trim();
      labelUpdate = {
        targetId,
        timestamp: timestamp ?? fallbackTimestamp,
        label: textContent,
      };
    } else {
      labelUpdate = {
        targetId,
        timestamp: timestamp ?? fallbackTimestamp,
        label: null,
      };
    }
  } else if (entryType === "session_info") {
    if (typeof rec.name === "string" && rec.name.trim()) {
      sessionName = rec.name.trim();
      textContent = sessionName;
    }
  } else if (entryType === "custom_message") {
    role = "custom";
    const extracted = extractTextFromContent(rec.content);
    textContent = extracted.text;
  } else if (
    entryType === "custom" &&
    (rec.customType === MEMORY_NOTE_CUSTOM_TYPE ||
      rec.customType === LEGACY_NOTE_CUSTOM_TYPE)
  ) {
    role = "note";
    const data =
      rec.data && typeof rec.data === "object"
        ? (rec.data as Record<string, unknown>)
        : {};
    const noteText = typeof data.text === "string" ? data.text.trim() : "";
    const noteKind: NoteKind =
      typeof data.kind === "string" && isNoteKind(data.kind)
        ? data.kind
        : "note";
    const targetEntryId =
      typeof data.targetEntryId === "string" && data.targetEntryId
        ? data.targetEntryId
        : parentId ?? entryId;
    const noteBranch =
      typeof data.gitBranch === "string" && data.gitBranch
        ? data.gitBranch
        : gitBranch;
    const noteFiles = Array.isArray(data.files)
      ? data.files.filter((f): f is string => typeof f === "string")
      : [];
    const noteCommitSha =
      typeof data.commitSha === "string" && data.commitSha.trim()
        ? data.commitSha.trim()
        : null;
    const noteSupersedes =
      typeof data.supersedes === "string" && data.supersedes.trim()
        ? data.supersedes.trim().replace(/^milestone:/, "") || null
        : null;
    const noteStatus: NoteStatus =
      typeof data.status === "string" && isNoteStatus(data.status)
        ? data.status
        : "active";
    textContent = noteText;
    targetFiles = noteFiles;
    if (noteText) {
      milestone = {
        milestoneId: `entry:${sessionId}:${entryId}`,
        kind: noteKind,
        timestamp: timestamp ?? fallbackTimestamp,
        sessionId,
        entryId: targetEntryId,
        gitBranch: noteBranch,
        commitSha: noteCommitSha,
        title: `[${noteKind}] ${firstLine(noteText, 100)}`,
        summary: noteText,
        files: noteFiles,
        status: noteStatus,
        supersedesId: noteSupersedes,
      };
    }
  }

  return {
    entry: {
      seq,
      entryId,
      parentId,
      entryType,
      role,
      timestamp,
      isActiveBranch,
      textContent,
      thinkingContent,
      toolName,
      targetFiles,
      isError,
      errorSummary,
      model,
      byteOffset,
      byteLength,
      lineHash,
    },
    milestone,
    labelUpdate,
    sessionName,
    isUserTurn,
    userFirstLine,
  };
}

export function parseSessionJsonlBuffer(
  buf: Buffer,
  filePath: string,
  fallbackCwd: string,
  gitBranch: string | null = null,
): ParsedSessionFile {
  let sessionId = deriveSessionIdFromPath(filePath);
  let cwd = fallbackCwd;
  let parentSession: string | null = null;
  let sessionName: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  let firstUserMsg: string | null = null;
  let turnCount = 0;

  const { records: rawEntries, syncedByteOffset } = scanJsonlBuffer(
    buf,
    0,
    (rec) => {
      if (typeof rec.id === "string" && rec.id) sessionId = rec.id;
      if (typeof rec.cwd === "string" && rec.cwd) cwd = rec.cwd;
      if (typeof rec.parentSession === "string" && rec.parentSession) {
        parentSession = rec.parentSession;
      }
      if (typeof rec.timestamp === "string" && rec.timestamp) {
        startedAt = rec.timestamp;
      }
    },
  );

  // Pass 1: Build parent/child links to determine active branch and branch count
  const graphNodes: EntryGraphNode[] = [];
  let prevLegacyId: string | null = null;
  for (let i = 0; i < rawEntries.length; i++) {
    const { rec } = rawEntries[i]!;
    const entryId =
      typeof rec.id === "string" && rec.id ? rec.id : `seq_${i + 1}`;
    const parentId =
      rec.parentId !== undefined ? (rec.parentId ?? null) : prevLegacyId;
    const entryType = typeof rec.type === "string" ? rec.type : "unknown";

    graphNodes.push({ entryId, parentId, entryType });
    prevLegacyId = entryId;
  }

  const { activeBranchIds, branchCount } = computeActiveBranchState(graphNodes);

  // Pass 2: Normalize entries and extract milestones
  const entries: ParsedSessionEntry[] = [];
  const touchedFilesSet = new Set<string>();
  const activeLabels = new Map<string, { timestamp: string; label: string }>();
  const milestones: ParsedMilestone[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const scanned = rawEntries[i]!;
    const node = graphNodes[i]!;
    const seq = i + 1;
    const ts =
      typeof scanned.rec.timestamp === "string" && scanned.rec.timestamp
        ? scanned.rec.timestamp
        : null;

    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }

    const outcome = normalizeScannedRecord({
      scanned,
      seq,
      entryId: node.entryId,
      parentId: node.parentId,
      isActiveBranch: activeBranchIds.has(node.entryId),
      sessionId,
      fallbackTimestamp: startedAt ?? "",
      gitBranch,
    });

    if (outcome.isUserTurn) turnCount++;
    if (!firstUserMsg && outcome.userFirstLine) {
      firstUserMsg = outcome.userFirstLine;
    }
    if (outcome.sessionName) {
      sessionName = outcome.sessionName;
    }
    if (outcome.milestone) {
      milestones.push(outcome.milestone);
    }
    if (outcome.labelUpdate) {
      if (outcome.labelUpdate.label !== null) {
        activeLabels.set(outcome.labelUpdate.targetId, {
          timestamp: outcome.labelUpdate.timestamp,
          label: outcome.labelUpdate.label,
        });
      } else {
        activeLabels.delete(outcome.labelUpdate.targetId);
      }
    }

    for (const file of outcome.entry.targetFiles) {
      touchedFilesSet.add(file);
    }
    entries.push(outcome.entry);
  }

  for (const [targetId, info] of activeLabels.entries()) {
    milestones.push({
      milestoneId: `label:${sessionId}:${targetId}`,
      kind: "label",
      timestamp: info.timestamp,
      sessionId,
      entryId: targetId,
      gitBranch,
      commitSha: null,
      title: `[label] ${firstLine(info.label, 100)}`,
      summary: info.label,
      files: [],
    });
  }

  return {
    sessionId,
    cwd,
    filePath,
    sessionName,
    parentSession,
    startedAt,
    endedAt,
    entryCount: entries.length,
    turnCount,
    branchCount,
    firstUserMsg,
    touchedFiles: Array.from(touchedFilesSet).slice(0, 200),
    syncedByteOffset,
    firstEntryHash: entries[0]?.lineHash ?? null,
    lastEntryHash: entries[entries.length - 1]?.lineHash ?? null,
    entries,
    milestones,
  };
}

export function parseSessionJsonlContent(
  content: string,
  filePath: string,
  fallbackCwd: string,
  gitBranch: string | null = null,
): ParsedSessionFile {
  return parseSessionJsonlBuffer(
    Buffer.from(content, "utf8"),
    filePath,
    fallbackCwd,
    gitBranch,
  );
}

export function parseSessionJsonlFile(
  filePath: string,
  fallbackCwd: string,
  gitBranch: string | null = null,
): ParsedSessionFile {
  const buf = readFileSync(filePath);
  return parseSessionJsonlBuffer(buf, filePath, fallbackCwd, gitBranch);
}

export interface ParseSessionTailOptions {
  filePath: string;
  startByteOffset: number;
  startSeq: number;
  prevLegacyId: string | null;
  sessionId: string;
  cwd: string;
  gitBranch: string | null;
}

export interface ParsedTailResult {
  entries: ParsedSessionEntry[];
  milestones: ParsedMilestone[];
  labelUpdates: Map<string, { timestamp: string; label: string | null }>;
  sessionName: string | null;
  firstUserMsg: string | null;
  newSyncedByteOffset: number;
  newLastEntryHash: string | null;
  newTurnCount: number;
  newTouchedFiles: string[];
  newEndedAt: string | null;
}

/**
 * Reads and parses ONLY `[startByteOffset, fileSize)` from disk.
 * Never touches the already-indexed prefix of the JSONL file.
 */
export function parseSessionTail(
  options: ParseSessionTailOptions,
): ParsedTailResult {
  const emptyResult: ParsedTailResult = {
    entries: [],
    milestones: [],
    labelUpdates: new Map(),
    sessionName: null,
    firstUserMsg: null,
    newSyncedByteOffset: options.startByteOffset,
    newLastEntryHash: null,
    newTurnCount: 0,
    newTouchedFiles: [],
    newEndedAt: null,
  };

  let fd: number | undefined;
  let slice: Buffer;
  try {
    fd = openSync(options.filePath, "r");
    const st = fstatSync(fd);
    if (st.size <= options.startByteOffset) {
      return emptyResult;
    }
    const len = st.size - options.startByteOffset;
    const buf = Buffer.allocUnsafe(len);
    let totalRead = 0;
    while (totalRead < len) {
      const n = readSync(
        fd,
        buf,
        totalRead,
        len - totalRead,
        options.startByteOffset + totalRead,
      );
      if (n <= 0) break;
      totalRead += n;
    }
    slice = totalRead === len ? buf : buf.subarray(0, totalRead);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  const { records, syncedByteOffset } = scanJsonlBuffer(
    slice,
    options.startByteOffset,
  );

  const entries: ParsedSessionEntry[] = [];
  const milestones: ParsedMilestone[] = [];
  const labelUpdates = new Map<
    string,
    { timestamp: string; label: string | null }
  >();
  const touchedFilesSet = new Set<string>();
  let sessionName: string | null = null;
  let firstUserMsg: string | null = null;
  let newTurnCount = 0;
  let newEndedAt: string | null = null;
  let prevLegacyId = options.prevLegacyId;

  for (let i = 0; i < records.length; i++) {
    const scanned = records[i]!;
    const seq = options.startSeq + i;
    const entryId =
      typeof scanned.rec.id === "string" && scanned.rec.id
        ? scanned.rec.id
        : `seq_${seq}`;
    const parentId =
      scanned.rec.parentId !== undefined
        ? (scanned.rec.parentId ?? null)
        : prevLegacyId;
    prevLegacyId = entryId;

    const ts =
      typeof scanned.rec.timestamp === "string" && scanned.rec.timestamp
        ? scanned.rec.timestamp
        : null;
    if (ts && (!newEndedAt || ts > newEndedAt)) {
      newEndedAt = ts;
    }

    const outcome = normalizeScannedRecord({
      scanned,
      seq,
      entryId,
      parentId,
      isActiveBranch: true,
      sessionId: options.sessionId,
      fallbackTimestamp: newEndedAt ?? "",
      gitBranch: options.gitBranch,
    });

    if (outcome.isUserTurn) newTurnCount++;
    if (!firstUserMsg && outcome.userFirstLine) {
      firstUserMsg = outcome.userFirstLine;
    }
    if (outcome.sessionName) {
      sessionName = outcome.sessionName;
    }
    if (outcome.milestone) {
      milestones.push(outcome.milestone);
    }
    if (outcome.labelUpdate) {
      labelUpdates.set(outcome.labelUpdate.targetId, {
        timestamp: outcome.labelUpdate.timestamp,
        label: outcome.labelUpdate.label,
      });
    }
    for (const file of outcome.entry.targetFiles) {
      touchedFilesSet.add(file);
    }
    entries.push(outcome.entry);
  }

  return {
    entries,
    milestones,
    labelUpdates,
    sessionName,
    firstUserMsg,
    newSyncedByteOffset: syncedByteOffset,
    newLastEntryHash: entries[entries.length - 1]?.lineHash ?? null,
    newTurnCount,
    newTouchedFiles: Array.from(touchedFilesSet),
    newEndedAt,
  };
}
