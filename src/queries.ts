import { existsSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  openReadOnlyMemoryDb,
  prepareMemoryStatements,
  reconcileSupersessions,
  runInTransaction,
  upsertFtsDoc,
} from "./db.ts";
import { buildFtsQueryPlans, scopeWeight } from "./fts.ts";
import {
  extractTextFromContent,
  firstLine,
  readRawLineAtOffset,
} from "./session-parser.ts";
import {
  isNoteStatus,
  type MilestoneKind,
  type NoteKind,
  type NoteStatus,
  type ProjectLocation,
  type SearchScope,
} from "./types.ts";

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export interface ListSessionsOptions {
  branch?: string;
  since?: string;
  until?: string;
  file?: string;
  limit?: number;
}

export interface SessionListItem {
  sessionId: string;
  cwd: string;
  gitBranch: string | null;
  sessionName: string | null;
  startedAt: string | null;
  endedAt: string | null;
  turnCount: number;
  entryCount: number;
  branchCount: number;
  firstUserMsg: string | null;
  touchedFiles: string[];
  milestoneCount: number;
}

export function listSessions(
  db: DatabaseSync,
  options: ListSessionsOptions = {},
): SessionListItem[] {
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options.branch) {
    where.push("s.git_branch LIKE ?");
    params.push(`%${options.branch}%`);
  }
  if (options.since) {
    where.push("COALESCE(s.ended_at, s.started_at) >= ?");
    params.push(options.since);
  }
  if (options.until) {
    where.push("COALESCE(s.started_at, s.ended_at) <= ?");
    params.push(upperBound(options.until));
  }
  if (options.file) {
    where.push("s.touched_files_json LIKE ?");
    params.push(`%${options.file}%`);
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const rows = db
    .prepare(
      `SELECT
         s.session_id, s.cwd, s.git_branch, s.session_name,
         s.started_at, s.ended_at, s.turn_count, s.entry_count,
         s.branch_count, s.first_user_msg, s.touched_files_json,
         (SELECT COUNT(*) FROM milestones m WHERE m.session_id = s.session_id) AS milestone_count
       FROM sessions s
       ${whereSql}
       ORDER BY COALESCE(s.ended_at, s.started_at) DESC
       LIMIT ?`,
    )
    .all(...params, limit) as Array<{
    session_id: string;
    cwd: string;
    git_branch: string | null;
    session_name: string | null;
    started_at: string | null;
    ended_at: string | null;
    turn_count: number;
    entry_count: number;
    branch_count: number;
    first_user_msg: string | null;
    touched_files_json: string;
    milestone_count: number;
  }>;

  return rows.map((r) => ({
    sessionId: r.session_id,
    cwd: r.cwd,
    gitBranch: r.git_branch,
    sessionName: r.session_name,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    turnCount: r.turn_count,
    entryCount: r.entry_count,
    branchCount: r.branch_count,
    firstUserMsg: r.first_user_msg,
    touchedFiles: parseStringArray(r.touched_files_json).slice(0, 15),
    milestoneCount: r.milestone_count,
  }));
}

export interface NoteStaleness {
  commitsSince: number;
  changedFiles: string[];
  latestCommitSha: string | null;
}

function normalizeRelPath(filePath: string): string {
  const slashed = filePath.trim().replace(/\\/g, "/");
  const normalized = posix.normalize(slashed).replace(/^(?:\.\/)+/, "");
  return normalized === "." ? "" : normalized;
}

function normalizeTimestamp(value: string): string {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}

function pathWithin(child: string, parent: string): boolean {
  if (parent === "/") return child.startsWith("/") && child.length > 1;
  return child.startsWith(`${parent}/`);
}

function normalizeAbsolutePath(filePath: string): string {
  return posix.normalize(filePath.trim().replace(/\\/g, "/")).replace(/\/+$/, "") || "/";
}

function realPathAlias(filePath: string): string | null {
  try {
    return normalizeAbsolutePath(realpathSync(filePath));
  } catch {
    return null;
  }
}

function knownWorktreeRoots(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT cwd FROM worktrees")
    .all() as Array<{ cwd: string }>;
  const normalized = new Set<string>();
  for (const row of rows) {
    const slashed = row.cwd.trim().replace(/\\/g, "/");
    if (!slashed) continue;
    normalized.add(normalizeAbsolutePath(slashed));
  }
  const roots = Array.from(normalized);
  // A sync launched from a nested subdirectory can register that ordinary cwd
  // as a worktree entry; drop it when an existing parent root is known. Real
  // nested worktrees (with their own .git) and historical/simulated roots stay.
  const retained = roots.filter((root) => {
    if (!existsSync(root) || existsSync(join(root, ".git"))) return true;
    return !roots.some((other) => other !== root && pathWithin(root, other));
  });
  const withAliases = new Set<string>();
  for (const root of retained) {
    withAliases.add(root);
    const physical = realPathAlias(root);
    if (physical) withAliases.add(physical);
  }
  return Array.from(withAliases);
}

function physicalPathAlias(absolutePath: string): string | null {
  let candidate = absolutePath;
  const remainder: string[] = [];
  for (;;) {
    try {
      const physical = normalizeAbsolutePath(realpathSync(candidate));
      return remainder.length > 0
        ? normalizeAbsolutePath(posix.join(physical, ...remainder.reverse()))
        : physical;
    } catch {
      if (candidate === "/") return null;
      const slash = candidate.lastIndexOf("/");
      if (slash < 0) return null;
      const segment = candidate.slice(slash + 1);
      if (segment) remainder.push(segment);
      const parent = candidate.slice(0, slash) || "/";
      candidate = parent;
    }
  }
}

