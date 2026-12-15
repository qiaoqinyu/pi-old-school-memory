import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { appendNote } from "../src/notes.ts";
import { getPiSessionDir } from "../src/paths.ts";
import { insertPinNote, searchMemory } from "../src/queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "../src/session-parser.ts";
import { syncProjectMemory } from "../src/sync.ts";

function line(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

function userMsg(id: string, parentId: string | null, text: string, ts?: string) {
  return {
    type: "message",
    id,
    parentId,
    ...(ts ? { timestamp: ts } : {}),
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function noteRec(
  id: string,
  parentId: string,
  ts: string | null,
  kind: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "custom",
    id,
    parentId,
    ...(ts ? { timestamp: ts } : {}),
    customType: MEMORY_NOTE_CUSTOM_TYPE,
    data: { kind, text, ...extra },
  };
}

function makeProject(t: import("node:test").TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectDir = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const sessionDir = getPiSessionDir(projectDir, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  const sync = (force = false) =>
    syncProjectMemory({ cwd: projectDir, agentDir, syncGit: false, force });
  return { root, projectDir, agentDir, sessionDir, sync };
}

function snapshot(db: ReturnType<typeof openMemoryDb>) {
  return {
    entries: db
      .prepare(
        `SELECT session_id, seq, entry_id, parent_id, entry_type, role, timestamp,
                is_active_branch, text_content, thinking_content, tool_name,
                target_files, is_error, error_summary, model, byte_offset,
                byte_length, line_hash
         FROM entries ORDER BY session_id, seq`,
      )
      .all(),
    milestones: db
      .prepare(
        `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch,
                commit_sha, title, summary, files_json, status, supersedes_id
         FROM milestones ORDER BY milestone_id`,
      )
      .all(),
    fts: db
      .prepare(
        `SELECT doc_id, scope, session_id, entry_id, seq, role, git_branch,
                timestamp, is_active_branch, files_json, title, body, status
         FROM fts_docs ORDER BY doc_id`,
      )
      .all(),
    sessions: db
      .prepare(
        `SELECT session_id, cwd, file_path, git_branch, session_name, parent_session,
                started_at, ended_at, entry_count, turn_count, branch_count,
                first_user_msg, touched_files_json, file_size, synced_byte_offset,
                first_entry_hash, last_entry_hash
         FROM sessions ORDER BY session_id`,
      )
      .all(),
  };
}

test("incremental tail sync matches a clean full parse across older targets, pins, timestamps, and partial lines", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-align-");
  const fileA = join(sessionDir, "2026-12-20_sA.jsonl");
  const fileB = join(sessionDir, "2026-12-20_sB.jsonl");
  const headerA = {
    type: "session",
    id: "sA",
    timestamp: "2026-12-20T08:00:00.000Z",
    cwd: projectDir,
  };
  const headerB = {
    type: "session",
    id: "sB",
    timestamp: "2026-12-20T09:00:00.000Z",
    cwd: projectDir,
  };
  writeFileSync(
    fileA,
    line(headerA) +
      line(userMsg("u1", null, "older entry", "2026-12-20T08:01:00.000Z")) +
      line(userMsg("u2", "u1", "second entry", "2026-12-20T08:02:00.000Z")),
  );
  writeFileSync(
    fileB,
    line(headerB) +
      line(userMsg("b1", null, "same entry id u1 in B", "2026-12-20T09:01:00.000Z")),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Two provisional pins with the same summary but different targets, plus an
  // identical-summary pin in another session.
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "decision",
    text: "SHARED_PIN_SUMMARY",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u2",
    kind: "decision",
    text: "SHARED_PIN_SUMMARY",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sB",
    entryId: "b1",
    kind: "decision",
    text: "SHARED_PIN_SUMMARY",
    gitBranch: null,
  });
  let pins = db
    .prepare("SELECT session_id, entry_id FROM milestones WHERE milestone_id LIKE 'pin:%' ORDER BY session_id, entry_id")
    .all() as Array<{ session_id: string | null; entry_id: string | null }>;
  assert.equal(pins.length, 3);

  // Flush the first provisional pin only; the sibling and the other session stay.
  appendFileSync(
    fileA,
    line(
      noteRec("noteA1", "u2", "2026-12-20T08:10:00.000Z", "decision", "SHARED_PIN_SUMMARY", {
        targetEntryId: "u1",
      }),
    ),
  );
  sync();
  pins = db
    .prepare("SELECT session_id, entry_id FROM milestones WHERE milestone_id LIKE 'pin:%' ORDER BY session_id, entry_id")
    .all() as Array<{ session_id: string | null; entry_id: string | null }>;
  assert.deepEqual(
    pins.map((p) => `${p.session_id}:${p.entry_id}`),
    ["sA:u2", "sB:b1"],
  );
  const firstNoteFts = db
    .prepare("SELECT seq FROM fts_docs WHERE doc_id = 'milestone:entry:sA:noteA1'")
    .get() as { seq: number | null };
  assert.equal(firstNoteFts.seq, 1, "tail note target seq must be backfilled from older DB entry");

  // Two duplicate provisional pins on the same target are consumed one-to-one.
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "idea",
    text: "DUP_SUMMARY",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "idea",
    text: "DUP_SUMMARY",
    gitBranch: null,
  });
  appendFileSync(
    fileA,
    line(
      noteRec("noteA2", "noteA1", "2026-12-20T08:12:00.000Z", "idea", "DUP_SUMMARY", {
        targetEntryId: "u1",
      }),
    ),
  );
  sync();
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:%' AND session_id = 'sA' AND summary = 'DUP_SUMMARY'").get() as { n: number }).n,
    1,
  );
  appendFileSync(
    fileA,
    line({
      type: "label",
      id: "lbA",
      parentId: "noteA2",
      targetId: "u1",
      timestamp: "2026-12-20T08:13:00.000Z",
      label: "OLDER_LABEL_TEXT",
    }) +
      line(
        noteRec("noteA3", "lbA", "2026-12-20T08:14:00.000Z", "idea", "DUP_SUMMARY", {
          targetEntryId: "u1",
        }),
      ) +
      line(userMsg("uEarly", "noteA3", "EARLY OUT OF ORDER", "2026-12-20T07:30:00.000Z")) +
      line(userMsg("uNoTs", "uEarly", "MISSING TIMESTAMP ENTRY")) +
      line(noteRec("noteA4", "uNoTs", null, "decision", "MISSING_TS_NOTE")) +
      line(
        noteRec("noteA5", "noteA4", "2026-12-20T08:15:00.000Z", "decision", "SHARED_PIN_SUMMARY", {
          targetEntryId: "u2",
        }),
      ),
  );
  sync();
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:%' AND session_id = 'sA'").get() as { n: number }).n,
    0,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:%' AND session_id = 'sB'").get() as { n: number }).n,
    1,
    "pin from another session with the same summary must be preserved",
  );
  const labelSeq = db
    .prepare("SELECT seq FROM fts_docs WHERE doc_id = 'milestone:label:sA:u1'")
    .get() as { seq: number | null };
  assert.equal(labelSeq.seq, 1, "label targeting older entry must backfill seq");

  // Same entry id "u1" in another session must not borrow this session's seq.
  appendFileSync(
    fileB,
    line({
      type: "label",
      id: "lbB",
      parentId: "b1",
      targetId: "u1",
      timestamp: "2026-12-20T09:05:00.000Z",
      label: "B_LABEL_MISSING_TARGET",
    }) +
      line(
        noteRec("noteB1", "lbB", "2026-12-20T09:10:00.000Z", "decision", "SHARED_PIN_SUMMARY", {
          targetEntryId: "b1",
        }),
      ),
  );
  sync();
  const bLabelSeq = db
    .prepare("SELECT seq FROM fts_docs WHERE doc_id = 'milestone:label:sB:u1'")
    .get() as { seq: number | null };
  assert.equal(bLabelSeq.seq, null, "missing entry target must not borrow seq from another session");
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:%'").get() as { n: number }).n,
    0,
  );

  // Partial trailing JSON is ignored until completed on the next sync.
  const partialMsg = userMsg("uPartial", "noteA5", "PARTIAL LINE COMPLETED", "2026-12-20T08:16:00.000Z");
  const partialText = JSON.stringify(partialMsg);
  appendFileSync(fileA, partialText.slice(0, 30));
  sync();
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_id = 'uPartial'").get() as { n: number }).n,
    0,
  );
  appendFileSync(fileA, partialText.slice(30) + "\n");
  sync();
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_id = 'uPartial'").get() as { n: number }).n,
    1,
  );

  const incremental = snapshot(db);
  const queries = ["OLDER_LABEL_TEXT", "SHARED_PIN_SUMMARY", "MISSING_TS_NOTE", "EARLY OUT OF ORDER"];
  const incrementalHits = queries.map((query) =>
    searchMemory(db, { query }).map((hit) => `${hit.docId}:${hit.status ?? ""}`),
  );

  // Idempotent re-sync changes nothing.
  sync();
  assert.deepEqual(snapshot(db), incremental);

  // Force a clean full parse from the same L2 logs; every business column matches.
  sync(true);
  const full = snapshot(db);
  assert.deepEqual(full, incremental);
  const fullHits = queries.map((query) =>
    searchMemory(db, { query }).map((hit) => `${hit.docId}:${hit.status ?? ""}`),
  );
  assert.deepEqual(fullHits, incrementalHits);
});

