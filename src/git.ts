import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveDbPath } from "./paths.ts";
import type { GitCommitRecord, ProjectLocation } from "./types.ts";

function runGit(cwd: string, args: string[], timeoutMs = 5000): string | null {
  if (timeoutMs <= 0) return null;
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

interface ParsedWorktreePorcelain {
  paths: string[];
  branches: Map<string, string | null>;
}

function parseWorktreePorcelainBlocks(records: string[]): ParsedWorktreePorcelain {
  const paths: string[] = [];
  const branches = new Map<string, string | null>();

  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let explicitNull = false;

  const flush = (): void => {
    if (currentPath === null) return;
    const normalized = resolve(currentPath);
    paths.push(normalized);
    if (currentBranch !== null) {
      branches.set(normalized, currentBranch);
    } else if (explicitNull) {
      branches.set(normalized, null);
    }
    currentPath = null;
    currentBranch = null;
    explicitNull = false;
  };

  for (const record of records) {
    if (record === "") {
      flush();
      continue;
    }
    if (record.startsWith("worktree ")) {
      flush();
      // With -z the path is not C-quoted; keep spaces and special characters.
      currentPath = record.slice("worktree ".length);
      currentBranch = null;
      explicitNull = false;
    } else if (record.startsWith("branch ")) {
      const ref = record.slice("branch ".length);
      currentBranch = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : ref;
    } else if (record === "detached" || record === "bare") {
      currentBranch = null;
      explicitNull = true;
    }
  }
  flush();
  return { paths, branches };
}

function parseWorktreePorcelain(output: string): ParsedWorktreePorcelain {
  if (output.includes("\u0000")) {
    return parseWorktreePorcelainBlocks(output.split("\u0000"));
  }
  // Fallback for an older Git without `worktree list -z`.
  return parseWorktreePorcelainBlocks(output.split(/\r?\n/));
}

export function resolveProjectLocation(
  cwd: string,
  options?: { timeoutMs?: number },
): ProjectLocation {
  const resolvedCwd = resolve(cwd);
  const deadline =
    options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : null;
  const gitTimeout = (): number | undefined => {
    if (deadline === null) return undefined;
    const remaining = deadline - Date.now();
    return remaining <= 0 ? 0 : Math.max(1, remaining);
  };
  const commonDirRaw = runGit(
    resolvedCwd,
    ["rev-parse", "--git-common-dir"],
    gitTimeout(),
  );

  if (!commonDirRaw) {
    return {
      cwd: resolvedCwd,
      isGitRepo: false,
      gitCommonDir: null,
      gitTopLevel: null,
      gitBranch: null,
      dbPath: resolveDbPath(resolvedCwd, null),
      worktreeCwds: [resolvedCwd],
      worktreeBranches: new Map(),
    };
  }

  const gitCommonDir = resolve(resolvedCwd, commonDirRaw.trim());
  const topLevelRaw = runGit(
    resolvedCwd,
    ["rev-parse", "--show-toplevel"],
    gitTimeout(),
  );
  const gitTopLevel = topLevelRaw ? resolve(resolvedCwd, topLevelRaw.trim()) : null;

  const worktreeSet = new Set<string>();
  worktreeSet.add(resolvedCwd);
  if (gitTopLevel) {
    worktreeSet.add(gitTopLevel);
  }

  const porcelainZ = runGit(
    resolvedCwd,
    ["worktree", "list", "--porcelain", "-z"],
    gitTimeout(),
  );
  const porcelain =
    porcelainZ ??
    runGit(
      resolvedCwd,
      ["worktree", "list", "--porcelain"],
      gitTimeout(),
    );
  const parsed = porcelain
    ? parseWorktreePorcelain(porcelain)
    : { paths: [], branches: new Map<string, string | null>() };
  for (const wtPath of parsed.paths) {
    worktreeSet.add(wtPath);
  }

  const currentRoot = gitTopLevel ?? resolvedCwd;
  const currentBranch = parsed.branches.has(currentRoot)
    ? (parsed.branches.get(currentRoot) ?? null)
    : (() => {
        const raw = readCurrentBranch(resolvedCwd, gitTimeout());
        return raw && !raw.startsWith("detached@") ? raw : null;
      })();

  return {
    cwd: resolvedCwd,
    isGitRepo: true,
    gitCommonDir,
    gitTopLevel,
    gitBranch: currentBranch,
    dbPath: resolveDbPath(resolvedCwd, gitCommonDir),
    worktreeCwds: Array.from(worktreeSet),
    worktreeBranches: parsed.branches,
  };
}

function findGitDir(startCwd: string): string | null {
  let dir = resolve(startCwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    let st;
    try {
      st = statSync(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        try {
          const content = readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/i.exec(content);
          if (match) {
            return resolve(dir, match[1]!.trim());
          }
        } catch {
          return null;
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readCurrentBranch(cwd: string, timeoutMs?: number): string | null {
  if (!process.env.GIT_DIR) {
    const gitDir = findGitDir(cwd);
    if (gitDir) {
      try {
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        if (head.startsWith("ref: refs/heads/")) {
          const branch = head.slice("ref: refs/heads/".length).trim();
          if (branch) return branch;
        } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
          return `detached@${head.slice(0, 7)}`;
        }
      } catch {
      }
    }
  }

  const branchRaw = runGit(cwd, ["symbolic-ref", "--short", "HEAD"], timeoutMs);
  if (branchRaw) return branchRaw.trim() || null;

  const detachedRaw = runGit(cwd, ["rev-parse", "--short", "HEAD"], timeoutMs);
  return detachedRaw ? `detached@${detachedRaw.trim()}` : null;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

function resolveGitCommonDirFromGitDir(gitDir: string): string {
  try {
    const commondir = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (commondir) {
      return resolve(gitDir, commondir);
    }
  } catch {
    // Main repository has no commondir file; gitDir itself is the common dir.
  }
  return gitDir;
}

function readRefShaFromDir(dir: string, refName: string): string | null {
  try {
    const refVal = readFileSync(join(dir, refName), "utf8").trim();
    if (FULL_SHA_RE.test(refVal)) {
      return refVal.toLowerCase();
    }
  } catch {
    // Loose ref may be absent when packed
  }

  try {
    const packed = readFileSync(join(dir, "packed-refs"), "utf8");
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx < 40) continue;
      const sha = line.slice(0, spaceIdx);
      const name = line.slice(spaceIdx + 1).trim();
      if (name === refName && FULL_SHA_RE.test(sha)) {
        return sha.toLowerCase();
      }
    }
  } catch {
  }

  return null;
}

export function readHeadSha(cwd: string): string | null {
  if (!process.env.GIT_DIR) {
    const gitDir = findGitDir(cwd);
    if (!gitDir) return null;
    try {
      const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
      if (FULL_SHA_RE.test(head)) {
        return head.toLowerCase();
      }
      if (head.startsWith("ref:")) {
        const refName = head.slice("ref:".length).trim();
        if (refName) {
          const direct = readRefShaFromDir(gitDir, refName);
          if (direct) return direct;
          const commonDir = resolveGitCommonDirFromGitDir(gitDir);
          if (commonDir !== gitDir) {
            const fromCommon = readRefShaFromDir(commonDir, refName);
            if (fromCommon) return fromCommon;
          }
        }
      }
    } catch {
    }
  }

  const shaRaw = runGit(cwd, ["rev-parse", "HEAD"]);
  if (!shaRaw) return null;
  const sha = shaRaw.trim();
  return FULL_SHA_RE.test(sha) ? sha.toLowerCase() : null;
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

export function readGitCommits(
  cwd: string,
  maxCommits = 1000,
): GitCommitRecord[] | null {
  const format = [
    "%H",
    "%h",
    "%aI",
    "%an",
    "%D",
    "%s",
    "%b",
  ].join(FIELD_SEP);

  const baseLogArgs = [
    "log",
    "--all",
    `--max-count=${Math.max(1, maxCommits)}`,
    "--name-only",
    `--format=${RECORD_SEP}${format}${FIELD_SEP}`,
  ];
  const primary = runGit(
    cwd,
    [
      "log",
      "--all",
      "--diff-merges=first-parent",
      `--max-count=${Math.max(1, maxCommits)}`,
      "--name-only",
      `--format=${RECORD_SEP}${format}${FIELD_SEP}`,
    ],
    10000,
  );
  let output: string;
  if (primary !== null) {
    output = primary;
  } else {
    // Older Git may not understand --diff-merges=first-parent. Retry without
    // caching the failure; commits still keep --all traversal and unique SHAs.
    const fallback = runGit(cwd, baseLogArgs, 10000);
    if (fallback === null) return null;
    output = fallback;
  }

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


export interface WorkspaceStatusEntry {
  status: string;
  path: string;
  origPath?: string;
}

export type WorkspaceStatusSnapshot =
  | {
      available: true;
      cwd: string;
      branch: string | null;
      headSha: string | null;
      dirtyCount: number;
      entries: WorkspaceStatusEntry[];
      truncated: boolean;
      sampledAt: string;
    }
  | {
      available: false;
      cwd: string;
      reason: "not_git" | "timeout" | "error";
      sampledAt: string;
    };

const MAX_STATUS_BUFFER = 2 * 1024 * 1024;

function runGitStatus(
  cwd: string,
  args: string[],
  timeoutMs: number,
): { ok: true; stdout: string } | { ok: false; reason: "timeout" | "error" } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: MAX_STATUS_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { code?: string | number; killed?: boolean };
    if (e.code === "ETIMEDOUT" || e.killed === true) {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "error" };
  }
}

export function readWorkspaceStatus(
  cwd: string,
  options?: { timeoutMs?: number; maxFiles?: number },
): WorkspaceStatusSnapshot {
  const resolvedCwd = resolve(cwd);
  const timeoutMs = options?.timeoutMs ?? 1500;
  const maxFiles = Math.max(0, options?.maxFiles ?? 30);
  const sampledAt = new Date().toISOString();

  let inRepo = findGitDir(resolvedCwd) !== null;
  if (!inRepo) {
    const probe = runGitStatus(
      resolvedCwd,
      ["--no-optional-locks", "rev-parse", "--is-inside-work-tree"],
      timeoutMs,
    );
    if (!probe.ok) {
      if (probe.reason === "timeout") {
        return { available: false, cwd: resolvedCwd, reason: "timeout", sampledAt };
      }
      return { available: false, cwd: resolvedCwd, reason: "not_git", sampledAt };
    }
    inRepo = probe.stdout.trim() === "true";
  }
  if (!inRepo) {
    return { available: false, cwd: resolvedCwd, reason: "not_git", sampledAt };
  }

  const status = runGitStatus(
    resolvedCwd,
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
    ],
    timeoutMs,
  );
  if (!status.ok) {
    return { available: false, cwd: resolvedCwd, reason: status.reason, sampledAt };
  }

  const entries: WorkspaceStatusEntry[] = [];
  let dirtyCount = 0;
  const tokens = status.stdout.split("\u0000");
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i]!;
    if (!record) continue;
    const statusCode = record.slice(0, 2);
    const path = record.slice(3);
    const x = statusCode[0] ?? " ";
    const y = statusCode[1] ?? " ";
    let origPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        origPath = next;
        i++;
      }
    }
    dirtyCount++;
    if (entries.length < maxFiles) {
      entries.push(
        origPath !== undefined
          ? { status: statusCode, path, origPath }
          : { status: statusCode, path },
      );
    }
  }

  const rawBranch = readCurrentBranch(resolvedCwd);
  const branch =
    rawBranch && !rawBranch.startsWith("detached@") ? rawBranch : null;
  const headSha = readHeadSha(resolvedCwd);

  return {
    available: true,
    cwd: resolvedCwd,
    branch,
    headSha,
    dirtyCount,
    entries,
    truncated: dirtyCount > maxFiles,
    sampledAt,
  };
}
