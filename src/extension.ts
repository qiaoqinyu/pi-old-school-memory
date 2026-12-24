import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { buildL0PromptContext } from "./context.ts";
import { MEMORY_DB_SCHEMA_SUMMARY } from "./db.ts";
import {
  readCurrentBranch,
  readHeadSha,
  resolveProjectLocation,
} from "./git.ts";
import { appendNote, NOTE_MILESTONE_PREFIX } from "./notes.ts";
import { ensureDatabaseIgnored } from "./paths.ts";
import { resolveTargetProjectDir } from "./project-dir.ts";
import {
  formatTimelineText,
  getTimeline,
  insertPinNote,
  listSessions,
  readSessionEntries,
  runReadOnlySql,
  searchMemory,
} from "./queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE, TIMELINE_CUSTOM_TYPE } from "./session-parser.ts";
import { buildResume, formatResumeText } from "./resume.ts";
import { syncProjectMemory, withSyncedMemoryDb } from "./sync.ts";
import {
  isNoteKind,
  NOTE_KINDS,
  SEARCH_SCOPES,
  SESSION_SOURCES,
  type NoteKind,
  type NoteStatus,
  type ProjectLocation,
  type SearchScope,
  type SessionSource,
  type SyncStats,
} from "./types.ts";

export interface MemoryExtensionOptions {
  agentDir?: string;
}

interface SessionState {
  cwd: string;
  location: ProjectLocation;
  l0Context: string;
}

/** Isolates the raw JSON Schema -> TypeBox parameter type boundary in one place. */
function toolParameters(schema: Record<string, unknown>): never {
  return schema as never;
}

function jsonToolResult<D>(payload: unknown, details: D) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details,
  };
}

const NOTE_PREFIX_RE = new RegExp(`^(${NOTE_KINDS.join("|")})\\s*[:：]\\s*(.+)$`, "is");

function parseNoteInput(raw: string): { kind: NoteKind; text: string } {
  const trimmed = raw.trim();
  const match = NOTE_PREFIX_RE.exec(trimmed);
  if (match) {
    const candidate = match[1]!.toLowerCase();
    if (isNoteKind(candidate)) {
      return { kind: candidate, text: match[2]!.trim() };
    }
  }
  return { kind: "note", text: trimmed };
}

function buildRetroPrompt(topic: string, location: ProjectLocation): string {
  const focus = topic.trim()
    ? `Focus topic / outline:\n${topic.trim()}`
    : "Focus topic: Full project retrospective — key ideas, architecture decisions, abandoned approaches, experiment findings, and milestones.";

  return [
    "You are helping me recover the full reasoning, decisions, and lessons learned from this project so I can write an accurate, insightful article or report.",
    "",
    focus,
    "",
    `Project memory SQLite DB: ${location.dbPath}`,
    "",
    "Please investigate using the project memory tools in a closed-loop workflow (do NOT rely on guesswork):",
    "1. Call `memory_list_sessions` (and optionally `memory_sql` over `milestones` and `git_commits`) to build a map of the project's evolution across all worktrees and branches.",
    "2. Use `memory_search` (including `include_abandoned_branches: true` and searching `summary`, `note`, `dialogue`, and `git` scopes) to locate turning points, trade-off discussions, failed attempts, and metric/error evidence.",
    "3. Use `memory_read` (with `mode: 'window'` or `mode: 'branch'`, and `include_raw_tool_output: true` when exact numbers/errors matter) to verify verbatim context before summarizing.",
    "4. Synthesize the findings into structured writing material:",
    "   - Chronological evolution & key turning points",
    "   - Major decisions (the options considered, why we chose X, and why we rejected Y)",
    "   - Instructive dead-ends / bugs / surprises worth highlighting",
    "   - Cite exact sources inline as `[session_id#entry_id]` or `[commit_sha]` so every claim is traceable.",
  ].join("\n");
}

