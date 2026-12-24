import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { firstLine, hashRawLine, readRawLineAtOffset } from "../session-parser.ts";
import type {
  ExternalSourceSyncSummary,
  ParsedSessionEntry,
  ParsedSessionFile,
  ProjectLocation,
} from "../types.ts";
import { doesPathBelongToProject } from "./project-match.ts";
import type {
  DiscoveredExternalSession,
  ExternalDiscoveryResult,
  SessionSourceAdapter,
  ToolReconciliationEntry,
  ToolReconciliationResult,
} from "./types.ts";
import {
  clipChars,
  extractFilesFromArgs,
  normalizeTimestamp,
  readHeadLines,
  scanRawJsonlFile,
  uniqueStrings,
  valueToText,
} from "./raw-lines.ts";

export function resolveCodexDir(option?: string | null): string | null {
  if (option !== undefined) {
    if (option === null || option.trim() === "") return null;
    return resolve(option);
  }
  const envDir = process.env.PI_MEMORY_CODEX_DIR;
  if (envDir && envDir.trim()) return resolve(envDir);
  if (process.env.PI_MEMORY_DISABLE_EXTERNAL === "1") return null;
  return join(homedir(), ".codex");
}

interface CodexHeaderCacheEntry {
  mtimeMs: number;
  size: number;
  id: string;
  cwd: string;
  branch: string | null;
}

const headerCache = new Map<string, CodexHeaderCacheEntry>();

export function clearCodexHeaderCache(): void {
  headerCache.clear();
}

function listRolloutFiles(root: string): { files: string[]; error: boolean } {
  const files: string[] = [];
  let error = false;
  const walk = (dir: string, depth: number): void => {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      error = true;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  if (existsSync(root)) walk(root, 0);
  return { files, error };
}

function parseHeaderRecord(
  rec: unknown,
): { id: string; cwd: string; branch: string | null } | null {
  if (!rec || typeof rec !== "object") return null;
  const obj = rec as Record<string, unknown>;
  const payload = obj.payload;
  if (!payload || typeof payload !== "object") return null;
  const isSessionMeta =
    obj.type === "session_meta" ||
    (payload as Record<string, unknown>).type === "session_meta";
  if (!isSessionMeta) return null;
  const p = payload as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id.trim() : "";
  const cwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
  if (!cwd) return null;
  const git =
    p.git && typeof p.git === "object"
      ? (p.git as Record<string, unknown>)
      : null;
  const branch =
    git && typeof git.branch === "string" && git.branch.trim()
      ? git.branch.trim()
      : null;
  return { id, cwd, branch };
}

export function discoverCodexSessions(
  location: ProjectLocation,
  codexDir: string | null,
): ExternalDiscoveryResult {
  const sessions: DiscoveredExternalSession[] = [];
  const summary: ExternalSourceSyncSummary = {
    discovered: 0,
    matched: 0,
    indexed: 0,
    skipped: 0,
    metadataOnly: 0,
    incomplete: false,
  };
  if (!codexDir) return { sessions, summary, authoritative: false };

  const roots = [
    join(codexDir, "sessions"),
    join(codexDir, "archived_sessions"),
  ];
  const files: string[] = [];
  let hadError = false;
  let storeExisted = false;
  for (const root of roots) {
    if (!existsSync(root)) continue;
    storeExisted = true;
    const listed = listRolloutFiles(root);
    files.push(...listed.files);
    if (listed.error) hadError = true;
  }
  if (hadError) summary.incomplete = true;
  files.sort();

  for (const filePath of files) {
    summary.discovered++;
    let st;
    try {
      st = statSync(filePath);
    } catch {
      summary.skipped++;
      continue;
    }
    let header = headerCache.get(filePath);
    if (!header || header.mtimeMs !== st.mtimeMs || header.size !== st.size) {
      const lines = readHeadLines(filePath, 10);
      let parsed: { id: string; cwd: string; branch: string | null } | null = null;
      for (const line of lines) {
        parsed = parseHeaderRecord(line);
        if (parsed) break;
      }
      if (!parsed) {
        summary.skipped++;
        continue;
      }
      header = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        id: parsed.id,
        cwd: parsed.cwd,
        branch: parsed.branch,
      };
      headerCache.set(filePath, header);
    }
    if (!doesPathBelongToProject(header.cwd, location)) {
      summary.skipped++;
      continue;
    }
    summary.matched++;
    const nativeId = header.id || basename(filePath, ".jsonl");
    sessions.push({
      source: "codex",
      sessionId: `codex:${nativeId}`,
      filePath,
      cwd: header.cwd,
      gitBranch: header.branch,
      title: null,
      isSubagent: false,
      parentSession: null,
    });
  }
  summary.indexed = sessions.length;
  return {
    sessions,
    summary,
    authoritative: storeExisted && !hadError,
  };
}

function extractTextBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (typeof b.text === "string") parts.push(b.text);
    else if (typeof b.input_text === "string") parts.push(b.input_text);
    else if (typeof b.output_text === "string") parts.push(b.output_text);
    else if (typeof b.summary_text === "string") parts.push(b.summary_text);
  }
  return parts;
}

const XML_TEMPLATE_PATTERNS: readonly RegExp[] = [
  /^<environment_context>[\s\S]*?<\/environment_context>/,
  /^<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/,
  /^<permissions instructions>[\s\S]*?<\/permissions instructions>/,
  /^<collaboration_mode>[\s\S]*?<\/collaboration_mode>/,
];

function stripLeadingCodexTemplates(text: string): string {
  let rest = text.trimStart();
  for (;;) {
    let stripped = false;
    for (const pattern of XML_TEMPLATE_PATTERNS) {
      const match = pattern.exec(rest);
      if (match) {
        rest = rest.slice(match[0].length).trimStart();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  if (rest.startsWith("# AGENTS.md instructions")) return "";
  return rest;
}

function extractCodexOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          const value = obj.text ?? obj.output_text;
          if (typeof value === "string") return value;
          try {
            return JSON.stringify(item);
          } catch {
            return String(item);
          }
        }
        return valueToText(item);
      })
      .join("\n");
  }
  if (output === null || output === undefined) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function extractCodexSummaryText(summary: unknown): string {
  if (typeof summary === "string") return summary;
  if (!Array.isArray(summary)) return "";
  const parts: string[] = [];
  for (const item of summary) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.text === "string") parts.push(obj.text);
    else if (typeof obj.summary_text === "string") parts.push(obj.summary_text);
  }
  return parts.join("\n").trim();
}

