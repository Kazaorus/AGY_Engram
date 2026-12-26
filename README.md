# AGY Engram

[English](README.md) · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

[![CI](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml/badge.svg)](https://github.com/Kazaorus/AGY_Engram/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.16%2B%20%2822.x%29%20%7C%2024%2B-339933)](package.json)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

AGY Engram is a global memory plugin for Antigravity. It stores project constraints, tasks and decisions in SQLite outside your workspace. After context compaction, it asks the agent to check completed work, failed approaches and the next action before editing code again.

## What changed

- **First-response protection.** If the host compacts during a model request, the pre-tool hook checks the transcript again. It can block a write in the first response before the recovery capsule arrives.
- **Conversation rewind.** Each conversation tracks its own recovery state, next action and file history. Discarded writes stay out of the current list of modified files.
- **Memory provenance and expiry.** Recovery prioritizes failures and decisions related to the current task. Search includes permanent rules, even those saved by older versions.
- **More reliable CLI relay.** A preview leaves the saved goal intact. Repeating an identical checkpoint no longer counts as progress. Task counts cover the full queue.

## Install and update

Use Antigravity with **Node.js 22.16 or later on the 22.x line, or Node.js 24 or later**. The installer checks the built-in `node:sqlite` module and FTS5. There are no third-party npm dependencies or build steps. Git provides revision checks. CLI relay also requires `agy`.

Run these commands in Windows PowerShell or a macOS or Linux shell.

```sh
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs --dry-run
node scripts/install.mjs
node scripts/install.mjs --verify
```

The installer copies 13 runtime files to `~/.gemini/config/plugins/agy-engram`. Restart Antigravity after the first install. To update from a separate source clone, run `git pull --ff-only` and repeat the install and verify commands. If you cloned directly into the plugin directory, run `git pull --ff-only` there instead.

> **Restart the Engram MCP server after an update.** Open the plugin details, find engram under MCP and choose Restart from its menu. You can also restart Antigravity. Check that all six tools are ready. Opening a new chat alone can reuse the old process. The installer’s `--verify` checks files on disk and cannot confirm which code the running service loaded.

To uninstall while keeping memory, remove only the plugin directory. The installer cleans obsolete `src/*.mjs` files from that directory and leaves the separate data directory in place.

## Try it

Send this request to Antigravity in a test workspace.

> Call engram_checkpoint. Record my explicit rule “Use only Node.js built-in modules” with source user. Set the focus to the parser and the next action to checking empty input. Then call engram_rehydrate and report the rule and next action without editing files.

Open a second chat in the same workspace and ask `engram_search` for “built-in modules”. The shared rule should be searchable. Resume the first chat to recover its focus and next action. Save an explicit workspace task to hand work to another conversation.

### Recover after compaction

1. `SessionStart` injects a brief summary when active state exists. `PreInvocation` reads new transcript entries and prompts the agent to checkpoint at token thresholds or after extended editing. The reminder itself does not save a checkpoint.
2. The recovery capsule lists constraints, the next action, blockers, verification evidence and recent traces. Its default budget is 10,500 characters. Follow any `engram_rehydrate(invariant_offset=N)` hint to retrieve omitted rules in full.
3. On `ACTION REQUIRED` or a `Write Gate` denial, reconcile the summary with the capsule and recheck files marked `STALE`. Call `engram_ack_rehydrate` with the current conversation ID, recovery ID and confirmed next action. Avoid retrying the write in a loop.
4. On `Transcript is behind this write`, wait for the next invocation. Transcript lag alone does not create a compaction event.

The gate covers registered write tools and selected commands. It depends on the host providing transcript and step information. By default, after three counted denials, the fourth attempt can trip the breaker once the capsule has been injected. Parallel denials before injection count once. Hook exceptions fail open. Host permissions still apply.

### Rewind a conversation

| What survives the rewind | Result |
| --- | --- |
| Compaction and acknowledgment | The gate stays open. Surviving actions and file traces remain visible. |
| Compaction only | The gate locks again with a fresh recovery ID. The old acknowledgment fails. |
| Neither | The conversation returns to the previous surviving epoch and gate state. |

Rewind does not automatically restore files or undo shared workspace memory. Discarded traces remain searchable as history. Check the files separately.

## Six MCP tools

| Tool | Purpose |
| --- | --- |
| `engram_checkpoint` | Save focus, next action, autonomy, rules, tasks, failures and decisions in one transaction. |
| `engram_pin` | Add a rule with `add` or retire it with `retire`. |
| `engram_task` | Update tasks with `upsert`, query actionable work with `ready` and archive completions with `archive_done`. |
| `engram_rehydrate` | Read the capsule or fetch complete rules from a zero-based offset. |
| `engram_ack_rehydrate` | Atomically check `conversation_id`, `recovery_id` and `confirmed_next_action`. Optionally include `summary_drift_notes`. |
| `engram_search` | Search active and historical rules, archived tasks, decisions, failures and tool traces. Filter with `kind` and `limit`. |

Every tool accepts `workspace_path`. Desktop hooks normally bind the conversation and workspace for checkpoint, pin, search, recovery and acknowledgment. For direct MCP calls, specify the path or the server will use its working directory. A checkpoint without a conversation ID writes workspace metadata.

Rule, failure and decision objects support `source`, `task_id`, `branch`, `valid_until`, `verified_at` and `git_head`. New entries default to `unknown`. Reserve `user` for explicit instructions. Use ISO 8601 timestamps with a time zone. To preserve history, give the successor a new ID and set `supersedes` to the old ID of the same kind. Reusing an ID updates the record in place. Check `memory_status` before reuse. Expired, retired and superseded entries are historical.

## CLI relay

Run from the source clone and replace `.` with your target workspace. If `agy` is missing from PATH, pass `--agy-bin` or set `AGY_BIN`.

```sh
node scripts/agy-relay.mjs --workspace . --status
node scripts/agy-relay.mjs --workspace . --goal "Verify the parser and its tests" --dry-run
node scripts/agy-relay.mjs --workspace . --goal "Verify the parser and its tests" --tasks-per-gen 2 --max-generations 4
```

The last command launches the CLI. Each generation starts a fresh process with a slice of ready tasks. Relay controls when to stop, so the interactive Stop hook stays out of the loop. Defaults are 25 minutes per generation, two stalled generations and three consecutive failures. The examples omit `--yolo`, which skips CLI permission prompts. See the [relay playbook](skills/long-run-relay/SKILL.md).

## Storage and privacy

Engram resolves the data root in this order.

1. `AGY_ENGRAM_DATA_DIR` environment variable
2. Host-provided `PLUGIN_DATA`
3. Cached pointer at `~/.gemini/cache/agy-engram-data-root.txt`
4. Default directory `~/.gemini/data/agy-engram/`

The database lives at `workspaces/<workspaceId>/state.db`. Subdirectories under a Git root share memory. Use a consistent SQLite snapshot for backups or account for uncheckpointed WAL data. Engram redacts common credential patterns and leaves historical records untouched. Paths, goals, commands and preview output can still contain private information. Keep real databases, logs and credentials out of version control.

Override defaults in `config.json` under the data root.

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500,
  "coldStartMaxChars": 2800
}
```

## Tests and references

```sh
npm test
node --test
```

[Technical specification (Chinese)](docs/SPEC.md) · [Desktop regression guide (Chinese)](docs/DESKTOP-REGRESSION.md) · [Apache 2.0 license](LICENSE)
