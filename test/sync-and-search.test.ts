import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { buildFtsQueryPlans } from "../src/fts.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  getTimeline,
  readSessionEntries,
  runReadOnlySql,
  searchMemory,
} from "../src/queries.ts";
import {
  MEMORY_NOTE_CUSTOM_TYPE,
  TIMELINE_CUSTOM_TYPE,
} from "../src/session-parser.ts";
import { syncProjectMemory } from "../src/sync.ts";

test("parses branches, compactions, labels, notes, CJK short/long search, and enforces read-only SQL", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-sync-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });

  const sessionFile = join(sessionDir, "2026-12-03_sess-tree-01.jsonl");
  const lines = [
    { type: "session", version: 3, id: "sess-tree-01", timestamp: "2026-12-03T08:00:00.000Z", cwd: projectDir },
    { type: "message", id: "sys0", parentId: null, timestamp: "2026-12-03T08:00:01.000Z", message: { role: "system", content: "SECRET_SYSTEM_NOISE_XYZ" } },
    { type: "message", id: "u1", parentId: "sys0", timestamp: "2026-12-03T08:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "我们要做 Qwen3 微调，先试试 DPO 还是 SFT？" }] } },
    // Abandoned branch A: DPO
    { type: "message", id: "a_old", parentId: "u1", timestamp: "2026-12-03T08:02:00.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "分析 DPO 在 200 条数据上容易过拟合" }, { type: "text", text: "我们先在废弃分支尝试 DPO 方案。" }, { type: "toolCall", name: "edit", arguments: { path: "scripts/train_dpo.py" } }], model: "gpt-6.2" } },
    { type: "message", id: "tr_old", parentId: "a_old", timestamp: "2026-12-03T08:02:30.000Z", message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "CUDA out of memory: OOM at batch_size=16 RAW_NOISE_99999" }] } },
    // Branch switch back to u1 with branch_summary
    { type: "branch_summary", id: "bs1", parentId: "u1", fromId: "tr_old", timestamp: "2026-12-03T08:05:00.000Z", summary: "放弃 DPO 路径：小数据集严重过拟合且 batch_size=16 OOM。", details: { modifiedFiles: ["scripts/train_dpo.py"] } },
    // Active branch B: SFT + cosine
    { type: "message", id: "u2", parentId: "bs1", timestamp: "2026-12-03T08:06:00.000Z", message: { role: "user", content: [{ type: "text", text: "改走 SFT，学习率用余弦退火。" }] } },
    { type: "message", id: "a2", parentId: "u2", timestamp: "2026-12-03T08:07:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "好的，已切换到 SFT + 余弦退火配置。" }, { type: "toolCall", name: "write", arguments: { path: "scripts/train_sft.py" } }] } },
    { type: "message", id: "tr2", parentId: "a2", timestamp: "2026-12-03T08:07:10.000Z", message: { role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "NON_ERROR_RAW_FILE_BODY_SHOULD_NOT_POLLUTE_DIALOGUE_FTS" }] } },
    { type: "label", id: "lb1", parentId: "tr2", targetId: "a2", timestamp: "2026-12-03T08:08:00.000Z", label: "final-sft-choice" },
    { type: "custom", id: "nt1", parentId: "lb1", timestamp: "2026-12-03T08:09:00.000Z", customType: MEMORY_NOTE_CUSTOM_TYPE, data: { kind: "decision", text: "最终定稿：SFT + 余弦退火，放弃 DPO", targetEntryId: "a2", files: ["scripts/train_sft.py"] } },
    { type: "compaction", id: "cp1", parentId: "nt1", timestamp: "2026-12-03T08:15:00.000Z", summary: "阶段总结：从 DPO 转向 SFT 并跑通训练。" },
  ];

  writeFileSync(sessionFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const { location, stats } = syncProjectMemory({
    cwd: projectDir,
    agentDir,
    syncGit: false,
  });
  assert.equal(stats.sessionsSynced, 1);
  assert.equal(stats.totalSessions, 1);
  assert.equal(stats.totalMilestones, 4); // branch_summary + label + note + compaction

  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // 1. System prompt & non-error toolResult body must NOT pollute FTS
  assert.equal(searchMemory(db, { query: "SECRET_SYSTEM_NOISE_XYZ" }).length, 0);
  assert.equal(
    searchMemory(db, { query: "NON_ERROR_RAW_FILE_BODY_SHOULD_NOT_POLLUTE_DIALOGUE_FTS" }).length,
    0,
  );

  // 2. Chinese 2-char short query fallback ("微调") and 4-char trigram ("余弦退火")
  const shortHits = searchMemory(db, { query: "微调" });
  assert.ok(shortHits.length >= 1, "2-char Chinese query must match via short-term fallback");
  const longHits = searchMemory(db, { query: "余弦退火" });
  assert.ok(longHits.length >= 2, "4-char Chinese query must match dialogue & note");

  // 3. Abandoned branch search toggle
  const withAbandoned = searchMemory(db, {
    query: "废弃分支",
    includeAbandonedBranches: true,
  });
  assert.equal(withAbandoned.length, 1);
  assert.equal(withAbandoned[0]!.isActiveBranch, false);

  const activeOnly = searchMemory(db, {
    query: "废弃分支",
    includeAbandonedBranches: false,
  });
  assert.equal(activeOnly.length, 0);

  // 4. Tool error search + thinking scope search
  const errHits = searchMemory(db, { query: "CUDA out of memory", scope: "tool" });
  assert.equal(errHits.length, 1);
  const thinkHits = searchMemory(db, { query: "过拟合", scope: "thinking" });
  assert.equal(thinkHits.length, 1);

  // 5. Branch read mode traces abandoned leaf tr_old -> a_old -> u1 cleanly (also verifies 8-char session prefix resolution)
  const branchRead = readSessionEntries(db, {
    sessionId: "sess-tre",
    entryId: "tr_old",
    mode: "branch",
    includeThinking: true,
    includeRawToolOutput: true,
  });
  assert.equal(branchRead.sessionId, "sess-tree-01");
  assert.deepEqual(
    branchRead.entries.map((e) => e.entryId),
    ["u1", "a_old", "tr_old"],
  );
  assert.match(branchRead.entries[1]!.thinking ?? "", /过拟合/);
  assert.match(branchRead.entries[2]!.content, /RAW_NOISE_99999/);

  // 6. Read-only SQL allows SELECT and rejects write / stacked statements
  const sqlRes = runReadOnlySql(
    location.dbPath,
    "SELECT kind, COUNT(*) AS cnt FROM milestones GROUP BY kind ORDER BY kind",
  );
  assert.equal(sqlRes.rows.length, 4);
  assert.throws(
    () => runReadOnlySql(location.dbPath, "DELETE FROM entries"),
    /Only read-only/,
  );
  assert.throws(
    () => runReadOnlySql(location.dbPath, "SELECT 1; DROP TABLE entries"),
    /single SQL statement/,
  );

  // 7. Incremental sync detects appended line
  appendFileSync(
    sessionFile,
    JSON.stringify({
      type: "message",
      id: "u3",
      parentId: "cp1",
      timestamp: "2026-12-03T08:20:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "补充一个评估指标 BLEU 对比" }] },
    }) + "\n",
  );
  const resync = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assert.equal(resync.stats.sessionsSynced, 1);
  assert.ok(searchMemory(db, { query: "BLEU" }).length === 1);
});

