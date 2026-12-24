import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { tokenizeForFts } from "./fts.ts";
import type { NoteStatus, SearchScope } from "./types.ts";

export const SCHEMA_VERSION = 5;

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
  synced_byte_offset INTEGER NOT NULL DEFAULT 0,
  first_entry_hash TEXT NOT NULL DEFAULT '',
  last_entry_hash TEXT NOT NULL DEFAULT '',
  synced_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'pi',
  is_subagent INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);
CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source);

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
  byte_offset INTEGER NOT NULL DEFAULT 0,
  byte_length INTEGER NOT NULL DEFAULT 0,
  line_hash TEXT NOT NULL DEFAULT '',
  is_substantive_user INTEGER NOT NULL DEFAULT 0,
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
  files_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  supersedes_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_milestones_ts ON milestones(timestamp);
CREATE INDEX IF NOT EXISTS idx_milestones_kind ON milestones(kind);
CREATE INDEX IF NOT EXISTS idx_milestones_session ON milestones(session_id);
CREATE INDEX IF NOT EXISTS idx_milestones_status ON milestones(status);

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

CREATE TABLE IF NOT EXISTS fts_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  entry_id TEXT NOT NULL DEFAULT '',
  seq INTEGER,
  role TEXT,
  git_branch TEXT,
  timestamp TEXT NOT NULL DEFAULT '',
  is_active_branch INTEGER NOT NULL DEFAULT 1,
  files_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE INDEX IF NOT EXISTS idx_fts_docs_session ON fts_docs(session_id);