function normalizeNoteFile(filePath: string, roots: string[]): string {
  const trimmed = filePath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    const lexical = normalizeAbsolutePath(trimmed);
    const candidates = [lexical];
    const physical = physicalPathAlias(lexical);
    if (physical && physical !== lexical) candidates.push(physical);
    let best: { candidate: string; root: string } | null = null;
    for (const candidate of candidates) {
      for (const root of roots) {
        if (candidate === root || pathWithin(candidate, root)) {
          if (!best || root.length > best.root.length) {
            best = { candidate, root };
          }
        }
      }
    }
    if (!best) return lexical;
    return best.candidate.slice(best.root.length).replace(/^\/+/, "");
  }
  return normalizeRelPath(trimmed);
}

export function computeNoteStaleness(
  db: DatabaseSync,
  note: { timestamp: string; commitSha: string | null; files: string[] },
): NoteStaleness | null {
  const roots = knownWorktreeRoots(db);
  const normalizedNoteFiles = new Set(
    note.files
      .map((file) => normalizeNoteFile(file, roots))
      .filter((file) => file.length > 0),
  );
  if (normalizedNoteFiles.size === 0) return null;

  const noteTs = normalizeTimestamp(note.timestamp);
  let refTimestamp = noteTs;
  if (note.commitSha) {
    const commitRow = db
      .prepare("SELECT timestamp FROM git_commits WHERE sha = ?")
      .get(note.commitSha) as { timestamp: string } | undefined;
    if (commitRow?.timestamp) {
      const anchorTs = normalizeTimestamp(commitRow.timestamp);
      refTimestamp = anchorTs > noteTs ? anchorTs : noteTs;
    }
  }
  const refMs = Date.parse(refTimestamp);

  const commitRows = db
    .prepare(
      `SELECT sha, files_json, timestamp FROM git_commits
       WHERE (? IS NULL OR sha != ?)
       ORDER BY timestamp DESC`,
    )
    .all(note.commitSha, note.commitSha) as Array<{
    sha: string;
    files_json: string;
    timestamp: string;
  }>;

  const matchedCommits: Array<{ sha: string; order: string; timeMs: number }> = [];
  for (const row of commitRows) {
    if (note.commitSha && row.sha === note.commitSha) continue;
    const rowTs = normalizeTimestamp(row.timestamp);
    const rowMs = Date.parse(rowTs);
    const newer =
      !Number.isNaN(refMs) && !Number.isNaN(rowMs)
        ? rowMs > refMs
        : rowTs > refTimestamp;
    if (!newer) continue;

    const commitFiles = parseStringArray(row.files_json);
    for (const file of commitFiles) {
      const norm = normalizeRelPath(file);
      if (normalizedNoteFiles.has(norm)) {
        matchedCommits.push({
          sha: row.sha,
          order: rowTs,
          timeMs: Number.isNaN(rowMs) ? Number.NEGATIVE_INFINITY : rowMs,
        });
        break;
      }
    }
  }

  if (matchedCommits.length === 0) return null;
  // Post-note commits on any branch remain an intentional repo-wide hint, even
  // when they happened on a different worktree or branch.
  matchedCommits.sort(
    (a, b) => b.timeMs - a.timeMs || b.order.localeCompare(a.order),
  );

  const changedFilesSet = new Set<string>();
  const commitBySha = new Map(
    commitRows.map((row) => [row.sha, row.files_json]),
  );
  for (const match of matchedCommits) {
    for (const file of parseStringArray(commitBySha.get(match.sha) ?? "[]")) {
      const norm = normalizeRelPath(file);
      if (normalizedNoteFiles.has(norm)) changedFilesSet.add(norm);
    }
  }

  return {
    commitsSince: matchedCommits.length,
    changedFiles: Array.from(changedFilesSet),
    latestCommitSha: matchedCommits[0]!.sha,
  };
}

export interface SearchOptions {
  query?: string;
  queries?: string[];
  scope?: SearchScope;
  includeAbandonedBranches?: boolean;
  includeThinking?: boolean;
  activeNotesOnly?: boolean;
  sessionId?: string;
  branch?: string;
  file?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface SearchHit {
  docId: string;
  scope: string;
  sessionId: string;
  entryId: string;
  seq: number | null;
  role: string | null;
  gitBranch: string | null;
  timestamp: string;
  isActiveBranch: boolean;
  title: string;
  snippet: string;
  score: number;
  status?: NoteStatus;
  staleness?: NoteStaleness | null;
}

function makeSnippet(text: string, terms: string[], maxLen = 260): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;

