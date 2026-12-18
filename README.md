# AGY Engram (`agy-engram`)

[English](README.md) | [简体中文](README.zh-CN.md)

[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-blue)](#)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**Zero-dependency global Antigravity plugin for compaction-resilient memory, deterministic recovery capsules, write-gated reconciliation, conversation rewind safety, and unattended fresh-context CLI relay.**

---

## Why AGY Engram?

Long-running agent sessions degrade when context compaction summarizes away hard constraints, verified completions, or failed approaches—causing the agent to repeat dead ends or edit code blindly right after `/compact`.

**AGY Engram** provides a self-contained external ground-truth memory and hook defense layer that activates automatically across every project without polluting your repositories:

- **Zero Workspace Pollution**: Stores all state in a global, workspace-hashed SQLite database (`node:sqlite` WAL + FTS5) under `~/.gemini/data/agy-engram/` (or `PLUGIN_DATA`). Never creates `.agents/` files inside your repositories and never modifies `~/.gemini/GEMINI.md`.
- **Zero Runtime Dependencies**: Pure Node.js (`>= 22.5`) ESM using built-in `node:sqlite`. No `npm install`, no build step, no external binaries.
- **Compaction Self-Healing Loop**:
  - **Pre-Compaction Evacuation**: One-shot soft (`160K` tokens), hard (`210K` tokens), and 45-step checkpoint nudges before context wraps.
  - **Dual-Signal Detection**: Millisecond incremental tail-reading of `transcript.jsonl` detecting both explicit `CHECKPOINT`/`COMPACTION` steps (Signal A) and sudden prompt-token cliffs (Signal B).
  - **Deterministic `<= 3,000`-Token Recovery Capsule**: Strictly prioritized P0–P6 assembly guaranteeing zero truncation of pinned invariants (P1), verified completions (P3), rejected failures (P4), mechanical tool traces, and automatic `[STALE]` file freshness flags on past decisions (P5).
  - **Write Gate + 3-Strike Circuit Breaker**: After compaction, `PreToolUse` allows reads, artifact edits, and whitelisted read-only shell commands while blocking workspace code writes until the agent calls `engram_ack_rehydrate` (with an automatic 4th-attempt circuit breaker to prevent autonomous deadlocks).
- **Conversation Rewind / Message Edit Safety**: Detects `step_index` regression in Antigravity's append-only `transcript.jsonl` (plus `initialNumSteps` shrink) and reconciles structured `compactionHistory`—re-locking the gate and re-injecting the capsule if rewound before acknowledgment, unlocking if rewound before compaction, and preventing false token-cliff alerts.
- **Unattended Fresh-Context CLI Relay (`scripts/agy-relay.mjs`)**: Spawns clean 0-token `agy` generations sliced from the SQLite task DAG with automatic stall, error, and timeout circuit breakers.

---

## Architecture

```mermaid
flowchart TD
    T["transcript.jsonl (Append-Only)"] --> H["PreInvocation Hook (< 10ms tail-read)"]
    H -->|"160K / 210K tokens"| W["One-shot Checkpoint Nudge"]
    H -->|"CHECKPOINT / Token Cliff / Rewind"| DB[("Global Isolated SQLite WAL + FTS5")]
    DB --> C["Deterministic <= 3,000-token Capsule (P0-P6 + STALE Check)"]
    C -->|"injectSteps + Lock Gate"| M["Antigravity Agent"]
    M -->|"edit_file / write_file"| G["PreToolUse Write Gate (3-Strike Breaker)"]
    M -->|"engram_ack_rehydrate"| P["PostToolUse: Immediate Unlock + Passive Trace"]
    DB <-->|"6 Eager MCP Tools"| MCP["Zero-Dep Stdio MCP Server"]
    DB <-->|"Fresh 0-Token Generations"| R["scripts/agy-relay.mjs"]
```

---

## Prerequisites

- **Node.js `>= 22.5.0`** (with built-in `node:sqlite` and FTS5 support)
- **Antigravity** (Desktop, IDE, or CLI) on Windows, macOS, or Linux

---

## Installation

### Option 1: Clone & Run the Built-in Installer (Recommended)

The installer validates your Node.js version and plugin manifests, then copies only the 13 runtime files into `~/.gemini/config/plugins/agy-engram` (excluding `tests/` and `docs/`).

**macOS / Linux (`bash` / `zsh`):**

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs
node scripts/install.mjs --verify
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/Kazaorus/AGY_Engram.git
cd AGY_Engram
node scripts/install.mjs
node scripts/install.mjs --verify
```

### Option 2: Direct Clone into the Antigravity Plugins Directory

```bash
git clone https://github.com/Kazaorus/AGY_Engram.git ~/.gemini/config/plugins/agy-engram
```

After installation, **restart Antigravity** (or reload plugins and start a new conversation). AGY Engram stays completely silent in unused workspaces (`{}`) and activates automatically when Engram tools are used or context compaction occurs.

### Updating & Uninstalling

- **Update**: `git pull` in your clone and re-run `node scripts/install.mjs` (automatically cleans stale `src/*.mjs` files while preserving your SQLite databases).
- **Uninstall**: Remove `~/.gemini/config/plugins/agy-engram` (and optionally delete `~/.gemini/data/agy-engram` if you also want to erase stored workspace memories).

---

## MCP Tools (6 Eager Tools)

All tools accept an optional `workspace_path` (defaults to the current workspace root).

| Tool | Purpose |
| :--- | :--- |
| `engram_checkpoint` | One-shot atomic batch persistence of `focus`, `next_action`, `autonomous_mode`, `invariants_add`, `tasks_upsert`, `failures_add`, and `decisions_add`. |
| `engram_pin` | Pin a non-negotiable invariant (`action="add"`) or explicitly retire an obsolete one (`action="retire"`, auto-archived into FTS5). |
| `engram_task` | Manage the dependency-aware task DAG (`action="upsert"`, `action="ready"`, `action="archive_done"`). |
| `engram_rehydrate` | On-demand retrieval of the latest full Ground-Truth Recovery Capsule with live Git state and `[STALE]` decision checks. |
| `engram_ack_rehydrate` | Acknowledge reconciliation of the injected Recovery Capsule after compaction (records `confirmed_next_action` and optional `summary_drift_notes`) and immediately unlocks the write gate. |
| `engram_search` | Full-text SQLite FTS5 search across archived tasks, retired invariants, historical decisions, failures, and `auto_trace` logs. |

---

## Lifecycle Hooks

Registered in [`hooks.json`](hooks.json) with strict Antigravity protojson output and fail-open error isolation:

| Hook | Behavior |
| :--- | :--- |
| `SessionStart` | Returns `{}` on empty workspaces; injects a compact (`<= 2,800 chars`) cold-start summary when active invariants, tasks, or failures exist. |
| `PreInvocation` | Incremental byte-offset tail-reader on `transcript.jsonl`; captures step-0 `initial_goal`, emits soft/hard watermark & 45-step checkpoint reminders, detects compaction (Signal A/B) and conversation rewind, injects the Recovery Capsule, and manages write-gate lock state. |
| `PreToolUse` | Fast-path `< 3ms` allow when unlocked; when locked, permits artifact writes and read-only commands while denying code writes up to 3 times before tripping the anti-deadlock circuit breaker on the 4th attempt. |
| `PostToolUse` | Immediately unlocks the write gate on successful `engram_ack_rehydrate`, records passive mechanical traces (`auto_trace`) for file edits and commands, and periodically refreshes cached Git status. |
| `Stop` | Only active when `autonomous_mode` is explicitly `true` and unfinished tasks remain; nudges up to 2 times (resets whenever task state advances) to prevent premature stops. |

---

## Fresh-Context CLI Relay (`scripts/agy-relay.mjs`)

For multi-hour or overnight autonomous tasks where single-session compactions accumulate (`[RELAY_ADVISORY]`), run clean 0-token generations backed by the exact same SQLite database:

**macOS / Linux:**

```bash
# Preview the next generation slice and bootstrap prompt without spawning agy
node scripts/agy-relay.mjs --workspace "/path/to/repo" --dry-run

# Inspect SQLite task state and latest relay summary
node scripts/agy-relay.mjs --workspace "/path/to/repo" --status

# Launch unattended multi-generation relay
node scripts/agy-relay.mjs \
  --workspace "/path/to/repo" \
  --goal "Complete auth refactor and ensure full test suite passes" \
  --max-generations 12 \
  --tasks-per-gen 2 \
  --gen-timeout-min 25 \
  --max-stall-gens 2 \
  --max-failures 3 \
  --model "pro" \
  --yolo
```

**Windows (PowerShell):**

```powershell
node scripts/agy-relay.mjs `
  --workspace "C:\path\to\repo" `
  --goal "Complete auth refactor and ensure full test suite passes" `
  --max-generations 12 `
  --tasks-per-gen 2 `
  --model "pro" `
  --yolo
```

If `agy` is not on your `PATH`, pass `--agy-bin "/path/to/agy"` (or set `AGY_BIN`).

### Relay Exit Codes

| Code | Status | Description |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | All tasks are `done` or `archived` (or `--dry-run` / `--status` succeeded). |
| `1` | `USAGE_ERROR` | Invalid arguments or empty workspace with no `--goal`. |
| `2` | `STALLED` | Reached `--max-stall-gens` consecutive clean generations without task, checkpoint, or Git commit progress—or all remaining tasks are blocked. |
| `3` | `ERROR_LIMIT` | Reached `--max-failures` consecutive non-zero exits or timeouts. |
| `4` | `MAX_GENERATIONS` | Reached `--max-generations` with unfinished tasks still remaining. |

---

## Storage Isolation & Configuration

Data root resolution priority (`src/paths.mjs`):

1. `AGY_ENGRAM_DATA_DIR` environment variable
2. `PLUGIN_DATA` environment variable (injected by Antigravity; persisted to `~/.gemini/cache/agy-engram-data-root.txt` so CLI scripts share the exact same store)
3. Cached pointer file `~/.gemini/cache/agy-engram-data-root.txt`
4. Fallback: `~/.gemini/data/agy-engram/`

Each workspace is keyed by a 16-character SHA-256 hash of its canonical Git root (or directory path):

```text
<DATA_ROOT>/
├── config.json                              # Optional threshold overrides
├── registry.json                            # Workspace ID -> canonical path map
├── cursors/                                 # Fallback hook cursors
└── workspaces/<workspaceId>/
    ├── state.db                             # SQLite WAL + FTS5 ground truth
    └── relay-logs/
        ├── gen-001.log
        ├── latest-summary.json
        └── relay-summary.json
```

Optional overrides in `<DATA_ROOT>/config.json`:

```json
{
  "softTokenWatermark": 160000,
  "hardTokenWatermark": 210000,
  "checkpointStepInterval": 45,
  "writeGateMaxDenies": 3,
  "stopMaxNudges": 2,
  "capsuleMaxChars": 10500
}
```

---

## Development & Testing

```bash
# Run full test suite with clean stderr (recommended)
npm test

# Run directly with built-in Node test runner
node --test

# Preview installer output without writing files
node scripts/install.mjs --dry-run
```

For full architectural specifications, see [`docs/SPEC.md`](docs/SPEC.md).

---

## License

Licensed under the [Apache License 2.0](LICENSE).
