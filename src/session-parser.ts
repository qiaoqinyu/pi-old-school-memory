import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  NoteKind,
  ParsedMilestone,
  ParsedSessionEntry,
  ParsedSessionFile,
} from "./types.ts";

export const MEMORY_NOTE_CUSTOM_TYPE = "pi-old-school-memory:note";
const LEGACY_NOTE_CUSTOM_TYPE = "pi-memory:note";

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

function truncateText(text: string, maxLen: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function firstLine(text: string, maxLen = 140): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return truncateText(line ?? "", maxLen);
}

function extractTextFromContent(content: unknown): {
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

function normalizeNoteKind(raw: unknown): NoteKind {
  if (raw === "decision" || raw === "idea" || raw === "deadend") {
    return raw;
  }
  return "note";
}

function deriveSessionIdFromPath(filePath: string): string {
  const base = basename(filePath, ".jsonl");
  const idx = base.lastIndexOf("_");
  return idx >= 0 && idx + 1 < base.length ? base.slice(idx + 1) : base;
}

export function parseSessionJsonlContent(
  content: string,
  filePath: string,
  fallbackCwd: string,
  gitBranch: string | null = null,
): ParsedSessionFile {
  const lines = content.split(/\r?\n/);

  let sessionId = deriveSessionIdFromPath(filePath);
  let cwd = fallbackCwd;
  let parentSession: string | null = null;
  let sessionName: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  let firstUserMsg: string | null = null;
  let turnCount = 0;

  const rawEntries: Array<{ rawLine: string; rec: RawRecord }> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: RawRecord;
    try {
      rec = JSON.parse(trimmed) as RawRecord;
    } catch {
      // Tolerate a partially flushed trailing line during concurrent writes
      continue;
    }

    if (rec.type === "session") {
      if (typeof rec.id === "string" && rec.id) sessionId = rec.id;
      if (typeof rec.cwd === "string" && rec.cwd) cwd = rec.cwd;
      if (typeof rec.parentSession === "string" && rec.parentSession) {
        parentSession = rec.parentSession;
      }
      if (typeof rec.timestamp === "string" && rec.timestamp) {
        startedAt = rec.timestamp;
      }
      continue;
    }

    rawEntries.push({ rawLine: trimmed, rec });
  }

  // Pass 1: Build parent/child links to determine active branch and branch count
  const idToParent = new Map<string, string | null>();
  const hasChildren = new Set<string>();
  const resolvedIds: string[] = [];

  let prevLegacyId: string | null = null;
  for (let i = 0; i < rawEntries.length; i++) {
    const { rec } = rawEntries[i];
    const entryId =
      typeof rec.id === "string" && rec.id ? rec.id : `seq_${i + 1}`;
    const parentId =
      rec.parentId !== undefined
        ? rec.parentId
        : prevLegacyId;

    resolvedIds.push(entryId);
    idToParent.set(entryId, parentId ?? null);
    if (parentId) {
      hasChildren.add(parentId);
    }
    prevLegacyId = entryId;
  }

  // Active leaf is the latest entry in the append-only log (excluding non-tree usage entries if any)
  const activeBranchIds = new Set<string>();
  let cursor: string | null =
    resolvedIds.length > 0 ? resolvedIds[resolvedIds.length - 1] : null;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    activeBranchIds.add(cursor);
    cursor = idToParent.get(cursor) ?? null;
  }

  let leafCount = 0;
  for (const id of resolvedIds) {
    if (!hasChildren.has(id)) {
      leafCount++;
    }
  }
  const branchCount = Math.max(1, leafCount);

  // Pass 2: Normalize entries and extract milestones
  const entries: ParsedSessionEntry[] = [];
  const touchedFilesSet = new Set<string>();
  const activeLabels = new Map<
    string,
    { timestamp: string; label: string }
  >();
  const milestones: ParsedMilestone[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const { rawLine, rec } = rawEntries[i];
    const seq = i + 1;
    const entryId = resolvedIds[i];
    const parentId = idToParent.get(entryId) ?? null;
    const entryType = typeof rec.type === "string" ? rec.type : "unknown";
    const timestamp =
      typeof rec.timestamp === "string" && rec.timestamp
        ? rec.timestamp
        : null;

    if (timestamp) {
      if (!startedAt || timestamp < startedAt) startedAt = timestamp;
      if (!endedAt || timestamp > endedAt) endedAt = timestamp;
    }

    const isActiveBranch = activeBranchIds.has(entryId);

    let role: string | null = null;
    let textContent = "";
    let thinkingContent = "";
    let toolName: string | null = null;
    let targetFiles: string[] = [];
    let isError = false;
    let errorSummary = "";
    let model: string | null = null;

    if (entryType === "message" && rec.message && typeof rec.message === "object") {
      const msg = rec.message;
      role = typeof msg.role === "string" ? msg.role : null;
      model = typeof msg.model === "string" ? msg.model : null;

      if (role === "user") {
        turnCount++;
        const extracted = extractTextFromContent(msg.content);
        textContent = extracted.text;
        if (!firstUserMsg && textContent.trim()) {
          firstUserMsg = firstLine(textContent, 180);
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
        // System prompt checkpoints are kept in raw_json only (not indexed in dialogue FTS)
        textContent = "";
      } else {
        const extracted = extractTextFromContent(msg.content);
        textContent = extracted.text;
      }
    } else if (entryType === "compaction") {
      role = "summary";
      textContent = typeof rec.summary === "string" ? rec.summary.trim() : "";
      targetFiles = extractFilesFromDetails(rec.details);
      if (textContent) {
        milestones.push({
          milestoneId: `entry:${sessionId}:${entryId}`,
          kind: "compaction",
          timestamp: timestamp ?? startedAt ?? "",
          sessionId,
          entryId,
          gitBranch,
          commitSha: null,
          title: `Compaction: ${firstLine(textContent, 100)}`,
          summary: textContent,
          files: targetFiles,
        });
      }
    } else if (entryType === "branch_summary") {
      role = "summary";
      textContent = typeof rec.summary === "string" ? rec.summary.trim() : "";
      targetFiles = extractFilesFromDetails(rec.details);
      if (textContent) {
        milestones.push({
          milestoneId: `entry:${sessionId}:${entryId}`,
          kind: "branch_summary",
          timestamp: timestamp ?? startedAt ?? "",
          sessionId,
          entryId,
          gitBranch,
          commitSha: null,
          title: `Abandoned branch: ${firstLine(textContent, 100)}`,
          summary: textContent,
          files: targetFiles,
        });
      }
    } else if (entryType === "label") {
      const targetId =
        typeof rec.targetId === "string" ? rec.targetId : entryId;
      if (typeof rec.label === "string" && rec.label.trim()) {
        textContent = rec.label.trim();
        activeLabels.set(targetId, {
          timestamp: timestamp ?? startedAt ?? "",
          label: textContent,
        });
      } else {
        activeLabels.delete(targetId);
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
      const noteKind = normalizeNoteKind(data.kind);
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
      textContent = noteText;
      targetFiles = noteFiles;
      if (noteText) {
        milestones.push({
          milestoneId: `entry:${sessionId}:${entryId}`,
          kind: noteKind,
          timestamp: timestamp ?? startedAt ?? "",
          sessionId,
          entryId: targetEntryId,
          gitBranch: noteBranch,
          commitSha: null,
          title: `[${noteKind}] ${firstLine(noteText, 100)}`,
          summary: noteText,
          files: noteFiles,
        });
      }
    }

    for (const file of targetFiles) {
      touchedFilesSet.add(file);
    }

    entries.push({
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
      rawJson: rawLine,
    });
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
    entries,
    milestones,
  };
}

export function parseSessionJsonlFile(
  filePath: string,
  fallbackCwd: string,
  gitBranch: string | null = null,
): ParsedSessionFile {
  const content = readFileSync(filePath, "utf8");
  return parseSessionJsonlContent(content, filePath, fallbackCwd, gitBranch);
}