  const lower = cleaned.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos < 0) {
    return `${cleaned.slice(0, maxLen - 1)}…`;
  }

  const start = Math.max(0, bestPos - Math.floor(maxLen * 0.3));
  const end = Math.min(cleaned.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleaned.length ? "…" : "";
  return `${prefix}${cleaned.slice(start, end)}${suffix}`;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** FTS scopes written once per session entry, as opposed to milestones and commits. */
const ENTRY_SCOPES: ReadonlySet<string> = new Set(["dialogue", "thinking", "tool"]);

/**
 * A date-only upper bound has to include that whole day. Timestamps sort as
 * text and carry a time suffix, so `<= "2026-12-04"` silently excludes every
 * entry dated 2026-12-04.
 */
function upperBound(value: string): string {
  return DATE_ONLY.test(value) ? `${value}\uFFFF` : value;
}

export function resolveSessionId(db: DatabaseSync, idOrPrefix: string): string {
  const exact = db
    .prepare("SELECT session_id FROM sessions WHERE session_id = ?")
    .get(idOrPrefix) as { session_id: string } | undefined;
  if (exact) return exact.session_id;

  // substr instead of LIKE: custom session ids may contain `_` or `%`.
  const shown = 6;
  const prefixMatches = db
    .prepare(
      `SELECT session_id FROM sessions WHERE substr(session_id, 1, length(?)) = ?
       ORDER BY COALESCE(ended_at, started_at) DESC LIMIT ${shown + 1}`,
    )
    .all(idOrPrefix, idOrPrefix) as Array<{ session_id: string }>;
  if (prefixMatches.length === 1) {
    return prefixMatches[0]!.session_id;
  }
  if (prefixMatches.length > 1) {
    const listed = prefixMatches.slice(0, shown).map((m) => m.session_id);
    const more = prefixMatches.length > shown ? ", ..." : "";
    throw new Error(
      `Session id prefix "${idOrPrefix}" is ambiguous: ${listed.join(", ")}${more}. Pass the full session id.`,
    );
  }
  return idOrPrefix;
}

interface RawDocRow {
  doc_id: string;
  scope: string;
  session_id: string;
  entry_id: string;
  seq: number | null;
  role: string | null;
  git_branch: string | null;
  timestamp: string;
  is_active_branch: number;
  title: string;
  body: string;
  status: string;
  raw_bm25?: number;
}

interface ScoredDoc {
  row: RawDocRow;
  score: number;
}

const RRF_K = 60;

function statusWeight(scope: string, status: string): number {
  if (scope === "note" && (status === "superseded" || status === "resolved")) {
    return 0.65;
  }
  return 1.0;
}

export function searchMemory(
  db: DatabaseSync,
  options: SearchOptions,
): SearchHit[] {
  const rawQueries: string[] = [];
  if (typeof options.query === "string" && options.query.trim()) {
    rawQueries.push(options.query.trim());
  }
  if (Array.isArray(options.queries)) {
    for (const q of options.queries) {
      if (typeof q === "string" && q.trim()) {
        rawQueries.push(q.trim());
      }
    }
  }
  const normalizedQueries = Array.from(new Set(rawQueries));
  if (normalizedQueries.length === 0) return [];

  const scope = options.scope ?? "all";
  const includeAbandoned = options.includeAbandonedBranches !== false;
  const includeThinking = options.includeThinking === true;
  const limit = Math.min(Math.max(options.limit ?? 15, 1), 50);
  const candidateLimit = Math.min(Math.max(limit * 4, 40), 200);

  const clauses: string[] = [];
  const filterParams: Array<string | number> = [];

  if (scope !== "all") {
    clauses.push("d.scope = ?");
    filterParams.push(scope);
  } else if (!includeThinking) {
    clauses.push("d.scope != 'thinking'");
  }
  if (!includeAbandoned) {
    clauses.push("d.is_active_branch = 1");
  }
  if (options.activeNotesOnly === true) {
    clauses.push("(d.scope != 'note' OR d.status = 'active')");
  }
  if (options.sessionId) {
    clauses.push("d.session_id = ?");
    filterParams.push(resolveSessionId(db, options.sessionId));
  }
  if (options.branch) {
    clauses.push("d.git_branch LIKE ?");
    filterParams.push(`%${options.branch}%`);
  }
  if (options.file) {
    clauses.push("d.files_json LIKE ?");
    filterParams.push(`%${options.file}%`);
  }
  if (options.since) {
    clauses.push("d.timestamp >= ?");
    filterParams.push(options.since);
  }
  if (options.until) {
    clauses.push("d.timestamp <= ?");
    filterParams.push(upperBound(options.until));
  }

  const filterSql = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
  const ftsStmt = db.prepare(
    `SELECT d.doc_id, d.scope, d.session_id, d.entry_id, d.seq, d.role,
            d.git_branch, d.timestamp, d.is_active_branch, d.title, d.body, d.status,
            bm25(memory_fts, 2.0, 1.0) AS raw_bm25
     FROM memory_fts
     CROSS JOIN fts_docs d ON d.id = memory_fts.rowid
     WHERE memory_fts MATCH ? ${filterSql}
     ORDER BY raw_bm25 ASC, d.timestamp DESC
     LIMIT ?`,
  );

  const containsClause = "instr(lower(d.title || ' ' || d.body), lower(?)) > 0";

  const runContains = (terms: string[]): RawDocRow[] => {
    const where = [
      ...clauses,
      `(${terms.map(() => containsClause).join(" AND ")})`,
    ];
    return db
      .prepare(
        `SELECT d.doc_id, d.scope, d.session_id, d.entry_id, d.seq, d.role,
                d.git_branch, d.timestamp, d.is_active_branch, d.title, d.body, d.status
         FROM fts_docs d
         WHERE ${where.join(" AND ")}
         ORDER BY d.timestamp DESC
         LIMIT ?`,
      )
      .all(...filterParams, ...terms, candidateLimit) as unknown as RawDocRow[];
  };

  const runSingleQuery = (rawQuery: string): {
    hits: ScoredDoc[];
    highlightTerms: string[];
  } => {
    const plan = buildFtsQueryPlans(rawQuery);
    let rows: RawDocRow[] = [];

    if (plan.strictMatch) {
      rows = ftsStmt.all(
        plan.strictMatch,
        ...filterParams,
        candidateLimit,
      ) as unknown as RawDocRow[];
    }
    if (rows.length === 0 && plan.relaxedMatch) {
      rows = ftsStmt.all(
        plan.relaxedMatch,
        ...filterParams,
        candidateLimit,
      ) as unknown as RawDocRow[];
    }

    if (rows.length > 0) {
      const scored = rows.map((row) => ({
        row,
        score:
          Math.max(1e-9, -(row.raw_bm25 ?? 0)) *
          scopeWeight(row.scope) *
          statusWeight(row.scope, row.status),
      }));
      scored.sort(
        (a, b) =>
          b.score - a.score || b.row.timestamp.localeCompare(a.row.timestamp),
      );
      return { hits: scored, highlightTerms: plan.fallbackTerms };
    }

    if (plan.fallbackTerms.length === 0) {
      return { hits: [], highlightTerms: [] };
    }

    rows = runContains(plan.fallbackTerms);

    const lowerTerms = plan.fallbackTerms.map((t) => t.toLowerCase());
    const scored = rows.map((row) => {
      const lowerTitle = row.title.toLowerCase();
      const titleHit = lowerTerms.some((t) => lowerTitle.includes(t));
      return {
        row,
        score:
          (titleHit ? 2.0 : 1.0) *
          scopeWeight(row.scope) *
          statusWeight(row.scope, row.status),
      };
    });
    scored.sort(
      (a, b) =>
        b.score - a.score || b.row.timestamp.localeCompare(a.row.timestamp),
    );
    return { hits: scored, highlightTerms: plan.fallbackTerms };
  };

  const allHighlightTerms: string[] = [];
  let ranked: ScoredDoc[];

  if (normalizedQueries.length === 1) {
    const single = runSingleQuery(normalizedQueries[0]!);
    allHighlightTerms.push(...single.highlightTerms);
    ranked = single.hits;
  } else {
    const rrfByDocId = new Map<string, { row: RawDocRow; rrfSum: number }>();
    for (const q of normalizedQueries) {
      const result = runSingleQuery(q);
      allHighlightTerms.push(...result.highlightTerms);
      for (let i = 0; i < result.hits.length; i++) {
        const hit = result.hits[i]!;
        const contrib = 1 / (RRF_K + i + 1);
        const existing = rrfByDocId.get(hit.row.doc_id);
        if (existing) {
          existing.rrfSum += contrib;
        } else {
          rrfByDocId.set(hit.row.doc_id, { row: hit.row, rrfSum: contrib });
        }
      }
    }
    ranked = Array.from(rrfByDocId.values()).map(({ row, rrfSum }) => ({
      row,
      score:
        rrfSum *
        scopeWeight(row.scope) *
        statusWeight(row.scope, row.status),
    }));
    ranked.sort(
      (a, b) =>
        b.score - a.score || b.row.timestamp.localeCompare(a.row.timestamp),
    );
  }

  const selected: ScoredDoc[] = [];
  const seenEntryKeys = new Set<string>();
  for (const cand of ranked) {
    if (
      scope === "all" &&
      ENTRY_SCOPES.has(cand.row.scope) &&
      cand.row.session_id &&
      cand.row.entry_id
    ) {
      const key = `${cand.row.session_id}\0${cand.row.entry_id}`;
      if (seenEntryKeys.has(key)) continue;
      seenEntryKeys.add(key);
    }
    selected.push(cand);
    if (selected.length >= limit) break;
  }

  // Entry documents index only their own text; the session title is attached
  // here for display. Indexing it on every entry made every entry of a session
  // match the session topic, so topic searches returned bare tool calls.
  const sessionTitles = new Map<string, string>();
  const entrySessionIds = Array.from(
    new Set(
      selected
        .filter((s) => ENTRY_SCOPES.has(s.row.scope) && s.row.session_id)
        .map((s) => s.row.session_id),
    ),
  );
  if (entrySessionIds.length > 0) {
    const titleRows = db
      .prepare(
        `SELECT session_id, COALESCE(NULLIF(session_name, ''), first_user_msg, session_id) AS title
         FROM sessions WHERE session_id IN (${entrySessionIds.map(() => "?").join(", ")})`,
      )
      .all(...entrySessionIds) as Array<{ session_id: string; title: string }>;
    for (const row of titleRows) sessionTitles.set(row.session_id, row.title);
  }

  const noteMetaByMilestoneId = new Map<
    string,
    {
      timestamp: string;
      commitSha: string | null;
      files: string[];
      status: NoteStatus;
    }
  >();
  const noteMilestoneIds = Array.from(
    new Set(
      selected
        .filter(
          (s) => s.row.scope === "note" && s.row.doc_id.startsWith("milestone:"),
        )
        .map((s) => s.row.doc_id.slice("milestone:".length)),
    ),
  );
  if (noteMilestoneIds.length > 0) {
    const msRows = db
      .prepare(
        `SELECT milestone_id, timestamp, commit_sha, files_json, status
         FROM milestones WHERE milestone_id IN (${noteMilestoneIds.map(() => "?").join(", ")})`,
      )
      .all(...noteMilestoneIds) as Array<{
      milestone_id: string;
      timestamp: string;
      commit_sha: string | null;
      files_json: string;
      status: string;
    }>;
    for (const row of msRows) {
      noteMetaByMilestoneId.set(row.milestone_id, {
        timestamp: row.timestamp,
        commitSha: row.commit_sha,
        files: parseStringArray(row.files_json),
        status: isNoteStatus(row.status) ? row.status : "active",
      });
    }
  }

  const dedupHighlightTerms = Array.from(new Set(allHighlightTerms));

  return selected.map(({ row: r, score }) => {
    const sessionTitle = ENTRY_SCOPES.has(r.scope)
      ? sessionTitles.get(r.session_id)
      : undefined;
    const hit: SearchHit = {
      docId: r.doc_id,
      scope: r.scope,
      sessionId: r.session_id,
      entryId: r.entry_id,
      seq: r.seq,
      role: r.role,
      gitBranch: r.git_branch,
      timestamp: r.timestamp,
      isActiveBranch: r.is_active_branch !== 0,
      title: sessionTitle ? `${r.title} | ${sessionTitle}` : r.title,
      snippet: makeSnippet(r.body || r.title, dedupHighlightTerms),
      score,
    };

    if (r.scope === "note" && r.doc_id.startsWith("milestone:")) {
      const milestoneId = r.doc_id.slice("milestone:".length);
      const meta = noteMetaByMilestoneId.get(milestoneId);
      if (meta) {
        hit.status = meta.status;
        hit.staleness = computeNoteStaleness(db, {
          timestamp: meta.timestamp,
          commitSha: meta.commitSha,
          files: meta.files,
        });
      }
    }

    return hit;
  });
}

export interface ReadSessionOptions {
  sessionId: string;
  entryId?: string;
  fromSeq?: number;
  toSeq?: number;
  window?: number;
  mode?: "window" | "branch";
  includeThinking?: boolean;
  includeRawToolOutput?: boolean;
}

export interface RenderedEntry {
  seq: number;
  entryId: string;
  parentId: string | null;
  entryType: string;
  role: string | null;
  timestamp: string | null;
  isActiveBranch: boolean;
  toolName: string | null;
  targetFiles: string[];
  isError: boolean;
  content: string;
  thinking?: string;
}

function extractRawToolText(rawJson: string): string {
  try {
    const rec = JSON.parse(rawJson) as { message?: { content?: unknown } };
    return extractTextFromContent(rec.message?.content).text;
  } catch {
    return "";
  }
}

const MAX_CHARS_PER_ENTRY = 4000;

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function readSessionEntries(
  db: DatabaseSync,
  options: ReadSessionOptions,
): {
  sessionId: string;
  totalEntries: number;
  entries: RenderedEntry[];
  /** Seq window actually read; null in branch mode. */
  range: { fromSeq: number; toSeq: number } | null;
  /** True when the requested window was cut short. */
  truncated: boolean;
} {
  const sessionId = resolveSessionId(db, options.sessionId);
  const countRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM entries WHERE session_id = ?")
    .get(sessionId) as { cnt: number };
  const totalEntries = countRow.cnt;
  if (totalEntries === 0) {
    return { sessionId, totalEntries: 0, entries: [], range: null, truncated: false };
  }

  const maxChars = MAX_CHARS_PER_ENTRY;
  const mode = options.mode ?? "window";
  const branchAnchor = options.entryId;
  if (mode === "branch" && !branchAnchor) {
    throw new Error(
      "mode='branch' requires entry_id: it walks the parentId chain up from that entry.",
    );
  }

  type RawEntryRow = {
    seq: number;
    entry_id: string;
    parent_id: string | null;
    entry_type: string;
    role: string | null;
    timestamp: string | null;
    is_active_branch: number;
    text_content: string;
    thinking_content: string;
    tool_name: string | null;
    target_files: string;
    is_error: number;
    error_summary: string;
    byte_offset: number;
    raw_len: number;
  };

  const includeRaw = options.includeRawToolOutput === true;
  const rawLocatorSelect = "e.byte_offset, e.byte_length AS raw_len";
  const sessionFilePath = includeRaw
    ? ((
        db
          .prepare("SELECT file_path FROM sessions WHERE session_id = ?")
          .get(sessionId) as { file_path: string } | undefined
      )?.file_path ?? null)
    : null;

  let selected: RawEntryRow[] = [];
  let range: { fromSeq: number; toSeq: number } | null = null;
  let truncated = false;

  if (mode === "branch" && branchAnchor) {
    const maxAncestors = Math.min(Math.max((options.window ?? 20) * 2, 1), 100);
    const chainRows = db
      .prepare(
        `WITH RECURSIVE chain(entry_id, parent_id, depth, path) AS (
           SELECT entry_id, parent_id, 1, char(31) || entry_id || char(31)
           FROM entries
           WHERE session_id = ? AND entry_id = ?
           UNION ALL
           SELECT e.entry_id, e.parent_id, c.depth + 1, c.path || e.entry_id || char(31)
           FROM entries e
           JOIN chain c ON e.session_id = ? AND e.entry_id = c.parent_id
           WHERE c.depth <= ?
             AND instr(c.path, char(31) || e.entry_id || char(31)) = 0
         )
         SELECT e.seq, e.entry_id, e.parent_id, e.entry_type, e.role, e.timestamp,
                e.is_active_branch, e.text_content, e.thinking_content, e.tool_name,
                e.target_files, e.is_error, e.error_summary, ${rawLocatorSelect}
         FROM chain c
         JOIN entries e ON e.session_id = ? AND e.entry_id = c.entry_id
         ORDER BY c.depth ASC`,
      )
      .all(
        sessionId,
        branchAnchor,
        sessionId,
        maxAncestors,
        sessionId,
      ) as RawEntryRow[];

    if (chainRows.length === 0) {
      throw new Error(
        `entry_id "${branchAnchor}" was not found in session ${sessionId}.`,
      );
    }

    truncated = chainRows.length > maxAncestors;
    selected = (truncated ? chainRows.slice(0, maxAncestors) : chainRows).reverse();
  } else {
    let fromSeq = options.fromSeq ?? 1;
    let toSeq = options.toSeq ?? fromSeq + 20;

    if (branchAnchor) {
      const anchor = db
        .prepare(
          "SELECT seq FROM entries WHERE session_id = ? AND entry_id = ?",
        )
        .get(sessionId, branchAnchor) as { seq: number } | undefined;
      if (!anchor) {
        throw new Error(
          `entry_id "${branchAnchor}" was not found in session ${sessionId}.`,
        );
      }
      const halfWindow = Math.min(Math.max(options.window ?? 8, 1), 40);
      fromSeq = Math.max(1, anchor.seq - halfWindow);
      toSeq = anchor.seq + halfWindow;
    }

    if (toSeq - fromSeq > 80) {
      toSeq = fromSeq + 80;
      truncated = true;
    }
    range = { fromSeq, toSeq };

    selected = db
      .prepare(
        `SELECT e.seq, e.entry_id, e.parent_id, e.entry_type, e.role, e.timestamp,
                e.is_active_branch, e.text_content, e.thinking_content, e.tool_name,
                e.target_files, e.is_error, e.error_summary, ${rawLocatorSelect}
         FROM entries e
         WHERE e.session_id = ? AND e.seq >= ? AND e.seq <= ?
         ORDER BY e.seq ASC`,
      )
      .all(sessionId, fromSeq, toSeq) as RawEntryRow[];
  }

  const entries: RenderedEntry[] = selected
    .filter((r) => !(r.entry_type === "message" && r.role === "system"))
    .map((r) => {
      const targetFiles = parseStringArray(r.target_files);

      let content = r.text_content;
      if (r.role === "toolResult") {
        if (includeRaw) {
          const rawLine =
            sessionFilePath !== null
              ? readRawLineAtOffset(sessionFilePath, r.byte_offset, r.raw_len)
              : null;
          const rawText = rawLine ? extractRawToolText(rawLine) : "";
          content = rawText
            ? clip(rawText, maxChars)
            : r.error_summary || "(empty tool output)";
        } else {
          content = r.is_error
            ? `[tool error: ${r.tool_name ?? "tool"}] ${r.error_summary || "(error)"}`
            : `[tool result: ${r.tool_name ?? "tool"}, ${r.raw_len} bytes raw; pass include_raw_tool_output=true to inspect]`;
        }
      } else {
        content = clip(content, maxChars);
      }

      const rendered: RenderedEntry = {
        seq: r.seq,
        entryId: r.entry_id,
        parentId: r.parent_id,
        entryType: r.entry_type,
        role: r.role,
        timestamp: r.timestamp,
        isActiveBranch: r.is_active_branch === 1,
        toolName: r.tool_name,
        targetFiles,
        isError: r.is_error === 1,
        content,
      };

      if (options.includeThinking && r.thinking_content) {
        rendered.thinking = clip(r.thinking_content, maxChars);
      }
      return rendered;
    });

  return {
    sessionId,
    totalEntries,
    entries,
    range,
    truncated,
  };
}

const ALLOWED_SQL_PREFIX =
  /^(SELECT|WITH|EXPLAIN|PRAGMA\s+(table_info|table_list|index_list))\b/i;

function stripLeadingComments(sql: string): string {
  let rest = sql.trimStart();
  for (;;) {
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      if (nl < 0) return "";
      rest = rest.slice(nl + 1).trimStart();
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end < 0) return "";
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    return rest;
  }
}

