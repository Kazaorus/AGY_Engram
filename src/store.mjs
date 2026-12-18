import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveWorkspaceContext, updateRegistry } from './paths.mjs';

const VALID_TASK_STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked', 'archived']);
const VALID_INVARIANT_SOURCES = new Set(['user', 'test', 'discovery']);

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, Math.floor(ms)));
}

function isBusyError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  const code = String(err.errstr || err.code || '');
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(`${code} ${msg}`);
}

function runWithBusyRetry(fn, maxAttempts = 12) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyError(err) || attempt === maxAttempts - 1) {
        throw err;
      }
      lastErr = err;
      const jitter = Math.floor(Math.random() * 15);
      sleepSync(10 * (attempt + 1) + jitter);
    }
  }
  throw lastErr;
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeFtsQuery(rawQuery) {
  if (typeof rawQuery !== 'string') return null;
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const tokens = [];
  const phraseOrWord = /"([^"]+)"|([^\s]+)/g;
  let match;
  while ((match = phraseOrWord.exec(trimmed)) !== null) {
    if (match[1]) {
      const cleanedPhrase = match[1].replace(/"/g, ' ').trim();
      if (cleanedPhrase) {
        tokens.push(`"${cleanedPhrase}"`);
      }
    } else if (match[2]) {
      const word = match[2];
      if (word === 'OR' || word === 'AND') {
        if (tokens.length > 0) {
          tokens.push(word);
        }
        continue;
      }
      const subParts = word.match(/[\p{L}\p{N}_]+/gu);
      if (subParts) {
        for (const part of subParts) {
          tokens.push(`"${part}"`);
        }
      }
    }
  }

  while (tokens.length > 0 && (tokens[tokens.length - 1] === 'OR' || tokens[tokens.length - 1] === 'AND')) {
    tokens.pop();
  }

  return tokens.length > 0 ? tokens.join(' ') : null;
}