export function parseCodexRolloutFile(
  candidate: DiscoveredExternalSession,
): ParsedSessionFile {
  const {
    records,
    syncedByteOffset,
    hasTrailingPartialLine,
    malformedInteriorLines,
  } = scanRawJsonlFile(candidate.filePath);
  const entries: ParsedSessionEntry[] = [];
  const seenEntryIds = new Set<string>();
  let prevId: string | null = null;
  let seq = 0;
  let currentModel: string | null = null;

  for (const scanned of records) {
    if (!scanned.rec || typeof scanned.rec !== "object") continue;
    const rec = scanned.rec as Record<string, unknown>;
    const recType = typeof rec.type === "string" ? rec.type : "";
    const payload =
      rec.payload && typeof rec.payload === "object"
        ? (rec.payload as Record<string, unknown>)
        : {};

    if (recType === "turn_context") {
      if (typeof payload.model === "string" && payload.model.trim()) {
        currentModel = payload.model.trim();
      }
      continue;
    }
    if (recType === "session_meta") continue;
    if (recType === "token_usage_record" || recType === "world_state") continue;
    if (recType === "event_msg") {
      const ptype = typeof payload.type === "string" ? payload.type : "";
      if (ptype !== "turn_aborted") continue;
    }
    if (recType !== "response_item" && recType !== "event_msg") continue;

    const timestamp = normalizeTimestamp(rec.timestamp);
    let entryType = "";
    let role: string | null = null;
    let textContent = "";
    let thinkingContent = "";
    let toolName: string | null = null;
    let targetFiles: string[] = [];
    let isError = false;
    let errorSummary = "";
    let model: string | null = null;
    let isSubstantiveUser: boolean | undefined = undefined;

    if (recType === "event_msg") {
      const reason =
        typeof payload.reason === "string" && payload.reason.trim()
          ? payload.reason.trim()
          : "unknown";
      entryType = "turn_aborted";
      role = "summary";
      textContent = `Turn aborted: ${reason}`;
    } else {
      const payloadType =
        typeof payload.type === "string" ? payload.type : "";
      if (payloadType === "message") {
        const messageRole =
          typeof payload.role === "string" ? payload.role : "";
        const texts = extractTextBlocks(payload.content);
        if (messageRole === "user") {
          const substantiveBlocks = texts
            .map(stripLeadingCodexTemplates)
            .filter((text) => text.trim().length > 0);
          const fullText = texts.join("\n").trim();
          const substantiveText = substantiveBlocks.join("\n").trim();
          entryType = "message";
          role = "user";
          textContent = substantiveText || fullText;
          isSubstantiveUser = /\S/.test(substantiveText);
        } else if (messageRole === "assistant") {
          entryType = "message";
          role = "assistant";
          textContent = texts.join("\n").trim();
          model = currentModel;
        } else if (messageRole === "developer" || messageRole === "system") {
          entryType = "message";
          role = "system";
        } else {
          entryType = "message";
          role = messageRole || null;
        }
      } else if (payloadType === "reasoning") {
        entryType = "message";
        role = "assistant";
        thinkingContent = extractCodexSummaryText(payload.summary);
        model = currentModel;
      } else if (
        payloadType === "function_call" ||
        payloadType === "custom_tool_call"
      ) {
        entryType = "message";
        role = "assistant";
        toolName =
          typeof payload.name === "string" && payload.name.trim()
            ? payload.name.trim()
            : null;
        const input =
          payloadType === "function_call" ? payload.arguments : payload.input;
        extractFilesFromArgs(input, targetFiles);
        targetFiles = uniqueStrings(targetFiles);
        model = currentModel;
      } else if (
        payloadType === "function_call_output" ||
        payloadType === "custom_tool_call_output"
      ) {
        const callId =
          typeof payload.call_id === "string" ? payload.call_id.trim() : "";
        const name = typeof payload.name === "string" ? payload.name : "";
        if (
          payloadType === "function_call_output" &&
          !callId &&
          name.startsWith("codex_apps_")
        ) {
          entryType = "codex_context";
          role = "custom";
          toolName = name;
        } else {
          entryType = "message";
          role = "toolResult";
          toolName = name || null;
          const output = payload.output;
          const outputText = extractCodexOutputText(output);
          const outputObj =
            output &&
            typeof output === "object" &&
            !Array.isArray(output)
              ? (output as Record<string, unknown>)
              : null;
          isError = Boolean(
            (outputObj &&
              (outputObj.isError === true ||
                typeof outputObj.error === "string")) ||
              /^\s*(error|failed|exception)\b/i.test(outputText),
          );
          if (isError) {
            errorSummary = clipChars(
              outputObj && typeof outputObj.error === "string"
                ? outputObj.error
                : outputText,
              600,
            );
          }
        }
      } else {
        entryType = payloadType || "response_item";
        role = null;
      }
    }

    seq++;
    let baseId = "";
    if (typeof payload.id === "string" && payload.id.trim()) {
      baseId = payload.id.trim();
    } else if (rec.ordinal !== undefined && rec.ordinal !== null) {
      baseId = `ord-${String(rec.ordinal)}`;
    } else if (payload.ordinal !== undefined && payload.ordinal !== null) {
      baseId = `ord-${String(payload.ordinal)}`;
    } else {
      baseId = `line-${seq}`;
    }
    let entryId = baseId;
    let dup = 1;
    while (seenEntryIds.has(entryId)) {
      dup++;
      entryId = `${baseId}#${dup}`;
    }
    seenEntryIds.add(entryId);

    entries.push({
      seq,
      entryId,
      parentId: prevId,
      entryType,
      role,
      timestamp,
      isActiveBranch: true,
      textContent,
      thinkingContent,
      toolName,
      targetFiles,
      isError,
      errorSummary,
      model,
      byteOffset: scanned.byteOffset,
      byteLength: scanned.byteLength,
      lineHash: scanned.lineHash,
      ...(isSubstantiveUser !== undefined ? { isSubstantiveUser } : {}),
    });
    prevId = entryId;
  }

  let startedAt: string | null = null;
  let endedAt: string | null = null;
  let turnCount = 0;
  let firstUserMsg: string | null = null;
  const touched = new Set<string>();
  for (const entry of entries) {
    if (entry.timestamp) {
      if (!startedAt || entry.timestamp < startedAt) startedAt = entry.timestamp;
      if (!endedAt || entry.timestamp > endedAt) endedAt = entry.timestamp;
    }
    if (entry.role === "user" && entry.isSubstantiveUser) {
      turnCount++;
      if (!firstUserMsg) firstUserMsg = firstLine(entry.textContent, 180);
    }
    for (const file of entry.targetFiles) touched.add(file);
  }

  return {
    source: "codex",
    isSubagent: false,
    sessionId: candidate.sessionId,
    cwd: candidate.cwd,
    filePath: candidate.filePath,
    sessionName: candidate.title,
    parentSession: candidate.parentSession,
    startedAt,
    endedAt,
    entryCount: entries.length,
    turnCount,
    branchCount: 1,
    firstUserMsg,
    touchedFiles: Array.from(touched).slice(0, 200),
    syncedByteOffset,
    firstEntryHash: entries[0]?.lineHash ?? null,
    lastEntryHash: entries[entries.length - 1]?.lineHash ?? null,
    entries,
    milestones: [],
    hasTrailingPartialLine,
    malformedInteriorLines,
  };
}

