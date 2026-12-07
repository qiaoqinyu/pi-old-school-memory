import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDb } from "../src/db.ts";
import { findLegacyDatabases } from "../src/legacy.ts";
import { getPiSessionDir } from "../src/paths.ts";
import { searchMemory } from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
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

function writeSession(cwd: string, agentDir: string, id: string, text: string): void {
  const dir = getPiSessionDir(cwd, agentDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `2026-12-11_${id}.jsonl`),
    [
      { type: "session", id, timestamp: "2026-12-11T08:00:00.000Z", cwd },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-12-11T08:01:00.000Z", message: { role: "user", content: [{ type: "text", text }] } },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
}

test("becoming a repository adopts the pre-git session directories on the same sync", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-legacy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });

  // Before git: one session from the root, one from a subdirectory.
  writeSession(projectDir, agentDir, "pre-root", "ROOT_TOPIC");
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  writeSession(join(projectDir, "src"), agentDir, "pre-src", "SRC_TOPIC");
  const beforeGit = syncProjectMemory({
    cwd: join(projectDir, "src"),
    agentDir,
    syncGit: false,
  });
  assert.equal(beforeGit.stats.totalSessions, 2);
  assert.equal(beforeGit.location.isGitRepo, false);

  git(projectDir, ["init", "-b", "main"]);

  const legacy = findLegacyDatabases({
    ...beforeGit.location,
    cwd: projectDir,
    isGitRepo: true,
    gitTopLevel: projectDir,
    gitCommonDir: join(projectDir, ".git"),
    dbPath: join(projectDir, ".git", "pi-old-school-memory", "memory.sqlite"),
  });
  assert.deepEqual(legacy, [join(projectDir, ".pi", "old-school-memory.sqlite")]);

  // One sync after `git init` should find both sessions with no manual step.
  const afterInit = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(afterInit.stats.legacyWorktreesImported, 1);
  assert.equal(afterInit.stats.totalSessions, 2, "both sessions must be rebuilt from their logs");

  const db = openMemoryDb(afterInit.location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "ROOT_TOPIC" }).length, 1);
  assert.equal(searchMemory(db, { query: "SRC_TOPIC" }).length, 1);

  // Idempotent: the second sync imports nothing and keeps the same data.
  const again = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(again.stats.legacyWorktreesImported, 0);
  assert.equal(again.stats.totalSessions, 2);
  assert.equal(searchMemory(db, { query: "SRC_TOPIC" }).length, 1);
});

test("a database outside the repository is never adopted", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-legacy-out-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  git(projectDir, ["init", "-b", "main"]);

  // A stray database above the repository has nothing to do with this project.
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(join(root, ".pi", "old-school-memory.sqlite"), "");

  const { location, stats } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  assert.deepEqual(findLegacyDatabases(location), []);
  assert.equal(stats.legacyWorktreesImported, 0);
});
