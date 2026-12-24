import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildL0PromptContext } from "../src/context.ts";
import { openMemoryDb, upsertFtsDocWithDb } from "../src/db.ts";
import { registerMemoryExtension } from "../src/extension.ts";
import { readGitCommits, resolveProjectLocation } from "../src/git.ts";
import { getPiSessionDir } from "../src/paths.ts";
import {
  computeNoteStaleness,
  searchMemory,
} from "../src/queries.ts";
import { syncProjectMemory } from "../src/sync.ts";

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      ...extraEnv,
    },
  }).trim();
}

function initRepo(cwd: string, branch = "main"): void {
  mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-q", "-b", branch]);
  writeFileSync(join(cwd, "base.txt"), "base\n");
  git(cwd, ["add", "base.txt"]);
  git(cwd, ["commit", "-q", "-m", "base commit"], {
    GIT_AUTHOR_DATE: "2026-12-10T09:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T09:00:00Z",
  });
}

function commitFile(
  cwd: string,
  file: string,
  content: string,
  message: string,
  date: string,
): string {
  const full = join(cwd, file);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  return git(cwd, ["rev-parse", "HEAD"]);
}

function writeSession(
  cwd: string,
  agentDir: string,
  id: string,
  text: string,
): void {
  const dir = getPiSessionDir(cwd, agentDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `2026-12-12_${id}.jsonl`),
    [
      { type: "session", id, timestamp: "2026-12-12T08:00:00.000Z", cwd },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-12T08:01:00.000Z",
        message: { role: "user", content: [{ type: "text", text }] },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
}

test("porcelain -z keeps worktree paths with spaces and distinguishes detached/bare null", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-porcelain-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "repo main");
  initRepo(main);
  const spaced = join(root, "wt with space");
  git(main, ["worktree", "add", "-q", "-b", "exp/space", spaced]);
  const detached = join(root, "wt detached");
  git(main, ["worktree", "add", "-q", "--detach", detached, "HEAD"]);

  const loc = resolveProjectLocation(main);
  assert.equal(loc.isGitRepo, true);
  assert.equal(loc.gitBranch, "main");
  assert.equal(loc.worktreeBranches.get(resolve(main)), "main");
  assert.equal(loc.worktreeBranches.get(resolve(spaced)), "exp/space");
  assert.equal(loc.worktreeBranches.get(resolve(detached)), null);
  assert.ok(loc.worktreeBranches.has(resolve(detached)));
  const cwds = loc.worktreeCwds.map((p) => resolve(p));
  assert.ok(cwds.includes(resolve(spaced)));
  assert.ok(cwds.includes(resolve(detached)));

  const bare = join(root, "bare repo.git");
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare"]);
  const bareLoc = resolveProjectLocation(bare);
  assert.equal(bareLoc.isGitRepo, true);
  assert.equal(bareLoc.gitBranch, null);
  assert.equal(bareLoc.worktreeBranches.get(resolve(bare)), null);
});

