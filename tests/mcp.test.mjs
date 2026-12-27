import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openStore } from '../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'src', 'mcp-server.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMcpClient(envOverrides = {}, cwd = REPO_ROOT) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', MCP_SERVER_PATH],
    {
      cwd,
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  const unsolicited = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).replace(/\r$/, '').trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== null && msg.id !== undefined && pending.has(msg.id)) {
        const resolver = pending.get(msg.id);
        pending.delete(msg.id);
        resolver(msg);
      } else {
        unsolicited.push(msg);
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });

  let nextId = 1;

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for JSON-RPC response for ${method} (id=${id}). stderr=${stderrBuf}`));
      }, 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  function sendRaw(rawLine) {
    return new Promise((resolve, reject) => {
      const startLen = unsolicited.length;
      child.stdin.write(`${rawLine}\n`);
      const startedAt = Date.now();
      const poll = () => {
        if (unsolicited.length > startLen) {
          resolve(unsolicited[unsolicited.length - 1]);
          return;
        }
        if (Date.now() - startedAt > 3000) {
          reject(new Error(`Timeout waiting for error response to raw line. stderr=${stderrBuf}`));
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });
  }

  const closed = new Promise(resolve => {
    child.once('close', code => resolve({ code, stderr: stderrBuf, unsolicited }));
  });
  function close() {
    if (!child.stdin.writableEnded) child.stdin.end();
    return closed;
  }

  return { request, notify, sendRaw, close };
}

describe('Phase 2: Zero-dependency Stdio MCP Server', () => {
  it('validates mcp_config.json schema uses lazy tool loading and PostToolUse matches call_mcp_tool', () => {
    const configPath = path.join(REPO_ROOT, 'mcp_config.json');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(cfg.mcpServers?.engram);
    assert.equal(cfg.mcpServers.engram.command, 'node');
    assert.ok(cfg.mcpServers.engram.args.includes('--disable-warning=ExperimentalWarning'));
    assert.ok(cfg.mcpServers.engram.args.includes('${PLUGIN_ROOT}/src/mcp-server.mjs'));
    // Omit eager per-tool declarations to avoid Antigravity host tool eviction ("not enabled").
    assert.equal(cfg.mcpServers.engram.tools, undefined);
    // Lazy MCP calls arrive as call_mcp_tool, so PostToolUse must match it for gate unlocks.
    const hooksPath = path.join(REPO_ROOT, 'hooks.json');
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const postMatchers = (hooks['agy-engram']?.PostToolUse || []).map((entry) => entry.matcher || '');
    assert.ok(postMatchers.some((m) => new RegExp(m).test('call_mcp_tool')));
  });

  it('completes initialize -> tools/list -> all 6 tools end-to-end with zero stderr noise and FTS5 recall', async () => {
    const tmp = makeTempDir('engram-mcp-e2e-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    const trackedFile = path.join(workspace, 'src', 'protocol.mjs');
    fs.writeFileSync(trackedFile, 'export const proto = "jsonrpc-2.0";\n', 'utf8');

    const client = startMcpClient({ AGY_ENGRAM_DATA_DIR: dataRoot }, workspace);

    try {
      // 1. Handshake: initialize + notifications/initialized + ping
      const initRes = await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(initRes.jsonrpc, '2.0');
      assert.equal(initRes.result.protocolVersion, '2025-03-26');
      assert.equal(initRes.result.serverInfo.name, 'agy-engram');
      for (const file of ['plugin.json', 'package.json']) {
        const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
        assert.equal(initRes.result.serverInfo.version, manifest.version, file);
      }
      assert.ok(initRes.result.capabilities.tools);

      client.notify('notifications/initialized', {});

      const pingRes = await client.request('ping');
      assert.deepEqual(pingRes.result, {});

      // 2. tools/list
      const listRes = await client.request('tools/list');
      const listedNames = listRes.result.tools.map((t) => t.name).sort();
      assert.deepEqual(listedNames, [
        'engram_ack_rehydrate',
        'engram_checkpoint',
        'engram_pin',
        'engram_rehydrate',
        'engram_search',
        'engram_task',
      ]);

      // 3. engram_checkpoint
      const schema = listRes.result.tools.find(t => t.name === 'engram_checkpoint').inputSchema.properties;
      assert.ok(schema.decisions_add.items.properties.source.enum.includes('tool'));
      assert.ok(schema.failures_add.items.properties.supersedes);
      assert.ok(schema.invariants_add.items.oneOf[1].properties.valid_until);
      const cpRes = await client.request('tools/call', {
        name: 'engram_checkpoint',
        arguments: {
          workspace_path: workspace,
          initial_goal: 'Deliver zero-dependency MCP server for AGY Engram.',
          focus: 'Testing all 6 MCP tools',
          next_action: 'Verify FTS5 archive search and write-gate ack',
          autonomous_mode: true,
          invariants_add: [
            { id: 'inv_zero_deps', content: 'Zero runtime npm dependencies allowed.', scope: 'deps', source: 'user' },
          ],
          tasks_upsert: [
            { id: 't_spec', title: 'Finalize Stdio JSON-RPC framing', status: 'done', verified_by: 'node --test' },
            { id: 't_tools', title: 'Implement 6 MCP tools', status: 'in_progress', depends_on: ['t_spec'], priority: 10 },
            { id: 't_docs', title: 'Write release notes', status: 'pending', depends_on: ['t_tools'], priority: 1 },
          ],
          failures_add: [
            {
              approach: 'Content-Length header framing only',
              why_failed: 'Newline-delimited JSON-RPC 2.0 is required by MCP Stdio transport',
              do_not_retry_unless: 'Client explicitly negotiates LSP framing',
            },
          ],
          decisions_add: [
            {
              id: 'dec_stdio',
              source: 'tool',
              task_id: 't_tools',
              decision: 'Use newline-delimited JSON-RPC 2.0 over stdio',
              rationale: 'Matches Antigravity MCP Stdio host transport without external SDK',
              affected_files: ['src/protocol.mjs'],
            },
          ],
        },
      });
      assert.equal(cpRes.result.isError, undefined);
      const cpBody = JSON.parse(cpRes.result.content[0].text);
      assert.equal(cpBody.ok, true);
      assert.deepEqual(cpBody.invariants_added, ['inv_zero_deps']);
      assert.equal(cpBody.tasks_upserted.length, 3);
      assert.equal(cpBody.decisions_added.length, 1);

      // 4. engram_pin (add + retire)
      const pinAddRes = await client.request('tools/call', {
        name: 'engram_pin',
        arguments: {
          workspace_path: workspace,
          action: 'add',
          id: 'inv_temp_flag',
          content: 'Temporary beta debug flag must stay off.',
          scope: 'runtime',
          source: 'discovery',
        },
      });
      const pinAddBody = JSON.parse(pinAddRes.result.content[0].text);
      assert.equal(pinAddBody.ok, true);
      assert.equal(pinAddBody.invariant.id, 'inv_temp_flag');

      const pinRetireRes = await client.request('tools/call', {
        name: 'engram_pin',
        arguments: {
          workspace_path: workspace,
          action: 'retire',
          id: 'inv_temp_flag',
          reason: 'Beta debug flag was removed in cleanup.',
        },
      });
      const pinRetireBody = JSON.parse(pinRetireRes.result.content[0].text);
      assert.equal(pinRetireBody.ok, true);
      assert.equal(pinRetireBody.invariant.active, false);

      // 5. engram_task (ready + upsert + archive_done)
      const readyRes = await client.request('tools/call', {
        name: 'engram_task',
        arguments: { workspace_path: workspace, action: 'ready' },
      });
      const readyBody = JSON.parse(readyRes.result.content[0].text);
      assert.equal(readyBody.ok, true);
      assert.deepEqual(readyBody.tasks.map((t) => t.id), ['t_tools']);

      const upsertRes = await client.request('tools/call', {
        name: 'engram_task',
        arguments: {
          workspace_path: workspace,
          action: 'upsert',
          id: 't_tools',
          status: 'done',
          verified_by: 'tests/mcp.test.mjs',
        },
      });
      assert.equal(JSON.parse(upsertRes.result.content[0].text).task.status, 'done');

      const archiveRes = await client.request('tools/call', {
        name: 'engram_task',
        arguments: { workspace_path: workspace, action: 'archive_done', keep_recent: 0 },
      });
      const archiveBody = JSON.parse(archiveRes.result.content[0].text);
      assert.equal(archiveBody.ok, true);
      assert.equal(archiveBody.archivedCount, 2);
      assert.ok(archiveBody.archivedIds.includes('t_spec'));
      assert.ok(archiveBody.archivedIds.includes('t_tools'));

      // 6. engram_rehydrate (fresh + stale after file edit)
      const rehydrateFresh = await client.request('tools/call', {
        name: 'engram_rehydrate',
        arguments: { workspace_path: workspace, include_git: false },
      });
      const freshText = rehydrateFresh.result.content[0].text;
      assert.ok(freshText.includes('Zero runtime npm dependencies allowed.'));
      assert.ok(freshText.includes('Deliver zero-dependency MCP server'));
      assert.equal(freshText.includes('[STALE:'), false);

      fs.writeFileSync(trackedFile, 'export const proto = "jsonrpc-2.0-updated";\n', 'utf8');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(trackedFile, future, future);

      const rehydrateStale = await client.request('tools/call', {
        name: 'engram_rehydrate',
        arguments: { workspace_path: workspace, include_git: false },
      });
      assert.ok(rehydrateStale.result.content[0].text.includes('[STALE:'));

      // 7. engram_ack_rehydrate (seed a compaction event then ack via MCP)
      const directStore = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      const recoveryId = directStore.recordCompactionEvent({
        conversation_id: 'conv-mcp-1',
        epoch: 1,
        signal: 'step_type',
        tokens_before: 175000,
        tokens_after: 38000,
      });
      directStore.close();

      const ackRes = await client.request('tools/call', {
        name: 'engram_ack_rehydrate',
        arguments: {
          workspace_path: workspace,
          conversation_id: 'conv-mcp-1',
          recovery_id: recoveryId,
          summary_drift_notes: 'Compacted summary omitted src/protocol.mjs staleness.',
          confirmed_next_action: 'Re-read src/protocol.mjs before completing release notes.',
        },
      });
      const ackBody = JSON.parse(ackRes.result.content[0].text);
      assert.equal(ackBody.ok, true);
      assert.equal(ackBody.write_gate, 'unlocked');
      assert.equal(ackBody.epoch, 1);

      const rehydrateAfterAck = await client.request('tools/call', {
        name: 'engram_rehydrate',
        arguments: { workspace_path: workspace, conversation_id: 'conv-mcp-1', include_git: false },
      });
      assert.ok(
        rehydrateAfterAck.result.content[0].text.includes(
          'Re-read src/protocol.mjs before completing release notes.'
        )
      );

      // 8. engram_search via FTS5 (archived tasks, historical decisions, retired invariants)
      const liveRule = await client.request('tools/call', {
        name: 'engram_search',
        arguments: { workspace_path: workspace, query: 'runtime npm dependencies', kind: 'invariant' },
      });
      const liveHits = JSON.parse(liveRule.result.content[0].text).results;
      assert.deepEqual(liveHits.map(hit => [hit.ref_id, hit.memory_status]), [['inv_zero_deps', 'active']]);

      const searchArchivedTask = await client.request('tools/call', {
        name: 'engram_search',
        arguments: { workspace_path: workspace, query: 'Stdio JSON-RPC framing', kind: 'task' },
      });
      const taskSearchBody = JSON.parse(searchArchivedTask.result.content[0].text);
      assert.equal(taskSearchBody.ok, true);
      assert.equal(taskSearchBody.count, 1);
      assert.equal(taskSearchBody.results[0].ref_id, 't_spec');

      const searchDecision = await client.request('tools/call', {
        name: 'engram_search',
        arguments: { workspace_path: workspace, query: 'newline-delimited Antigravity', kind: 'decision' },
      });
      const decSearchBody = JSON.parse(searchDecision.result.content[0].text);
      assert.equal(decSearchBody.ok, true);
      assert.equal(decSearchBody.count, 1);
      assert.equal(decSearchBody.results[0].ref_id, 'dec_stdio');
      assert.equal(decSearchBody.results[0].source, 'tool');
      assert.equal(decSearchBody.results[0].task_id, 't_tools');
      assert.equal(decSearchBody.results[0].memory_status, 'active');

      const searchRetiredInv = await client.request('tools/call', {
        name: 'engram_search',
        arguments: { workspace_path: workspace, query: 'beta debug flag', kind: 'invariant' },
      });
      const invSearchBody = JSON.parse(searchRetiredInv.result.content[0].text);
      assert.equal(invSearchBody.count, 1);
      assert.equal(invSearchBody.results[0].ref_id, 'inv_temp_flag');
      assert.equal(invSearchBody.results[0].memory_status, 'retired');

      const { code, stderr } = await client.close();
      assert.equal(code, 0);
      assert.equal(stderr, '', `Expected zero stderr output, got: ${stderr}`);
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles JSON-RPC protocol errors and tool boundary validation errors cleanly without crashing', async () => {
    const tmp = makeTempDir('engram-mcp-err-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });

    const client = startMcpClient({ AGY_ENGRAM_DATA_DIR: dataRoot }, workspace);

    try {
      // Parse error (-32700)
      const parseErr = await client.sendRaw('{not-valid-json');
      assert.equal(parseErr.error.code, -32700);

      // Method not found (-32601)
      const unknownMethod = await client.request('nonexistent/method', {});
      assert.equal(unknownMethod.error.code, -32601);

      // Unknown tool (-32602)
      const unknownTool = await client.request('tools/call', {
        name: 'engram_does_not_exist',
        arguments: {},
      });
      assert.equal(unknownTool.error.code, -32602);

      // Tool-level validation errors return isError: true
      const missingContent = await client.request('tools/call', {
        name: 'engram_pin',
        arguments: { workspace_path: workspace, action: 'add' },
      });
      assert.equal(missingContent.result.isError, true);

      const missingRetireId = await client.request('tools/call', {
        name: 'engram_pin',
        arguments: { workspace_path: workspace, action: 'retire', id: 'inv_missing' },
      });
      assert.equal(missingRetireId.result.isError, true);

      const invalidTaskStatus = await client.request('tools/call', {
        name: 'engram_task',
        arguments: { workspace_path: workspace, action: 'upsert', title: 'Bad', status: 'bogus' },
      });
      assert.equal(invalidTaskStatus.result.isError, true);

      const emptyAck = await client.request('tools/call', {
        name: 'engram_ack_rehydrate',
        arguments: { workspace_path: workspace, confirmed_next_action: '   ' },
      });
      assert.equal(emptyAck.result.isError, true);

      const invalidSearchKind = await client.request('tools/call', {
        name: 'engram_search',
        arguments: { workspace_path: workspace, query: 'foo', kind: 'invalid_bucket' },
      });
      assert.equal(invalidSearchKind.result.isError, true);

      // Server remains healthy after all error cases
      const pingRes = await client.request('ping');
      assert.deepEqual(pingRes.result, {});

      const { code, stderr } = await client.close();
      assert.equal(code, 0);
      assert.equal(stderr, '', `Expected zero stderr output, got: ${stderr}`);
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
