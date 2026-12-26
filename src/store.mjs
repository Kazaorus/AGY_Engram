import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDefaultCursor } from './transcript.mjs';
import { resolveWorkspaceContext, updateRegistry } from './paths.mjs';

const VALID_TASK_STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked', 'archived']);
export const MEMORY_SOURCES = ['user', 'test', 'discovery', 'model', 'tool', 'unknown'];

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

export function redactSensitive(value) {
  return String(value)
    .replace(/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
    .replace(/(\b(?:bearer|basic)\s+)[^\s'"]+/gi, '$1[REDACTED]')
    .replace(/((?:\b(?:authorization|cookie|[\w-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key))["']?\s*[:=]\s*|--[\w-]*(?:token|password|passwd|secret|api[_-]?key)\s+))(?:"[^"]*"|'[^']*'|[^\s"'&;,]+)/gi, '$1[REDACTED]')
    .replace(/(:\/\/)[^/\s@]+@/g, '$1[REDACTED]@');
}

function taskEvidence(existing, status, evidence) {
  if (evidence !== undefined) return String(evidence || '').trim() || null;
  if (status !== 'done' && status !== 'archived') return null;
  return existing?.verified_by ?? null;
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

const MEMORY_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_meta (
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  source TEXT NOT NULL,
  source_conversation TEXT,
  source_step INTEGER,
  valid_until TEXT,
  verified_at TEXT,
  git_head TEXT,
  task_id TEXT,
  branch TEXT,
  superseded_by TEXT,
  PRIMARY KEY (kind, ref_id)
);`;

function timestamp(value, field) {
  if (value == null) return null;
  const day = typeof value === 'string' && value.slice(0, 10);
  if (!day || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new Error(`${field} requires an ISO timestamp with a time zone.`);
  }
  return new Date(value).toISOString();
}

const MEMORY_FIELDS = `m.source AS origin, m.source_conversation, m.source_step, m.valid_until,
  m.verified_at, m.git_head, m.task_id, m.branch, m.superseded_by`;

function memoryFields(row) {
  const status = row.superseded_by ? 'superseded' : !row.active ? 'retired'
    : row.valid_until && row.valid_until <= nowIso() ? 'expired' : 'active';
  return {
    active: status === 'active',
    memory_status: status,
    source: row.origin ?? row.source ?? 'unknown',
    source_conversation: row.source_conversation,
    source_step: row.source_step,
    valid_until: row.valid_until,
    verified_at: row.verified_at,
    git_head: row.git_head,
    task_id: row.task_id,
    branch: row.branch,
    superseded_by: row.superseded_by,
  };
}

const SCHEMA_SQL = `
${MEMORY_SCHEMA}
CREATE TABLE IF NOT EXISTS workspace_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  cursor_json TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS next_actions (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  step_idx INTEGER NOT NULL,
  action TEXT NOT NULL,
  ack_epoch INTEGER
);
CREATE INDEX IF NOT EXISTS idx_next_actions_conv ON next_actions(conversation_id, id);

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

CREATE TABLE IF NOT EXISTS discarded_traces (trace_id INTEGER PRIMARY KEY);
CREATE VIEW IF NOT EXISTS active_traces AS
  SELECT * FROM auto_trace WHERE id NOT IN (SELECT trace_id FROM discarded_traces);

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

    if (options.preview && fs.existsSync(context.dbPath)) {
      this.db = new DatabaseSync(context.dbPath, { readOnly: true });
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_meta'").get()) {
        this.db.exec(MEMORY_SCHEMA.replace('CREATE TABLE', 'CREATE TEMP TABLE'));
      }
      // Preview must also work with a database that predates branch filtering.
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'active_traces'").get()) {
        this.db.exec('CREATE TEMP VIEW active_traces AS SELECT * FROM auto_trace');
      }
      return;
    }
    if (!options.preview) fs.mkdirSync(context.workspaceDir, { recursive: true });
    this.db = new DatabaseSync(options.preview ? ':memory:' : context.dbPath);

    try {
      runWithBusyRetry(() => {
        this.db.exec('PRAGMA busy_timeout = 3000;');
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA foreign_keys = ON;');
        this.db.exec(SCHEMA_SQL);
      });
    } catch (err) {
      this.close();
      throw err;
    }

    if (!options.preview && options.registerWorkspace !== false) {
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
    // Hook updates and their nested store writes commit as one unit.
    if (this.inTransaction) return fn();
    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE;');
      this.inTransaction = true;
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
      } finally {
        this.inTransaction = false;
      }
    });
  }

  getCursor(id) {
    const row = this.db.prepare('SELECT cursor_json FROM conversations WHERE id = ?').get(id);
    return row?.cursor_json ? JSON.parse(row.cursor_json) : null;
  }

  saveCursor(id, cursor) {
    this.db.prepare(
      'INSERT INTO conversations (id, cursor_json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET cursor_json = excluded.cursor_json'
    ).run(id, JSON.stringify(cursor));
  }

  getConversationMeta(id) {
    const row = this.db.prepare('SELECT meta_json FROM conversations WHERE id = ?').get(id);
    return row ? JSON.parse(row.meta_json) : {};
  }

  setConversationMeta(id, values) {
    const merged = { ...this.getConversationMeta(id), ...values };
    this.db.prepare(
      'INSERT INTO conversations (id, meta_json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET meta_json = excluded.meta_json'
    ).run(id, JSON.stringify(merged));
  }

  // MCP commits before PostToolUse provides the exact host step.
  recordNextAction(id, action, step, ackEpoch = null) {
    this.db.prepare(
      'INSERT INTO next_actions (conversation_id, step_idx, action, ack_epoch) VALUES (?, ?, ?, ?)'
    ).run(id, step, action, ackEpoch);
  }

  refineNextActionStep(id, step, action, ackEpoch = null) {
    this.db.prepare(`
      UPDATE next_actions SET step_idx = ?
      WHERE id = (SELECT max(id) FROM next_actions WHERE conversation_id = ?)
        AND action = ? AND ack_epoch IS ?
    `).run(step, id, action, ackEpoch);
  }

  rewindConversation(id, step) {
    // Invalidate by row ID so future writes reusing these steps remain visible.
    this.db.prepare(`
      INSERT OR IGNORE INTO discarded_traces
      SELECT id FROM auto_trace WHERE conversation_id = ? AND (step_idx >= ? OR step_idx = 0)
    `).run(id, step);
    this.db.prepare('DELETE FROM next_actions WHERE conversation_id = ? AND step_idx >= ?').run(id, step);
    const previous = this.db.prepare(`
      SELECT action, (SELECT max(ack_epoch) FROM next_actions WHERE conversation_id = ?) AS epoch
      FROM next_actions WHERE conversation_id = ? ORDER BY id DESC LIMIT 1
    `).get(id, id);
    // Legacy values without an origin step cannot be trusted after a rewind.
    this.setConversationMeta(id, { next_action: previous?.action ?? '', last_ack_epoch: String(previous?.epoch ?? 0) });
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

  getAllMeta(conversationId = null) {
    const rows = this.db.prepare('SELECT key, value FROM workspace_meta').all();
    const meta = {};
    for (const row of rows) {
      meta[row.key] = row.value;
    }
    return conversationId ? { ...meta, ...this.getConversationMeta(conversationId) } : meta;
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

  // Only internal bucket names enter SQL. Legacy rows have no metadata and no expiry.
  _memories(kind, { activeOnly = true, limit = 30, id = null } = {}) {
    if (!['invariant', 'decision', 'failure'].includes(kind)) throw new Error('Invalid memory kind.');
    const order = kind === 'invariant' ? 'b.pinned DESC, b.created_at, b.rowid' : 'b.created_at DESC, b.rowid DESC';
    const filter = activeOnly ? 'AND b.active = 1 AND m.superseded_by IS NULL AND (m.valid_until IS NULL OR m.valid_until > ?)' : '';
    return this.db.prepare(
      `SELECT b.*, ${MEMORY_FIELDS} FROM ${kind}s b LEFT JOIN memory_meta m
       ON m.kind = ? AND m.ref_id = b.id
       WHERE 1 ${id === null ? '' : 'AND b.id = ?'} ${filter}
       ORDER BY b.active DESC, ${order} LIMIT ?`
    ).all(kind, ...(id === null ? [] : [id]), ...(activeOnly ? [nowIso()] : []), limit);
  }

  _memory(kind, id) {
    return this._memories(kind, { id, activeOnly: false, limit: 1 })[0];
  }

  _saveMemory(kind, id, item, fields) {
    const old = this._memory(kind, id);
    if (old?.superseded_by) throw new Error('Cannot reuse a superseded memory ID.');
    // Repeating the same fact must not transfer its attribution to the caller.
    const unchanged = old && Object.entries(fields).every(([key, value]) => old[key] === value);
    const original = unchanged && (item.source === undefined || item.source === (old.origin ?? old.source)) ? old : null;
    const source = item.source ?? original?.origin ?? original?.source ?? 'unknown';
    const conversation_id = original ? original.source_conversation : item.conversation_id;
    const source_step = original ? original.source_step : item.source_step;
    const { task_id = old?.task_id, branch = old?.branch, supersedes, git_head = original?.git_head,
      verified_at = original?.verified_at, valid_until = old?.valid_until } = item;
    if (!MEMORY_SOURCES.includes(source)) throw new Error('Invalid memory source.');
    if (source_step != null && (!Number.isSafeInteger(source_step) || source_step < 0)) {
      throw new Error('Invalid source_step.');
    }
    if (git_head != null && (typeof git_head !== 'string' || !/^[a-f0-9]{7,64}$/i.test(git_head))) {
      throw new Error('Invalid git_head.');
    }
    const until = timestamp(valid_until, 'valid_until');
    const verified = timestamp(verified_at, 'verified_at');
    if (supersedes !== undefined) {
      const prior = typeof supersedes === 'string' && this._memory(kind, supersedes);
      if (!prior?.active || prior.id === id || prior.superseded_by || (until && until <= nowIso())) {
        throw new Error('Replacement requires a different, existing memory ID of the same kind and a valid successor.');
      }
      if (kind === 'invariant') this.retireInvariant(prior.id, 'Superseded');
      else this.db.prepare(`UPDATE ${kind}s SET active = 0 WHERE id = ?`).run(prior.id);
      this.db.prepare(`INSERT INTO memory_meta (kind, ref_id, source, superseded_by) VALUES (?, ?, ?, ?)
        ON CONFLICT(kind, ref_id) DO UPDATE SET superseded_by = excluded.superseded_by`)
        .run(kind, prior.id, prior.source ?? 'unknown', id);
    }
    this.db.prepare(`INSERT OR REPLACE INTO memory_meta
      (kind, ref_id, source, source_conversation, source_step, valid_until, verified_at, git_head, task_id, branch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(kind, id, source, conversation_id || null,
        source_step ?? null, until, verified, git_head ?? null, task_id ?? null, branch ?? null);
    const reverified = verified && (!old?.verified_at || verified > old.verified_at);
    return { source, previousMtimes: unchanged && !reverified ? old.file_mtimes_json : null };
  }

  // --- Bucket 1: invariants ---

  addInvariant(item = {}) {
    const { id, content, scope = 'global', pinned = true } = item;
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    if (!cleanContent) {
      throw new Error('Invariant content must be a non-empty string.');
    }
    const cleanScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'global';
    const pinnedInt = pinned ? 1 : 0;

    return this.withTransaction(() => {
      const ts = nowIso();
      const duplicate = !id && this.db.prepare(
        'SELECT id FROM invariants WHERE active = 1 AND content = ? AND scope = ? LIMIT 1'
      ).get(cleanContent, cleanScope);
      const finalId = id || duplicate?.id || makeId('inv');
      const { source } = this._saveMemory('invariant', finalId, item, { content: cleanContent, scope: cleanScope });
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
      ).run(finalId, cleanContent, cleanScope, source, pinnedInt, ts, ts);
      this._indexArchive('invariant', finalId, cleanScope, cleanContent);

      return this._hydrateInvariant(this._memory('invariant', finalId));
    });
  }

  retireInvariant(id, reason = '') {
    if (!id || typeof id !== 'string') {
      throw new Error('Invariant id is required to retire an invariant.');
    }
    return this.withTransaction(() => {
      const existing = this._memory('invariant', id);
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

      return this._hydrateInvariant(this._memory('invariant', id));
    });
  }

  listInvariants({ activeOnly = true, limit = 50 } = {}) {
    return this._memories('invariant', { activeOnly, limit }).map(row => this._hydrateInvariant(row));
  }

  _hydrateInvariant(row) {
    if (!row) return null;
    return {
      ...memoryFields(row),
      id: row.id,
      content: row.content,
      scope: row.scope,
      pinned: Boolean(row.pinned),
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
      const finalVerifiedBy = taskEvidence(existing, finalStatus, verified_by);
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

  addFailure(item = {}) {
    const { id, approach, why_failed, do_not_retry_unless = null, related_files = [] } = item;
    const cleanApproach = typeof approach === 'string' ? approach.trim() : '';
    const cleanWhy = typeof why_failed === 'string' ? why_failed.trim() : '';
    if (!cleanApproach || !cleanWhy) {
      throw new Error('Failure requires both non-empty approach and why_failed.');
    }
    const files = Array.isArray(related_files) ? related_files.map(String) : [];

    return this.withTransaction(() => {
      const ts = nowIso();
      const finalId = id || makeId('fail');
      this._saveMemory('failure', finalId, item, {
        approach: cleanApproach, why_failed: cleanWhy, do_not_retry_unless: do_not_retry_unless || null,
        related_files_json: JSON.stringify(files),
      });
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

      return this._hydrateFailure(this._memory('failure', finalId));
    });
  }

  listFailures({ activeOnly = true, limit = 30 } = {}) {
    return this._memories('failure', { activeOnly, limit }).map(row => this._hydrateFailure(row));
  }

  _hydrateFailure(row) {
    if (!row) return null;
    return {
      ...memoryFields(row),
      id: row.id,
      approach: row.approach,
      why_failed: row.why_failed,
      do_not_retry_unless: row.do_not_retry_unless ?? null,
      related_files: safeJsonParse(row.related_files_json, []),
      created_at: row.created_at,
    };
  }

  // --- Bucket 4: decisions ---

  addDecision(item = {}) {
    const { id, decision, rationale, affected_files = [], file_mtimes = null } = item;
    const cleanDecision = typeof decision === 'string' ? decision.trim() : '';
    const cleanRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!cleanDecision || !cleanRationale) {
      throw new Error('Decision requires both non-empty decision and rationale.');
    }
    const files = Array.isArray(affected_files) ? affected_files.map(String) : [];

    return this.withTransaction(() => {
      const ts = nowIso();
      const finalId = id || makeId('dec');
      const { previousMtimes } = this._saveMemory('decision', finalId, item, {
        decision: cleanDecision, rationale: cleanRationale, affected_files_json: JSON.stringify(files),
      });
      const mtimes = previousMtimes && !file_mtimes
        ? previousMtimes : JSON.stringify(captureFileMtimes(this.context.rawRoot, files, file_mtimes));
      this.db.prepare(
        `INSERT INTO decisions (id, decision, rationale, affected_files_json, file_mtimes_json, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           decision = excluded.decision,
           rationale = excluded.rationale,
           affected_files_json = excluded.affected_files_json,
           file_mtimes_json = excluded.file_mtimes_json,
           active = 1`
      ).run(finalId, cleanDecision, cleanRationale, JSON.stringify(files), mtimes, ts);

      const body = [
        cleanDecision,
        `Rationale: ${cleanRationale}`,
        files.length ? `Files: ${files.join(', ')}` : '',
      ].filter(Boolean).join('\n');
      this._indexArchive('decision', finalId, files[0] || 'decision', body);

      return this._hydrateDecision(this._memory('decision', finalId));
    });
  }

  listDecisions({ activeOnly = true, limit = 30 } = {}) {
    return this._memories('decision', { activeOnly, limit }).map(row => this._hydrateDecision(row));
  }

  _hydrateDecision(row) {
    if (!row) return null;
    return {
      ...memoryFields(row),
      id: row.id,
      decision: row.decision,
      rationale: row.rationale,
      affected_files: safeJsonParse(row.affected_files_json, []),
      file_mtimes: safeJsonParse(row.file_mtimes_json, {}),
      created_at: row.created_at,
    };
  }

  // --- One-shot checkpoint ---

  checkpoint({
    conversation_id,
    source_step,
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

      const scoped = {};
      const setMetaInline = (key, val) => {
        if (conversation_id && key !== 'current_branch') {
          scoped[key] = String(val);
          return;
        }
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
      if (conversation_id) {
        if (next_action !== undefined) {
          const cursor = this.getCursor(conversation_id);
          this.recordNextAction(conversation_id, scoped.next_action, (cursor?.lastStepIndex ?? -1) + 1);
        }
        this.setConversationMeta(conversation_id, scoped);
      }

      const attributed = item => ({ branch: current_branch, ...item, conversation_id, source_step });
      for (const inv of invariants_add) {
        const item = typeof inv === 'string' ? { content: inv } : inv;
        if (typeof item?.content !== 'string' || !item.content.trim()) continue;
        summary.invariants_added.push(this.addInvariant(attributed(item)).id);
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
        const finalVerifiedBy = taskEvidence(existing, finalStatus, t.verified_by);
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
        if (!f?.approach || !f.why_failed) continue;
        summary.failures_added.push(this.addFailure(attributed(f)).id);
      }

      for (const d of decisions_add) {
        if (!d?.decision || !d.rationale) continue;
        summary.decisions_added.push(this.addDecision(attributed(d)).id);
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
    const cleanPaths = Array.isArray(paths) ? paths.map(redactSensitive) : [];
    const cleanCmd = command ? redactSensitive(command).slice(0, 240) : null;
    const cleanErr = error_summary ? redactSensitive(error_summary).slice(0, 400) : null;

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

  listAutoTrace({ limit = 20, conversationId = null } = {}) {
    return this.db.prepare(
      'SELECT * FROM active_traces WHERE (? IS NULL OR conversation_id = ?) ORDER BY id DESC LIMIT ?'
    ).all(conversationId, conversationId, limit).map((row) => ({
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

  getModifiedFilesFromTrace({ limit = 30, conversationId = null } = {}) {
    const rows = this.db.prepare(
      "SELECT paths_json FROM active_traces WHERE ok = 1 AND paths_json != '[]' AND (? IS NULL OR conversation_id = ?) ORDER BY id DESC LIMIT 100"
    ).all(conversationId, conversationId);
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
    cursor = createDefaultCursor(conversation_id),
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
      const recoveryId = crypto.randomUUID();
      cursor.compactionEpoch = Number(epoch) || 1;
      Object.assign(cursor.writeGate, {
        locked: true, lockedAtEpoch: cursor.compactionEpoch, denyCount: 0,
        eventId: Number(res.lastInsertRowid), recoveryId,
      });
      this.saveCursor(conversation_id, cursor);
      return recoveryId;
    });
  }

  ackCompaction({ conversation_id, recovery_id, drift_notes = '', confirmed_next_action } = {}) {
    if (!conversation_id || !recovery_id || !confirmed_next_action?.trim()) {
      throw new Error('ACK requires conversation_id, recovery_id and confirmed_next_action.');
    }
    return this.withTransaction(() => {
      const cursor = this.getCursor(conversation_id);
      const gate = cursor?.writeGate;
      if (!gate?.locked || gate.recoveryId !== recovery_id) {
        throw new Error('No matching pending recovery. Check the current capsule.');
      }
      const ts = nowIso();
      const updated = this.db.prepare(
        'UPDATE compaction_events SET acked_at = ?, drift_notes = ? WHERE id = ? AND conversation_id = ? AND epoch = ? AND acked_at IS NULL AND breaker_tripped = 0'
      ).run(ts, String(drift_notes), gate.eventId, conversation_id, gate.lockedAtEpoch);
      if (!updated.changes) throw new Error('Recovery is no longer pending.');
      gate.locked = false;
      gate.denyCount = 0;
      const latest = cursor.compactionHistory.at(-1);
      if (latest) latest.ackedAtStep = Math.max(cursor.lastStepIndex + 1, latest.stepIndex + 2);
      this.saveCursor(conversation_id, cursor);
      const next = confirmed_next_action.trim();
      this.recordNextAction(conversation_id, next, latest?.ackedAtStep ?? cursor.lastStepIndex + 1, gate.lockedAtEpoch);
      this.setConversationMeta(conversation_id, { next_action: next, last_ack_epoch: String(gate.lockedAtEpoch) });
      return {
        acked_at: ts, event_id: gate.eventId, epoch: gate.lockedAtEpoch, recovery_id,
        conversation_id, drift_notes: String(drift_notes), confirmed_next_action: next,
      };
    });
  }

  markBreakerTripped(eventId) {
    this.db.prepare('UPDATE compaction_events SET breaker_tripped = 1 WHERE id = ?').run(eventId);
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

    // Older releases indexed only temporary and retired rules. Keep legacy
    // lookups read-only on the main database, including in preview mode.
    const indexes = ['archive_fts'];
    if (!kind || kind === 'invariant') {
      const missing = `SELECT 'invariant', id, scope, content FROM invariants
        WHERE active = 1 AND id NOT IN (SELECT ref_id FROM archive_fts WHERE kind = 'invariant')`;
      if (this.db.prepare(missing + ' LIMIT 1').get()) {
        this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.legacy_rules USING fts5(kind, ref_id, scope, body);
          DELETE FROM temp.legacy_rules;
          INSERT INTO temp.legacy_rules ${missing}`);
        indexes.push('legacy_rules');
      }
    }
    const sql = indexes.map(table => `SELECT kind, ref_id, scope, body,
        snippet(${table}, 3, '[', ']', '...', 24) AS snippet, bm25(${table}) AS rank
      FROM ${table} WHERE ${table} MATCH $query AND ($kind IS NULL OR kind = $kind)`).join(' UNION ALL ');
    const matches = this.db.prepare(sql + ' ORDER BY rank LIMIT $limit')
      .all({ $query: ftsQuery, $kind: kind, $limit: safeLimit });
    const annotate = rows => rows.map(row => {
      if (!['invariant', 'failure', 'decision'].includes(row.kind)) return row;
      const memory = this._memory(row.kind, row.ref_id);
      return memory ? { ...row, ...memoryFields(memory) } : row;
    });
    if (matches.length || !/\p{Script=Han}/u.test(query)) return annotate(matches);

    // unicode61 groups continuous Han text into a single term.
    const needle = query.trim();
    return annotate(this.db.prepare(
      `SELECT kind, ref_id, scope, body,
              substr(body, max(1, instr(body, ?) - 36), 120) AS snippet, 0 AS rank
       FROM (${indexes.map(table => `SELECT rowid, * FROM ${table}`).join(' UNION ALL ')})
       WHERE (? IS NULL OR kind = ?) AND instr(body, ?) > 0
       ORDER BY rowid DESC LIMIT ?`
    ).all(needle, kind, kind, needle, safeLimit));
  }

  // --- High-level state helpers ---

  hasActiveState(conversationId = null) {
    const meta = this.getAllMeta(conversationId);
    if (meta.active_focus || meta.next_action) return true;
    if (this.listInvariants({ limit: 1 }).length) return true;
    const taskCount = this.db.prepare(
      "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('pending', 'in_progress', 'blocked')"
    ).get().c;
    if (taskCount > 0) return true;
    return this.listFailures({ limit: 1 }).length > 0;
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
