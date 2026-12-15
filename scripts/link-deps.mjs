import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir =
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const installRoot =
  process.env.PI_MANAGED_INSTALL_ROOT ?? join(agentDir, "install");
const versionFile = join(installRoot, "current-version");
const manifest = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
);

const hostProvided = Object.keys(manifest.peerDependencies ?? {});
const optionalDevTypes = ["@types/node"];
const shadowed = [];

function linkDependency(target, dependency) {
  const link = join(packageDir, "node_modules", dependency);
  mkdirSync(dirname(link), { recursive: true });
  let stat;
  try {
    stat = lstatSync(link);
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
  }
  if (stat) {
    if (!stat.isSymbolicLink()) {
      if (hostProvided.includes(dependency)) shadowed.push(dependency);
      return;
    }
    unlinkSync(link);
  }
  symlinkSync(target, link, "dir");
}

if (!existsSync(versionFile)) {
  const scratch = join(packageDir, ".host-deps");
  console.warn(
    `link-deps: no Pi install under ${installRoot}; fetching host packages from registry.`,
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      scratch,
      "--no-audit",
      "--no-fund",
      ...hostProvided,
    ],
    { stdio: "inherit" },
  );
  for (const dependency of hostProvided) {
    const target = join(scratch, "node_modules", dependency);
    if (!existsSync(target)) {
      throw new Error(`npm did not install ${dependency}: ${target}`);
    }
    linkDependency(target, dependency);
  }
} else {
  const version = readFileSync(versionFile, "utf8").trim();
  const releaseModules = join(installRoot, "releases", version, "node_modules");
  for (const dependency of hostProvided) {
    const target = join(releaseModules, dependency);
    if (!existsSync(target)) {
      throw new Error(`Pi ${version} does not provide ${dependency}: ${target}`);
    }
    linkDependency(target, dependency);
  }
  for (const dependency of optionalDevTypes) {
    const target = join(releaseModules, dependency);
    if (existsSync(target)) {
      linkDependency(target, dependency);
    }
  }
}

if (shadowed.length) {
  console.warn(
    `link-deps: ${shadowed.join(", ")} ${shadowed.length === 1 ? "is" : "are"} a real directory; tests will use that copy instead of Pi's install.`,
  );
}
