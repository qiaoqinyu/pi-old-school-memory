import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { registerMemoryExtension } from "../src/extension.ts";
import { getPiSessionDir } from "../src/paths.ts";
import { resolveTargetProjectDir } from "../src/project-dir.ts";
import { syncProjectMemory } from "../src/sync.ts";

const CLI = new URL("../bin/pi-old-school-memory.ts", import.meta.url).pathname;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "Tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
};

function line(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

function userMsg(id: string, text: string, ts: string) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...env, ...GIT_ENV },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(cwd: string, commitMessage: string): void {
  mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-q", "-b", "main"]);
  writeFileSync(join(cwd, "README.md"), "repo\n");
  git(cwd, ["add", "README.md"]);
  git(cwd, ["commit", "-q", "-m", commitMessage]);
}

function writeSession(
  cwd: string,
  agentDir: string,
  name: string,
  sessionId: string,
  text: string,
  ts: string,
) {
  const dir = getPiSessionDir(cwd, agentDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(
    file,
    line({ type: "session", id: sessionId, timestamp: ts, cwd }) +
      line(userMsg("u1", text, ts)),
  );
  return { dir, file };
}

function makeHarness(agentDir: string) {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const tools = new Map<string, any>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  registerMemoryExtension(
    {
      on: (event: string, handler: (event: any, ctx: any) => any) => {
        handlers.set(event, handler);
        return () => {};
      },
      registerTool: (tool: any) => {
        tools.set(tool.name, tool);
      },
      registerCommand: () => {},
      appendEntry: (customType: string, data: unknown) => {
        appended.push({ customType, data });
      },
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as never,
    { agentDir },
  );
  const call = async (
    name: string,
    params: Record<string, unknown>,
    ctx: any,
  ): Promise<{ payload: any; details: any }> => {
    const res = await tools.get(name)!.execute("tc", params, undefined, undefined, ctx);
    return { payload: JSON.parse(res.content[0].text), details: res.details ?? null };
  };
  return { handlers, tools, appended, call };
}

function makeCtx(cwd: string, sessionDir: string, sessionId: string) {
  return {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => "leaf-1",
      getSessionDir: () => sessionDir,
    },
  };
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-pdir-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  initRepo(repo, "feat: REPO_COMMIT_TOKEN");
  const repoSession = writeSession(
    repo,
    agentDir,
    "2026-12-17_repo-sess.jsonl",
    "repo-sess",
    "REPO_SESSION_TOKEN",
    "2026-12-17T08:01:00Z",
  );
  const wt = join(root, "repo-wt");
  git(repo, ["worktree", "add", "-q", "-b", "wt-branch", wt]);
  const wtSession = writeSession(
    wt,
    agentDir,
    "2026-12-17_wt-sess.jsonl",
    "wt-sess",
    "WT_SESSION_TOKEN",
    "2026-12-17T08:02:00Z",
  );
  const workspace = join(root, "raft-workspace");
  mkdirSync(workspace, { recursive: true });
  const wsSession = writeSession(
    workspace,
    agentDir,
    "2026-12-17_raft-sess.jsonl",
    "raft-sess",
    "RAFT_SESSION_TOKEN",
    "2026-12-17T08:03:00Z",
  );
  const repoDbPath = join(repo, ".git", "pi-old-school-memory", "memory.sqlite");
  return {
    root,
    agentDir,
    repo,
    repoSession,
    wt,
    wtSession,
    workspace,
    wsSession,
    repoDbPath,
  };
}

test("resolveTargetProjectDir falls back, expands ~, resolves relative paths, and rejects invalid targets", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-pdir-helper-")));
  const originalHome = process.env.HOME;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "home");
  const repo = join(home, "repo");
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(join(home, "other"), { recursive: true });
  const spaced = join(home, "repo ");
  mkdirSync(spaced, { recursive: true });
  writeFileSync(join(repo, "file.txt"), "x");

  assert.equal(resolveTargetProjectDir(undefined, repo), repo);
  assert.equal(resolveTargetProjectDir("   ", repo), repo);
  assert.equal(resolveTargetProjectDir("sub", repo), join(repo, "sub"));
  assert.equal(resolveTargetProjectDir("./sub/..", repo), repo);
  assert.equal(resolveTargetProjectDir(spaced, repo), spaced);
  assert.equal(resolveTargetProjectDir("repo ", home), spaced);
  assert.throws(
    () => resolveTargetProjectDir("missing", repo),
    /project_dir does not exist/,
  );
  assert.throws(
    () => resolveTargetProjectDir("file.txt", repo),
    /project_dir is not a directory/,
  );

  process.env.HOME = home;
  assert.equal(resolveTargetProjectDir("~/other", repo), join(home, "other"));
  assert.equal(resolveTargetProjectDir("~", repo), home);
});

