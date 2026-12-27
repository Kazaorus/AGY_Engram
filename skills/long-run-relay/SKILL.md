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

Each generation launches a new `agy` process with a recovery capsule and a bounded slice of ready tasks. The child receives `AGY_ENGRAM_RELAY_GEN`. Relay owns the stop decision, so the interactive Stop hook does not extend the generation. Verify the slice, update tasks and save a checkpoint before exiting.

An explicit `--goal` takes precedence over `--goal-file` and the saved goal. A dry run reads an existing store in preview mode or uses an in-memory database. It does not start `agy`, save the prompt or enable autonomy. The preview can contain private workspace context.

### Command Reference

**macOS / Linux (bash / zsh):**

```bash
# Preview the next generation prompt and task slice without spawning agy
node scripts/agy-relay.mjs --workspace "/path/to/repo" --goal "Complete auth refactor and ensure full test suite passes" --dry-run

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
  --max-failures 3
```

**Windows (PowerShell):**

```powershell
# Preview the next generation prompt and task slice without spawning agy
node scripts/agy-relay.mjs --workspace "C:\path\to\repo" --goal "Complete auth refactor and ensure full test suite passes" --dry-run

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
  --max-failures 3
```

If `agy` is not on your `PATH`, pass `--agy-bin "/path/to/agy"` (or `--agy-bin "C:\path\to\agy.exe"` on Windows, or set the `AGY_BIN` environment variable).

Use `--model` to request a model supported by your CLI. The optional `--yolo` flag passes `--dangerously-skip-permissions` to the child. Review the target workspace and permissions before any unattended run.

### Progress and exit codes

Relay counts the entire task graph. A new task, a change to task status or verification evidence, changed checkpoint content, or a new Git commit counts as progress. Refreshing a timestamp or repeating a checkpoint does not reset the stall counter.

| Exit Code | Status | Meaning |
| :--- | :--- | :--- |
| `0` | `COMPLETED` | All tasks are done or archived. Successful previews, help and status checks also exit with 0. |
| `1` | `USAGE_ERROR` | Invalid arguments or an empty queue without a goal. |
| `2` | `STALLED` | The stall threshold was reached or no unfinished task is ready. |
| `3` | `ERROR_LIMIT` | Failure or timeout limit reached, or the child failed after marking all tasks complete. |
| `4` | `MAX_GENERATIONS` | Reached `--max-generations` with unfinished tasks still remaining. |

## 3. Logs & Post-Run Audit

Relay writes run metadata to the global Engram data directory. Logs omit raw child output and replace the bootstrap prompt with a placeholder. Summaries and previews can still contain goals, paths and task details. Keep them private.

- Per-generation logs: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/gen-NNN.log`
- Live rolling summary: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/latest-summary.json`
- Final run summary: `<DATA_ROOT>/workspaces/<workspaceId>/relay-logs/relay-summary.json`

After a relay run stops (whether `COMPLETED`, `STALLED`, `ERROR_LIMIT`, or `MAX_GENERATIONS`):
1. Run `node scripts/agy-relay.mjs --workspace "<path>" --status` to inspect task counts and generation history.
2. Open a fresh interactive session and call `engram_rehydrate` to review the latest capsule and `[STALE]` decision flags.
3. Use `engram_search` to inspect active and historical rules, archived tasks or earlier tool failures. Check each memory status before reuse.
