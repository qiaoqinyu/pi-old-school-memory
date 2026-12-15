import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SCHEMA_VERSION, openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  listSessions,
  readSessionEntries,
  resolveSessionId,
  runReadOnlySql,
  searchMemory,
} from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

function makeProject(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  return { root, projectDir, agentDir, sessionDir };
}

function writeSession(sessionDir: string, fileName: string, lines: unknown[]) {
  writeFileSync(
    join(sessionDir, fileName),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
}

test("bm25 weights land on title/body, not on the unindexed leading columns", (t) => {
  const { projectDir, agentDir } = makeProject(t, "pi-mem-rank-");
  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Same lengths, term only in the title vs only in the body. The body document is
  // newer, so with no title boost the tie-break on timestamp puts it first.
  upsertFtsDocWithDb(db, {
    docId: "title-doc",
    scope: "note",
    sessionId: "",
    entryId: "",
    seq: null,
    role: "note",
    gitBranch: null,
    timestamp: "2026-12-01T00:00:00Z",
    isActiveBranch: true,
    filesJson: "[]",
    title: "acme alpha",
    body: "unrelated words",
  });
  upsertFtsDocWithDb(db, {
    docId: "body-doc",
    scope: "note",
    sessionId: "",
    entryId: "",
    seq: null,
    role: "note",
    gitBranch: null,
    timestamp: "2026-12-02T00:00:00Z",
    isActiveBranch: true,
    filesJson: "[]",
    title: "unrelated words",
    body: "acme alpha",
  });

  const hits = searchMemory(db, { query: "acme alpha" });
  assert.deepEqual(hits.map((h) => h.docId), ["title-doc", "body-doc"]);
});

test("a date-only until bound includes that whole day", (t) => {
  const { projectDir, agentDir, sessionDir } = makeProject(t, "pi-mem-until-");

  writeSession(sessionDir, "2026-12-04_day-one.jsonl", [
    { type: "session", id: "day-one", timestamp: "2026-12-04T10:00:00.000Z", cwd: projectDir },
    { type: "message", id: "d1", parentId: null, timestamp: "2026-12-04T10:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "缓存策略讨论" }] } },
  ]);
  writeSession(sessionDir, "2026-12-05_day-two.jsonl", [
    { type: "session", id: "day-two", timestamp: "2026-12-05T10:00:00.000Z", cwd: projectDir },
    { type: "message", id: "d2", parentId: null, timestamp: "2026-12-05T10:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "缓存抖动复盘" }] } },
  ]);

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const throughDayOne = listSessions(db, { until: "2026-12-04" });
  assert.deepEqual(throughDayOne.map((s) => s.sessionId), ["day-one"]);

  const hits = searchMemory(db, { query: "缓存", until: "2026-12-04" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.sessionId, "day-one");

  assert.equal(listSessions(db, { until: "2026-12-05" }).length, 2);
});

test("git commit timestamps are normalised to UTC so they compare with session timestamps", (t) => {
  const { projectDir, agentDir } = makeProject(t, "pi-mem-gitts-");

  execFileSync("git", ["init", "-b", "main", projectDir], { encoding: "utf8" });
  writeFileSync(join(projectDir, "a.txt"), "a\n");
  execFileSync("git", ["add", "a.txt"], { cwd: projectDir, encoding: "utf8" });
  execFileSync("git", ["commit", "-m", "feat: offset commit"], {
    cwd: projectDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      GIT_AUTHOR_DATE: "2026-12-03T12:00:00+08:00",
      GIT_COMMITTER_DATE: "2026-12-03T12:00:00+08:00",
    },
  });

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const row = db
    .prepare("SELECT timestamp FROM git_commits")
    .get() as { timestamp: string } | undefined;
  assert.equal(row?.timestamp, "2026-12-03T04:00:00.000Z");
});

test("read-only SQL guard ignores comments and semicolons inside literals", (t) => {
  const { projectDir, agentDir } = makeProject(t, "pi-mem-sql-");
  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });

  assert.deepEqual(runReadOnlySql(location.dbPath, "SELECT 1 AS x -- note; here", 5).rows, [{ x: 1 }]);
  assert.deepEqual(runReadOnlySql(location.dbPath, "-- leading\nSELECT 1 AS x", 5).rows, [{ x: 1 }]);
  assert.deepEqual(runReadOnlySql(location.dbPath, "/* block ; */ SELECT ';' AS x", 5).rows, [{ x: ";" }]);
  assert.deepEqual(runReadOnlySql(location.dbPath, "SELECT 1 AS x;", 5).rows, [{ x: 1 }]);

  assert.throws(
    () => runReadOnlySql(location.dbPath, "SELECT 1; DROP TABLE entries", 5),
    /single SQL statement/,
  );
  assert.throws(
    () => runReadOnlySql(location.dbPath, "DELETE FROM entries", 5),
    /Only read-only/,
  );
});

test("runReadOnlySql stops at max_rows instead of materialising every row", (t) => {
  const { projectDir, agentDir, sessionDir } = makeProject(t, "pi-mem-sqlrows-");
  writeSession(sessionDir, "2026-12-06_many-rows.jsonl", [
    { type: "session", id: "many-rows", timestamp: "2026-12-06T08:00:00.000Z", cwd: projectDir },
    ...Array.from({ length: 40 }, (_, i) => ({
      type: "message",
      id: `r${i}`,
      parentId: i === 0 ? null : `r${i - 1}`,
      timestamp: `2026-12-06T08:${String(i).padStart(2, "0")}:30.000Z`,
      message: { role: "user", content: [{ type: "text", text: `row ${i}` }] },
    })),
  ]);

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const result = runReadOnlySql(location.dbPath, "SELECT seq FROM entries ORDER BY seq", 3);
  assert.equal(result.rows.length, 3);
  assert.equal(result.truncated, true);

  const all = runReadOnlySql(location.dbPath, "SELECT seq FROM entries ORDER BY seq", 500);
  assert.equal(all.rows.length, 40);
  assert.equal(all.truncated, false);
});

test("ambiguous session prefixes and branch mode without an anchor fail loudly", (t) => {
  const { projectDir, agentDir, sessionDir } = makeProject(t, "pi-mem-args-");
  for (const id of ["sess-aa-1", "sess-aa-2"]) {
    writeSession(sessionDir, `2026-12-07_${id}.jsonl`, [
      { type: "session", id, timestamp: "2026-12-07T08:00:00.000Z", cwd: projectDir },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-07T08:01:00.000Z", message: { role: "user", content: [{ type: "text", text: `hello from ${id}` }] } },
    ]);
  }

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  assert.equal(resolveSessionId(db, "sess-aa-1"), "sess-aa-1");
  assert.throws(() => resolveSessionId(db, "sess-aa"), /ambiguous/);
  assert.throws(
    () => searchMemory(db, { query: "hello", sessionId: "sess-aa" }),
    /ambiguous/,
  );
  assert.throws(
    () => readSessionEntries(db, { sessionId: "sess-aa-1", mode: "branch" }),
    /requires entry_id/,
  );
});

test("a clamped read window reports the range it used", (t) => {
  const { projectDir, agentDir, sessionDir } = makeProject(t, "pi-mem-window-");
  writeSession(sessionDir, "2026-12-08_long-sess.jsonl", [
    { type: "session", id: "long-sess", timestamp: "2026-12-08T08:00:00.000Z", cwd: projectDir },
    ...Array.from({ length: 200 }, (_, i) => ({
      type: "message",
      id: `e${i}`,
      parentId: i === 0 ? null : `e${i - 1}`,
      timestamp: `2026-12-08T09:00:${String(i % 60).padStart(2, "0")}.000Z`,
      message: { role: "user", content: [{ type: "text", text: `entry ${i}` }] },
    })),
  ]);

  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const clamped = readSessionEntries(db, { sessionId: "long-sess", fromSeq: 1, toSeq: 200 });
  assert.equal(clamped.truncated, true);
  assert.deepEqual(clamped.range, { fromSeq: 1, toSeq: 81 });
  assert.equal(clamped.entries.length, 81);

  const exact = readSessionEntries(db, { sessionId: "long-sess", fromSeq: 10, toSeq: 20 });
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.range, { fromSeq: 10, toSeq: 20 });
  assert.equal(exact.entries.length, 11);
});

