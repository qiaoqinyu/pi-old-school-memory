import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProjectLocation } from "./types.ts";

const LEGACY_DB_RELATIVE = join(".pi", "old-school-memory.sqlite");

export interface LegacyImportSummary {
  /** Databases that contributed at least one registration on this pass. */
  databases: string[];
  /** Worktree rows added to the current index. */
  registeredWorktrees: number;
}

interface WorktreeRow {
  cwd: string;
  session_dir: string;
  last_branch: string | null;
  last_seen_at: string;
}

function insideDir(topLevel: string): (path: string) => boolean {
  return (path) => {
    const resolved = resolve(path);
    return resolved === topLevel || resolved.startsWith(topLevel + sep);
  };
}

/**
 * Databases a project owned before it became a repository. A directory that ran
 * Pi as a plain folder kept its index in `<dir>/.pi/old-school-memory.sqlite`;
 * after `git init` the index lives under `.git/`, so those registrations are
 * invisible and their session directories never get scanned.
 *
 * Only locations inside the repository are considered.
 */
export function findLegacyDatabases(location: ProjectLocation): string[] {
  if (!location.isGitRepo || !location.gitTopLevel) return [];

  const topLevel = resolve(location.gitTopLevel);
  const inside = insideDir(topLevel);

  const candidates = new Set<string>();
  let dir = resolve(location.cwd);
  for (;;) {
    if (inside(dir)) candidates.add(join(dir, LEGACY_DB_RELATIVE));
    if (dir === topLevel) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return Array.from(candidates).filter(
    (path) => path !== resolve(location.dbPath) && existsSync(path),
  );
}

function readWorktrees(dbPath: string): WorktreeRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT cwd, session_dir, last_branch, last_seen_at FROM worktrees")
      .all() as unknown as WorktreeRow[];
  } finally {
    db.close();
  }
}

/**
 * Register the session directories of any pre-repository database, so the sync
 * that is about to run rebuilds those sessions from their JSONL logs.
 * `INSERT OR IGNORE` makes repeated passes no-ops, so no import state is kept.
 *
 * A legacy database can carry registrations for directories outside this
 * repository, for example when a used folder was copied to start a new project.
 * Only registrations whose directory lies inside the repository are adopted.
 */
export function importLegacyDatabases(
  db: DatabaseSync,
  location: ProjectLocation,
  candidates: string[] = findLegacyDatabases(location),
): LegacyImportSummary | null {
  if (candidates.length === 0 || !location.gitTopLevel) return null;

  const inside = insideDir(resolve(location.gitTopLevel));
  const insert = db.prepare(
    `INSERT OR IGNORE INTO worktrees (cwd, session_dir, last_branch, last_seen_at)
     VALUES (?, ?, ?, ?)`,
  );

  const summary: LegacyImportSummary = { databases: [], registeredWorktrees: 0 };
  for (const dbPath of candidates) {
    let rows: WorktreeRow[];
    try {
      rows = readWorktrees(dbPath);
    } catch {
      // A corrupt or foreign file is skipped rather than breaking the sync.
      continue;
    }
    let added = 0;
    for (const row of rows) {
      if (!inside(row.cwd)) continue;
      const result = insert.run(
        resolve(row.cwd),
        row.session_dir,
        row.last_branch,
        row.last_seen_at,
      );
      added += Number(result.changes);
    }
    if (added > 0) {
      summary.databases.push(dbPath);
      summary.registeredWorktrees += added;
    }
  }

  return summary.registeredWorktrees > 0 ? summary : null;
}
