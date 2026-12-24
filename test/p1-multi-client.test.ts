import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { buildL0PromptContext } from "../src/context.ts";
import { openMemoryDb, SCHEMA_VERSION } from "../src/db.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  insertPinNote,
  listSessions,
  readSessionEntries,
  searchMemory,
} from "../src/queries.ts";
import { buildResume } from "../src/resume.ts";
import { syncProjectMemory } from "../src/sync.ts";

const CLI = new URL("../bin/pi-old-school-memory.ts", import.meta.url).pathname;
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
};

function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, ...extraEnv },
  }).trim();
}

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", branch]);
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "base.txt"]);
  git(dir, ["commit", "-q", "-m", "base commit"], {
    GIT_AUTHOR_DATE: "2026-12-01T09:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-01T09:00:00Z",
  });
}

function sandbox(
  t: TestContext,
  prefix: string,
  opts: { git?: boolean; repoName?: string } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const repo = join(root, opts.repoName ?? "repo");
  if (opts.git !== false) initRepo(repo);
  else mkdirSync(repo, { recursive: true });
  const env = { ...process.env, HOME: home, ...GIT_ENV };
  return { root, home, agentDir, repo, env };
}

function runCli(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input ?? "",
    encoding: "utf8",
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function writePiSession(
  cwd: string,
  agentDir: string,
  id: string,
  records: unknown[],
): string {
  const dir = getPiSessionDir(cwd, agentDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `2026-12-12_${id}.jsonl`);
  writeFileSync(
    filePath,
    records.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  return filePath;
}

function piHeader(id: string, cwd: string, ts: string) {
  return { type: "session", id, timestamp: ts, cwd };
}

function piUser(id: string, parentId: string | null, text: string, ts: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function piAssistant(id: string, parentId: string | null, text: string, ts: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function openAgySummaryDb(agyDir: string): DatabaseSync {
  mkdirSync(agyDir, { recursive: true });
  const db = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      title TEXT,
      non_top_level INTEGER NOT NULL DEFAULT 0,
      parent_conversation_id TEXT
    );
  `);
  return db;
}

function insertAgySummary(
  db: DatabaseSync,
  row: {
    conversationId: string;
    workspacePaths: string[];
    title?: string | null;
    nonTopLevel?: boolean;
    parentConversationId?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO conversation_summaries
       (conversation_id, workspace_uris, title, non_top_level, parent_conversation_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    row.conversationId,
    JSON.stringify(row.workspacePaths.map((p) => pathToFileURL(p).href)),
    row.title ?? null,
    row.nonTopLevel ? 1 : 0,
    row.parentConversationId ?? null,
  );
}

function writeAgyTranscript(
  agyDir: string,
  conversationId: string,
  lines: unknown[],
  options: { full?: boolean } = {},
): string {
  const dir = join(
    agyDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  mkdirSync(dir, { recursive: true });
  const fileName =
    options.full === false ? "transcript.jsonl" : "transcript_full.jsonl";
  const filePath = join(dir, fileName);
  writeFileSync(
    filePath,
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  return filePath;
}

function writeCodexRollout(
  codexDir: string,
  relPath: string,
  lines: unknown[],
): string {
  const filePath = join(codexDir, relPath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  return filePath;
}

function syncRepo(
  cwd: string,
  agentDir: string,
  options: {
    agyDir?: string | null;
    codexDir?: string | null;
    force?: boolean;
    syncGit?: boolean;
  } = {},
) {
  const { location, stats } = syncProjectMemory({
    cwd,
    agentDir,
    agyDir: options.agyDir === undefined ? null : options.agyDir,
    codexDir: options.codexDir === undefined ? null : options.codexDir,
    force: options.force === true,
    syncGit: options.syncGit === true,
  });
  return { location, stats };
}

function v4SchemaSql(): string {
  return `
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE worktrees (cwd TEXT PRIMARY KEY, session_dir TEXT NOT NULL, last_branch TEXT, last_seen_at TEXT NOT NULL);
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, file_path TEXT NOT NULL UNIQUE,
      git_branch TEXT, session_name TEXT, parent_session TEXT, started_at TEXT, ended_at TEXT,
      entry_count INTEGER NOT NULL DEFAULT 0, turn_count INTEGER NOT NULL DEFAULT 0,
      branch_count INTEGER NOT NULL DEFAULT 1, first_user_msg TEXT,
      touched_files_json TEXT NOT NULL DEFAULT '[]', file_mtime_ms REAL NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0, synced_byte_offset INTEGER NOT NULL DEFAULT 0,
      first_entry_hash TEXT NOT NULL DEFAULT '', last_entry_hash TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      entry_id TEXT NOT NULL, parent_id TEXT, entry_type TEXT NOT NULL, role TEXT,
      timestamp TEXT, is_active_branch INTEGER NOT NULL DEFAULT 1,
      text_content TEXT NOT NULL DEFAULT '', thinking_content TEXT NOT NULL DEFAULT '',
      tool_name TEXT, target_files TEXT NOT NULL DEFAULT '[]',
      is_error INTEGER NOT NULL DEFAULT 0, error_summary TEXT NOT NULL DEFAULT '',
      model TEXT, byte_offset INTEGER NOT NULL DEFAULT 0, byte_length INTEGER NOT NULL DEFAULT 0,
      line_hash TEXT NOT NULL DEFAULT '', UNIQUE(session_id, entry_id)
    );
    CREATE TABLE milestones (
      milestone_id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL,
      session_id TEXT, entry_id TEXT, git_branch TEXT, commit_sha TEXT,
      title TEXT NOT NULL, summary TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active', supersedes_id TEXT
    );
    CREATE TABLE git_commits (
      sha TEXT PRIMARY KEY, short_sha TEXT NOT NULL, timestamp TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '', refs TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', files_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE fts_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '', entry_id TEXT NOT NULL DEFAULT '', seq INTEGER,
      role TEXT, git_branch TEXT, timestamp TEXT NOT NULL DEFAULT '',
      is_active_branch INTEGER NOT NULL DEFAULT 1, files_json TEXT NOT NULL DEFAULT '[]',
      title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, content = '', contentless_delete = 1, tokenize = 'porter unicode61');
  `;
}

test("schema v3->v4->v5 sequential migration, v4 in-place upgrade, and v6 future guard", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-p1-schema-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // v3 -> v4 -> v5 preserves rows and backfills is_substantive_user.
  const v3Path = join(root, "v3.sqlite");
  const v3 = new DatabaseSync(v3Path);
  const v3Sql = v4SchemaSql()
    .replace(",\n      status TEXT NOT NULL DEFAULT 'active', supersedes_id TEXT", "")
    .replace(",\n      status TEXT NOT NULL DEFAULT 'active'", "");
  v3.exec(v3Sql);
  v3.exec(`
    INSERT INTO meta(key, value) VALUES ('keep', 'v3');
    INSERT INTO worktrees VALUES ('/p', '/s', 'main', '2026-12-10T00:00:00Z');
    INSERT INTO sessions(session_id, cwd, file_path, entry_count, turn_count, synced_at)
      VALUES ('s-v3', '/p', '/s/v3.jsonl', 2, 2, '2026-12-10T00:00:00Z');
    INSERT INTO entries(session_id, seq, entry_id, entry_type, role, text_content)
      VALUES ('s-v3', 1, 'e1', 'message', 'user', 'real v3 user');
    INSERT INTO entries(session_id, seq, entry_id, entry_type, role, text_content)
      VALUES ('s-v3', 2, 'e2', 'message', 'user', ' \t\n ');
    PRAGMA user_version = 3;
  `);
  v3.close();

  const db3 = openMemoryDb(v3Path);
  assert.equal(SCHEMA_VERSION, 5);
  assert.equal(
    (db3.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    5,
  );
  assert.equal(
    (db3.prepare("SELECT source, is_subagent FROM sessions WHERE session_id='s-v3'").get() as {
      source: string;
      is_subagent: number;
    }).source,
    "pi",
  );
  const v3Entries = (
    db3
      .prepare("SELECT entry_id, is_substantive_user FROM entries WHERE session_id='s-v3' ORDER BY seq")
      .all() as Array<{ entry_id: string; is_substantive_user: number }>
  ).map((row) => ({
    entry_id: row.entry_id,
    is_substantive_user: row.is_substantive_user,
  }));
  assert.deepEqual(v3Entries, [
    { entry_id: "e1", is_substantive_user: 1 },
    { entry_id: "e2", is_substantive_user: 0 },
  ]);
  db3.close();

  // v4 -> v5 in-place upgrade preserves rows and adds source/substantive columns.
  const v4Path = join(root, "v4.sqlite");
  const v4 = new DatabaseSync(v4Path);
  v4.exec(v4SchemaSql());
  v4.exec(`
    INSERT INTO meta(key, value) VALUES ('keep', 'v4');
    INSERT INTO sessions(session_id, cwd, file_path, entry_count, turn_count, synced_at)
      VALUES ('s-v4', '/p', '/s/v4.jsonl', 1, 1, '2026-12-10T00:00:00Z');
    INSERT INTO entries(session_id, seq, entry_id, entry_type, role, text_content)
      VALUES ('s-v4', 1, 'e4', 'message', 'user', 'real v4 user');
    PRAGMA user_version = 4;
  `);
  v4.close();
  const db4 = openMemoryDb(v4Path);
  assert.equal(
    (db4.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    5,
  );
  assert.equal(
    (db4.prepare("SELECT value FROM meta WHERE key='keep'").get() as { value: string }).value,
    "v4",
  );
  assert.equal(
    (db4.prepare("SELECT is_substantive_user FROM entries WHERE entry_id='e4'").get() as {
      is_substantive_user: number;
    }).is_substantive_user,
    1,
  );
  db4.close();

  // Future schema version refuses to open.
  const v6Path = join(root, "v6.sqlite");
  const v6 = new DatabaseSync(v6Path);
  v6.exec(v4SchemaSql());
  v6.exec("CREATE TABLE user_data (v INTEGER); INSERT INTO user_data VALUES (42);");
  v6.exec("PRAGMA user_version = 6;");
  v6.close();
  assert.throws(() => openMemoryDb(v6Path), /newer than supported version 5/);
  const v6Check = new DatabaseSync(v6Path, { readOnly: true });
  try {
    assert.equal(
      (v6Check.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      "delete",
    );
    assert.equal(
      (v6Check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      6,
    );
    assert.equal(
      (v6Check.prepare("SELECT v FROM user_data").get() as { v: number }).v,
      42,
    );
  } finally {
    v6Check.close();
  }
});

test("Agy adapter indexes full/fallback/subagent/metadata-only, tools, raw pagination, and resume exclusion", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-agy-");
  const agyDir = join(root, "agy");
  const summaries = openAgySummaryDb(agyDir);
  t.after(() => {
    try {
      summaries.close();
    } catch {
    }
  });
  insertAgySummary(summaries, {
    conversationId: "conv-top",
    workspacePaths: [repo],
    title: "Top Task",
  });
  insertAgySummary(summaries, {
    conversationId: "conv-fallback",
    workspacePaths: [repo],
    title: "Fallback Task",
  });
  insertAgySummary(summaries, {
    conversationId: "conv-sub",
    workspacePaths: [repo],
    title: "Sub Task",
    nonTopLevel: true,
    parentConversationId: "conv-top",
  });
  insertAgySummary(summaries, {
    conversationId: "conv-meta",
    workspacePaths: [repo],
    title: "Metadata Only",
  });

  const longOutput = `AGY_LONG_START ${"Q".repeat(12000)} AGY_LONG_OUTPUT_END`;
  writeAgyTranscript(agyDir, "conv-top", [
    {
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_HUMAN_GOAL αβ",
      created_at: "2026-12-12T10:00:00Z",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      content: "AGY_ASSISTANT_PLAN",
      thinking: "AGY_THINKING_SECRET",
      model: "gemini-x",
      tool_calls: [
        { name: "run_command", args: { Path: "src/app.ts" } },
        { name: "read_file", args: { TargetFile: "src/util.ts" } },
      ],
      created_at: "2026-12-12T10:01:00Z",
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "RUNNING",
      content: longOutput,
      created_at: "2026-12-12T10:02:00Z",
    },
    {
      step_index: 4,
      type: "GENERIC",
      status: "DONE",
      exit_code: 0,
      content: "done ordinary output",
      created_at: "2026-12-12T10:03:00Z",
    },
    {
      step_index: 5,
      type: "GENERIC",
      status: "ERROR",
      exit_code: 2,
      error: "AGY_TOOL_ERROR_TEXT",
      created_at: "2026-12-12T10:04:00Z",
    },
    {
      step_index: 6,
      type: "GENERIC",
      status: "DONE",
      media: [{ type: "image", path: "a.png" }, { type: "image", path: "b.png" }],
      created_at: "2026-12-12T10:05:00Z",
    },
    {
      step_index: 7,
      type: "CHECKPOINT",
      content: "AGY_CHECKPOINT_SUMMARY",
      created_at: "2026-12-12T10:06:00Z",
    },
    {
      step_index: 8,
      type: "ERROR_MESSAGE",
      content: "AGY_ERROR_MESSAGE_TEXT",
      created_at: "2026-12-12T10:07:00Z",
    },
    {
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_DUPLICATE_STEP_USER",
      created_at: "2026-12-12T10:08:00Z",
    },
  ]);
  writeAgyTranscript(
    agyDir,
    "conv-fallback",
    [
      {
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "AGY_FALLBACK_DIALOGUE",
        created_at: "2026-12-10T09:00:00Z",
      },
    ],
    { full: false },
  );
  writeAgyTranscript(agyDir, "conv-sub", [
    {
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_SUBAGENT_FINDING",
      created_at: "2026-12-20T09:00:00Z",
    },
  ]);

  const { location, stats } = syncRepo(repo, agentDir, { agyDir });
  const agySummary = stats.externalSources?.agy;
  assert.equal(agySummary?.discovered, 4);
  assert.equal(agySummary?.matched, 4);
  assert.equal(agySummary?.indexed, 3);
  assert.equal(agySummary?.metadataOnly, 1);
  assert.equal(agySummary?.incomplete, false);

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const sessionRows = db
    .prepare("SELECT session_id, source, is_subagent, parent_session, turn_count FROM sessions ORDER BY session_id")
    .all() as Array<{
    session_id: string;
    source: string;
    is_subagent: number;
    parent_session: string | null;
    turn_count: number;
  }>;
  assert.deepEqual(
    sessionRows.map((row) => row.session_id),
    ["agy:conv-fallback", "agy:conv-sub", "agy:conv-top"],
  );
  assert.equal(sessionRows.find((row) => row.session_id === "agy:conv-sub")?.is_subagent, 1);
  assert.equal(
    sessionRows.find((row) => row.session_id === "agy:conv-sub")?.parent_session,
    "agy:conv-top",
  );
  assert.equal(
    sessionRows.find((row) => row.session_id === "agy:conv-top")?.turn_count,
    2,
  );
  const dupEntry = db
    .prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id='agy:conv-top' AND entry_id LIKE 'step-1%'")
    .get() as { n: number };
  assert.equal(dupEntry.n, 2);
  const mediaRow = db
    .prepare("SELECT seq, target_files FROM entries WHERE session_id='agy:conv-top' AND entry_id='step-6'")
    .get() as { seq: number; target_files: string };
  assert.deepEqual(JSON.parse(mediaRow.target_files), []);
  const mediaRaw = readSessionEntries(db, {
    sessionId: "agy:conv-top",
    fromSeq: mediaRow.seq,
    toSeq: mediaRow.seq,
    includeRawToolOutput: true,
  }).entries[0]!;
  assert.match(mediaRaw.content, /\[media: 2 item\(s\)\]/);
  const convTopTouched = db
    .prepare("SELECT touched_files_json FROM sessions WHERE session_id='agy:conv-top'")
    .get() as { touched_files_json: string };
  assert.ok(!convTopTouched.touched_files_json.includes("media:"));

  assert.equal(searchMemory(db, { query: "AGY_HUMAN_GOAL" })[0]?.source, "agy");
  assert.equal(
    searchMemory(db, { query: "AGY_THINKING_SECRET", scope: "thinking" })[0]?.source,
    "agy",
  );
  assert.ok(searchMemory(db, { query: "AGY_CHECKPOINT_SUMMARY", scope: "summary" }).length >= 1);
  assert.ok(searchMemory(db, { query: "AGY_FALLBACK_DIALOGUE" }).length >= 1);
  assert.ok(searchMemory(db, { query: "AGY_SUBAGENT_FINDING" }).length >= 1);
  assert.ok(searchMemory(db, { query: "AGY_TOOL_ERROR_TEXT", scope: "tool" }).length >= 1);

  // Auto resume excludes the newer subagent and selects the active top-level session.
  const resume = buildResume(db, location, { includeWorkspace: false });
  assert.equal(resume.state, "ready");
  assert.equal(resume.selected?.sessionId, "agy:conv-top");
  assert.equal(resume.selected?.source, "agy");
  assert.equal(resume.selected?.toolCallState, "unknown");
  assert.ok(
    !resume.selected?.involvedFiles.some((file) => file.startsWith("media:")),
  );
  const warningText = resume.warnings.join("\n");
  assert.match(warningText, /observedRunning=1/);
  assert.match(warningText, /lastPlannerToolCalls=2/);
  assert.match(warningText, /followingResults=\d+/);

  // Explicit resume can inspect the subagent.
  const subResume = buildResume(db, location, {
    sessionId: "agy:conv-sub",
    includeWorkspace: false,
  });
  assert.equal(subResume.selected?.sessionId, "agy:conv-sub");
  assert.equal(subResume.selected?.source, "agy");

  // Paginated raw tool output recovers the >10k tool output in two pages.
  const longSeq = (
    db
      .prepare(
        "SELECT seq FROM entries WHERE session_id='agy:conv-top' AND role='toolResult' AND byte_length > 10000",
      )
      .get() as { seq: number }
  ).seq;
  const page1 = readSessionEntries(db, {
    sessionId: "agy:conv-top",
    fromSeq: longSeq,
    toSeq: longSeq,
    includeRawToolOutput: true,
    rawCharOffset: 0,
    rawCharLimit: 7000,
  }).entries[0]!;
  assert.equal(page1.content.length, 7000);
  assert.ok((page1.rawTotalChars ?? 0) > 10000);
  assert.equal(page1.nextRawCharOffset, 7000);
  const page2 = readSessionEntries(db, {
    sessionId: "agy:conv-top",
    fromSeq: longSeq,
    toSeq: longSeq,
    includeRawToolOutput: true,
    rawCharOffset: page1.nextRawCharOffset,
    rawCharLimit: 7000,
  }).entries[0]!;
  assert.equal(page2.nextRawCharOffset, undefined);
  const combined = page1.content + page2.content;
  assert.equal(combined.length, page1.rawTotalChars);
  assert.ok(combined.endsWith("AGY_LONG_OUTPUT_END"));
});

test("Codex adapter handles long headers, template projection, tool IDs/arrays, turn_aborted, and raw pagination", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-codex-");
  const codexDir = join(root, "codex");
  const longArrayText = `CODEX_ARRAY_RAW_START ${"Z".repeat(11000)} CODEX_ARRAY_RAW_END`;
  writeCodexRollout(codexDir, "sessions/2026/12/rollout-main.jsonl", [
    {
      timestamp: "2026-12-12T10:00:00Z",
      type: "session_meta",
      payload: {
        id: "codex-sess-1",
        cwd: repo,
        git: { branch: "main" },
        instructions: "H".repeat(70000),
      },
    },
    {
      timestamp: "2026-12-12T10:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "<environment_context>ENV_TEMPLATE_ONLY</environment_context>" },
        ],
      },
    },
    {
      timestamp: "2026-12-12T10:00:02Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "# AGENTS.md instructions for project\nAGENTS_TEMPLATE_ONLY" },
        ],
      },
    },
    {
      timestamp: "2026-12-12T10:00:03Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "<environment_context>MIXED_TEMPLATE</environment_context>" },
          { type: "input_text", text: "CODEX_HUMAN_GOAL" },
        ],
      },
    },
    {
      timestamp: "2026-12-12T10:00:04Z",
      type: "turn_context",
      payload: { model: "gpt-5-codex" },
    },
    {
      timestamp: "2026-12-12T10:00:05Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "CODEX_SECOND_USER" }],
      },
    },
    {
      timestamp: "2026-12-12T10:00:06Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "CODEX_ASSISTANT_ANSWER" }],
      },
    },
    {
      timestamp: "2026-12-12T10:00:07Z",
      type: "response_item",
      payload: {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "CODEX_REASONING_SECRET" }],
      },
    },
    {
      timestamp: "2026-12-12T10:00:08Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell",
        call_id: "call-1",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
    },
    {
      timestamp: "2026-12-12T10:00:09Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "call-2",
        input: JSON.stringify({ file_path: "src/b.ts" }),
      },
    },
    {
      timestamp: "2026-12-12T10:00:10Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call-2",
        output: [
          { type: "output_text", text: longArrayText },
          { type: "output_text", text: "CODEX_ARRAY_SECOND_BLOCK" },
        ],
      },
    },
    {
      timestamp: "2026-12-12T10:00:11Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-1",
        output: "CODEX_FUNCTION_OUTPUT_OK",
      },
    },
    {
      timestamp: "2026-12-12T10:00:12Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        name: "codex_apps_open_page",
        output: "CODEX_APPS_PAGE_CONTEXT",
      },
    },
    {
      timestamp: "2026-12-12T10:00:13Z",
      type: "event_msg",
      payload: { type: "turn_aborted", reason: "interrupted_by_user" },
    },
    {
      timestamp: "2026-12-12T10:00:14Z",
      type: "event_msg",
      payload: { type: "item_completed", item: { id: "dup-1" } },
    },
    {
      timestamp: "2026-12-12T10:00:15Z",
      type: "event_msg",
      payload: { type: "item_completed", item: { id: "dup-1" } },
    },
    {
      timestamp: "2026-12-12T10:00:16Z",
      type: "event_msg",
      payload: { type: "token_count", count: 42 },
    },
  ]);

  // Second rollout in archived_sessions has a missing call_id on a real tool output.
  writeCodexRollout(codexDir, "archived_sessions/rollout-missing.jsonl", [
    {
      timestamp: "2026-12-11T10:00:00Z",
      type: "session_meta",
      payload: { id: "codex-missing", cwd: repo, git: { branch: "main" } },
    },
    {
      timestamp: "2026-12-11T10:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "CODEX_MISSING_CALL_USER" }],
      },
    },
    {
      timestamp: "2026-12-11T10:00:02Z",
      type: "response_item",
      payload: { type: "function_call", name: "shell", call_id: "x-1", arguments: "{}" },
    },
    {
      timestamp: "2026-12-11T10:00:03Z",
      type: "response_item",
      payload: { type: "function_call_output", name: "shell", output: "no call id here" },
    },
  ]);

  const { location, stats } = syncRepo(repo, agentDir, { codexDir });
  assert.equal(stats.externalSources?.codex?.discovered, 2);
  assert.equal(stats.externalSources?.codex?.indexed, 2);

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const mainRow = db
    .prepare(
      "SELECT source, turn_count, first_user_msg, entry_count FROM sessions WHERE session_id='codex:codex-sess-1'",
    )
    .get() as {
    source: string;
    turn_count: number;
    first_user_msg: string;
    entry_count: number;
  };
  assert.equal(mainRow.source, "codex");
  assert.equal(mainRow.turn_count, 2);
  assert.equal(mainRow.first_user_msg, "CODEX_HUMAN_GOAL");
  assert.equal(mainRow.entry_count, 12);

  const entries = db
    .prepare("SELECT entry_id, entry_type, role, text_content, thinking_content, target_files FROM entries WHERE session_id='codex:codex-sess-1' ORDER BY seq")
    .all() as Array<{
    entry_id: string;
    entry_type: string;
    role: string | null;
    text_content: string;
    thinking_content: string;
    target_files: string;
  }>;
  assert.equal(new Set(entries.map((e) => e.entry_id)).size, entries.length);
  assert.ok(entries.some((e) => e.text_content.includes("<environment_context>ENV_TEMPLATE_ONLY")));
  assert.ok(!entries.some((e) => e.entry_type === "item_completed" || e.entry_type === "token_count"));
  assert.equal(entries.filter((e) => e.text_content === "CODEX_HUMAN_GOAL").length, 1);
  assert.ok(!entries.some((e) => e.text_content.includes("MIXED_TEMPLATE")));
  assert.ok(entries.some((e) => e.thinking_content === "CODEX_REASONING_SECRET"));
  assert.ok(entries.some((e) => e.entry_type === "turn_aborted" && e.text_content === "Turn aborted: interrupted_by_user"));
  assert.ok(entries.some((e) => e.entry_type === "codex_context" && e.role === "custom"));
  const templateRows = db
    .prepare("SELECT is_substantive_user FROM entries WHERE session_id='codex:codex-sess-1' AND role='user' ORDER BY seq")
    .all() as Array<{ is_substantive_user: number }>;
  assert.deepEqual(
    templateRows.map((r) => r.is_substantive_user),
    [0, 0, 1, 1],
  );

  assert.ok(searchMemory(db, { query: "CODEX_HUMAN_GOAL", scope: "dialogue" }).length >= 1);
  assert.equal(searchMemory(db, { query: "CODEX_REASONING_SECRET", scope: "dialogue" }).length, 0);
  assert.ok(searchMemory(db, { query: "CODEX_REASONING_SECRET", scope: "thinking" }).length >= 1);
  assert.equal(
    searchMemory(db, { query: "environment_context", scope: "dialogue" }).length,
    0,
  );

  // Template-only entries remain readable via memory_read.
  const templateSeq = (
    db
      .prepare("SELECT MIN(seq) AS seq FROM entries WHERE session_id='codex:codex-sess-1' AND role='user'")
      .get() as { seq: number }
  ).seq;
  const readTemplate = readSessionEntries(db, {
    sessionId: "codex:codex-sess-1",
    fromSeq: templateSeq,
    toSeq: templateSeq,
  });
  assert.match(readTemplate.entries[0]?.content ?? "", /ENV_TEMPLATE_ONLY/);

  const mainResume = buildResume(db, location, {
    sessionId: "codex:codex-sess-1",
    includeWorkspace: false,
  });
  assert.equal(mainResume.selected?.source, "codex");
  assert.equal(mainResume.selected?.toolCallState, "settled");
  assert.ok(
    !mainResume.selected?.tail.some((item) =>
      item.excerpt.includes("ENV_TEMPLATE_ONLY") ||
      item.excerpt.includes("AGENTS_TEMPLATE_ONLY"),
    ),
  );

  const missingResume = buildResume(db, location, {
    sessionId: "codex:codex-missing",
    includeWorkspace: false,
  });
  assert.equal(missingResume.selected?.source, "codex");
  assert.equal(missingResume.selected?.toolCallState, "unknown");
  assert.ok(
    missingResume.warnings.some((warning) => /missing call_id/i.test(warning)),
  );

  // Array raw output paginates verbatim.
  const rawSeq = (
    db
      .prepare(
        "SELECT seq FROM entries WHERE session_id='codex:codex-sess-1' AND role='toolResult' AND byte_length > 10000",
      )
      .get() as { seq: number }
  ).seq;
  const p1 = readSessionEntries(db, {
    sessionId: "codex:codex-sess-1",
    fromSeq: rawSeq,
    toSeq: rawSeq,
    includeRawToolOutput: true,
    rawCharOffset: 0,
    rawCharLimit: 7000,
  }).entries[0]!;
  assert.equal(p1.content.length, 7000);
  assert.ok((p1.rawTotalChars ?? 0) > 11000);
  assert.equal(p1.nextRawCharOffset, 7000);
  const p2 = readSessionEntries(db, {
    sessionId: "codex:codex-sess-1",
    fromSeq: rawSeq,
    toSeq: rawSeq,
    includeRawToolOutput: true,
    rawCharOffset: p1.nextRawCharOffset,
    rawCharLimit: 7000,
  }).entries[0]!;
  assert.equal(p2.nextRawCharOffset, undefined);
  const combined = p1.content + p2.content;
  assert.equal(combined.length, p1.rawTotalChars);
  assert.ok(combined.startsWith("CODEX_ARRAY_RAW_START"));
  assert.ok(combined.endsWith("CODEX_ARRAY_SECOND_BLOCK"));
});

test("project attribution prevents nested-repo leakage, supports worktrees, quarantines multi-URI Agy, and keeps meta clean", (t) => {
  // Nested child git repo: child session belongs ONLY to child, never parent.
  {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-p1-nested-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    const parent = join(root, "parent");
    const child = join(parent, "child");
    initRepo(parent);
    initRepo(child);
    const agyDir = join(root, "agy");
    const codexDir = join(root, "codex");
    const summaries = openAgySummaryDb(agyDir);
    t.after(() => summaries.close());
    insertAgySummary(summaries, {
      conversationId: "child-agy",
      workspacePaths: [child],
      title: "Child Agy",
    });
    writeAgyTranscript(agyDir, "child-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "CHILD_AGY_ONLY", created_at: "2026-12-12T09:00:00Z" },
    ]);
    writeCodexRollout(codexDir, "sessions/child-codex.jsonl", [
      { timestamp: "2026-12-12T09:00:00Z", type: "session_meta", payload: { id: "child-codex", cwd: child } },
      {
        timestamp: "2026-12-12T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "CHILD_CODEX_ONLY" }] },
      },
    ]);

    const parentSync = syncRepo(parent, agentDir, { agyDir, codexDir });
    const parentDb = openMemoryDb(parentSync.location.dbPath);
    assert.equal(
      (parentDb.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n,
      0,
    );
    parentDb.close();

    const childSync = syncRepo(child, agentDir, { agyDir, codexDir });
    const childDb = openMemoryDb(childSync.location.dbPath);
    assert.deepEqual(
      (childDb.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as Array<{ session_id: string }>).map(
        (row) => row.session_id,
      ),
      ["agy:child-agy", "codex:child-codex"],
    );
    childDb.close();
  }

  // Linked worktree shares the main repo attribution.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-worktree-");
    const linked = join(root, "linked");
    git(repo, ["worktree", "add", "-q", "-b", "linked-branch", linked]);
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    t.after(() => summaries.close());
    insertAgySummary(summaries, {
      conversationId: "linked-agy",
      workspacePaths: [linked],
      title: "Linked Agy",
    });
    writeAgyTranscript(agyDir, "linked-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "LINKED_AGY_SHARED", created_at: "2026-12-12T09:00:00Z" },
    ]);
    const { location } = syncRepo(repo, agentDir, { agyDir });
    const db = openMemoryDb(location.dbPath);
    t.after(() => db.close());
    assert.ok(searchMemory(db, { query: "LINKED_AGY_SHARED" }).length >= 1);
  }

  // Multi-URI Agy conversation spanning two repos is quarantined from both.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-multiuri-");
    const other = join(root, "other");
    initRepo(other);
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    t.after(() => summaries.close());
    insertAgySummary(summaries, {
      conversationId: "cross-repo",
      workspacePaths: [repo, other],
      title: "Cross Repo",
    });
    writeAgyTranscript(agyDir, "cross-repo", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "QUARANTINE_MULTI_URI", created_at: "2026-12-12T09:00:00Z" },
    ]);
    const first = syncRepo(repo, agentDir, { agyDir });
    const db1 = openMemoryDb(first.location.dbPath);
    assert.equal(searchMemory(db1, { query: "QUARANTINE_MULTI_URI" }).length, 0);
    db1.close();
    const second = syncRepo(other, agentDir, { agyDir });
    const db2 = openMemoryDb(second.location.dbPath);
    assert.equal(searchMemory(db2, { query: "QUARANTINE_MULTI_URI" }).length, 0);
    db2.close();
  }

  // Unmatched Codex sessions leave zero paths/ids in project meta.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-meta-");
    const other = join(root, "other-project");
    initRepo(other);
    const codexDir = join(root, "codex");
    writeCodexRollout(codexDir, "sessions/other.jsonl", [
      { timestamp: "2026-12-12T09:00:00Z", type: "session_meta", payload: { id: "codex-other-secret", cwd: other } },
      {
        timestamp: "2026-12-12T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "OTHER_PROJECT_DIALOGUE" }] },
      },
    ]);
    const { location } = syncRepo(repo, agentDir, { codexDir });
    const db = openMemoryDb(location.dbPath);
    t.after(() => db.close());
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n,
      0,
    );
    const metaDump = JSON.stringify(
      db.prepare("SELECT key, value FROM meta").all(),
    );
    assert.ok(!metaDump.includes("codex-other-secret"));
    assert.ok(!metaDump.includes(other));
  }
});

test("cross-source session_id collisions never overwrite the existing source", (t) => {
  // Agy row exists, later Pi session reuses the same session_id.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-collide-");
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "foo",
      workspacePaths: [repo],
      title: "Agy Foo",
    });
    writeAgyTranscript(agyDir, "foo", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_WINS_COLLISION", created_at: "2026-12-12T09:00:00Z" },
    ]);
    summaries.close();
    syncRepo(repo, agentDir, { agyDir });
    writePiSession(repo, agentDir, "collide-pi", [
      piHeader("agy:foo", repo, "2026-12-12T10:00:00Z"),
      piUser("u1", null, "PI_LOSES_COLLISION", "2026-12-12T10:01:00Z"),
    ]);
    const { location } = syncRepo(repo, agentDir, { agyDir });
    const db = openMemoryDb(location.dbPath);
    const row = db
      .prepare("SELECT source FROM sessions WHERE session_id='agy:foo'")
      .get() as { source: string } | undefined;
    assert.equal(row?.source, "agy");
    assert.ok(searchMemory(db, { query: "AGY_WINS_COLLISION" }).length >= 1);
    assert.equal(searchMemory(db, { query: "PI_LOSES_COLLISION" }).length, 0);
    db.close();
  }

  // Pi row exists, later Agy conversation maps to the same session_id.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-collide2-");
    writePiSession(repo, agentDir, "collide-pi2", [
      piHeader("agy:bar", repo, "2026-12-12T10:00:00Z"),
      piUser("u1", null, "PI_WINS_COLLISION", "2026-12-12T10:01:00Z"),
    ]);
    syncRepo(repo, agentDir, {});
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "bar",
      workspacePaths: [repo],
      title: "Agy Bar",
    });
    writeAgyTranscript(agyDir, "bar", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_LOSES_COLLISION", created_at: "2026-12-12T11:00:00Z" },
    ]);
    summaries.close();
    const { location } = syncRepo(repo, agentDir, { agyDir });
    const db = openMemoryDb(location.dbPath);
    const row = db
      .prepare("SELECT source FROM sessions WHERE session_id='agy:bar'")
      .get() as { source: string } | undefined;
    assert.equal(row?.source, "pi");
    assert.ok(searchMemory(db, { query: "PI_WINS_COLLISION" }).length >= 1);
    assert.equal(searchMemory(db, { query: "AGY_LOSES_COLLISION" }).length, 0);
    db.close();
  }
});

test("cross-client search filters, CLI flags/pagination, cross-client resume, safe force, and v4/v5 hook", (t) => {
  // Search source filtering applies before FTS LIMIT/RRF and excludes standalone notes/git.
  {
    const { root, agentDir, repo, env } = sandbox(t, "pi-mem-p1-search-");
    const agyDir = join(root, "agy");
    const codexDir = join(root, "codex");
    const piRecords: unknown[] = [piHeader("pi-sess", repo, "2026-12-01T09:00:00Z")];
    for (let i = 0; i < 45; i++) {
      piRecords.push(
        piUser(
          `u${i}`,
          i === 0 ? null : `u${i - 1}`,
          `CROSS_SOURCE_TOKEN PI_HIT_${i}`,
          `2026-12-01T09:${String(i).padStart(2, "0")}:00Z`,
        ),
      );
    }
    writePiSession(repo, agentDir, "pi-sess", piRecords);
    const summaries = openAgySummaryDb(agyDir);
    t.after(() => summaries.close());
    insertAgySummary(summaries, {
      conversationId: "search-agy",
      workspacePaths: [repo],
      title: "Search Agy",
    });
    writeAgyTranscript(agyDir, "search-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "CROSS_SOURCE_TOKEN AGY_HIT_ONLY", created_at: "2026-12-02T09:00:00Z" },
    ]);
    writeCodexRollout(codexDir, "sessions/search.jsonl", [
      { timestamp: "2026-12-03T09:00:00Z", type: "session_meta", payload: { id: "search-codex", cwd: repo } },
      {
        timestamp: "2026-12-03T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "CROSS_SOURCE_TOKEN CODEX_HIT_ONLY" }] },
      },
    ]);
    writeFileSync(join(repo, "commit.txt"), "cross source\n");
    git(repo, ["add", "commit.txt"]);
    git(repo, ["commit", "-q", "-m", "CROSS_SOURCE_TOKEN GIT_HIT"]);
    const { location } = syncRepo(repo, agentDir, {
      agyDir,
      codexDir,
      syncGit: true,
    });
    const db = openMemoryDb(location.dbPath);
    t.after(() => db.close());
    insertPinNote(db, {
      sessionId: null,
      entryId: null,
      kind: "decision",
      text: "CROSS_SOURCE_TOKEN STANDALONE_NOTE_HIT",
      gitBranch: "main",
      files: [],
    });

    const agyHits = searchMemory(db, {
      query: "CROSS_SOURCE_TOKEN",
      source: "agy",
      limit: 1,
    });
    assert.equal(agyHits.length, 1);
    assert.equal(agyHits[0]?.source, "agy");
    assert.equal(agyHits[0]?.sessionId, "agy:search-agy");

    const codexHits = searchMemory(db, {
      query: "CROSS_SOURCE_TOKEN",
      source: "codex",
      limit: 5,
    });
    assert.ok(codexHits.length >= 1);
    assert.ok(codexHits.every((hit) => hit.source === "codex"));
    assert.ok(codexHits.every((hit) => hit.sessionId === "codex:search-codex"));

    const piHits = searchMemory(db, {
      query: "CROSS_SOURCE_TOKEN",
      source: "pi",
      limit: 5,
    });
    assert.ok(piHits.every((hit) => hit.source === "pi"));
    assert.ok(piHits.every((hit) => hit.sessionId === "pi-sess"));

    assert.deepEqual(
      listSessions(db, { source: "agy" }).map((s) => [s.sessionId, s.source, s.isSubagent]),
      [["agy:search-agy", "agy", false]],
    );

    const cliEnv = {
      ...env,
      HOME: root,
      PI_MEMORY_AGY_DIR: agyDir,
      PI_MEMORY_CODEX_DIR: codexDir,
    };
    const cliSessions = runCli(["sessions", "--source", "codex"], {
      cwd: repo,
      env: cliEnv,
    });
    assert.equal(cliSessions.status, 0);
    const sessionsJson = JSON.parse(cliSessions.stdout) as Array<{ sessionId: string; source: string }>;
    assert.deepEqual(sessionsJson.map((s) => [s.sessionId, s.source]), [
      ["codex:search-codex", "codex"],
    ]);
    const cliSearch = runCli(["search", "CROSS_SOURCE_TOKEN", "--source", "agy"], {
      cwd: repo,
      env: cliEnv,
    });
    assert.equal(cliSearch.status, 0);
    assert.ok(
      (JSON.parse(cliSearch.stdout) as Array<{ source: string }>).every(
        (hit) => hit.source === "agy",
      ),
    );
  }

  // CLI read raw pagination and cross-client resume.
  {
    const { root, agentDir, repo, env } = sandbox(t, "pi-mem-p1-readresume-");
    const longText = `PI_RAW_START ${"R".repeat(9000)} PI_RAW_END`;
    const piFile = writePiSession(repo, agentDir, "pi-old", [
      piHeader("pi-old", repo, "2026-12-01T09:00:00Z"),
      piUser("u1", null, "OLD_PI_TASK", "2026-12-01T09:01:00Z"),
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-01T09:02:00Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "running tool" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat big.log" } }],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-12-01T09:03:00Z",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          content: [{ type: "text", text: longText }],
        },
      },
    ]);
    const codexDir = join(root, "codex");
    writeCodexRollout(codexDir, "sessions/new.jsonl", [
      { timestamp: "2026-12-10T10:00:00Z", type: "session_meta", payload: { id: "new-codex", cwd: repo } },
      {
        timestamp: "2026-12-10T10:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "NEW_CODEX_TASK" }] },
      },
      {
        timestamp: "2026-12-10T10:00:02Z",
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "new codex answer" }] },
      },
    ]);
    const { location } = syncRepo(repo, agentDir, { codexDir });
    const db = openMemoryDb(location.dbPath);
    t.after(() => db.close());
    const resume = buildResume(db, location, { includeWorkspace: false });
    assert.equal(resume.state, "ready");
    assert.equal(resume.selected?.sessionId, "codex:new-codex");
    assert.equal(resume.selected?.source, "codex");
    assert.ok(resume.candidates.some((c) => c.sessionId === "pi-old" && c.source === "pi"));

    const cliEnv = { ...env, HOME: root, PI_MEMORY_CODEX_DIR: codexDir };
    const cliRead = runCli(
      [
        "read",
        "pi-old",
        "--from",
        "3",
        "--to",
        "3",
        "--raw",
        "--raw-offset",
        "100",
        "--raw-limit",
        "250",
      ],
      { cwd: repo, env: cliEnv },
    );
    assert.equal(cliRead.status, 0);
    const readJson = JSON.parse(cliRead.stdout) as {
      entries: Array<{
        content: string;
        rawTotalChars?: number;
        nextRawCharOffset?: number;
      }>;
    };
    assert.equal(readJson.entries[0]?.content.length, 250);
    assert.ok((readJson.entries[0]?.rawTotalChars ?? 0) > 9000);
    assert.equal(readJson.entries[0]?.nextRawCharOffset, 350);

    // Mutating the raw line without re-syncing must not decode mismatched bytes.
    const original = readFileSync(piFile, "utf8");
    writeFileSync(piFile, original.replace("PI_RAW_START", "PI_RAW_TAMPR"));
    const staleRaw = readSessionEntries(db, {
      sessionId: "pi-old",
      fromSeq: 3,
      toSeq: 3,
      includeRawToolOutput: true,
    }).entries[0]!;
    assert.equal(
      staleRaw.content,
      "[raw tool output unavailable: source file changed or missing; re-sync to refresh]",
    );
    assert.equal(staleRaw.rawTotalChars, undefined);
  }

  // Safe force preserves Agy sessions when disabled or incomplete and keeps Pi pins.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-force-");
    const agyDir = join(root, "agy");
    writePiSession(repo, agentDir, "pi-force", [
      piHeader("pi-force", repo, "2026-12-01T09:00:00Z"),
      piUser("u1", null, "PI_FORCE_TASK", "2026-12-01T09:01:00Z"),
      piAssistant("a1", "u1", "pi force answer", "2026-12-01T09:02:00Z"),
    ]);
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "force-agy",
      workspacePaths: [repo],
      title: "Force Agy",
    });
    writeAgyTranscript(agyDir, "force-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_FORCE_SESSION_BODY", created_at: "2026-12-02T09:00:00Z" },
    ]);
    summaries.close();
    const initial = syncRepo(repo, agentDir, { agyDir });
    let db = openMemoryDb(initial.location.dbPath);
    insertPinNote(db, {
      sessionId: "pi-force",
      entryId: "u1",
      kind: "decision",
      text: "PI_PIN_FORCE_SURVIVES",
      gitBranch: "main",
      files: [],
    });
    db.close();

    const disabledForce = syncRepo(repo, agentDir, { agyDir: null, force: true });
    db = openMemoryDb(disabledForce.location.dbPath);
    assert.ok(searchMemory(db, { query: "AGY_FORCE_SESSION_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_FORCE_SURVIVES", scope: "note" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_FORCE_TASK" }).length >= 1);
    db.close();

    writeFileSync(join(agyDir, "conversation_summaries.db"), "not a sqlite file");
    const incompleteForce = syncRepo(repo, agentDir, { agyDir, force: true });
    assert.equal(incompleteForce.stats.externalSources?.agy?.incomplete, true);
    db = openMemoryDb(incompleteForce.location.dbPath);
    assert.ok(searchMemory(db, { query: "AGY_FORCE_SESSION_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_FORCE_SURVIVES", scope: "note" }).length >= 1);
    db.close();
  }

  // Fallback transcript.jsonl -> transcript_full.jsonl upgrade does not delete the new session.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-upgrade-");
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "upgrade-agy",
      workspacePaths: [repo],
      title: "Upgrade Agy",
    });
    summaries.close();
    const oldPath = writeAgyTranscript(
      agyDir,
      "upgrade-agy",
      [
        { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_OLD_TRANSCRIPT", created_at: "2026-12-02T09:00:00Z" },
      ],
      { full: false },
    );
    const first = syncRepo(repo, agentDir, { agyDir });
    let db = openMemoryDb(first.location.dbPath);
    assert.ok(searchMemory(db, { query: "AGY_OLD_TRANSCRIPT" }).length >= 1);
    db.close();

    rmSync(oldPath);
    writeAgyTranscript(agyDir, "upgrade-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_UPGRADED_FULL", created_at: "2026-12-02T09:00:00Z" },
    ]);
    const second = syncRepo(repo, agentDir, { agyDir });
    db = openMemoryDb(second.location.dbPath);
    t.after(() => db.close());
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:upgrade-agy'").get() as { n: number }).n,
      1,
    );
    assert.ok(searchMemory(db, { query: "AGY_UPGRADED_FULL" }).length >= 1);
    assert.equal(searchMemory(db, { query: "AGY_OLD_TRANSCRIPT" }).length, 0);
  }

  // v5 L0 tags non-Pi sessions; --hook works read-only on both v4 and v5 DBs.
  {
    const { root, agentDir, repo, env } = sandbox(t, "pi-mem-p1-hook-");
    const agyDir = join(root, "agy");
    const codexDir = join(root, "codex");
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "hook-agy",
      workspacePaths: [repo],
      title: "Hook Agy",
    });
    writeAgyTranscript(agyDir, "hook-agy", [
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "HOOK_AGY", created_at: "2026-12-02T09:00:00Z" },
    ]);
    summaries.close();
    writeCodexRollout(codexDir, "sessions/hook.jsonl", [
      { timestamp: "2026-12-03T09:00:00Z", type: "session_meta", payload: { id: "hook-codex", cwd: repo } },
      {
        timestamp: "2026-12-03T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "HOOK_CODEX" }] },
      },
    ]);
    const { location } = syncRepo(repo, agentDir, { agyDir, codexDir });
    const db = openMemoryDb(location.dbPath);
    const l0 = buildL0PromptContext(db, location);
    assert.match(l0, /\[agy\]/);
    assert.match(l0, /\[codex\]/);
    db.close();

    const v5Hook = runCli(["context", "--hook", "--client", "agy"], {
      cwd: repo,
      env,
      input: JSON.stringify({ cwd: repo }),
    });
    assert.equal(v5Hook.status, 0);
    const injected = JSON.parse(v5Hook.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.match(injected, /\[agy\]/);
    assert.match(injected, /\[codex\]/);

    // Real v4 DB fixture at the repo db path.
    const v4DbPath = join(repo, ".git", "pi-old-school-memory", "memory.sqlite");
    rmSync(v4DbPath, { force: true });
    rmSync(`${v4DbPath}-wal`, { force: true });
    rmSync(`${v4DbPath}-shm`, { force: true });
    const v4 = new DatabaseSync(v4DbPath);
    v4.exec(v4SchemaSql());
    v4.exec(`
      INSERT INTO worktrees VALUES ('${repo}', '${join(root, 'pi')}', 'main', '2026-12-10T00:00:00Z');
      INSERT INTO sessions(session_id, cwd, file_path, git_branch, entry_count, turn_count, synced_at)
        VALUES ('v4-sess', '${repo}', '${join(root, 'v4.jsonl')}', 'main', 1, 1, '2026-12-10T00:00:00Z');
      INSERT INTO milestones(milestone_id, kind, timestamp, session_id, entry_id, git_branch, title, summary)
        VALUES ('v4-note', 'decision', '2026-12-10T00:01:00Z', NULL, NULL, 'main', '[decision] V4_NOTE', 'V4_NOTE');
      PRAGMA user_version = 4;
    `);
    v4.close();
    const v4Hook = runCli(["context", "--hook", "--client", "agy"], {
      cwd: repo,
      env,
      input: JSON.stringify({ cwd: repo }),
    });
    assert.equal(v4Hook.status, 0);
    const v4Injected = JSON.parse(v4Hook.stdout).injectSteps[0].systemMessage
      .systemMessage as string;
    assert.match(v4Injected, /v4-sess/);
    assert.match(v4Injected, /V4_NOTE/);
    const checkV4 = new DatabaseSync(v4DbPath, { readOnly: true });
    assert.equal(
      (checkV4.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      4,
    );
    checkV4.close();
  }
});

test("safe force preserves external sessions when discovery store is missing or parsing fails", (t) => {
  // Agy missing conversation_summaries.db, then restore, then parse failure.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-force-missing-agy-");
    writePiSession(repo, agentDir, "pi-keep", [
      piHeader("pi-keep", repo, "2026-12-01T09:00:00Z"),
      piUser("u1", null, "PI_KEEP_TASK", "2026-12-01T09:01:00Z"),
    ]);
    const agyDir = join(root, "agy");
    const summaries = openAgySummaryDb(agyDir);
    insertAgySummary(summaries, {
      conversationId: "force-preserve",
      workspacePaths: [repo],
      title: "Force Preserve",
    });
    writeAgyTranscript(agyDir, "force-preserve", [
      {
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "AGY_FORCE_PRESERVE_BODY",
        created_at: "2026-12-02T09:00:00Z",
      },
    ]);
    summaries.close();
    const initial = syncRepo(repo, agentDir, { agyDir });
    let db = openMemoryDb(initial.location.dbPath);
    insertPinNote(db, {
      sessionId: "pi-keep",
      entryId: "u1",
      kind: "decision",
      text: "PI_PIN_KEEP_MISSING_AGY",
      gitBranch: "main",
      files: [],
    });
    const entriesBefore = (
      db
        .prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id='agy:force-preserve'")
        .get() as { n: number }
    ).n;
    assert.ok(entriesBefore > 0);
    db.close();

    const summaryPath = join(agyDir, "conversation_summaries.db");
    const backupPath = join(agyDir, "conversation_summaries.db.bak");
    renameSync(summaryPath, backupPath);
    const missingForce = syncRepo(repo, agentDir, { agyDir, force: true });
    db = openMemoryDb(missingForce.location.dbPath);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:force-preserve'").get() as { n: number }).n,
      1,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id='agy:force-preserve'").get() as { n: number }).n,
      entriesBefore,
    );
    assert.ok(searchMemory(db, { query: "AGY_FORCE_PRESERVE_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_KEEP_MISSING_AGY", scope: "note" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_KEEP_TASK" }).length >= 1);
    db.close();

    renameSync(backupPath, summaryPath);
    const restored = syncRepo(repo, agentDir, { agyDir });
    assert.equal(restored.stats.externalSources?.agy?.indexed, 0);
    db = openMemoryDb(restored.location.dbPath);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:force-preserve'").get() as { n: number }).n,
      1,
    );
    assert.ok(searchMemory(db, { query: "AGY_FORCE_PRESERVE_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_KEEP_MISSING_AGY", scope: "note" }).length >= 1);
    db.close();

    const transcriptPath = join(
      agyDir,
      "brain",
      "force-preserve",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    rmSync(transcriptPath);
    mkdirSync(transcriptPath, { recursive: true });
    const parseFail = syncRepo(repo, agentDir, { agyDir, force: true });
    assert.equal(parseFail.stats.externalSources?.agy?.incomplete, true);
    db = openMemoryDb(parseFail.location.dbPath);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:force-preserve'").get() as { n: number }).n,
      1,
    );
    assert.ok(searchMemory(db, { query: "AGY_FORCE_PRESERVE_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_KEEP_MISSING_AGY", scope: "note" }).length >= 1);
    db.close();
  }

  // Codex sessions/ directory temporarily missing on force.
  {
    const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-force-missing-codex-");
    const codexDir = join(root, "codex");
    writeCodexRollout(codexDir, "sessions/force.jsonl", [
      { timestamp: "2026-12-02T09:00:00Z", type: "session_meta", payload: { id: "force-codex", cwd: repo } },
      {
        timestamp: "2026-12-02T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "CODEX_FORCE_PRESERVE_BODY" }] },
      },
    ]);
    const initial = syncRepo(repo, agentDir, { codexDir });
    let db = openMemoryDb(initial.location.dbPath);
    insertPinNote(db, {
      sessionId: null,
      entryId: null,
      kind: "decision",
      text: "PI_PIN_KEEP_MISSING_CODEX",
      gitBranch: "main",
      files: [],
    });
    db.close();
    const sessionsPath = join(codexDir, "sessions");
    const backupPath = join(codexDir, "sessions.bak");
    renameSync(sessionsPath, backupPath);
    const missingForce = syncRepo(repo, agentDir, { codexDir, force: true });
    db = openMemoryDb(missingForce.location.dbPath);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='codex:force-codex'").get() as { n: number }).n,
      1,
    );
    assert.ok(searchMemory(db, { query: "CODEX_FORCE_PRESERVE_BODY" }).length >= 1);
    assert.ok(searchMemory(db, { query: "PI_PIN_KEEP_MISSING_CODEX", scope: "note" }).length >= 1);
    db.close();
    renameSync(backupPath, sessionsPath);
    const restored = syncRepo(repo, agentDir, { codexDir });
    assert.equal(restored.stats.externalSources?.codex?.indexed, 0);
    db = openMemoryDb(restored.location.dbPath);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='codex:force-codex'").get() as { n: number }).n,
      1,
    );
    assert.ok(searchMemory(db, { query: "CODEX_FORCE_PRESERVE_BODY" }).length >= 1);
    db.close();
  }
});

test("non-force sync skips unchanged Agy and Codex files on mtime/size", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-skip-unchanged-");
  writePiSession(repo, agentDir, "pi-skip", [
    piHeader("pi-skip", repo, "2026-12-01T09:00:00Z"),
    piUser("u1", null, "PI_SKIP_TASK", "2026-12-01T09:01:00Z"),
  ]);
  const agyDir = join(root, "agy");
  const summaries = openAgySummaryDb(agyDir);
  insertAgySummary(summaries, {
    conversationId: "skip-agy",
    workspacePaths: [repo],
  });
  writeAgyTranscript(agyDir, "skip-agy", [
    { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "AGY_SKIP_BODY", created_at: "2026-12-02T09:00:00Z" },
  ]);
  summaries.close();
  const codexDir = join(root, "codex");
  writeCodexRollout(codexDir, "sessions/skip.jsonl", [
    { timestamp: "2026-12-03T09:00:00Z", type: "session_meta", payload: { id: "skip-codex", cwd: repo } },
    {
      timestamp: "2026-12-03T09:00:01Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "CODEX_SKIP_BODY" }] },
    },
  ]);
  const first = syncRepo(repo, agentDir, { agyDir, codexDir });
  const db = openMemoryDb(first.location.dbPath);
  const entriesBefore = (
    db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }
  ).n;
  const ftsBefore = (
    db.prepare("SELECT COUNT(*) AS n FROM fts_docs").get() as { n: number }
  ).n;
  const second = syncRepo(repo, agentDir, { agyDir, codexDir });
  assert.equal(second.stats.sessionsSynced, 0);
  assert.ok((second.stats.externalSources?.agy?.skipped ?? 0) >= 1);
  assert.ok((second.stats.externalSources?.codex?.skipped ?? 0) >= 1);
  assert.equal(second.stats.externalSources?.agy?.indexed, 0);
  assert.equal(second.stats.externalSources?.codex?.indexed, 0);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n,
    entriesBefore,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM fts_docs").get() as { n: number }).n,
    ftsBefore,
  );
  db.close();
});

test("Codex reconciliation caps at 80 tool entries and ignores plain assistant rows", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-codex-cap-");
  const codexDir = join(root, "codex");
  const makeRollout = (
    id: string,
    pairCount: number,
    plainAssistantCount: number,
  ): unknown[] => {
    const lines: unknown[] = [
      {
        timestamp: "2026-12-12T09:00:00Z",
        type: "session_meta",
        payload: { id, cwd: repo },
      },
      {
        timestamp: "2026-12-12T09:00:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: `TASK_${id}` }] },
      },
    ];
    for (let i = 0; i < plainAssistantCount; i++) {
      lines.push({
        timestamp: `2026-12-12T09:01:${String(i % 60).padStart(2, "0")}Z`,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `plain assistant ${i}` }] },
      });
    }
    for (let i = 0; i < pairCount; i++) {
      lines.push(
        {
          timestamp: `2026-12-12T09:02:${String(i % 60).padStart(2, "0")}Z`,
          type: "response_item",
          payload: { type: "function_call", name: "shell", call_id: `c-${i}`, arguments: "{}" },
        },
        {
          timestamp: `2026-12-12T09:03:${String(i % 60).padStart(2, "0")}Z`,
          type: "response_item",
          payload: { type: "function_call_output", call_id: `c-${i}`, output: `out-${i}` },
        },
      );
    }
    return lines;
  };
  writeCodexRollout(codexDir, "sessions/under-cap.jsonl", makeRollout("codex-under", 40, 10));
  const first = syncRepo(repo, agentDir, { codexDir });
  let db = openMemoryDb(first.location.dbPath);
  const under = buildResume(db, first.location, {
    sessionId: "codex:codex-under",
    includeWorkspace: false,
  });
  assert.equal(under.selected?.toolCallState, "settled");
  db.close();

  writeCodexRollout(codexDir, "sessions/over-cap.jsonl", makeRollout("codex-over", 41, 0));
  const second = syncRepo(repo, agentDir, { codexDir });
  db = openMemoryDb(second.location.dbPath);
  t.after(() => db.close());
  const over = buildResume(db, second.location, {
    sessionId: "codex:codex-over",
    includeWorkspace: false,
  });
  assert.equal(over.selected?.toolCallState, "unknown");
  assert.ok(
    over.warnings.some((warning) =>
      /scan window was exceeded|last 80 tool entries/i.test(warning),
    ),
  );
});

test("Codex strips inline single-block templates and discovers a single-line rollout without newline", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-codex-inline-");
  const codexDir = join(root, "codex");
  writeCodexRollout(codexDir, "sessions/inline.jsonl", [
    { timestamp: "2026-12-12T09:00:00Z", type: "session_meta", payload: { id: "codex-inline", cwd: repo } },
    {
      timestamp: "2026-12-12T09:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: "<environment_context>cwd: /repo</environment_context>\n<permissions instructions>allow</permissions instructions>\nPlease tune batch size",
          },
        ],
      },
    },
  ]);
  // Single-line rollout with no trailing newline.
  mkdirSync(join(codexDir, "sessions"), { recursive: true });
  writeFileSync(
    join(codexDir, "sessions", "single-line.jsonl"),
    JSON.stringify({
      timestamp: "2026-12-12T09:10:00Z",
      type: "session_meta",
      payload: { id: "codex-single-line", cwd: repo },
    }),
  );
  const { location } = syncRepo(repo, agentDir, { codexDir });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const row = db
    .prepare("SELECT turn_count, first_user_msg FROM sessions WHERE session_id='codex:codex-inline'")
    .get() as { turn_count: number; first_user_msg: string };
  assert.equal(row.turn_count, 1);
  assert.equal(row.first_user_msg, "Please tune batch size");
  const entry = db
    .prepare(
      "SELECT text_content, is_substantive_user FROM entries WHERE session_id='codex:codex-inline' AND role='user'",
    )
    .get() as { text_content: string; is_substantive_user: number };
  assert.equal(entry.text_content, "Please tune batch size");
  assert.equal(entry.is_substantive_user, 1);
  assert.ok(searchMemory(db, { query: "tune batch size", scope: "dialogue" }).length >= 1);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='codex:codex-single-line'").get() as { n: number }).n,
    1,
  );
});

test("mid-overwrite trailing partial Agy transcript preserves existing indexed rows on normal and force sync", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-partial-agy-");
  const agyDir = join(root, "agy");
  const summaries = openAgySummaryDb(agyDir);
  insertAgySummary(summaries, {
    conversationId: "partial-agy",
    workspacePaths: [repo],
    title: "Partial Agy",
  });
  const validLines = [
    {
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_PARTIAL_ONE",
      created_at: "2026-12-12T09:00:00Z",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      content: "AGY_PARTIAL_TWO",
      created_at: "2026-12-12T09:01:00Z",
    },
  ];
  const transcriptPath = writeAgyTranscript(agyDir, "partial-agy", validLines);
  summaries.close();
  const first = syncRepo(repo, agentDir, { agyDir });
  const dbPath = first.location.dbPath;
  const snapshot = () => {
    const db = openMemoryDb(dbPath);
    try {
      return {
        sessionCount: (
          db
            .prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:partial-agy'")
            .get() as { n: number }
        ).n,
        entryCount: (
          db
            .prepare("SELECT entry_count FROM sessions WHERE session_id='agy:partial-agy'")
            .get() as { entry_count: number }
        ).entry_count,
        entries: (
          db
            .prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id='agy:partial-agy'")
            .get() as { n: number }
        ).n,
        one: searchMemory(db, { query: "AGY_PARTIAL_ONE", scope: "dialogue" }).length,
        two: searchMemory(db, { query: "AGY_PARTIAL_TWO", scope: "dialogue" }).length,
      };
    } finally {
      db.close();
    }
  };
  const baseline = {
    sessionCount: 1,
    entryCount: 2,
    entries: 2,
    one: 1,
    two: 1,
  };
  assert.deepEqual(snapshot(), baseline);

  // Normal sync on a mid-overwrite partial file preserves the old rows.
  writeFileSync(transcriptPath, '{"type":');
  const normalPartial = syncRepo(repo, agentDir, { agyDir });
  assert.equal(normalPartial.stats.externalSources?.agy?.incomplete, true);
  assert.equal(normalPartial.stats.externalSources?.agy?.indexed, 0);
  assert.equal(normalPartial.stats.externalSources?.agy?.skipped, 1);
  assert.deepEqual(snapshot(), baseline);

  // Restoring the complete file re-syncs cleanly with no duplicates.
  writeAgyTranscript(agyDir, "partial-agy", validLines);
  const normalRestored = syncRepo(repo, agentDir, { agyDir });
  assert.equal(normalRestored.stats.externalSources?.agy?.incomplete, false);
  assert.equal(normalRestored.stats.externalSources?.agy?.indexed, 1);
  assert.deepEqual(snapshot(), baseline);

  // Force sync on the same partial overwrite also preserves old rows.
  writeFileSync(transcriptPath, '{"type":');
  const forcePartial = syncRepo(repo, agentDir, { agyDir, force: true });
  assert.equal(forcePartial.stats.externalSources?.agy?.incomplete, true);
  assert.equal(forcePartial.stats.externalSources?.agy?.indexed, 0);
  assert.equal(forcePartial.stats.externalSources?.agy?.skipped, 1);
  assert.deepEqual(snapshot(), baseline);

  // Restoring and force re-syncing remains clean with one session and no duplicates.
  writeAgyTranscript(agyDir, "partial-agy", validLines);
  const forceRestored = syncRepo(repo, agentDir, { agyDir, force: true });
  assert.equal(forceRestored.stats.externalSources?.agy?.incomplete, false);
  assert.deepEqual(snapshot(), baseline);

  // A normal append with a valid completed prefix plus trailing partial line indexes the prefix.
  const appended =
    [...validLines, {
      step_index: 3,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_PARTIAL_THREE",
      created_at: "2026-12-12T09:02:00Z",
    }]
      .map((line) => JSON.stringify(line))
      .join("\n") + '\n{"type":';
  writeFileSync(transcriptPath, appended);
  const appendSync = syncRepo(repo, agentDir, { agyDir });
  assert.equal(appendSync.stats.externalSources?.agy?.incomplete, false);
  assert.equal(appendSync.stats.externalSources?.agy?.indexed, 1);
  const afterAppend = snapshot();
  assert.equal(afterAppend.sessionCount, 1);
  assert.equal(afterAppend.entryCount, 3);
  assert.equal(afterAppend.entries, 3);
  const db = openMemoryDb(dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "AGY_PARTIAL_THREE", scope: "dialogue" }).length, 1);
});

test("zero-byte Agy transcript overwrite preserves existing indexed rows on normal and force sync", (t) => {
  const { root, agentDir, repo } = sandbox(t, "pi-mem-p1-zero-agy-");
  const agyDir = join(root, "agy");
  const summaries = openAgySummaryDb(agyDir);
  insertAgySummary(summaries, {
    conversationId: "zero-agy",
    workspacePaths: [repo],
    title: "Zero Agy",
  });
  const validLines = [
    {
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "AGY_ZERO_KEEP_ONE",
      created_at: "2026-12-12T09:00:00Z",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      content: "AGY_ZERO_KEEP_TWO",
      created_at: "2026-12-12T09:01:00Z",
    },
  ];
  const transcriptPath = writeAgyTranscript(agyDir, "zero-agy", validLines);
  summaries.close();
  const first = syncRepo(repo, agentDir, { agyDir });
  const dbPath = first.location.dbPath;
  const snapshot = () => {
    const db = openMemoryDb(dbPath);
    try {
      return {
        sessionCount: (
          db
            .prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id='agy:zero-agy'")
            .get() as { n: number }
        ).n,
        entryCount: (
          db
            .prepare("SELECT entry_count FROM sessions WHERE session_id='agy:zero-agy'")
            .get() as { entry_count: number }
        ).entry_count,
        entries: (
          db
            .prepare("SELECT COUNT(*) AS n FROM entries WHERE session_id='agy:zero-agy'")
            .get() as { n: number }
        ).n,
        one: searchMemory(db, { query: "AGY_ZERO_KEEP_ONE", scope: "dialogue" }).length,
        two: searchMemory(db, { query: "AGY_ZERO_KEEP_TWO", scope: "dialogue" }).length,
      };
    } finally {
      db.close();
    }
  };
  const baseline = {
    sessionCount: 1,
    entryCount: 2,
    entries: 2,
    one: 1,
    two: 1,
  };
  assert.deepEqual(snapshot(), baseline);

  // Normal sync while overwritten to 0 bytes.
  writeFileSync(transcriptPath, "");
  const normalZero = syncRepo(repo, agentDir, { agyDir });
  assert.equal(normalZero.stats.externalSources?.agy?.incomplete, true);
  assert.equal(normalZero.stats.externalSources?.agy?.indexed, 0);
  assert.equal(normalZero.stats.externalSources?.agy?.skipped, 1);
  assert.deepEqual(snapshot(), baseline);

  // Restore and re-sync cleanly without duplicates.
  writeAgyTranscript(agyDir, "zero-agy", validLines);
  const normalRestored = syncRepo(repo, agentDir, { agyDir });
  assert.equal(normalRestored.stats.externalSources?.agy?.incomplete, false);
  assert.equal(normalRestored.stats.externalSources?.agy?.indexed, 1);
  assert.deepEqual(snapshot(), baseline);

  // Force sync while overwritten to 0 bytes.
  writeFileSync(transcriptPath, "");
  const forceZero = syncRepo(repo, agentDir, { agyDir, force: true });
  assert.equal(forceZero.stats.externalSources?.agy?.incomplete, true);
  assert.equal(forceZero.stats.externalSources?.agy?.indexed, 0);
  assert.equal(forceZero.stats.externalSources?.agy?.skipped, 1);
  assert.deepEqual(snapshot(), baseline);

  // Restore and force re-sync cleanly without duplicates.
  writeAgyTranscript(agyDir, "zero-agy", validLines);
  const forceRestored = syncRepo(repo, agentDir, { agyDir, force: true });
  assert.equal(forceRestored.stats.externalSources?.agy?.incomplete, false);
  assert.deepEqual(snapshot(), baseline);
});
