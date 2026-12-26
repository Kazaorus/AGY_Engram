import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildRecoveryCapsule } from './capsule.mjs';
import { loadConfig } from './paths.mjs';
import { MEMORY_SOURCES, openStore, redactSensitive } from './store.mjs';

export const SERVER_INFO = Object.freeze({
  name: 'agy-engram',
  version: '0.1.0',
});

export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const sourceStep = { type: 'integer', minimum: 0, description: 'Tool step supplied by the host when available.' };
const memoryProperties = {
  source: { type: 'string', enum: MEMORY_SOURCES, description: 'Use user only for explicit instructions. Defaults to unknown.' },
  valid_until: { type: 'string', format: 'date-time', description: 'Optional expiry, ISO 8601 with time zone.' },
  supersedes: { type: 'string', description: 'ID of a different record of the same kind to replace permanently.' },
  verified_at: { type: 'string', format: 'date-time' },
  git_head: { type: 'string', description: 'Git revision at verification, 7–64 hexadecimal digits.' },
  task_id: { type: 'string', description: 'Related task ID for selective recall.' },
  branch: { type: 'string' },
};

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'engram_checkpoint',
    description:
      'One-shot batch persistence of active focus, next action, autonomous mode, invariants, tasks, failures, and decisions into the global SQLite store.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        conversation_id: { type: 'string', description: 'Scope session fields to this conversation.' },
        source_step: sourceStep,
        focus: { type: 'string', description: 'Current high-level working focus.' },
        next_action: { type: 'string', description: 'Exact next step anchor for resumption.' },
        autonomous_mode: { type: 'boolean', description: 'Enable or disable autonomous Stop-hook continuation guard.' },
        initial_goal: { type: 'string', description: 'Optional initial project/session goal.' },
        current_branch: { type: 'string', description: 'Optional active git branch name.' },
        invariants_add: {
          type: 'array',
          description: 'Hard constraints or red lines to add/pin.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  content: { type: 'string' },
                  scope: { type: 'string' },
                  ...memoryProperties,
                  pinned: { type: 'boolean' },
                },
                required: ['content'],
              },
            ],
          },
        },
        tasks_upsert: {
          type: 'array',
          description: 'Tasks to insert or update in the DAG.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'archived'] },
              depends_on: { type: 'array', items: { type: 'string' } },
              priority: { type: 'number' },
              verified_by: { type: 'string' },
              notes: { type: 'string' },
              branch: { type: 'string' },
            },
          },
        },
        failures_add: {
          type: 'array',
          description: 'Failed/rejected approaches to record in the ledger.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              ...memoryProperties,
              approach: { type: 'string' },
              why_failed: { type: 'string' },
              do_not_retry_unless: { type: 'string' },
              related_files: { type: 'array', items: { type: 'string' } },
            },
            required: ['approach', 'why_failed'],
          },
        },
        decisions_add: {
          type: 'array',
          description: 'Architectural or implementation decisions with affected file freshness tracking.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              ...memoryProperties,
              decision: { type: 'string' },
              rationale: { type: 'string' },
              affected_files: { type: 'array', items: { type: 'string' } },
            },
            required: ['decision', 'rationale'],
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'engram_pin',
    description:
      'Add a pinned invariant/red line or explicitly retire an obsolete invariant (automatically archived into FTS5).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        action: { type: 'string', enum: ['add', 'retire'], description: 'Operation to perform.' },
        content: { type: 'string', description: 'Invariant text (required for action="add").' },
        id: { type: 'string', description: 'Invariant ID (required for action="retire", optional for "add").' },
        scope: { type: 'string', description: 'Optional scope label (e.g. "global", "auth").' },
        conversation_id: { type: 'string' },
        source_step: sourceStep,
        ...memoryProperties,
        pinned: { type: 'boolean', description: 'Whether the invariant is pinned in P1 (default true).' },
        reason: { type: 'string', description: 'Retirement rationale (used with action="retire").' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'engram_task',
    description:
      'Maintain the structured task DAG: upsert tasks, query ready tasks with satisfied dependencies, or archive done tasks into FTS5.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        action: { type: 'string', enum: ['upsert', 'ready', 'archive_done'], description: 'Task operation.' },
        id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'archived'] },
        depends_on: { type: 'array', items: { type: 'string' } },
        priority: { type: 'number' },
        verified_by: { type: 'string' },
        notes: { type: 'string' },
        branch: { type: 'string' },
        keep_recent: { type: 'number', description: 'For action="archive_done": number of newest done tasks to keep unarchived (default 0).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'engram_rehydrate',
    description:
      'Fetch the character-budgeted Ground-Truth recovery capsule including invariants, focus, verified completions, failures, decisions with [STALE] checks, and ready tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        conversation_id: { type: 'string', description: 'Restore this conversation, including its pending recovery ID.' },
        invariant_offset: { type: 'integer', minimum: 0, description: 'Fetch a page of complete invariants starting at this zero-based offset.' },
        include_trace_limit: { type: 'number', description: 'Max recent auto_trace records to consider (default 15).' },
        include_git: { type: 'boolean', description: 'Whether to probe live git status/branch/HEAD (default true).' },
        max_chars: { type: 'number', description: 'Optional capsule character budget override (default 10500).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'engram_ack_rehydrate',
    description:
      'Acknowledge reconciliation between the Ground-Truth recovery capsule and compacted summary, record any drift notes and confirmed next action, and unlock the post-compaction write gate.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        summary_drift_notes: { type: 'string', description: 'Optional notes on details dropped or drifted by compaction.' },
        confirmed_next_action: { type: 'string', description: 'Verified next action after reconciling ground truth.' },
        conversation_id: { type: 'string', description: 'Conversation ID from the capsule.' },
        recovery_id: { type: 'string', description: 'Single-use recovery ID from the current capsule.' },
      },
      required: ['conversation_id', 'recovery_id', 'confirmed_next_action'],
      additionalProperties: false,
    },
  },
  {
    name: 'engram_search',
    description:
      'Full-text search across active and historical invariants, archived tasks, decisions, failures and auto_trace logs. Check memory_status before reuse.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional target workspace path; defaults to process cwd.' },
        conversation_id: { type: 'string', description: 'Calling conversation, normally bound by the host.' },
        query: { type: 'string', description: 'Search query string.' },
        kind: { type: 'string', enum: ['task', 'decision', 'invariant', 'failure', 'trace'], description: 'Optional bucket filter.' },
        limit: { type: 'number', description: 'Max results to return (1-100, default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
]);