function captureFileMtimes(workspaceRoot, affectedFiles, explicitMtimes = null) {
  const result = {};
  if (explicitMtimes && typeof explicitMtimes === 'object') {
    for (const [filePath, mtime] of Object.entries(explicitMtimes)) {
      result[filePath] = mtime;
    }
  }
  for (const filePath of affectedFiles) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    if (Object.prototype.hasOwnProperty.call(result, filePath)) continue;
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(workspaceRoot, filePath);
    try {
      const stat = fs.statSync(absPath);
      result[filePath] = stat.mtimeMs;
    } catch {
      result[filePath] = null;
    }
  }
  return result;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invariants (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  source TEXT NOT NULL DEFAULT 'user',
  pinned INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  retired_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 0,
  verified_by TEXT,
  notes TEXT,
  branch TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS failures (
  id TEXT PRIMARY KEY,
  approach TEXT NOT NULL,
  why_failed TEXT NOT NULL,
  do_not_retry_unless TEXT,
  related_files_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  decision TEXT NOT NULL,
  rationale TEXT NOT NULL,
  affected_files_json TEXT NOT NULL DEFAULT '[]',
  file_mtimes_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_trace (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL DEFAULT '',
  step_idx INTEGER NOT NULL DEFAULT 0,
  tool_name TEXT NOT NULL,
  paths_json TEXT NOT NULL DEFAULT '[]',
  command TEXT,
  ok INTEGER NOT NULL DEFAULT 1,
  error_summary TEXT,
  git_head TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS compaction_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL DEFAULT '',
  epoch INTEGER NOT NULL,
  signal TEXT NOT NULL,
  tokens_before INTEGER,
  tokens_after INTEGER,
  acked_at TEXT,
  drift_notes TEXT,
  breaker_tripped INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(kind, ref_id, scope, body);

CREATE INDEX IF NOT EXISTS idx_invariants_active ON invariants(active, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority DESC, updated_at ASC);
CREATE INDEX IF NOT EXISTS idx_failures_active ON failures(active, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_active ON decisions(active, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_trace_id ON auto_trace(id DESC);
CREATE INDEX IF NOT EXISTS idx_compaction_conv ON compaction_events(conversation_id, epoch DESC);
`;

export function storeExists(workspacePath, options = {}) {
  const context = resolveWorkspaceContext(workspacePath, options);
  return fs.existsSync(context.dbPath);
}

export class EngramStore {
  constructor(context, options = {}) {
    this.context = context;
    this.closed = false;

    fs.mkdirSync(context.workspaceDir, { recursive: true });
    this.db = new DatabaseSync(context.dbPath);

    runWithBusyRetry(() => {
      this.db.exec('PRAGMA busy_timeout = 3000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec(SCHEMA_SQL);
    });

    if (options.registerWorkspace !== false) {
      try {
        updateRegistry(context);
      } catch {
        // Registry update is best-effort
      }
    }
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  withTransaction(fn) {
    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const result = fn();
        this.db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback error if transaction already aborted
        }
        throw err;
      }
    });
  }

  // --- workspace_meta ---

  getMeta(key, defaultValue = null) {
    const row = this.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(key);
    return row ? row.value : defaultValue;
  }

  setMeta(key, value) {
    const ts = nowIso();
    const stringVal = value === null || value === undefined ? '' : String(value);
    runWithBusyRetry(() => {
      this.db.prepare(
        `INSERT INTO workspace_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(key, stringVal, ts);
    });
    return stringVal;
  }

  getAllMeta() {
    const rows = this.db.prepare('SELECT key, value FROM workspace_meta').all();
    const meta = {};
    for (const row of rows) {
      meta[row.key] = row.value;
    }
    return meta;
  }

  // --- FTS5 helper ---

  _indexArchive(kind, refId, scope, body) {
    const cleanBody = String(body || '').trim();
    if (!cleanBody) return;
    this.db.prepare('DELETE FROM archive_fts WHERE kind = ? AND ref_id = ?').run(kind, String(refId));
    this.db.prepare(
      'INSERT INTO archive_fts (kind, ref_id, scope, body) VALUES (?, ?, ?, ?)'
    ).run(kind, String(refId), String(scope || ''), cleanBody);
  }

  // --- Bucket 1: invariants ---

  addInvariant({ id, content, scope = 'global', source = 'user', pinned = true } = {}) {
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    if (!cleanContent) {
      throw new Error('Invariant content must be a non-empty string.');
    }
    const cleanSource = VALID_INVARIANT_SOURCES.has(source) ? source : 'user';
    const cleanScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'global';
    const pinnedInt = pinned ? 1 : 0;

    return this.withTransaction(() => {
      const ts = nowIso();
      if (!id) {
        const existing = this.db.prepare(
          'SELECT * FROM invariants WHERE active = 1 AND content = ? AND scope = ? LIMIT 1'
        ).get(cleanContent, cleanScope);
        if (existing) {
          this.db.prepare(
            'UPDATE invariants SET pinned = ?, source = ?, updated_at = ? WHERE id = ?'
          ).run(pinnedInt, cleanSource, ts, existing.id);
          return this._hydrateInvariant(
            this.db.prepare('SELECT * FROM invariants WHERE id = ?').get(existing.id)
          );
        }
      }

      const finalId = id || makeId('inv');
      this.db.prepare(
        `INSERT INTO invariants (id, content, scope, source, pinned, active, retired_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           scope = excluded.scope,
           source = excluded.source,
           pinned = excluded.pinned,
           active = 1,
           retired_reason = NULL,
           updated_at = excluded.updated_at`
      ).run(finalId, cleanContent, cleanScope, cleanSource, pinnedInt, ts, ts);

      return this._hydrateInvariant(
        this.db.prepare('SELECT * FROM invariants WHERE id = ?').get(finalId)
      );
    });
  }

  retireInvariant(id, reason = '') {
    if (!id || typeof id !== 'string') {
      throw new Error('Invariant id is required to retire an invariant.');
    }
    return this.withTransaction(() => {
      const existing = this.db.prepare('SELECT * FROM invariants WHERE id = ?').get(id);
      if (!existing) {
        return null;
      }
      const ts = nowIso();
      const cleanReason = String(reason || '').trim();
      this.db.prepare(
        'UPDATE invariants SET active = 0, retired_reason = ?, updated_at = ? WHERE id = ?'
      ).run(cleanReason, ts, id);

      const archiveBody = [existing.content, cleanReason ? `Retired: ${cleanReason}` : '']
        .filter(Boolean)
        .join('\n');
      this._indexArchive('invariant', id, existing.scope, archiveBody);

      return this._hydrateInvariant(
        this.db.prepare('SELECT * FROM invariants WHERE id = ?').get(id)
      );
    });
  }

  listInvariants({ activeOnly = true, limit = 50 } = {}) {
    const sql = activeOnly
      ? 'SELECT * FROM invariants WHERE active = 1 ORDER BY pinned DESC, created_at ASC LIMIT ?'
      : 'SELECT * FROM invariants ORDER BY active DESC, pinned DESC, created_at ASC LIMIT ?';
    return this.db.prepare(sql).all(limit).map((row) => this._hydrateInvariant(row));
  }

  _hydrateInvariant(row) {
    if (!row) return null;
    return {
      id: row.id,
      content: row.content,
      scope: row.scope,
      source: row.source,
      pinned: Boolean(row.pinned),
      active: Boolean(row.active),
      retired_reason: row.retired_reason ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // --- Bucket 2: tasks ---

  upsertTask({
    id,
    title,
    status,
    depends_on,
    priority,
    verified_by,
    notes,
    branch,
  } = {}) {
    return this.withTransaction(() => {
      const ts = nowIso();
      const existing = id ? this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) : null;

      const finalId = id || makeId('task');
      const finalTitle = title !== undefined ? String(title).trim() : existing?.title;
      if (!finalTitle) {
        throw new Error('Task title is required when creating a task.');
      }

      const finalStatus = status !== undefined ? status : (existing?.status || 'pending');
      if (!VALID_TASK_STATUSES.has(finalStatus)) {
        throw new Error(`Invalid task status "${finalStatus}". Must be one of: ${[...VALID_TASK_STATUSES].join(', ')}`);
      }

      const finalDependsOn = depends_on !== undefined
        ? (Array.isArray(depends_on) ? depends_on.map(String) : [])
        : safeJsonParse(existing?.depends_on_json, []);
      const finalPriority = priority !== undefined ? Number(priority) || 0 : (existing?.priority ?? 0);
      const finalVerifiedBy = verified_by !== undefined ? (verified_by ? String(verified_by) : null) : (existing?.verified_by ?? null);
      const finalNotes = notes !== undefined ? (notes ? String(notes) : null) : (existing?.notes ?? null);
      const finalBranch = branch !== undefined ? (branch ? String(branch) : null) : (existing?.branch ?? null);

      this.db.prepare(
        `INSERT INTO tasks (id, title, status, depends_on_json, priority, verified_by, notes, branch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           depends_on_json = excluded.depends_on_json,
           priority = excluded.priority,
           verified_by = excluded.verified_by,
           notes = excluded.notes,
           branch = excluded.branch,
           updated_at = excluded.updated_at`
      ).run(
        finalId,
        finalTitle,
        finalStatus,
        JSON.stringify(finalDependsOn),
        finalPriority,
        finalVerifiedBy,
        finalNotes,
        finalBranch,
        existing?.created_at || ts,
        ts
      );

      if (finalStatus === 'archived') {
        const archiveBody = [finalTitle, finalNotes, finalVerifiedBy ? `Verified by: ${finalVerifiedBy}` : '']
          .filter(Boolean)
          .join('\n');
        this._indexArchive('task', finalId, finalBranch || 'task', archiveBody);
      }

      return this._hydrateTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(finalId));
    });
  }

  listTasks({ status = null, includeArchived = false, limit = 200 } = {}) {
    if (status) {
      return this.db.prepare(
        'SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, updated_at DESC LIMIT ?'
      ).all(status, limit).map((r) => this._hydrateTask(r));
    }
    const sql = includeArchived
      ? 'SELECT * FROM tasks ORDER BY priority DESC, created_at ASC LIMIT ?'
      : "SELECT * FROM tasks WHERE status != 'archived' ORDER BY priority DESC, created_at ASC LIMIT ?";
    return this.db.prepare(sql).all(limit).map((r) => this._hydrateTask(r));
  }

  getReadyTasks({ includeInProgress = true } = {}) {
    const allTasks = this.db.prepare('SELECT * FROM tasks').all().map((r) => this._hydrateTask(r));
    const statusById = new Map();
    for (const task of allTasks) {
      statusById.set(task.id, task.status);
    }

    const candidates = allTasks.filter((task) => {
      if (task.status === 'pending') return true;
      if (includeInProgress && task.status === 'in_progress') return true;
      return false;
    });

    const ready = candidates.filter((task) =>
      task.depends_on.every((depId) => {
        const depStatus = statusById.get(depId);
        return depStatus === 'done' || depStatus === 'archived';
      })
    );

    ready.sort((a, b) => {
      if (a.status !== b.status) {
        if (a.status === 'in_progress') return -1;
        if (b.status === 'in_progress') return 1;
      }
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.created_at.localeCompare(b.created_at);
    });

    return ready;
  }

  archiveDoneTasks({ keepRecent = 0 } = {}) {
    return this.withTransaction(() => {
      const doneRows = this.db.prepare(
        "SELECT * FROM tasks WHERE status = 'done' ORDER BY updated_at DESC"
      ).all();
      const toArchive = doneRows.slice(Math.max(0, keepRecent));
      const ts = nowIso();
      const archivedIds = [];

      for (const row of toArchive) {
        this.db.prepare(
          "UPDATE tasks SET status = 'archived', updated_at = ? WHERE id = ?"
        ).run(ts, row.id);
        const body = [
          row.title,
          row.notes || '',
          row.verified_by ? `Verified by: ${row.verified_by}` : '',
        ].filter(Boolean).join('\n');
        this._indexArchive('task', row.id, row.branch || 'task', body);
        archivedIds.push(row.id);
      }

      return { archivedCount: archivedIds.length, archivedIds };
    });
  }

  _hydrateTask(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      depends_on: safeJsonParse(row.depends_on_json, []),
      priority: row.priority,
      verified_by: row.verified_by ?? null,
      notes: row.notes ?? null,
      branch: row.branch ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // --- Bucket 3: failures ---

  addFailure({ id, approach, why_failed, do_not_retry_unless = null, related_files = [] } = {}) {
    const cleanApproach = typeof approach === 'string' ? approach.trim() : '';
    const cleanWhy = typeof why_failed === 'string' ? why_failed.trim() : '';
    if (!cleanApproach || !cleanWhy) {
      throw new Error('Failure requires both non-empty approach and why_failed.');
    }
    const files = Array.isArray(related_files) ? related_files.map(String) : [];

    return this.withTransaction(() => {
      const ts = nowIso();
      const finalId = id || makeId('fail');
      this.db.prepare(
        `INSERT INTO failures (id, approach, why_failed, do_not_retry_unless, related_files_json, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           approach = excluded.approach,
           why_failed = excluded.why_failed,
           do_not_retry_unless = excluded.do_not_retry_unless,
           related_files_json = excluded.related_files_json,
           active = 1`
      ).run(finalId, cleanApproach, cleanWhy, do_not_retry_unless || null, JSON.stringify(files), ts);

      const body = [
        cleanApproach,
        `Why failed: ${cleanWhy}`,
        do_not_retry_unless ? `Do not retry unless: ${do_not_retry_unless}` : '',
        files.length ? `Files: ${files.join(', ')}` : '',
      ].filter(Boolean).join('\n');
      this._indexArchive('failure', finalId, files[0] || 'failure', body);

      return this._hydrateFailure(this.db.prepare('SELECT * FROM failures WHERE id = ?').get(finalId));
    });
  }

  listFailures({ activeOnly = true, limit = 30 } = {}) {
    const sql = activeOnly
      ? 'SELECT * FROM failures WHERE active = 1 ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM failures ORDER BY active DESC, created_at DESC LIMIT ?';
    return this.db.prepare(sql).all(limit).map((r) => this._hydrateFailure(r));
  }

  _hydrateFailure(row) {
    if (!row) return null;
    return {
      id: row.id,
      approach: row.approach,
      why_failed: row.why_failed,
      do_not_retry_unless: row.do_not_retry_unless ?? null,
      related_files: safeJsonParse(row.related_files_json, []),
      active: Boolean(row.active),
      created_at: row.created_at,
    };
  }

  // --- Bucket 4: decisions ---

  addDecision({ id, decision, rationale, affected_files = [], file_mtimes = null } = {}) {
    const cleanDecision = typeof decision === 'string' ? decision.trim() : '';
    const cleanRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!cleanDecision || !cleanRationale) {
      throw new Error('Decision requires both non-empty decision and rationale.');
    }
    const files = Array.isArray(affected_files) ? affected_files.map(String) : [];
    const mtimes = captureFileMtimes(this.context.rawRoot, files, file_mtimes);

    return this.withTransaction(() => {
      const ts = nowIso();
      const finalId = id || makeId('dec');
      this.db.prepare(
        `INSERT INTO decisions (id, decision, rationale, affected_files_json, file_mtimes_json, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           decision = excluded.decision,
           rationale = excluded.rationale,
           affected_files_json = excluded.affected_files_json,
           file_mtimes_json = excluded.file_mtimes_json,
           active = 1`
      ).run(finalId, cleanDecision, cleanRationale, JSON.stringify(files), JSON.stringify(mtimes), ts);

      const body = [
        cleanDecision,
        `Rationale: ${cleanRationale}`,
        files.length ? `Files: ${files.join(', ')}` : '',
      ].filter(Boolean).join('\n');
      this._indexArchive('decision', finalId, files[0] || 'decision', body);

      return this._hydrateDecision(this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(finalId));
    });
  }

  listDecisions({ activeOnly = true, limit = 30 } = {}) {
    const sql = activeOnly
      ? 'SELECT * FROM decisions WHERE active = 1 ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM decisions ORDER BY active DESC, created_at DESC LIMIT ?';
    return this.db.prepare(sql).all(limit).map((r) => this._hydrateDecision(r));
  }

  _hydrateDecision(row) {
    if (!row) return null;
    return {
      id: row.id,
      decision: row.decision,
      rationale: row.rationale,
      affected_files: safeJsonParse(row.affected_files_json, []),
      file_mtimes: safeJsonParse(row.file_mtimes_json, {}),
      active: Boolean(row.active),
      created_at: row.created_at,
    };
  }

  // --- One-shot checkpoint ---

  checkpoint({
    focus,
    next_action,
    autonomous_mode,
    initial_goal,
    current_branch,
    invariants_add = [],
    tasks_upsert = [],
    failures_add = [],
    decisions_add = [],
  } = {}) {
    return this.withTransaction(() => {
      const ts = nowIso();
      const summary = {
        checkpointed_at: ts,
        invariants_added: [],
        tasks_upserted: [],
        failures_added: [],
        decisions_added: [],
      };

      const setMetaInline = (key, val) => {
        this.db.prepare(
          `INSERT INTO workspace_meta (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).run(key, String(val), ts);
      };

      if (focus !== undefined) setMetaInline('active_focus', focus ?? '');
      if (next_action !== undefined) setMetaInline('next_action', next_action ?? '');
      if (autonomous_mode !== undefined) setMetaInline('autonomous_mode', autonomous_mode ? 'true' : 'false');
      if (initial_goal !== undefined) setMetaInline('initial_goal', initial_goal ?? '');
      if (current_branch !== undefined) setMetaInline('current_branch', current_branch ?? '');
      setMetaInline('last_checkpoint_at', ts);

      for (const inv of invariants_add) {
        const item = typeof inv === 'string' ? { content: inv } : inv;
        const cleanContent = typeof item?.content === 'string' ? item.content.trim() : '';
        if (!cleanContent) continue;
        const cleanScope = item.scope?.trim() || 'global';
        const cleanSource = VALID_INVARIANT_SOURCES.has(item.source) ? item.source : 'user';
        const pinnedInt = item.pinned === false ? 0 : 1;
        let finalId = item.id;
        if (!finalId) {
          const dup = this.db.prepare(
            'SELECT id FROM invariants WHERE active = 1 AND content = ? AND scope = ? LIMIT 1'
          ).get(cleanContent, cleanScope);
          finalId = dup ? dup.id : makeId('inv');
        }
        this.db.prepare(
          `INSERT INTO invariants (id, content, scope, source, pinned, active, retired_reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             content = excluded.content,
             scope = excluded.scope,
             source = excluded.source,
             pinned = excluded.pinned,
             active = 1,
             retired_reason = NULL,
             updated_at = excluded.updated_at`
        ).run(finalId, cleanContent, cleanScope, cleanSource, pinnedInt, ts, ts);
        summary.invariants_added.push(finalId);
      }

      for (const t of tasks_upsert) {
        if (!t || typeof t !== 'object') continue;
        const existing = t.id ? this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(t.id) : null;
        const finalId = t.id || makeId('task');
        const finalTitle = t.title !== undefined ? String(t.title).trim() : existing?.title;
        if (!finalTitle) {
          throw new Error(`Task "${finalId}" requires a non-empty title.`);
        }
        const finalStatus = t.status !== undefined ? t.status : (existing?.status || 'pending');
        if (!VALID_TASK_STATUSES.has(finalStatus)) {
          throw new Error(`Invalid task status "${finalStatus}".`);
        }
        const finalDeps = t.depends_on !== undefined
          ? (Array.isArray(t.depends_on) ? t.depends_on.map(String) : [])
          : safeJsonParse(existing?.depends_on_json, []);
        const finalPriority = t.priority !== undefined ? Number(t.priority) || 0 : (existing?.priority ?? 0);
        const finalVerifiedBy = t.verified_by !== undefined ? (t.verified_by ? String(t.verified_by) : null) : (existing?.verified_by ?? null);
        const finalNotes = t.notes !== undefined ? (t.notes ? String(t.notes) : null) : (existing?.notes ?? null);
        const finalBranch = t.branch !== undefined ? (t.branch ? String(t.branch) : null) : (existing?.branch ?? null);

        this.db.prepare(
          `INSERT INTO tasks (id, title, status, depends_on_json, priority, verified_by, notes, branch, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             status = excluded.status,
             depends_on_json = excluded.depends_on_json,
             priority = excluded.priority,
             verified_by = excluded.verified_by,
             notes = excluded.notes,
             branch = excluded.branch,
             updated_at = excluded.updated_at`
        ).run(
          finalId,
          finalTitle,
          finalStatus,
          JSON.stringify(finalDeps),
          finalPriority,
          finalVerifiedBy,
          finalNotes,
          finalBranch,
          existing?.created_at || ts,
          ts
        );

        if (finalStatus === 'archived') {
          const body = [finalTitle, finalNotes, finalVerifiedBy ? `Verified by: ${finalVerifiedBy}` : '']
            .filter(Boolean)
            .join('\n');
          this._indexArchive('task', finalId, finalBranch || 'task', body);
        }
        summary.tasks_upserted.push(finalId);
      }

      for (const f of failures_add) {
        if (!f || !f.approach || !f.why_failed) continue;
        const finalId = f.id || makeId('fail');
        const files = Array.isArray(f.related_files) ? f.related_files.map(String) : [];
        this.db.prepare(
          `INSERT INTO failures (id, approach, why_failed, do_not_retry_unless, related_files_json, active, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET
             approach = excluded.approach,
             why_failed = excluded.why_failed,
             do_not_retry_unless = excluded.do_not_retry_unless,
             related_files_json = excluded.related_files_json,
             active = 1`
        ).run(
          finalId,
          String(f.approach).trim(),
          String(f.why_failed).trim(),
          f.do_not_retry_unless || null,
          JSON.stringify(files),
          ts
        );
        const body = [
          String(f.approach).trim(),
          `Why failed: ${String(f.why_failed).trim()}`,
          f.do_not_retry_unless ? `Do not retry unless: ${f.do_not_retry_unless}` : '',
        ].filter(Boolean).join('\n');
        this._indexArchive('failure', finalId, files[0] || 'failure', body);
        summary.failures_added.push(finalId);
      }

      for (const d of decisions_add) {
        if (!d || !d.decision || !d.rationale) continue;
        const finalId = d.id || makeId('dec');
        const files = Array.isArray(d.affected_files) ? d.affected_files.map(String) : [];
        const mtimes = captureFileMtimes(this.context.rawRoot, files, d.file_mtimes || null);
        this.db.prepare(
          `INSERT INTO decisions (id, decision, rationale, affected_files_json, file_mtimes_json, active, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET
             decision = excluded.decision,
             rationale = excluded.rationale,
             affected_files_json = excluded.affected_files_json,
             file_mtimes_json = excluded.file_mtimes_json,
             active = 1`
        ).run(
          finalId,
          String(d.decision).trim(),
          String(d.rationale).trim(),
          JSON.stringify(files),
          JSON.stringify(mtimes),
          ts
        );
        const body = [
          String(d.decision).trim(),
          `Rationale: ${String(d.rationale).trim()}`,
          files.length ? `Files: ${files.join(', ')}` : '',
        ].filter(Boolean).join('\n');
        this._indexArchive('decision', finalId, files[0] || 'decision', body);
        summary.decisions_added.push(finalId);
      }

      return summary;
    });
  }

  // --- auto_trace ---

  recordAutoTrace({
    conversation_id = '',
    step_idx = 0,
    tool_name,
    paths = [],
    command = null,
    ok = true,
    error_summary = null,
    git_head = null,
  } = {}) {
    if (!tool_name) {
      throw new Error('auto_trace requires tool_name.');
    }
    const cleanPaths = Array.isArray(paths) ? paths.map(String) : [];
    const cleanCmd = command ? String(command).slice(0, 240) : null;
    const cleanErr = error_summary ? String(error_summary).slice(0, 400) : null;

    return this.withTransaction(() => {
      const ts = nowIso();
      const res = this.db.prepare(
        `INSERT INTO auto_trace (conversation_id, step_idx, tool_name, paths_json, command, ok, error_summary, git_head, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        String(conversation_id || ''),
        Number(step_idx) || 0,
        String(tool_name),
        JSON.stringify(cleanPaths),
        cleanCmd,
        ok ? 1 : 0,
        cleanErr,
        git_head || null,
        ts
      );

      const traceId = Number(res.lastInsertRowid);
      const bodyParts = [
        `Tool: ${tool_name}`,
        cleanPaths.length ? `Paths: ${cleanPaths.join(', ')}` : '',
        cleanCmd ? `Command: ${cleanCmd}` : '',
        cleanErr ? `Error: ${cleanErr}` : '',
      ].filter(Boolean);
      if (cleanPaths.length > 0 || cleanCmd || cleanErr) {
        this._indexArchive('trace', String(traceId), tool_name, bodyParts.join('\n'));
      }

      return {
        id: traceId,
        conversation_id: String(conversation_id || ''),
        step_idx: Number(step_idx) || 0,
        tool_name: String(tool_name),
        paths: cleanPaths,
        command: cleanCmd,
        ok: Boolean(ok),
        error_summary: cleanErr,
        git_head: git_head || null,
        created_at: ts,
      };
    });
  }

  listAutoTrace({ limit = 20 } = {}) {
    return this.db.prepare(
      'SELECT * FROM auto_trace ORDER BY id DESC LIMIT ?'
    ).all(limit).map((row) => ({
      id: row.id,
      conversation_id: row.conversation_id,
      step_idx: row.step_idx,
      tool_name: row.tool_name,
      paths: safeJsonParse(row.paths_json, []),
      command: row.command ?? null,
      ok: Boolean(row.ok),
      error_summary: row.error_summary ?? null,
      git_head: row.git_head ?? null,
      created_at: row.created_at,
    }));
  }

  getModifiedFilesFromTrace({ limit = 30 } = {}) {
    const rows = this.db.prepare(
      'SELECT paths_json FROM auto_trace WHERE paths_json != \'[]\' ORDER BY id DESC LIMIT 100'
    ).all();
    const seen = new Set();
    const ordered = [];
    for (const row of rows) {
      for (const p of safeJsonParse(row.paths_json, [])) {
        if (typeof p === 'string' && p.trim() && !seen.has(p)) {
          seen.add(p);
          ordered.push(p);
          if (ordered.length >= limit) return ordered;
        }
      }
    }
    return ordered;
  }

  // --- compaction_events ---

  recordCompactionEvent({
    conversation_id = '',
    epoch,
    signal,
    tokens_before = null,
    tokens_after = null,
  } = {}) {
    return this.withTransaction(() => {
      const ts = nowIso();
      const res = this.db.prepare(
        `INSERT INTO compaction_events (conversation_id, epoch, signal, tokens_before, tokens_after, acked_at, drift_notes, breaker_tripped, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)`
      ).run(
        String(conversation_id || ''),
        Number(epoch) || 1,
        String(signal || 'step_type'),
        tokens_before !== null && tokens_before !== undefined ? Number(tokens_before) : null,
        tokens_after !== null && tokens_after !== undefined ? Number(tokens_after) : null,
        ts
      );
      return Number(res.lastInsertRowid);
    });
  }

  ackCompaction({
    conversation_id = null,
    epoch = null,
    drift_notes = '',
    confirmed_next_action = '',
  } = {}) {
    return this.withTransaction(() => {
      const ts = nowIso();
      let target;
      if (conversation_id && epoch !== null && epoch !== undefined) {
        target = this.db.prepare(
          'SELECT * FROM compaction_events WHERE conversation_id = ? AND epoch = ? ORDER BY id DESC LIMIT 1'
        ).get(conversation_id, Number(epoch));
      } else if (conversation_id) {
        target = this.db.prepare(
          'SELECT * FROM compaction_events WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
        ).get(conversation_id);
      } else {
        target = this.db.prepare(
          'SELECT * FROM compaction_events ORDER BY id DESC LIMIT 1'
        ).get();
      }

      if (target) {
        this.db.prepare(
          'UPDATE compaction_events SET acked_at = ?, drift_notes = ? WHERE id = ?'
        ).run(ts, String(drift_notes || ''), target.id);
      }

      const ackedEpoch = target ? target.epoch : (epoch ?? 0);
      this.db.prepare(
        `INSERT INTO workspace_meta (key, value, updated_at)
         VALUES ('last_ack_epoch', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(String(ackedEpoch), ts);

      if (confirmed_next_action && String(confirmed_next_action).trim()) {
        this.db.prepare(
          `INSERT INTO workspace_meta (key, value, updated_at)
           VALUES ('next_action', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).run(String(confirmed_next_action).trim(), ts);
      }

      return {
        acked_at: ts,
        event_id: target ? target.id : null,
        epoch: ackedEpoch,
        drift_notes: String(drift_notes || ''),
        confirmed_next_action: String(confirmed_next_action || '').trim(),
      };
    });
  }

  markBreakerTripped({ conversation_id = '', epoch = null } = {}) {
    return this.withTransaction(() => {
      let target;
      if (conversation_id && epoch !== null) {
        target = this.db.prepare(
          'SELECT id FROM compaction_events WHERE conversation_id = ? AND epoch = ? ORDER BY id DESC LIMIT 1'
        ).get(conversation_id, Number(epoch));
      } else {
        target = this.db.prepare('SELECT id FROM compaction_events ORDER BY id DESC LIMIT 1').get();
      }
      if (target) {
        this.db.prepare('UPDATE compaction_events SET breaker_tripped = 1 WHERE id = ?').run(target.id);
        return target.id;
      }
      return null;
    });
  }

  getLatestCompactionEvent(conversationId = null) {
    if (conversationId) {
      return this.db.prepare(
        'SELECT * FROM compaction_events WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
      ).get(conversationId) || null;
    }
    return this.db.prepare('SELECT * FROM compaction_events ORDER BY id DESC LIMIT 1').get() || null;
  }

  // --- FTS5 search ---

  searchArchive(query, { kind = null, limit = 10 } = {}) {
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));

    if (kind) {
      return this.db.prepare(
        `SELECT kind, ref_id, scope, body,
                snippet(archive_fts, 3, '[', ']', '...', 24) AS snippet,
                bm25(archive_fts) AS rank
         FROM archive_fts
         WHERE archive_fts MATCH ? AND kind = ?
         ORDER BY rank
         LIMIT ?`
      ).all(ftsQuery, String(kind), safeLimit);
    }

    return this.db.prepare(
      `SELECT kind, ref_id, scope, body,
              snippet(archive_fts, 3, '[', ']', '...', 24) AS snippet,
              bm25(archive_fts) AS rank
       FROM archive_fts
       WHERE archive_fts MATCH ?
       ORDER BY rank
       LIMIT ?`
    ).all(ftsQuery, safeLimit);
  }

  // --- High-level state helpers ---

  hasActiveState() {
    const invCount = this.db.prepare('SELECT COUNT(*) AS c FROM invariants WHERE active = 1').get().c;
    if (invCount > 0) return true;
    const taskCount = this.db.prepare(
      "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('pending', 'in_progress')"
    ).get().c;
    if (taskCount > 0) return true;
    const failCount = this.db.prepare('SELECT COUNT(*) AS c FROM failures WHERE active = 1').get().c;
    return failCount > 0;
  }

  getSnapshot() {
    const meta = this.getAllMeta();
    const invariants = this.listInvariants({ activeOnly: true, limit: 100 });
    const tasks = this.listTasks({ includeArchived: false, limit: 200 });
    const readyTasks = this.getReadyTasks({ includeInProgress: true });
    const failures = this.listFailures({ activeOnly: true, limit: 50 });
    const decisions = this.listDecisions({ activeOnly: true, limit: 50 });
    const latestCompaction = this.getLatestCompactionEvent();
    return {
      workspaceId: this.context.workspaceId,
      canonicalRoot: this.context.canonicalRoot,
      meta,
      invariants,
      tasks,
      readyTasks,
      failures,
      decisions,
      latestCompaction,
    };
  }
}

export function openStore(workspacePath, options = {}) {
  const context = resolveWorkspaceContext(workspacePath, options);
  return new EngramStore(context, options);
}
