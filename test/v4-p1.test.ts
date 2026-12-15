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
import { SCHEMA_VERSION, openMemoryDb, reconcileSupersessions } from "../src/db.ts";
import { registerMemoryExtension } from "../src/extension.ts";
import { readHeadSha, resolveProjectLocation } from "../src/git.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  buildL0PromptContext,
  computeNoteStaleness,
  runReadOnlySql,
  searchMemory,
} from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

const CLI = new URL("../bin/pi-memory.ts", import.meta.url).pathname;

function line(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

function userMsg(id: string, parentId: string | null, text: string, ts: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function makeSandbox(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "proj");
  const agentDir = join(root, ".pi", "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: root,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  const git = (args: string[], extraEnv?: Record<string, string>, dir = cwd) =>
    execFileSync("git", args, {
      cwd: dir,
      env: extraEnv ? { ...env, ...extraEnv } : env,
      encoding: "utf8",
    }).trim();
  const cliJson = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [CLI, ...args], {
        cwd,
        env,
        encoding: "utf8",
      }),
    );
  return { root, cwd, agentDir, env, git, cliJson };
}

test("in-place v3 -> v4 schema migration preserves sessions, entries, milestones, and fts_docs without wiping", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-v4-mig-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "memory.sqlite");

  const v3 = new DatabaseSync(dbPath);
  v3.exec(`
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
      title TEXT NOT NULL, summary TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]'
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
      title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, content = '', contentless_delete = 1, tokenize = 'porter unicode61');

    INSERT INTO meta(key, value) VALUES ('git_refs_fingerprint', 'keep-fp');
    INSERT INTO worktrees VALUES ('/p', '/s', 'main', '2026-12-10T00:00:00Z');
    INSERT INTO sessions(session_id, cwd, file_path, git_branch, entry_count, turn_count, synced_at)
      VALUES ('s-keep', '/p', '/s/s-keep.jsonl', 'main', 1, 1, '2026-12-10T00:00:00Z');
    INSERT INTO entries(session_id, seq, entry_id, entry_type, role, text_content)
      VALUES ('s-keep', 1, 'e1', 'message', 'user', 'preserved v3 dialogue');
    INSERT INTO milestones(milestone_id, kind, timestamp, session_id, entry_id, git_branch, title, summary)
      VALUES ('entry:s-keep:n1', 'decision', '2026-12-10T01:00:00Z', 's-keep', 'e1', 'main', '[decision] keep v3 note', 'keep v3 note');
    INSERT INTO fts_docs(doc_id, scope, session_id, entry_id, seq, role, git_branch, timestamp, is_active_branch, files_json, title, body)
      VALUES ('milestone:entry:s-keep:n1', 'note', 's-keep', 'e1', NULL, 'decision', 'main', '2026-12-10T01:00:00Z', 1, '[]', '[decision] keep v3 note', 'keep v3 note');
    INSERT INTO memory_fts(rowid, title, body)
      SELECT id, title, body FROM fts_docs WHERE doc_id = 'milestone:entry:s-keep:n1';
    PRAGMA user_version = 3;
  `);
  v3.close();

  const db = openMemoryDb(dbPath);
  t.after(() => db.close());

  assert.equal(SCHEMA_VERSION, 4);
  const ver = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(ver.user_version, 4);

  // Every v3 row must survive intact with default v4 columns populated.
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id = 's-keep'").get() as { n: number }).n,
    1,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_id = 'e1'").get() as { n: number }).n,
    1,
  );
  const ms = db
    .prepare("SELECT status, supersedes_id FROM milestones WHERE milestone_id = 'entry:s-keep:n1'")
    .get() as { status: string; supersedes_id: string | null };
  assert.equal(ms.status, "active");
  assert.equal(ms.supersedes_id, null);

  const ftsDoc = db
    .prepare("SELECT status FROM fts_docs WHERE doc_id = 'milestone:entry:s-keep:n1'")
    .get() as { status: string };
  assert.equal(ftsDoc.status, "active");

  const fp = db
    .prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'")
    .get() as { value: string };
  assert.equal(fp.value, "keep-fp");

  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_milestones_status'")
    .get() as { name: string } | undefined;
  assert.equal(idx?.name, "idx_milestones_status");

  const hits = searchMemory(db, { query: "keep v3 note", scope: "note" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.status, "active");
});