test("FTS query plans keep strict untouched and relax only long CJK segments with mandatory non-CJK terms", () => {
  const pureAscii = buildFtsQueryPlans("SQLite DB");
  assert.equal(pureAscii.strictMatch, '"SQLite" "DB"');
  assert.equal(pureAscii.relaxedMatch, null);

  const shortCjk = buildFtsQueryPlans("缓存");
  assert.equal(shortCjk.strictMatch, '"缓存"');
  assert.equal(shortCjk.relaxedMatch, null);

  const oneChar = buildFtsQueryPlans("锁");
  assert.equal(oneChar.strictMatch, '"锁"');
  assert.equal(oneChar.relaxedMatch, null);

  const longCjk = buildFtsQueryPlans("缓存策略");
  assert.equal(longCjk.strictMatch, '"缓存 存策 策略"');
  assert.equal(longCjk.relaxedMatch, '("缓存" OR "存策") AND ("策略")');

  const repeated = buildFtsQueryPlans("aaaa");
  assert.equal(repeated.relaxedMatch, null);

  const mixed = buildFtsQueryPlans("SQLite缓存策略");
  assert.equal(mixed.strictMatch, '"SQLite" "缓存 存策 策略"');
  assert.equal(
    mixed.relaxedMatch,
    '"SQLite" AND ("缓存" OR "存策") AND ("策略")',
  );

  const missing = buildFtsQueryPlans("SQLite DB 锁 不存在关键词");
  assert.equal(missing.relaxedMatch?.startsWith('"SQLite" AND "DB" AND "锁" AND '), true);
});