test("the schema version is stored once and reopening keeps the tables intact", (t) => {
  const { projectDir, agentDir } = makeProject(t, "pi-mem-schema-");
  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });

  const first = openMemoryDb(location.dbPath);
  const version = first.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(version.user_version, SCHEMA_VERSION);
  first.prepare("INSERT INTO meta(key, value) VALUES ('probe', 'kept')").run();
  first.close();

  const second = openMemoryDb(location.dbPath);
  t.after(() => second.close());
  const kept = second.prepare("SELECT value FROM meta WHERE key = 'probe'").get() as
    | { value: string }
    | undefined;
  assert.equal(kept?.value, "kept");
  const reopened = second.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(reopened.user_version, SCHEMA_VERSION);
});

test("upgrading a v1 database re-indexes entries with the new title format", (t) => {
  const { projectDir, agentDir, sessionDir } = makeProject(t, "pi-mem-v1-");
  writeSession(sessionDir, "2026-12-13_v1.jsonl", [
    { type: "session", id: "v1", timestamp: "2026-12-13T08:00:00.000Z", cwd: projectDir },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-12-13T08:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "UPGRADE_TOPIC" }] } },
  ]);
  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });

  // Turn it into what v1 wrote: session title baked into the entry title.
  const old = openMemoryDb(location.dbPath);
  old.exec("UPDATE fts_docs SET title = 'user | UPGRADE_TOPIC' WHERE scope = 'dialogue'");
  old.exec("PRAGMA user_version = 1");
  old.close();

  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const row = db.prepare("SELECT title FROM fts_docs WHERE scope = 'dialogue'").get() as { title: string };
  assert.equal(row.title, "user");
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(searchMemory(db, { query: "UPGRADE_TOPIC" }).length, 1);
});
