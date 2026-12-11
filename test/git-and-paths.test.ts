import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDb } from "../src/db.ts";
import { resolveProjectLocation } from "../src/git.ts";
import { ensureDatabaseIgnored, encodePiSessionDirName, getPiSessionDir } from "../src/paths.ts";
import { getTimeline, listSessions, searchMemory } from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  });
}

test("encodePiSessionDirName matches Pi path encoding", () => {
  assert.equal(
    encodePiSessionDirName("/home/alice/projects/demo"),
    "--home-alice-projects-demo--",
  );
});

test("non-git directory falls back to <cwd>/.pi/old-school-memory.sqlite", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-nongit-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const loc = resolveProjectLocation(dir);
  assert.equal(loc.isGitRepo, false);
  assert.equal(loc.gitCommonDir, null);
  assert.equal(loc.dbPath, join(dir, ".pi", "old-school-memory.sqlite"));

  // Syncing a plain directory keeps the database out of a future repository.
  syncProjectMemory({ cwd: dir, syncGit: false });
  assert.equal(
    readFileSync(join(dir, ".pi", ".gitignore"), "utf8"),
    "old-school-memory.sqlite*\n",
  );
});

test("multiple git worktrees share one DB under <git-common-dir>/pi-old-school-memory and survive worktree removal", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-wt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const agentDir = join(root, "pi-agent");
  const mainRepo = join(root, "repo-main");
  const expWt = join(root, "repo-exp");
  mkdirSync(mainRepo, { recursive: true });

  git(mainRepo, ["init", "-b", "main"]);
  writeFileSync(join(mainRepo, "train.py"), "lr = 1e-4\n");
  git(mainRepo, ["add", "train.py"]);
  git(mainRepo, ["commit", "-m", "feat: initial training script"]);

  git(mainRepo, ["worktree", "add", "-b", "exp/cosine", expWt]);
  writeFileSync(join(expWt, "train.py"), "lr = 5e-5 # cosine\n");
  git(expWt, ["add", "train.py"]);
  git(expWt, ["commit", "-m", "exp: switch to cosine annealing schedule"]);

  const mainLoc = resolveProjectLocation(mainRepo);
  const expLoc = resolveProjectLocation(expWt);

  assert.equal(mainLoc.isGitRepo, true);
  assert.equal(expLoc.isGitRepo, true);
  assert.equal(mainLoc.dbPath, expLoc.dbPath);
  assert.equal(mainLoc.dbPath, join(mainRepo, ".git", "pi-old-school-memory", "memory.sqlite"));
  assert.equal(mainLoc.gitBranch, "main");
  assert.equal(expLoc.gitBranch, "exp/cosine");

  // Write Pi sessions into each worktree's separate Pi session dir
  const mainSessionDir = getPiSessionDir(mainRepo, agentDir);
  const expSessionDir = getPiSessionDir(expWt, agentDir);
  mkdirSync(mainSessionDir, { recursive: true });
  mkdirSync(expSessionDir, { recursive: true });

  writeFileSync(
    join(mainSessionDir, "2026-12-01_main-sess-001.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "main-sess-001", timestamp: "2026-12-01T10:00:00.000Z", cwd: mainRepo }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-01T10:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "我们先搭好 baseline 训练脚本" }] } }),
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(expSessionDir, "2026-12-02_exp-sess-002.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "exp-sess-002", timestamp: "2026-12-02T11:00:00.000Z", cwd: expWt }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-02T11:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "测试余弦退火是否比常数学习率更稳" }] } }),
    ].join("\n") + "\n",
  );

  // Sync from exp worktree first, then remove the exp worktree, then sync from main
  const first = syncProjectMemory({ cwd: expWt, agentDir });
  assert.equal(first.stats.totalSessions, 2);
  assert.equal(first.stats.totalGitCommits, 2);

  git(mainRepo, ["worktree", "remove", expWt]);

  const second = syncProjectMemory({ cwd: mainRepo, agentDir });
  assert.equal(second.stats.sessionsSynced, 0);
  assert.equal(second.stats.sessionsSkipped, 2);
  assert.equal(second.stats.gitCommitsSynced, 0);
  assert.equal(second.stats.totalSessions, 2);

  const db = openMemoryDb(mainLoc.dbPath);
  t.after(() => db.close());

  const sessions = listSessions(db);
  assert.equal(sessions.length, 2);
  assert.ok(sessions.some((s) => s.sessionId === "exp-sess-002" && s.gitBranch === "exp/cosine"));

  // Search from main repo finds both the deleted worktree's dialogue and its git commit
  const hits = searchMemory(db, { query: "余弦退火" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.sessionId, "exp-sess-002");

  const gitHits = searchMemory(db, { query: "cosine annealing", scope: "git" });
  assert.equal(gitHits.length, 1);

  const timeline = getTimeline(db, { limit: 20 });
  assert.ok(timeline.some((item) => item.kind === "git_commit" && item.title.includes("cosine annealing")));
  assert.ok(timeline.some((item) => item.kind === "session" && item.title.includes("余弦退火")));
});

test("a non-git project reuses the database of a parent directory", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-walkup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const projectDir = join(root, "proj");
  const nested = join(projectDir, "src", "deep");
  mkdirSync(nested, { recursive: true });

  // Nothing anywhere yet: the database lands where Pi was started.
  assert.equal(
    resolveProjectLocation(nested).dbPath,
    join(nested, ".pi", "old-school-memory.sqlite"),
  );

  // Once the project owns a database, deeper directories reuse it.
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  writeFileSync(join(projectDir, ".pi", "old-school-memory.sqlite"), "");
  assert.equal(
    resolveProjectLocation(nested).dbPath,
    join(projectDir, ".pi", "old-school-memory.sqlite"),
  );
  assert.equal(
    resolveProjectLocation(join(projectDir, "src")).dbPath,
    join(projectDir, ".pi", "old-school-memory.sqlite"),
  );
});

