import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildL0PromptContext } from "../src/context.ts";
import { openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { registerMemoryExtension } from "../src/extension.ts";
import { ensureDatabaseIgnored, getPiSessionDir } from "../src/paths.ts";
import { readSessionEntries, resolveSessionId, searchMemory } from "../src/queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "../src/session-parser.ts";
import { syncProjectMemory } from "../src/sync.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
};
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv });

const line = (value: unknown) => JSON.stringify(value) + "\n";
const user = (id: string, parentId: string | null, text: string, ts: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: ts,
  message: { role: "user", content: [{ type: "text", text }] },
});

function project(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  const sessionDir = getPiSessionDir(cwd, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, "2026-12-12_s.jsonl");
  const sync = (force = false) => syncProjectMemory({ cwd, agentDir, syncGit: false, force });
  return { root, cwd, agentDir, file, sync };
}

test("a /tree switch keeps notes on the abandoned branch active, as a rebuild does", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-note-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "root", "2026-12-12T08:01:00Z")) +
      line(user("a1", "u1", "ABANDONED_DIALOGUE", "2026-12-12T08:02:00Z")) +
      line({
        type: "custom",
        id: "n1",
        parentId: "a1",
        timestamp: "2026-12-12T08:03:00Z",
        customType: MEMORY_NOTE_CUSTOM_TYPE,
        data: { kind: "decision", text: "NOTE_MARKER decision", targetEntryId: "a1" },
      }),
  );
  const { location } = sync();
  appendFileSync(file, line(user("b1", "u1", "branch B", "2026-12-12T08:04:00Z")));
  sync();

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const activeNotes = () =>
    searchMemory(db, { query: "NOTE_MARKER", scope: "note", includeAbandonedBranches: false }).length;

  assert.equal(activeNotes(), 1);
  sync(true);
  assert.equal(activeNotes(), 1);
  // The abandoned dialogue itself is still flagged inactive.
  assert.equal(
    searchMemory(db, { query: "ABANDONED_DIALOGUE", scope: "dialogue", includeAbandonedBranches: false }).length,
    0,
  );
});

test("search hits show the current session title, including after a rename", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-name-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "first message here", "2026-12-12T08:01:00Z")),
  );
  const { location } = sync();
  appendFileSync(
    file,
    line({ type: "session_info", id: "i1", parentId: "u1", timestamp: "2026-12-12T08:02:00Z", name: "OOM Postmortem" }),
  );
  sync();

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "first message" })[0]!.title, "user | OOM Postmortem");
});

test("an entry does not match a query that only its session title contains", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-topic-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "SESSION_TOPIC_WORD is what we work on", "2026-12-12T08:01:00Z")) +
      line({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-12T08:02:00Z",
        message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: {} }] },
      }),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  // Only the user message says it; the bare bash call must not ride on the title.
  assert.deepEqual(searchMemory(db, { query: "SESSION_TOPIC_WORD" }).map((h) => h.entryId), ["u1"]);
});

test("a rewritten legacy log with synthetic ids is rebuilt, not appended", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-legacy-ids-");
  // Legacy records have no ids, so the parser numbers them seq_1, seq_2, ...
  const legacy = (role: string, text: string) => ({
    type: "message",
    timestamp: "2026-12-12T08:01:00Z",
    message: { role, content: [{ type: "text", text }] },
  });
  const header = line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd });
  writeFileSync(file, header + line(legacy("user", "same question")) + line(legacy("assistant", "OLD_LEGACY_TEXT")));
  const { location } = sync();

  // Same title and same synthetic id at the boundary (seq_2), different content.
  writeFileSync(
    file,
    header +
      line(legacy("user", "same question")) +
      line(legacy("assistant", "NEW_LEGACY_TEXT")) +
      line(legacy("assistant", "NEW_LEGACY_TEXT again")),
  );
  sync();

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "OLD_LEGACY_TEXT" }).length, 0);
  assert.equal(searchMemory(db, { query: "NEW_LEGACY_TEXT" }).length, 2);
});

test("a copied project does not adopt the sessions of the folder it was copied from", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-r2-copy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const template = join(root, "template");
  mkdirSync(template, { recursive: true });
  const sessionDir = getPiSessionDir(template, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "2026-12-12_t.jsonl"),
    line({ type: "session", id: "tpl", timestamp: "2026-12-12T08:00:00Z", cwd: template }) +
      line(user("m", null, "FOREIGN_TEMPLATE_TOPIC", "2026-12-12T08:01:00Z")),
  );
  syncProjectMemory({ cwd: template, agentDir, syncGit: false });

  const app = join(root, "app");
  execFileSync("cp", ["-r", template, app]);
  git(app, ["init", "-q", "-b", "main"]);
  const { location, stats } = syncProjectMemory({ cwd: app, agentDir, syncGit: false });

  assert.equal(stats.legacyWorktreesImported, 0);
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "FOREIGN_TEMPLATE_TOPIC" }).length, 0);
});

