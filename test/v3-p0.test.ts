import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { SCHEMA_VERSION, openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { registerMemoryExtension } from "../src/extension.ts";
import { readCurrentBranch } from "../src/git.ts";
import { appendNote, notesLogPath } from "../src/notes.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  insertPinNote,
  readSessionEntries,
  searchMemory,
} from "../src/queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "../src/session-parser.ts";
import { syncProjectMemory } from "../src/sync.ts";

const CLI = new URL("../bin/pi-memory.ts", import.meta.url).pathname;

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
}

function makeSandbox(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  return { root, projectDir, agentDir, sessionDir };
}

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function userMsg(
  id: string,
  parentId: string | null,
  text: string,
  timestamp: string,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

test("v2 -> v3 migration preserves worktrees and unrelated meta, drops raw_json, and rebuilds cleanly", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-v2v3-");
  const sessionFile = join(sessionDir, "2026-12-10_mig.jsonl");
  writeFileSync(
    sessionFile,
    jsonl([
      {
        type: "session",
        id: "mig",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      userMsg("u1", null, "迁移测试 MIGRATION_V3_OK", "2026-12-10T08:01:00.000Z"),
    ]),
  );

  // Build an authentic v2 database on disk before opening with v3 code.
  const dbPath = join(projectDir, ".pi", "old-school-memory.sqlite");
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  appendNote(dbPath, {
    kind: "decision",
    text: "MIGRATED_AGENT_NOTE survives v2->v3",
    agent: "agy",
    gitBranch: null,
    cwd: projectDir,
    files: ["src/db.ts"],
  });

  const v2 = new DatabaseSync(dbPath);
  v2.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE worktrees (cwd TEXT PRIMARY KEY, session_dir TEXT NOT NULL, last_branch TEXT, last_seen_at TEXT NOT NULL);
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, file_path TEXT NOT NULL UNIQUE,
      git_branch TEXT, session_name TEXT, parent_session TEXT, started_at TEXT, ended_at TEXT,
      entry_count INTEGER NOT NULL DEFAULT 0, turn_count INTEGER NOT NULL DEFAULT 0,
      branch_count INTEGER NOT NULL DEFAULT 1, first_user_msg TEXT,
      touched_files_json TEXT NOT NULL DEFAULT '[]', file_mtime_ms REAL NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      entry_id TEXT NOT NULL, raw_json TEXT NOT NULL
    );
    CREATE TABLE milestones (milestone_id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL);
    CREATE TABLE git_commits (sha TEXT PRIMARY KEY, short_sha TEXT NOT NULL, timestamp TEXT NOT NULL, subject TEXT NOT NULL);
    CREATE VIRTUAL TABLE memory_fts USING fts5(doc_id UNINDEXED, scope UNINDEXED, session_id UNINDEXED, entry_id UNINDEXED, timestamp UNINDEXED, is_active_branch UNINDEXED, title, body, tokenize='trigram');
    INSERT INTO worktrees VALUES ('/preserved/wt', '/preserved/sessions', 'old-br', '2026-12-01T00:00:00Z');
    INSERT INTO meta VALUES ('custom_keep', 'alive');
    INSERT INTO meta VALUES ('git_refs_fingerprint', 'stale-fp');
    INSERT INTO meta VALUES ('notes_log_sig:${notesLogPath(dbPath)}', 'stale-sig');
    PRAGMA user_version = 2;
  `);
  v2.close();

  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });

  const db = openMemoryDb(dbPath);
  t.after(() => db.close());

  const version = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);

  const preservedWt = db
    .prepare("SELECT session_dir, last_branch FROM worktrees WHERE cwd = '/preserved/wt'")
    .get() as { session_dir: string; last_branch: string } | undefined;
  assert.equal(preservedWt?.session_dir, "/preserved/sessions");
  assert.equal(preservedWt?.last_branch, "old-br");

  const noteSig = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(`notes_log_sig:${notesLogPath(dbPath)}`) as { value: string } | undefined;
  assert.ok(noteSig && noteSig.value !== "stale-sig", "notes log stat signature must be refreshed");

  const keptMeta = db
    .prepare("SELECT value FROM meta WHERE key = 'custom_keep'")
    .get() as { value: string } | undefined;
  assert.equal(keptMeta?.value, "alive");
  const staleFp = db
    .prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'")
    .get();
  assert.equal(staleFp, undefined);

  const entryCols = (
    db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  assert.equal(entryCols.includes("raw_json"), false);
  assert.ok(entryCols.includes("byte_offset"));
  assert.ok(entryCols.includes("byte_length"));
  assert.ok(entryCols.includes("line_hash"));

  assert.equal(searchMemory(db, { query: "MIGRATION_V3_OK" }).length, 1);
  assert.equal(
    searchMemory(db, { query: "MIGRATED_AGENT_NOTE", scope: "note" }).length,
    1,
  );
});

test("1-char/2-char CJK and 2-char ASCII use FTS5 BM25 with title boost over newer body docs", (t) => {
  const { projectDir, agentDir } = makeSandbox(t, "pi-mem-cjk-rank-");
  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const pairs: Array<{ query: string; filler: string }> = [
    { query: "锁", filler: "无关测试文本内容" },
    { query: "缓存", filler: "无关测试文本内容" },
    { query: "微调", filler: "无关测试文本内容" },
    { query: "DB", filler: "unrelated filler words" },
  ];

  for (const { query, filler } of pairs) {
    upsertFtsDocWithDb(db, {
      docId: `title:${query}`,
      scope: "note",
      sessionId: "",
      entryId: "",
      seq: null,
      role: "note",
      gitBranch: null,
      timestamp: "2026-12-01T00:00:00Z",
      isActiveBranch: true,
      filesJson: "[]",
      title: query,
      body: filler,
    });
    upsertFtsDocWithDb(db, {
      docId: `body:${query}`,
      scope: "note",
      sessionId: "",
      entryId: "",
      seq: null,
      role: "note",
      gitBranch: null,
      timestamp: "2026-12-02T00:00:00Z",
      isActiveBranch: true,
      filesJson: "[]",
      title: filler,
      body: query,
    });
  }

  for (const { query } of pairs) {
    const hits = searchMemory(db, { query, scope: "note" });
    assert.deepEqual(
      hits.map((h) => h.docId),
      [`title:${query}`, `body:${query}`],
      `title doc should outrank newer body doc for "${query}"`,
    );
    assert.ok(hits[0]!.score > hits[1]!.score && hits[1]!.score > 0);
  }
});

test("relaxed CJK, mixed CJK+ASCII, and infix substring fallback match cleanly", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-relaxed-");
  writeFileSync(
    join(sessionDir, "2026-12-10_rel.jsonl"),
    jsonl([
      {
        type: "session",
        id: "rel",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      userMsg("u1", null, "讨论缓存的策略和淘汰机制", "2026-12-10T08:01:00.000Z"),
      userMsg("u2", "u1", "排查使用SQLite锁导致的DB超时", "2026-12-10T08:02:00.000Z"),
      {
        type: "message",
        id: "a1",
        parentId: "u2",
        timestamp: "2026-12-10T08:03:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "检查训练脚本" },
            {
              type: "toolCall",
              name: "read",
              arguments: { path: "scripts/train_dpo.py" },
            },
          ],
        },
      },
    ]),
  );

  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // 缓存策略 -> strict phrase fails on 缓存的策略, relaxed bigram OR succeeds
  const cjkRelaxed = searchMemory(db, { query: "缓存策略" });
  assert.equal(cjkRelaxed.length, 1);
  assert.equal(cjkRelaxed[0]!.entryId, "u1");

  // Mixed query: SQLite DB 锁 matches u2 strictly (even though SQLite was adjacent to CJK!)
  const mixedStrict = searchMemory(db, { query: "SQLite DB 锁" });
  assert.equal(mixedStrict.length, 1);
  assert.equal(mixedStrict[0]!.entryId, "u2");

  // Mixed query relaxed fallback when an extra absent token is present
  const mixedRelaxed = searchMemory(db, { query: "SQLite DB 锁 不存在关键词" });
  assert.equal(mixedRelaxed.length, 1);
  assert.equal(mixedRelaxed[0]!.entryId, "u2");

  // ASCII infix substring falls back to bounded instr() scan on fts_docs
  const infixHits = searchMemory(db, { query: "rain_dp", scope: "tool" });
  assert.equal(infixHits.length, 1);
  assert.equal(infixHits[0]!.entryId, "a1");
});

test("punctuation and FTS5 syntax characters never throw", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-punct-");
  writeFileSync(
    join(sessionDir, "2026-12-10_punct.jsonl"),
    jsonl([
      {
        type: "session",
        id: "punct",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      userMsg(
        "u1",
        null,
        'Debug C++ template foo:bar and a*b plus "unclosed quote +++',
        "2026-12-10T08:01:00.000Z",
      ),
    ]),
  );

  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  for (const q of ["C++", "foo:bar", '"unclosed', "a*b", "+++", '""', "NEAR/3"]) {
    assert.doesNotThrow(() => searchMemory(db, { query: q }), `query ${q} must not throw`);
  }
  assert.equal(searchMemory(db, { query: "C++" }).length, 1);
  assert.equal(searchMemory(db, { query: "foo:bar" }).length, 1);
  assert.equal(searchMemory(db, { query: '"unclosed' }).length, 1);
  assert.equal(searchMemory(db, { query: "a*b" }).length, 1);
  assert.equal(searchMemory(db, { query: "+++" }).length, 1);
});

test("scope=all excludes thinking by default, deduplicates (session_id, entry_id), and supports includeThinking", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-think-");
  writeFileSync(
    join(sessionDir, "2026-12-10_think.jsonl"),
    jsonl([
      {
        type: "session",
        id: "think",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-12-10T08:01:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "PRIVATE_THOUGHT_ONLY and SHARED_DEDUP_TERM",
            },
            { type: "text", text: "Public answer mentioning SHARED_DEDUP_TERM" },
            {
              type: "toolCall",
              name: "edit",
              arguments: { path: "SHARED_DEDUP_TERM.ts" },
            },
          ],
        },
      },
    ]),
  );

  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Excluded by default under scope=all
  assert.equal(searchMemory(db, { query: "PRIVATE_THOUGHT_ONLY" }).length, 0);

  // Returned when includeThinking=true or scope="thinking"
  const withThinking = searchMemory(db, {
    query: "PRIVATE_THOUGHT_ONLY",
    includeThinking: true,
  });
  assert.equal(withThinking.length, 1);
  assert.equal(withThinking[0]!.scope, "thinking");

  const scopedThinking = searchMemory(db, {
    query: "PRIVATE_THOUGHT_ONLY",
    scope: "thinking",
  });
  assert.equal(scopedThinking.length, 1);
  assert.equal(scopedThinking[0]!.scope, "thinking");

  // Deduplicated by (session_id, entry_id) when scope="all": dialogue beats tool
  const deduped = searchMemory(db, {
    query: "SHARED_DEDUP_TERM",
    includeThinking: true,
  });
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]!.scope, "dialogue");
  assert.equal(deduped[0]!.entryId, "a1");

  // Explicit tool scope still finds the tool doc
  const toolOnly = searchMemory(db, {
    query: "SHARED_DEDUP_TERM",
    scope: "tool",
  });
  assert.equal(toolOnly.length, 1);
  assert.equal(toolOnly[0]!.scope, "tool");
});

test("multi-query RRF, branch/file filters, enriched SearchHit, extension & CLI flags work end-to-end", async (t) => {
  const { root, projectDir, agentDir, sessionDir } = makeSandbox(
    t,
    "pi-mem-rrf-",
  );

  git(projectDir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(projectDir, "other.ts"), "export const x = 1;\n");
  git(projectDir, ["add", "other.ts"]);
  git(projectDir, ["commit", "-q", "-m", "feat: prompt cache baseline"]);

  // Session 1 on main (English only)
  writeFileSync(
    join(sessionDir, "2026-12-10_main-sess.jsonl"),
    jsonl([
      {
        type: "session",
        id: "main-sess",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-10T08:01:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Investigated prompt cache hit rate on main" },
            {
              type: "toolCall",
              name: "read",
              arguments: { path: "src/other.ts" },
            },
          ],
        },
      },
    ]),
  );
  syncProjectMemory({ cwd: projectDir, agentDir });

  // Switch branch to feat/cache and add a bilingual session
  git(projectDir, ["checkout", "-q", "-b", "feat/cache"]);
  writeFileSync(
    join(sessionDir, "2026-12-10_cache-sess.jsonl"),
    jsonl([
      {
        type: "session",
        id: "cache-sess",
        timestamp: "2026-12-10T09:00:00.000Z",
        cwd: projectDir,
      },
      {
        type: "message",
        id: "c1",
        parentId: null,
        timestamp: "2026-12-10T09:01:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "优化 prompt cache 策略，显著提升提示词缓存命中率",
            },
            {
              type: "toolCall",
              name: "edit",
              arguments: { path: "src/cache.ts" },
            },
          ],
        },
      },
    ]),
  );

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // RRF fusion ranks the bilingual document matching BOTH queries #1
  const rrfHits = searchMemory(db, {
    queries: ["prompt cache", "提示词缓存"],
    scope: "dialogue",
  });
  assert.equal(rrfHits.length, 2);
  assert.equal(rrfHits[0]!.sessionId, "cache-sess");
  assert.equal(rrfHits[0]!.seq, 1);
  assert.equal(rrfHits[0]!.role, "assistant");
  assert.equal(rrfHits[0]!.gitBranch, "feat/cache");
  assert.ok(rrfHits[0]!.score > rrfHits[1]!.score);

  // Branch filter
  const branchHits = searchMemory(db, {
    query: "prompt cache",
    scope: "dialogue",
    branch: "feat/cache",
  });
  assert.deepEqual(
    branchHits.map((h) => h.sessionId),
    ["cache-sess"],
  );

  // File filter
  const fileHits = searchMemory(db, {
    query: "prompt cache",
    scope: "dialogue",
    file: "src/cache.ts",
  });
  assert.deepEqual(
    fileHits.map((h) => h.sessionId),
    ["cache-sess"],
  );

  // Extension tool supports `queries`, `branch`, `file`, `include_thinking`, and rejects empty
  const tools = new Map<
    string,
    { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }
  >();
  registerMemoryExtension(
    {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const ctx = {
    cwd: projectDir,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "ext-s",
      getLeafId: () => null,
      getSessionDir: () => sessionDir,
    },
  };
  await assert.rejects(
    () => tools.get("memory_search")!.execute("tc0", {}, undefined, undefined, ctx),
    /non-empty/,
  );
  const extRes = await tools.get("memory_search")!.execute(
    "tc1",
    {
      queries: ["prompt cache", "提示词缓存"],
      branch: "feat/cache",
      file: "src/cache.ts",
    },
    undefined,
    undefined,
    ctx,
  );
  const extPayload = JSON.parse(extRes.content[0]!.text) as {
    count: number;
    hits: Array<{ sessionId: string; seq: number; role: string; gitBranch: string; score: number }>;
  };
  assert.equal(extPayload.count, 1);
  assert.equal(extPayload.hits[0]!.sessionId, "cache-sess");
  assert.equal(extPayload.hits[0]!.seq, 1);
  assert.equal(extPayload.hits[0]!.role, "assistant");
  assert.equal(extPayload.hits[0]!.gitBranch, "feat/cache");
  assert.ok(extPayload.hits[0]!.score > 0);

  // CLI flags: --queries, --branch, --file, --q
  const cliEnv = { ...process.env, HOME: root };
  // Put sessions under HOME/.pi/agent so CLI finds them too
  const cliSessionDir = getPiSessionDir(projectDir, join(root, ".pi", "agent"));
  mkdirSync(cliSessionDir, { recursive: true });
  const cliOut = execFileSync(
    process.execPath,
    [
      CLI,
      "search",
      "--queries",
      "prompt cache|提示词缓存",
      "--branch",
      "feat/cache",
      "--file",
      "src/cache.ts",
    ],
    { cwd: projectDir, env: cliEnv, encoding: "utf8" },
  );
  const cliHits = JSON.parse(cliOut) as Array<{ sessionId: string }>;
  assert.equal(cliHits.length, 1);
  assert.equal(cliHits[0]!.sessionId, "cache-sess");

  const cliRepeatable = execFileSync(
    process.execPath,
    [CLI, "search", "--q", "prompt cache", "--q", "提示词缓存", "--scope", "dialogue"],
    { cwd: projectDir, env: cliEnv, encoding: "utf8" },
  );
  const cliRepHits = JSON.parse(cliRepeatable) as Array<{ sessionId: string }>;
  assert.equal(cliRepHits[0]!.sessionId, "cache-sess");
});

test("byte-offset includeRawToolOutput reads exact toolResult after multi-byte UTF-8 CJK lines", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-utf8-");
  const toolLine = {
    type: "message",
    id: "tr1",
    parentId: "u2",
    timestamp: "2026-12-10T08:03:00.000Z",
    message: {
      role: "toolResult",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "原始工具输出：验证多字节偏移准确 ✅ line2" }],
    },
  };
  const toolLineStr = JSON.stringify(toolLine);
  writeFileSync(
    join(sessionDir, "2026-12-10_utf8.jsonl"),
    jsonl([
      {
        type: "session",
        id: "utf8-sess",
        timestamp: "2026-12-10T08:00:00.000Z",
        cwd: projectDir,
      },
      userMsg("u1", null, "🚀 第一条多字节中文消息：深度学习训练日志分析", "2026-12-10T08:01:00.000Z"),
      userMsg("u2", "u1", "第二条包含日本語と한국어和表情🔥的行", "2026-12-10T08:02:00.000Z"),
      toolLine,
    ]),
  );

  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const compact = readSessionEntries(db, {
    sessionId: "utf8-sess",
    entryId: "tr1",
    includeRawToolOutput: false,
  });
  const trCompact = compact.entries.find((e) => e.entryId === "tr1")!;
  assert.ok(
    trCompact.content.includes(`${Buffer.byteLength(toolLineStr, "utf8")} bytes raw`),
  );

  const raw = readSessionEntries(db, {
    sessionId: "utf8-sess",
    entryId: "tr1",
    includeRawToolOutput: true,
  });
  const trRaw = raw.entries.find((e) => e.entryId === "tr1")!;
  assert.equal(trRaw.content, "原始工具输出：验证多字节偏移准确 ✅ line2");
});

test("incremental tail sync handles head/tail rewrites, partial trailing lines, label clear, rename, and pin cleanup", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-tail-");
  const file = join(sessionDir, "2026-12-10_tail.jsonl");
  const header = {
    type: "session",
    id: "tail-sess",
    timestamp: "2026-12-10T08:00:00.000Z",
    cwd: projectDir,
  };
  const e1 = userMsg("u1", null, "第一轮 HEAD_ORIGINAL", "2026-12-10T08:01:00.000Z");
  const e2 = userMsg("u2", "u1", "第二轮 TAIL_ORIGINAL", "2026-12-10T08:02:00.000Z");

  writeFileSync(file, jsonl([header, e1, e2]));
  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Plant a fallback pin: milestone, then append a flushed custom note -> pin: row cleaned up
  insertPinNote(db, {
    sessionId: "tail-sess",
    entryId: "u2",
    kind: "decision",
    text: "TEMP_PIN_FALLBACK",
    gitBranch: null,
  });
  assert.equal(searchMemory(db, { query: "TEMP_PIN_FALLBACK", scope: "note" }).length, 1);

  // Append a partial incomplete line first, sync, then complete it
  const noteRec = {
    type: "custom",
    id: "n1",
    parentId: "u2",
    timestamp: "2026-12-10T08:03:00.000Z",
    customType: MEMORY_NOTE_CUSTOM_TYPE,
    data: { kind: "decision", text: "FLUSHED_NOTE_REAL", targetEntryId: "u2" },
  };
  const noteStr = JSON.stringify(noteRec);
  appendFileSync(file, noteStr.slice(0, 20));
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "FLUSHED_NOTE_REAL", scope: "note" }).length, 0);

  appendFileSync(file, noteStr.slice(20) + "\n");
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "FLUSHED_NOTE_REAL", scope: "note" }).length, 1);
  assert.equal(
    searchMemory(db, { query: "TEMP_PIN_FALLBACK", scope: "note" }).length,
    0,
    "obsolete pin: row must be cleaned up when real note arrives",
  );

  // Label add then clear via tail sync
  appendFileSync(
    file,
    JSON.stringify({
      type: "label",
      id: "l1",
      parentId: "n1",
      targetId: "u1",
      timestamp: "2026-12-10T08:04:00.000Z",
      label: "TEMP_LABEL_XYZ",
    }) + "\n",
  );
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "TEMP_LABEL_XYZ", scope: "note" }).length, 1);

  appendFileSync(
    file,
    JSON.stringify({
      type: "label",
      id: "l2",
      parentId: "l1",
      targetId: "u1",
      timestamp: "2026-12-10T08:05:00.000Z",
      label: "",
    }) + "\n",
  );
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "TEMP_LABEL_XYZ", scope: "note" }).length, 0);

  // Rewriting the HEAD line (seq=1) while growing the file must trigger a full rebuild
  const e1Rewritten = userMsg(
    "u1",
    null,
    "第一轮 HEAD_REWRITTEN",
    "2026-12-10T08:01:00.000Z",
  );
  const e3 = userMsg("u3", "u2", "第三轮 EXTRA_GROWTH", "2026-12-10T08:06:00.000Z");
  writeFileSync(file, jsonl([header, e1Rewritten, e2, noteRec, e3]));
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "HEAD_ORIGINAL" }).length, 0);
  assert.equal(searchMemory(db, { query: "HEAD_REWRITTEN" }).length, 1);
  assert.equal(searchMemory(db, { query: "EXTRA_GROWTH" }).length, 1);

  // Rewriting the TAIL line (seq=N) while growing the file must also trigger a full rebuild
  const e3Rewritten = userMsg(
    "u3",
    "u2",
    "第三轮 TAIL_REWRITTEN",
    "2026-12-10T08:06:00.000Z",
  );
  const e4 = userMsg("u4", "u3", "第四轮 AFTER_TAIL_REWRITE", "2026-12-10T08:07:00.000Z");
  writeFileSync(file, jsonl([header, e1Rewritten, e2, noteRec, e3Rewritten, e4]));
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(searchMemory(db, { query: "EXTRA_GROWTH" }).length, 0);
  assert.equal(searchMemory(db, { query: "TAIL_REWRITTEN" }).length, 1);
  assert.equal(searchMemory(db, { query: "AFTER_TAIL_REWRITE" }).length, 1);
});

test("activeBranchIds stays resilient when trailing metadata entries have parentId: null", (t) => {
  const { projectDir, agentDir, sessionDir } = makeSandbox(t, "pi-mem-meta-leaf-");
  const file = join(sessionDir, "2026-12-10_meta.jsonl");
  const header = {
    type: "session",
    id: "meta-sess",
    timestamp: "2026-12-10T08:00:00.000Z",
    cwd: projectDir,
  };
  writeFileSync(
    file,
    jsonl([
      header,
      userMsg("u1", null, "主分支第一条 ACTIVE_CONV_1", "2026-12-10T08:01:00.000Z"),
      userMsg("u2", "u1", "主分支第二条 ACTIVE_CONV_2", "2026-12-10T08:02:00.000Z"),
      {
        type: "session_info",
        id: "si1",
        parentId: null,
        timestamp: "2026-12-10T08:03:00.000Z",
        name: "Renamed Without Parent",
      },
    ]),
  );

  const { location } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const active1 = searchMemory(db, {
    query: "ACTIVE_CONV_1",
    includeAbandonedBranches: false,
  });
  assert.equal(active1.length, 1);
  assert.equal(active1[0]!.title, "user | Renamed Without Parent");

  const sess1 = db
    .prepare("SELECT branch_count FROM sessions WHERE session_id = 'meta-sess'")
    .get() as { branch_count: number };
  assert.equal(sess1.branch_count, 1);

  // Also test appending a trailing unlinked custom metadata entry via incremental tail sync
  appendFileSync(
    file,
    JSON.stringify({
      type: "custom",
      id: "c_orphan",
      parentId: null,
      timestamp: "2026-12-10T08:04:00.000Z",
      customType: "some:metadata",
      data: { k: "v" },
    }) + "\n",
  );
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });

  const active2 = searchMemory(db, {
    query: "ACTIVE_CONV_2",
    includeAbandonedBranches: false,
  });
  assert.equal(active2.length, 1);
  const sess2 = db
    .prepare("SELECT branch_count FROM sessions WHERE session_id = 'meta-sess'")
    .get() as { branch_count: number };
  assert.equal(sess2.branch_count, 1);
});

test("readCurrentBranch reads .git/HEAD directly for main repos, linked worktrees, and detached HEAD", (t) => {
  const { root, projectDir } = makeSandbox(t, "pi-mem-githead-");
  git(projectDir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(projectDir, "f.txt"), "hello\n");
  git(projectDir, ["add", "f.txt"]);
  git(projectDir, ["commit", "-q", "-m", "init"]);

  assert.equal(readCurrentBranch(projectDir), "main");

  const nested = join(projectDir, "a", "b");
  mkdirSync(nested, { recursive: true });
  assert.equal(readCurrentBranch(nested), "main");

  const wtDir = join(root, "wt-exp");
  git(projectDir, ["worktree", "add", "-q", "-b", "exp/fast-head", wtDir]);
  assert.equal(readCurrentBranch(wtDir), "exp/fast-head");

  const headSha = git(projectDir, ["rev-parse", "--short=7", "HEAD"]).trim();
  git(projectDir, ["checkout", "-q", "--detach", "HEAD"]);
  assert.equal(readCurrentBranch(projectDir), `detached@${headSha}`);
});
