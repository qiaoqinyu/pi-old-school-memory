import type {
  ExternalSourceSyncSummary,
  ProjectLocation,
  SessionSource,
} from "../types.ts";

export interface DiscoveredExternalSession {
  source: Exclude<SessionSource, "pi">;
  sessionId: string;
  filePath: string;
  cwd: string;
  gitBranch: string | null;
  title: string | null;
  isSubagent: boolean;
  parentSession: string | null;
  degradedFallback?: boolean;
}

export interface ExternalDiscoveryResult {
  sessions: DiscoveredExternalSession[];
  summary: ExternalSourceSyncSummary;
  authoritative: boolean;
}

export interface ToolReconciliationEntry {
  seq: number;
  entryId: string;
  entryType: string;
  role: string | null;
  toolName: string | null;
  byteOffset: number;
  byteLength: number;
  lineHash: string;
}

export interface ToolReconciliationResult {
  toolCallState: "settled" | "pending" | "unknown";
  pendingToolCalls: Array<{
    entryId: string;
    seq: number;
    callId: string;
    toolName: string;
  }>;
  warnings: string[];
  sourceMissing?: boolean;
}

export interface SessionSourceAdapter {
  source: SessionSource;
  extractRawToolText(rawLine: string): string;
  reconcileToolCalls(params: {
    sessionId: string;
    filePath: string;
    chainRows: ToolReconciliationEntry[];
  }): ToolReconciliationResult;
}

export type { ProjectLocation };
