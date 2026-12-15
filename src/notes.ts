import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  getMeta,
  runInTransaction,
  setMeta,
  upsertFtsDoc,
  type MemoryStatements,
} from "./db.ts";
import { firstLine } from "./session-parser.ts";
import { isNoteKind, isNoteStatus, type NoteKind, type NoteStatus } from "./types.ts";

/**
 * Pi records its own notes in its session JSONL, which the index is rebuilt
 * from. Agents that are not Pi have no such log, so their notes go to an
 * append-only JSONL file next to the database. Like the session logs it is the
 * source of truth: deleting the database and re-syncing restores every note.
 *
 * The file name extends the database file name, so the `<db>*` ignore rule for
 * a plain-directory database also covers it.
 */
export function notesLogPath(dbPath: string): string {
  return `${dbPath}.notes.jsonl`;
}

export interface NoteRecord {
  type: "note";
  id: string;
  timestamp: string;
  kind: NoteKind;
  text: string;
  /** Who wrote it, for example `agy` or a herdr terminal name. */
  agent: string;
  gitBranch: string | null;
  cwd: string;
  files: string[];
  commitSha?: string | null;
  supersedes?: string | null;
  status?: NoteStatus;
}

export function appendNote(
  dbPath: string,
  note: Omit<NoteRecord, "type" | "id" | "timestamp">,
): NoteRecord {
  const normalizedSupersedes =
    typeof note.supersedes === "string" && note.supersedes.trim()
      ? note.supersedes.trim().replace(/^milestone:/, "") || null
      : null;
  const record: NoteRecord = {
    type: "note",
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    ...note,
    ...(normalizedSupersedes !== null ? { supersedes: normalizedSupersedes } : {}),
  };
  const path = notesLogPath(dbPath);
  mkdirSync(dirname(path), { recursive: true });
  // One short line per append; concurrent writers never interleave within it.
  appendFileSync(path, JSON.stringify(record) + "\n");
  return record;
}

function parseNoteLine(line: string): NoteRecord | null {
  let value: Partial<NoteRecord>;
  try {
    value = JSON.parse(line) as Partial<NoteRecord>;
  } catch {
    return null;
  }
  if (
    value.type !== "note" ||
    typeof value.id !== "string" ||
    typeof value.text !== "string" ||
    !value.text.trim() ||
    typeof value.timestamp !== "string"
  ) {
    return null;
  }
  const commitSha =
    typeof value.commitSha === "string" && value.commitSha.trim()
      ? value.commitSha.trim()
      : null;
  const supersedes =
    typeof value.supersedes === "string" && value.supersedes.trim()
      ? value.supersedes.trim().replace(/^milestone:/, "") || null
      : null;
  const status: NoteStatus =
    typeof value.status === "string" && isNoteStatus(value.status)
      ? value.status
      : "active";
  return {
    type: "note",
    id: value.id,
    timestamp: value.timestamp,
    kind:
      typeof value.kind === "string" && isNoteKind(value.kind)
        ? value.kind
        : "note",
    text: value.text.trim(),
    agent:
      typeof value.agent === "string" && value.agent ? value.agent : "agent",
    gitBranch: typeof value.gitBranch === "string" ? value.gitBranch : null,
    cwd: typeof value.cwd === "string" ? value.cwd : "",
    files: Array.isArray(value.files)
      ? value.files.filter((file): file is string => typeof file === "string")
      : [],
    commitSha,
    supersedes,
    status,
  };
}

export const NOTE_MILESTONE_PREFIX = "agent-note:";

export function ingestNoteLogs(
  db: DatabaseSync,
  stmts: MemoryStatements,
  logPaths: string[],
  force = false,
): number {
  const parsedNotes: NoteRecord[] = [];
  const sigsToSave: Array<{ key: string; value: string }> = [];

  for (const path of logPaths) {
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }

    const sigKey = `notes_log_sig:${path}`;
    const sigVal = `${st.mtimeMs}:${st.size}`;
    if (!force && getMeta(db, sigKey) === sigVal) {
      continue;
    }

    sigsToSave.push({ key: sigKey, value: sigVal });
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const note = parseNoteLine(line);
      if (note) parsedNotes.push(note);
    }
  }

  if (sigsToSave.length === 0) return 0;

  const existing = new Set(
    parsedNotes.length > 0
      ? (
          db
            .prepare("SELECT milestone_id FROM milestones WHERE milestone_id LIKE ?")
            .all(`${NOTE_MILESTONE_PREFIX}%`) as Array<{ milestone_id: string }>
        ).map((row) => row.milestone_id)
      : [],
  );

  const pending: Array<{ milestoneId: string; note: NoteRecord }> = [];
  for (const note of parsedNotes) {
    const milestoneId = `${NOTE_MILESTONE_PREFIX}${note.id}`;
    if (existing.has(milestoneId)) continue;
    existing.add(milestoneId);
    pending.push({ milestoneId, note });
  }

  runInTransaction(db, () => {
    for (const { milestoneId, note } of pending) {
      const title = `[${note.kind}] (${note.agent}) ${firstLine(note.text, 100)}`;
      const filesJson = JSON.stringify(note.files);
      const status: NoteStatus = note.status ?? "active";
      stmts.upsertMilestone.run(
        milestoneId,
        note.kind,
        note.timestamp,
        null,
        null,
        note.gitBranch,
        note.commitSha ?? null,
        title,
        note.text,
        filesJson,
        status,
        note.supersedes ?? null,
      );
      upsertFtsDoc(stmts, {
        docId: `milestone:${milestoneId}`,
        scope: "note",
        sessionId: "",
        entryId: "",
        seq: null,
        role: note.kind,
        gitBranch: note.gitBranch,
        timestamp: note.timestamp,
        isActiveBranch: true,
        filesJson,
        title,
        body: note.text,
        status,
      });
    }
    for (const sig of sigsToSave) {
      setMeta(db, sig.key, sig.value);
    }
  });

  return pending.length;
}

export function readNoteLogDeclaredStatuses(
  logPaths: string[],
): Map<string, NoteStatus> {
  const statuses = new Map<string, NoteStatus>();
  for (const path of logPaths) {
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const note = parseNoteLine(line);
      if (!note) continue;
      statuses.set(`${NOTE_MILESTONE_PREFIX}${note.id}`, note.status ?? "active");
    }
  }
  return statuses;
}
