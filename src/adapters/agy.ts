import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openReadOnlyMemoryDb } from "../db.ts";
import { firstLine, hashRawLine, readRawLineAtOffset } from "../session-parser.ts";
import type {
  ExternalSourceSyncSummary,
  ParsedMilestone,
  ParsedSessionEntry,
  ParsedSessionFile,
  ProjectLocation,
} from "../types.ts";
import {
  doesPathBelongToProject,
  resolveNearestGitCommonDir,
  safeRealpath,
} from "./project-match.ts";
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
  scanRawJsonlFile,
  uniqueStrings,
  valueToText,
} from "./raw-lines.ts";

export function resolveAgyDir(option?: string | null): string | null {
  if (option !== undefined) {
    if (option === null || option.trim() === "") return null;
    return resolve(option);
  }
  const envDir = process.env.PI_MEMORY_AGY_DIR;
  if (envDir && envDir.trim()) return resolve(envDir);
  if (process.env.PI_MEMORY_DISABLE_EXTERNAL === "1") return null;
  return join(homedir(), ".gemini", "antigravity-cli");
}

function emptySummary(incomplete = false): ExternalSourceSyncSummary {
  return {
    discovered: 0,
    matched: 0,
    indexed: 0,
    skipped: 0,
    metadataOnly: 0,
    incomplete,
  };
}

