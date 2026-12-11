import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const DB_DIR = ".pi";
const DB_FILE = "old-school-memory.sqlite";

/**
 * Matches Pi's `getDefaultSessionDirPath` encoding in `@earendil-works/pi-coding-agent`:
 *   `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
 */
export function encodePiSessionDirName(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function getPiSessionDir(cwd: string, agentDir?: string): string {
  const baseAgentDir = resolve(agentDir ?? join(homedir(), ".pi", "agent"));
  return join(baseAgentDir, "sessions", encodePiSessionDirName(cwd));
}

export function resolveDbPath(cwd: string, gitCommonDir: string | null): string {
  if (gitCommonDir) {
    return join(resolve(gitCommonDir), "pi-old-school-memory", "memory.sqlite");
  }
  return nonGitDbPath(resolve(cwd));
}

function nonGitStopDirs(): Set<string> {
  const dirs = new Set<string>();
  for (const base of [homedir(), tmpdir()]) {
    const resolved = resolve(base);
    dirs.add(resolved);
    try {
      dirs.add(realpathSync(resolved));
    } catch {
      // Unresolvable base dir is already covered by resolve(base).
    }
  }
  return dirs;
}

/**
 * Outside a git repository the database is anchored to a project directory. Pick
 * the nearest ancestor that already holds one, so starting Pi from a
 * subdirectory reuses the project database instead of creating a second,
 * disconnected index. Stops before `$HOME` and `os.tmpdir()` so a project never
 * adopts a database belonging to the home or shared temp directory.
 */
function nonGitDbPath(startDir: string): string {
  const stopDirs = nonGitStopDirs();
  let dir = startDir;
  for (;;) {
    if (stopDirs.has(dir)) break;
    const candidate = join(dir, DB_DIR, DB_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(startDir, DB_DIR, DB_FILE);
}

/**
 * A directory that is not a repository today may become one tomorrow, and the
 * fallback database would then land in `git add -A`. Keep it out of the index
 * from the moment it exists rather than relying on the user to remember.
 */
export function ensureDatabaseIgnored(dbPath: string): void {
  const dir = dirname(dbPath);
  // Started in $HOME, the database lands in ~/.pi, which is Pi's own config
  // directory and not a project; leave its ignore rules to its owner.
  if (resolve(dir) === resolve(homedir(), DB_DIR)) return;

  const ignorePath = join(dir, ".gitignore");
  const explicitEntry = basename(dbPath);

  try {
    mkdirSync(dir, { recursive: true });
    // Only patterns that also match the WAL mode `-wal` and `-shm` sidecars count;
    // a bare `*.sqlite` or the plain file name leaves them visible to git.
    const covered = new Set([`${explicitEntry}*`, "*.sqlite*", "*"]);

    if (existsSync(ignorePath)) {
      const content = readFileSync(ignorePath, "utf8");
      const alreadyIgnored = content
        .split(/\r?\n/)
        .some((line) => covered.has(line.trim()));
      if (alreadyIgnored) return;
      appendFileSync(
        ignorePath,
        `${content.endsWith("\n") ? "" : "\n"}${explicitEntry}*\n`,
      );
      return;
    }

    writeFileSync(ignorePath, `${explicitEntry}*\n`);
  } catch {
    // Ignoring the database is a convenience, never a failure condition.
  }
}