test("sync populates non-current worktree branches, preserves extra dir metadata, and updates detached state", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-wtbranch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "repo");
  const agentDir = join(root, "agent");
  initRepo(main);
  const wt = join(root, "wt with space");
  git(main, ["worktree", "add", "-q", "-b", "exp/linked", wt]);
  const detached = join(root, "detached-wt");
  git(main, ["worktree", "add", "-q", "--detach", detached, "HEAD"]);

  writeSession(main, agentDir, "main-sess", "MAIN_SESSION");
  writeSession(wt, agentDir, "linked-sess", "LINKED_SESSION");
  writeSession(detached, agentDir, "detached-sess", "DETACHED_SESSION");

  const first = syncProjectMemory({ cwd: main, agentDir, syncGit: false });
  const db = openMemoryDb(first.location.dbPath);
  t.after(() => db.close());
  const worktreeRow = (cwd: string) =>
    db
      .prepare("SELECT last_branch FROM worktrees WHERE cwd = ?")
      .get(resolve(cwd)) as { last_branch: string | null } | undefined;
  assert.equal(worktreeRow(main)?.last_branch, "main");
  assert.equal(worktreeRow(wt)?.last_branch, "exp/linked");
  assert.equal(worktreeRow(detached)?.last_branch, null);
  const sessionRow = (id: string) =>
    db
      .prepare("SELECT git_branch FROM sessions WHERE session_id = ?")
      .get(id) as { git_branch: string | null };
  assert.equal(sessionRow("main-sess").git_branch, "main");
  assert.equal(sessionRow("linked-sess").git_branch, "exp/linked");
  assert.equal(sessionRow("detached-sess").git_branch, null);

  // An extra session dir for an unknown cwd must not wipe its known branch.
  const unknownDir = join(root, "unknown worktree");
  const customSessionDir = join(root, "custom sessions");
  mkdirSync(unknownDir, { recursive: true });
  mkdirSync(customSessionDir, { recursive: true });
  db.prepare(
    "INSERT INTO worktrees (cwd, session_dir, last_branch, last_seen_at) VALUES (?, ?, ?, ?)",
  ).run(resolve(unknownDir), join(root, "old sessions"), "keep-branch", "2026-12-01T00:00:00Z");
  syncProjectMemory({
    cwd: main,
    agentDir,
    syncGit: false,
    extraSessionDirs: [
      { cwd: unknownDir, sessionDir: customSessionDir },
      { cwd: wt, sessionDir: getPiSessionDir(wt, agentDir) },
    ],
  });
  assert.equal(worktreeRow(unknownDir)?.last_branch, "keep-branch");
  assert.equal(worktreeRow(wt)?.last_branch, "exp/linked");

  // Branch switch and detach in a non-current worktree are reflected on sync.
  git(wt, ["checkout", "-q", "-b", "exp/switched"]);
  writeSession(wt, agentDir, "linked-sess-2", "LINKED_SESSION_SWITCHED");
  syncProjectMemory({ cwd: main, agentDir, syncGit: false });
  assert.equal(worktreeRow(wt)?.last_branch, "exp/switched");
  assert.equal(sessionRow("linked-sess").git_branch, "exp/linked");
  assert.equal(sessionRow("linked-sess-2").git_branch, "exp/switched");

  git(wt, ["checkout", "-q", "--detach", "HEAD"]);
  writeSession(wt, agentDir, "linked-sess-3", "LINKED_SESSION_DETACHED");
  syncProjectMemory({ cwd: main, agentDir, syncGit: false });
  assert.equal(worktreeRow(wt)?.last_branch, null);
  assert.equal(sessionRow("linked-sess-3").git_branch, null);

  // Removing a worktree keeps its DB registration and indexed logs.
  git(main, ["worktree", "remove", wt]);
  const afterRemove = syncProjectMemory({ cwd: main, agentDir, syncGit: false });
  assert.ok(worktreeRow(wt), "deleted worktree row must remain while logs remain");
  assert.equal(afterRemove.stats.totalSessions, 5);
  const sessions = db
    .prepare("SELECT session_id FROM sessions ORDER BY session_id")
    .all() as Array<{ session_id: string }>;
  assert.ok(sessions.some((row) => row.session_id === "linked-sess-3"));
});

test("extension rediscovers added/removed worktrees mid-session and never keeps stale detached branch", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-ext-wt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "proj");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  initRepo(cwd);

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const appended: Array<{ data: { gitBranch: string | null } }> = [];
  registerMemoryExtension(
    {
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => handlers.set(event, handler),
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (_type: string, data: { gitBranch: string | null }) => appended.push({ data }),
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const ctx = {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "ext-s",
      getLeafId: () => "leaf",
      getSessionDir: () => getPiSessionDir(cwd, agentDir),
    },
  };
  const listPayload = async () => {
    const result = await tools.get("memory_list_sessions")!.execute(
      "id",
      {},
      undefined,
      undefined,
      ctx,
    );
    return JSON.parse(result.content[0]!.text) as {
      dbPath: string;
      count: number;
      sessions: Array<{ sessionId: string; gitBranch: string | null }>;
    };
  };

  handlers.get("session_start")!({}, ctx);
  const initial = await listPayload();

  const wt = join(root, "wt mid session");
  git(cwd, ["worktree", "add", "-q", "-b", "exp/mid", wt]);
  writeSession(wt, agentDir, "mid-sess", "MID_WORKTREE_SESSION");
  const withWt = await listPayload();
  assert.equal(withWt.dbPath, initial.dbPath);
  const mid = withWt.sessions.find((s) => s.sessionId === "mid-sess");
  assert.ok(mid, "new worktree session must be discovered mid-session");
  assert.equal(mid.gitBranch, "exp/mid");

  git(cwd, ["worktree", "remove", wt]);
  const afterRemove = await listPayload();
  assert.equal(afterRemove.dbPath, initial.dbPath);
  assert.ok(
    afterRemove.sessions.some((s) => s.sessionId === "mid-sess"),
    "removed worktree logs stay indexed",
  );

  // Detached HEAD in the current worktree must not fall back to the cached branch.
  await tools.get("memory_pin")!.execute("p1", { text: "BRANCH_BEFORE" }, undefined, undefined, ctx);
  assert.equal(appended.at(-1)!.data.gitBranch, "main");
  git(cwd, ["checkout", "-q", "--detach", "HEAD"]);
  await tools.get("memory_pin")!.execute("p2", { text: "BRANCH_DETACHED" }, undefined, undefined, ctx);
  assert.equal(appended.at(-1)!.data.gitBranch, null);
  git(cwd, ["checkout", "-q", "-b", "exp/back"]);
  await tools.get("memory_pin")!.execute("p3", { text: "BRANCH_BACK" }, undefined, undefined, ctx);
  assert.equal(appended.at(-1)!.data.gitBranch, "exp/back");
});

