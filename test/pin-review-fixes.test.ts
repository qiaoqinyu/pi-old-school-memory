import assert from "node:assert/strict";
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
import test from "node:test";
import { openMemoryDb } from "../src/db.ts";
import { registerMemoryExtension } from "../src/extension.ts";
import { getPiSessionDir } from "../src/paths.ts";
import { insertPinNote, searchMemory } from "../src/queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "../src/session-parser.ts";
import { syncProjectMemory } from "../src/sync.ts";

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

function noteRec(
  id: string,
  parentId: string,
  ts: string,
  kind: string,
  text: string,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: ts,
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

function readMetaMap(db: ReturnType<typeof openMemoryDb>): Record<string, string> {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'pin_id_map'")
    .get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as Record<string, string>) : {};
}

function noteSnapshot(db: ReturnType<typeof openMemoryDb>, query: string) {
  const milestones = db
    .prepare(
      `SELECT milestone_id, kind, summary, status, supersedes_id
       FROM milestones
       WHERE kind IN ('decision', 'idea', 'deadend', 'note')
       ORDER BY milestone_id`,
    )
    .all() as Array<{
    milestone_id: string;
    kind: string;
    summary: string;
    status: string;
    supersedes_id: string | null;
  }>;
  const fts = db
    .prepare(
      `SELECT doc_id, status
       FROM fts_docs
       WHERE scope = 'note'
       ORDER BY doc_id`,
    )
    .all() as Array<{ doc_id: string; status: string }>;
  const active = searchMemory(db, {
    query,
    scope: "note",
    activeNotesOnly: true,
  }).map((hit) => hit.docId);
  return { milestones, fts, active };
}

test("pinNote embeds stable pinId in L2 and fallback uses the same milestone identity", async (t) => {
  const { projectDir, agentDir, sessionDir, sync } = makeProject(
    t,
    "pi-mem-pinid-ext-",
  );
  const file = join(sessionDir, "2026-12-24_sPin.jsonl");
  writeFileSync(
    file,
    line({
      type: "session",
      id: "sPin",
      timestamp: "2026-12-24T08:00:00.000Z",
      cwd: projectDir,
    }) + line(userMsg("u1", null, "root", "2026-12-24T08:01:00.000Z")),
  );
  sync();
  const { location } = sync();
  const db = openMemoryDb(location.dbPath);
  t.after(() => db.close());

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const appended: Array<{ customType: string; data: Record<string, unknown> }> = [];
  registerMemoryExtension(
    {
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => handlers.set(event, handler),
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) =>
        appended.push({ customType, data: data as Record<string, unknown> }),
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const ctx = {
    cwd: projectDir,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "sPin",
      getLeafId: () => "u1",
      getSessionDir: () => sessionDir,
    },
  };
  handlers.get("session_start")!({}, ctx);
  const pinRes = await tools.get("memory_pin")!.execute(
    "pin-id",
    { kind: "decision", text: "PIN_ID_NOTE" },
    undefined,
    undefined,
    ctx,
  );
  const payload = JSON.parse(pinRes.content[0]!.text) as { milestoneId: string };
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.customType, MEMORY_NOTE_CUSTOM_TYPE);
  const pinId = appended[0]!.data.pinId;
  assert.equal(typeof pinId, "string");
  assert.match(pinId as string, /^pin:sPin:/);
  assert.equal(
    payload.milestoneId,
    pinId,
    "fallback provisional pin must use the L2 pinId as milestone_id",
  );
  const provisional = db
    .prepare("SELECT milestone_id FROM milestones WHERE milestone_id = ?")
    .get(pinId as string) as { milestone_id: string } | undefined;
  assert.ok(provisional);

  appendFileSync(
    file,
    line(
      noteRec("nPin1", "u1", "2026-12-24T08:02:00.000Z", "decision", "PIN_ID_NOTE", {
        targetEntryId: "u1",
        pinId,
      }),
    ),
  );
  const searchRes = await tools.get("memory_search")!.execute(
    "search",
    { query: "PIN_ID_NOTE", scope: "note" },
    undefined,
    undefined,
    ctx,
  );
  const hits = JSON.parse(searchRes.content[0]!.text) as {
    hits: Array<{ docId: string }>;
  };
  assert.equal(hits.hits.length, 1);
  assert.equal(hits.hits[0]!.docId, "milestone:entry:sPin:nPin1");
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id = ?")
        .get(pinId as string) as { n: number }
    ).n,
    0,
  );
  assert.equal(readMetaMap(db)[pinId as string], "entry:sPin:nPin1");

  sync(true);
  assert.equal(readMetaMap(db)[pinId as string], "entry:sPin:nPin1");
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id = ?")
        .get(pinId as string) as { n: number }
    ).n,
    0,
  );
});