test("memory_pin and pi-memory pin supersession reconciles across sync and force rebuild, ranks active above superseded, and filters activeNotesOnly", async (t) => {
  const { cwd, agentDir, git, cliJson } = makeSandbox(t, "pi-mem-v4-super-");
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(cwd, "cache.ts"), "export const v = 1;\n");
  git(["add", "cache.ts"]);
  git(["commit", "-q", "-m", "init cache"]);

  const sessionDir = getPiSessionDir(cwd, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "2026-12-12_s-life.jsonl");
  writeFileSync(
    sessionFile,
    line({ type: "session", id: "s-life", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(userMsg("u1", null, "compare cache backends", "2026-12-12T08:01:00Z")),
  );

  let noteCounter = 0;
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  registerMemoryExtension(
    {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) => {
        noteCounter++;
        appendFileSync(
          sessionFile,
          line({
            type: "custom",
            id: `note-${noteCounter}`,
            parentId: "u1",
            timestamp: `2026-12-12T08:0${noteCounter + 1}:00Z`,
            customType,
            data,
          }),
        );
      },
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );

  const ctx = {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "s-life",
      getLeafId: () => "u1",
      getSessionDir: () => sessionDir,
    },
  };

  // Pin initial decision via extension tool
  const firstRes = await tools.get("memory_pin")!.execute(
    "tc-1",
    {
      kind: "decision",
      text: "CACHE_STRATEGY use Redis for session cache",
      files: ["cache.ts"],
    },
    undefined,
    undefined,
    ctx,
  );
  const firstPin = JSON.parse(firstRes.content[0]!.text) as {
    milestoneId: string;
    commitSha: string;
    status: string;
  };
  assert.equal(firstPin.milestoneId, "entry:s-life:note-1");
  assert.equal(firstPin.status, "active");
  assert.equal(firstPin.commitSha, readHeadSha(cwd));

  // Pin superseding decision via extension tool
  const secondRes = await tools.get("memory_pin")!.execute(
    "tc-2",
    {
      kind: "decision",
      text: "CACHE_STRATEGY switch to SQLite WAL instead of Redis",
      files: ["cache.ts"],
      supersedes: firstPin.milestoneId,
    },
    undefined,
    undefined,
    ctx,
  );
  const secondPin = JSON.parse(secondRes.content[0]!.text) as {
    milestoneId: string;
    supersedes: string;
  };
  assert.equal(secondPin.milestoneId, "entry:s-life:note-2");
  assert.equal(secondPin.supersedes, firstPin.milestoneId);

  // Also test CLI pin superseding and --status resolved
  const cliOld = cliJson(
    "pin",
    "decision",
    "CACHE_STRATEGY_CLI old CLI plan",
    "--agent",
    "agy",
  ) as { milestoneId: string };
  const cliNew = cliJson(
    "pin",
    "decision",
    "CACHE_STRATEGY_CLI new CLI plan",
    "--agent",
    "agy",
    "--supersedes",
    cliOld.milestoneId,
  ) as { milestoneId: string; supersedes: string };
  assert.equal(cliNew.supersedes, cliOld.milestoneId);

  cliJson(
    "pin",
    "deadend",
    "CACHE_STRATEGY_CLI closed deadend",
    "--agent",
    "agy",
    "--status",
    "resolved",
  );

  // Active decision must outrank superseded decision in default search
  const extSearchRes = await tools.get("memory_search")!.execute(
    "tc-3",
    { query: "CACHE_STRATEGY", scope: "note" },
    undefined,
    undefined,
    ctx,
  );
  const extHits = (
    JSON.parse(extSearchRes.content[0]!.text) as {
      hits: Array<{ docId: string; status?: string; score: number }>;
    }
  ).hits;
  const activeIdx = extHits.findIndex(
    (h) => h.docId === `milestone:${secondPin.milestoneId}`,
  );
  const oldIdx = extHits.findIndex(
    (h) => h.docId === `milestone:${firstPin.milestoneId}`,
  );
  assert.ok(activeIdx >= 0 && oldIdx >= 0);
  assert.ok(activeIdx < oldIdx, "active note must rank above superseded note");
  assert.equal(extHits[activeIdx]!.status, "active");
  assert.equal(extHits[oldIdx]!.status, "superseded");
  assert.ok(extHits[activeIdx]!.score > extHits[oldIdx]!.score);

  // active_notes_only via extension tool filters out superseded notes
  const activeOnlyExt = JSON.parse(
    (
      await tools.get("memory_search")!.execute(
        "tc-4",
        { query: "CACHE_STRATEGY", scope: "note", active_notes_only: true },
        undefined,
        undefined,
        ctx,
      )
    ).content[0]!.text,
  ) as { hits: Array<{ docId: string; status?: string }> };
  assert.ok(activeOnlyExt.hits.every((h) => h.status === "active"));
  assert.ok(
    !activeOnlyExt.hits.some(
      (h) => h.docId === `milestone:${firstPin.milestoneId}`,
    ),
  );

  // --active-notes-only via CLI filters out superseded and resolved notes
  const cliAll = cliJson("search", "CACHE_STRATEGY_CLI", "--scope", "note") as Array<{
    docId: string;
    status?: string;
  }>;
  assert.equal(cliAll.length, 3);
  assert.equal(cliAll[0]!.status, "active");

  const cliActiveOnly = cliJson(
    "search",
    "CACHE_STRATEGY_CLI",
    "--scope",
    "note",
    "--active-notes-only",
  ) as Array<{ docId: string; status?: string }>;
  assert.equal(cliActiveOnly.length, 1);
  assert.equal(cliActiveOnly[0]!.docId, `milestone:${cliNew.milestoneId}`);
  assert.equal(cliActiveOnly[0]!.status, "active");

  // Forced rebuild preserves supersession state across both session notes and CLI notes
  const { location } = syncProjectMemory({ cwd, agentDir, force: true });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const statuses = new Map(
    (
      db
        .prepare("SELECT milestone_id, status FROM milestones WHERE milestone_id IN (?, ?, ?, ?)")
        .all(
          firstPin.milestoneId,
          secondPin.milestoneId,
          cliOld.milestoneId,
          cliNew.milestoneId,
        ) as Array<{ milestone_id: string; status: string }>
    ).map((r) => [r.milestone_id, r.status]),
  );
  assert.equal(statuses.get(firstPin.milestoneId), "superseded");
  assert.equal(statuses.get(secondPin.milestoneId), "active");
  assert.equal(statuses.get(cliOld.milestoneId), "superseded");
  assert.equal(statuses.get(cliNew.milestoneId), "active");
  assert.equal(
    reconcileSupersessions(db),
    0,
    "reconcileSupersessions must be a no-op once rows are already reconciled",
  );

  // Non-note hits do not carry status or staleness keys
  const dialogueHits = searchMemory(db, { query: "compare cache backends", scope: "dialogue" });
  assert.equal(dialogueHits.length, 1);
  assert.equal("status" in dialogueHits[0]!, false);
  assert.equal("staleness" in dialogueHits[0]!, false);
});