test("note staleness uses later of note/anchor time, normalizes roots safely, and matches search/L0", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-staleness-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const sibling = join(root, "repo-2");
  const agentDir = join(root, "agent");
  initRepo(repo);
  mkdirSync(join(sibling, "src"), { recursive: true });

  const sha1 = commitFile(
    repo,
    "src/a.ts",
    "export const v = 1;\n",
    "anchor edit",
    "2026-12-10T10:00:00Z",
  );
  const sha2 = commitFile(
    repo,
    "src/a.ts",
    "export const v = 2;\n",
    "same day later edit",
    "2026-12-10T10:05:00Z",
  );
  const firstSync = syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
  const db = openMemoryDb(firstSync.location.dbPath);
  t.after(() => db.close());

  const absA = join(repo, "src/a.ts");
  // Note at 11:00 anchored to the earlier 10:00 commit: the 10:05 edit predates it.
  assert.equal(
    computeNoteStaleness(db, {
      timestamp: "2026-12-10T11:00:00Z",
      commitSha: sha1,
      files: [absA],
    }),
    null,
  );
  // A note written before the 10:05 edit is stale.
  const early = computeNoteStaleness(db, {
    timestamp: "2026-12-10T10:01:00Z",
    commitSha: sha1,
    files: ["src/a.ts"],
  });
  assert.deepEqual(early, {
    commitsSince: 1,
    changedFiles: ["src/a.ts"],
    latestCommitSha: sha2,
  });
  // Anchor time normalized when written with a non-Z offset.
  assert.equal(
    computeNoteStaleness(db, {
      timestamp: "2026-12-10T10:30:00Z",
      commitSha: sha1,
      files: [absA],
    }),
    null,
  );

  const sha3 = commitFile(
    repo,
    "src/a.ts",
    "export const v = 3;\n",
    "post note edit",
    "2026-12-10T11:05:00Z",
  );
  syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
  const staleAbs = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: sha1,
    files: [absA],
  });
  const staleRel = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: sha1,
    files: ["src/a.ts"],
  });
  assert.deepEqual(staleAbs, staleRel);
  assert.deepEqual(staleAbs, {
    commitsSince: 1,
    changedFiles: ["src/a.ts"],
    latestCommitSha: sha3,
  });

  // A sibling-prefix path (/repo-2) must not be stripped by the /repo root.
  assert.equal(
    computeNoteStaleness(db, {
      timestamp: "2026-12-10T11:00:00Z",
      commitSha: sha1,
      files: [join(sibling, "src/a.ts")],
    }),
    null,
  );

  // Missing anchor commit falls back to the note timestamp.
  assert.deepEqual(
    computeNoteStaleness(db, {
      timestamp: "2026-12-10T11:01:00Z",
      commitSha: "f".repeat(40),
      files: ["src/a.ts"],
    }),
    {
      commitsSince: 1,
      changedFiles: ["src/a.ts"],
      latestCommitSha: sha3,
    },
  );

  // A sync launched from a nested cwd registers it, but it must not become the
  // repo root for absolute-path normalization.
  mkdirSync(join(repo, "sub"), { recursive: true });
  const nestedSync = syncProjectMemory({
    cwd: join(repo, "sub"),
    agentDir,
    syncGit: true,
  });
  assert.notEqual(nestedSync.location.dbPath, undefined);
  const shaSrc = commitFile(
    repo,
    "src/a.ts",
    "export const v = 4;\n",
    "post note src edit",
    "2026-12-10T11:06:00Z",
  );
  const shaSub = commitFile(
    repo,
    "sub/src/a.ts",
    "export const sub = 1;\n",
    "post note sub edit",
    "2026-12-10T11:07:00Z",
  );
  syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
  const nestedStale = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: sha1,
    files: [join(repo, "sub", "src/a.ts")],
  });
  assert.deepEqual(nestedStale, {
    commitsSince: 1,
    changedFiles: ["sub/src/a.ts"],
    latestCommitSha: shaSub,
  });
  assert.equal(shaSrc.length, 40);

  // Search and L0 both receive the normalized relative file, while milestone
  // files_json retains the original L2 note path.
  const rawAbs = join(repo, "src/a.ts");
  const noteId = "staleness-abs-note";
  db.prepare(
    `INSERT INTO milestones
       (milestone_id, kind, timestamp, session_id, entry_id, git_branch, commit_sha, title, summary, files_json, status, supersedes_id)
     VALUES (?, 'decision', ?, NULL, NULL, 'main', ?, ?, ?, ?, 'active', NULL)`,
  ).run(
    noteId,
    "2026-12-10T11:00:00Z",
    sha1,
    "[decision] ABS_PATH_NOTE",
    "ABS_PATH_NOTE",
    JSON.stringify([rawAbs]),
  );
  upsertFtsDocWithDb(db, {
    docId: `milestone:${noteId}`,
    scope: "note",
    sessionId: "",
    entryId: "",
    seq: null,
    role: "decision",
    gitBranch: "main",
    timestamp: "2026-12-10T11:00:00Z",
    isActiveBranch: true,
    filesJson: JSON.stringify([rawAbs]),
    title: "[decision] ABS_PATH_NOTE",
    body: "ABS_PATH_NOTE",
    status: "active",
  });
  const hits = searchMemory(db, { query: "ABS_PATH_NOTE", scope: "note" });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0]!.staleness?.changedFiles, ["src/a.ts"]);
  assert.ok(hits[0]!.staleness!.commitsSince >= 1);
  const l0 = buildL0PromptContext(db, nestedSync.location);
  assert.match(l0, /ABS_PATH_NOTE \[stale: \d+ commit\(s\) modified src\/a\.ts/);
  const rawFiles = db
    .prepare("SELECT files_json FROM milestones WHERE milestone_id = ?")
    .get(noteId) as { files_json: string };
  assert.equal(rawFiles.files_json, JSON.stringify([rawAbs]));
});