/**
 * Reject stacked statements while ignoring a `;` inside a string, a `--` comment
 * or a block comment. `SELECT 1 -- note; here` is a legal single statement.
 */
function hasMultipleStatements(sql: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let sawSemicolon = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;

    if (inSingle || inDouble) {
      if (ch === (inSingle ? "'" : '"')) {
        inSingle = false;
        inDouble = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (sawSemicolon) return true;
      inSingle = ch === "'";
      inDouble = ch === '"';
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      if (nl < 0) return false;
      i = nl;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }

    if (ch === ";") {
      sawSemicolon = true;
      continue;
    }

    if (sawSemicolon && ch.trim().length > 0) {
      return true;
    }
  }

  return false;
}

function stripSqlLiteralsAndComments(sql: string): string {
  const out: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;

    if (inSingle) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        if (sql[i + 1] === '"') {
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out.push(" ");
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out.push(" ");
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      out.push(" ");
      if (nl < 0) break;
      i = nl;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      out.push(" ");
      if (end < 0) break;
      i = end + 1;
      continue;
    }

    out.push(ch);
  }

  return out.join("");
}

function hasUnboundedRecursiveCte(sql: string): boolean {
  const stripped = stripSqlLiteralsAndComments(sql);
  if (!/\bWITH\s+RECURSIVE\b/i.test(stripped)) {
    return false;
  }
  return !/\b(WHERE|LIMIT)\b/i.test(stripped);
}

