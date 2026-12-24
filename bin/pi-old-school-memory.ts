#!/usr/bin/env node
/**
 * Command-line access to the project memory for agents that are not Pi (agy,
 * Claude Code, scripts). It opens the same database the Pi extension uses, found
 * from the current directory, and syncs it before every command.
 *
 *   pi-old-school-memory <command> [options]
 *
 * Read results are JSON on stdout; errors go to stderr with exit code 1.
 */
import { existsSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  buildL0PromptContext,
  isMemoryClient,
  MEMORY_CLIENTS,
  type MemoryClient,
} from "../src/context.ts";
import {
  MEMORY_DB_SCHEMA_SUMMARY,
  openReadOnlyMemoryDb,
  SCHEMA_VERSION,
} from "../src/db.ts";
import { readHeadSha, resolveProjectLocation } from "../src/git.ts";
import { appendNote, NOTE_MILESTONE_PREFIX } from "../src/notes.ts";
import { ensureDatabaseIgnored } from "../src/paths.ts";
import { resolveTargetProjectDir } from "../src/project-dir.ts";
import {
  formatTimelineText,
  getTimeline,
  listSessions,
  readSessionEntries,
  runReadOnlySql,
  searchMemory,
} from "../src/queries.ts";
import { buildResume } from "../src/resume.ts";
import { syncProjectMemory, withSyncedMemoryDb } from "../src/sync.ts";
import {
  isNoteKind,
  isSearchScope,
  isSessionSource,
  SEARCH_SCOPES,
  SESSION_SOURCES,
  type NoteStatus,
  type SearchScope,
  type SessionSource,
} from "../src/types.ts";

const USAGE = `pi-old-school-memory: search and write the shared project memory of Pi sessions, agent notes and git history.

Usage: pi-old-school-memory <command> [options]

Global options
  -C, --project-dir <DIR>                run against another project directory
                                         (default: current directory; supports ~/... and
                                         relative paths)

Read
  where                                  print the database path for this directory
  sessions [--branch B] [--file F] [--since D] [--until D] [--source S] [--limit N]
  search <query...> [--queries "q1|q2"] [--q Q ...] [--scope S] [--session ID]
                    [--branch B] [--file F] [--since D] [--until D] [--source S]
                    [--include-thinking] [--active-only] [--active-notes-only] [--limit N]
                    scope: all|dialogue|thinking|tool|summary|note|git
                    source: pi|agy|codex
  read <session-id> [--entry ID] [--from N] [--to N] [--window N]
                    [--mode window|branch] [--thinking] [--raw]
                    [--raw-offset N] [--raw-limit N]
  sql "<SELECT ...>" [--max-rows N]      read-only; run "pi-old-school-memory schema" for tables
  schema                                 print the table layout
  timeline [--limit N] [--no-git] [--branch B]
  resume [--session ID] [--entry ID] [--turns N] [--exclude-session ID]
         [--no-workspace] [--client pi|agy|codex] [--max-chars N]
  context [--client pi|agy|codex] [--max-chars N] [--hook]
                                         print L0 memory context (--hook is read-only)

Write
  pin <decision|idea|deadend|note> <text...> [--agent NAME] [--files a,b]
                                         [--supersedes ID] [--status active|resolved]
                                         record a note every agent can find later
  sync [--force]                         re-index now (--force rebuilds and compacts)

Dates accept ISO timestamps or YYYY-MM-DD; a date-only --until covers that day.`;

function fail(message: string): never {
  process.stderr.write(`pi-old-school-memory: ${message}\n`);
  process.exit(1);
}

function toInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) fail(`--${name} expects a non-negative integer`);
  return parsed;
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function detectClientFromRawArgs(args: string[]): MemoryClient {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === "--client") value = args[i + 1];
    else if (arg.startsWith("--client=")) value = arg.slice("--client=".length);
    if (value !== undefined) {
      return isMemoryClient(value) ? value : "pi";
    }
  }
  return "pi";
}