test("readGitCommits includes merge first-parent changed files without dropping side-branch history or duplicating SHAs", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-merge-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "feature"]);
  const featureSha = commitFile(
    repo,
    "feature.ts",
    "export const feature = true;\n",
    "feature side change",
    "2026-12-10T10:00:00Z",
  );
  git(repo, ["checkout", "-q", "main"]);
  const mainSha = commitFile(
    repo,
    "main.ts",
    "export const main = true;\n",
    "main side change",
    "2026-12-10T10:05:00Z",
  );
  git(repo, ["merge", "--no-ff", "-q", "feature", "-m", "merge feature branch"], {
    GIT_AUTHOR_DATE: "2026-12-10T10:10:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T10:10:00Z",
  });
  const mergeSha = git(repo, ["rev-parse", "HEAD"]);

  const commits = readGitCommits(repo, 100);
  assert.ok(commits, "readGitCommits should succeed");
  const shas = commits.map((c) => c.sha);
  assert.equal(new Set(shas).size, shas.length, "no duplicate SHAs");
  assert.ok(shas.includes(featureSha), "side-branch commit kept");
  assert.ok(shas.includes(mainSha));
  const merges = commits.filter((c) => c.sha === mergeSha);
  assert.equal(merges.length, 1, "merge commit must appear once");
  assert.ok(
    merges[0]!.files.includes("feature.ts"),
    `merge relative to first parent should include feature.ts: ${merges[0]!.files.join(",")}`,
  );
});

