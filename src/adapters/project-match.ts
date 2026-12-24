import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { ProjectLocation } from "../types.ts";

export function safeRealpath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrSubpath(path: string, root: string): boolean {
  if (path === root) return true;
  if (root === "/") return path.startsWith("/");
  return path.startsWith(`${root}${sep}`);
}

function resolveGitCommonDirFromGitDir(gitDir: string): string {
  try {
    const commondir = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (commondir) return resolve(gitDir, commondir);
  } catch {
    // Main repositories have no commondir file.
  }
  return gitDir;
}

function gitCommonDirAt(dir: string): string | null {
  const dotGit = join(dir, ".git");
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    return resolveGitCommonDirFromGitDir(dotGit);
  }
  if (st.isFile()) {
    try {
      const content = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) return null;
      const gitDir = resolve(dir, match[1]!.trim());
      return resolveGitCommonDirFromGitDir(gitDir);
    } catch {
      return null;
    }
  }
  return null;
}

/** Walk ancestors using filesystem inspection only (no git subprocess). */
export function resolveNearestGitCommonDir(dirPath: string): string | null {
  let start = resolve(dirPath);
  try {
    if (!statSync(start).isDirectory()) start = dirname(start);
  } catch {
    // Missing paths are still matched upward from the requested directory.
  }
  let dir = start;
  for (;;) {
    const commonDir = gitCommonDirAt(dir);
    if (commonDir) return commonDir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function doesPathBelongToProject(
  candidatePath: string,
  location: ProjectLocation,
): boolean {
  const normalizedCandidate = safeRealpath(candidatePath);
  if (/(^|\/)\.raft\/agents(\/|$)/.test(normalizedCandidate)) return false;

  if (location.isGitRepo && location.gitCommonDir) {
    const candidateCommon = resolveNearestGitCommonDir(normalizedCandidate);
    return (
      candidateCommon !== null &&
      safeRealpath(candidateCommon) === safeRealpath(location.gitCommonDir)
    );
  }

  const locationRoot = safeRealpath(location.cwd);
  if (normalizedCandidate === locationRoot) return true;
  const home = safeRealpath(homedir());
  if (locationRoot === home) return false;
  if (!isSameOrSubpath(normalizedCandidate, locationRoot)) return false;
  // A nested child repository inside a plain directory belongs to that child,
  // not to the enclosing non-git directory.
  return resolveNearestGitCommonDir(normalizedCandidate) === null;
}