test("MATCH drives the FTS join and filters/ranks rare and common terms consistently", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-fts-plan-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(join(root, "memory.sqlite"));
  t.after(() => db.close());

  const insert = (id: string, scope: string, sessionId: string, title: string, body: string, timestamp: string) =>
    upsertFtsDocWithDb(db, {
      docId: id,
      scope: scope as "dialogue" | "tool" | "thinking" | "note",
      sessionId,
      entryId: id,
      seq: 1,
      role: null,
      gitBranch: "main",
      timestamp,
      isActiveBranch: true,
      filesJson: "[]",
      title,
      body,
    });

  db.exec("BEGIN;");
  for (let i = 0; i < 600; i++) {
    insert(`tool-${i}`, "tool", "many", `tool ${i}`, `COMMONTERM filler tool ${i}`, "2026-01-01T00:00:00.000Z");
    insert(`think-${i}`, "thinking", "many", `think ${i}`, `COMMONTERM PRIVATE_THINK ${i}`, "2026-01-01T00:00:00.000Z");
  }
  insert("rare", "dialogue", "rare-sess", "rare", "RARETERM rare needle", "2026-01-02T00:00:00.000Z");
  insert("target-a", "dialogue", "target-sess", "target", "COMMONTERM target alpha", "2026-01-03T00:00:00.000Z");
  insert("target-b", "dialogue", "target-sess", "target", "COMMONTERM target beta", "2026-01-04T00:00:00.000Z");
  insert("other-sess", "dialogue", "other-sess", "other", "COMMONTERM other", "2026-01-05T00:00:00.000Z");
  db.exec("COMMIT;");

  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT d.doc_id, bm25(memory_fts, 2.0, 1.0) AS raw_bm25
       FROM memory_fts
       CROSS JOIN fts_docs d ON d.id = memory_fts.rowid
       WHERE memory_fts MATCH ? AND d.scope != 'thinking' AND d.session_id = ?
       ORDER BY raw_bm25 ASC, d.timestamp DESC
       LIMIT ?`,
    )
    .all("COMMONTERM", "target-sess", 40) as Array<{ detail: string }>;
  const details = plan.map((row) => row.detail);
  const ftsStep = details.findIndex((detail) => /memory_fts/.test(detail));
  const docStep = details.findIndex((detail) => /\bd\b/.test(detail) && /PRIMARY KEY|rowid=/i.test(detail));
  assert.ok(ftsStep >= 0, details.join("\n"));
  assert.ok(docStep > ftsStep, `expected MATCH first then primary key lookup:\n${details.join("\n")}`);

  const rare = searchMemory(db, { query: "RARETERM" });
  assert.deepEqual(rare.map((hit) => hit.docId), ["rare"]);

  const commonNarrow = searchMemory(db, {
    query: "COMMONTERM",
    sessionId: "target-sess",
    limit: 10,
  });
  assert.deepEqual(
    commonNarrow.map((hit) => hit.docId).sort(),
    ["target-a", "target-b"],
  );
  assert.ok(commonNarrow.every((hit) => hit.sessionId === "target-sess"));
  // Default scope=all excludes thinking docs even when they match.
  assert.ok(!commonNarrow.some((hit) => hit.scope === "thinking"));
  const withThinking = searchMemory(db, {
    query: "PRIVATE_THINK",
    includeThinking: true,
    limit: 5,
  });
  assert.ok(withThinking.some((hit) => hit.scope === "thinking"));
  assert.equal(searchMemory(db, { query: "PRIVATE_THINK", limit: 5 }).length, 0);

  const branchFiltered = searchMemory(db, { query: "RARETERM", branch: "main" });
  assert.equal(branchFiltered.length, 1);
  assert.equal(searchMemory(db, { query: "RARETERM", branch: "nope" }).length, 0);
  const fileFiltered = searchMemory(db, { query: "RARETERM", file: "[]" });
  assert.equal(fileFiltered.length, 1);
  const timeFiltered = searchMemory(db, {
    query: "RARETERM",
    since: "2026-01-02T00:00:00.000Z",
    until: "2026-01-02T00:00:00.000Z",
  });
  assert.equal(timeFiltered.length, 1);
  assert.equal(
    searchMemory(db, { query: "RARETERM", since: "2026-01-03T00:00:00.000Z" }).length,
    0,
  );
});

test("cross-term substring fallback is gone while infix and single terms still work", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-fallback-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(join(root, "memory.sqlite"));
  t.after(() => db.close());
  upsertFtsDocWithDb(db, {
    docId: "doc-1",
    scope: "dialogue",
    sessionId: "s1",
    entryId: "e1",
    seq: 1,
    role: "user",
    gitBranch: "main",
    timestamp: "2026-01-01T00:00:00.000Z",
    isActiveBranch: true,
    filesJson: "[]",
    title: "user",
    body: "存在 xyz_other and scripts/train_dpo.py foo:bar",
  });

  assert.equal(searchMemory(db, { query: "不存在的词xyz123" }).length, 0);
  assert.equal(searchMemory(db, { query: "存在 xyz123" }).length, 0);
  assert.equal(searchMemory(db, { query: "rain_dp", scope: "dialogue" }).length, 1);
  assert.equal(searchMemory(db, { query: "foo:bar" }).length, 1);
});

test("long CJK gaps recall but a single shared bigram half does not false-match", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-cjk-relax-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(join(root, "memory.sqlite"));
  t.after(() => db.close());
  const add = (id: string, body: string) =>
    upsertFtsDocWithDb(db, {
      docId: id,
      scope: "dialogue",
      sessionId: "s1",
      entryId: id,
      seq: 1,
      role: "user",
      gitBranch: "main",
      timestamp: "2026-01-01T00:00:00.000Z",
      isActiveBranch: true,
      filesJson: "[]",
      title: "user",
      body,
    });
  add("gap", "讨论缓存的策略和淘汰机制");
  add("one-bigram", "只讨论缓存的其他内容");

  const hits = searchMemory(db, { query: "缓存策略" });
  assert.deepEqual(hits.map((hit) => hit.docId), ["gap"]);
});

test("RRF fusion leaves ordering unchanged when an extra query branch is empty", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-rrf-empty-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(join(root, "memory.sqlite"));
  t.after(() => db.close());
  const add = (id: string, title: string, body: string) =>
    upsertFtsDocWithDb(db, {
      docId: id,
      scope: "note",
      sessionId: "",
      entryId: "",
      seq: null,
      role: "note",
      gitBranch: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      isActiveBranch: true,
      filesJson: "[]",
      title,
      body,
    });
  add("a", "ALPHA_TITLE", "body filler");
  add("b", "filler", "ALPHA_TITLE body filler");
  add("c", "filler2", "unrelated text");

  const single = searchMemory(db, { query: "ALPHA_TITLE" }).map((hit) => hit.docId);
  const fused = searchMemory(db, {
    queries: ["ALPHA_TITLE", "NO_SUCH_TERM_XYZ"],
  }).map((hit) => hit.docId);
  assert.deepEqual(fused, single);
});

test("timeline references prioritize session links and --no-git keeps pinned notes", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-timeline-ref-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openMemoryDb(join(root, "memory.sqlite"));
  t.after(() => db.close());
  const insert = db.prepare(
    `INSERT INTO milestones
       (milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run("m-note-session", "decision", "2026-01-04T00:00:00.000Z", "sess-1", "entry-9", "main", "abcdef1234567890", "[decision] note with commit", "note with commit");
  insert.run("m-standalone", "note", "2026-01-03T00:00:00.000Z", null, null, null, "1234567890abcdef", "[note] standalone", "standalone");
  insert.run("m-git", "git_commit", "2026-01-02T00:00:00.000Z", null, null, "main", "fedcba0987654321", "commit subject", "commit body");
  insert.run("m-branch", "branch_summary", "2026-01-01T00:00:00.000Z", "sess-2", "entry-3", "exp", "9999999999999999", "Abandoned branch", "summary");

  const all = getTimeline(db, { limit: 20 });
  const byTitle = new Map(all.map((item) => [item.title, item]));
  assert.equal(byTitle.get("[decision] note with commit")!.ref, "sess-1#entry-9");
  const standalone = byTitle.get("[note] standalone")!.ref;
  assert.ok(standalone === "m-standalone" || standalone === "note");
  assert.notEqual(standalone, "1234567");
  assert.equal(byTitle.get("commit subject")!.ref, "fedcba0");
  assert.equal(byTitle.get("Abandoned branch")!.ref, "sess-2#entry-3");

  const noGit = getTimeline(db, { limit: 20, includeGit: false });
  const noGitTitles = noGit.map((item) => item.title);
  assert.ok(!noGitTitles.includes("commit subject"));
  assert.ok(noGitTitles.includes("[decision] note with commit"));
  assert.ok(noGitTitles.includes("[note] standalone"));
});

