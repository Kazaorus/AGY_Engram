# AGY Engram — Compaction-Resilient Memory Rules

Use external SQLite memory (`engram_*`). Never create workspace state files. Treat expired, retired and superseded hits as history.

## Mandatory Protocols

1. **Pin Red Lines Early**: Pin constraints, test gates and forbidden paths with `engram_pin(action="add")` or `engram_checkpoint`. Set `source=user` only for explicit user instructions. Link decisions and failures by `task_id`. Use a new ID and `supersedes` for replacements.
2. **Checkpoint at Milestones & Watermarks**: Call `engram_checkpoint` once per milestone (or immediately on soft/hard watermark notices) to persist `focus`, `next_action`, `tasks_upsert`, `failures_add`, and `decisions_add`.
3. **Post-Compaction Write Gate**: After compaction, AGY Engram injects a Ground-Truth Recovery Capsule and locks code writes. Reconcile the capsule against the compacted summary, note any dropped/drifted details, re-read any `[STALE]` decision files, read omitted rules via `engram_rehydrate(invariant_offset=...)`, and call `engram_ack_rehydrate(conversation_id, recovery_id, confirmed_next_action)` using the current capsule IDs to unlock writes.
4. **Search Before Guessing**: Use `engram_search` for active and historical rules, archived tasks, decisions, failures or trace logs. Check `memory_status`.
5. **Stay Clean on Long Runs**: Offload noisy exploration/QA to fresh subagents. For multi-hour autonomous runs or when `[RELAY_ADVISORY]` appears, load the `long-run-relay` skill.