test("extension tools read and sync an explicit project_dir without mutating the current session or registering it in the target DB", async (t) => {
  const f = fixture(t);
  const h = makeHarness(f.agentDir);
  const wsCtx = makeCtx(f.workspace, f.wsSession.dir, "raft-sess");

  h.handlers.get("session_start")!({}, wsCtx);
  const l0Before = h.handlers.get("before_agent_start")!(
    { systemPrompt: "BASE" },
    wsCtx,
  ).systemPrompt;

  // Baseline: no project_dir resolves to the local non-git fallback database.
  const local = await h.call("memory_list_sessions", {}, wsCtx);
  assert.equal(local.payload.dbPath, join(f.workspace, ".pi", "old-school-memory.sqlite"));
  assert.equal(local.payload.isGitRepo, false);
  assert.equal(typeof local.payload.warning, "string");
  assert.deepEqual(
    local.payload.sessions.map((s: any) => s.sessionId),
    ["raft-sess"],
  );

  // Cross-directory project_dir: target repo DB, its main and linked-worktree sessions.
  const listed = await h.call("memory_list_sessions", { project_dir: f.repo }, wsCtx);
  assert.equal(listed.payload.dbPath, f.repoDbPath);
  assert.equal(listed.payload.isGitRepo, true);
  assert.equal(listed.payload.warning, undefined);
  assert.deepEqual(
    listed.payload.sessions.map((s: any) => s.sessionId).sort(),
    ["repo-sess", "wt-sess"],
  );

  const searched = await h.call(
    "memory_search",
    { query: "REPO_SESSION_TOKEN", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(searched.payload.dbPath, f.repoDbPath);
  assert.equal(searched.payload.isGitRepo, true);
  assert.equal(searched.payload.count, 1);
  assert.equal(searched.payload.hits[0].sessionId, "repo-sess");

  // The current session's own log never leaks into the target DB or its results.
  const leaked = await h.call(
    "memory_search",
    { query: "RAFT_SESSION_TOKEN", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(leaked.payload.count, 0);

  // Linked worktree path shares the repository database.
  const wtSearch = await h.call(
    "memory_search",
    { query: "WT_SESSION_TOKEN", project_dir: f.wt },
    wsCtx,
  );
  assert.equal(wtSearch.payload.dbPath, f.repoDbPath);
  assert.equal(wtSearch.payload.count, 1);

  // Relative project_dir resolves against the current working directory.
  const relative = await h.call(
    "memory_search",
    { query: "REPO_SESSION_TOKEN", project_dir: "../repo" },
    wsCtx,
  );
  assert.equal(relative.payload.dbPath, f.repoDbPath);
  assert.equal(relative.payload.count, 1);

  const read = await h.call(
    "memory_read",
    { session_id: "repo-sess", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(read.payload.dbPath, f.repoDbPath);
  assert.equal(read.payload.sessionId, "repo-sess");
  assert.ok(
    read.payload.entries.some((entry: any) =>
      JSON.stringify(entry).includes("REPO_SESSION_TOKEN"),
    ),
  );

  const sql = await h.call(
    "memory_sql",
    { sql: "SELECT COUNT(*) AS n FROM sessions", project_dir: f.repo },
    wsCtx,
  );
  assert.deepEqual(sql.payload.rows, [{ n: 2 }]);
  assert.equal(sql.payload.dbPath, f.repoDbPath);
  assert.equal(sql.payload.isGitRepo, true);

  // Target DB must not know about this workspace or its live session.
  const targetDb = new DatabaseSync(f.repoDbPath);
  const targetWorktrees = targetDb
    .prepare("SELECT cwd FROM worktrees")
    .all() as Array<{ cwd: string }>;
  const targetSessions = targetDb
    .prepare("SELECT session_id FROM sessions")
    .all() as Array<{ session_id: string }>;
  const leakedEntries = targetDb
    .prepare(
      "SELECT COUNT(*) AS n FROM entries WHERE text_content LIKE '%RAFT_SESSION_TOKEN%'",
    )
    .all() as Array<{ n: number }>;
  targetDb.close();
  assert.deepEqual(
    targetWorktrees.map((row) => row.cwd).sort(),
    [f.repo, f.wt].sort(),
  );
  assert.ok(!targetSessions.some((row) => row.session_id === "raft-sess"));
  assert.equal(leakedEntries[0]!.n, 0);

  // Current session state, L0 context, and local DB remain isolated.
  const l0After = h.handlers.get("before_agent_start")!(
    { systemPrompt: "BASE" },
    wsCtx,
  ).systemPrompt;
  assert.equal(l0After, l0Before);
  const localAgain = await h.call("memory_list_sessions", {}, wsCtx);
  assert.equal(localAgain.payload.dbPath, join(f.workspace, ".pi", "old-school-memory.sqlite"));
  assert.deepEqual(
    localAgain.payload.sessions.map((s: any) => s.sessionId),
    ["raft-sess"],
  );
  const wsDb = new DatabaseSync(join(f.workspace, ".pi", "old-school-memory.sqlite"));
  const wsSessions = wsDb
    .prepare("SELECT session_id FROM sessions")
    .all() as Array<{ session_id: string }>;
  wsDb.close();
  assert.deepEqual(
    wsSessions.map((row) => row.session_id),
    ["raft-sess"],
  );
});

test("cross-project memory_pin writes only the target notes log, skips appendEntry, and survives force rebuild with supersedes and agent", async (t) => {
  const f = fixture(t);
  const h = makeHarness(f.agentDir);
  const wsCtx = makeCtx(f.workspace, f.wsSession.dir, "raft-sess");
  h.handlers.get("session_start")!({}, wsCtx);

  const oldPin = await h.call(
    "memory_pin",
    {
      kind: "decision",
      text: "CROSS_PIN_OLD_DECISION",
      files: ["src/a.ts"],
      agent: "Executor1",
      project_dir: f.repo,
    },
    wsCtx,
  );
  assert.equal(oldPin.payload.pinned, true);
  assert.equal(oldPin.payload.dbPath, f.repoDbPath);
  assert.equal(oldPin.payload.isGitRepo, true);
  assert.equal(oldPin.payload.agent, "Executor1");
  assert.equal(oldPin.payload.sessionId, null);
  assert.equal(oldPin.payload.entryId, null);
  assert.match(oldPin.payload.milestoneId, /^agent-note:/);
  assert.equal(h.appended.length, 0, "cross-db pin must not call pi.appendEntry");

  const notesLog = `${f.repoDbPath}.notes.jsonl`;
  assert.ok(existsSync(notesLog));
  const noteRecords = readFileSync(notesLog, "utf8")
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry));
  assert.equal(noteRecords.length, 1);
  assert.equal(noteRecords[0].agent, "Executor1");
  assert.equal(noteRecords[0].cwd, f.repo);
  assert.equal(noteRecords[0].gitBranch, "main");
  assert.deepEqual(noteRecords[0].files, ["src/a.ts"]);

  const found = await h.call(
    "memory_search",
    { query: "CROSS_PIN_OLD_DECISION", scope: "note", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(found.payload.count, 1);
  assert.match(found.payload.hits[0].title, /^\[decision\] \(Executor1\) /);
  assert.equal(found.payload.hits[0].docId, `milestone:${oldPin.payload.milestoneId}`);

  // The workspace's own database never receives the note.
  const localCheck = await h.call(
    "memory_search",
    { query: "CROSS_PIN_OLD_DECISION", scope: "note" },
    wsCtx,
  );
  assert.equal(localCheck.payload.count, 0);

  // Supersession across the notes log.
  const newPin = await h.call(
    "memory_pin",
    {
      kind: "decision",
      text: "CROSS_PIN_NEW_DECISION",
      agent: "Executor1",
      supersedes: oldPin.payload.milestoneId,
      project_dir: f.repo,
    },
    wsCtx,
  );
  assert.equal(newPin.payload.supersedes, oldPin.payload.milestoneId);
  assert.equal(h.appended.length, 0);

  const activeHits = await h.call(
    "memory_search",
    {
      query: "CROSS_PIN",
      scope: "note",
      active_notes_only: true,
      project_dir: f.repo,
    },
    wsCtx,
  );
  assert.deepEqual(
    activeHits.payload.hits.map((hit: any) => hit.docId),
    [`milestone:${newPin.payload.milestoneId}`],
  );

  // Target DB and worktrees stay clean; statuses land in milestones.
  const inspectDb = new DatabaseSync(f.repoDbPath);
  const statuses = inspectDb
    .prepare(
      "SELECT milestone_id, status FROM milestones WHERE milestone_id IN (?, ?)",
    )
    .all(oldPin.payload.milestoneId, newPin.payload.milestoneId) as Array<{
    milestone_id: string;
    status: string;
  }>;
  const worktrees = inspectDb
    .prepare("SELECT cwd FROM worktrees")
    .all() as Array<{ cwd: string }>;
  const sessions = inspectDb
    .prepare("SELECT session_id FROM sessions")
    .all() as Array<{ session_id: string }>;
  inspectDb.close();
  const statusMap = Object.fromEntries(
    statuses.map((row) => [row.milestone_id, row.status]),
  );
  assert.equal(statusMap[oldPin.payload.milestoneId], "superseded");
  assert.equal(statusMap[newPin.payload.milestoneId], "active");
  assert.deepEqual(
    worktrees.map((row) => row.cwd).sort(),
    [f.repo, f.wt].sort(),
  );
  assert.ok(!sessions.some((row) => row.session_id === "raft-sess"));

  // Rebuild from scratch: the notes log is the source of truth; sync --force keeps it.
  const forced = syncProjectMemory({
    cwd: f.repo,
    agentDir: f.agentDir,
    force: true,
    extraSessionDirs: [],
  });
  assert.ok(forced.stats.totalMilestones >= 2);
  for (const name of ["memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm"]) {
    rmSync(join(f.repo, ".git", "pi-old-school-memory", name), { force: true });
  }
  const afterRebuild = await h.call(
    "memory_search",
    { query: "CROSS_PIN_NEW_DECISION", scope: "note", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(afterRebuild.payload.count, 1);
  assert.equal(afterRebuild.payload.hits[0].status, "active");
  const oldAfterRebuild = await h.call(
    "memory_search",
    {
      query: "CROSS_PIN_OLD_DECISION",
      scope: "note",
      active_notes_only: true,
      project_dir: f.repo,
    },
    wsCtx,
  );
  assert.equal(oldAfterRebuild.payload.count, 0);

  // Linked worktree target: same shared DB, note records the worktree path and branch.
  const wtPin = await h.call(
    "memory_pin",
    {
      kind: "note",
      text: "CROSS_PIN_WT_NOTE",
      agent: "Executor1",
      project_dir: f.wt,
    },
    wsCtx,
  );
  assert.equal(wtPin.payload.dbPath, f.repoDbPath);
  const wtRecords = readFileSync(notesLog, "utf8")
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry));
  const wtRecord = wtRecords.find((record: any) => record.text === "CROSS_PIN_WT_NOTE");
  assert.equal(wtRecord.cwd, f.wt);
  assert.equal(wtRecord.gitBranch, "wt-branch");
  assert.equal(h.appended.length, 0);
  const wtFound = await h.call(
    "memory_search",
    { query: "CROSS_PIN_WT_NOTE", scope: "note", project_dir: f.repo },
    wsCtx,
  );
  assert.equal(wtFound.payload.count, 1);

  // Cross-db pin to a non-git target uses its fallback DB, ignores it from git, and defaults agent to 'pi'.
  const plain = join(f.root, "plain-target");
  mkdirSync(plain, { recursive: true });
  const previousAgent = process.env.PI_MEMORY_AGENT;
  delete process.env.PI_MEMORY_AGENT;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_MEMORY_AGENT;
    else process.env.PI_MEMORY_AGENT = previousAgent;
  });
  const plainPin = await h.call(
    "memory_pin",
    { kind: "idea", text: "NONGIT_CROSS_PIN", project_dir: plain },
    wsCtx,
  );
  assert.equal(plainPin.payload.dbPath, join(plain, ".pi", "old-school-memory.sqlite"));
  assert.equal(plainPin.payload.isGitRepo, false);
  assert.equal(plainPin.payload.agent, "pi");
  assert.match(
    readFileSync(join(plain, ".pi", ".gitignore"), "utf8"),
    /old-school-memory\.sqlite\*/,
  );
  const plainFound = await h.call(
    "memory_search",
    { query: "NONGIT_CROSS_PIN", scope: "note", project_dir: plain },
    wsCtx,
  );
  assert.equal(plainFound.payload.count, 1);
});

test("non-git fallback warning appears only without project_dir; invalid project_dir fails before any write", async (t) => {
  const f = fixture(t);
  const h = makeHarness(f.agentDir);
  const wsCtx = makeCtx(f.workspace, f.wsSession.dir, "raft-sess");
  h.handlers.get("session_start")!({}, wsCtx);

  const localDb = join(f.workspace, ".pi", "old-school-memory.sqlite");

  const list = await h.call("memory_list_sessions", {}, wsCtx);
  assert.equal(list.payload.isGitRepo, false);
  assert.equal(list.payload.dbPath, localDb);
  assert.match(list.payload.warning, /not a git repository/);
  assert.match(list.payload.warning, /project_dir/);

  const search = await h.call("memory_search", { query: "RAFT_SESSION_TOKEN" }, wsCtx);
  assert.equal(search.payload.isGitRepo, false);
  assert.equal(search.payload.dbPath, localDb);
  assert.match(search.payload.warning, /project_dir/);

  const read = await h.call("memory_read", { session_id: "raft-sess" }, wsCtx);
  assert.equal(read.payload.isGitRepo, false);
  assert.equal(read.payload.dbPath, localDb);
  assert.match(read.payload.warning, /project_dir/);

  const sql = await h.call("memory_sql", { sql: "SELECT 1 AS one" }, wsCtx);
  assert.equal(sql.payload.isGitRepo, false);
  assert.equal(sql.payload.dbPath, localDb);
  assert.match(sql.payload.warning, /project_dir/);

  const pin = await h.call("memory_pin", { kind: "note", text: "LOCAL_WARNING_PIN" }, wsCtx);
  assert.equal(pin.payload.isGitRepo, false);
  assert.equal(pin.payload.dbPath, localDb);
  assert.match(pin.payload.warning, /project_dir/);
  assert.equal(h.appended.length, 1);

  // Explicit project_dir suppresses the warning, even when the target is non-git.
  const plain = join(f.root, "plain");
  mkdirSync(plain, { recursive: true });
  const explicitNonGit = await h.call(
    "memory_list_sessions",
    { project_dir: plain },
    wsCtx,
  );
  assert.equal(explicitNonGit.payload.isGitRepo, false);
  assert.equal(explicitNonGit.payload.warning, undefined);

  const explicitRepo = await h.call(
    "memory_list_sessions",
    { project_dir: f.repo },
    wsCtx,
  );
  assert.equal(explicitRepo.payload.warning, undefined);

  // Blank project_dir behaves like omitted.
  const blank = await h.call("memory_list_sessions", { project_dir: "   " }, wsCtx);
  assert.equal(blank.payload.dbPath, localDb);
  assert.match(blank.payload.warning, /project_dir/);

  // Invalid project_dir fails clearly and leaves appendEntry untouched.
  await assert.rejects(
    h.call("memory_list_sessions", { project_dir: join(f.root, "missing") }, wsCtx),
    /project_dir does not exist/,
  );
  await assert.rejects(
    h.call(
      "memory_search",
      { query: "x", project_dir: join(f.repo, "README.md") },
      wsCtx,
    ),
    /project_dir is not a directory/,
  );
  await assert.rejects(
    h.call(
      "memory_pin",
      {
        kind: "note",
        text: "SHOULD_NOT_BE_WRITTEN",
        project_dir: join(f.root, "missing"),
      },
      wsCtx,
    ),
    /project_dir does not exist/,
  );
  assert.equal(h.appended.length, 1);
});

test("same-database memory_pin keeps the Pi appendEntry path, including when project_dir targets the current directory", async (t) => {
  const f = fixture(t);
  const h = makeHarness(f.agentDir);
  const repoCtx = makeCtx(f.repo, f.repoSession.dir, "repo-sess");
  h.handlers.get("session_start")!({}, repoCtx);

  const pinned = await h.call("memory_pin", { kind: "decision", text: "SAME_DB_PIN" }, repoCtx);
  assert.equal(pinned.payload.dbPath, f.repoDbPath);
  assert.equal(pinned.payload.isGitRepo, true);
  assert.equal(pinned.payload.sessionId, "repo-sess");
  assert.equal(h.appended.length, 1);

  const explicit = await h.call(
    "memory_pin",
    { kind: "decision", text: "SAME_DB_EXPLICIT_PIN", project_dir: f.repo },
    repoCtx,
  );
  assert.equal(explicit.payload.dbPath, f.repoDbPath);
  assert.equal(h.appended.length, 2);
  assert.equal(existsSync(`${f.repoDbPath}.notes.jsonl`), false);
});

test("CLI -C/--project-dir targets another project across all subcommands, including relative, ~ and worktree paths", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-pdir-cli-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const repo = join(home, "repo");
  mkdirSync(home, { recursive: true });
  initRepo(repo, "feat: CLI_C_TARGET_COMMIT");
  const agentDir = join(home, ".pi", "agent");
  const sessionDir = getPiSessionDir(repo, agentDir);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "2026-12-17_cli-c-sess.jsonl"),
    line({
      type: "session",
      id: "cli-c-sess",
      timestamp: "2026-12-17T08:00:00Z",
      cwd: repo,
    }) + line(userMsg("u1", "CLI_C_SESSION_TOKEN", "2026-12-17T08:01:00Z")),
  );
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  const env = { ...process.env, HOME: home, ...GIT_ENV };
  const runFrom = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  const run = (...args: string[]) => runFrom(elsewhere, ...args);
  const json = (...args: string[]) => JSON.parse(run(...args));
  const repoDb = join(repo, ".git", "pi-old-school-memory", "memory.sqlite");

  assert.match(run("--help"), /-C, --project-dir <DIR>/);

  const where = json("where", "-C", repo);
  assert.equal(where.dbPath, repoDb);
  assert.equal(where.isGitRepo, true);
  assert.equal(json("where", "--project-dir", repo).dbPath, repoDb);

  assert.deepEqual(
    json("sessions", "-C", repo).map((session: any) => session.sessionId),
    ["cli-c-sess"],
  );
  assert.equal(json("search", "-C", repo, "CLI_C_SESSION_TOKEN")[0].entryId, "u1");
  assert.equal(
    json("read", "-C", repo, "cli-c-sess", "--entry", "u1").entries[0].entryId,
    "u1",
  );
  assert.deepEqual(
    json("sql", "-C", repo, "SELECT COUNT(*) AS n FROM git_commits").rows,
    [{ n: 1 }],
  );
  assert.match(run("timeline", "-C", repo), /CLI_C_TARGET_COMMIT/);

  const pinned = json("pin", "-C", repo, "decision", "CLI_C_PIN_NOTE", "--agent", "Executor1");
  assert.equal(pinned.dbPath, repoDb);
  assert.equal(pinned.isGitRepo, true);
  assert.equal(pinned.agent, "Executor1");
  assert.equal(json("search", "-C", repo, "CLI_C_PIN_NOTE", "--scope", "note").length, 1);

  const synced = json("sync", "-C", repo, "--force");
  assert.equal(synced.dbPath, repoDb);
  assert.ok(synced.totalSessions >= 1);
  assert.equal(json("search", "-C", repo, "CLI_C_PIN_NOTE", "--scope", "note").length, 1);

  // Relative path resolves against the caller's cwd.
  assert.equal(json("where", "-C", "../home/repo").dbPath, repoDb);
  // ~ expands against HOME.
  assert.equal(json("where", "-C", "~/repo").dbPath, repoDb);

  // Linked worktree path shares the repository DB; pin records the worktree branch.
  const wt = join(root, "repo-wt");
  git(repo, ["worktree", "add", "-q", "-b", "cli-wt", wt], env);
  const wtWhere = json("where", "-C", wt);
  assert.equal(wtWhere.dbPath, repoDb);
  assert.equal(wtWhere.isGitRepo, true);
  assert.equal(wtWhere.gitBranch, "cli-wt");
  const wtPin = json("pin", "-C", wt, "idea", "CLI_C_WT_PIN", "--agent", "Executor1");
  assert.equal(wtPin.dbPath, repoDb);
  const wtSearch = json("search", "-C", repo, "CLI_C_WT_PIN", "--scope", "note");
  assert.equal(wtSearch.length, 1);

  // Invalid -C target fails clearly with exit code 1.
  const failing = (...args: string[]) => {
    try {
      run(...args);
      return { code: 0, stderr: "" };
    } catch (error) {
      const e = error as { status: number; stderr: string };
      return { code: e.status, stderr: e.stderr };
    }
  };
  const missing = failing("where", "-C", join(root, "missing"));
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /project_dir does not exist/);
  const notDir = failing("sessions", "--project-dir", join(repo, "README.md"));
  assert.equal(notDir.code, 1);
  assert.match(notDir.stderr, /project_dir is not a directory/);
});

