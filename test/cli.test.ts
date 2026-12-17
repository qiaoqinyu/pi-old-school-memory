import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getPiSessionDir } from "../src/paths.ts";

const CLI = new URL("../bin/pi-old-school-memory.ts", import.meta.url).pathname;

function sandbox(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-cli-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "proj");
  mkdirSync(cwd, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
  const json = (...args: string[]) => JSON.parse(cli(...args));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  return { home, cwd, env, cli, json, git };
}

test("the CLI reads Pi sessions and git history of the current project", (t) => {
  const { home, cwd, json, cli, git } = sandbox(t);
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "feat: cosine schedule");

  const sessionDir = getPiSessionDir(cwd, join(home, ".pi", "agent"));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "2026-12-12_cli-sess.jsonl"),
    [
      { type: "session", id: "cli-sess", timestamp: "2026-12-12T08:00:00Z", cwd },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-12T08:01:00Z", message: { role: "user", content: [{ type: "text", text: "调参 PI_SESSION_TOPIC" }] } },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );

  assert.equal(json("where").dbPath, join(cwd, ".git", "pi-old-school-memory", "memory.sqlite"));
  assert.deepEqual(json("sessions").map((s: { sessionId: string }) => s.sessionId), ["cli-sess"]);
  assert.equal(json("search", "PI_SESSION_TOPIC")[0].entryId, "u1");
  assert.equal(json("search", "cosine", "schedule", "--scope", "git").length, 1);
  assert.equal(json("read", "cli-sess", "--entry", "u1").entries[0].entryId, "u1");
  assert.deepEqual(json("sql", "SELECT COUNT(*) AS n FROM git_commits").rows, [{ n: 1 }]);
  assert.match(cli("timeline"), /cosine schedule/);
});

test("a note pinned from the CLI is searchable at once and survives a rebuilt database", (t) => {
  const { cwd, json, git } = sandbox(t);
  git("init", "-q", "-b", "main");

  const pinned = json("pin", "decision", "放弃", "DPO，改用", "SFT", "NOTE_FROM_AGY", "--agent", "agy", "--files", "train.py,cfg.yaml");
  assert.equal(pinned.agent, "agy");

  const hits = json("search", "NOTE_FROM_AGY", "--scope", "note");
  assert.equal(hits.length, 1);
  assert.match(hits[0].title, /^\[decision\] \(agy\) /);

  // The log is the source of truth: drop the index and the note comes back.
  const dbDir = join(cwd, ".git", "pi-old-school-memory");
  assert.ok(existsSync(join(dbDir, "memory.sqlite.notes.jsonl")));
  for (const name of ["memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm"]) {
    rmSync(join(dbDir, name), { force: true });
  }
  assert.equal(json("search", "NOTE_FROM_AGY", "--scope", "note").length, 1);

  // Pinning twice from different syncs never duplicates a note.
  json("sync", "--force");
  assert.equal(json("search", "NOTE_FROM_AGY", "--scope", "note").length, 1);
  assert.deepEqual(
    json("sql", "SELECT files_json FROM milestones WHERE kind = 'decision'").rows,
    [{ files_json: '["train.py","cfg.yaml"]' }],
  );
});

test("notes pinned before git init are kept out of git and carried into the repository", (t) => {
  const { cwd, json, git } = sandbox(t);
  json("pin", "idea", "PRE_GIT_IDEA", "--agent", "agy");
  assert.match(readFileSync(join(cwd, ".pi", ".gitignore"), "utf8"), /old-school-memory\.sqlite\*/);

  git("init", "-q", "-b", "main");
  git("add", "-A");
  const staged = git("status", "--porcelain");
  assert.doesNotMatch(staged, /notes\.jsonl|\.sqlite/);

  assert.equal(json("search", "PRE_GIT_IDEA", "--scope", "note").length, 1);
});

test("bad CLI input fails with a message and exit code 1", (t) => {
  const { cwd, env } = sandbox(t);
  const run = (...args: string[]) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", stdio: "pipe" });
      return { code: 0, stderr: "" };
    } catch (error) {
      const e = error as { status: number; stderr: string };
      return { code: e.status, stderr: e.stderr };
    }
  };
  assert.deepEqual(run("pin", "wish", "text").code, 1);
  assert.match(run("pin", "wish", "text").stderr, /decision, idea, deadend or note/);
  assert.equal(run("search", "hello", "--scope", "dialoguee").code, 1);
  assert.match(run("search", "hello", "--scope", "dialoguee").stderr, /--scope expects one of/);
  assert.match(run("sql", "DELETE FROM entries").stderr, /Only read-only/);
  assert.match(run("frobnicate").stderr, /unknown command/);
});

test("where prints the database location without creating or syncing a database", (t) => {
  const { cwd, json } = sandbox(t);
  const loc = json("where");
  assert.equal(loc.dbPath, join(cwd, ".pi", "old-school-memory.sqlite"));
  assert.equal(existsSync(loc.dbPath), false);
});