test("timeline custom messages stay readable but are excluded from dialogue FTS across sync modes", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-timeline-msg-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, "2026-12-12_timeline.jsonl");
  const header = {
    type: "session",
    id: "timeline-sess",
    timestamp: "2026-12-12T08:00:00.000Z",
    cwd: projectDir,
  };
  const user = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp: "2026-12-12T08:01:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "ordinary user text" }] },
  };
  const timelineMessage = {
    type: "custom_message",
    customType: TIMELINE_CUSTOM_TYPE,
    id: "tl1",
    parentId: "u1",
    timestamp: "2026-12-12T08:02:00.000Z",
    content: "Project Memory Timeline\n2026-12-12 | NOTE | timeline rendered body SECRET_TIMELINE_BODY",
    display: true,
  };
  const otherCustom = {
    type: "custom_message",
    customType: "other-extension:notice",
    id: "cm1",
    parentId: "tl1",
    timestamp: "2026-12-12T08:03:00.000Z",
    content: "UNRELATED_CUSTOM_MESSAGE_SEARCHABLE",
    display: true,
  };
  // Initial sync already contains a timeline message plus a normal custom_message.
  writeFileSync(
    file,
    [header, user, timelineMessage, otherCustom]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const { location } = syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const assertState = () => {
    assert.equal(searchMemory(db, { query: "Project Memory Timeline" }).length, 0);
    assert.equal(searchMemory(db, { query: "SECRET_TIMELINE_BODY" }).length, 0);
    const ftsRows = db
      .prepare("SELECT COUNT(*) AS n FROM fts_docs WHERE entry_id = ?")
      .get("tl1") as { n: number };
    assert.equal(ftsRows.n, 0);
    const row = db
      .prepare("SELECT text_content, seq, parent_id FROM entries WHERE session_id = ? AND entry_id = ?")
      .get("timeline-sess", "tl1") as { text_content: string; seq: number; parent_id: string };
    assert.match(row.text_content, /Project Memory Timeline/);
    assert.match(row.text_content, /SECRET_TIMELINE_BODY/);
    assert.equal(row.seq, 2);
    assert.equal(row.parent_id, "u1");
    const read = readSessionEntries(db, { sessionId: "timeline-sess", fromSeq: 1, toSeq: 5 });
    const rendered = read.entries.find((entry) => entry.entryId === "tl1");
    assert.ok(rendered, "timeline custom message must remain readable via memory_read");
    assert.match(rendered.content, /SECRET_TIMELINE_BODY/);
    assert.equal(rendered.parentId, "u1");
    assert.equal(searchMemory(db, { query: "UNRELATED_CUSTOM_MESSAGE_SEARCHABLE" }).length, 1);
  };

  assertState();

  // Incremental append of another timeline message + a normal custom_message.
  const secondTimeline = {
    ...timelineMessage,
    id: "tl2",
    parentId: "cm1",
    timestamp: "2026-12-12T08:04:00.000Z",
    content: "Project Memory Timeline\nSECOND_HISTORICAL_TIMELINE_BODY",
  };
  const secondCustom = {
    ...otherCustom,
    id: "cm2",
    parentId: "tl1",
    timestamp: "2026-12-12T08:05:00.000Z",
    content: "SECOND_UNRELATED_CUSTOM_SEARCHABLE",
  };
  appendFileSync(
    file,
    JSON.stringify(secondCustom) + "\n" + JSON.stringify(secondTimeline) + "\n",
  );
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false });
  assertState();
  assert.equal(searchMemory(db, { query: "SECOND_UNRELATED_CUSTOM_SEARCHABLE" }).length, 1);
  assert.equal(searchMemory(db, { query: "SECOND_HISTORICAL_TIMELINE_BODY" }).length, 0);
  const row2 = db
    .prepare("SELECT text_content FROM entries WHERE session_id = ? AND entry_id = ?")
    .get("timeline-sess", "tl2") as { text_content: string };
  assert.match(row2.text_content, /SECOND_HISTORICAL_TIMELINE_BODY/);

  // Force rebuild keeps the same behavior and clears any historical FTS row.
  db.prepare(
    "INSERT INTO fts_docs (doc_id, scope, session_id, entry_id, seq, role, git_branch, timestamp, is_active_branch, files_json, title, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "entry:timeline-sess:tl1",
    "dialogue",
    "timeline-sess",
    "tl1",
    2,
    "custom",
    null,
    "2026-12-12T08:02:00.000Z",
    1,
    "[]",
    "custom",
    "SECRET_TIMELINE_BODY",
  );
  syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false, force: true });
  assertState();
});
