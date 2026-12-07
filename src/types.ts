export type NoteKind = "decision" | "idea" | "deadend" | "note";

export type MilestoneKind =
  | NoteKind
  | "compaction"
  | "branch_summary"
  | "label"
  | "git_commit";

export type SearchScope =
  | "dialogue"
  | "thinking"
  | "tool"
  | "summary"
  | "note"
  | "git"
  | "all";

export interface ProjectLocation {
  cwd: string;
  isGitRepo: boolean;
  gitCommonDir: string | null;
  gitTopLevel: string | null;
  gitBranch: string | null;
  dbPath: string;
  worktreeCwds: string[];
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
  rawJson: string;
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
}

export interface ParsedSessionFile {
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
  entries: ParsedSessionEntry[];
  milestones: ParsedMilestone[];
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
}
