# pi-old-school-memory

Bitter-lesson-friendly project memory extension for [Pi](https://github.com/earendil-works/pi), inspired by [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).

Instead of prematurely compressing every conversation turn into lossy facts or background summaries, `pi-old-school-memory` treats Pi's immutable JSONL session logs and Git history as the lossless source of truth (**L2**), maintains a rebuildable SQLite + FTS5 high-scent index (**L1**) shared across all Git worktrees of a project, and exposes closed-loop retrieval tools so the agent can reconstruct exact decisions, abandoned branches, and experiment details on demand—especially when writing project articles or reports.

## Architecture

- **L2 (Lossless Event Log)**: Pi's native `~/.pi/agent/sessions/--<path>--/*.jsonl` files (tree-structured with `parentId`, `compaction`, `branch_summary`, `label`, and custom notes) + `git log`. Raw tool outputs are read directly from JSONL by recorded `(byte_offset, byte_length)` instead of being duplicated in SQLite.
- **L1 (High-Scent Index)**: Local SQLite database powered by Node's built-in `node:sqlite` (zero external dependencies) with WAL mode, indexed `fts_docs` metadata, and contentless FTS5 `porter unicode61` full-text search with CJK 1+2-gram indexing, multi-query Reciprocal Rank Fusion (RRF), and substring fallback. The schema is versioned with `PRAGMA user_version` (Schema v5, with sequential in-place migration from v3/v4 and a future-version guard). It also indexes lossless Agy and Codex CLI conversations (with source attribution, subagent metadata, template projection, and source-aware tool-call reconciliation) alongside Pi sessions.

Timestamps are stored as UTC ISO-8601 across sessions, entries and Git commits, so date filters and ordering compare directly. A date-only `since`/`until` value covers that whole day.

Session logs are append-only, so the index follows the same rule. Tail sync verifies head/tail entry hashes and reads only newly appended bytes `[synced_byte_offset, fileSize)`; a rewritten or truncated log falls back to a full rebuild, and `/memory-sync` forces one. The index is refreshed when a tool or slash command reads it, not on every turn.

`/timeline` custom messages stay in the lossless session log and remain readable with `memory_read`, but they are not indexed into dialogue FTS. To clear `/timeline` messages indexed by older versions and compact the database, run `/memory-sync` or `pi-old-school-memory sync --force` while the project memory is idle.
- **L0 (Minimal Hot Cache)**: A compact, session-stable `<project_memory>` suffix appended via `before_agent_start` (preserving KV / Prompt Cache) with counts, branch-aware recent sessions (prioritizing the current branch), and active pinned notes (prioritizing `decision`/`deadend`, excluding `superseded`/`resolved`, and flagging code-drift staleness when later commits modify cited files). Dynamic fields are sanitized before truncation, raw first-user messages stay out of system prompts, hard `maxChars` budgets include wrapper tags, and read instructions match the active client (`pi` tools vs `pi-old-school-memory` CLI).

### Storage Location (Multi-Worktree Friendly)

- **Git repository (including any linked worktree or bare repo)**:
  `<git-common-dir>/pi-old-school-memory/memory.sqlite` (e.g., `<repo>/.git/pi-old-school-memory/memory.sqlite`)
  - Shared automatically across all worktrees of the same repository.
  - Naturally ignored by Git (no `.gitignore` changes needed).
  - Deleting a temporary worktree never loses its indexed sessions or decisions.
- **Non-Git directory**: the nearest ancestor of the working directory that already holds `.pi/old-school-memory.sqlite`, otherwise `<cwd>/.pi/old-school-memory.sqlite`
  - Starting Pi from a subdirectory reuses the project database instead of creating a second, disconnected index.
  - The search stops before `$HOME`, so a project never adopts the database that belongs to the home directory itself.
  - A `.pi/.gitignore` covering the database is written automatically, so a later `git init` cannot commit it.

### Moving a plain directory into a repository

Once a directory becomes a Git repository the index moves to `.git/pi-old-school-memory/memory.sqlite`. Sessions recorded from the repository root are re-indexed from their JSONL logs on the next sync. Sessions recorded from a *subdirectory* live in a session directory keyed by that subdirectory, which only the old `.pi/old-school-memory.sqlite` knew about.

This is handled automatically. Before each scan, the sync looks for `.pi/old-school-memory.sqlite` in the working directory and its parents up to the repository root, copies the session directories that database had registered, and rebuilds those sessions from their logs on the same pass. Pi shows a one-line notice the first time it happens. Nothing is copied row by row, the old database is left untouched and can be deleted afterwards, and neither a database outside the repository nor a registration pointing outside it (for example in a folder copied from another project) is adopted.

## Tools Exposed to Pi

| Tool | Purpose |
| --- | --- |
| `memory_list_sessions` | Survey sessions across all worktrees with dates, branches, sources (`pi`/`agy`/`codex`), subagent state, turn/branch counts, touched files, and milestone counts. |
| `memory_search` | FTS5 `porter unicode61` + CJK 1+2-gram search with multi-query RRF, `branch`/`file`/`source` filters, `include_thinking` opt-in, `active_notes_only` filter, and zero-LLM note staleness metadata across `dialogue`, `thinking`, `tool`, `summary`, `note`, and `git` scopes. |
| `memory_read` | Verbatim replay around an `entry_id` or `from_seq..to_seq` window, or `mode="branch"` to walk an exact active/abandoned `parentId` chain. Reads raw tool outputs directly from L2 JSONL byte offsets on demand with `raw_char_offset` / `raw_char_limit` pagination (default 4,000, max 32,000 chars per page). |
| `memory_resume` | One read-only call to recover the active task in the current worktree: selected session, recent tail, compaction and abandoned-branch summaries, involved files, related active notes, exact pending/settled tool-call state verified against raw JSONL, and `[session_id#entry_id]` locators. Reports ambiguity instead of guessing when concurrent or tied sessions overlap. |
| `memory_sql` | Read-only SQLite `SELECT` / `WITH` queries (requiring bounded recursion for `WITH RECURSIVE`) for cross-branch timelines and custom aggregations. |
| `memory_pin` | Anchor a concise `decision`, `idea`, `deadend`, or `note` to the current session entry with automatic `commit_sha` capture, optional `supersedes` (marking prior notes `superseded`), and `status` (`active` \| `resolved`). |

## Command Line (any agent)

Agents that are not Pi, such as agy or Claude Code, use the same database through `bin/pi-old-school-memory.ts`. Run it from anywhere inside the project; it finds the database the same way the extension does and syncs before every command. Read commands print JSON.

```bash
pi-old-school-memory search "<query>" [--queries "q1|q2"] [--scope note] [--branch B] [--file F] [--source agy|codex|pi] [--include-thinking] [--active-only] [--active-notes-only]
pi-old-school-memory sessions --source agy|codex|pi | read <session-id> --entry <id> [--raw] [--raw-offset N] [--raw-limit N] | timeline | sql "<SELECT ...>" | schema
pi-old-school-memory resume [--session ID] [--entry ID] [--turns N] [--client pi|agy|codex]
pi-old-school-memory context [--client pi|agy|codex] [--max-chars N] [--hook]
pi-old-school-memory pin decision "<conclusion and why>" --agent <name> [--files a,b] [--supersedes <id>] [--status active|resolved]
pi-old-school-memory sync [--force]
```

`pi-old-school-memory` on `PATH` is a two-line shell wrapper that runs `node bin/pi-old-school-memory.ts`. Notes pinned from the command line are appended to `<database>.notes.jsonl` next to the database. That log, like Pi's session logs, is the source of truth: the index can be deleted and rebuilt without losing a note. Notes are append-only.

Agy (`~/.gemini/antigravity-cli`) and Codex (`~/.codex`) sessions are discovered read-only, attributed to a project by the nearest Git `git-common-dir` (so nested repositories never leak into a parent and cross-repo multi-URI chats are quarantined), and indexed during sync. Override locations with `PI_MEMORY_AGY_DIR` / `PI_MEMORY_CODEX_DIR` or disable discovery with `PI_MEMORY_DISABLE_EXTERNAL=1`. `context --hook` is strictly read-only and accepts both Schema v4 and v5 databases.

## Slash Commands

- `/note [decision:|idea:|deadend:] <text>` — Pin a thought or decision without interrupting your workflow.
- `/timeline [limit] [--no-git] [branch:<name>]` — Zero-LLM-cost chronological project skeleton across all worktrees and commits.
- `/retro [topic or outline]` — Launch a closed-loop retrospective investigation that produces traceable article/report material cited as `[session_id#entry_id]` and `[commit_sha]`.
- `/memory-resume [session_id]` — UI-only read-only resume view for the active task in this worktree; never writes to the session log or model context.
- `/memory-sync` — Force a full re-sync of all registered worktree sessions and Git commits. Also compacts the database: a full re-index rewrites every row, and FTS5 keeps the superseded index segments, so the file grows by roughly 20MB per re-index until the segments are merged and the database is vacuumed (`optimize` + `VACUUM`, about 1s on a 170MB database).

## Installation

From GitHub:

```bash
pi install git:github.com/qiaoqinyu/pi-old-school-memory
```

Or from a local checkout, by path in `~/.pi/agent/settings.json`:

```json
{
  "packages": ["/path/to/pi-old-school-memory"]
}
```

To give other agents the `pi-old-school-memory` command, put a wrapper on `PATH`:

```sh
#!/bin/sh
exec node /path/to/pi-old-school-memory/bin/pi-old-school-memory.ts "$@"
```

## Development & Tests

Requires Node `>=22.18.0`, which runs TypeScript directly and ships `node:sqlite`. Tested on Node 24. There are no runtime dependencies.

```bash
npm test
```

## License

MIT
