import { existsSync } from "node:fs";
import {
  extractTextFromContent,
  hashRawLine,
  readRawLineAtOffset,
} from "../session-parser.ts";
import type { SessionSource } from "../types.ts";
import { agyAdapter } from "./agy.ts";
import { codexAdapter } from "./codex.ts";
import type {
  SessionSourceAdapter,
  ToolReconciliationEntry,
  ToolReconciliationResult,
} from "./types.ts";

type PendingRef = ToolReconciliationResult["pendingToolCalls"][number];

function extractPiRawToolText(rawLine: string): string {
  try {
    const rec = JSON.parse(rawLine) as {
      message?: { content?: unknown };
    };
    return extractTextFromContent(rec.message?.content).text;
  } catch {
    return "";
  }
}

interface VerifiedToolEntry {
  ok: boolean;
  reason: string;
  calls: PendingRef[];
  returned: string[];
}

function verifyPiToolEntry(
  row: ToolReconciliationEntry,
  filePath: string,
): VerifiedToolEntry {
  const calls: PendingRef[] = [];
  const returned: string[] = [];
  const rawLine = readRawLineAtOffset(
    filePath,
    row.byteOffset,
    row.byteLength,
  );
  if (rawLine === null) {
    return { ok: false, reason: "unreadable raw JSONL line", calls, returned };
  }
  if (hashRawLine(rawLine.trim()) !== row.lineHash) {
    return {
      ok: false,
      reason: "raw JSONL line hash mismatch",
      calls,
      returned,
    };
  }
  let rec: {
    id?: unknown;
    message?: {
      role?: unknown;
      content?: unknown;
      toolCallId?: unknown;
    };
  };
  try {
    rec = JSON.parse(rawLine) as typeof rec;
  } catch {
    return {
      ok: false,
      reason: "raw JSONL line is not valid JSON",
      calls,
      returned,
    };
  }
  if (rec.id !== undefined && rec.id !== row.entryId) {
    return {
      ok: false,
      reason: "raw JSONL entry id mismatch",
      calls,
      returned,
    };
  }
  if (rec.message?.role !== row.role) {
    return {
      ok: false,
      reason: "raw JSONL role mismatch",
      calls,
      returned,
    };
  }
  if (row.role === "assistant") {
    const content = rec.message.content;
    if (content !== undefined && !Array.isArray(content)) {
      return {
        ok: false,
        reason: "assistant content is not an array",
        calls,
        returned,
      };
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "toolCall") continue;
      if (typeof b.id !== "string" || !b.id.trim()) {
        return {
          ok: false,
          reason: "assistant toolCall is missing an id",
          calls,
          returned,
        };
      }
      if (typeof b.name !== "string" || !b.name.trim()) {
        return {
          ok: false,
          reason: "assistant toolCall is missing a name",
          calls,
          returned,
        };
      }
      calls.push({
        entryId: row.entryId,
        seq: row.seq,
        callId: b.id,
        toolName: b.name,
      });
    }
  } else if (row.role === "toolResult") {
    const toolCallId = rec.message.toolCallId;
    if (typeof toolCallId !== "string" || !toolCallId.trim()) {
      return {
        ok: false,
        reason: "toolResult is missing toolCallId",
        calls,
        returned,
      };
    }
    returned.push(toolCallId);
  }
  return { ok: true, reason: "", calls, returned };
}

function reconcilePiToolCalls(params: {
  sessionId: string;
  filePath: string;
  chainRows: ToolReconciliationEntry[];
}): ToolReconciliationResult {
  const { sessionId, filePath, chainRows } = params;
  if (chainRows.length > 0 && !existsSync(filePath)) {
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
  const openCalls = new Map<string, PendingRef>();
  let failureReason: string | null = null;
  let duplicateCallId = false;
  for (const row of scanned) {
    const verified = verifyPiToolEntry(row, filePath);
    for (const call of verified.calls) {
      if (emittedCallIds.has(call.callId)) duplicateCallId = true;
      emittedCallIds.add(call.callId);
      openCalls.set(call.callId, call);
    }
    for (const id of verified.returned) openCalls.delete(id);
    if (!verified.ok && failureReason === null) failureReason = verified.reason;
  }
  if (duplicateCallId) failureReason = "duplicate toolCall id";
  const pending = Array.from(openCalls.values());

  if (failureReason !== null) {
    return {
      toolCallState: "unknown",
      pendingToolCalls: pending,
      warnings: [
        `Tool-call reconciliation could not be verified (${failureReason}); inspect raw session evidence before retrying side-effectful operations.`,
      ],
    };
  }
  if (scanCapExceeded) {
    return {
      toolCallState: "unknown",
      pendingToolCalls: pending,
      warnings: [
        "Tool-call reconciliation scan window was exceeded; unresolved tool calls may exist outside the last 80 tool entries.",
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

export const piAdapter: SessionSourceAdapter = {
  source: "pi",
  extractRawToolText: extractPiRawToolText,
  reconcileToolCalls: reconcilePiToolCalls,
};

export function getSourceAdapter(source: SessionSource | string): SessionSourceAdapter {
  if (source === "agy") return agyAdapter;
  if (source === "codex") return codexAdapter;
  return piAdapter;
}

export { agyAdapter, codexAdapter };
export {
  discoverAgySessions,
  parseAgyTranscriptFile,
  resolveAgyDir,
} from "./agy.ts";
export {
  clearCodexHeaderCache,
  discoverCodexSessions,
  parseCodexRolloutFile,
  resolveCodexDir,
} from "./codex.ts";
export type {
  DiscoveredExternalSession,
  ExternalDiscoveryResult,
  SessionSourceAdapter,
  ToolReconciliationEntry,
  ToolReconciliationResult,
} from "./types.ts";
export { doesPathBelongToProject, resolveNearestGitCommonDir } from "./project-match.ts";
