---
name: long-run-relay
description: Playbook for multi-hour or overnight autonomous tasks using thin-orchestrator delegation, fresh subagents, and cross-session CLI relay via scripts/agy-relay.mjs when [RELAY_ADVISORY] fires or compaction epochs accumulate.
---

# Long-Run Relay Playbook (AGY Engram)

Use this skill when a task spans multiple compaction cycles (`[RELAY_ADVISORY]` appears in your recovery capsule), requires multi-hour/overnight execution, or involves a large multi-step task DAG where keeping everything in a single chat session degrades attention.

## 1. Thin-Orchestrator Pattern (In-Session)

Before launching a full cross-session CLI relay, keep the main conversation lean:

1. **Decompose into a Task DAG**: Use `engram_task` or `engram_checkpoint` to split work into small, independently verifiable tasks with explicit `depends_on` edges.
2. **Pin Non-Negotiable Constraints**: Record hard architectural, API, or safety constraints via `engram_pin` so every generation and subagent inherits the exact ground truth.
3. **Delegate Heavy Exploration or Slices to Fresh Subagents**:
   - Pass each subagent only the targeted files, relevant invariants, and a crisp return contract.
   - Do not paste huge logs back into the main thread; ask subagents for concise summaries and verified file/test outcomes.
4. **Checkpoint After Every Milestone**:
   - Mark completed tasks `done` with concrete `verified_by` evidence (test command + result).
   - Record rejected approaches in `failures_add` so future generations do not repeat dead ends.
   - Record key architectural choices and `affected_files` in `decisions_add` so file freshness (`[STALE]`) is tracked automatically.
   - Archive older completed tasks periodically with `engram_task(action="archive_done")` to keep the recovery capsule focused.

## 2. Cross-Session Fresh-Context Relay (`scripts/agy-relay.mjs`)

When single-session compaction reaches `compactionEpoch >= 2` with unfinished tasks remaining—or when running unattended multi-hour execution—switch to fresh-context generations via `scripts/agy-relay.mjs`.

Each generation starts a brand-new `agy` process with a **0-token clean context**, seeded with:
- The deterministic AGY Engram Ground-Truth recovery capsule (`src/capsule.mjs`),
- A bounded slice of `ready` tasks (`--tasks-per-gen`, default `2`),
- A strict stop contract: complete and verify the slice, update `engram_task` and `engram_checkpoint`, then exit cleanly so the next generation starts fresh.

### Command Reference

**macOS / Linux (bash / zsh):**

```bash
# Preview the next generation prompt and task slice without spawning agy
node scripts/agy-relay.mjs --workspace "/path/to/repo" --dry-run

# Inspect current SQLite task state and latest relay summary
node scripts/agy-relay.mjs --workspace "/path/to/repo" --status

# Run unattended fresh-context relay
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
# Preview the next generation prompt and task slice without spawning agy
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --dry-run

# Inspect current SQLite task state and latest relay summary
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --status

# Run unattended fresh-context relay
node scripts/agy-relay.mjs `
  --workspace "C:\path\to\repo" `
  --goal "Complete auth refactor and ensure full test suite passes" `
  --max-generations 12 `
  --tasks-per-gen 2 `
  --gen-timeout-min 25 `
  --max-stall-gens 2 `
  --max-failures 3 `
  --model "pro" `
  --yolo
```

If `agy` is not on your `PATH`, pass `--agy-bin "/path/to/agy"` (or `--agy-bin "C:\path\to\agy.exe"` on Windows, or set the `AGY_BIN` environment variable).

### Safety Circuit Breakers & Exit Codes

| Exit Code | Status | Meaning |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | All workspace tasks are `done` or `archived`. |
| `2` | `STALLED` | Reached `--max-stall-gens` consecutive clean generations with no task progress, no new `checkpoint`, and no new Git commit—or no `ready` tasks remain while unfinished/blocked tasks exist. |
| `3` | `ERROR_LIMIT` | Reached `--max-failures` consecutive process failures or generation timeouts. |
| `4` | `MAX_GENERATIONS` | Reached `--max-generations` with unfinished tasks still remaining. |

## 3. Logs & Post-Run Audit

All relay artifacts live in the global isolated Engram data directory (never inside the target workspace):

- Per-generation logs: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/gen-NNN.log`
- Live rolling summary: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/latest-summary.json`
- Final run summary: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/relay-summary.json`

After a relay run stops (whether `COMPLETED`, `STALLED`, `ERROR_LIMIT`, or `MAX_GENERATIONS`):
1. Run `node scripts/agy-relay.mjs --workspace "<path>" --status` to inspect task counts and generation history.
2. Open a fresh interactive session and call `engram_rehydrate` to review the latest capsule and `[STALE]` decision flags.
3. Use `engram_search` to inspect archived tasks, retired invariants, or earlier tool trace failures.
