import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openMemoryDb } from "../src/db.ts";
import { getPiSessionDir } from "../src/paths.ts";
import { searchMemory } from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

function setup(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, "2026-12-09_inc-sess.jsonl");
  const write = (lines: unknown[]) =>
    writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const append = (line: unknown) => appendFileSync(file, JSON.stringify(line) + "\n");
  const sync = (force = false) => syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false, force });
  return { projectDir, agentDir, file, write, append, sync };
}

const user = (id: string, parentId: string | null, text: string, ts: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: ts,
  message: { role: "user", content: [{ type: "text", text }] },
});

test("appending a turn writes only the new tail, leaving stored rows untouched", (t) => {
  const { projectDir, sync, write, append } = setup(t, "pi-mem-inc-tail-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("u1", null, "第一轮 baseline 训练", "2026-12-09T08:01:00.000Z"),
    user("u2", "u1", "第二轮 缓存策略", "2026-12-09T08:02:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // A marker only the incremental path can preserve: a full rebuild rewrites it.
  db.prepare("UPDATE entries SET text_content = 'STORED_MARKER' WHERE session_id = ? AND seq = 1").run(
    "inc-sess",
  );

  append(user("u3", "u2", "第三轮 学习率", "2026-12-09T08:03:00.000Z"));
  const resync = sync();
  assert.equal(resync.stats.sessionsSynced, 1);

  const kept = db
    .prepare("SELECT text_content FROM entries WHERE session_id = ? AND seq = 1")
    .get("inc-sess") as { text_content: string };
  assert.equal(kept.text_content, "STORED_MARKER", "append must not rewrite stored entries");

  const newCount = db
    .prepare("SELECT COUNT(*) AS c FROM entries WHERE session_id = ?")
    .get("inc-sess") as { c: number };
  assert.equal(newCount.c, 3);
  assert.equal(searchMemory(db, { query: "学习率" }).length, 1);

  // Sanity check that the marker would disappear on a full rebuild, so the
  // assertion above really distinguishes the two paths.
  sync(true);
  const rebuilt = db
    .prepare("SELECT text_content FROM entries WHERE session_id = ? AND seq = 1")
    .get("inc-sess") as { text_content: string };
  assert.notEqual(rebuilt.text_content, "STORED_MARKER");
});

test("an appended entry inherits the active flag in both entries and the FTS index", (t) => {
  const { projectDir, sync, write, append } = setup(t, "pi-mem-inc-leaf-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("u1", null, "缓存策略第一轮", "2026-12-09T08:01:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const flags = () =>
    db
      .prepare("SELECT entry_id, is_active_branch FROM entries WHERE session_id = ? ORDER BY seq")
      .all("inc-sess") as Array<{ entry_id: string; is_active_branch: number }>;

  assert.deepEqual(flags().map((r) => [r.entry_id, r.is_active_branch]), [["u1", 1]]);

  append(user("u2", "u1", "缓存策略第二轮", "2026-12-09T08:02:00.000Z"));
  sync();

  // u1 is an ancestor of the new leaf, so it stays on the active branch; the
  // deactivation case is covered by the divergent-append test below.
  assert.deepEqual(
    flags().map((r) => [r.entry_id, r.is_active_branch]),
    [["u1", 1], ["u2", 1]],
  );

  const activeOnly = searchMemory(db, { query: "缓存策略", includeAbandonedBranches: false });
  assert.deepEqual(activeOnly.map((h) => h.entryId).sort(), ["u1", "u2"]);
});

test("a divergent append deactivates the abandoned chain it branches off", (t) => {
  const { projectDir, sync, write, append } = setup(t, "pi-mem-inc-tree-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("u1", null, "起点 UNIQUE_ROOT", "2026-12-09T08:01:00.000Z"),
    user("a1", "u1", "废弃路线 A1 UNIQUE_ABANDONED", "2026-12-09T08:02:00.000Z"),
    user("a2", "a1", "废弃路线 A2 UNIQUE_ABANDONED", "2026-12-09T08:03:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "UNIQUE_ABANDONED" }).length, 2);

  // /tree back to u1 and continue on a new branch
  append(user("b1", "u1", "新路线 B1", "2026-12-09T08:04:00.000Z"));
  sync();

  const activeOnly = searchMemory(db, {
    query: "UNIQUE_ABANDONED",
    includeAbandonedBranches: false,
  });
  assert.equal(activeOnly.length, 0, "the abandoned chain must be flagged inactive");
  assert.equal(searchMemory(db, { query: "UNIQUE_ABANDONED" }).length, 2);

  const flags = db
    .prepare("SELECT entry_id, is_active_branch FROM entries WHERE session_id = ? ORDER BY seq")
    .all("inc-sess") as Array<{ entry_id: string; is_active_branch: number }>;
  assert.deepEqual(
    Object.fromEntries(flags.map((r) => [r.entry_id, r.is_active_branch])),
    { u1: 1, a1: 0, a2: 0, b1: 1 },
  );
});

test("a rewritten session file falls back to a full rebuild", (t) => {
  const { projectDir, sync, write } = setup(t, "pi-mem-inc-rewrite-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("old1", null, "旧内容 OLD_ONLY", "2026-12-09T08:01:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "OLD_ONLY" }).length, 1);

  // Same file path, entirely different entry ids and text (a rewritten log).
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("new1", null, "新内容 NEW_ONLY", "2026-12-09T09:01:00.000Z"),
    user("new2", "new1", "新内容 NEW_ONLY again", "2026-12-09T09:02:00.000Z"),
  ]);
  sync();

  assert.equal(searchMemory(db, { query: "OLD_ONLY" }).length, 0, "stale rows must be gone");
  assert.equal(searchMemory(db, { query: "NEW_ONLY" }).length, 2);
  const rows = db
    .prepare("SELECT entry_id FROM entries WHERE session_id = ? ORDER BY seq")
    .all("inc-sess") as Array<{ entry_id: string }>;
  assert.deepEqual(rows.map((r) => r.entry_id), ["new1", "new2"]);
});

test("a truncated session file drops the rows that no longer exist", (t) => {
  const { projectDir, sync, write } = setup(t, "pi-mem-inc-trunc-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("k1", null, "保留 KEEP", "2026-12-09T08:01:00.000Z"),
    user("k2", "k1", "删除 DROP_ME", "2026-12-09T08:02:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "DROP_ME" }).length, 1);

  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("k1", null, "保留 KEEP", "2026-12-09T08:01:00.000Z"),
  ]);
  sync();

  assert.equal(searchMemory(db, { query: "DROP_ME" }).length, 0);
  const rows = db
    .prepare("SELECT entry_id FROM entries WHERE session_id = ?")
    .all("inc-sess") as Array<{ entry_id: string }>;
  assert.deepEqual(rows.map((r) => r.entry_id), ["k1"]);
});

test("relabelling a target updates the milestone text without duplicating it", (t) => {
  const { projectDir, sync, write, append } = setup(t, "pi-mem-inc-label-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("u1", null, "被标注的消息", "2026-12-09T08:01:00.000Z"),
    { type: "label", id: "l1", parentId: "u1", targetId: "u1", timestamp: "2026-12-09T08:02:00.000Z", label: "first-label" },
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  assert.equal(searchMemory(db, { query: "first-label", scope: "note" }).length, 1);

  append({ type: "label", id: "l2", parentId: "l1", targetId: "u1", timestamp: "2026-12-09T08:03:00.000Z", label: "second-label" });
  sync();

  assert.equal(searchMemory(db, { query: "first-label", scope: "note" }).length, 0);
  assert.equal(searchMemory(db, { query: "second-label", scope: "note" }).length, 1);
  const milestones = db
    .prepare("SELECT COUNT(*) AS c FROM milestones WHERE session_id = ? AND kind = 'label'")
    .get("inc-sess") as { c: number };
  assert.equal(milestones.c, 1);

  const ftsDocs = db
    .prepare("SELECT COUNT(*) AS c FROM memory_fts WHERE scope = 'note' AND session_id = ?")
    .get("inc-sess") as { c: number };
  assert.equal(ftsDocs.c, 1, "no duplicate FTS document for the relabelled milestone");
});

test("an appended compaction is indexed once and stays searchable", (t) => {
  const { projectDir, sync, write, append } = setup(t, "pi-mem-inc-compact-");
  write([
    { type: "session", id: "inc-sess", timestamp: "2026-12-09T08:00:00.000Z", cwd: projectDir },
    user("u1", null, "第一阶段工作", "2026-12-09T08:01:00.000Z"),
  ]);
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const compaction = {
    type: "compaction",
    id: "c1",
    parentId: "u1",
    timestamp: "2026-12-09T08:05:00.000Z",
    summary: "阶段总结 COMPACT_SUMMARY",
  };
  append(compaction);
  sync();
  sync();

  assert.equal(searchMemory(db, { query: "COMPACT_SUMMARY", scope: "summary" }).length, 1);
  const docs = db
    .prepare("SELECT COUNT(*) AS c FROM memory_fts WHERE scope = 'summary' AND session_id = ?")
    .get("inc-sess") as { c: number };
  assert.equal(docs.c, 1);
});