export function extractCodexRawToolText(rawLine: string): string {
  try {
    const parsed = JSON.parse(rawLine) as Record<string, unknown>;
    const payload =
      parsed.payload && typeof parsed.payload === "object"
        ? (parsed.payload as Record<string, unknown>)
        : {};
    return extractCodexOutputText(payload.output);
  } catch {
    return "";
  }
}

function reconcileCodexToolCalls(params: {
  sessionId: string;
  filePath: string;
  chainRows: ToolReconciliationEntry[];
}): ToolReconciliationResult {
  const { sessionId, filePath, chainRows } = params;
  if (!existsSync(filePath)) {
    return {
      toolCallState: "unknown",
      pendingToolCalls: [],
      warnings: [
        "Source JSONL file is missing on disk; cached index excerpts are unverified.",
      ],
      sourceMissing: true,
    };
  }
  const toolEntries = chainRows.filter(
    (row) =>
      row.entryType === "message" &&
      ((row.role === "assistant" && row.toolName !== null) ||
        row.role === "toolResult"),
  );
  let scanCapExceeded = false;
  let scanned = toolEntries;
  if (toolEntries.length > 80) {
    scanCapExceeded = true;
    scanned = toolEntries.slice(-80);
  }
  const emittedCallIds = new Set<string>();
  const openCalls = new Map<
    string,
    { entryId: string; seq: number; callId: string; toolName: string }
  >();
  let failureReason: string | null = null;
  let duplicateCallId = false;

  for (const row of scanned) {
    const rawLine = readRawLineAtOffset(
      filePath,
      row.byteOffset,
      row.byteLength,
    );
    if (rawLine === null) {
      failureReason = "unreadable raw JSONL line";
      break;
    }
    if (hashRawLine(rawLine.trim()) !== row.lineHash) {
      failureReason = "raw JSONL line hash mismatch";
      break;
    }
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawLine) as unknown;
      if (!parsed || typeof parsed !== "object") throw new Error("not object");
      rec = parsed as Record<string, unknown>;
    } catch {
      failureReason = "raw JSONL line is not valid JSON";
      break;
    }
    const payload =
      rec.payload && typeof rec.payload === "object"
        ? (rec.payload as Record<string, unknown>)
        : {};
    const payloadType =
      typeof payload.type === "string" ? payload.type : "";
    if (
      payloadType === "function_call" ||
      payloadType === "custom_tool_call"
    ) {
      const callId =
        typeof payload.call_id === "string" ? payload.call_id.trim() : "";
      if (!callId) {
        failureReason = failureReason ?? "missing call_id";
        continue;
      }
      if (emittedCallIds.has(callId)) duplicateCallId = true;
      emittedCallIds.add(callId);
      const toolName =
        typeof payload.name === "string" && payload.name.trim()
          ? payload.name.trim()
          : row.toolName ?? "tool";
      openCalls.set(callId, {
        entryId: row.entryId,
        seq: row.seq,
        callId,
        toolName,
      });
    } else if (
      payloadType === "function_call_output" ||
      payloadType === "custom_tool_call_output"
    ) {
      const callId =
        typeof payload.call_id === "string" ? payload.call_id.trim() : "";
      if (!callId) {
        failureReason = failureReason ?? "missing call_id";
        continue;
      }
      openCalls.delete(callId);
    }
  }
  if (duplicateCallId) failureReason = "duplicate call_id";
  const pending = Array.from(openCalls.values());
  if (failureReason !== null) {
    return {
      toolCallState: "unknown",
      pendingToolCalls: pending,
      warnings: [
        `Codex tool-call reconciliation could not be verified (${failureReason}); inspect raw session evidence before retrying side-effectful operations.`,
      ],
    };
  }
  if (scanCapExceeded) {
    return {
      toolCallState: "unknown",
      pendingToolCalls: pending,
      warnings: [
        "Codex tool-call reconciliation scan window was exceeded; unresolved tool calls may exist outside the last 80 tool entries.",
      ],
    };
  }
  if (pending.length > 0) {
    const refs = pending
      .map((c) => `${sessionId}#${c.entryId} callId=${c.callId} (${c.toolName})`)
      .join(", ");
    return {
      toolCallState: "pending",
      pendingToolCalls: pending,
      warnings: [
        `${pending.length} pending tool call(s): ${refs}. Inspect live state before retrying side-effectful operations.`,
      ],
    };
  }
  return { toolCallState: "settled", pendingToolCalls: [], warnings: [] };
}

export const codexAdapter: SessionSourceAdapter = {
  source: "codex",
  extractRawToolText: extractCodexRawToolText,
  reconcileToolCalls: reconcileCodexToolCalls,
};