test("readHeadSha and computeNoteStaleness track commit_sha and report code drift on cited files", (t) => {
  const { root, cwd, git, cliJson } = makeSandbox(t, "pi-mem-v4-stale-");

  // Non-git directory returns null
  assert.equal(readHeadSha(cwd), null);

  git(["init", "-q", "-b", "main"]);
  // Unborn branch returns null
  assert.equal(readHeadSha(cwd), null);

  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "engine.ts"), "export const mode = 'v1';\n");
  writeFileSync(join(cwd, "README.md"), "hello\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial engine"], {
    GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
  });
  const sha1 = git(["rev-parse", "HEAD"]);
  assert.equal(readHeadSha(cwd), sha1);

  // Verify readHeadSha works with packed-refs and linked worktrees too
  git(["pack-refs", "--all"]);
  assert.equal(readHeadSha(cwd), sha1);

  const wtDir = join(root, "wt-check");
  git(["worktree", "add", "-q", "-b", "exp/wt", wtDir]);
  assert.equal(readHeadSha(wtDir), sha1);

  // Pin a note citing ./src/engine.ts (leading ./ tests path normalization)
  const pinned = cliJson(
    "pin",
    "decision",
    "ENGINE_DRIFT_NOTE keep v1 engine",
    "--agent",
    "agy",
    "--files",
    "./src/engine.ts",
  ) as { milestoneId: string; commitSha: string };
  assert.equal(pinned.commitSha, sha1);

  // Unrelated file change must NOT mark note stale
  writeFileSync(join(cwd, "README.md"), "updated docs\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "docs update"], {
    GIT_AUTHOR_DATE: "2026-12-10T11:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T11:00:00Z",
  });
  const freshHits = cliJson("search", "ENGINE_DRIFT_NOTE", "--scope", "note") as Array<{
    staleness: unknown;
  }>;
  assert.equal(freshHits.length, 1);
  assert.equal(freshHits[0]!.staleness, null);

  // Two later commits modifying src/engine.ts -> commitsSince === 2, latestCommitSha === sha3
  writeFileSync(join(cwd, "src", "engine.ts"), "export const mode = 'v2';\n");
  git(["add", "src/engine.ts"]);
  git(["commit", "-q", "-m", "engine v2"], {
    GIT_AUTHOR_DATE: "2026-12-10T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T12:00:00Z",
  });

  writeFileSync(join(cwd, "src", "engine.ts"), "export const mode = 'v3';\n");
  git(["add", "src/engine.ts"]);
  git(["commit", "-q", "-m", "engine v3"], {
    GIT_AUTHOR_DATE: "2026-12-10T13:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T13:00:00Z",
  });
  const sha3 = git(["rev-parse", "HEAD"]);

  const staleHits = cliJson("search", "ENGINE_DRIFT_NOTE", "--scope", "note") as Array<{
    status: string;
    staleness: {
      commitsSince: number;
      changedFiles: string[];
      latestCommitSha: string | null;
    } | null;
  }>;
  assert.equal(staleHits.length, 1);
  assert.equal(staleHits[0]!.status, "active");
  assert.deepEqual(staleHits[0]!.staleness, {
    commitsSince: 2,
    changedFiles: ["src/engine.ts"],
    latestCommitSha: sha3,
  });

  // Also test computeNoteStaleness directly for empty files -> null
  const location = resolveProjectLocation(cwd);
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(
    computeNoteStaleness(db, {
      timestamp: "2026-12-10T10:00:00Z",
      commitSha: sha1,
      files: [],
    }),
    null,
  );
});