test("pinId identity keeps supersedes references and statuses identical across same-batch, sequential, force, and fresh rebuild", (t) => {
  const first = makeProject(t, "pi-mem-pinid-batch-");
  const fileA = join(first.sessionDir, "2026-12-25_sA.jsonl");
  const fileB = join(first.sessionDir, "2026-12-25_sB.jsonl");
  const headerA = {
    type: "session",
    id: "sA",
    timestamp: "2026-12-25T08:00:00.000Z",
    cwd: first.projectDir,
  };
  const headerB = {
    type: "session",
    id: "sB",
    timestamp: "2026-12-25T08:00:00.000Z",
    cwd: first.projectDir,
  };
  writeFileSync(
    fileA,
    line(headerA) + line(userMsg("u1", null, "A", "2026-12-25T08:01:00.000Z")),
  );
  writeFileSync(
    fileB,
    line(headerB) + line(userMsg("b1", null, "B", "2026-12-25T08:01:00.000Z")),
  );
  const initial = first.sync();
  let db = openMemoryDb(initial.location.dbPath);
  let dbClosed = false;
  t.after(() => {
    if (!dbClosed) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  });

  insertPinNote(db, {
    sessionId: "sA",
    entryId: "u1",
    kind: "decision",
    text: "BATCH_PIN_OLD",
    gitBranch: null,
    pinId: "pin:sA:batch-old",
  });
  insertPinNote(db, {
    sessionId: "sB",
    entryId: "b1",
    kind: "decision",
    text: "BATCH_PIN_NEW",
    gitBranch: null,
    pinId: "pin:sB:batch-new",
    supersedesId: "pin:sA:batch-old",
  });
  appendFileSync(
    fileA,
    line(
      noteRec("nAOld", "u1", "2026-12-25T08:02:00.000Z", "decision", "BATCH_PIN_OLD", {
        targetEntryId: "u1",
        pinId: "pin:sA:batch-old",
      }),
    ),
  );
  appendFileSync(
    fileB,
    line(
      noteRec("nBNew", "b1", "2026-12-25T08:04:00.000Z", "decision", "BATCH_PIN_NEW", {
        targetEntryId: "b1",
        pinId: "pin:sB:batch-new",
        supersedes: "pin:sA:batch-old",
      }),
    ),
  );
  first.sync();
  const batchState = noteSnapshot(db, "BATCH_PIN");
  assert.deepEqual(
    batchState.milestones.map((row) => [
      row.milestone_id,
      row.status,
      row.supersedes_id,
    ]),
    [
      ["entry:sA:nAOld", "superseded", null],
      ["entry:sB:nBNew", "active", "entry:sA:nAOld"],
    ],
  );
  assert.deepEqual(batchState.active, ["milestone:entry:sB:nBNew"]);
  assert.deepEqual(readMetaMap(db), {
    "pin:sA:batch-old": "entry:sA:nAOld",
    "pin:sB:batch-new": "entry:sB:nBNew",
  });

  first.sync(true);
  assert.deepEqual(noteSnapshot(db, "BATCH_PIN"), batchState);
  assert.deepEqual(readMetaMap(db), {
    "pin:sA:batch-old": "entry:sA:nAOld",
    "pin:sB:batch-new": "entry:sB:nBNew",
  });

  // Fresh empty database rebuilt purely from L2 JSONL.
  db.close();
  dbClosed = true;
  rmSync(initial.location.dbPath, { force: true });
  rmSync(`${initial.location.dbPath}-wal`, { force: true });
  rmSync(`${initial.location.dbPath}-shm`, { force: true });
  first.sync();
  db = openMemoryDb(initial.location.dbPath);
  dbClosed = false;
  assert.deepEqual(noteSnapshot(db, "BATCH_PIN"), batchState);
  assert.deepEqual(readMetaMap(db), {
    "pin:sA:batch-old": "entry:sA:nAOld",
    "pin:sB:batch-new": "entry:sB:nBNew",
  });

  // Sequential cross-session syncs in both relative orders.
  for (const supersederFirst of [true, false]) {
    const p = makeProject(
      t,
      supersederFirst ? "pi-mem-pinid-seq-a-" : "pi-mem-pinid-seq-b-",
    );
    const a = join(p.sessionDir, "2026-12-25_sA.jsonl");
    const b = join(p.sessionDir, "2026-12-25_sB.jsonl");
    writeFileSync(
      a,
      line({
        type: "session",
        id: "sA",
        timestamp: "2026-12-25T08:00:00.000Z",
        cwd: p.projectDir,
      }) + line(userMsg("u1", null, "A", "2026-12-25T08:01:00.000Z")),
    );
    writeFileSync(
      b,
      line({
        type: "session",
        id: "sB",
        timestamp: "2026-12-25T08:00:00.000Z",
        cwd: p.projectDir,
      }) + line(userMsg("b1", null, "B", "2026-12-25T08:01:00.000Z")),
    );
    const init = p.sync();
    const sdb = openMemoryDb(init.location.dbPath);
    t.after(() => sdb.close());
    const oldPinId = "pin:sA:seq-old";
    const newPinId = "pin:sB:seq-new";
    const appendOld = () => {
      insertPinNote(sdb, {
        sessionId: "sA",
        entryId: "u1",
        kind: "decision",
        text: "SEQ_PIN_OLD",
        gitBranch: null,
        pinId: oldPinId,
      });
      appendFileSync(
        a,
        line(
          noteRec("nOld", "u1", "2026-12-25T08:02:00.000Z", "decision", "SEQ_PIN_OLD", {
            targetEntryId: "u1",
            pinId: oldPinId,
          }),
        ),
      );
      p.sync();
    };
    const appendNew = () => {
      insertPinNote(sdb, {
        sessionId: "sB",
        entryId: "b1",
        kind: "decision",
        text: "SEQ_PIN_NEW",
        gitBranch: null,
        pinId: newPinId,
        supersedesId: oldPinId,
      });
      appendFileSync(
        b,
        line(
          noteRec("nNew", "b1", "2026-12-25T08:03:00.000Z", "decision", "SEQ_PIN_NEW", {
            targetEntryId: "b1",
            pinId: newPinId,
            supersedes: oldPinId,
          }),
        ),
      );
      p.sync();
    };
    if (supersederFirst) {
      appendNew();
      assert.equal(
        (
          sdb
            .prepare("SELECT supersedes_id FROM milestones WHERE milestone_id = 'entry:sB:nNew'")
            .get() as { supersedes_id: string | null }
        ).supersedes_id,
        oldPinId,
      );
      appendOld();
    } else {
      appendOld();
      appendNew();
    }
    const state = noteSnapshot(sdb, "SEQ_PIN");
    assert.deepEqual(
      state.milestones.map((row) => [
        row.milestone_id,
        row.status,
        row.supersedes_id,
      ]),
      [
        ["entry:sA:nOld", "superseded", null],
        ["entry:sB:nNew", "active", "entry:sA:nOld"],
      ],
    );
    assert.deepEqual(state.active, ["milestone:entry:sB:nNew"]);
    assert.deepEqual(readMetaMap(sdb), {
      [oldPinId]: "entry:sA:nOld",
      [newPinId]: "entry:sB:nNew",
    });
    p.sync(true);
    assert.deepEqual(noteSnapshot(sdb, "SEQ_PIN"), state);
  }
});

