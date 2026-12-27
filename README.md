# AGY Engram (`agy-engram`)

[English](README.md) · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

[![0.2.0](https://img.shields.io/badge/AGY_Engram-0.2.0-blue)](CHANGELOG.md)
[![CI](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml/badge.svg)](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B%20%2822.x%29%20%7C%2024%2B-339933)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue)](.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

AGY Engram is a global memory plugin for Antigravity. It stores project constraints, tasks and decisions in SQLite outside your workspace. After context compaction, it asks the agent to check completed work, failed approaches and the next action before editing code again.

---

## Why AGY Engram?

A long coding session can lose details during automatic compaction or `/compact`. For example, the summary might say “the parser is fixed” but omit the failing input, the test that passed and the constraint against adding dependencies. Engram keeps that evidence available across model requests.

- **One installation for all projects.** The global plugin uses Node.js built-ins. It stores memory outside the repository by default, without creating `.agents/` or editing the global Gemini instructions.
- **Shared project memory, separate conversations.** Tasks, pinned rules, failures and decisions belong to the workspace. Each conversation has its own focus, next action, observed writes and recovery state.
- **Checkpoint reminders.** At 160K and 210K effective tokens, or after 45 steps with code edits, Engram prompts the agent to save progress. These thresholds are configurable.
- **Recovery after compaction.** Engram reads new transcript entries and detects both explicit compaction steps and sharp token drops. It assembles a recovery capsule and checks protected writes, including a write requested in the first response after automatic compaction.
- **Safe continuation after an edit or rewind.** Engram reconstructs the surviving next action and file history, resets the token peak and invalidates acknowledgments from discarded steps.
- **Fresh-context CLI relay.** For longer jobs, a new `agy` process can pick up the next group of ready tasks from the same database. Timeouts, repeated errors and stalled progress bound each run.

---

## Architecture

```mermaid
flowchart TD
    T["transcript.jsonl"] --> P["PreInvocation · detect compaction and rewind"]
    T --> G["PreToolUse · check again before writes"]
    P <-->|"Cursor and gate"| D[("Workspace SQLite · WAL + FTS5")]
    G <--> D
    P -->|"Reminder or recovery capsule"| A["Antigravity agent"]
    A -->|"Protected write request"| G
    G -->|"Allow or deny"| H["Antigravity host"]
    H -->|"Tool result"| O["PostToolUse · record traces and steps"]
    O --> D
    A <-->|"Six tools loaded on demand"| M["Stdio MCP server"]
    M <-->|"Checkpoint, search, recovery and atomic ACK"| D
    R["CLI relay"] <--> D
```

---

## Prerequisites

Use Antigravity with **Node.js 22.16 or later on the 22.x line, or Node.js 24 or later**. The installer checks the built-in `node:sqlite` module and FTS5. There are no third-party npm dependencies or build steps. Git provides revision checks. CLI relay also requires `agy`.

---

## Installation

### Option 1 · Built-in installer (recommended)

Run these commands in Windows PowerShell or a macOS or Linux shell.

```sh
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs --dry-run
node scripts/install.mjs
node scripts/install.mjs --verify
```

The installer validates the manifests and copies 13 runtime files into `~/.gemini/config/plugins/agy-engram`. Tests and documentation stay in the source clone.

### Option 2 · Clone directly into the global plugin directory

For a new installation, you can keep the entire repository in the plugin directory. Choose only one installation method.

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git ~/.gemini/config/plugins/agy-engram
```

Restart Antigravity after installation. Check that the engram MCP server lists all six tools.

### Updating and uninstalling

If you used the installer, run `git pull --ff-only` in your source clone and repeat the install and verify commands. For a direct clone, run `git pull --ff-only` in the plugin directory. Back up the data root before upgrading. The first normal open adds missing tables and views to older databases.

> **Restart the Engram MCP server after an update.** Open the plugin details, find engram under MCP and choose Restart from its menu. You can also restart Antigravity. Check that all six tools are ready. Opening a new chat alone can reuse the old process. The installer’s `--verify` checks files on disk and cannot confirm which code the running service loaded.

To uninstall while keeping memory, remove only the plugin directory. The installer cleans obsolete `src/*.mjs` files from that directory and leaves the separate data directory in place.

---

## Try it

Send this request to Antigravity in a test workspace.

> Call engram_checkpoint. Record my explicit rule “Use only Node.js built-in modules” with source user. Set the focus to the parser and the next action to checking empty input. Then call engram_rehydrate and report the rule and next action without editing files.

Open a second chat in the same workspace and ask `engram_search` for “built-in modules”. The shared rule should be searchable. Resume the first chat to recover its focus and next action. Save an explicit workspace task to hand work to another conversation.

---

## MCP tools (six, loaded on demand)

Every tool accepts `workspace_path`. Desktop hooks normally bind the conversation and supply a missing workspace path for checkpoint, pin, search, recovery and acknowledgment. For direct MCP calls, specify the path or the server will use its working directory. A checkpoint without a conversation ID writes workspace metadata.

| Tool | Purpose |
| :--- | :--- |
| `engram_checkpoint` | Save `focus`, `next_action`, `autonomous_mode`, `invariants_add`, `tasks_upsert`, `failures_add` and `decisions_add` in one transaction. |
| `engram_pin` | Pin a rule with `action="add"` or retire it with `action="retire"`. Retired rules remain searchable. |
| `engram_task` | Maintain a task dependency graph with `upsert`, list tasks whose dependencies are satisfied with `ready`, and archive completions with `archive_done`. |
| `engram_rehydrate` | Retrieve a recovery capsule with live Git information. Request a page of complete rules with a zero-based `invariant_offset`. |
| `engram_ack_rehydrate` | Validate `conversation_id`, the single-use `recovery_id` and a nonempty `confirmed_next_action`. Save that action and unlock together. Optionally record `summary_drift_notes`. |
| `engram_search` | Search active and historical rules, archived tasks, decisions, failures and tool traces via FTS5. Narrow results with `kind` and `limit`. |

### Memory history and search

Search includes permanent rules saved before they were indexed. When full-text search finds no match for a query containing Chinese characters, Engram tries a substring search.

Rule, failure and decision objects support `source`, `task_id`, `branch`, `valid_until`, `verified_at` and `git_head`. New entries default to `unknown`. Reserve `user` for explicit instructions. Use ISO 8601 timestamps with a time zone. To preserve history, give the successor a new ID and set `supersedes` to the old ID of the same kind. Reusing an ID updates the record in place. Check `memory_status` before reuse. Expired, retired and superseded entries are historical.

---

## Lifecycle Hooks

[hooks.json](hooks.json) registers five lifecycle events. Each hook reads JSON from stdin and returns the host’s protojson response.

| Hook | Behavior |
| :--- | :--- |
| `SessionStart` | Return `{}` when there is nothing to resume. Otherwise inject a cold-start summary with a default budget of 2,800 characters. |
| `PreInvocation` | Read new bytes of `transcript.jsonl`, capture the initial goal, issue reminders and reconcile compaction or rewind before the next model request. |
| `PreToolUse` | Resolve direct and wrapped `call_mcp_tool` calls. Recheck the transcript before protected edits or commands. Allow known artifact-only edits and allowlisted commands. |
| `PostToolUse` | Record tool outcomes in `auto_trace`, align committed actions with host steps and refresh cached Git state periodically. The MCP server handles unlocking in the ACK transaction. |
| `Stop` | In autonomous mode, prompt an idle agent to continue pending or in-progress tasks up to twice by default. Task or verification changes reset the counter. Relay controls its own stops. |

### What goes into the recovery capsule?

The capsule starts with the recovery instructions and original goal (P0). It reserves room for the next action when listing pinned rules (P1), then shows focus and blockers (P2), completions grouped by verification evidence (P3), relevant failures (P4), observed edits, commands and decisions (P5), and ready tasks (P6).

Failures and decisions linked to current tasks, dependencies, edited files, branch or conversation rank higher. A `STALE` flag means the recorded file state or Git revision changed. Failed writes are excluded from observed modifications.

### Recover after compaction

1. `SessionStart` injects a brief summary when active state exists. `PreInvocation` reads new transcript entries and prompts the agent to checkpoint at token thresholds or after extended editing. The reminder itself does not save a checkpoint.
2. The recovery capsule lists constraints, the next action, blockers, verification evidence and recent traces. Its default budget is 10,500 characters. Follow any `engram_rehydrate(invariant_offset=N)` hint to retrieve omitted rules in full.
3. On `ACTION REQUIRED` or a `Write Gate` denial, call `engram_rehydrate` if the capsule has not arrived. Reconcile the summary with the capsule and recheck files marked `STALE`. Call `engram_ack_rehydrate` with the current conversation ID, recovery ID and confirmed next action. Avoid retrying the write in a loop.
4. On `Transcript is behind this write`, wait for the next invocation. Transcript lag alone does not create a compaction event.

The gate covers `edit_file`, `write_file`, `mcp_agy-fast_fast_apply_edits` and selected `run_command` calls. It depends on the host providing transcript and step information. By default, after three counted denials, the fourth attempt can trip the breaker once the capsule has been injected. Parallel denials before injection count once. Hook exceptions fail open. Host permissions still apply.

### Rewind a conversation

| What survives the rewind | Result |
| --- | --- |
| Compaction and acknowledgment or breaker release | The gate stays open. Surviving actions and file traces remain visible. |
| Compaction only | The gate locks again with a fresh recovery ID. The old acknowledgment fails. |
| Neither | The conversation returns to the previous surviving epoch and gate state. |

Rewind does not automatically restore files or undo shared workspace memory. Discarded traces remain searchable as history. Check the files separately.

---

## Fresh-Context CLI Relay (`scripts/agy-relay.mjs`)

When a conversation reaches two compactions with work pending, its capsule can show `[RELAY_ADVISORY]`. The [relay playbook](skills/long-run-relay/SKILL.md) explains how to split a long job into dependent tasks. Each generation starts a fresh `agy` process with the capsule and a bounded group of ready tasks.

From the source clone, replace the workspace path below. The first command reports status. The second previews the prompt without starting `agy`, creating a workspace database or persisting a goal. The final command starts the relay.

**macOS / Linux**

```bash
node scripts/agy-relay.mjs --workspace "/path/to/repo" --status
node scripts/agy-relay.mjs --workspace "/path/to/repo" --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace "/path/to/repo" \
  --goal "Verify the parser and its tests" \
  --max-generations 12 \
  --tasks-per-gen 2 \
  --gen-timeout-min 25 \
  --max-stall-gens 2 \
  --max-failures 3
```

**Windows (PowerShell)**

```powershell
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --status
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" `
  --goal "Verify the parser and its tests" `
  --max-generations 12 `
  --tasks-per-gen 2 `
  --gen-timeout-min 25 `
  --max-stall-gens 2 `
  --max-failures 3
```

Use `--agy-bin` or `AGY_BIN` if `agy` is outside PATH. Choose a supported model with `--model`. The optional `--yolo` flag skips CLI permission prompts. An explicit `--goal` takes priority over `--goal-file` and the saved goal.

Relay checks the entire queue. Task or verification changes, meaningful checkpoint changes and new commits count as progress. Listing ready tasks or repeating an identical checkpoint does not reset the stall counter.

### Relay exit codes

| Code | Status | Meaning |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | All tasks are done or archived. Successful help, status and preview commands also return 0. |
| `1` | `USAGE_ERROR` | Invalid arguments or no tasks and no goal. |
| `2` | `STALLED` | No work is ready or the stall limit was reached. |
| `3` | `ERROR_LIMIT` | The failure or timeout limit was reached, or the last process failed after marking all tasks complete. |
| `4` | `MAX_GENERATIONS` | The generation limit was reached with unfinished tasks. |

---

## Storage Isolation & Configuration

Engram resolves the data root in this order.

1. `AGY_ENGRAM_DATA_DIR` environment variable
2. Host-provided `PLUGIN_DATA`
3. Cached pointer at `~/.gemini/cache/agy-engram-data-root.txt`
4. Default directory `~/.gemini/data/agy-engram/`

Engram caches `PLUGIN_DATA` in the pointer file so the CLI can locate the same data. It uses the first 16 hexadecimal characters of the SHA-256 hash of the canonical Git root, or the directory path outside Git, as the workspace ID. Conversation cursors live in SQLite. Old JSON cursors are migration inputs.

```text
<DATA_ROOT>/
├── config.json                              # Optional threshold overrides
├── registry.json                            # Workspace ID -> canonical path map
├── cursors/                                 # Legacy JSON cursors
└── workspaces/<workspaceId>/
    ├── state.db                             # SQLite WAL + FTS5 ground truth
    └── relay-logs/
        ├── gen-001.log
        ├── latest-summary.json
        └── relay-summary.json
```

The database lives at `workspaces/<workspaceId>/state.db`. Subdirectories under a Git root share memory. Use a consistent SQLite snapshot for backups or account for uncheckpointed WAL data. Engram redacts common credential patterns and leaves historical records untouched. Paths, goals, commands and preview output can still contain private information. Keep real databases, logs and credentials out of version control.

Override defaults in `config.json` under the data root.

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "tokenCliffMinPeak": 80000,
  "tokenCliffDropRatio": 0.7,
  "tokenCliffMinDelta": 30000,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500,
  "coldStartMaxChars": 2800,
  "maxPinnedInvariants": 15
}
```

---

## Development & Testing

```sh
npm test
node --test
node scripts/install.mjs --dry-run
```

[Technical specification (Chinese)](docs/SPEC.md) · [Desktop regression guide (Chinese)](docs/DESKTOP-REGRESSION.md)

---

## License

Licensed under the [Apache License 2.0](LICENSE).