function emitHookSkip(client: MemoryClient): void {
  if (client === "agy") process.stdout.write("{}\n");
}

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "--project-dir",
  "--branch",
  "--file",
  "--since",
  "--until",
  "--limit",
  "--scope",
  "--session",
  "--queries",
  "--q",
  "--entry",
  "--from",
  "--to",
  "--window",
  "--mode",
  "--max-rows",
  "--agent",
  "--files",
  "--supersedes",
  "--status",
  "--client",
  "--max-chars",
  "--turns",
  "--exclude-session",
]);

/** Hook mode only applies to the `context` subcommand with a flag-shaped --hook. */
function isHookInvocation(rawArgs: string[]): boolean {
  let command: string | undefined;
  let hookFlag = false;
  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg === "--hook") {
      hookFlag = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg.includes("=")) continue;
      if (VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      if (/^-C.+/.test(arg)) continue;
      continue;
    }
    if (command === undefined) command = arg;
  }
  return command === "context" && hookFlag;
}

function readStdinBounded(maxBytes = 64 * 1024): string | null {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(8192);
  while (total < maxBytes) {
    let n = 0;
    try {
      n = readSync(0, buf, 0, Math.min(buf.length, maxBytes - total), null);
    } catch {
      break;
    }
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n;
  }
  return Buffer.concat(chunks).toString("utf8");
}