const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));

function textResult(text, isError = false) {
  const res = {
    content: [{ type: 'text', text: String(text) }],
  };
  if (isError) {
    res.isError = true;
  }
  return res;
}

function jsonResult(payload, isError = false) {
  return textResult(JSON.stringify(payload, null, 2), isError);
}

// Only free-text memory goes through redaction. Preserve identifiers and paths.
function redactMemoryFields(value) {
  if (Array.isArray(value)) return value.map(redactMemoryFields);
  if (typeof value === 'string') return redactSensitive(value);
  if (!value || typeof value !== 'object') return value;
  const result = { ...value };
  for (const key of ['focus', 'next_action', 'initial_goal', 'invariants_add', 'tasks_upsert',
    'failures_add', 'decisions_add', 'content', 'title', 'notes', 'verified_by', 'reason',
    'approach', 'why_failed', 'do_not_retry_unless', 'decision', 'rationale',
    'summary_drift_notes', 'confirmed_next_action']) {
    if (Object.hasOwn(result, key)) result[key] = redactMemoryFields(result[key]);
  }
  return result;
}

export function handleToolCall(name, rawArgs = {}, options = {}) {
  if (!TOOL_NAMES.has(name)) {
    const err = new Error(`Unknown tool: ${name}`);
    err.jsonRpcCode = -32602;
    throw err;
  }

  if (rawArgs !== null && rawArgs !== undefined && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    return textResult('Error: tool arguments must be a JSON object.', true);
  }

  const args = redactMemoryFields(rawArgs || {});
  const workspacePath = typeof args.workspace_path === 'string' && args.workspace_path.trim()
    ? args.workspace_path.trim()
    : (options.defaultWorkspacePath || process.cwd());

  let store;
  try {
    store = openStore(workspacePath, options.storeOptions || {});

    switch (name) {
      case 'engram_checkpoint': {
        const result = store.checkpoint({
          conversation_id: args.conversation_id,
          source_step: args.source_step,
          focus: args.focus,
          next_action: args.next_action,
          autonomous_mode: args.autonomous_mode,
          initial_goal: args.initial_goal,
          current_branch: args.current_branch,
          invariants_add: Array.isArray(args.invariants_add) ? args.invariants_add : [],
          tasks_upsert: Array.isArray(args.tasks_upsert) ? args.tasks_upsert : [],
          failures_add: Array.isArray(args.failures_add) ? args.failures_add : [],
          decisions_add: Array.isArray(args.decisions_add) ? args.decisions_add : [],
        });
        return jsonResult({
          ok: true,
          workspace_id: store.context.workspaceId,
          ...result,
        });
      }

      case 'engram_pin': {
        if (args.action === 'add') {
          if (typeof args.content !== 'string' || !args.content.trim()) {
            return textResult('Error: engram_pin(action="add") requires a non-empty "content" string.', true);
          }
          const invariant = store.addInvariant(args);
          return jsonResult({ ok: true, action: 'add', invariant });
        }

        if (args.action === 'retire') {
          if (typeof args.id !== 'string' || !args.id.trim()) {
            return textResult('Error: engram_pin(action="retire") requires a non-empty "id" string.', true);
          }
          const retired = store.retireInvariant(args.id.trim(), args.reason || '');
          if (!retired) {
            return textResult(`Error: invariant "${args.id.trim()}" not found.`, true);
          }
          return jsonResult({ ok: true, action: 'retire', invariant: retired });
        }

        return textResult(
          `Error: invalid engram_pin action "${String(args.action)}". Expected "add" or "retire".`,
          true
        );
      }

      case 'engram_task': {
        if (args.action === 'upsert') {
          const task = store.upsertTask({
            id: args.id,
            title: args.title,
            status: args.status,
            depends_on: args.depends_on,
            priority: args.priority,
            verified_by: args.verified_by,
            notes: args.notes,
            branch: args.branch,
          });
          return jsonResult({ ok: true, action: 'upsert', task });
        }

        if (args.action === 'ready') {
          const tasks = store.getReadyTasks({ includeInProgress: true });
          return jsonResult({
            ok: true,
            action: 'ready',
            ready_count: tasks.length,
            tasks,
          });
        }

        if (args.action === 'archive_done') {
          const keepRecent = Number.isFinite(Number(args.keep_recent))
            ? Math.max(0, Math.floor(Number(args.keep_recent)))
            : 0;
          const archived = store.archiveDoneTasks({ keepRecent });
          return jsonResult({ ok: true, action: 'archive_done', ...archived });
        }

        return textResult(
          `Error: invalid engram_task action "${String(args.action)}". Expected "upsert", "ready", or "archive_done".`,
          true
        );
      }

      case 'engram_rehydrate': {
        const config = loadConfig({ dataRoot: store.context.dataRoot });
        const maxChars = Number.isFinite(Number(args.max_chars)) && Number(args.max_chars) > 0
          ? Number(args.max_chars)
          : config.capsuleMaxChars;
        const capsule = buildRecoveryCapsule(store, {
          maxChars,
          conversationId: args.conversation_id,
          invariantOffset: args.invariant_offset,
          maxPinnedInvariants: config.maxPinnedInvariants,
          includeTraceLimit: args.include_trace_limit,
          includeGit: args.include_git !== false,
        });
        return textResult(capsule);
      }

      case 'engram_ack_rehydrate': {
        if (typeof args.confirmed_next_action !== 'string' || !args.confirmed_next_action.trim()) {
          return textResult(
            'Error: engram_ack_rehydrate requires a non-empty "confirmed_next_action" string.',
            true
          );
        }
        const ack = store.ackCompaction({
          conversation_id: args.conversation_id,
          recovery_id: args.recovery_id,
          drift_notes: args.summary_drift_notes || '',
          confirmed_next_action: args.confirmed_next_action,
        });
        return jsonResult({
          ok: true,
          write_gate: 'unlocked',
          workspace_id: store.context.workspaceId,
          ...ack,
        });
      }

      case 'engram_search': {
        if (typeof args.query !== 'string' || !args.query.trim()) {
          return textResult('Error: engram_search requires a non-empty "query" string.', true);
        }
        const validKinds = new Set(['task', 'decision', 'invariant', 'failure', 'trace']);
        if (args.kind !== undefined && args.kind !== null && args.kind !== '' && !validKinds.has(args.kind)) {
          return textResult(
            `Error: invalid kind "${String(args.kind)}". Expected one of: ${[...validKinds].join(', ')}.`,
            true
          );
        }
        const results = store.searchArchive(args.query, {
          kind: args.kind || null,
          limit: args.limit ?? 10,
        });
        for (const hit of results) {
          if (hit.source_conversation !== args.conversation_id) delete hit.source_conversation;
        }
        return jsonResult({
          ok: true,
          query: args.query,
          kind: args.kind || null,
          count: results.length,
          results,
        });
      }

      default: {
        const err = new Error(`Unknown tool: ${name}`);
        err.jsonRpcCode = -32602;
        throw err;
      }
    }
  } catch (err) {
    if (err && typeof err.jsonRpcCode === 'number') {
      throw err;
    }
    return textResult(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    if (store) {
      store.close();
    }
  }
}

function makeResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function makeError(id, code, message, data) {
  const errObj = { code, message };
  if (data !== undefined) {
    errObj.data = data;
  }
  return { jsonrpc: '2.0', id, error: errObj };
}

export function handleJsonRpcMessage(msg, options = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return makeError(null, -32600, 'Invalid Request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;

  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return hasId ? makeError(id, -32600, 'Invalid Request') : null;
  }

  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // Notifications (no id) must not produce a JSON-RPC response
  if (!hasId) {
    return null;
  }

  switch (method) {
    case 'initialize': {
      const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : DEFAULT_PROTOCOL_VERSION;
      return makeResponse(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
    }

    case 'ping':
      return makeResponse(id, {});

    case 'tools/list':
      return makeResponse(id, {
        tools: TOOL_DEFINITIONS,
      });

    case 'tools/call': {
      if (typeof params.name !== 'string' || !params.name.trim()) {
        return makeError(id, -32602, 'Invalid params: "name" must be a non-empty string.');
      }
      try {
        const result = handleToolCall(params.name.trim(), params.arguments || {}, options);
        return makeResponse(id, result);
      } catch (err) {
        const code = typeof err?.jsonRpcCode === 'number' ? err.jsonRpcCode : -32603;
        return makeError(id, code, err instanceof Error ? err.message : String(err));
      }
    }

    default:
      return makeError(id, -32601, `Method not found: ${method}`);
  }
}

export function startStdioServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;

  let buffer = '';

  const writeMessage = (payload) => {
    if (!payload) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeMessage(makeError(null, -32700, 'Parse error'));
      return;
    }

    const response = handleJsonRpcMessage(parsed, options);
    if (response) {
      writeMessage(response);
    }
  };

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      processLine(line);
    }
  });

  input.on('end', () => {
    if (buffer.trim()) {
      processLine(buffer);
      buffer = '';
    }
  });
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync.native(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync.native(fileURLToPath(import.meta.url));
    return argvReal === selfReal;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  startStdioServer();
}