export function runReadOnlySql(
  dbPath: string,
  sql: string,
  maxRows = 100,
): {
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
} {
  const cleaned = stripLeadingComments(sql.trim());
  if (!ALLOWED_SQL_PREFIX.test(cleaned)) {
    throw new Error(
      "Only read-only SELECT / WITH / EXPLAIN / PRAGMA table_info queries are allowed.",
    );
  }
  if (hasMultipleStatements(cleaned)) {
    throw new Error("Only a single SQL statement is allowed per query.");
  }
  if (hasUnboundedRecursiveCte(cleaned)) {
    throw new Error(
      "Unbounded WITH RECURSIVE queries are rejected; use bounded recursion with a WHERE or LIMIT clause.",
    );
  }

  const limit = Math.min(Math.max(maxRows, 1), 500);
  const roDb = openReadOnlyMemoryDb(dbPath);
  try {
    const stmt = roDb.prepare(cleaned);
    const rows: Array<Record<string, unknown>> = [];
    let truncated = false;
    for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
      if (rows.length === limit) {
        truncated = true;
        break;
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === "string" && v.length > 2000) {
          out[k] = `${v.slice(0, 2000)}… [truncated ${v.length - 2000} chars]`;
        } else {
          out[k] = v;
        }
      }
      rows.push(out);
    }

    return { rows, truncated };
  } finally {
    roDb.close();
  }
}

