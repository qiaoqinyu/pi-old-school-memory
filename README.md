# pi-old-school-memory

Bitter-lesson-friendly project memory extension for [Pi](https://github.com/earendil-works/pi), inspired by [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).

Instead of prematurely compressing every conversation turn into lossy facts or background summaries, `pi-old-school-memory` treats Pi's immutable JSONL session logs and Git history as the lossless source of truth (**L2**), maintains a rebuildable SQLite + FTS5 high-scent index (**L1**) shared across all Git worktrees of a project, and exposes closed-loop retrieval tools so the agent can reconstruct exact decisions, abandoned branches, and experiment details on demand—especially when writing project articles or reports.

## Architecture

- **L2 (Lossless Event Log)**: Pi's native `~/.pi/agent/sessions/--<path>--/*.jsonl` files (tree-structured with `parentId`, `compaction`, `branch_summary`, `label`, and custom notes) + `git log`.
- **L1 (High-Scent Index)**: Local SQLite database powered by Node's built-in `node:sqlite` (zero external dependencies) with WAL mode and FTS5 `trigram` full-text search (plus automatic fallback for 1–2 character CJK/English terms). The schema is created once and versioned with `PRAGMA user_version`.

Timestamps are stored as UTC ISO-8601 across sessions, entries and Git commits, so date filters and ordering compare directly. A date-only `since`/`until` value covers that whole day.

Session logs are append-only, so the index follows the same rule. When the stored rows are a prefix of the freshly parsed entries, only the new tail is written; a rewritten or truncated log falls back to a full rebuild, and `/memory-sync` forces one. Re-indexing a 2.85MB session costs about 35ms this way against roughly 220ms for a full rewrite of the same session. The index is refreshed when a tool or slash command reads it, not on every turn.
- **L0 (Minimal Hot Cache)**: A compact, session-stable `<project_memory>` suffix appended via `before_agent_start` (preserving KV / Prompt Cache) with counts, recent sessions, and recent pinned notes.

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
| `memory_list_sessions` | Survey sessions across all worktrees with dates, branches, turn/branch counts, touched files, and milestone counts. |
| `memory_search` | Hybrid FTS5 (`trigram`) + short-term search across `dialogue`, `thinking`, `tool`, `summary`, `note`, and `git` scopes (includes abandoned `/tree` branches by default). |
| `memory_read` | Verbatim replay around an `entry_id` or `from_seq..to_seq` window, or `mode="branch"` to walk an exact active/abandoned `parentId` chain. Reports the `range` it actually read and whether it was `truncated`. |
| `memory_sql` | Read-only SQLite `SELECT` / `WITH` queries for cross-branch timelines and custom aggregations. |
| `memory_pin` | Anchor a concise `decision`, `idea`, `deadend`, or `note` to the current session entry (persisted to Pi's JSONL and indexed immediately). |

## Command Line (any agent)

Agents that are not Pi, such as agy or Claude Code, use the same database through `bin/pi-memory.ts`. Run it from anywhere inside the project; it finds the database the same way the extension does and syncs before every command. Read commands print JSON.

```bash
pi-memory search "<query>" [--scope note] [--active-only]
pi-memory sessions | read <session-id> --entry <id> | timeline | sql "<SELECT ...>" | schema
pi-memory pin decision "<conclusion and why>" --agent <name> [--files a,b]
pi-memory sync [--force]
```

`pi-memory` on `PATH` is a two-line shell wrapper that runs `node bin/pi-memory.ts`. Notes pinned from the command line are appended to `<database>.notes.jsonl` next to the database. That log, like Pi's session logs, is the source of truth: the index can be deleted and rebuilt without losing a note. Notes are append-only.

## Slash Commands

- `/note [decision:|idea:|deadend:] <text>` — Pin a thought or decision without interrupting your workflow.
- `/timeline [limit] [--no-git] [branch:<name>]` — Zero-LLM-cost chronological project skeleton across all worktrees and commits.
- `/retro [topic or outline]` — Launch a closed-loop retrospective investigation that produces traceable article/report material cited as `[session_id#entry_id]` and `[commit_sha]`.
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

To give other agents the `pi-memory` command, put a wrapper on `PATH`:

```sh
#!/bin/sh
exec node /path/to/pi-old-school-memory/bin/pi-memory.ts "$@"
```

## Development & Tests

Requires Node `>=22.18.0`, which runs TypeScript directly and ships `node:sqlite`. Tested on Node 24. There are no runtime dependencies.

```bash
npm test
```

## License

MIT