test("extension cache refresh preserves deleted worktree branch and bare repo null branch", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-cache-refresh-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  initRepo(repo);
  const wt = join(root, "wt-still-registered");
  git(repo, ["worktree", "add", "-q", "-b", "exp/keep", wt]);

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  registerMemoryExtension(
    {
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => handlers.set(event, handler),
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const ctx = {
    cwd: repo,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "cache-s",
      getLeafId: () => "leaf",
      getSessionDir: () => getPiSessionDir(repo, agentDir),
    },
  };
  const listPayload = async () => {
    const result = await tools.get("memory_list_sessions")!.execute("id", {}, undefined, undefined, ctx);
    return JSON.parse(result.content[0]!.text) as { dbPath: string };
  };
  handlers.get("session_start")!({}, ctx);
  await listPayload();

  // Delete the worktree directory without `git worktree prune`; the cache
  // refresh must skip it and preserve its last known branch.
  rmSync(wt, { recursive: true, force: true });
  await listPayload();
  await listPayload();
  const db = openMemoryDb(join(repo, ".git", "pi-old-school-memory", "memory.sqlite"));
  t.after(() => db.close());
  const wtRow = db
    .prepare("SELECT last_branch FROM worktrees WHERE cwd = ?")
    .get(resolve(wt)) as { last_branch: string | null } | undefined;
  assert.equal(wtRow?.last_branch, "exp/keep");

  // Bare repo has no .git path; cached refresh must keep its explicit null branch.
  const bare = join(root, "bare.git");
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare"]);
  const bareAppends: Array<{ data: { gitBranch: string | null } }> = [];
  const bareTools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  const bareHandlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  registerMemoryExtension(
    {
      on: (event: string, handler: (e: unknown, c: unknown) => unknown) => bareHandlers.set(event, handler),
      registerTool: (tool: { name: string }) => bareTools.set(tool.name, tool as never),
      registerCommand: () => {},
      appendEntry: (_type: string, data: { gitBranch: string | null }) => bareAppends.push({ data }),
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const bareCtx = {
    cwd: bare,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => "bare-s",
      getLeafId: () => "leaf",
      getSessionDir: () => getPiSessionDir(bare, agentDir),
    },
  };
  const barePayload = async () => {
    const result = await bareTools.get("memory_list_sessions")!.execute("id", {}, undefined, undefined, bareCtx);
    return JSON.parse(result.content[0]!.text) as { dbPath: string };
  };
  bareHandlers.get("session_start")!({}, bareCtx);
  const bareInfo = await barePayload();
  await barePayload();
  await bareTools.get("memory_pin")!.execute("bp", { text: "BARE_BRANCH_CHECK" }, undefined, undefined, bareCtx);
  assert.equal(bareAppends.at(-1)!.data.gitBranch, null);
  const bareDb = openMemoryDb(bareInfo.dbPath);
  t.after(() => bareDb.close());
  const bareRow = bareDb
    .prepare("SELECT last_branch FROM worktrees WHERE cwd = ?")
    .get(resolve(bare)) as { last_branch: string | null } | undefined;
  assert.equal(bareRow?.last_branch, null);
});

test("staleness keeps real nested worktrees, drops ordinary nested cwd, keeps simulated roots, and resolves symlinks", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-nested-roots-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const agentDir = join(root, "agent");
  initRepo(repo);
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(join(repo, ".worktrees"), { recursive: true });
  const nestedWt = join(repo, ".worktrees", "feature");
  git(repo, ["worktree", "add", "-q", "-b", "exp/feature", nestedWt]);
  // Sync from an ordinary nested cwd so worktrees includes a non-.git subdir.
  syncProjectMemory({ cwd: join(repo, "sub"), agentDir, syncGit: false });
  syncProjectMemory({ cwd: repo, agentDir, syncGit: false });

  const srcSha = commitFile(repo, "src/a.ts", "a\n", "post note a", "2026-12-10T11:05:00Z");
  const subSha = commitFile(repo, "sub/src/a.ts", "sub\n", "post note sub", "2026-12-10T11:06:00Z");
  const simSha = commitFile(repo, "src/z.ts", "z\n", "post note z", "2026-12-10T11:07:00Z");
  const syncRes = syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
  const db = openMemoryDb(syncRes.location.dbPath);
  t.after(() => db.close());

  // Simulated registered nested root (does not exist on disk) must be retained.
  const simulatedRoot = join(repo, ".worktrees", "simulated");
  db.prepare(
    "INSERT INTO worktrees (cwd, session_dir, last_branch, last_seen_at) VALUES (?, ?, ?, ?)",
  ).run(simulatedRoot, join(root, "sim sessions"), "main", "2026-12-01T00:00:00Z");

  const staleNested = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: null,
    files: [join(nestedWt, "src/a.ts")],
  });
  assert.deepEqual(staleNested, {
    commitsSince: 1,
    changedFiles: ["src/a.ts"],
    latestCommitSha: srcSha,
  });

  // Ordinary nested subdirectory /repo/sub is not a root: normalize from /repo.
  const staleSub = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: null,
    files: [join(repo, "sub", "src/a.ts")],
  });
  assert.deepEqual(staleSub, {
    commitsSince: 1,
    changedFiles: ["sub/src/a.ts"],
    latestCommitSha: subSha,
  });

  const staleSimulated = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: null,
    files: [join(simulatedRoot, "src/z.ts")],
  });
  assert.deepEqual(staleSimulated, {
    commitsSince: 1,
    changedFiles: ["src/z.ts"],
    latestCommitSha: simSha,
  });

  // Symlink alias of the repository path resolves to the same relative file.
  const alias = join(root, "repo-alias");
  symlinkSync(repo, alias, "dir");
  const staleAlias = computeNoteStaleness(db, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: null,
    files: [join(alias, "src/a.ts")],
  });
  assert.deepEqual(staleAlias, staleNested);

  // Known root registered via a symlink path: physical alias still matches the
  // note path supplied through the real repository path.
  const realRepo2 = join(root, "real-repo-2");
  const linkRepo2 = join(root, "link-repo-2");
  mkdirSync(realRepo2, { recursive: true });
  symlinkSync(realRepo2, linkRepo2, "dir");
  const db2 = openMemoryDb(join(root, "symlink-roots.sqlite"));
  t.after(() => db2.close());
  db2.prepare(
    "INSERT INTO worktrees (cwd, session_dir, last_branch, last_seen_at) VALUES (?, ?, ?, ?)",
  ).run(linkRepo2, join(root, "s2"), "main", "2026-12-01T00:00:00Z");
  const symSha = "b".repeat(40);
  db2.prepare(
    `INSERT INTO git_commits (sha, short_sha, timestamp, author, refs, subject, body, files_json)
     VALUES (?, ?, ?, '', '', 'symlink edit', '', ?)`,
  ).run(symSha, symSha.slice(0, 7), "2026-12-10T11:05:00Z", JSON.stringify(["src/sym.ts"]));
  const staleSymRoot = computeNoteStaleness(db2, {
    timestamp: "2026-12-10T11:00:00Z",
    commitSha: null,
    files: [join(realRepo2, "src/sym.ts")],
  });
  assert.deepEqual(staleSymRoot, {
    commitsSince: 1,
    changedFiles: ["src/sym.ts"],
    latestCommitSha: symSha,
  });
});