test("a forced sync rewrites stored git rows and drops commits no longer in history", (t) => {
  const { cwd, agentDir } = project(t, "pi-mem-r2-git-");
  git(cwd, ["init", "-q", "-b", "main"]);
  writeFileSync(join(cwd, "a.txt"), "a\n");
  git(cwd, ["add", "a.txt"]);
  git(cwd, ["commit", "-q", "-m", "feat: kept commit"]);

  const { location } = syncProjectMemory({ cwd, agentDir });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Rows written by an older version, plus a commit that was force-pushed away.
  db.exec("UPDATE git_commits SET timestamp = '2026-12-03T12:00:00+08:00'");
  db.exec(
    "INSERT INTO git_commits (sha, short_sha, timestamp, subject) VALUES ('deadbeef', 'deadbee', '2026-01-01T00:00:00Z', 'gone')",
  );

  syncProjectMemory({ cwd, agentDir, force: true });
  const rows = db.prepare("SELECT sha, timestamp FROM git_commits").all() as Array<{ sha: string; timestamp: string }>;
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.timestamp, /Z$/);
  assert.equal(searchMemory(db, { query: "kept commit", scope: "git" }).length, 1);
});

test("ignore rules must cover the WAL sidecars, and Pi's own ~/.pi is left alone", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-r2-ign-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(join(root, ".pi", ".gitignore"), "*.sqlite\n");
  ensureDatabaseIgnored(join(root, ".pi", "old-school-memory.sqlite"));
  assert.equal(
    readFileSync(join(root, ".pi", ".gitignore"), "utf8"),
    "*.sqlite\nold-school-memory.sqlite*\n",
  );

  const fakeHome = join(root, "home");
  mkdirSync(join(fakeHome, ".pi"), { recursive: true });
  const previous = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    process.env.HOME = previous;
  });
  assert.equal(homedir(), fakeHome);
  ensureDatabaseIgnored(join(fakeHome, ".pi", "old-school-memory.sqlite"));
  assert.throws(() => readFileSync(join(fakeHome, ".pi", ".gitignore"), "utf8"), /ENOENT/);
});

test("session ids are shown in full and prefixes match literally", (t) => {
  const { cwd, agentDir } = project(t, "pi-mem-r2-ids-");
  const sessionDir = getPiSessionDir(cwd, agentDir);
  for (const id of ["01a0baec-4586-7000-8000-000000000001", "01a0baec-5da4-7000-8000-000000000002", "exp-1", "exp_1"]) {
    writeFileSync(
      join(sessionDir, `2026-12-12_${id}.jsonl`),
      line({ type: "session", id, timestamp: "2026-12-12T08:00:00Z", cwd }) +
        line(user("m", null, "hello", "2026-12-12T08:01:00Z")),
    );
  }
  const { location } = syncProjectMemory({ cwd, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const l0 = buildL0PromptContext(db, location);
  assert.match(l0, /01a0baec-4586-7000-8000-000000000001/);
  assert.match(l0, /01a0baec-5da4-7000-8000-000000000002/);

  assert.throws(() => resolveSessionId(db, "01a0baec"), /01a0baec-4586-7000-8000-000000000001/);
  assert.equal(resolveSessionId(db, "exp_"), "exp_1");
});

test("reading around an unknown entry_id fails instead of returning the session start", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-anchor-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "only entry", "2026-12-12T08:01:00Z")),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.throws(() => readSessionEntries(db, { sessionId: "s", entryId: "typo123" }), /not found/);
});

