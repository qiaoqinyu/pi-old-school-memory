import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Resolves the target project directory for cross-project memory access.
 *
 * A missing or blank value falls back to `fallbackCwd`. Leading `~` and `~/`
 * expand to the current user's home directory, relative paths resolve against
 * `fallbackCwd`, and the result must be an existing directory.
 */
export function resolveTargetProjectDir(
  projectDir: string | undefined,
  fallbackCwd: string,
): string {
  const raw = projectDir?.trim();
  if (!raw) return resolve(fallbackCwd);

  let expanded = raw;
  if (raw === "~") {
    expanded = homedir();
  } else if (raw.startsWith("~/")) {
    expanded = join(homedir(), raw.slice(2));
  }
  const resolved = isAbsolute(expanded)
    ? resolve(expanded)
    : resolve(fallbackCwd, expanded);

  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new Error(`project_dir does not exist: ${resolved}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`project_dir is not a directory: ${resolved}`);
  }
  return resolved;
}