test("branch- and status-aware L0 prompt context prioritizes current branch sessions, decision/deadend active notes, and flags stale notes", (t) => {
  const { cwd, agentDir, git } = makeSandbox(t, "pi-mem-v4-l0-");
  git(["init", "-q", "-b", "feat/current"]);
  writeFileSync(join(cwd, "core.ts"), "export const x = 1;\n");
  git(["add", "core.ts"]);
  git(["commit", "-q", "-m", "base core"], {
    GIT_AUTHOR_DATE: "2026-12-10T08:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T08:00:00Z",
  });
  const baseSha = git(["rev-parse", "HEAD"]);

  writeFileSync(join(cwd, "core.ts"), "export const x = 2;\n");
  git(["add", "core.ts"]);
  git(["commit", "-q", "-m", "refactor core"], {
    GIT_AUTHOR_DATE: "2026-12-10T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T12:00:00Z",
  });

  const { location } = syncProjectMemory({ cwd, agentDir });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Seed 5 newer sessions on `other` branch and 3 older sessions on `feat/current`
  const insertSess = db.prepare(
    `INSERT INTO sessions (
      session_id, cwd, file_path, git_branch, session_name, started_at, ended_at,
      entry_count, turn_count, branch_count, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 2, 1, 1, '2026-12-12T00:00:00Z')`,
  );
  for (let i = 1; i <= 5; i++) {
    insertSess.run(
      `other-sess-${i}`,
      cwd,
      `/tmp/other-${i}.jsonl`,
      "main",
      `Main work ${i}`,
      `2026-12-12T1${i}:00:00Z`,
      `2026-12-12T1${i}:05:00Z`,
    );
  }
  for (let i = 1; i <= 3; i++) {
    insertSess.run(
      `curr-sess-${i}`,
      cwd,
      `/tmp/curr-${i}.jsonl`,
      "feat/current",
      `Current branch work ${i}`,
      `2026-12-11T0${i}:00:00Z`,
      `2026-12-11T0${i}:05:00Z`,
    );
  }

  // Seed notes: 1 superseded decision, 1 resolved deadend, 2 active decisions (1 stale), 1 active deadend, 4 newer active ideas
  const insertMs = db.prepare(
    `INSERT INTO milestones (
      milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha,
      title, summary, files_json, status, supersedes_id
    ) VALUES (?, ?, ?, NULL, NULL, 'feat/current', ?, ?, ?, ?, ?, NULL)`,
  );
  insertMs.run("ms-superseded", "decision", "2026-12-12T20:00:00Z", null, "[decision] OLD_SUPERSEDED", "old", "[]", "superseded");
  insertMs.run("ms-resolved", "deadend", "2026-12-12T19:00:00Z", null, "[deadend] OLD_RESOLVED", "resolved", "[]", "resolved");
  insertMs.run("ms-dec-stale", "decision", "2026-12-10T09:00:00Z", baseSha, "[decision] STALE_DECISION", "stale", '["core.ts"]', "active");
  insertMs.run("ms-dead-active", "deadend", "2026-12-10T08:30:00Z", null, "[deadend] ACTIVE_DEADEND", "dead", "[]", "active");
  for (let i = 1; i <= 5; i++) {
    insertMs.run(
      `ms-idea-${i}`,
      "idea",
      `2026-12-12T1${i}:00:00Z`,
      null,
      `[idea] IDEA_${i}`,
      `idea ${i}`,
      "[]",
      "active",
    );
  }

  const l0 = buildL0PromptContext(db, location);

  // Branch-aware sessions: all 3 current-branch sessions + 2 most recent from other branch = 5 total
  assert.match(l0, /curr-sess-3/);
  assert.match(l0, /curr-sess-2/);
  assert.match(l0, /curr-sess-1/);
  assert.match(l0, /other-sess-5/);
  assert.match(l0, /other-sess-4/);
  assert.doesNotMatch(l0, /other-sess-3/);

  // Status- and kind-aware notes: excludes superseded/resolved; prioritizes decision & deadend before newer ideas; caps at 6
  assert.doesNotMatch(l0, /OLD_SUPERSEDED/);
  assert.doesNotMatch(l0, /OLD_RESOLVED/);
  assert.match(l0, /ms-dec-stale/);
  assert.match(l0, /ms-dead-active/);
  assert.match(l0, /STALE_DECISION \[stale: 1 commit\(s\) modified core\.ts\]/);
  assert.match(l0, /IDEA_5/);
  assert.match(l0, /IDEA_2/);
  assert.doesNotMatch(l0, /IDEA_1/); // 7th note cut off by LIMIT 6

  // Decision & deadend appear before newer ideas
  assert.ok(l0.indexOf("STALE_DECISION") < l0.indexOf("IDEA_5"));
  assert.ok(l0.indexOf("ACTIVE_DEADEND") < l0.indexOf("IDEA_5"));

  // Concise guidance line present
  assert.match(l0, /supersedes/);
  assert.match(l0, /stale note/);
});