export function discoverAgySessions(
  location: ProjectLocation,
  agyDir: string | null,
): ExternalDiscoveryResult {
  const sessions: DiscoveredExternalSession[] = [];
  const summary = emptySummary();
  if (!agyDir) return { sessions, summary, authoritative: false };
  const summariesPath = join(agyDir, "conversation_summaries.db");
  if (!existsSync(summariesPath)) {
    return { sessions, summary, authoritative: false };
  }

  let db;
  try {
    db = openReadOnlyMemoryDb(summariesPath, { busyTimeoutMs: 500 });
    const columns = new Set(
      (
        db
          .prepare("PRAGMA table_info(conversation_summaries)")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    if (!columns.has("conversation_id") || !columns.has("workspace_uris")) {
      summary.incomplete = true;
      return { sessions, summary, authoritative: false };
    }
    const selectSql = `SELECT
      conversation_id,
      workspace_uris,
      ${columns.has("title") ? "title" : "NULL AS title"},
      ${columns.has("non_top_level") ? "non_top_level" : "0 AS non_top_level"},
      ${columns.has("parent_conversation_id") ? "parent_conversation_id" : "NULL AS parent_conversation_id"}
      FROM conversation_summaries`;
    const rows = db.prepare(selectSql).all() as Array<{
      conversation_id: unknown;
      workspace_uris: unknown;
      title: unknown;
      non_top_level: unknown;
      parent_conversation_id: unknown;
    }>;

    for (const row of rows) {
      summary.discovered++;
      const conversationId =
        typeof row.conversation_id === "string"
          ? row.conversation_id.trim()
          : "";
      if (!conversationId) {
        summary.skipped++;
        continue;
      }
      let parsedUris: unknown = null;
      try {
        parsedUris =
          typeof row.workspace_uris === "string"
            ? JSON.parse(row.workspace_uris)
            : null;
      } catch {
        parsedUris = null;
      }
      if (!Array.isArray(parsedUris)) {
        summary.skipped++;
        continue;
      }
      const validPaths: string[] = [];
      for (const uri of parsedUris) {
        if (typeof uri !== "string" || !uri.trim()) continue;
        try {
          validPaths.push(fileURLToPath(uri));
        } catch {
          // Skip malformed or non-file URIs.
        }
      }
      if (validPaths.length === 0) {
        summary.skipped++;
        continue;
      }

      let anyMatch = false;
      let matchedPath: string | null = null;
      const identities = new Set<string>();
      for (const uriPath of validPaths) {
        const normalized = safeRealpath(uriPath);
        const common = resolveNearestGitCommonDir(normalized);
        identities.add(
          common ? `git:${safeRealpath(common)}` : `path:${normalized}`,
        );
        if (doesPathBelongToProject(normalized, location)) {
          anyMatch = true;
          if (matchedPath === null) matchedPath = normalized;
        }
      }
      if (!anyMatch || identities.size > 1 || matchedPath === null) {
        summary.skipped++;
        continue;
      }
      summary.matched++;

      const fullPath = join(
        agyDir,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
      const fallbackPath = join(
        agyDir,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      let filePath: string | null = null;
      let degradedFallback = false;
      if (existsSync(fullPath)) {
        filePath = fullPath;
      } else if (existsSync(fallbackPath)) {
        filePath = fallbackPath;
        degradedFallback = true;
      }
      if (!filePath) {
        summary.metadataOnly++;
        continue;
      }
      const nonTopLevel =
        row.non_top_level === 1 ||
        row.non_top_level === true ||
        row.non_top_level === "1";
      const parentId =
        typeof row.parent_conversation_id === "string" &&
        row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : null;
      const title =
        typeof row.title === "string" && row.title.trim()
          ? row.title.trim()
          : null;
      sessions.push({
        source: "agy",
        sessionId: `agy:${conversationId}`,
        filePath,
        cwd: matchedPath,
        gitBranch: null,
        title,
        isSubagent: nonTopLevel,
        parentSession: parentId ? `agy:${parentId}` : null,
        ...(degradedFallback ? { degradedFallback: true } : {}),
      });
    }
    summary.indexed = sessions.length;
    return { sessions, summary, authoritative: true };
  } catch {
    summary.incomplete = true;
    return { sessions: [], summary, authoritative: false };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
      }
    }
  }
}

export function parseAgyTranscriptFile(
  candidate: DiscoveredExternalSession,
  branchGuess: string | null,
): ParsedSessionFile {
  const {
    records,
    syncedByteOffset,
    hasTrailingPartialLine,
    malformedInteriorLines,
  } = scanRawJsonlFile(candidate.filePath);
  const entries: ParsedSessionEntry[] = [];
  const milestones: ParsedMilestone[] = [];
  const seenEntryIds = new Set<string>();
  let prevId: string | null = null;
  let seq = 0;

  for (const scanned of records) {
    const rec =
      scanned.rec && typeof scanned.rec === "object"
        ? (scanned.rec as Record<string, unknown>)
        : {};
    seq++;
    const stepValue = rec.step_index;
    const baseId =
      typeof stepValue === "string" || typeof stepValue === "number"
        ? `step-${String(stepValue)}`
        : `step-${seq}`;
    let entryId = baseId;
    let dup = 1;
    while (seenEntryIds.has(entryId)) {
      dup++;
      entryId = `${baseId}#${dup}`;
    }
    seenEntryIds.add(entryId);

    const recType = typeof rec.type === "string" ? rec.type : "unknown";
    const timestamp = normalizeTimestamp(rec.created_at ?? rec.timestamp);
    let entryType = "unknown";
    let role: string | null = null;
    let textContent = "";
    let thinkingContent = "";
    let toolName: string | null = null;
    let targetFiles: string[] = [];
    let isError = false;
    let errorSummary = "";
    let model: string | null = null;
    let isSubstantiveUser: boolean | undefined = undefined;

    if (recType === "USER_INPUT") {
      entryType = "message";
      role = "user";
      textContent = valueToText(rec.content);
      const source =
        typeof rec.source === "string" && rec.source.trim()
          ? rec.source
          : undefined;
      isSubstantiveUser = source
        ? source === "USER_EXPLICIT" && /\S/.test(textContent)
        : /\S/.test(textContent);
    } else if (recType === "PLANNER_RESPONSE") {
      entryType = "message";
      role = "assistant";
      textContent = valueToText(rec.content);
      thinkingContent = valueToText(rec.thinking);
      model = typeof rec.model === "string" ? rec.model : null;
      const names: string[] = [];
      const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      for (const call of calls) {
        if (!call || typeof call !== "object") continue;
        const c = call as Record<string, unknown>;
        if (typeof c.name === "string" && c.name.trim()) names.push(c.name);
        extractFilesFromArgs(c.args, targetFiles);
      }
      toolName = names.length > 0 ? uniqueStrings(names).join(",") : null;
      targetFiles = uniqueStrings(targetFiles);
    } else if (recType === "GENERIC") {
      entryType = "message";
      role = "toolResult";
      const status = typeof rec.status === "string" ? rec.status : "";
      isError =
        (typeof rec.exit_code === "number" && rec.exit_code !== 0) ||
        status === "ERROR" ||
        status === "FAILED" ||
        Boolean(rec.error);
      if (isError) {
        errorSummary = clipChars(
          valueToText(rec.error || rec.content),
          600,
        );
      }
    } else if (recType === "CHECKPOINT") {
      entryType = "compaction";
      role = "summary";
      textContent =
        valueToText(rec.content) || valueToText(rec.summary);
      if (textContent.trim()) {
        milestones.push({
          milestoneId: `entry:${candidate.sessionId}:${entryId}`,
          kind: "compaction",
          timestamp: timestamp ?? "",
          sessionId: candidate.sessionId,
          entryId,
          gitBranch: branchGuess,
          commitSha: null,
          title: `Compaction: ${firstLine(textContent, 100)}`,
          summary: textContent.trim(),
          files: [],
        });
      }
    } else if (recType === "ERROR_MESSAGE") {
      entryType = "message";
      role = "toolResult";
      isError = true;
      errorSummary = clipChars(
        valueToText(rec.content || rec.error),
        600,
      );
    } else if (recType === "SYSTEM_MESSAGE") {
      entryType = "message";
      role = "system";
    } else {
      entryType = recType;
      role = null;
      textContent = valueToText(rec.content);
    }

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
    source: "agy",
    isSubagent: candidate.isSubagent,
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
    milestones,
    hasTrailingPartialLine,
    malformedInteriorLines,
  };
}

export function extractAgyRawToolText(rawLine: string): string {
  let rec: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawLine) as unknown;
    if (!parsed || typeof parsed !== "object") return "";
    rec = parsed as Record<string, unknown>;
  } catch {
    return "";
  }
  let text = valueToText(rec.content);
  if (!text) text = valueToText(rec.error);
  if (Array.isArray(rec.media) && rec.media.length > 0) {
    text = `${text}${text ? "\n" : ""}[media: ${rec.media.length} item(s)]`;
  }
  return text;
}