CREATE INDEX IF NOT EXISTS idx_fts_docs_scope_ts ON fts_docs(scope, timestamp);
CREATE INDEX IF NOT EXISTS idx_fts_docs_session_entry ON fts_docs(session_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_fts_docs_branch ON fts_docs(git_branch);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title,
  body,
  content = '',
  contentless_delete = 1,
  tokenize = 'porter unicode61'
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
  const initialVersion = getUserVersion(db);
  if (initialVersion > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Database schema version ${initialVersion} is newer than supported version ${SCHEMA_VERSION}; upgrade pi-old-school-memory.`,
    );
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");

  if (initialVersion < SCHEMA_VERSION) {
    try {
      runInTransaction(db, () => {
      let version = getUserVersion(db);
      if (version > SCHEMA_VERSION) {
        throw new Error(
          `Database schema version ${version} is newer than supported version ${SCHEMA_VERSION}; upgrade pi-old-school-memory.`,
        );
      }
      if (version >= SCHEMA_VERSION) return;
      if (version === 3) {
        db.exec(
          "ALTER TABLE milestones ADD COLUMN status TEXT NOT NULL DEFAULT 'active';",
        );
        db.exec("ALTER TABLE milestones ADD COLUMN supersedes_id TEXT;");
        db.exec(
          "ALTER TABLE fts_docs ADD COLUMN status TEXT NOT NULL DEFAULT 'active';",
        );
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_milestones_status ON milestones(status);",
        );
        version = 4;
      } else if (version !== 4) {
        if (version > 0 && version < 3) {
          db.exec("DROP TABLE IF EXISTS memory_fts;");
          db.exec("DROP TABLE IF EXISTS fts_docs;");
          db.exec("DROP TABLE IF EXISTS entries;");
          db.exec("DROP TABLE IF EXISTS sessions;");
          db.exec("DROP TABLE IF EXISTS milestones;");
          db.exec("DROP TABLE IF EXISTS git_commits;");
        }
        db.exec(SCHEMA_SQL);
        if (version > 0 && version < 3) {
          db.exec(
            "DELETE FROM meta WHERE key = 'git_refs_fingerprint' OR key LIKE 'notes_log_sig:%';",
          );
        }
        version = SCHEMA_VERSION;
      }
      if (version === 4) {
        db.exec(
          "ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'pi';",
        );
        db.exec(
          "ALTER TABLE sessions ADD COLUMN is_subagent INTEGER NOT NULL DEFAULT 0;",
        );
        db.exec(
          "ALTER TABLE entries ADD COLUMN is_substantive_user INTEGER NOT NULL DEFAULT 0;",
        );
        db.exec(
          `UPDATE entries
           SET is_substantive_user = 1
           WHERE entry_type = 'message'
             AND role = 'user'
             AND trim(replace(replace(replace(text_content, char(9), ''), char(10), ''), char(13), '')) != ''`,
        );
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source);",
        );
        version = 5;
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      });
    } catch (err) {
      db.close();
      throw err;
    }
  }

  return db;
}

export function openReadOnlyMemoryDb(
  dbPath: string,
  options?: { busyTimeoutMs?: number },
): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const busyTimeoutMs = Math.max(
    0,
    Math.floor(options?.busyTimeoutMs ?? 5000),
  );
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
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

export type IndexedFtsScope = Exclude<SearchScope, "all">;

export interface FtsDocInput {
  docId: string;
  scope: IndexedFtsScope;
  sessionId: string;
  entryId: string;
  seq: number | null;
  role: string | null;
  gitBranch: string | null;
  timestamp: string;
  isActiveBranch: boolean;
  filesJson: string;
  title: string;
  body: string;
  status?: NoteStatus;
}

export interface MemoryStatements {
  deleteEntries: StatementSync;
  deleteMilestones: StatementSync;
  deleteMilestonesExceptPins: StatementSync;
  deleteMilestoneById: StatementSync;
  deleteFtsIndexBySession: StatementSync;
  deleteFtsDocsBySession: StatementSync;
  deleteFtsIndexBySessionExceptPins: StatementSync;
  deleteFtsDocsBySessionExceptPins: StatementSync;
  deleteFtsIndexByDocId: StatementSync;
  deleteFtsDocByDocId: StatementSync;
  deleteSession: StatementSync;
  upsertWorktree: StatementSync;
  upsertSession: StatementSync;
  updateSessionTail: StatementSync;
  insertEntry: StatementSync;
  insertFtsDoc: StatementSync;
  insertFtsIndex: StatementSync;
  upsertMilestone: StatementSync;
  upsertGitCommit: StatementSync;
  updateGitCommitRefs: StatementSync;
  updateGitMilestoneBranch: StatementSync;
  updateGitFtsBranch: StatementSync;
  selectEntryLocatorAtSeq: StatementSync;
  selectSessionEntryGraph: StatementSync;
  updateEntryActive: StatementSync;
  selectEntrySeq: StatementSync;
  selectProvisionalSessionPins: StatementSync;
  selectProvisionalStandalonePins: StatementSync;
  selectSessionSupersedesTargets: StatementSync;
  selectAllSessionSupersedesTargets: StatementSync;
  selectSessionMilestoneIds: StatementSync;
  selectMilestoneSupersedes: StatementSync;
  selectMilestoneForRestore: StatementSync;
  countSuperseders: StatementSync;
  updateMilestoneStatus: StatementSync;
  updateFtsStatusByDocId: StatementSync;
}

/** Statements are prepared once per sync instead of once per session file. */
export function prepareMemoryStatements(db: DatabaseSync): MemoryStatements {
  return {
    deleteEntries: db.prepare("DELETE FROM entries WHERE session_id = ?"),
    deleteMilestones: db.prepare("DELETE FROM milestones WHERE session_id = ?"),
    deleteMilestonesExceptPins: db.prepare(
      "DELETE FROM milestones WHERE session_id = ? AND milestone_id NOT LIKE 'pin:%'",
    ),
    deleteMilestoneById: db.prepare("DELETE FROM milestones WHERE milestone_id = ?"),
    deleteFtsIndexBySession: db.prepare(
      "DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM fts_docs WHERE session_id = ?)",
    ),
    deleteFtsDocsBySession: db.prepare("DELETE FROM fts_docs WHERE session_id = ?"),
    deleteFtsIndexBySessionExceptPins: db.prepare(
      `DELETE FROM memory_fts WHERE rowid IN (
         SELECT id FROM fts_docs WHERE session_id = ? AND doc_id NOT LIKE 'milestone:pin:%'
       )`,
    ),
    deleteFtsDocsBySessionExceptPins: db.prepare(
      "DELETE FROM fts_docs WHERE session_id = ? AND doc_id NOT LIKE 'milestone:pin:%'",
    ),
    deleteFtsIndexByDocId: db.prepare(
      "DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM fts_docs WHERE doc_id = ?)",
    ),
    deleteFtsDocByDocId: db.prepare("DELETE FROM fts_docs WHERE doc_id = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE session_id = ?"),
    upsertWorktree: db.prepare(
      `INSERT INTO worktrees (cwd, session_dir, last_branch, last_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(cwd) DO UPDATE SET
         session_dir = excluded.session_dir,
         last_branch = excluded.last_branch,
         last_seen_at = excluded.last_seen_at`,
    ),
    upsertSession: db.prepare(
      `INSERT OR REPLACE INTO sessions (
        session_id, cwd, file_path, git_branch, session_name, parent_session,
        started_at, ended_at, entry_count, turn_count, branch_count,
        first_user_msg, touched_files_json, file_mtime_ms, file_size,
        synced_byte_offset, first_entry_hash, last_entry_hash, synced_at,
        source, is_subagent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateSessionTail: db.prepare(
      `UPDATE sessions SET
         session_name = ?,
         started_at = ?,
         ended_at = ?,
         entry_count = ?,
         turn_count = ?,
         branch_count = ?,
         first_user_msg = ?,
         touched_files_json = ?,
         file_mtime_ms = ?,
         file_size = ?,
         synced_byte_offset = ?,
         last_entry_hash = ?,
         synced_at = ?
       WHERE session_id = ?`,
    ),
    insertEntry: db.prepare(
      `INSERT OR REPLACE INTO entries (
        session_id, seq, entry_id, parent_id, entry_type, role, timestamp,
        is_active_branch, text_content, thinking_content, tool_name,
        target_files, is_error, error_summary, model,
        byte_offset, byte_length, line_hash, is_substantive_user
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertFtsDoc: db.prepare(
      `INSERT INTO fts_docs (
        doc_id, scope, session_id, entry_id, seq, role, git_branch,
        timestamp, is_active_branch, files_json, title, body, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertFtsIndex: db.prepare(
      `INSERT INTO memory_fts (rowid, title, body) VALUES (?, ?, ?)`,
    ),
    upsertMilestone: db.prepare(
      `INSERT OR REPLACE INTO milestones (
        milestone_id, kind, timestamp, session_id, entry_id, git_branch,
        commit_sha, title, summary, files_json, status, supersedes_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    updateGitFtsBranch: db.prepare(
      "UPDATE fts_docs SET git_branch = ? WHERE doc_id = ?",
    ),
    selectEntryLocatorAtSeq: db.prepare(
      `SELECT entry_id, byte_offset, byte_length, line_hash, is_active_branch
       FROM entries WHERE session_id = ? AND seq = ?`,
    ),
    selectSessionEntryGraph: db.prepare(
      `SELECT entry_id, parent_id, entry_type, is_active_branch
       FROM entries WHERE session_id = ? ORDER BY seq ASC`,
    ),
    updateEntryActive: db.prepare(
      "UPDATE entries SET is_active_branch = ? WHERE session_id = ? AND entry_id = ?",
    ),
    selectEntrySeq: db.prepare(
      "SELECT seq FROM entries WHERE session_id = ? AND entry_id = ?",
    ),
    selectProvisionalSessionPins: db.prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch,
              commit_sha, title, summary, files_json, status, supersedes_id
       FROM milestones
       WHERE session_id = ? AND milestone_id LIKE 'pin:%'
       ORDER BY timestamp ASC, milestone_id ASC`,
    ),
    selectProvisionalStandalonePins: db.prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch,
              commit_sha, title, summary, files_json, status, supersedes_id
       FROM milestones
       WHERE session_id IS NULL AND milestone_id LIKE 'pin:standalone:%'
       ORDER BY timestamp ASC, milestone_id ASC`,
    ),
    selectSessionSupersedesTargets: db.prepare(
      `SELECT DISTINCT supersedes_id FROM milestones
       WHERE session_id = ?
         AND supersedes_id IS NOT NULL AND supersedes_id != ''
         AND milestone_id NOT LIKE 'pin:%'`,
    ),
    selectAllSessionSupersedesTargets: db.prepare(
      `SELECT DISTINCT supersedes_id FROM milestones
       WHERE session_id IS NOT NULL
         AND supersedes_id IS NOT NULL AND supersedes_id != ''
         AND milestone_id != supersedes_id`,
    ),
    selectSessionMilestoneIds: db.prepare(
      `SELECT milestone_id FROM milestones
       WHERE session_id = ? AND milestone_id NOT LIKE 'pin:%'`,
    ),
    selectMilestoneSupersedes: db.prepare(
      "SELECT supersedes_id FROM milestones WHERE milestone_id = ?",
    ),
    selectMilestoneForRestore: db.prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, status
       FROM milestones WHERE milestone_id = ?`,
    ),
    countSuperseders: db.prepare(
      "SELECT COUNT(*) AS n FROM milestones WHERE supersedes_id = ? AND milestone_id != ?",
    ),
    updateMilestoneStatus: db.prepare(
      "UPDATE milestones SET status = ? WHERE milestone_id = ?",
    ),
    updateFtsStatusByDocId: db.prepare(
      "UPDATE fts_docs SET status = ? WHERE doc_id = ?",
    ),
  };
}

export function deleteFtsByDocId(stmts: MemoryStatements, docId: string): void {
  stmts.deleteFtsIndexByDocId.run(docId);
  stmts.deleteFtsDocByDocId.run(docId);
}

export function deleteFtsBySession(
  stmts: MemoryStatements,
  sessionId: string,
  preserveProvisionalPins = false,
): void {
  if (preserveProvisionalPins) {
    stmts.deleteFtsIndexBySessionExceptPins.run(sessionId);
    stmts.deleteFtsDocsBySessionExceptPins.run(sessionId);
  } else {
    stmts.deleteFtsIndexBySession.run(sessionId);
    stmts.deleteFtsDocsBySession.run(sessionId);
  }
}

export function deleteFtsByWhere(
  db: DatabaseSync,
  whereSql: string,
  params: Array<string | number> = [],
): void {
  db.prepare(
    `DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM fts_docs WHERE ${whereSql})`,
  ).run(...params);
  db.prepare(`DELETE FROM fts_docs WHERE ${whereSql}`).run(...params);
}

export function upsertFtsDoc(stmts: MemoryStatements, doc: FtsDocInput): void {
  deleteFtsByDocId(stmts, doc.docId);
  const res = stmts.insertFtsDoc.run(
    doc.docId,
    doc.scope,
    doc.sessionId,
    doc.entryId,
    doc.seq,
    doc.role,
    doc.gitBranch,
    doc.timestamp,
    doc.isActiveBranch ? 1 : 0,
    doc.filesJson,
    doc.title,
    doc.body,
    doc.status ?? "active",
  );
  stmts.insertFtsIndex.run(
    res.lastInsertRowid,
    tokenizeForFts(doc.title),
    tokenizeForFts(doc.body),
  );
}

export function upsertFtsDocWithDb(db: DatabaseSync, doc: FtsDocInput): void {
  const stmts = prepareMemoryStatements(db);
  upsertFtsDoc(stmts, doc);
}

const FIND_UNSUPERSEDED_SQL = `
SELECT m.milestone_id
FROM milestones m
WHERE m.milestone_id IN (
  SELECT DISTINCT supersedes_id
  FROM milestones
  WHERE supersedes_id IS NOT NULL
    AND supersedes_id != ''
    AND supersedes_id != milestone_id
)
AND (
  m.status != 'superseded'
  OR EXISTS (
    SELECT 1 FROM fts_docs d
    WHERE d.doc_id = 'milestone:' || m.milestone_id
      AND d.status != 'superseded'
  )
)
`;

function applySupersessionUpdates(db: DatabaseSync, milestoneIds: string[]): void {
  const updateMilestone = db.prepare(
    "UPDATE milestones SET status = 'superseded' WHERE milestone_id = ?",
  );
  const updateFts = db.prepare(
    "UPDATE fts_docs SET status = 'superseded' WHERE doc_id = ?",
  );
  for (const id of milestoneIds) {
    updateMilestone.run(id);
    updateFts.run(`milestone:${id}`);
  }
}

export function reconcileSupersessions(
  db: DatabaseSync,
  inTransaction = false,
): number {
  const rows = db.prepare(FIND_UNSUPERSEDED_SQL).all() as Array<{
    milestone_id: string;
  }>;
  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.milestone_id);
  if (inTransaction) {
    applySupersessionUpdates(db, ids);
  } else {
    runInTransaction(db, () => {
      applySupersessionUpdates(db, ids);
    });
  }
  return ids.length;
}

/**
 * FTS5 keeps superseded index segments after every document update, so repeated
 * re-indexing of the same sessions inflates the database. Merging segments and
 * vacuuming reclaims that space on an explicit full re-sync.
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
- sessions(session_id, cwd, file_path, git_branch, session_name, parent_session, started_at, ended_at, entry_count, turn_count, branch_count, first_user_msg, touched_files_json, file_mtime_ms, file_size, synced_byte_offset, first_entry_hash, last_entry_hash, synced_at, source, is_subagent) -- source IN ('pi','agy','codex')
- entries(id, session_id, seq, entry_id, parent_id, entry_type, role, timestamp, is_active_branch, text_content, thinking_content, tool_name, target_files, is_error, error_summary, model, byte_offset, byte_length, line_hash, is_substantive_user) -- UNIQUE(session_id, entry_id); raw JSON lives in sessions.file_path at byte_offset..byte_offset+byte_length
- milestones(milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary, files_json, status, supersedes_id) -- kind IN ('decision','idea','deadend','note','compaction','branch_summary','label','git_commit'); status IN ('active','superseded','resolved')
- git_commits(sha, short_sha, timestamp, author, refs, subject, body, files_json) -- timestamp is UTC ISO-8601
- fts_docs(id, doc_id, scope, session_id, entry_id, seq, role, git_branch, timestamp, is_active_branch, files_json, title, body, status) -- indexed metadata + display text; scope IN ('dialogue','thinking','tool','summary','note','git')
- memory_fts(title, body) -- contentless FTS5 porter unicode61 index (CJK 1+2-gram); join via memory_fts.rowid = fts_docs.id`;