function worktreesDirStamp(gitCommonDir: string | null): string {
  if (!gitCommonDir) return "none";
  try {
    const st = statSync(join(gitCommonDir, "worktrees"));
    return `dir:${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

function normalizeCurrentBranch(raw: string | null): string | null {
  if (!raw) return null;
  return raw.startsWith("detached@") ? null : raw;
}

export function registerMemoryExtension(
  pi: ExtensionAPI,
  options: MemoryExtensionOptions = {},
): void {
  let state: SessionState | null = null;
  let cachedWorktreeStamp: { cwd: string; stamp: string } | null = null;

  const resolveLocation = (cwd: string, force = false): ProjectLocation => {
    // Reuse the cached location, but re-check what can change mid-session: a plain
    // directory may have been `git init`ed (one failing git call to find out), and
    // a repository may have added/removed worktrees or switched branches.
    const cached =
      state && state.cwd === cwd && !force ? state.location : null;
    if (!cached) {
      const location = resolveProjectLocation(cwd);
      cachedWorktreeStamp = {
        cwd,
        stamp: worktreesDirStamp(location.gitCommonDir),
      };
      return location;
    }
    if (!cached.isGitRepo) {
      const location = resolveProjectLocation(cwd);
      cachedWorktreeStamp = {
        cwd,
        stamp: worktreesDirStamp(location.gitCommonDir),
      };
      return location;
    }

    const stamp = worktreesDirStamp(cached.gitCommonDir);
    if (
      force ||
      !cachedWorktreeStamp ||
      cachedWorktreeStamp.cwd !== cwd ||
      cachedWorktreeStamp.stamp !== stamp
    ) {
      const location = resolveProjectLocation(cwd);
      cachedWorktreeStamp = {
        cwd,
        stamp: worktreesDirStamp(location.gitCommonDir),
      };
      return location;
    }

    // Worktree membership is stable; refresh each known worktree's HEAD so
    // branch switches and explicit detached HEADs are visible without restart.
    const nextBranches = new Map(cached.worktreeBranches);
    let branchesChanged = false;
    for (const wtPath of nextBranches.keys()) {
      // Ordinary/linked worktree roots have .git; unpruned deleted directories
      // and bare repositories do not. Keep their cached value untouched.
      if (!existsSync(join(wtPath, ".git"))) continue;
      const fresh = normalizeCurrentBranch(readCurrentBranch(wtPath));
      if (fresh !== nextBranches.get(wtPath)) {
        nextBranches.set(wtPath, fresh);
        branchesChanged = true;
      }
    }
    const currentRoot = cached.gitTopLevel ?? cached.cwd;
    const currentHasGitDir = existsSync(join(currentRoot, ".git"));
    // Bare repositories have no .git directory; keep their explicit null branch.
    const freshCurrent = currentHasGitDir
      ? normalizeCurrentBranch(readCurrentBranch(cwd))
      : cached.gitBranch;
    if (
      currentHasGitDir &&
      nextBranches.has(currentRoot) &&
      nextBranches.get(currentRoot) !== freshCurrent
    ) {
      nextBranches.set(currentRoot, freshCurrent);
      branchesChanged = true;
    }
    // Explicit null (detached/unborn) must not fall back to a stale cached branch.
    return {
      ...cached,
      gitBranch: freshCurrent,
      ...(branchesChanged ? { worktreeBranches: nextBranches } : {}),
    };
  };

  const withSyncedDb = <T>(
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    opts: { force?: boolean; refreshL0?: boolean; location?: ProjectLocation },
    fn: (db: DatabaseSync, location: ProjectLocation, stats: SyncStats) => T,
  ): T => {
    const cwd = ctx.cwd;
    const extraSessionDirs: Array<{ cwd: string; sessionDir: string }> = [];
    const sessionDir = ctx.sessionManager?.getSessionDir?.();
    if (sessionDir) {
      extraSessionDirs.push({ cwd, sessionDir });
    }

    const location = opts.location ?? resolveLocation(cwd, opts.force);
    return withSyncedMemoryDb(
      {
        cwd,
        agentDir: options.agentDir,
        extraSessionDirs,
        force: opts.force,
      },
      (db, resolvedLocation, stats) => {
        if (!state || state.cwd !== cwd || opts.refreshL0) {
          const l0Context = buildL0PromptContext(db, resolvedLocation, {
            client: "pi",
          });
          state = { cwd, location: resolvedLocation, l0Context };
        } else {
          // The L0 suffix stays fixed for prompt caching; only the location moves on.
          state = { ...state, location: resolvedLocation };
        }
        return fn(db, resolvedLocation, stats);
      },
      location,
    );
  };

  const ensureSynced = (
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    opts: { force?: boolean; refreshL0?: boolean } = {},
  ): { location: ProjectLocation; stats: SyncStats } =>
    withSyncedDb(ctx, opts, (_db, location, stats) => ({ location, stats }));

  const targetWarning = (
    location: ProjectLocation,
    projectDir: string | undefined,
  ): string | undefined => {
    if (location.isGitRepo || projectDir?.trim()) return undefined;
    return `Current directory is not a git repository; using the local fallback database at ${location.dbPath}. Pass project_dir to target a repository's shared memory database.`;
  };

  const withTargetDb = <T>(
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    projectDir: string | undefined,
    fn: (db: DatabaseSync, location: ProjectLocation, stats: SyncStats) => T,
  ): T => {
    const targetCwd = resolveTargetProjectDir(projectDir, ctx.cwd);
    if (targetCwd === resolve(ctx.cwd)) {
      return withSyncedDb(ctx, {}, fn);
    }
    // Cross-directory access syncs the target database in isolation: it never
    // touches session state/L0 and never registers this session's directory in
    // the target project database.
    const location = resolveProjectLocation(targetCwd);
    return withSyncedMemoryDb(
      {
        cwd: targetCwd,
        agentDir: options.agentDir,
        extraSessionDirs: [],
      },
      fn,
      location,
    );
  };

  const syncTargetDb = (
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    projectDir: string | undefined,
  ): { location: ProjectLocation; stats: SyncStats } =>
    withTargetDb(ctx, projectDir, (_db, location, stats) => ({ location, stats }));

  const ignoreErrors = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // A broken sync must never block a turn, a compaction, or shutdown
    }
  };

  const pinNote = (
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    kind: NoteKind,
    text: string,
    opts: {
      files?: string[];
      supersedes?: string;
      status?: NoteStatus;
    } = {},
  ) => {
    const location = resolveLocation(ctx.cwd);
    const sessionId = ctx.sessionManager?.getSessionId?.() ?? null;
    const entryId = ctx.sessionManager?.getLeafId?.() ?? null;
    const gitBranch = location.gitBranch;
    const commitSha = location.isGitRepo ? readHeadSha(ctx.cwd) : null;
    const files = opts.files ?? [];
    const supersedes =
      opts.supersedes?.trim().replace(/^milestone:/, "") || null;
    const status: NoteStatus = opts.status ?? "active";
    const trimmed = text.trim();
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const pinId = `pin:${sessionId ?? "standalone"}:${entryId ?? suffix}:${suffix}`;

    // Persist durably in Pi's immutable JSONL event log (L2). The stable pinId
    // makes supersession references rebuildable from the lossless log.
    pi.appendEntry(MEMORY_NOTE_CUSTOM_TYPE, {
      kind,
      text: trimmed,
      targetEntryId: entryId,
      gitBranch,
      files,
      pinId,
      ...(commitSha ? { commitSha } : {}),
      ...(supersedes ? { supersedes } : {}),
      ...(status !== "active" ? { status } : {}),
    });

    // Sync immediately so flushed JSONL notes are indexed under their real entry
    // milestone id; fall back to an immediate SQLite insert only when the
    // session log has not been flushed to disk yet.
    const pinned = withSyncedDb(ctx, { location }, (db, _loc, stats) => {
      if (sessionId && stats.sessionsSynced > 0) {
        const indexed = db
          .prepare(
            `SELECT milestone_id, timestamp FROM milestones
             WHERE session_id = ? AND kind = ? AND summary = ?
               AND (entry_id = ? OR ? IS NULL)
             ORDER BY timestamp DESC
             LIMIT 1`,
          )
          .get(sessionId, kind, trimmed, entryId, entryId) as
          | { milestone_id: string; timestamp: string }
          | undefined;
        if (indexed) {
          return {
            milestoneId: indexed.milestone_id,
            timestamp: indexed.timestamp,
          };
        }
      }
      return insertPinNote(db, {
        sessionId,
        entryId,
        kind,
        text: trimmed,
        gitBranch,
        files,
        commitSha,
        supersedesId: supersedes,
        status,
        pinId,
      });
    });

    return { sessionId, entryId, commitSha, status, supersedes, pinned };
  };

  // --- Lifecycle hooks ---

  pi.on("session_start", (_event, ctx) => {
    ignoreErrors(() => {
      const { stats } = ensureSynced(ctx, { refreshL0: true });
      // Adopting a pre-repository database is automatic; say so once rather than
      // letting it happen invisibly.
      if (stats.legacyWorktreesImported > 0) {
        ctx.ui?.notify?.(
          `Memory: adopted ${stats.legacyWorktreesImported} session dir(s) from a pre-git database (${stats.legacyDatabases.join(", ")})`,
          "info",
        );
      }
    });
  });

  pi.on("before_agent_start", (event, ctx) => {
    let l0Context: string | undefined;
    try {
      if (!state || state.cwd !== ctx.cwd) {
        ensureSynced(ctx, { refreshL0: true });
      }
      l0Context = state?.l0Context;
    } catch {
      return;
    }
    if (!l0Context) return;
    // Session-stable L0 suffix: stays identical across turns to preserve prompt cache
    return { systemPrompt: `${event.systemPrompt}\n\n${l0Context}` };
  });

  // No per-turn sync: every memory tool and slash command calls `ensureSynced`
  // before it reads the index, so a turn that never touches memory pays nothing.
  // `before_agent_start` only syncs when the working directory changes.
  const handleSessionLifecycle = (
    _event: unknown,
    ctx: ExtensionContext,
  ): void => {
    ignoreErrors(() => ensureSynced(ctx, { refreshL0: false }));
  };
  pi.on("session_compact", handleSessionLifecycle);
  pi.on("session_tree", handleSessionLifecycle);
  pi.on("session_shutdown", handleSessionLifecycle);

  // --- Agent tools (closed-loop retrieval + pin) ---

  pi.registerTool({
    name: "memory_list_sessions",
    label: "Memory: List Sessions",
    description:
      "List indexed Pi sessions across all worktrees of the current project, with dates, branches, turn/branch counts, touched files, and milestone counts. Use this first to survey project history.",
    parameters: toolParameters({
      type: "object",
      properties: {
        branch: {
          type: "string",
          description: "Optional substring filter on git branch name.",
        },
        file: {
          type: "string",
          description: "Optional substring filter on touched file paths.",
        },
        since: {
          type: "string",
          description: "Optional ISO date/timestamp lower bound (e.g. '2026-11-01').",
        },
        until: {
          type: "string",
          description: "Optional ISO date/timestamp upper bound.",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (default 20, max 100).",
        },
        source: {
          type: "string",
          enum: [...SESSION_SOURCES],
          description: "Optional client source filter: pi, agy, or codex.",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Reads and syncs that project's shared memory database without changing this session.",
        },
      },
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        branch?: string;
        file?: string;
        since?: string;
        until?: string;
        limit?: number;
        source?: SessionSource;
        project_dir?: string;
      };
      return withTargetDb(ctx, p.project_dir, (db, location) => {
        const sessions = listSessions(db, p);
        const warning = targetWarning(location, p.project_dir);
        return jsonToolResult(
          {
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
            ...(warning ? { warning } : {}),
            count: sessions.length,
            sessions,
          },
          {
            count: sessions.length,
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
          },
        );
      });
    },
  });

  pi.registerTool({
    name: "memory_search",
    label: "Memory: Search",
    description:
      "Full-text search (SQLite FTS5 porter unicode61 + CJK 1+2-gram indexing, multi-query RRF, and substring fallback) across project sessions, abandoned branches, compaction/branch summaries, pinned notes, tool errors, and git commits. Excludes thinking blocks by default when scope='all' unless include_thinking=true. Returns ranked hits with seq, role, gitBranch, score, sessionId, and entryId for follow-up `memory_read`.",
    parameters: toolParameters({
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search keywords (supports Chinese and English). Required unless `queries` is provided.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of query variants fused with Reciprocal Rank Fusion (RRF), e.g. bilingual aliases.",
        },
        scope: {
          type: "string",
          enum: [...SEARCH_SCOPES],
          description:
            "Filter search scope (default 'all', which excludes thinking unless include_thinking=true). Use 'dialogue' for conversation, 'thinking' for reasoning blocks, 'summary' for compaction/abandoned-branch summaries, 'note' for pinned decisions/ideas, 'git' for commit history, 'tool' for touched files and tool errors.",
        },
        branch: {
          type: "string",
          description: "Optional substring filter on git branch name.",
        },
        file: {
          type: "string",
          description: "Optional substring filter on touched file paths.",
        },
        include_thinking: {
          type: "boolean",
          description:
            "Include assistant thinking blocks when scope is 'all' (default false).",
        },
        include_abandoned_branches: {
          type: "boolean",
          description:
            "Whether to include entries from abandoned /tree branches (default true).",
        },
        active_notes_only: {
          type: "boolean",
          description:
            "Exclude superseded and resolved notes from search results (default false).",
        },
        session_id: {
          type: "string",
          description: "Optional session_id to restrict search to one session.",
        },
        source: {
          type: "string",
          enum: [...SESSION_SOURCES],
          description: "Optional client source filter: pi, agy, or codex.",
        },
        since: {
          type: "string",
          description: "Optional ISO date/timestamp lower bound.",
        },
        until: {
          type: "string",
          description: "Optional ISO date/timestamp upper bound.",
        },
        limit: {
          type: "number",
          description: "Maximum hits to return (default 15, max 50).",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Searches and syncs that project's shared memory database without changing this session.",
        },
      },
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        query?: string;
        queries?: string[];
        scope?: SearchScope;
        branch?: string;
        file?: string;
        include_thinking?: boolean;
        include_abandoned_branches?: boolean;
        active_notes_only?: boolean;
        session_id?: string;
        source?: SessionSource;
        since?: string;
        until?: string;
        limit?: number;
        project_dir?: string;
      };
      const hasQuery = typeof p.query === "string" && p.query.trim().length > 0;
      const hasQueries =
        Array.isArray(p.queries) &&
        p.queries.some((q) => typeof q === "string" && q.trim().length > 0);
      if (!hasQuery && !hasQueries) {
        throw new Error(
          "memory_search requires a non-empty `query` or `queries` parameter.",
        );
      }

      return withTargetDb(ctx, p.project_dir, (db, location) => {
        const hits = searchMemory(db, {
          query: p.query,
          queries: p.queries,
          scope: p.scope,
          branch: p.branch,
          file: p.file,
          includeThinking: p.include_thinking,
          includeAbandonedBranches: p.include_abandoned_branches,
          activeNotesOnly: p.active_notes_only,
          sessionId: p.session_id,
          source: p.source,
          since: p.since,
          until: p.until,
          limit: p.limit,
        });
        const warning = targetWarning(location, p.project_dir);
        return jsonToolResult(
          {
            query: p.query,
            ...(p.queries ? { queries: p.queries } : {}),
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
            ...(warning ? { warning } : {}),
            count: hits.length,
            hits,
          },
          {
            count: hits.length,
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
          },
        );
      });
    },
  });

  pi.registerTool({
    name: "memory_read",
    label: "Memory: Read Session",
    description:
      "Read verbatim entries from a session (Pi, Agy, or Codex) around an `entry_id` or `from_seq`..`to_seq` range. Supports `mode='window'` (chronological neighbors) or `mode='branch'` (walk parentId chain to inspect an exact active or abandoned branch), plus paginated raw tool output via raw_char_offset/raw_char_limit.",
    parameters: toolParameters({
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Target session_id (from memory_list_sessions or memory_search).",
        },
        entry_id: {
          type: "string",
          description: "Anchor entry_id to center the read window or trace a branch.",
        },
        from_seq: {
          type: "number",
          description: "Start sequence number (1-based) when reading by range.",
        },
        to_seq: {
          type: "number",
          description: "End sequence number (inclusive) when reading by range.",
        },
        window: {
          type: "number",
          description: "Number of entries before/after entry_id (default 8).",
        },
        mode: {
          type: "string",
          enum: ["window", "branch"],
          description:
            "'window' reads chronological neighbors; 'branch' walks parentId ancestors of entry_id.",
        },
        include_thinking: {
          type: "boolean",
          description: "Include assistant thinking blocks (default false).",
        },
        include_raw_tool_output: {
          type: "boolean",
          description:
            "Include verbatim toolResult outputs instead of compact summaries (default false).",
        },
        raw_char_offset: {
          type: "number",
          description: "Character offset for paginated raw tool output (default 0).",
        },
        raw_char_limit: {
          type: "number",
          description: "Maximum raw characters returned per page (default 4000, max 32000).",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Reads and syncs that project's shared memory database without changing this session.",
        },
      },
      required: ["session_id"],
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        session_id: string;
        entry_id?: string;
        from_seq?: number;
        to_seq?: number;
        window?: number;
        mode?: "window" | "branch";
        include_thinking?: boolean;
        include_raw_tool_output?: boolean;
        raw_char_offset?: number;
        raw_char_limit?: number;
        project_dir?: string;
      };
      return withTargetDb(ctx, p.project_dir, (db, location) => {
        const result = readSessionEntries(db, {
          sessionId: p.session_id,
          entryId: p.entry_id,
          fromSeq: p.from_seq,
          toSeq: p.to_seq,
          window: p.window,
          mode: p.mode,
          includeThinking: p.include_thinking,
          includeRawToolOutput: p.include_raw_tool_output,
          rawCharOffset: p.raw_char_offset,
          rawCharLimit: p.raw_char_limit,
        });
        const warning = targetWarning(location, p.project_dir);
        return jsonToolResult(
          {
            ...result,
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
            ...(warning ? { warning } : {}),
          },
          {
            sessionId: result.sessionId,
            returned: result.entries.length,
            totalEntries: result.totalEntries,
            range: result.range,
            truncated: result.truncated,
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
          },
        );
      });
    },
  });

  pi.registerTool({
    name: "memory_resume",
    label: "Memory: Resume",
    description:
      "Read-only task recovery: select the active session for this worktree (or an explicit session_id/entry_id) and return the recent tail, compaction summary, abandoned branch summaries, involved files, related active notes, exact tool-call state, and verbatim [session_id#entry_id] locators. Call this when the user asks to continue prior work.",
    parameters: toolParameters({
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description:
            "Optional explicit session_id (or unambiguous prefix) to resume. Required when entry_id is given.",
        },
        entry_id: {
          type: "string",
          description:
            "Optional explicit anchor entry_id; returns that entry and its ancestors only.",
        },
        turns: {
          type: "number",
          description: "How many user turns to include in the tail (default 2, clamped 1..6).",
        },
        include_workspace: {
          type: "boolean",
          description: "Include a read-only git workspace status snapshot (default true).",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Reads and syncs that project's shared memory database without changing this session.",
        },
      },
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        session_id?: string;
        entry_id?: string;
        turns?: number;
        include_workspace?: boolean;
        project_dir?: string;
      };
      return withTargetDb(ctx, p.project_dir, (db, location) => {
        const currentDbPath = resolveLocation(ctx.cwd).dbPath;
        const currentSessionId = ctx.sessionManager?.getSessionId?.() ?? null;
        const excludeSessionIds =
          location.dbPath === currentDbPath &&
          currentSessionId &&
          p.session_id === undefined
            ? [currentSessionId]
            : [];
        const result = buildResume(db, location, {
          sessionId: p.session_id,
          entryId: p.entry_id,
          turns: p.turns,
          includeWorkspace: p.include_workspace,
          excludeSessionIds,
          client: "pi",
        });
        const warning = targetWarning(location, p.project_dir);
        return jsonToolResult(
          {
            ...result,
            ...(warning ? { warning } : {}),
          },
          {
            state: result.state,
            sessionId: result.selected?.sessionId ?? null,
            toolCallState: result.selected?.toolCallState ?? null,
            dbPath: location.dbPath,
            isGitRepo: location.isGitRepo,
          },
        );
      });
    },
  });

  pi.registerTool({
    name: "memory_sql",
    label: "Memory: Read-Only SQL",
    description: `Run a read-only SQLite SELECT query against the project memory database for custom timelines, cross-branch comparisons, or aggregations.\n\n${MEMORY_DB_SCHEMA_SUMMARY}`,
    parameters: toolParameters({
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: "Single read-only SQL query (SELECT / WITH / EXPLAIN).",
        },
        max_rows: {
          type: "number",
          description: "Maximum rows to return (default 100, max 500).",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Queries and syncs that project's shared memory database without changing this session.",
        },
      },
      required: ["sql"],
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        sql: string;
        max_rows?: number;
        project_dir?: string;
      };
      const { location } = syncTargetDb(ctx, p.project_dir);
      const result = runReadOnlySql(location.dbPath, p.sql, p.max_rows ?? 100);
      const warning = targetWarning(location, p.project_dir);
      return jsonToolResult(
        {
          rowCount: result.rows.length,
          truncated: result.truncated,
          rows: result.rows,
          dbPath: location.dbPath,
          isGitRepo: location.isGitRepo,
          ...(warning ? { warning } : {}),
        },
        {
          rowCount: result.rows.length,
          truncated: result.truncated,
          dbPath: location.dbPath,
          isGitRepo: location.isGitRepo,
        },
      );
    },
  });

  pi.registerTool({
    name: "memory_pin",
    label: "Memory: Pin Decision/Idea",
    description:
      "Attach a concise high-scent note (decision, idea, deadend, or general note) anchored to the current session entry so future article/report writing can locate this exact turning point in one hop.",
    parameters: toolParameters({
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...NOTE_KINDS],
          description: "Category of milestone note (default 'decision').",
        },
        text: {
          type: "string",
          description: "Concise note capturing the decision, idea, or dead-end and its 'why'.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional related file paths.",
        },
        supersedes: {
          type: "string",
          description:
            "Optional prior milestone_id that this note supersedes (marks the old note as superseded).",
        },
        status: {
          type: "string",
          enum: ["active", "resolved"],
          description:
            "Lifecycle status of this note (default 'active'). Use 'resolved' for closed issues or dead-ends.",
        },
        project_dir: {
          type: "string",
          description:
            "Optional target project directory (supports ~ and paths relative to the current directory). Writes cross-project notes to that project's shared memory database without changing this session.",
        },
        agent: {
          type: "string",
          description:
            "Optional author name for cross-project note writes (defaults to PI_MEMORY_AGENT or 'pi'). Same-database pins keep recording the Pi session note as before.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        kind?: NoteKind;
        text: string;
        files?: string[];
        supersedes?: string;
        status?: "active" | "resolved";
        project_dir?: string;
        agent?: string;
      };
      const kind: NoteKind = p.kind ?? "decision";
      const text = p.text.trim();
      if (!text) {
        throw new Error("Note text cannot be empty.");
      }
      if (
        p.status !== undefined &&
        p.status !== "active" &&
        p.status !== "resolved"
      ) {
        throw new Error("Note status must be 'active' or 'resolved'.");
      }

      const targetCwd = resolveTargetProjectDir(p.project_dir, ctx.cwd);
      const targetLocation = resolveProjectLocation(targetCwd);
      const currentDbPath = resolveProjectLocation(ctx.cwd).dbPath;
      const warning = targetWarning(targetLocation, p.project_dir);
      const base = {
        dbPath: targetLocation.dbPath,
        isGitRepo: targetLocation.isGitRepo,
        ...(warning ? { warning } : {}),
      };

      if (targetLocation.dbPath === currentDbPath) {
        const { sessionId, entryId, commitSha, status, supersedes, pinned } =
          pinNote(ctx, kind, text, {
            files: p.files ?? [],
            supersedes: p.supersedes,
            status: p.status,
          });
        return jsonToolResult(
          {
            pinned: true,
            kind,
            status,
            commitSha,
            ...(supersedes ? { supersedes } : {}),
            sessionId,
            entryId,
            milestoneId: pinned.milestoneId,
            timestamp: pinned.timestamp,
            ...base,
          },
          {
            kind,
            status,
            milestoneId: pinned.milestoneId,
            dbPath: base.dbPath,
            isGitRepo: base.isGitRepo,
          },
        );
      }

      // Cross-database pin: persist to the target project's notes log (the same
      // source of truth non-Pi agents use), never to this session's JSONL or
      // worktrees table.
      if (!targetLocation.isGitRepo) {
        ensureDatabaseIgnored(targetLocation.dbPath);
      }
      const agent = p.agent?.trim() || process.env.PI_MEMORY_AGENT || "pi";
      const supersedes =
        p.supersedes?.trim().replace(/^milestone:/, "") || null;
      const commitSha = targetLocation.isGitRepo
        ? readHeadSha(targetLocation.cwd)
        : null;
      const note = appendNote(targetLocation.dbPath, {
        kind,
        text,
        agent,
        gitBranch: targetLocation.gitBranch,
        cwd: targetLocation.cwd,
        files: p.files ?? [],
        commitSha,
        ...(supersedes ? { supersedes } : {}),
        status: p.status ?? "active",
      });
      syncProjectMemory(
        {
          cwd: targetLocation.cwd,
          agentDir: options.agentDir,
          extraSessionDirs: [],
        },
        targetLocation,
      );
      const milestoneId = `${NOTE_MILESTONE_PREFIX}${note.id}`;
      const status = p.status ?? "active";
      return jsonToolResult(
        {
          pinned: true,
          kind,
          status,
          commitSha,
          ...(supersedes ? { supersedes } : {}),
          agent: note.agent,
          sessionId: null,
          entryId: null,
          milestoneId,
          timestamp: note.timestamp,
          ...base,
        },
        {
          kind,
          status,
          milestoneId,
          dbPath: base.dbPath,
          isGitRepo: base.isGitRepo,
        },
      );
    },
  });

  // --- User-facing slash commands ---

  pi.registerCommand("note", {
    description:
      "Pin a concise decision/idea/deadend note anchored to the current session entry. Usage: /note [decision:|idea:|deadend:] <text>",
    handler: async (args, ctx) => {
      const parsed = parseNoteInput(args ?? "");
      if (!parsed.text) {
        ctx.ui.notify(
          "Usage: /note [decision:|idea:|deadend:] <your thought or decision>",
          "info",
        );
        return;
      }

      const { sessionId, entryId } = pinNote(ctx, parsed.kind, parsed.text);

      const ref = sessionId
        ? `${sessionId}${entryId ? `#${entryId}` : ""}`
        : "project";
      ctx.ui.notify(
        `Pinned [${parsed.kind}] @ ${ref}: ${parsed.text.slice(0, 80)}`,
        "info",
      );
    },
  });

  pi.registerCommand("timeline", {
    description:
      "Show chronological project timeline across all worktrees (sessions, notes, abandoned branches, compactions, git commits). Usage: /timeline [limit] [--no-git] [branch:<name>]",
    handler: async (args, ctx) => {
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      let limit = 30;
      let includeGit = true;
      let branch: string | undefined;

      for (const tok of tokens) {
        if (tok === "--no-git") {
          includeGit = false;
        } else if (tok.startsWith("branch:")) {
          branch = tok.slice("branch:".length);
        } else if (/^\d+$/.test(tok)) {
          limit = Number(tok);
        }
      }

      const rendered = withSyncedDb(ctx, {}, (db, location) =>
        formatTimelineText(location, getTimeline(db, { limit, includeGit, branch })),
      );
      pi.sendMessage(
        {
          customType: TIMELINE_CUSTOM_TYPE,
          content: rendered,
          display: true,
        },
        { triggerTurn: false },
      );
    },
  });

  pi.registerCommand("retro", {
    description:
      "Start a closed-loop retrospective investigation over project memory to gather traceable material for an article or report. Usage: /retro [topic or outline]",
    handler: async (args, ctx) => {
      const { location } = ensureSynced(ctx, { refreshL0: true });
      const prompt = buildRetroPrompt(args ?? "", location);
      pi.sendUserMessage(prompt);
    },
  });

  pi.registerCommand("memory-resume", {
    description:
      "Read-only resume view for the active task in this worktree. Usage: /memory-resume [session_id]",
    handler: async (args, ctx) => {
      const sessionId = (args ?? "").trim() || undefined;
      const rendered = withSyncedDb(ctx, {}, (db, location) => {
        const currentSessionId = ctx.sessionManager?.getSessionId?.() ?? null;
        const result = buildResume(db, location, {
          sessionId,
          ...(sessionId || !currentSessionId
            ? {}
            : { excludeSessionIds: [currentSessionId] }),
          client: "pi",
        });
        return formatResumeText(result);
      });
      // UI-only: never persist into the session log or model context.
      ctx.ui?.notify?.(rendered, "info");
    },
  });

  pi.registerCommand("memory-sync", {
    description:
      "Force re-sync all worktree Pi sessions and git commits into the project SQLite memory database.",
    handler: async (_args, ctx) => {
      const { stats } = ensureSynced(ctx, { force: true, refreshL0: true });
      const adopted =
        stats.legacyWorktreesImported > 0
          ? ` | adopted ${stats.legacyWorktreesImported} session dir(s) from a pre-git database`
          : "";
      ctx.ui.notify(
        `Memory synced (${stats.durationMs}ms) -> ${stats.dbPath} | ${stats.totalSessions} sessions (${stats.worktreesScanned} worktrees), ${stats.totalEntries} entries, ${stats.totalMilestones} milestones, ${stats.totalGitCommits} commits${adopted}`,
        "info",
      );
    },
  });
}