test("the walk-up stops before $HOME", (t) => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-home-")));
  const projectDir = join(fakeHome, "proj");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(fakeHome, ".pi"), { recursive: true });
  writeFileSync(join(fakeHome, ".pi", "old-school-memory.sqlite"), "");

  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    process.env.HOME = previousHome;
    rmSync(fakeHome, { recursive: true, force: true });
  });

  // The home directory's own database must not be adopted by a project below it.
  assert.equal(
    resolveProjectLocation(projectDir).dbPath,
    join(projectDir, ".pi", "old-school-memory.sqlite"),
  );
});

test("the walk-up stops before os.tmpdir()", (t) => {
  const fakeTmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-tmp-")));
  const projectDir = join(fakeTmp, "proj");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(fakeTmp, ".pi"), { recursive: true });
  writeFileSync(join(fakeTmp, ".pi", "old-school-memory.sqlite"), "");

  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = fakeTmp;
  t.after(() => {
    if (previousTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previousTmpdir;
    }
    rmSync(fakeTmp, { recursive: true, force: true });
  });

  assert.equal(
    resolveProjectLocation(projectDir).dbPath,
    join(projectDir, ".pi", "old-school-memory.sqlite"),
  );
});

test("the fallback database is ignored by git, once and only once", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-ignore-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dbPath = join(root, "proj", ".pi", "old-school-memory.sqlite");
  ensureDatabaseIgnored(dbPath);
  const ignorePath = join(root, "proj", ".pi", ".gitignore");
  assert.equal(readFileSync(ignorePath, "utf8"), "old-school-memory.sqlite*\n");

  // Idempotent.
  ensureDatabaseIgnored(dbPath);
  assert.equal(readFileSync(ignorePath, "utf8"), "old-school-memory.sqlite*\n");

  // An existing project .gitignore keeps its lines and gains ours.
  const otherDb = join(root, "other", ".pi", "old-school-memory.sqlite");
  mkdirSync(join(root, "other", ".pi"), { recursive: true });
  writeFileSync(join(root, "other", ".pi", ".gitignore"), "*.tmp");
  ensureDatabaseIgnored(otherDb);
  assert.equal(
    readFileSync(join(root, "other", ".pi", ".gitignore"), "utf8"),
    "*.tmp\nold-school-memory.sqlite*\n",
  );

  // A pattern that already covers the file is left alone.
  const coveredDb = join(root, "covered", ".pi", "old-school-memory.sqlite");
  mkdirSync(join(root, "covered", ".pi"), { recursive: true });
  writeFileSync(join(root, "covered", ".pi", ".gitignore"), "*.sqlite*\n");
  ensureDatabaseIgnored(coveredDb);
  assert.equal(
    readFileSync(join(root, "covered", ".pi", ".gitignore"), "utf8"),
    "*.sqlite*\n",
  );
});