test("rewrite and force preserve unmatched provisional pins and enforce one-to-one matching", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-pins-");
  const fileA = join(sessionDir, "2026-12-21_sA.jsonl");
  const header = {
    type: "session",
    id: "sA",
    timestamp: "2026-12-21T08:00:00.000Z",
    cwd: projectDir,
  };
  const initial = [header, userMsg("u1", null, "root", "2026-12-21T08:01:00.000Z")];
  writeFileSync(fileA, initial.map((row) => line(row)).join(""));
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  // Two identical standalone provisional pins: one real note consumes one.
  insertPinNote(db, {
    sessionId: null,
    entryId: null,
    kind: "decision",
    text: "STANDALONE_ONE",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: null,
    entryId: null,
    kind: "decision",
    text: "STANDALONE_ONE",
    gitBranch: null,
  });
  appendFileSync(
    fileA,
    line(noteRec("nStandalone", "u1", "2026-12-21T08:02:00.000Z", "decision", "STANDALONE_ONE")),
  );
  sync();
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:standalone:%' AND summary = 'STANDALONE_ONE'").get() as { n: number }).n,
    1,
  );

  // Sibling pins on same session/different targets and an unmatched pin.
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "decision",
    text: "TARGETED",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u2",
    kind: "decision",
    text: "TARGETED",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "deadend",
    text: "UNMATCHED_PIN",
    gitBranch: null,
  });

  // A referenced standalone provisional pin whose exact provenance cannot be
  // proven must be preserved rather than orphaned.
  const referencedStandalone = insertPinNote(db, {
    sessionId: null,
    entryId: null,
    kind: "idea",
    text: "REFERENCED_STANDALONE",
    gitBranch: null,
  }).milestoneId;
  const superseder = insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "decision",
    text: "REFERENCED_SUPERSEDER",
    supersedesId: referencedStandalone,
    gitBranch: null,
  }).milestoneId;
  appendFileSync(
    fileA,
    line(noteRec("nRef", "nStandalone", "2026-12-21T08:03:00.000Z", "idea", "REFERENCED_STANDALONE")),
  );
  sync();
  const refPin = db
    .prepare("SELECT milestone_id FROM milestones WHERE milestone_id = ?")
    .get(referencedStandalone) as { milestone_id: string } | undefined;
  assert.ok(refPin, "referenced generic standalone pin must be preserved");
  const supRow = db
    .prepare("SELECT supersedes_id FROM milestones WHERE milestone_id = ?")
    .get(superseder) as { supersedes_id: string | null } | undefined;
  assert.equal(supRow?.supersedes_id, referencedStandalone);

  // One targeted real note consumes only the matching target pin.
  appendFileSync(
    fileA,
    line(noteRec("nTarget1", "nRef", "2026-12-21T08:04:00.000Z", "decision", "TARGETED", { targetEntryId: "u1" })),
  );
  sync();
  let targetedPins = db
    .prepare("SELECT entry_id FROM milestones WHERE session_id = 'sA' AND milestone_id LIKE 'pin:%' AND summary = 'TARGETED'")
    .all() as Array<{ entry_id: string | null }>;
  assert.deepEqual(targetedPins.map((p) => p.entry_id), ["u2"]);

  // Full session rewrite preserves the still-unmatched provisional pins.
  writeFileSync(
    fileA,
    [
      header,
      userMsg("u1", null, "root", "2026-12-21T08:01:00.000Z"),
      userMsg("u2", "u1", "second", "2026-12-21T08:01:30.000Z"),
      noteRec("nStandalone", "u1", "2026-12-21T08:02:00.000Z", "decision", "STANDALONE_ONE"),
      noteRec("nRef", "nStandalone", "2026-12-21T08:03:00.000Z", "idea", "REFERENCED_STANDALONE"),
      noteRec("nTarget1", "nRef", "2026-12-21T08:04:00.000Z", "decision", "TARGETED", { targetEntryId: "u1" }),
      userMsg("u3", "nTarget1", "third", "2026-12-21T08:05:00.000Z"),
    ]
      .map((row) => line(row))
      .join(""),
  );
  sync();
  const pinSummaries = db
    .prepare("SELECT summary FROM milestones WHERE milestone_id LIKE 'pin:%' ORDER BY summary")
    .all() as Array<{ summary: string }>;
  assert.deepEqual(
    pinSummaries.map((row) => row.summary),
    ["REFERENCED_STANDALONE", "REFERENCED_SUPERSEDER", "STANDALONE_ONE", "TARGETED", "UNMATCHED_PIN"],
  );

  // Force rebuild also preserves unmatched provisional pins.
  sync(true);
  const pinSummariesAfterForce = db
    .prepare("SELECT summary FROM milestones WHERE milestone_id LIKE 'pin:%' ORDER BY summary")
    .all() as Array<{ summary: string }>;
  assert.deepEqual(pinSummariesAfterForce, pinSummaries);

  // Flushing the second target consumes the remaining targeted pin.
  appendFileSync(
    fileA,
    line(noteRec("nTarget2", "u3", "2026-12-21T08:06:00.000Z", "decision", "TARGETED", { targetEntryId: "u2" })),
  );
  sync();
  targetedPins = db
    .prepare("SELECT entry_id FROM milestones WHERE session_id = 'sA' AND milestone_id LIKE 'pin:%' AND summary = 'TARGETED'")
    .all() as Array<{ entry_id: string | null }>;
  assert.equal(targetedPins.length, 0);
});