function runHook(rawArgs: string[] = process.argv.slice(2)): void {
  let client = detectClientFromRawArgs(rawArgs);
  let db: ReturnType<typeof openReadOnlyMemoryDb> | undefined;
  let budgetMs = 1500;
  const rawBudget = process.env.PI_MEMORY_HOOK_TIMEOUT_MS;
  if (rawBudget !== undefined && rawBudget.trim() !== "") {
    const parsedBudget = Number(rawBudget);
    if (Number.isFinite(parsedBudget) && parsedBudget >= 0) {
      budgetMs = parsedBudget;
    }
  }
  const deadline = Date.now() + budgetMs;
  const remainingMs = (): number => deadline - Date.now();
  try {
    const { values } = parseArgs({
      allowPositionals: true,
      options: {
        "project-dir": { type: "string", short: "C" },
        client: { type: "string" },
        "max-chars": { type: "string" },
        hook: { type: "boolean" },
      },
    });
    if (values.client !== undefined) {
      if (!isMemoryClient(values.client)) {
        emitHookSkip(client);
        return;
      }
      client = values.client;
    }
    let maxChars = 2000;
    if (values["max-chars"] !== undefined) {
      const parsed = Number(values["max-chars"]);
      if (!Number.isInteger(parsed) || parsed < 0) {
        emitHookSkip(client);
        return;
      }
      maxChars = parsed;
    }

    if (remainingMs() <= 0) {
      emitHookSkip(client);
      return;
    }

    let targetDir: string | null = null;
    if (values["project-dir"] !== undefined) {
      if (values["project-dir"] === "") {
        emitHookSkip(client);
        return;
      }
      targetDir = resolveTargetProjectDir(values["project-dir"], process.cwd());
    } else {
      const stdinText = readStdinBounded();
      let payload: unknown = null;
      if (stdinText && stdinText.trim()) {
        try {
          payload = JSON.parse(stdinText);
        } catch {
          payload = null;
        }
      }
      if (payload && typeof payload === "object") {
        const obj = payload as { cwd?: unknown; workspacePaths?: unknown };
        if (typeof obj.cwd === "string" && obj.cwd.trim()) {
          targetDir = resolveTargetProjectDir(obj.cwd, process.cwd());
        } else if (
          Array.isArray(obj.workspacePaths) &&
          obj.workspacePaths.length === 1 &&
          typeof obj.workspacePaths[0] === "string" &&
          obj.workspacePaths[0].trim()
        ) {
          targetDir = resolveTargetProjectDir(
            obj.workspacePaths[0],
            process.cwd(),
          );
        }
      }
    }
    if (!targetDir) {
      emitHookSkip(client);
      return;
    }

    let targetReal: string;
    let homeReal: string;
    try {
      targetReal = realpathSync(targetDir);
    } catch {
      emitHookSkip(client);
      return;
    }
    try {
      homeReal = realpathSync(homedir());
    } catch {
      homeReal = homedir();
    }
    if (targetReal === homeReal) {
      emitHookSkip(client);
      return;
    }

    const remainingForGit = remainingMs();
    if (remainingForGit <= 0) {
      emitHookSkip(client);
      return;
    }
    const location = resolveProjectLocation(targetDir, {
      timeoutMs: remainingForGit,
    });
    const remainingForDb = remainingMs();
    if (remainingForDb <= 0) {
      emitHookSkip(client);
      return;
    }
    if (!existsSync(location.dbPath)) {
      emitHookSkip(client);
      return;
    }
    // A clean WAL-mode database has no -wal sidecar. Opening it with immutable=1
    // avoids SQLite creating -shm/-wal files just to serve this read-only hook.
    const openPath = existsSync(`${location.dbPath}-wal`)
      ? location.dbPath
      : `${pathToFileURL(location.dbPath).href}?immutable=1`;
    db = openReadOnlyMemoryDb(openPath, {
      busyTimeoutMs: Math.min(500, Math.max(0, remainingForDb)),
    });
    if (remainingMs() <= 0) {
      emitHookSkip(client);
      return;
    }
    const versionRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    const dbVersion = versionRow?.user_version ?? 0;
    if (dbVersion !== 4 && dbVersion !== SCHEMA_VERSION) {
      emitHookSkip(client);
      return;
    }
    const counts = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM sessions) AS session_count,
          (SELECT COUNT(*) FROM milestones WHERE kind IN ('decision','idea','deadend','note')) AS note_count,
          (SELECT COUNT(*) FROM git_commits) AS commit_count`,
      )
      .get() as {
      session_count: number;
      note_count: number;
      commit_count: number;
    };
    if (
      counts.session_count === 0 &&
      counts.note_count === 0 &&
      counts.commit_count === 0
    ) {
      emitHookSkip(client);
      return;
    }
    const l0 = buildL0PromptContext(db, location, { client, maxChars });
    if (!l0) {
      emitHookSkip(client);
      return;
    }
    if (client === "agy") {
      process.stdout.write(
        JSON.stringify({
          injectSteps: [{ systemMessage: { systemMessage: l0 } }],
        }) + "\n",
      );
    } else {
      process.stdout.write(l0 + "\n");
    }
  } catch {
    emitHookSkip(client);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
      }
    }
  }
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      branch: { type: "string" },
      file: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      limit: { type: "string" },
      scope: { type: "string" },
      session: { type: "string" },
      queries: { type: "string" },
      q: { type: "string", multiple: true },
      "include-thinking": { type: "boolean" },
      "active-only": { type: "boolean" },
      "active-notes-only": { type: "boolean" },
      entry: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      window: { type: "string" },
      mode: { type: "string" },
      thinking: { type: "boolean" },
      raw: { type: "boolean" },
      "max-rows": { type: "string" },
      "no-git": { type: "boolean" },
      agent: { type: "string" },
      files: { type: "string" },
      supersedes: { type: "string" },
      status: { type: "string" },
      force: { type: "boolean" },
      client: { type: "string" },
      "max-chars": { type: "string" },
      turns: { type: "string" },
      "exclude-session": { type: "string", multiple: true },
      "no-workspace": { type: "boolean" },
      hook: { type: "boolean" },
      source: { type: "string" },
      "raw-offset": { type: "string" },
      "raw-limit": { type: "string" },
      "project-dir": { type: "string", short: "C" },
      help: { type: "boolean", short: "h" },
    },
  });

  const [command, ...args] = positionals;
  if (!command || values.help || command === "help") {
    process.stdout.write(USAGE + "\n");
    return;
  }
  if (command === "schema") {
    process.stdout.write(MEMORY_DB_SCHEMA_SUMMARY + "\n");
    return;
  }

  const targetCwd = resolveTargetProjectDir(values["project-dir"], process.cwd());

  if (command === "where") {
    const location = resolveProjectLocation(targetCwd);
    print({ dbPath: location.dbPath, isGitRepo: location.isGitRepo, gitBranch: location.gitBranch });
    return;
  }
  if (command === "pin") {
    const [kind, ...words] = args;
    if (!kind || !isNoteKind(kind)) fail("pin needs a kind: decision, idea, deadend or note");
    const text = words.join(" ").trim();
    if (!text) fail("pin needs the note text");
    let status: NoteStatus = "active";
    if (values.status !== undefined) {
      if (values.status !== "active" && values.status !== "resolved") {
        fail("--status expects active or resolved");
      }
      status = values.status;
    }
    const supersedes =
      values.supersedes?.trim().replace(/^milestone:/, "") || null;
    const location = resolveProjectLocation(targetCwd);
    if (!location.isGitRepo) {
      ensureDatabaseIgnored(location.dbPath);
    }
    const commitSha = location.isGitRepo ? readHeadSha(location.cwd) : null;
    const note = appendNote(location.dbPath, {
      kind,
      text,
      agent: values.agent?.trim() || process.env.PI_MEMORY_AGENT || "agent",
      gitBranch: location.gitBranch,
      cwd: location.cwd,
      files: values.files ? values.files.split(",").map((f) => f.trim()).filter(Boolean) : [],
      commitSha,
      ...(supersedes ? { supersedes } : {}),
      status,
    });
    // Index it now so the next search, from any agent, finds it.
    syncProjectMemory({ cwd: targetCwd }, location);
    print({
      pinned: true,
      id: note.id,
      milestoneId: `${NOTE_MILESTONE_PREFIX}${note.id}`,
      kind: note.kind,
      status,
      commitSha,
      ...(supersedes ? { supersedes } : {}),
      agent: note.agent,
      timestamp: note.timestamp,
      dbPath: location.dbPath,
      isGitRepo: location.isGitRepo,
    });
    return;
  }
  if (command === "sync") {
    const { stats } = syncProjectMemory({
      cwd: targetCwd,
      force: values.force === true,
    });
    print(stats);
    return;
  }
  if (command === "context") {
    const clientRaw = values.client ?? "pi";
    if (!isMemoryClient(clientRaw)) {
      fail(`--client expects one of: ${MEMORY_CLIENTS.join(", ")}`);
    }
    const maxChars = toInt(values["max-chars"], "max-chars");
    withSyncedMemoryDb({ cwd: targetCwd }, (db, location) => {
      const l0 = buildL0PromptContext(db, location, {
        client: clientRaw,
        maxChars,
      });
      if (l0 === "") {
        fail("--max-chars is too small for the minimal memory context template");
      }
      process.stdout.write(l0 + "\n");
    });
    return;
  }
  if (command === "resume") {
    const clientRaw = values.client ?? "pi";
    if (!isMemoryClient(clientRaw)) {
      fail(`--client expects one of: ${MEMORY_CLIENTS.join(", ")}`);
    }
    const excludeRaw = values["exclude-session"];
    const excludeSessionIds = Array.isArray(excludeRaw)
      ? excludeRaw
      : excludeRaw
        ? [excludeRaw]
        : [];
    withSyncedMemoryDb({ cwd: targetCwd }, (db, location) => {
      const result = buildResume(db, location, {
        sessionId: values.session,
        entryId: values.entry,
        excludeSessionIds,
        turns: toInt(values.turns, "turns"),
        maxChars: toInt(values["max-chars"], "max-chars"),
        includeWorkspace: values["no-workspace"] !== true,
        client: clientRaw,
      });
      print(result);
    });
    return;
  }
  if (command === "sql") {
    const sql = args.join(" ").trim();
    if (!sql) fail('sql needs a query, e.g. pi-old-school-memory sql "SELECT kind, COUNT(*) FROM milestones GROUP BY kind"');
    const { location } = syncProjectMemory({ cwd: targetCwd });
    print(runReadOnlySql(location.dbPath, sql, toInt(values["max-rows"], "max-rows") ?? 100));
    return;
  }

  if (
    command !== "sessions" &&
    command !== "search" &&
    command !== "read" &&
    command !== "timeline"
  ) {
    fail(`unknown command "${command}". Run pi-old-school-memory --help.`);
  }

  let searchQuery = "";
  let searchQueries: string[] = [];
  let searchScope: SearchScope | undefined;
  if (command === "search") {
    searchQuery = args.join(" ").trim();
    if (values.queries) {
      for (const part of values.queries.split("|")) {
        const t = part.trim();
        if (t) searchQueries.push(t);
      }
    }
    if (Array.isArray(values.q)) {
      for (const part of values.q) {
        const t = part.trim();
        if (t) searchQueries.push(t);
      }
    }
    if (!searchQuery && searchQueries.length === 0) {
      fail("search needs a query (positional, --q, or --queries)");
    }
    if (values.scope !== undefined) {
      if (!isSearchScope(values.scope)) {
        fail(`--scope expects one of: ${SEARCH_SCOPES.join(", ")}`);
      }
      searchScope = values.scope;
    }
  }

  let sourceFilter: SessionSource | undefined;
  if (
    (command === "sessions" || command === "search") &&
    values.source !== undefined
  ) {
    if (!isSessionSource(values.source)) {
      fail(`--source expects one of: ${SESSION_SOURCES.join(", ")}`);
    }
    sourceFilter = values.source;
  }

  let readMode: "window" | "branch" | undefined;
  if (command === "read") {
    if (!args[0]) fail("read needs a session id (from `pi-old-school-memory sessions` or `search`)");
    if (values.mode !== undefined && values.mode !== "window" && values.mode !== "branch") {
      fail("--mode expects window or branch");
    }
    readMode = values.mode;
  }

  withSyncedMemoryDb({ cwd: targetCwd }, (db, location) => {
    switch (command) {
      case "sessions":
        print(
          listSessions(db, {
            branch: values.branch,
            file: values.file,
            since: values.since,
            until: values.until,
            source: sourceFilter,
            limit: toInt(values.limit, "limit"),
          }),
        );
        return;
      case "search":
        print(
          searchMemory(db, {
            query: searchQuery || undefined,
            queries: searchQueries.length > 0 ? searchQueries : undefined,
            scope: searchScope,
            branch: values.branch,
            file: values.file,
            sessionId: values.session,
            source: sourceFilter,
            since: values.since,
            until: values.until,
            includeThinking: values["include-thinking"] === true,
            includeAbandonedBranches: values["active-only"] !== true,
            activeNotesOnly: values["active-notes-only"] === true,
            limit: toInt(values.limit, "limit"),
          }),
        );
        return;
      case "read":
        print(
          readSessionEntries(db, {
            sessionId: args[0]!,
            entryId: values.entry,
            fromSeq: toInt(values.from, "from"),
            toSeq: toInt(values.to, "to"),
            window: toInt(values.window, "window"),
            mode: readMode,
            includeThinking: values.thinking === true,
            includeRawToolOutput: values.raw === true,
            rawCharOffset: toInt(values["raw-offset"], "raw-offset"),
            rawCharLimit: toInt(values["raw-limit"], "raw-limit"),
          }),
        );
        return;
      case "timeline":
        process.stdout.write(
          formatTimelineText(
            location,
            getTimeline(db, {
              limit: toInt(values.limit, "limit"),
              includeGit: values["no-git"] !== true,
              branch: values.branch,
            }),
          ) + "\n",
        );
        return;
    }
  });
}

const rawArgs = process.argv.slice(2);
if (isHookInvocation(rawArgs)) {
  try {
    runHook(rawArgs);
  } catch {
    emitHookSkip(detectClientFromRawArgs(rawArgs));
  }
} else {
  try {
    main();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
