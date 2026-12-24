export const NOTE_KINDS = ["decision", "idea", "deadend", "note"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

const NOTE_KIND_SET: ReadonlySet<string> = new Set(NOTE_KINDS);

export function isNoteKind(value: string): value is NoteKind {
  return NOTE_KIND_SET.has(value);
}

export const NOTE_STATUSES = ["active", "superseded", "resolved"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

const NOTE_STATUS_SET: ReadonlySet<string> = new Set(NOTE_STATUSES);

export function isNoteStatus(value: string): value is NoteStatus {
  return NOTE_STATUS_SET.has(value);
}

export const SESSION_SOURCES = ["pi", "agy", "codex"] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

const SESSION_SOURCE_SET: ReadonlySet<string> = new Set(SESSION_SOURCES);

export function isSessionSource(value: string): value is SessionSource {
  return SESSION_SOURCE_SET.has(value);
}

export type MilestoneKind =
  | NoteKind
  | "compaction"
  | "branch_summary"
  | "label"
  | "git_commit";

export const SEARCH_SCOPES = [
  "dialogue",
  "thinking",
  "tool",
  "summary",
  "note",
  "git",
  "all",
] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

const SEARCH_SCOPE_SET: ReadonlySet<string> = new Set(SEARCH_SCOPES);

export function isSearchScope(value: string): value is SearchScope {
  return SEARCH_SCOPE_SET.has(value);
}

export interface ProjectLocation {
  cwd: string;
  isGitRepo: boolean;
  gitCommonDir: string | null;
  gitTopLevel: string | null;
  gitBranch: string | null;
  dbPath: string;
  worktreeCwds: string[];
  /**
   * Normalized worktree root path -> branch name, or explicit null for a
   * detached/bare worktree. Missing keys mean branch state is unknown.
   */
  worktreeBranches: Map<string, string | null>;
}

export interface ParsedSessionEntry {
  seq: number;
  entryId: string;
  parentId: string | null;
  entryType: string;
  role: string | null;
  timestamp: string | null;
  isActiveBranch: boolean;
  textContent: string;
  thinkingContent: string;
  toolName: string | null;
  targetFiles: string[];
  isError: boolean;
  errorSummary: string;
  model: string | null;
  byteOffset: number;
  byteLength: number;
  lineHash: string;
  skipDialogueFts?: boolean;
  isSubstantiveUser?: boolean;
}

export interface ParsedMilestone {
  milestoneId: string;
  kind: MilestoneKind;
  timestamp: string;
  sessionId: string | null;
  entryId: string | null;
  gitBranch: string | null;
  commitSha: string | null;
  title: string;
  summary: string;
  files: string[];
  status?: NoteStatus;
  supersedesId?: string | null;
  /** Stable L2 event identity for a pin created by the extension. */
  pinId?: string | null;
}

export interface ParsedSessionFile {
  source?: SessionSource;
  isSubagent?: boolean;
  sessionId: string;
  cwd: string;
  filePath: string;
  sessionName: string | null;
  parentSession: string | null;
  startedAt: string | null;
  endedAt: string | null;
  entryCount: number;
  turnCount: number;
  branchCount: number;
  firstUserMsg: string | null;
  touchedFiles: string[];
  syncedByteOffset: number;
  firstEntryHash: string | null;
  lastEntryHash: string | null;
  entries: ParsedSessionEntry[];
  milestones: ParsedMilestone[];
  hasTrailingPartialLine?: boolean;
  malformedInteriorLines?: number;
}

export interface GitCommitRecord {
  sha: string;
  shortSha: string;
  timestamp: string;
  author: string;
  refs: string;
  subject: string;
  body: string;
  files: string[];
}

export interface ExternalSourceSyncSummary {
  discovered: number;
  matched: number;
  indexed: number;
  skipped: number;
  metadataOnly: number;
  incomplete: boolean;
}

export interface SyncStats {
  dbPath: string;
  worktreesScanned: number;
  sessionsSynced: number;
  sessionsSkipped: number;
  sessionsRemoved: number;
  gitCommitsSynced: number;
  /** Worktree registrations adopted from a pre-repository database on this pass. */
  legacyWorktreesImported: number;
  legacyDatabases: string[];
  totalSessions: number;
  totalEntries: number;
  totalMilestones: number;
  totalGitCommits: number;
  durationMs: number;
  externalSources?: Partial<
    Record<Exclude<SessionSource, "pi">, ExternalSourceSyncSummary>
  >;
}