test("pinNote with sessionId === null fallback is deduplicated once the session flushes to disk", async (t) => {
  const { cwd, agentDir } = makeSandbox(t, "pi-mem-v4-null-sess-");
  const sessionDir = getPiSessionDir(cwd, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "2026-12-12_s-delayed.jsonl");

  let pendingEntry: { customType: string; data: unknown } | null = null;
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  registerMemoryExtension(
    {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) => {
        // Simulate uninitialized session not yet flushed to disk
        pendingEntry = { customType, data };
      },
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );

  const nullSessCtx = {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => undefined,
      getLeafId: () => undefined,
      getSessionDir: () => sessionDir,
    },
  };

  // Pin while sessionId is null -> creates pin:standalone:... fallback row
  const pinRes = await tools.get("memory_pin")!.execute(
    "tc-null-pin",
    { kind: "decision", text: "NULL_SESSION_DEDUP_NOTE keep single row" },
    undefined,
    undefined,
    nullSessCtx,
  );
  const pinPayload = JSON.parse(pinRes.content[0]!.text) as {
    milestoneId: string;
    sessionId: string | null;
  };
  assert.equal(pinPayload.sessionId, null);
  assert.match(pinPayload.milestoneId, /^pin:standalone:/);
  assert.ok(pendingEntry !== null);

  // Immediately searchable via standalone fallback
  const beforeFlush = JSON.parse(
    (
      await tools.get("memory_search")!.execute(
        "tc-s1",
        { query: "NULL_SESSION_DEDUP_NOTE", scope: "note" },
        undefined,
        undefined,
        nullSessCtx,
      )
    ).content[0]!.text,
  ) as { count: number; hits: Array<{ docId: string }> };
  assert.equal(beforeFlush.count, 1);
  assert.equal(beforeFlush.hits[0]!.docId, `milestone:${pinPayload.milestoneId}`);

  // Now Pi flushes the new session JSONL (full session sync path)
  writeFileSync(
    sessionFile,
    line({ type: "session", id: "s-delayed", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(userMsg("u1", null, "first turn", "2026-12-12T08:01:00Z")) +
      line({
        type: "custom",
        id: "n-flushed-1",
        parentId: "u1",
        timestamp: "2026-12-12T08:02:00Z",
        customType: pendingEntry!.customType,
        data: pendingEntry!.data,
      }),
  );

  // Search triggers sync; standalone fallback must be gone and replaced by the real entry milestone
  const afterFlush = JSON.parse(
    (
      await tools.get("memory_search")!.execute(
        "tc-s2",
        { query: "NULL_SESSION_DEDUP_NOTE", scope: "note" },
        undefined,
        undefined,
        nullSessCtx,
      )
    ).content[0]!.text,
  ) as { count: number; hits: Array<{ docId: string }> };
  assert.equal(afterFlush.count, 1);
  assert.equal(afterFlush.hits[0]!.docId, "milestone:entry:s-delayed:n-flushed-1");

  // Also test the tail sync path with another null-session pin
  pendingEntry = null;
  const pinRes2 = await tools.get("memory_pin")!.execute(
    "tc-null-pin-2",
    { kind: "idea", text: "NULL_SESSION_TAIL_DEDUP single row" },
    undefined,
    undefined,
    nullSessCtx,
  );
  const pinPayload2 = JSON.parse(pinRes2.content[0]!.text) as { milestoneId: string };
  assert.match(pinPayload2.milestoneId, /^pin:standalone:/);

  appendFileSync(
    sessionFile,
    line({
      type: "custom",
      id: "n-flushed-2",
      parentId: "n-flushed-1",
      timestamp: "2026-12-12T08:03:00Z",
      customType: pendingEntry!.customType,
      data: pendingEntry!.data,
    }),
  );

  const afterTailFlush = JSON.parse(
    (
      await tools.get("memory_search")!.execute(
        "tc-s3",
        { query: "NULL_SESSION_TAIL_DEDUP", scope: "note" },
        undefined,
        undefined,
        nullSessCtx,
      )
    ).content[0]!.text,
  ) as { count: number; hits: Array<{ docId: string }> };
  assert.equal(afterTailFlush.count, 1);
  assert.equal(afterTailFlush.hits[0]!.docId, "milestone:entry:s-delayed:n-flushed-2");
});

test("runReadOnlySql rejects unbounded WITH RECURSIVE while allowing bounded WITH RECURSIVE with WHERE or LIMIT", (t) => {
  const { cwd, agentDir } = makeSandbox(t, "pi-mem-v4-sql-");
  const { location } = syncProjectMemory({ cwd, agentDir, syncGit: false });

  // Unbounded recursive CTE: no WHERE, no LIMIT
  assert.throws(
    () =>
      runReadOnlySql(
        location.dbPath,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT x FROM cnt",
      ),
    /bounded recursion/i,
  );

  // WHERE/LIMIT only inside string literals or comments must still be rejected
  assert.throws(
    () =>
      runReadOnlySql(
        location.dbPath,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT 'WHERE LIMIT' AS s FROM cnt -- WHERE LIMIT",
      ),
    /bounded recursion/i,
  );
  assert.throws(
    () =>
      runReadOnlySql(
        location.dbPath,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) /* WHERE LIMIT */ SELECT x FROM cnt",
      ),
    /bounded recursion/i,
  );

  // Bounded with WHERE -> allowed
  const withWhere = runReadOnlySql(
    location.dbPath,
    "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 4) SELECT x FROM cnt",
  );
  assert.deepEqual(
    withWhere.rows.map((r) => r.x),
    [1, 2, 3, 4],
  );

  // Bounded with LIMIT -> allowed
  const withLimit = runReadOnlySql(
    location.dbPath,
    "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT x FROM cnt LIMIT 3",
  );
  assert.deepEqual(
    withLimit.rows.map((r) => r.x),
    [1, 2, 3],
  );

  // Literal containing WITH RECURSIVE in non-recursive SELECT -> allowed
  const literal = runReadOnlySql(
    location.dbPath,
    "SELECT 'WITH RECURSIVE' AS label",
  );
  assert.deepEqual(literal.rows, [{ label: "WITH RECURSIVE" }]);
});