test("extension memory_pin preserves trailing spaces in project_dir and writes only the intended repo", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-pdir-ext-space-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  const spacedRepo = join(root, "repo ");
  initRepo(repo, "feat: PLAIN_REPO_COMMIT");
  initRepo(spacedRepo, "feat: SPACED_REPO_COMMIT");
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const wsSession = writeSession(
    workspace,
    agentDir,
    "2026-12-17_raft.jsonl",
    "raft-sess",
    "RAFT_TOKEN",
    "2026-12-17T08:00:00Z",
  );
  const h = makeHarness(agentDir);
  const ctx = makeCtx(workspace, wsSession.dir, "raft-sess");
  h.handlers.get("session_start")!({}, ctx);

  const pinned = await h.call(
    "memory_pin",
    {
      kind: "decision",
      text: "EXT_SPACED_PIN",
      agent: "Executor1",
      project_dir: spacedRepo,
    },
    ctx,
  );
  const spacedDb = join(spacedRepo, ".git", "pi-old-school-memory", "memory.sqlite");
  const plainDb = join(repo, ".git", "pi-old-school-memory", "memory.sqlite");
  assert.equal(pinned.payload.dbPath, spacedDb);
  assert.ok(existsSync(`${spacedDb}.notes.jsonl`));
  assert.match(readFileSync(`${spacedDb}.notes.jsonl`, "utf8"), /EXT_SPACED_PIN/);
  assert.equal(existsSync(plainDb), false);
  assert.equal(existsSync(`${plainDb}.notes.jsonl`), false);
  assert.equal(h.appended.length, 0);

  const found = await h.call(
    "memory_search",
    { query: "EXT_SPACED_PIN", scope: "note", project_dir: spacedRepo },
    ctx,
  );
  assert.equal(found.payload.count, 1);
});

