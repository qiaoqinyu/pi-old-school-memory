import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { MEMORY_DB_SCHEMA_SUMMARY, openMemoryDb } from "./db.ts";
import { readCurrentBranch, resolveProjectLocation } from "./git.ts";
import {
  buildL0PromptContext,
  getTimeline,
  insertPinNote,
  listSessions,
  readSessionEntries,
  runReadOnlySql,
  searchMemory,
  formatTimelineText,
} from "./queries.ts";
import { MEMORY_NOTE_CUSTOM_TYPE } from "./session-parser.ts";
import { syncProjectMemory } from "./sync.ts";
import type { NoteKind, ProjectLocation, SearchScope, SyncStats } from "./types.ts";

export interface MemoryExtensionOptions {
  agentDir?: string;
}

interface SessionState {
  cwd: string;
  location: ProjectLocation;
  l0Context: string;
}

function parseNoteInput(raw: string): { kind: NoteKind; text: string } {
  const trimmed = raw.trim();
  const match = /^(decision|idea|deadend|note)\s*[:：]\s*(.+)$/is.exec(trimmed);
  if (match) {
    return {
      kind: match[1]!.toLowerCase() as NoteKind,
      text: match[2]!.trim(),
    };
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

export function registerMemoryExtension(
  pi: ExtensionAPI,
  options: MemoryExtensionOptions = {},
): void {
  let state: SessionState | null = null;

  const ensureSynced = (
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    opts: { force?: boolean; refreshL0?: boolean } = {},
  ): { location: ProjectLocation; stats: SyncStats } => {
    const cwd = ctx.cwd;
    const extraSessionDirs: Array<{ cwd: string; sessionDir: string }> = [];
    const sessionDir = ctx.sessionManager?.getSessionDir?.();
    if (sessionDir) {
      extraSessionDirs.push({ cwd, sessionDir });
    }

    // Reuse the cached location, but re-check what can change mid-session: a plain
    // directory may have been `git init`ed (one failing git call to find out), and
    // a repository may have switched branches (one git call).
    const cached =
      state && state.cwd === cwd && !opts.force ? state.location : null;
    const location = !cached
      ? resolveProjectLocation(cwd)
      : cached.isGitRepo
        ? { ...cached, gitBranch: readCurrentBranch(cwd) ?? cached.gitBranch }
        : resolveProjectLocation(cwd);

    const result = syncProjectMemory(
      {
        cwd,
        agentDir: options.agentDir,
        extraSessionDirs,
        force: opts.force,
      },
      location,
    );

    if (!state || state.cwd !== cwd || opts.refreshL0) {
      const db = openMemoryDb(result.location.dbPath);
      try {
        const l0Context = buildL0PromptContext(db, result.location);
        state = { cwd, location: result.location, l0Context };
      } finally {
        db.close();
      }
    } else {
      // The L0 suffix stays fixed for prompt caching; only the location moves on.
      state = { ...state, location: result.location };
    }

    return result;
  };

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
    files: string[] = [],
  ) => {
    const { location } = ensureSynced(ctx);
    const sessionId = ctx.sessionManager?.getSessionId?.() ?? null;
    const entryId = ctx.sessionManager?.getLeafId?.() ?? null;
    const gitBranch = location.gitBranch;

    // Persist durably in Pi's immutable JSONL event log (L2)
    pi.appendEntry(MEMORY_NOTE_CUSTOM_TYPE, {
      kind,
      text,
      targetEntryId: entryId,
      gitBranch,
      files,
    });

    // Immediately index into SQLite (L1) so it is searchable in the same turn
    const db = openMemoryDb(location.dbPath);
    try {
      const pinned = insertPinNote(db, {
        sessionId,
        entryId,
        kind,
        text,
        gitBranch,
        files,
      });
      return { sessionId, entryId, pinned };
    } finally {
      db.close();
    }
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
  for (const event of [
    "session_compact",
    "session_tree",
    "session_shutdown",
  ] as const) {
    pi.on(event, (_event, ctx) => {
      ignoreErrors(() => ensureSynced(ctx, { refreshL0: false }));
    });
  }

  // --- Agent tools (closed-loop retrieval + pin) ---

  pi.registerTool({
    name: "memory_list_sessions",
    label: "Memory: List Sessions",
    description:
      "List indexed Pi sessions across all worktrees of the current project, with dates, branches, turn/branch counts, touched files, and milestone counts. Use this first to survey project history.",
    parameters: {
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
      },
      additionalProperties: false,
    } as never,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        branch?: string;
        file?: string;
        since?: string;
        until?: string;
        limit?: number;
      };
      const { location } = ensureSynced(ctx);
      const db = openMemoryDb(location.dbPath);
      try {
        const sessions = listSessions(db, p);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { dbPath: location.dbPath, count: sessions.length, sessions },
                null,
                2,
              ),
            },
          ],
          details: { count: sessions.length, dbPath: location.dbPath },
        };
      } finally {
        db.close();
      }
    },
  });

  pi.registerTool({
    name: "memory_search",
    label: "Memory: Search",
    description:
      "Full-text search (SQLite FTS5 trigram + short-term fallback for 1-2 char CJK/English queries) across all project sessions, abandoned branches, compaction/branch summaries, pinned notes, tool errors, and git commits. Returns high-scent snippets with sessionId and entryId for follow-up `memory_read`.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords (supports Chinese and English).",
        },
        scope: {
          type: "string",
          enum: ["all", "dialogue", "thinking", "tool", "summary", "note", "git"],
          description:
            "Filter search scope (default 'all'). Use 'dialogue' for conversation, 'summary' for compaction/abandoned-branch summaries, 'note' for pinned decisions/ideas, 'git' for commit history, 'tool' for touched files and tool errors.",
        },
        include_abandoned_branches: {
          type: "boolean",
          description:
            "Whether to include entries from abandoned /tree branches (default true).",
        },
        session_id: {
          type: "string",
          description: "Optional session_id to restrict search to one session.",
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
      },
      required: ["query"],
      additionalProperties: false,
    } as never,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        query: string;
        scope?: SearchScope;
        include_abandoned_branches?: boolean;
        session_id?: string;
        since?: string;
        until?: string;
        limit?: number;
      };
      const { location } = ensureSynced(ctx);
      const db = openMemoryDb(location.dbPath);
      try {
        const hits = searchMemory(db, {
          query: p.query,
          scope: p.scope,
          includeAbandonedBranches: p.include_abandoned_branches,
          sessionId: p.session_id,
          since: p.since,
          until: p.until,
          limit: p.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { query: p.query, count: hits.length, hits },
                null,
                2,
              ),
            },
          ],
          details: { count: hits.length },
        };
      } finally {
        db.close();
      }
    },
  });

  pi.registerTool({
    name: "memory_read",
    label: "Memory: Read Session",
    description:
      "Read verbatim entries from a specific Pi session around an `entry_id` or `from_seq`..`to_seq` range. Supports `mode='window'` (chronological neighbors) or `mode='branch'` (walk parentId chain to inspect an exact active or abandoned branch).",
    parameters: {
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
      },
      required: ["session_id"],
      additionalProperties: false,
    } as never,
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
      };
      const { location } = ensureSynced(ctx);
      const db = openMemoryDb(location.dbPath);
      try {
        const result = readSessionEntries(db, {
          sessionId: p.session_id,
          entryId: p.entry_id,
          fromSeq: p.from_seq,
          toSeq: p.to_seq,
          window: p.window,
          mode: p.mode,
          includeThinking: p.include_thinking,
          includeRawToolOutput: p.include_raw_tool_output,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: {
            sessionId: result.sessionId,
            returned: result.entries.length,
            totalEntries: result.totalEntries,
            range: result.range,
            truncated: result.truncated,
          },
        };
      } finally {
        db.close();
      }
    },
  });

  pi.registerTool({
    name: "memory_sql",
    label: "Memory: Read-Only SQL",
    description: `Run a read-only SQLite SELECT query against the project memory database for custom timelines, cross-branch comparisons, or aggregations.\n\n${MEMORY_DB_SCHEMA_SUMMARY}`,
    parameters: {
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
      },
      required: ["sql"],
      additionalProperties: false,
    } as never,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as { sql: string; max_rows?: number };
      const { location } = ensureSynced(ctx);
      const result = runReadOnlySql(location.dbPath, p.sql, p.max_rows ?? 100);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                rowCount: result.rows.length,
                truncated: result.truncated,
                rows: result.rows,
              },
              null,
              2,
            ),
          },
        ],
        details: { rowCount: result.rows.length, truncated: result.truncated },
      };
    },
  });

  pi.registerTool({
    name: "memory_pin",
    label: "Memory: Pin Decision/Idea",
    description:
      "Attach a concise high-scent note (decision, idea, deadend, or general note) anchored to the current session entry so future article/report writing can locate this exact turning point in one hop.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["decision", "idea", "deadend", "note"],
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
      },
      required: ["text"],
      additionalProperties: false,
    } as never,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = (params ?? {}) as {
        kind?: NoteKind;
        text: string;
        files?: string[];
      };
      const kind: NoteKind = p.kind ?? "decision";
      const text = p.text.trim();
      if (!text) {
        throw new Error("Note text cannot be empty.");
      }

      const { sessionId, entryId, pinned } = pinNote(ctx, kind, text, p.files ?? []);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                pinned: true,
                kind,
                sessionId,
                entryId,
                milestoneId: pinned.milestoneId,
                timestamp: pinned.timestamp,
              },
              null,
              2,
            ),
          },
        ],
        details: { kind, milestoneId: pinned.milestoneId },
      };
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

      const { location } = ensureSynced(ctx);
      const db = openMemoryDb(location.dbPath);
      try {
        const items = getTimeline(db, { limit, includeGit, branch });
        const rendered = formatTimelineText(location, items);
        pi.sendMessage(
          {
            customType: "pi-old-school-memory:timeline",
            content: rendered,
            display: true,
          },
          { triggerTurn: false },
        );
      } finally {
        db.close();
      }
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