function writeFakeGit(
  dir: string,
  realGitPath: string,
  logBehavior: "exec" | "fail" | "empty",
): string {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, "git");
  const escaped = realGitPath.replace(/'/g, "'\''");
  let body: string;
  if (logBehavior === "fail") {
    body = `#!/bin/sh\nif [ "$1" = "log" ]; then exit 128; fi\nexec '${escaped}' "$@"\n`;
  } else if (logBehavior === "empty") {
    body = `#!/bin/sh\nif [ "$1" = "log" ]; then exit 0; fi\nexec '${escaped}' "$@"\n`;
  } else {
    body = `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--diff-merges=first-parent" ]; then exit 129; fi; done\nexec '${escaped}' "$@"\n`;
  }
  writeFileSync(scriptPath, body);
  chmodSync(scriptPath, 0o755);
  return dir;
}

test("git log fallback distinguishes option failure, total failure, and successful empty output", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-gitfail-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const agentDir = join(root, "agent");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "feature"]);
  commitFile(repo, "feature.ts", "f\n", "feature", "2026-12-10T10:00:00Z");
  git(repo, ["checkout", "-q", "main"]);
  commitFile(repo, "main.ts", "m\n", "main", "2026-12-10T10:05:00Z");
  git(repo, ["merge", "--no-ff", "-q", "feature", "-m", "merge feature"], {
    GIT_AUTHOR_DATE: "2026-12-10T10:10:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T10:10:00Z",
  });
  const mergeSha = git(repo, ["rev-parse", "HEAD"]);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const originalPath = process.env.PATH ?? "";
  const withPath = (binDir: string) => {
    process.env.PATH = `${binDir}:${originalPath}`;
  };

  try {
    // Primary option fails; base log fallback succeeds.
    withPath(writeFakeGit(join(root, "fake-option"), realGit, "exec"));
    const fallbackCommits = readGitCommits(repo, 50);
    assert.ok(fallbackCommits);
    const fallbackMerge = fallbackCommits.find((c) => c.sha === mergeSha);
    assert.ok(fallbackMerge, "fallback log still returns the merge commit");

    // A successful command with empty output is [] rather than failure.
    withPath(writeFakeGit(join(root, "fake-empty"), realGit, "empty"));
    assert.deepEqual(readGitCommits(repo, 50), []);

    // Both primary and fallback fail: null, and sync preserves git rows/fingerprint.
    const first = syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
    const db = openMemoryDb(first.location.dbPath);
    t.after(() => db.close());
    const beforeCommits = db
      .prepare("SELECT sha, files_json FROM git_commits ORDER BY sha")
      .all() as Array<{ sha: string; files_json: string }>;
    const beforeGitMilestones = db
      .prepare("SELECT milestone_id, summary FROM milestones WHERE kind = 'git_commit' ORDER BY milestone_id")
      .all();
    const beforeGitFts = db
      .prepare("SELECT doc_id, body FROM fts_docs WHERE scope = 'git' ORDER BY doc_id")
      .all();
    const beforeFingerprint = (
      db.prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'").get() as
        | { value: string }
        | undefined
    )?.value;
    const newHead = commitFile(repo, "later.ts", "later\n", "later commit", "2026-12-10T10:20:00Z");

    withPath(writeFakeGit(join(root, "fake-fail"), realGit, "fail"));
    assert.equal(readGitCommits(repo, 50), null);
    const failSync = syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
    assert.equal(failSync.stats.gitCommitsSynced, 0);
    assert.deepEqual(
      db.prepare("SELECT sha, files_json FROM git_commits ORDER BY sha").all(),
      beforeCommits,
    );
    assert.deepEqual(
      db.prepare("SELECT milestone_id, summary FROM milestones WHERE kind = 'git_commit' ORDER BY milestone_id").all(),
      beforeGitMilestones,
    );
    assert.deepEqual(
      db.prepare("SELECT doc_id, body FROM fts_docs WHERE scope = 'git' ORDER BY doc_id").all(),
      beforeGitFts,
    );
    assert.equal(
      (db.prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'").get() as { value: string }).value,
      beforeFingerprint,
    );

    // Force with failed git log must also preserve existing git rows/fingerprint.
    const failForce = syncProjectMemory({ cwd: repo, agentDir, syncGit: true, force: true });
    assert.equal(failForce.stats.gitCommitsSynced, 0);
    assert.deepEqual(
      db.prepare("SELECT sha, files_json FROM git_commits ORDER BY sha").all(),
      beforeCommits,
    );
    assert.equal(
      (db.prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'").get() as { value: string }).value,
      beforeFingerprint,
    );

    // Restoring git lets the next sync retry automatically and index the commit.
    process.env.PATH = originalPath;
    const recovered = syncProjectMemory({ cwd: repo, agentDir, syncGit: true });
    assert.ok(recovered.stats.gitCommitsSynced >= 1);
    const shas = (
      db.prepare("SELECT sha FROM git_commits ORDER BY sha").all() as Array<{ sha: string }>
    ).map((row) => row.sha);
    assert.ok(shas.includes(newHead));
    const recoveredFingerprint = (
      db.prepare("SELECT value FROM meta WHERE key = 'git_refs_fingerprint'").get() as { value: string }
    ).value;
    assert.notEqual(recoveredFingerprint, beforeFingerprint);
  } finally {
    process.env.PATH = originalPath;
  }
});