test("a mid-session git init and branch switch are picked up without a restart", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-r2-live-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const appended: Array<{ data: { gitBranch: string | null } }> = [];
  registerMemoryExtension(
    {
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => handlers.set(event, handler),
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (_type: string, data: { gitBranch: string | null }) => appended.push({ data }),
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const ctx = {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: { getSessionId: () => "live", getLeafId: () => "leaf", getSessionDir: () => getPiSessionDir(cwd, agentDir) },
  };
  const dbPathNow = async () => {
    const result = await tools.get("memory_list_sessions")!.execute("id", {}, undefined, undefined, ctx);
    return JSON.parse(result.content[0]!.text).dbPath as string;
  };

  handlers.get("session_start")!({}, ctx);
  assert.equal(await dbPathNow(), join(cwd, ".pi", "old-school-memory.sqlite"));

  git(cwd, ["init", "-q", "-b", "main"]);
  assert.equal(await dbPathNow(), join(cwd, ".git", "pi-old-school-memory", "memory.sqlite"));

  git(cwd, ["checkout", "-q", "-b", "exp/v2"]);
  await tools.get("memory_pin")!.execute("id", { text: "branch check" }, undefined, undefined, ctx);
  assert.equal(appended.at(-1)!.data.gitBranch, "exp/v2");
});

test("branch mode fails on unknown entry_id, reports truncation, and breaks parent cycles", (t) => {
  const { cwd, file, sync } = project(t, "pi-mem-r2-branch-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "first", "2026-12-12T08:01:00Z")) +
      line(user("u2", "u1", "second", "2026-12-12T08:02:00Z")) +
      line(user("u3", "u2", "third", "2026-12-12T08:03:00Z")) +
      line(user("u4", "u3", "fourth", "2026-12-12T08:04:00Z")),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  assert.throws(
    () => readSessionEntries(db, { sessionId: "s", entryId: "missing", mode: "branch" }),
    /not found/,
  );

  // window=1 -> maxAncestors=2, leaving u2 and u1 truncated.
  const clipped = readSessionEntries(db, { sessionId: "s", entryId: "u4", mode: "branch", window: 1 });
  assert.equal(clipped.truncated, true);
  assert.deepEqual(clipped.entries.map((e) => e.entryId), ["u3", "u4"]);

  // Introduce a parent cycle in stored rows; recursive traversal must still terminate without duplicates.
  db.prepare("UPDATE entries SET parent_id = 'u2' WHERE session_id = 's' AND entry_id = 'u1'").run();
  const cyclic = readSessionEntries(db, { sessionId: "s", entryId: "u2", mode: "branch", window: 5 });
  assert.equal(cyclic.truncated, false);
  assert.deepEqual(cyclic.entries.map((e) => e.entryId), ["u1", "u2"]);
});

test("memory_pin reuses the flushed session entry milestone id instead of creating a throwaway pin row", async (t) => {
  const { cwd, agentDir, file } = project(t, "pi-mem-r2-pin-flush-");
  writeFileSync(
    file,
    line({ type: "session", id: "s-live", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "root message", "2026-12-12T08:01:00Z")),
  );

  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  registerMemoryExtension(
    {
      on: () => {},
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) => {
        appendFileSync(
          file,
          line({
            type: "custom",
            id: "note-entry-1",
            parentId: "u1",
            timestamp: "2026-12-12T08:02:00Z",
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
      getSessionId: () => "s-live",
      getLeafId: () => "u1",
      getSessionDir: () => getPiSessionDir(cwd, agentDir),
    },
  };

  const res = await tools.get("memory_pin")!.execute(
    "tc-pin",
    { kind: "decision", text: "FLUSHED_PIN_CHECK keep real id" },
    undefined,
    undefined,
    ctx,
  );
  const payload = JSON.parse(res.content[0]!.text) as { milestoneId: string };
  assert.equal(payload.milestoneId, "entry:s-live:note-entry-1");

  const searchRes = await tools.get("memory_search")!.execute(
    "tc-search",
    { query: "FLUSHED_PIN_CHECK", scope: "note" },
    undefined,
    undefined,
    ctx,
  );
  const searchPayload = JSON.parse(searchRes.content[0]!.text) as {
    count: number;
    hits: Array<{ docId: string }>;
  };
  assert.equal(searchPayload.count, 1);
  assert.equal(searchPayload.hits[0]!.docId, "milestone:entry:s-live:note-entry-1");
});

test("steady-state sync does not mutate worktrees or duplicate notes, and force preserves standalone notes", (t) => {
  const { cwd, agentDir, file, sync } = project(t, "pi-mem-r2-steady-");
  writeFileSync(
    file,
    line({ type: "session", id: "s", timestamp: "2026-12-12T08:00:00Z", cwd }) +
      line(user("u1", null, "steady state topic", "2026-12-12T08:01:00Z")),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const firstSeen = (
    db.prepare("SELECT last_seen_at FROM worktrees WHERE cwd = ?").get(cwd) as { last_seen_at: string }
  ).last_seen_at;
  // Re-syncing with no changes must not open a worktrees write transaction.
  sync();
  const secondSeen = (
    db.prepare("SELECT last_seen_at FROM worktrees WHERE cwd = ?").get(cwd) as { last_seen_at: string }
  ).last_seen_at;
  assert.equal(secondSeen, firstSeen);

  // Forced rebuild keeps standalone notes while rebuilding session rows cleanly.
  db.prepare(
    `INSERT INTO milestones (milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary, files_json)
     VALUES ('agent-note:keep-me', 'note', '2026-12-12T08:05:00Z', NULL, NULL, NULL, NULL, '[note] (cli) KEEP_STANDALONE', 'KEEP_STANDALONE', '[]')`,
  ).run();
  upsertFtsDocWithDb(db, {
    docId: "milestone:agent-note:keep-me",
    scope: "note",
    sessionId: "",
    entryId: "",
    seq: null,
    role: "note",
    gitBranch: null,
    timestamp: "2026-12-12T08:05:00Z",
    isActiveBranch: true,
    filesJson: "[]",
    title: "[note] (cli) KEEP_STANDALONE",
    body: "KEEP_STANDALONE",
  });

  sync(true);
  assert.equal(searchMemory(db, { query: "KEEP_STANDALONE", scope: "note" }).length, 1);
  assert.equal(searchMemory(db, { query: "steady state topic", scope: "dialogue" }).length, 1);
});
