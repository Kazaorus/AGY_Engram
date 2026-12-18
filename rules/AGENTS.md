# AGY Engram — Compaction-Resilient Memory Rules

External SQLite memory (`engram_*` tools) is the single source of truth across compactions and sessions. Never create state files in the target workspace.

## Mandatory Protocols

1. **Pin Red Lines Early**: When the user states non-negotiable constraints, test gates, or forbidden paths, immediately pin them with `engram_pin(action="add")` or `engram_checkpoint`.
2. **Checkpoint at Milestones & Watermarks**: Call `engram_checkpoint` once per milestone (or immediately on soft/hard watermark notices) to persist `focus`, `next_action`, `tasks_upsert`, `failures_add`, and `decisions_add`.
3. **Post-Compaction Write Gate**: After compaction, AGY Engram injects a Ground-Truth Recovery Capsule and locks code writes. Reconcile the capsule against the compacted summary, note any dropped/drifted details, re-read any `[STALE]` decision files, and call `engram_ack_rehydrate(confirmed_next_action, summary_drift_notes)` to unlock writes.
4. **Search Before Guessing**: Use `engram_search` to recall archived tasks, retired invariants, past failures, or trace logs instead of re-exploring from scratch.
5. **Stay Clean on Long Runs**: Offload noisy exploration/QA to fresh subagents. For multi-hour autonomous runs or when `[RELAY_ADVISORY]` appears, load the `long-run-relay` skill.