test("CLI -C preserves trailing spaces in explicit paths, pinning only the intended repo and keeping blank fallback", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-pdir-cli-space-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const repo = join(home, "repo");
  const spacedRepo = join(home, "repo ");
  initRepo(repo, "feat: PLAIN_REPO_COMMIT");
  initRepo(spacedRepo, "feat: SPACED_REPO_COMMIT");
  const repoDb = join(repo, ".git", "pi-old-school-memory", "memory.sqlite");
  const spacedDb = join(spacedRepo, ".git", "pi-old-school-memory", "memory.sqlite");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  const env = { ...process.env, HOME: home, ...GIT_ENV };
  const runFrom = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  const run = (...args: string[]) => runFrom(elsewhere, ...args);
  const json = (...args: string[]) => JSON.parse(run(...args));

  const where = json("where", "-C", spacedRepo);
  assert.equal(where.dbPath, spacedDb);
  assert.equal(where.isGitRepo, true);

  const pinned = json("pin", "-C", spacedRepo, "decision", "SPACED_TARGET_PIN", "--agent", "Executor1");
  assert.equal(pinned.dbPath, spacedDb);
  assert.equal(pinned.isGitRepo, true);
  assert.ok(existsSync(`${spacedDb}.notes.jsonl`));
  assert.match(readFileSync(`${spacedDb}.notes.jsonl`, "utf8"), /SPACED_TARGET_PIN/);
  // The neighboring repo with the trimmed name is untouched.
  assert.equal(existsSync(repoDb), false);
  assert.equal(existsSync(`${repoDb}.notes.jsonl`), false);

  assert.equal(json("search", "-C", spacedRepo, "SPACED_TARGET_PIN", "--scope", "note").length, 1);
  assert.equal(json("search", "-C", repo, "SPACED_TARGET_PIN", "--scope", "note").length, 0);
  assert.equal(existsSync(`${repoDb}.notes.jsonl`), false);

  // Relative path with a trailing space resolves verbatim against cwd.
  const relative = JSON.parse(runFrom(home, "where", "-C", "repo ")) as {
    dbPath: string;
  };
  assert.equal(relative.dbPath, spacedDb);

  // Pure whitespace still falls back to the caller's directory.
  const blank = json("where", "-C", "   ");
  assert.equal(blank.dbPath, join(elsewhere, ".pi", "old-school-memory.sqlite"));
  assert.equal(blank.isGitRepo, false);
});
