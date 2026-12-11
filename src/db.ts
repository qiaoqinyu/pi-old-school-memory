import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export const SCHEMA_VERSION = 2;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
  cwd TEXT PRIMARY KEY,
  session_dir TEXT NOT NULL,
  last_branch TEXT,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  git_branch TEXT,
  session_name TEXT,
  parent_session TEXT,
  started_at TEXT,
  ended_at TEXT,
  entry_count INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  branch_count INTEGER NOT NULL DEFAULT 1,
  first_user_msg TEXT,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  file_mtime_ms REAL NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  parent_id TEXT,
  entry_type TEXT NOT NULL,
  role TEXT,
  timestamp TEXT,
  is_active_branch INTEGER NOT NULL DEFAULT 1,
  text_content TEXT NOT NULL DEFAULT '',
  thinking_content TEXT NOT NULL DEFAULT '',
  tool_name TEXT,
  target_files TEXT NOT NULL DEFAULT '[]',
  is_error INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT NOT NULL DEFAULT '',
  model TEXT,
  raw_json TEXT NOT NULL,
  UNIQUE(session_id, entry_id)
);

CREATE INDEX IF NOT EXISTS idx_entries_session_seq ON entries(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_entries_session_parent ON entries(session_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_entries_timestamp ON entries(timestamp);
CREATE INDEX IF NOT EXISTS idx_entries_type_role ON entries(entry_type, role);

CREATE TABLE IF NOT EXISTS milestones (
  milestone_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  session_id TEXT,
  entry_id TEXT,
  git_branch TEXT,
  commit_sha TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_milestones_ts ON milestones(timestamp);
CREATE INDEX IF NOT EXISTS idx_milestones_kind ON milestones(kind);
CREATE INDEX IF NOT EXISTS idx_milestones_session ON milestones(session_id);

CREATE TABLE IF NOT EXISTS git_commits (
  sha TEXT PRIMARY KEY,
  short_sha TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  refs TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_git_commits_ts ON git_commits(timestamp);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  doc_id UNINDEXED,
  scope UNINDEXED,
  session_id UNINDEXED,
  entry_id UNINDEXED,
  timestamp UNINDEXED,
  is_active_branch UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);
`;

function getUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as
    | { user_version: number }
    | undefined;
  return row?.user_version ?? 0;
}

export function openMemoryDb(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");

  // DDL only runs on a database older than this code (~3ms saved per open). A
  // newer database is left alone rather than having its version lowered. Re-read
  // user_version inside BEGIN IMMEDIATE so two concurrent openers cannot both
  // run the v1 -> v2 wipe.
  if (getUserVersion(db) < SCHEMA_VERSION) {
    runInTransaction(db, () => {
      const version = getUserVersion(db);
      if (version >= SCHEMA_VERSION) return;
      db.exec(SCHEMA_SQL);
      if (version === 1) {
        // v2 stopped writing the session title into every entry's FTS title.
        // Dropping the session rows makes the next sync re-index every session
        // from its log; milestones, notes and commits are unaffected.
        db.exec("DELETE FROM memory_fts WHERE scope IN ('dialogue', 'thinking', 'tool');");
        db.exec("DELETE FROM entries;");
        db.exec("DELETE FROM sessions;");
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  }

  return db;
}

export function openReadOnlyMemoryDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA query_only = ON;");
  return db;
}

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(
    key,
    value,
  );
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors if transaction already aborted
    }
    throw err;
  }
}

export interface MemoryStatements {
  deleteEntries: StatementSync;
  deleteMilestones: StatementSync;
  deleteFts: StatementSync;
  deleteSession: StatementSync;
  upsertWorktree: StatementSync;
  upsertSession: StatementSync;
  insertEntry: StatementSync;
  insertFts: StatementSync;
  upsertMilestone: StatementSync;
  upsertGitCommit: StatementSync;
  updateGitCommitRefs: StatementSync;
  updateGitMilestoneBranch: StatementSync;
  selectRawJsonAtSeq: StatementSync;
  updateEntryActive: StatementSync;
  selectActiveEntryIds: StatementSync;
  selectSessionMilestones: StatementSync;
}

/** Statements are prepared once per sync instead of once per session file. */
export function prepareMemoryStatements(db: DatabaseSync): MemoryStatements {
  return {
    deleteEntries: db.prepare("DELETE FROM entries WHERE session_id = ?"),
    deleteMilestones: db.prepare("DELETE FROM milestones WHERE session_id = ?"),
    deleteFts: db.prepare("DELETE FROM memory_fts WHERE session_id = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE session_id = ?"),
    upsertWorktree: db.prepare(
      `INSERT INTO worktrees (cwd, session_dir, last_branch, last_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(cwd) DO UPDATE SET
         session_dir = excluded.session_dir,
         last_branch = COALESCE(excluded.last_branch, worktrees.last_branch),
         last_seen_at = excluded.last_seen_at`,
    ),
    upsertSession: db.prepare(
      `INSERT OR REPLACE INTO sessions (
        session_id, cwd, file_path, git_branch, session_name, parent_session,
        started_at, ended_at, entry_count, turn_count, branch_count,
        first_user_msg, touched_files_json, file_mtime_ms, file_size, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertEntry: db.prepare(
      `INSERT OR REPLACE INTO entries (
        session_id, seq, entry_id, parent_id, entry_type, role, timestamp,
        is_active_branch, text_content, thinking_content, tool_name,
        target_files, is_error, error_summary, model, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertFts: db.prepare(
      `INSERT INTO memory_fts (
        doc_id, scope, session_id, entry_id, timestamp, is_active_branch, title, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    upsertMilestone: db.prepare(
      `INSERT OR REPLACE INTO milestones (
        milestone_id, kind, timestamp, session_id, entry_id, git_branch,
        commit_sha, title, summary, files_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    upsertGitCommit: db.prepare(
      `INSERT OR REPLACE INTO git_commits (
        sha, short_sha, timestamp, author, refs, subject, body, files_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateGitCommitRefs: db.prepare(
      "UPDATE git_commits SET refs = ? WHERE sha = ?",
    ),
    updateGitMilestoneBranch: db.prepare(
      "UPDATE milestones SET git_branch = ? WHERE milestone_id = ?",
    ),
    selectRawJsonAtSeq: db.prepare(
      "SELECT raw_json FROM entries WHERE session_id = ? AND seq = ?",
    ),
    updateEntryActive: db.prepare(
      "UPDATE entries SET is_active_branch = ? WHERE session_id = ? AND entry_id = ?",
    ),
    selectActiveEntryIds: db.prepare(
      "SELECT entry_id FROM entries WHERE session_id = ? AND is_active_branch = 1",
    ),
    selectSessionMilestones: db.prepare(
      "SELECT milestone_id, entry_id, title, summary FROM milestones WHERE session_id = ?",
    ),
  };
}

/**
 * FTS5 keeps superseded index segments after every document update, so repeated
 * re-indexing of the same sessions inflates the database (measured: 114MB ->
 * 170MB over four full re-syncs). Merging segments and then vacuuming brings it
 * back to 113MB, at ~1.1s on a 170MB database. Only worth running on an explicit
 * full re-sync.
 */
export function compactMemoryDb(db: DatabaseSync): void {
  try {
    db.exec("INSERT INTO memory_fts(memory_fts) VALUES('optimize');");
    db.exec("VACUUM;");
  } catch {
    // Compaction is best-effort: a locked or short-on-space database is fine.
  }
}

export const MEMORY_DB_SCHEMA_SUMMARY = `Tables:
- worktrees(cwd, session_dir, last_branch, last_seen_at)
- sessions(session_id, cwd, file_path, git_branch, session_name, parent_session, started_at, ended_at, entry_count, turn_count, branch_count, first_user_msg, touched_files_json, file_mtime_ms, file_size, synced_at)
- entries(id, session_id, seq, entry_id, parent_id, entry_type, role, timestamp, is_active_branch, text_content, thinking_content, tool_name, target_files, is_error, error_summary, model, raw_json) -- UNIQUE(session_id, entry_id)
- milestones(milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary, files_json) -- kind IN ('decision','idea','deadend','note','compaction','branch_summary','label','git_commit')
- git_commits(sha, short_sha, timestamp, author, refs, subject, body, files_json) -- timestamp is UTC ISO-8601
- memory_fts(doc_id, scope, session_id, entry_id, timestamp, is_active_branch, title, body) -- FTS5 trigram index; scope IN ('dialogue','thinking','tool','summary','note','git')`;