test("supersession rollback restores declared L2 status only when the last superseder disappears", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-rollback-");
  const fileA = join(sessionDir, "2026-12-22_sA.jsonl");
  const fileB = join(sessionDir, "2026-12-22_sB.jsonl");
  const headerA = {
    type: "session",
    id: "sA",
    timestamp: "2026-12-22T08:00:00.000Z",
    cwd: projectDir,
  };
  writeFileSync(
    fileA,
    line(headerA) +
      line(userMsg("u1", null, "targets", "2026-12-22T08:01:00.000Z")) +
      line(noteRec("nActive", "u1", "2026-12-22T08:02:00.000Z", "decision", "ROLLBACK_ACTIVE_TARGET")) +
      line(
        noteRec("nResolved", "nActive", "2026-12-22T08:03:00.000Z", "decision", "ROLLBACK_RESOLVED_TARGET", {
          status: "resolved",
        }),
      ) +
      line(
        noteRec("nDeclaredSup", "nResolved", "2026-12-22T08:04:00.000Z", "decision", "ROLLBACK_DECLARED_SUP", {
          status: "superseded",
        }),
      ),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const standalone = appendNote(location.dbPath, {
    kind: "decision",
    text: "ROLLBACK_STANDALONE_TARGET",
    agent: "tester",
    gitBranch: null,
    cwd: projectDir,
    files: [],
    commitSha: null,
  });
  const standaloneId = `agent-note:${standalone.id}`;

  const headerB = {
    type: "session",
    id: "sB",
    timestamp: "2026-12-22T09:00:00.000Z",
    cwd: projectDir,
  };
  const baseB = [
    headerB,
    userMsg("b1", null, "b root", "2026-12-22T09:01:00.000Z"),
    noteRec("nB1", "b1", "2026-12-22T09:02:00.000Z", "decision", "B_SUPERSEDER_1", {
      supersedes: "entry:sA:nActive",
    }),
    noteRec("nB2", "nB1", "2026-12-22T09:03:00.000Z", "decision", "B_SUPERSEDER_2", {
      supersedes: "entry:sA:nActive",
    }),
    noteRec("nBR", "nB2", "2026-12-22T09:04:00.000Z", "decision", "B_SUPERSEDER_RESOLVED", {
      supersedes: "entry:sA:nResolved",
    }),
    noteRec("nBS", "nBR", "2026-12-22T09:05:00.000Z", "decision", "B_SUPERSEDER_DECLARED", {
      supersedes: "entry:sA:nDeclaredSup",
    }),
    noteRec("nBStandalone", "nBS", "2026-12-22T09:06:00.000Z", "decision", "B_SUPERSEDER_STANDALONE", {
      supersedes: standaloneId,
    }),
  ];
  writeFileSync(fileB, baseB.map((row) => line(row)).join(""));
  sync();
  const statusOf = (id: string) => {
    const ms = db.prepare("SELECT status FROM milestones WHERE milestone_id = ?").get(id) as { status: string };
    const fts = db.prepare("SELECT status FROM fts_docs WHERE doc_id = ?").get(`milestone:${id}`) as { status: string };
    return { ms: ms.status, fts: fts.status };
  };
  assert.deepEqual(statusOf("entry:sA:nActive"), { ms: "superseded", fts: "superseded" });
  assert.deepEqual(statusOf("entry:sA:nResolved"), { ms: "superseded", fts: "superseded" });
  assert.deepEqual(statusOf("entry:sA:nDeclaredSup"), { ms: "superseded", fts: "superseded" });
  assert.deepEqual(statusOf(standaloneId), { ms: "superseded", fts: "superseded" });

  // Remove only one of two superseders for nActive: stays superseded.
  const withoutB1 = baseB.filter((row) => (row as { id?: string }).id !== "nB1");
  writeFileSync(fileB, withoutB1.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf("entry:sA:nActive"), { ms: "superseded", fts: "superseded" });

  // Remove the last superseder for nActive: restore its declared active status.
  const withoutBoth = withoutB1.filter((row) => (row as { id?: string }).id !== "nB2");
  writeFileSync(fileB, withoutBoth.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf("entry:sA:nActive"), { ms: "active", fts: "active" });
  const activeOnly = searchMemory(db, {
    query: "ROLLBACK_ACTIVE_TARGET",
    activeNotesOnly: true,
  });
  assert.equal(activeOnly.length, 1);
  assert.equal(activeOnly[0]!.status, "active");

  // Remove nBR: the target declared resolved restores to resolved, not active.
  const withoutBR = withoutBoth.filter((row) => (row as { id?: string }).id !== "nBR");
  writeFileSync(fileB, withoutBR.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf("entry:sA:nResolved"), { ms: "resolved", fts: "resolved" });
  assert.equal(
    searchMemory(db, { query: "ROLLBACK_RESOLVED_TARGET", activeNotesOnly: true }).length,
    0,
  );
  const resolvedHit = searchMemory(db, { query: "ROLLBACK_RESOLVED_TARGET" });
  assert.equal(resolvedHit.length, 1);
  assert.equal(resolvedHit[0]!.status, "resolved");

  // Remove nBS: declared superseded stays superseded.
  const withoutBS = withoutBR.filter((row) => (row as { id?: string }).id !== "nBS");
  writeFileSync(fileB, withoutBS.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf("entry:sA:nDeclaredSup"), { ms: "superseded", fts: "superseded" });

  // Remove standalone superseder: restores declared status from notes log.
  const withoutStandaloneSup = withoutBS.filter(
    (row) => (row as { id?: string }).id !== "nBStandalone",
  );
  writeFileSync(fileB, withoutStandaloneSup.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf(standaloneId), { ms: "active", fts: "active" });
  assert.equal(
    searchMemory(db, { query: "ROLLBACK_STANDALONE_TARGET", activeNotesOnly: true }).length,
    1,
  );

  // Missing L2 source leaves an orphaned target unchanged rather than resetting it.
  const fakeId = "entry:sMissing:gone";
  db.prepare(
    `INSERT INTO milestones
       (milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary, files_json, status, supersedes_id)
     VALUES (?, 'decision', '2026-12-22T07:00:00.000Z', 'sMissing', 'gone', NULL, NULL, '[decision] FAKE', 'FAKE', '[]', 'superseded', NULL)`,
  ).run(fakeId);
  upsertFtsDocWithDb(db, {
    docId: `milestone:${fakeId}`,
    scope: "note",
    sessionId: "sMissing",
    entryId: "gone",
    seq: null,
    role: "decision",
    gitBranch: null,
    timestamp: "2026-12-22T07:00:00.000Z",
    isActiveBranch: true,
    filesJson: "[]",
    title: "[decision] FAKE",
    body: "FAKE",
    status: "superseded",
  });
  const withMissingSup = [
    ...withoutStandaloneSup,
    noteRec("nMissing", "b1", "2026-12-22T09:07:00.000Z", "decision", "B_SUPERSEDER_MISSING", {
      supersedes: fakeId,
    }),
  ];
  writeFileSync(fileB, withMissingSup.map((row) => line(row)).join(""));
  sync();
  const withoutMissingSup = withMissingSup.filter(
    (row) => (row as { id?: string }).id !== "nMissing",
  );
  writeFileSync(fileB, withoutMissingSup.map((row) => line(row)).join(""));
  sync();
  assert.deepEqual(statusOf(fakeId), { ms: "superseded", fts: "superseded" });
});