test("legacy pin referenced by supersedes is preserved without speculative retarget in tail and force", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-legacy-ref-");
  const file = join(sessionDir, "2026-12-26_sLegacy.jsonl");
  writeFileSync(
    file,
    line({
      type: "session",
      id: "sLegacy",
      timestamp: "2026-12-26T08:00:00.000Z",
      cwd: projectDir,
    }) + line(userMsg("u1", null, "root", "2026-12-26T08:01:00.000Z")),
  );
  const initial = sync();
  const db = openMemoryDb(initial.location.dbPath);
  t.after(() => db.close());

  const oldPin = insertPinNote(db, {
    sessionId: "sLegacy",
    entryId: "u1",
    kind: "decision",
    text: "LEGACY_PIN_OLD",
    gitBranch: null,
  });
  appendFileSync(
    file,
    line(
      noteRec("nOld", "u1", "2026-12-26T08:02:00.000Z", "decision", "LEGACY_PIN_OLD", {
        targetEntryId: "u1",
      }),
    ) + line(
      noteRec("nNew", "nOld", "2026-12-26T08:03:00.000Z", "decision", "LEGACY_PIN_NEW", {
        targetEntryId: "u1",
        supersedes: oldPin.milestoneId,
      }),
    ),
  );
  sync();
  const snapshot = noteSnapshot(db, "LEGACY_PIN");
  const oldPinRow = snapshot.milestones.find(
    (row) => row.milestone_id === oldPin.milestoneId,
  );
  assert.ok(oldPinRow, "referenced legacy provisional pin must be preserved");
  assert.equal(oldPinRow.status, "superseded");
  const newRow = snapshot.milestones.find(
    (row) => row.milestone_id === "entry:sLegacy:nNew",
  );
  assert.equal(newRow?.supersedes_id, oldPin.milestoneId);
  assert.equal(
    snapshot.milestones.find((row) => row.milestone_id === "entry:sLegacy:nOld")?.status,
    "active",
  );
  assert.deepEqual(snapshot.active, [
    "milestone:entry:sLegacy:nNew",
    "milestone:entry:sLegacy:nOld",
  ]);

  sync(true);
  assert.deepEqual(noteSnapshot(db, "LEGACY_PIN"), snapshot);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id = ?").get(oldPin.milestoneId) as { n: number }).n,
    1,
  );
});

