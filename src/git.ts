import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { resolveDbPath } from "./paths.ts";
import type { GitCommitRecord, ProjectLocation } from "./types.ts";

function runGit(cwd: string, args: string[], timeoutMs = 5000): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export function resolveProjectLocation(cwd: string): ProjectLocation {
  const resolvedCwd = resolve(cwd);
  const commonDirRaw = runGit(resolvedCwd, ["rev-parse", "--git-common-dir"]);

  if (!commonDirRaw) {
    return {
      cwd: resolvedCwd,
      isGitRepo: false,
      gitCommonDir: null,
      gitTopLevel: null,
      gitBranch: null,
      dbPath: resolveDbPath(resolvedCwd, null),
      worktreeCwds: [resolvedCwd],
    };
  }

  const gitCommonDir = resolve(resolvedCwd, commonDirRaw.trim());
  const topLevelRaw = runGit(resolvedCwd, ["rev-parse", "--show-toplevel"]);
  const gitTopLevel = topLevelRaw ? resolve(resolvedCwd, topLevelRaw.trim()) : null;

  const branch = readCurrentBranch(resolvedCwd);

  const worktreeSet = new Set<string>();
  worktreeSet.add(resolvedCwd);
  if (gitTopLevel) {
    worktreeSet.add(gitTopLevel);
  }

  const porcelain = runGit(resolvedCwd, ["worktree", "list", "--porcelain"]);
  if (porcelain) {
    for (const line of porcelain.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) {
          worktreeSet.add(resolve(wtPath));
        }
      }
    }
  }

  return {
    cwd: resolvedCwd,
    isGitRepo: true,
    gitCommonDir,
    gitTopLevel,
    gitBranch: branch,
    dbPath: resolveDbPath(resolvedCwd, gitCommonDir),
    worktreeCwds: Array.from(worktreeSet),
  };
}

/** Current branch name, or `detached@<short-sha>`. One git call on the fast path. */
export function readCurrentBranch(cwd: string): string | null {
  const branchRaw = runGit(cwd, ["symbolic-ref", "--short", "HEAD"]);
  if (branchRaw) return branchRaw.trim() || null;

  const detachedRaw = runGit(cwd, ["rev-parse", "--short", "HEAD"]);
  return detachedRaw ? `detached@${detachedRaw.trim()}` : null;
}

export function getGitRefsFingerprint(cwd: string): string | null {
  const refs = runGit(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/heads",
    "refs/tags",
  ]);
  const head = runGit(cwd, ["rev-parse", "HEAD"]);
  if (refs === null && head === null) {
    return null;
  }
  const combined = `${(head ?? "").trim()}\n${refs ?? ""}`;
  return createHash("sha256").update(combined).digest("hex");
}

const RECORD_SEP = "\x1e";
const FIELD_SEP = "\x1f";

export function readGitCommits(cwd: string, maxCommits = 1000): GitCommitRecord[] {
  const format = [
    "%H",
    "%h",
    "%aI",
    "%an",
    "%D",
    "%s",
    "%b",
  ].join(FIELD_SEP);

  const output = runGit(
    cwd,
    [
      "log",
      "--all",
      `--max-count=${Math.max(1, maxCommits)}`,
      "--name-only",
      `--format=${RECORD_SEP}${format}${FIELD_SEP}`,
    ],
    10000,
  );

  if (!output) {
    return [];
  }

  const commits: GitCommitRecord[] = [];
  const rawRecords = output.split(RECORD_SEP);

  for (const raw of rawRecords) {
    if (!raw.trim()) continue;
    const parts = raw.split(FIELD_SEP);
    if (parts.length < 7) continue;

    const sha = parts[0].trim();
    if (!sha) continue;
    const shortSha = parts[1].trim() || sha.slice(0, 7);
    // %aI carries the committer's UTC offset, which does not compare against the
    // `...Z` timestamps Pi writes. Normalise to UTC so date filters and ordering
    // stay chronological.
    const rawTimestamp = parts[2].trim();
    const timestamp = Number.isNaN(Date.parse(rawTimestamp))
      ? rawTimestamp
      : new Date(rawTimestamp).toISOString();
    const author = parts[3].trim();
    const refs = parts[4].trim();
    const subject = parts[5].trim();
    const body = parts[6].trim();
    const filesPart = parts.slice(7).join(FIELD_SEP);

    const files = filesPart
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    commits.push({
      sha,
      shortSha,
      timestamp,
      author,
      refs,
      subject,
      body,
      files: Array.from(new Set(files)),
    });
  }

  return commits;
}