test("force rebuild rolls back supersession for removed session and standalone superseders", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-force-rollback-");
  const fileA = join(sessionDir, "2026-12-23_sA.jsonl");
  const fileB = join(sessionDir, "2026-12-23_sB.jsonl");
  writeFileSync(
    fileA,
    line({
      type: "session",
      id: "sA",
      timestamp: "2026-12-23T08:00:00.000Z",
      cwd: projectDir,
    }) +
      line(userMsg("u1", null, "a root", "2026-12-23T08:01:00.000Z")) +
      line(noteRec("nA", "u1", "2026-12-23T08:02:00.000Z", "decision", "FORCE_ROLLBACK_SESSION_TARGET")),
  );
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());
  const standalone = appendNote(location.dbPath, {
    kind: "decision",
    text: "FORCE_ROLLBACK_STANDALONE_TARGET",
    agent: "tester",
    gitBranch: null,
    cwd: projectDir,
    files: [],
    commitSha: null,
  });
  const standaloneId = `agent-note:${standalone.id}`;
  const headerB = {
    type: "session",
    id: "sB",
    timestamp: "2026-12-23T09:00:00.000Z",
    cwd: projectDir,
  };
  writeFileSync(
    fileB,
    line(headerB) +
      line(userMsg("b1", null, "b root", "2026-12-23T09:01:00.000Z")) +
      line(
        noteRec("nBSup", "b1", "2026-12-23T09:02:00.000Z", "decision", "FORCE_SUPERSEDER", {
          supersedes: "entry:sA:nA",
        }),
      ) +
      line(
        noteRec("nBStd", "nBSup", "2026-12-23T09:03:00.000Z", "decision", "FORCE_SUPERSEDER_STD", {
          supersedes: standaloneId,
        }),
      ),
  );
  sync();
  const statusOf = (id: string) => {
    const ms = db.prepare("SELECT status FROM milestones WHERE milestone_id = ?").get(id) as { status: string };
    const fts = db.prepare("SELECT status FROM fts_docs WHERE doc_id = ?").get(`milestone:${id}`) as { status: string };
    return { ms: ms.status, fts: fts.status };
  };
  assert.deepEqual(statusOf("entry:sA:nA"), { ms: "superseded", fts: "superseded" });
  assert.deepEqual(statusOf(standaloneId), { ms: "superseded", fts: "superseded" });

  // Rewrite sB without superseders, then force rebuild.
  writeFileSync(
    fileB,
    line(headerB) + line(userMsg("b1", null, "b root", "2026-12-23T09:01:00.000Z")),
  );
  sync(true);
  assert.deepEqual(statusOf("entry:sA:nA"), { ms: "active", fts: "active" });
  assert.deepEqual(statusOf(standaloneId), { ms: "active", fts: "active" });
  assert.equal(
    searchMemory(db, { query: "FORCE_ROLLBACK_SESSION_TARGET", activeNotesOnly: true }).length,
    1,
  );
  assert.equal(
    searchMemory(db, { query: "FORCE_ROLLBACK_STANDALONE_TARGET", activeNotesOnly: true }).length,
    1,
  );
});