export interface PinNoteParams {
  sessionId: string | null;
  entryId: string | null;
  kind: NoteKind;
  text: string;
  gitBranch: string | null;
  files?: string[];
  commitSha?: string | null;
  supersedesId?: string | null;
  status?: NoteStatus;
  pinId?: string | null;
}

export function insertPinNote(
  db: DatabaseSync,
  params: PinNoteParams,
): { milestoneId: string; timestamp: string } {
  const timestamp = new Date().toISOString();
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const milestoneId =
    params.pinId?.trim() ||
    `pin:${params.sessionId ?? "standalone"}:${params.entryId ?? suffix}:${suffix}`;
  const title = `[${params.kind}] ${firstLine(params.text, 100)}`;
  const filesJson = JSON.stringify(params.files ?? []);
  const status: NoteStatus = params.status ?? "active";
  const supersedesId = params.supersedesId
    ? params.supersedesId.trim().replace(/^milestone:/, "") || null
    : null;
  const commitSha = params.commitSha ?? null;

  runInTransaction(db, () => {
    const stmts = prepareMemoryStatements(db);
    stmts.upsertMilestone.run(
      milestoneId,
      params.kind,
      timestamp,
      params.sessionId,
      params.entryId,
      params.gitBranch,
      commitSha,
      title,
      params.text.trim(),
      filesJson,
      status,
      supersedesId,
    );

    upsertFtsDoc(stmts, {
      docId: `milestone:${milestoneId}`,
      scope: "note",
      sessionId: params.sessionId ?? "",
      entryId: params.entryId ?? "",
      seq: null,
      role: params.kind,
      gitBranch: params.gitBranch,
      timestamp,
      isActiveBranch: true,
      filesJson,
      title,
      body: params.text.trim(),
      status,
    });

    if (supersedesId) {
      reconcileSupersessions(db, true);
    }
  });

  return { milestoneId, timestamp };
}