test("legacy pin cleanup prefers exact targets, consumes one source pool, and skips pinId notes", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-pin-pools-");
  const file = join(sessionDir, "2026-12-27_sPools.jsonl");
  writeFileSync(
    file,
    line({
      type: "session",
      id: "sPools",
      timestamp: "2026-12-27T08:00:00.000Z",
      cwd: projectDir,
    }) + line(userMsg("u1", null, "root", "2026-12-27T08:01:00.000Z")),
  );
  const initial = sync();
  const db = openMemoryDb(initial.location.dbPath);
  t.after(() => db.close());

  // Exact target pin is consumed before the wildcard (entry_id IS NULL) pin.
  const exactPin = insertPinNote(db, {
    sessionId: "sPools",
    entryId: "u1",
    kind: "decision",
    text: "TARGET_PREF_TEXT",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sPools",
    entryId: null,
    kind: "decision",
    text: "TARGET_PREF_TEXT",
    gitBranch: null,
  });
  appendFileSync(
    file,
    line(
      noteRec("nPref", "u1", "2026-12-27T08:02:00.000Z", "decision", "TARGET_PREF_TEXT", {
        targetEntryId: "u1",
      }),
    ),
  );
  sync();
  const remainingTargetPins = db
    .prepare(
      "SELECT milestone_id, entry_id FROM milestones WHERE milestone_id LIKE 'pin:%' AND summary = 'TARGET_PREF_TEXT'",
    )
    .all() as Array<{ milestone_id: string; entry_id: string | null }>;
  assert.equal(remainingTargetPins.length, 1);
  assert.equal(remainingTargetPins[0]!.entry_id, null);
  assert.notEqual(remainingTargetPins[0]!.milestone_id, exactPin.milestoneId);

  // Session pool wins; standalone same-text pin is left untouched (one note
  // consumes at most one source pool).
  insertPinNote(db, {
    sessionId: null,
    entryId: null,
    kind: "idea",
    text: "POOL_TEXT",
    gitBranch: null,
  });
  insertPinNote(db, {
    sessionId: "sPools",
    entryId: "u1",
    kind: "idea",
    text: "POOL_TEXT",
    gitBranch: null,
  });
  appendFileSync(
    file,
    line(
      noteRec("nPool", "nPref", "2026-12-27T08:03:00.000Z", "idea", "POOL_TEXT", {
        targetEntryId: "u1",
      }),
    ),
  );
  sync();
  const remainingPoolPins = db
    .prepare(
      "SELECT session_id FROM milestones WHERE milestone_id LIKE 'pin:%' AND summary = 'POOL_TEXT'",
    )
    .all() as Array<{ session_id: string | null }>;
  assert.deepEqual(remainingPoolPins.map((row) => row.session_id), [null]);

  // A note carrying a stable pinId must not fuzzy-consume a legacy same-text pin.
  insertPinNote(db, {
    sessionId: "sPools",
    entryId: "u1",
    kind: "decision",
    text: "PINID_NO_FUZZY",
    gitBranch: null,
  });
  appendFileSync(
    file,
    line(
      noteRec("nStable", "nPool", "2026-12-27T08:04:00.000Z", "decision", "PINID_NO_FUZZY", {
        targetEntryId: "u1",
        pinId: "pin:sPools:stable",
      }),
    ),
  );
  sync();
  const legacyLeft = db
    .prepare(
      "SELECT COUNT(*) AS n FROM milestones WHERE milestone_id LIKE 'pin:%' AND summary = 'PINID_NO_FUZZY'",
    )
    .get() as { n: number };
  assert.equal(legacyLeft.n, 1);
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM milestones WHERE milestone_id = 'entry:sPools:nStable'")
        .get() as { n: number }
    ).n,
    1,
  );
  assert.equal(readMetaMap(db)["pin:sPools:stable"], "entry:sPools:nStable");
});