function reconcileAgyToolCalls(params: {
  sessionId: string;
  filePath: string;
  chainRows: ToolReconciliationEntry[];
}): ToolReconciliationResult {
  const { filePath, chainRows } = params;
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

  let totalToolCalls = 0;
  let observedRunning = 0;
  let lastPlannerCalls: number | null = null;
  let followingResults = 0;
  for (const row of scanned) {
    const rawLine = readRawLineAtOffset(
      filePath,
      row.byteOffset,
      row.byteLength,
    );
    if (rawLine === null) {
      return {
        toolCallState: "unknown",
        pendingToolCalls: [],
        warnings: [
          "Agy raw transcript line could not be read; verify live workspace state before retrying side-effectful actions.",
        ],
      };
    }
    if (hashRawLine(rawLine.trim()) !== row.lineHash) {
      return {
        toolCallState: "unknown",
        pendingToolCalls: [],
        warnings: [
          "Agy raw transcript line hash mismatch; verify live workspace state before retrying side-effectful actions.",
        ],
      };
    }
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawLine) as unknown;
      if (!parsed || typeof parsed !== "object") throw new Error("not object");
      rec = parsed as Record<string, unknown>;
    } catch {
      return {
        toolCallState: "unknown",
        pendingToolCalls: [],
        warnings: [
          "Agy raw transcript line is not valid JSON; verify live workspace state before retrying side-effectful actions.",
        ],
      };
    }
    const recType = typeof rec.type === "string" ? rec.type : "";
    if (recType === "PLANNER_RESPONSE") {
      const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls.length : 0;
      totalToolCalls += calls;
      lastPlannerCalls = calls;
      followingResults = 0;
    } else if (recType === "GENERIC" || recType === "ERROR_MESSAGE") {
      if (
        recType === "GENERIC" &&
        typeof rec.status === "string" &&
        rec.status.toUpperCase() === "RUNNING"
      ) {
        observedRunning++;
      }
      if (lastPlannerCalls !== null) followingResults++;
    }
  }

  if (totalToolCalls === 0 && observedRunning === 0 && !scanCapExceeded) {
    return { toolCallState: "settled", pendingToolCalls: [], warnings: [] };
  }

  const counts: string[] = [];
  if (observedRunning > 0) counts.push(`observedRunning=${observedRunning}`);
  counts.push(`lastPlannerToolCalls=${lastPlannerCalls ?? 0}`);
  counts.push(`followingResults=${followingResults}`);
  const scanNote = scanCapExceeded ? "; scan window exceeded" : "";
  return {
    toolCallState: "unknown",
    pendingToolCalls: [],
    warnings: [
      `Agy tool calls have no correlation IDs (${counts.join(", ")}${scanNote}); verify live workspace state before retrying side-effectful actions.`,
    ],
  };
}

export const agyAdapter: SessionSourceAdapter = {
  source: "agy",
  extractRawToolText: extractAgyRawToolText,
  reconcileToolCalls: reconcileAgyToolCalls,
};
