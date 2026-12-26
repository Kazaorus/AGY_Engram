# Changelog

[English README](README.md) · [中文说明](README.zh-CN.md) · [技术规格](docs/SPEC.md)

## Unreleased

### Upgrade notes

- Use Node.js 22.x from 22.16.0 or Node.js 24 and later. The installer probes SQLite and FTS5. No npm packages are required.
- Restart Antigravity or the Engram MCP server after updating. A new chat can reuse a server running the previous version.
- ACK clients must supply the current `conversation_id`, single-use `recovery_id` and a nonempty `confirmed_next_action`. Read the current capsule to obtain the IDs.
- Existing stores gain tables and views on first normal use. Legacy JSON cursors are migration inputs. Back up the data directory separately from the plugin, including outstanding SQLite WAL data.

### Recovery and rewind

- Store per-conversation cursors, goals, focus, next actions, autonomy and gate state in SQLite. Serialize hook updates and commit acknowledgment, unlock and the next action together.
- Check for compaction again before protected writes, including lazy MCP edits. Block first-response writes, coalesce parallel denials before injection and reuse the same recovery ID for the next capsule. Defer writes on detectable transcript lag.
- Handle edited messages, shrinking trajectories, multiple rewinds in one read, incomplete lines and log rotation. Drop discarded actions and file traces from active recovery without losing trace history. Reject stale, duplicate and cross-conversation acknowledgments.
- Reset token peaks across compaction and rewind. Preserve subsequent compactions in the same batch. Keep the next action visible and page whole rules when the capsule fills up.
- Distinguish verified and unverified completions, clear old evidence on reopened tasks, show blockers and omit failed edits from observed modifications. Prefer live clean Git status over cached changes.

### Memory and search

- Record provenance, tool step, task and branch links, expiry and verification metadata for rules, failures and decisions. Unattributed new records default to `unknown`. Repeated saves preserve attribution and file freshness evidence.
- Support explicit replacement using a new ID and `supersedes`. Expired, retired and superseded entries remain searchable with a status label. Invalid replacements roll back the batch.
- Rank active failures and decisions before limiting results. Favor current tasks, dependencies, surviving edits, branch and conversation. Flag changed files and Git revisions for review.
- Index permanent rules alongside temporary and retired rules. Search missing legacy entries through temporary FTS5 tables. Support Chinese substring fallback, bind desktop searches to the workspace and omit foreign source conversation IDs from search results.

### Relay and data handling

- Preview without creating a store or changing saved goals and autonomy. Explicit goals override saved goals. Relay controls its own stops.
- Count all tasks. Querying ready work and repeating identical checkpoints no longer simulate progress. A failing final generation cannot report success just because tasks were marked complete.
- Redact common credential formats before storing traces and selected memory text. Omit raw child output from relay logs. Existing records are left intact.

### Verification

The automated suite covers SQLite concurrency, process-level hooks, Stdio MCP, recovery, transcript scanning, relay and installation. The [desktop regression guide](docs/DESKTOP-REGRESSION.md) describes independent host checks using synthetic inputs.