test("offset readback abandons declared-status restore when JSON id does not match target entry", (t) => {
  const { projectDir, sessionDir, sync } = makeProject(t, "pi-mem-offset-id-");
  const fileA = join(sessionDir, "2026-12-28_sA.jsonl");
  const fileB = join(sessionDir, "2026-12-28_sB.jsonl");
  const nTargetRaw = noteRec(
    "nTarget",
    "u1",
    "2026-12-28T08:02:00.000Z",
    "decision",
    "OFFSET_TARGET_NOTE",
    { targetEntryId: "u1" },
  );
  const nOtherRaw = noteRec(
    "nOther",
    "nTarget",
    "2026-12-28T08:03:00.000Z",
    "decision",
    "OFFSET_OTHER_NOTE",
    { targetEntryId: "u1", status: "resolved" },
  );
  writeFileSync(
    fileA,
    line({
      type: "session",
      id: "sA",
      timestamp: "2026-12-28T08:00:00.000Z",
      cwd: projectDir,
    }) +
      line(userMsg("u1", null, "root", "2026-12-28T08:01:00.000Z")) +
      line(nTargetRaw) +
      line(nOtherRaw),
  );
  const initial = sync();
  const db = openMemoryDb(initial.location.dbPath);
  t.after(() => db.close());

  const locTarget = db
    .prepare("SELECT byte_offset, byte_length FROM entries WHERE session_id = 'sA' AND entry_id = 'nTarget'")
    .get() as { byte_offset: number; byte_length: number };
  const locOther = db
    .prepare("SELECT byte_offset, byte_length FROM entries WHERE session_id = 'sA' AND entry_id = 'nOther'")
    .get() as { byte_offset: number; byte_length: number };
  assert.ok(locOther.byte_offset > locTarget.byte_offset);
  db.prepare(
    "UPDATE entries SET byte_offset = ?, byte_length = ? WHERE session_id = 'sA' AND entry_id = 'nTarget'",
  ).run(locOther.byte_offset, locOther.byte_length);

  writeFileSync(
    fileB,
    line({
      type: "session",
      id: "sB",
      timestamp: "2026-12-28T09:00:00.000Z",
      cwd: projectDir,
    }) +
      line(userMsg("b1", null, "root", "2026-12-28T09:01:00.000Z")) +
      line(
        noteRec("nSup", "b1", "2026-12-28T09:02:00.000Z", "decision", "OFFSET_SUPERSEDER", {
          targetEntryId: "b1",
          supersedes: "entry:sA:nTarget",
        }),
      ),
  );
  sync();
  const statusOf = (id: string) => {
    const ms = db
      .prepare("SELECT status FROM milestones WHERE milestone_id = ?")
      .get(id) as { status: string };
    const fts = db
      .prepare("SELECT status FROM fts_docs WHERE doc_id = ?")
      .get(`milestone:${id}`) as { status: string };
    return { ms: ms.status, fts: fts.status };
  };
  assert.deepEqual(statusOf("entry:sA:nTarget"), {
    ms: "superseded",
    fts: "superseded",
  });

  // Remove the superseder. The target's offset now points at nOther (resolved),
  // but the parsed JSON id differs from nTarget, so restore must be abandoned.
  writeFileSync(
    fileB,
    line({
      type: "session",
      id: "sB",
      timestamp: "2026-12-28T09:00:00.000Z",
      cwd: projectDir,
    }) + line(userMsg("b1", null, "root", "2026-12-28T09:01:00.000Z")),
  );
  sync();
  assert.deepEqual(statusOf("entry:sA:nTarget"), {
    ms: "superseded",
    fts: "superseded",
  });
});