export interface TimelineItem {
  timestamp: string;
  kind: MilestoneKind | "session";
  branch: string | null;
  ref: string;
  title: string;
  detail: string;
}

export function getTimeline(
  db: DatabaseSync,
  options: { limit?: number; includeGit?: boolean; branch?: string } = {},
): TimelineItem[] {
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200);
  const includeGit = options.includeGit !== false;

  const items: TimelineItem[] = [];

  const sessionWhere = options.branch ? "WHERE git_branch LIKE ?" : "";
  const sessionParams = options.branch ? [`%${options.branch}%`] : [];
  const sessions = db
    .prepare(
      `SELECT session_id, git_branch, started_at, ended_at, turn_count, branch_count, session_name, first_user_msg
       FROM sessions
       ${sessionWhere}
       ORDER BY COALESCE(started_at, ended_at) DESC
       LIMIT ?`,
    )
    .all(...sessionParams, limit) as Array<{
    session_id: string;
    git_branch: string | null;
    started_at: string | null;
    ended_at: string | null;
    turn_count: number;
    branch_count: number;
    session_name: string | null;
    first_user_msg: string | null;
  }>;

  for (const s of sessions) {
    const ts = s.started_at ?? s.ended_at ?? "";
    if (!ts) continue;
    items.push({
      timestamp: ts,
      kind: "session",
      branch: s.git_branch,
      ref: s.session_id,
      title: s.session_name || s.first_user_msg || "(session)",
      detail: `${s.turn_count} turns${s.branch_count > 1 ? `, ${s.branch_count} branches` : ""}`,
    });
  }

  const msWhere: string[] = [];
  const msParams: Array<string | number> = [];
  if (!includeGit) {
    msWhere.push("kind != 'git_commit'");
  }
  if (options.branch) {
    msWhere.push("git_branch LIKE ?");
    msParams.push(`%${options.branch}%`);
  }
  const msWhereSql = msWhere.length > 0 ? `WHERE ${msWhere.join(" AND ")}` : "";

  const milestones = db
    .prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary
       FROM milestones
       ${msWhereSql}
       ORDER BY timestamp DESC
       LIMIT ?`,
    )
    .all(...msParams, limit) as Array<{
    milestone_id: string;
    kind: MilestoneKind;
    timestamp: string;
    session_id: string | null;
    entry_id: string | null;
    git_branch: string | null;
    commit_sha: string | null;
    title: string;
    summary: string;
  }>;

  for (const m of milestones) {
    const ref =
      m.kind === "git_commit" && m.commit_sha
        ? m.commit_sha.slice(0, 7)
        : m.session_id
          ? `${m.session_id}${m.entry_id ? `#${m.entry_id}` : ""}`
          : m.milestone_id || "note";
    items.push({
      timestamp: m.timestamp,
      kind: m.kind,
      branch: m.git_branch,
      ref,
      title: m.title,
      detail: firstLine(m.summary, 140),
    });
  }

  // Take the most recent `limit` items, then present chronologically (oldest -> newest)
  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return items.slice(0, limit).reverse();
}

interface L0SessionRow {
  session_id: string;
  git_branch: string | null;
  session_name: string | null;
  started_at: string | null;
  ended_at: string | null;
  turn_count: number;
  first_user_msg: string | null;
}

function selectL0RecentSessions(
  db: DatabaseSync,
  gitBranch: string | null,
): L0SessionRow[] {
  const totalLimit = 5;
  if (!gitBranch) {
    return db
      .prepare(
        `SELECT session_id, git_branch, session_name, started_at, ended_at, turn_count, first_user_msg
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(totalLimit) as unknown as L0SessionRow[];
  }

  const branchRows = db
    .prepare(
      `SELECT session_id, git_branch, session_name, started_at, ended_at, turn_count, first_user_msg
       FROM sessions
       WHERE git_branch = ?
       ORDER BY COALESCE(ended_at, started_at) DESC
       LIMIT 3`,
    )
    .all(gitBranch) as unknown as L0SessionRow[];

  const result: L0SessionRow[] = [...branchRows];
  const seen = new Set(result.map((r) => r.session_id));

  const remaining = totalLimit - result.length;
  if (remaining > 0) {
    const otherRows = db
      .prepare(
        `SELECT session_id, git_branch, session_name, started_at, ended_at, turn_count, first_user_msg
         FROM sessions
         WHERE git_branch IS NULL OR git_branch != ?
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(gitBranch, remaining) as unknown as L0SessionRow[];
    for (const row of otherRows) {
      if (!seen.has(row.session_id) && result.length < totalLimit) {
        seen.add(row.session_id);
        result.push(row);
      }
    }
  }

  if (result.length < totalLimit) {
    const fallbackRows = db
      .prepare(
        `SELECT session_id, git_branch, session_name, started_at, ended_at, turn_count, first_user_msg
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC
         LIMIT ?`,
      )
      .all(totalLimit) as unknown as L0SessionRow[];
    for (const row of fallbackRows) {
      if (!seen.has(row.session_id) && result.length < totalLimit) {
        seen.add(row.session_id);
        result.push(row);
      }
    }
  }

  return result;
}

export function buildL0PromptContext(
  db: DatabaseSync,
  location: ProjectLocation,
): string {
  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM worktrees) AS wt_count,
        (SELECT COUNT(*) FROM sessions) AS session_count,
        (SELECT COUNT(*) FROM milestones WHERE kind IN ('decision','idea','deadend','note')) AS note_count,
        (SELECT COUNT(*) FROM milestones WHERE kind = 'branch_summary') AS branch_summary_count,
        (SELECT COUNT(*) FROM git_commits) AS commit_count`,
    )
    .get() as {
    wt_count: number;
    session_count: number;
    note_count: number;
    branch_summary_count: number;
    commit_count: number;
  };

  const recentSessions = selectL0RecentSessions(db, location.gitBranch);
  const recentNotes = db
    .prepare(
      `SELECT milestone_id, kind, timestamp, session_id, entry_id, commit_sha, title, files_json
       FROM milestones
       WHERE kind IN ('decision', 'idea', 'deadend', 'note')
         AND status NOT IN ('superseded', 'resolved')
       ORDER BY
         CASE WHEN kind IN ('decision', 'deadend') THEN 0 ELSE 1 END ASC,
         timestamp DESC
       LIMIT 6`,
    )
    .all() as Array<{
    milestone_id: string;
    kind: string;
    timestamp: string;
    session_id: string | null;
    entry_id: string | null;
    commit_sha: string | null;
    title: string;
    files_json: string;
  }>;

  const lines: string[] = [
    "<project_memory>",
    `Lossless project memory DB (${location.dbPath}) spans ${counts.session_count} sessions across ${counts.wt_count} worktree(s), ${counts.note_count} pinned note(s), ${counts.branch_summary_count} abandoned-branch summary(ies), and ${counts.commit_count} git commit(s).`,
    "Use `memory_list_sessions`, `memory_search`, `memory_read`, and `memory_sql` to inspect past reasoning, rejected branches, experiment outputs, and commits verbatim on demand. Use `memory_pin` when the user makes a key decision, discovers an insight, or hits an instructive dead-end worth citing in future articles/reports.",
    "Verify cited files on the current branch before relying on a stale note, and pass `supersedes` to `memory_pin` when reversing a prior decision.",
  ];

  if (recentSessions.length > 0) {
    lines.push("Recent sessions:");
    for (const s of recentSessions) {
      const date = (s.started_at ?? s.ended_at ?? "").slice(0, 10) || "unknown";
      const br = s.git_branch ? ` [${s.git_branch}]` : "";
      const topic = s.session_name || s.first_user_msg || "(untitled)";
      lines.push(
        `- ${date} ${s.session_id}${br} (${s.turn_count} turns): ${topic.slice(0, 100)}`,
      );
    }
  }

  if (recentNotes.length > 0) {
    lines.push("Active pinned notes:");
    for (const n of recentNotes) {
      const date = n.timestamp.slice(0, 10);
      const ref = n.session_id
        ? ` (${n.session_id}${n.entry_id ? `#${n.entry_id}` : ""}, id=${n.milestone_id})`
        : ` (id=${n.milestone_id})`;
      const staleness = computeNoteStaleness(db, {
        timestamp: n.timestamp,
        commitSha: n.commit_sha,
        files: parseStringArray(n.files_json),
      });
      const staleTag = staleness
        ? ` [stale: ${staleness.commitsSince} commit(s) modified ${staleness.changedFiles.slice(0, 3).join(", ")}${staleness.changedFiles.length > 3 ? ", ..." : ""}]`
        : "";
      lines.push(`- ${date}${ref}: ${n.title}${staleTag}`);
    }
  }

  lines.push("</project_memory>");
  return lines.join("\n");
}

export function formatTimelineText(
  location: ProjectLocation,
  items: TimelineItem[],
): string {
  const header = `Project Memory Timeline (${location.dbPath})`;
  if (items.length === 0) {
    return `${header}\n\n(No sessions, notes, or git commits indexed yet.)`;
  }
  const lines: string[] = [header, ""];
  for (const item of items) {
    const dt = item.timestamp.replace("T", " ").slice(0, 16);
    const br = item.branch ? ` [${item.branch}]` : "";
    const tag = item.kind.toUpperCase();
    lines.push(`${dt} | ${tag.padEnd(14)} | ${item.ref}${br} — ${item.title}`);
  }
  return lines.join("\n");
}
