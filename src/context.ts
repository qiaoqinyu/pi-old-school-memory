import type { DatabaseSync } from "node:sqlite";
import { computeNoteStaleness } from "./queries.ts";
import type { ProjectLocation } from "./types.ts";

export type MemoryClient = "pi" | "agy" | "codex";
export const MEMORY_CLIENTS = ["pi", "agy", "codex"] as const;

const MEMORY_CLIENT_SET: ReadonlySet<string> = new Set(MEMORY_CLIENTS);

export function isMemoryClient(value: string): value is MemoryClient {
  return MEMORY_CLIENT_SET.has(value);
}

export interface L0ContextOptions {
  client?: MemoryClient;
  maxChars?: number;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /["']?(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|secret[-_]?key|client[-_]?secret|password|passwd|token|secret)["']?\s*[:=]\s*["']?[^\s"',;}{]{4,}/i,
];

export function sanitizeL0Text(
  raw: string | null | undefined,
  maxChars?: number,
): { text: string | null; redacted: boolean } {
  if (raw === null || raw === undefined) return { text: null, redacted: false };
  const value = String(raw);
  // Secret checks run on the untruncated value so secrets past any clip point
  // are still caught.
  if (SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    return { text: null, redacted: true };
  }
  let text = value
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/</g, "[")
    .replace(/>/g, "]");
  if (maxChars !== undefined && text.length > maxChars) {
    text =
      maxChars <= 0
        ? ""
        : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  if (!text) return { text: null, redacted: false };
  return { text, redacted: false };
}

function safeField(raw: string | null | undefined, maxChars?: number): string {
  const result = sanitizeL0Text(raw, maxChars);
  if (result.redacted) return "(redacted)";
  return result.text ?? "";
}

function safeDate(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "unknown";
  const match = /^\d{4}-\d{2}-\d{2}/.exec(raw);
  return match ? match[0] : "unknown";
}

interface ClientCommands {
  resume: string;
  list: string;
  search: string;
  read: string;
  sql: string;
  pin: string;
}

const CLIENT_COMMANDS: Record<MemoryClient, ClientCommands> = {
  pi: {
    resume: "memory_resume",
    list: "memory_list_sessions",
    search: "memory_search",
    read: "memory_read",
    sql: "memory_sql",
    pin: "memory_pin",
  },
  agy: {
    resume: "pi-old-school-memory resume",
    list: "pi-old-school-memory sessions",
    search: "pi-old-school-memory search",
    read: "pi-old-school-memory read",
    sql: "pi-old-school-memory sql",
    pin: "pi-old-school-memory pin",
  },
  codex: {
    resume: "pi-old-school-memory resume",
    list: "pi-old-school-memory sessions",
    search: "pi-old-school-memory search",
    read: "pi-old-school-memory read",
    sql: "pi-old-school-memory sql",
    pin: "pi-old-school-memory pin",
  },
};

interface L0SessionRow {
  session_id: string;
  source: string;
  git_branch: string | null;
  session_name: string | null;
  started_at: string | null;
  ended_at: string | null;
  turn_count: number;
}

function sessionsHasColumn(db: DatabaseSync, column: string): boolean {
  const rows = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function selectL0RecentSessions(
  db: DatabaseSync,
  gitBranch: string | null,
): L0SessionRow[] {
  const totalLimit = 5;
  const sourceExpr = sessionsHasColumn(db, "source")
    ? "source"
    : "'pi' AS source";
  if (!gitBranch) {
    return db
      .prepare(
        `SELECT session_id, ${sourceExpr}, git_branch, session_name, started_at, ended_at, turn_count
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(totalLimit) as unknown as L0SessionRow[];
  }

  const branchRows = db
    .prepare(
      `SELECT session_id, ${sourceExpr}, git_branch, session_name, started_at, ended_at, turn_count
       FROM sessions
       WHERE git_branch = ?
       ORDER BY COALESCE(ended_at, started_at) DESC
       LIMIT 3`,
    )
    .all(gitBranch) as unknown as L0SessionRow[];

  const result: L0SessionRow[] = [...branchRows];
  const seen = new Set(result.map((r) => r.session_id));

  const remaining = totalLimit - result.length;
  if (remaining > 0) {
    const otherRows = db
      .prepare(
        `SELECT session_id, ${sourceExpr}, git_branch, session_name, started_at, ended_at, turn_count
         FROM sessions
         WHERE git_branch IS NULL OR git_branch != ?
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(gitBranch, remaining) as unknown as L0SessionRow[];
    for (const row of otherRows) {
      if (!seen.has(row.session_id) && result.length < totalLimit) {
        seen.add(row.session_id);
        result.push(row);
      }
    }
  }

  if (result.length < totalLimit) {
    const fallbackRows = db
      .prepare(
        `SELECT session_id, ${sourceExpr}, git_branch, session_name, started_at, ended_at, turn_count
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(totalLimit) as unknown as L0SessionRow[];
    for (const row of fallbackRows) {
      if (!seen.has(row.session_id) && result.length < totalLimit) {
        seen.add(row.session_id);
        result.push(row);
      }
    }
  }

  return result;
}

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function buildL0PromptContext(
  db: DatabaseSync,
  location: ProjectLocation,
  options: L0ContextOptions = {},
): string {
  const client = options.client ?? "pi";
  const maxChars = options.maxChars ?? 2000;
  const commands = CLIENT_COMMANDS[client];

  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM worktrees) AS wt_count,
        (SELECT COUNT(*) FROM sessions) AS session_count,
        (SELECT COUNT(*) FROM milestones WHERE kind IN ('decision','idea','deadend','note')) AS note_count,
        (SELECT COUNT(*) FROM milestones WHERE kind = 'branch_summary') AS branch_summary_count,
        (SELECT COUNT(*) FROM git_commits) AS commit_count`,
    )
    .get() as {
    wt_count: number;
    session_count: number;
    note_count: number;
    branch_summary_count: number;
    commit_count: number;
  };

  const recentSessions = selectL0RecentSessions(db, location.gitBranch);
  const recentNotes = db
    .prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, files_json
       FROM milestones
       WHERE kind IN ('decision', 'idea', 'deadend', 'note')
         AND status NOT IN ('superseded', 'resolved')
       ORDER BY
         CASE WHEN kind IN ('decision', 'deadend') THEN 0 ELSE 1 END ASC,
         CASE WHEN ? IS NOT NULL AND git_branch = ? THEN 0 ELSE 1 END ASC,
         timestamp DESC
       LIMIT 6`,
    )
    .all(location.gitBranch, location.gitBranch) as Array<{
    milestone_id: string;
    kind: string;
    timestamp: string;
    session_id: string | null;
    entry_id: string | null;
    git_branch: string | null;
    commit_sha: string | null;
    title: string;
    files_json: string;
  }>;

  const dbPath = safeField(location.dbPath) || "(unknown)";
  const headerLines = [
    "<project_memory>",
    `Lossless project memory DB (${dbPath}) spans ${counts.session_count} sessions across ${counts.wt_count} worktree(s), ${counts.note_count} pinned note(s), ${counts.branch_summary_count} abandoned-branch summary(ies), and ${counts.commit_count} git commit(s).`,
    `Use \`${commands.list}\`, \`${commands.search}\`, \`${commands.read}\`, and \`${commands.sql}\` to inspect past reasoning, rejected branches, experiment outputs, and commits verbatim on demand. Use \`${commands.pin}\` when the user makes a key decision, discovers an insight, or hits an instructive dead-end worth citing in future articles/reports.`,
    `When the user asks to continue prior work (e.g. "继续" / "continue"), call \`${commands.resume}\` first to inspect historical evidence before acting.`,
    `Verify cited files on the current branch before relying on a stale note, and pass \`supersedes\` to \`${commands.pin}\` when reversing a prior decision.`,
  ];
  const footer = "</project_memory>";

  const sessionLines = recentSessions.map((s) => {
    const date = safeDate(s.started_at ?? s.ended_at);
    const sessionId = safeField(s.session_id) || "(unknown)";
    const sourceTag =
      s.source && s.source !== "pi" && safeField(s.source)
        ? ` [${safeField(s.source)}]`
        : "";
    const branch = s.git_branch ? safeField(s.git_branch, 80) : "";
    const br = branch ? ` [${branch}]` : "";
    const name = sanitizeL0Text(s.session_name, 100);
    const topic = name.redacted
      ? "(redacted)"
      : (name.text ?? "(untitled)");
    return `- ${date} ${sessionId}${sourceTag}${br} (${s.turn_count} turns): ${topic}`;
  });

  const noteLines = recentNotes.map((n) => {
    const date = safeDate(n.timestamp);
    const milestoneId = safeField(n.milestone_id) || "(unknown)";
    const sessionId = n.session_id ? safeField(n.session_id) : null;
    const entryId = n.entry_id ? safeField(n.entry_id) : null;
    const ref = sessionId
      ? ` (${sessionId}${entryId ? `#${entryId}` : ""}, id=${milestoneId})`
      : ` (id=${milestoneId})`;
    const title = safeField(n.title, 200) || "(untitled)";
    const staleness = computeNoteStaleness(db, {
      timestamp: n.timestamp,
      commitSha: n.commit_sha,
      files: parseStringArray(n.files_json),
    });
    let staleTag = "";
    if (staleness) {
      const files = staleness.changedFiles
        .map((file) => safeField(file) || "(redacted)")
        .slice(0, 3);
      staleTag = ` [stale: ${staleness.commitsSince} commit(s) modified ${files.join(", ")}${staleness.changedFiles.length > 3 ? ", ..." : ""}]`;
    }
    return `- ${date}${ref}: ${title}${staleTag}`;
  });

  const render = (sessions: string[], notes: string[]): string => {
    const lines = [...headerLines];
    if (sessions.length > 0) {
      lines.push("Recent sessions:", ...sessions);
    }
    if (notes.length > 0) {
      lines.push("Active pinned notes:", ...notes);
    }
    lines.push(footer);
    return lines.join("\n");
  };

  const minimal = render([], []);
  if (minimal.length > maxChars) return "";

  const chosenSessions: string[] = [];
  const chosenNotes: string[] = [];
  const tryAdd = (list: string[], line: string): boolean => {
    const nextSessions = list === chosenSessions ? [...chosenSessions, line] : chosenSessions;
    const nextNotes = list === chosenNotes ? [...chosenNotes, line] : chosenNotes;
    if (render(nextSessions, nextNotes).length > maxChars) return false;
    list.push(line);
    return true;
  };

  // Reserve room for at least one active note and one recent session first.
  if (noteLines.length > 0) tryAdd(chosenNotes, noteLines[0]!);
  if (sessionLines.length > 0) tryAdd(chosenSessions, sessionLines[0]!);
  for (let i = 1; i < noteLines.length; i++) {
    tryAdd(chosenNotes, noteLines[i]!);
  }
  for (let i = 1; i < sessionLines.length; i++) {
    tryAdd(chosenSessions, sessionLines[i]!);
  }

  return render(chosenSessions, chosenNotes);
}
