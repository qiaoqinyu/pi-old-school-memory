import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDb } from "../src/db.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  readSessionEntries,
  runReadOnlySql,
  searchMemory,
} from "../src/queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "../src/session-parser.ts";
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
