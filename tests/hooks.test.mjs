import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isReadOnlyCommand, processHookPayload } from '../src/hook-entry.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { openStore } from '../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HOOK_ENTRY = path.join(REPO_ROOT, 'src', 'hook-entry.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function appendJsonl(filePath, obj) {
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

function acknowledge(common, dataRoot, capsule, confirmed_next_action) {
  const args = {
    workspace_path: common.cwd,
    conversation_id: common.conversationId,
    recovery_id: capsule.match(/recovery_id=([\w-]+)/)[1],
    confirmed_next_action,
  };
  const result = handleToolCall('engram_ack_rehydrate', args, {
    storeOptions: { env: { AGY_ENGRAM_DATA_DIR: dataRoot } },
  });
  assert.equal(JSON.parse(result.content[0].text).write_gate, 'unlocked');
  return args;
}

function invokeHookSubprocess(payload, dataRoot) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const stdout = execFileSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', HOOK_ENTRY],
    {
      cwd: REPO_ROOT,
      input,
      encoding: 'utf8',
      env: { ...process.env, AGY_ENGRAM_DATA_DIR: dataRoot },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  return JSON.parse(stdout.trim());
}

function assertStrictProtojson(eventName, output) {
  assert.equal(typeof output, 'object');
  assert.ok(output !== null && !Array.isArray(output));
  const keys = Object.keys(output);

  if (eventName === 'SessionStart') {
    for (const k of keys) {
      assert.ok(['injectSteps'].includes(k), `Unexpected SessionStart key: ${k}`);
    }
  } else if (eventName === 'PreInvocation') {
    for (const k of keys) {
      assert.ok(['injectSteps', 'terminationBehavior'].includes(k), `Unexpected PreInvocation key: ${k}`);
    }
  } else if (eventName === 'PreToolUse') {
    for (const k of keys) {
      assert.ok(
        ['decision', 'reason', 'permissionOverrides', 'overwrite'].includes(k),
        `Unexpected PreToolUse key: ${k}`
      );
    }
    if (output.decision !== undefined) {
      assert.ok(['allow', 'deny', 'ask', 'force_ask'].includes(output.decision));
    }
  } else if (eventName === 'PostToolUse') {
    for (const k of keys) {
      assert.ok(['overwriteResult'].includes(k), `Unexpected PostToolUse key: ${k}`);
    }
  } else if (eventName === 'Stop') {
    for (const k of keys) {
      assert.ok(['decision', 'reason'].includes(k), `Unexpected Stop key: ${k}`);
    }
  }

  if (Array.isArray(output.injectSteps)) {
    for (const step of output.injectSteps) {
      if (step.systemMessage !== undefined) {
        assert.equal(typeof step.systemMessage, 'object');
        assert.equal(typeof step.systemMessage.systemMessage, 'string');
      }
    }
  }
}

describe('Phase 3: Hook lifecycle self-healing loop, write gate, and rules budget', () => {
  it('verifies hooks.json contract and rules/AGENTS.md < 1.5 KB budget', () => {
    const rulesPath = path.join(REPO_ROOT, 'rules', 'AGENTS.md');
    const rulesBytes = fs.statSync(rulesPath).size;
    assert.ok(rulesBytes > 100 && rulesBytes < 1536, `Expected rules/AGENTS.md < 1536 bytes, got ${rulesBytes}`);

    const hooksConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const entry = hooksConfig['agy-engram'];
    assert.ok(entry);
    assert.ok(Array.isArray(entry.SessionStart) && entry.SessionStart.length === 1);
    assert.ok(Array.isArray(entry.PreInvocation) && entry.PreInvocation.length === 1);
    assert.ok(Array.isArray(entry.PreToolUse) && entry.PreToolUse[0].matcher.includes('edit_file'));
    assert.ok(Array.isArray(entry.PostToolUse) && entry.PostToolUse[0].matcher.includes('.*engram_.*'));
    assert.ok(Array.isArray(entry.Stop) && entry.Stop.length === 1);
  });

  it('correctly classifies read-only vs mutating run_command invocations', () => {
    assert.equal(isReadOnlyCommand('git status --short'), true);
    assert.equal(isReadOnlyCommand('git diff --stat; git log -n 5 --oneline'), true);
    assert.equal(isReadOnlyCommand('Get-Content src/store.mjs | Select-String "WAL"'), true);
    assert.equal(isReadOnlyCommand('node --disable-warning=ExperimentalWarning --test tests/store.test.mjs'), true);
    assert.equal(isReadOnlyCommand('pytest -q'), true);

    assert.equal(isReadOnlyCommand('git status > out.txt'), false);
    assert.equal(isReadOnlyCommand('git commit -m "wip"'), false);
    assert.equal(isReadOnlyCommand('npm install lodash'), false);
    assert.equal(isReadOnlyCommand('Remove-Item src/store.mjs'), false);
    assert.equal(isReadOnlyCommand('node -e "require(\'fs\').writeFileSync(\'a\', \'b\')"'), false);
    assert.equal(isReadOnlyCommand('git branch -D feature'), false);
  });

  it('handles SessionStart (empty vs active), Signal A/B compaction, write-gate 3-strike breaker, and PostToolUse unlock', () => {
    const tmp = makeTempDir('engram-hooks-e2e-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    const artifactDir = path.join(tmp, 'artifacts');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });

    const common = {
      conversationId: 'conv-hook-1',
      cwd: workspace,
      workspacePaths: [workspace],
      transcriptPath,
      artifactDirectoryPath: artifactDir,
    };

    try {
      // 1. SessionStart on completely new workspace -> {} (zero noise, zero files in workspace)
      const ssEmpty = invokeHookSubprocess({ ...common, hookEventName: 'SessionStart' }, dataRoot);
      assertStrictProtojson('SessionStart', ssEmpty);
      assert.deepEqual(ssEmpty, {});
      assert.deepEqual(fs.readdirSync(workspace), []);

      // Seed active state in external SQLite
      const store = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      store.addInvariant({ id: 'inv_red', content: 'Never break backward compatibility of state.db.', pinned: true });
      store.upsertTask({ id: 't_hook', title: 'Complete hook loop', status: 'in_progress' });
      store.close();

      // 2. SessionStart with active state -> injects cold-start summary
      const ssActive = invokeHookSubprocess({ ...common, hookEventName: 'SessionStart' }, dataRoot);
      assertStrictProtojson('SessionStart', ssActive);
      assert.ok(ssActive.injectSteps[0].systemMessage.systemMessage.includes('Never break backward compatibility'));

      // 3. PreToolUse before compaction -> fast allow
      const preUnlocked = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc1', name: 'edit_file', args: { Path: path.join(workspace, 'a.mjs') } },
        },
        dataRoot
      );
      assertStrictProtojson('PreToolUse', preUnlocked);
      assert.equal(preUnlocked.decision, 'allow');

      // 4. PreInvocation captures initial goal and then detects Signal A (CHECKPOINT)
      appendJsonl(transcriptPath, {
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Build rock-solid hook self-healing loop</USER_REQUEST>',
      });
      appendJsonl(transcriptPath, {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 50000,
        cache_read_tokens: 100000,
      });
      const preInvNormal = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, dataRoot);
      assertStrictProtojson('PreInvocation', preInvNormal);
      assert.deepEqual(preInvNormal, {});

      appendJsonl(transcriptPath, { step_index: 2, type: 'CHECKPOINT', status: 'DONE' });
      const preInvCompactA = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 1 }, dataRoot);
      assertStrictProtojson('PreInvocation', preInvCompactA);
      const capsuleA = preInvCompactA.injectSteps[0].systemMessage.systemMessage;
      assert.ok(capsuleA.includes('Build rock-solid hook self-healing loop'));
      assert.ok(capsuleA.includes('Never break backward compatibility'));
      assert.ok(capsuleA.includes('engram_ack_rehydrate'));

      // 5. While write gate is locked:
      // 5a. Artifact directory writes are ALLOWED
      const allowArtifact = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc2', name: 'write_file', args: { Path: path.join(artifactDir, 'plan.md') } },
        },
        dataRoot
      );
      assertStrictProtojson('PreToolUse', allowArtifact);
      assert.equal(allowArtifact.decision, 'allow');

      // 5b. Read-only run_command is ALLOWED
      const allowReadCmd = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc3', name: 'run_command', args: { CommandLine: 'git status --short' } },
        },
        dataRoot
      );
      assertStrictProtojson('PreToolUse', allowReadCmd);
      assert.equal(allowReadCmd.decision, 'allow');

      // 5c. Workspace code write is DENIED (1/3)
      const deny1 = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc4', name: 'edit_file', args: { Path: path.join(workspace, 'app.mjs') } },
        },
        dataRoot
      );
      assertStrictProtojson('PreToolUse', deny1);
      assert.equal(deny1.decision, 'deny');
      assert.ok(deny1.reason.includes('1/3'));

      // 6. PostToolUse error on engram_ack_rehydrate does NOT unlock
      const postAckErr = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PostToolUse',
          toolCall: { id: 'tc5', name: 'mcp_engram_engram_ack_rehydrate', args: {} },
          error: 'validation failed',
        },
        dataRoot
      );
      assertStrictProtojson('PostToolUse', postAckErr);
      assert.deepEqual(postAckErr, {});

      // Still denied (2/3)
      const deny2 = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc6', name: 'run_command', args: { CommandLine: 'git commit -m "blocked"' } },
        },
        dataRoot
      );
      assert.equal(deny2.decision, 'deny');
      assert.ok(deny2.reason.includes('2/3'));

      // 7. PostToolUse success on engram_ack_rehydrate unlocks IMMEDIATELY
      const postAckOk = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PostToolUse',
          toolCall: { id: 'tc7', name: 'mcp_engram_engram_ack_rehydrate', args: acknowledge(common, dataRoot, capsuleA, 'Edit app.mjs') },
        },
        dataRoot
      );
      assertStrictProtojson('PostToolUse', postAckOk);
      assert.deepEqual(postAckOk, {});

      const allowAfterAck = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc8', name: 'edit_file', args: { Path: path.join(workspace, 'app.mjs') } },
        },
        dataRoot
      );
      assert.equal(allowAfterAck.decision, 'allow');

      // 8. Signal B (Token Cliff) re-locks gate & tests 3-strike circuit breaker (4th attempt allows & marks breaker_tripped)
      appendJsonl(transcriptPath, { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 40000, cache_read_tokens: 90000 });
      invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 2 }, dataRoot);

      appendJsonl(transcriptPath, { step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 20000 });
      const preInvCompactB = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 3 }, dataRoot);
      assertStrictProtojson('PreInvocation', preInvCompactB);
      const capsuleB = preInvCompactB.injectSteps[0].systemMessage.systemMessage;
      assert.ok(capsuleB.includes('[RELAY_ADVISORY]'), 'Compaction epoch 2 with unfinished task should include RELAY_ADVISORY');

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const res = invokeHookSubprocess(
          {
            ...common,
            hookEventName: 'PreToolUse',
            toolCall: {
              id: `breaker-${attempt}`,
              name: 'mcp_agy-fast_fast_apply_edits',
              args: { cwd: workspace, edits: [{ path: 'app.mjs', hunks: [] }] },
            },
          },
          dataRoot
        );
        assert.equal(res.decision, 'deny');
        assert.ok(res.reason.includes(`${attempt}/3`));
      }

      // 4th attempt trips circuit breaker -> allow + breaker_tripped = 1
      const breakerAllow = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          toolCall: { id: 'breaker-4', name: 'edit_file', args: { Path: path.join(workspace, 'app.mjs') } },
        },
        dataRoot
      );
      assert.equal(breakerAllow.decision, 'allow');

      const verifyStore = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      const latestComp = verifyStore.getLatestCompactionEvent('conv-hook-1');
      assert.equal(latestComp.epoch, 2);
      assert.equal(latestComp.signal, 'token_cliff');
      assert.equal(latestComp.breaker_tripped, 1);

      // 9. PostToolUse passive observation records auto_trace
      invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PostToolUse',
          stepIdx: 12,
          toolCall: { id: 'tc9', name: 'edit_file', args: { Path: path.join(workspace, 'app.mjs') } },
        },
        dataRoot
      );
      const traces = verifyStore.listAutoTrace({ limit: 5 });
      assert.equal(traces.length, 1);
      assert.equal(traces[0].tool_name, 'edit_file');
      assert.equal(traces[0].paths[0], path.join(workspace, 'app.mjs'));
      verifyStore.close();

      // 10. Malformed stdin fails open with {}
      const failOpen = invokeHookSubprocess('{bad-json', dataRoot);
      assert.deepEqual(failOpen, {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces Stop guardrail only in autonomous_mode with cap of 2 nudges and resets on progress', () => {
    const tmp = makeTempDir('engram-stop-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    const artifactDir = path.join(tmp, 'artifacts');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });

    const baseStop = {
      hookEventName: 'Stop',
      conversationId: 'conv-stop-1',
      cwd: workspace,
      workspacePaths: [workspace],
      artifactDirectoryPath: artifactDir,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      fullyIdle: true,
    };

    try {
      const storeOpts = { env: { AGY_ENGRAM_DATA_DIR: dataRoot } };
      const store = openStore(workspace, storeOpts);
      store.upsertTask({ id: 't1', title: 'Pending autonomous step', status: 'pending' });
      store.close();

      // autonomous_mode not enabled -> {}
      const rOff = processHookPayload(baseStop, { storeOptions: storeOpts });
      assertStrictProtojson('Stop', rOff);
      assert.deepEqual(rOff, {});

      // Enable autonomous_mode
      const store2 = openStore(workspace, storeOpts);
      store2.setMeta('autonomous_mode', 'true');
      store2.close();

      // continuationActive=true -> {}
      assert.deepEqual(
        processHookPayload({ ...baseStop, continuationActive: true }, { storeOptions: storeOpts }),
        {}
      );
      // fullyIdle=false -> {}
      assert.deepEqual(
        processHookPayload({ ...baseStop, fullyIdle: false }, { storeOptions: storeOpts }),
        {}
      );

      // Nudge 1 -> continue
      const n1 = processHookPayload(baseStop, { storeOptions: storeOpts });
      assertStrictProtojson('Stop', n1);
      assert.equal(n1.decision, 'continue');
      assert.ok(n1.reason.includes('1/2'));

      // Nudge 2 -> continue
      const n2 = processHookPayload(baseStop, { storeOptions: storeOpts });
      assertStrictProtojson('Stop', n2);
      assert.equal(n2.decision, 'continue');
      assert.ok(n2.reason.includes('2/2'));

      // Nudge 3 with no task progress -> capped, returns {}
      const n3 = processHookPayload(baseStop, { storeOptions: storeOpts });
      assertStrictProtojson('Stop', n3);
      assert.deepEqual(n3, {});

      // Advance task progress -> resets nudge count -> continues again!
      const store3 = openStore(workspace, storeOpts);
      store3.upsertTask({ id: 't1', status: 'done', verified_by: 'ok' });
      store3.upsertTask({ id: 't2', title: 'Next step', status: 'pending' });
      store3.close();

      const nReset = processHookPayload(baseStop, { storeOptions: storeOpts });
      assertStrictProtojson('Stop', nReset);
      assert.equal(nReset.decision, 'continue');
      assert.ok(nReset.reason.includes('1/2'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('blocks a first-response write after desktop auto-compaction and injects the same recovery once', t => {
    const root = makeTempDir('engram-desktop-');
    const dataRoot = path.join(root, 'data');
    const transcriptPath = path.join(root, 'transcript.jsonl');
    const common = { cwd: root, conversationId: 'desktop-A', transcriptPath };
    let store;
    t.after(() => {
      store?.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const invoke = (hookEventName, args) => {
      const out = invokeHookSubprocess({ ...common, hookEventName, ...args }, dataRoot);
      assertStrictProtojson(hookEventName, out);
      return out;
    };
    // The host compacts after PreInvocation but before the first write request.
    appendJsonl(transcriptPath, { step_index: 37, type: 'PLANNER_RESPONSE', input_tokens: 480000 });
    appendJsonl(transcriptPath, { step_index: 38, type: 'USER_INPUT' });
    invoke('PreInvocation', { initialNumSteps: 39 });
    appendJsonl(transcriptPath, { step_index: 39, type: 'SYSTEM_MESSAGE' });
    appendJsonl(transcriptPath, { step_index: 40, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' });
    appendJsonl(transcriptPath, { step_index: 41, type: 'PLANNER_RESPONSE', input_tokens: 60000 });
    const toolCall = { name: 'write_file', args: { Path: 'probe.txt' } };
    const first = invoke('PreToolUse', { stepIdx: 42, toolCall });
    assert.equal(first.decision, 'deny');
    assert.match(first.reason, /Write Gate 1\/3/);
    assert.match(first.reason, /engram_rehydrate/);
    store = openStore(root, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
    const cursor = () => store.getCursor(common.conversationId);
    const id = cursor().writeGate.recoveryId;
    assert.ok(id && first.reason.includes(id));
    assert.equal(cursor().compactionHistory[0].capsuleInjectedAtStep, null);
    assert.equal(cursor().writeGate.denyCount, 1);
    appendJsonl(transcriptPath, { step_index: 42, type: 'GENERIC', status: 'ERROR' });
    const next = invoke('PreInvocation', { initialNumSteps: 43 });
    const capsule = next.injectSteps[0].systemMessage.systemMessage;
    assert.ok(capsule.includes(id) && capsule.includes('ACTION REQUIRED'));
    assert.equal(cursor().compactionHistory[0].capsuleInjectedAtStep, 43);
    assert.equal(cursor().writeGate.denyCount, 1);
    assert.deepEqual(invoke('PreInvocation', { initialNumSteps: 43 }), {});
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM compaction_events').get().n, 1);
    acknowledge(common, dataRoot, capsule, 'continue');
    assert.equal(invoke('PreToolUse', { toolCall }).decision, 'allow');
  });

  it('advances the cursor within the latency budget across 100 warm PreInvocation calls', () => {
    const tmp = makeTempDir('engram-preinv-perf-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    const artifactDir = path.join(tmp, 'artifacts');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });

    const storeOpts = { env: { AGY_ENGRAM_DATA_DIR: dataRoot } };
    const payload = {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-perf-hook',
      cwd: workspace,
      workspacePaths: [workspace],
      transcriptPath,
      artifactDirectoryPath: artifactDir,
    };

    // Keep the WAL open so each sample measures a hook without a last-connection checkpoint.
    const observer = openStore(workspace, storeOpts);
    try {
      const callDurations = [];
      const wfd = fs.openSync(transcriptPath, 'a');
      try {
        for (let i = 0; i < 100; i += 1) {
          fs.writeSync(
            wfd,
            `${JSON.stringify({
              step_index: i,
              type: 'PLANNER_RESPONSE',
              input_tokens: 10000 + i * 200,
              cache_read_tokens: 20000 + i * 250,
            })}\n`,
            null,
            'utf8'
          );
          const t0 = performance.now();
          const out = processHookPayload({ ...payload, invocationNum: i, initialNumSteps: i }, { storeOptions: storeOpts });
          callDurations.push(performance.now() - t0);
          assertStrictProtojson('PreInvocation', out);
          const cursor = observer.getCursor(payload.conversationId);
          assert.equal(cursor.lastStepIndex, i);
          assert.equal(cursor.byteOffset, fs.fstatSync(wfd).size);
        }
      } finally {
        fs.closeSync(wfd);
      }
      const totalHookMs = callDurations.reduce((sum, v) => sum + v, 0);
      const avgMs = totalHookMs / callDurations.length;
      const maxAvgMs = (process.env.CI || process.platform === 'win32') ? 60 : 15;
      assert.ok(avgMs < maxAvgMs, `Expected PreInvocation avg < ${maxAvgMs}ms, got ${avgMs.toFixed(2)}ms`);

      const firstHalfAvg = callDurations.slice(0, 50).reduce((s, v) => s + v, 0) / 50;
      const secondHalfAvg = callDurations.slice(50).reduce((s, v) => s + v, 0) / 50;
      assert.ok(
        secondHalfAvg <= firstHalfAvg * 3 + 15,
        `Expected incremental tail-read scaling (first50=${firstHalfAvg.toFixed(2)}ms, last50=${secondHalfAvg.toFixed(2)}ms)`
      );
    } finally {
      observer.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('re-injects recovery capsule and re-locks write gate on conversation rewind after compaction (and stays unlocked on post-ack or pre-compaction rewind)', () => {
    const tmp = makeTempDir('engram-hooks-rewind-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    const artifactDir = path.join(tmp, 'artifacts');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });

    const common = {
      conversationId: 'conv-hook-rewind',
      cwd: workspace,
      workspacePaths: [workspace],
      transcriptPath,
      artifactDirectoryPath: artifactDir,
    };

    try {
      const store = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      store.addInvariant({ id: 'inv_canary', content: 'Canary token [ENGRAM-CANARY-7749] must survive rewind.', pinned: true });
      store.upsertTask({ id: 't_rw', title: 'Verify rewind protection', status: 'in_progress' });
      store.close();

      // 1. Original branch: compact at step 43, prompt at 44 -> PreInvocation injects capsule & locks gate
      appendJsonl(transcriptPath, { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Initial goal before rewind</USER_REQUEST>' });
      appendJsonl(transcriptPath, { step_index: 43, type: 'CHECKPOINT', status: 'DONE' });
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Unlock write gate first</USER_REQUEST>' });

      const pre1 = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 45 }, dataRoot);
      assertStrictProtojson('PreInvocation', pre1);
      assert.ok(pre1.injectSteps[0].systemMessage.systemMessage.includes('[ENGRAM-CANARY-7749]'));

      // 2. Original branch unlocks at stepIdx 49 and advances to step 58
      invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PostToolUse',
          stepIdx: 49,
          toolCall: { id: 'ack-orig', name: 'mcp_agy-engram_engram_engram_ack_rehydrate', args: acknowledge(common, dataRoot, pre1.injectSteps[0].systemMessage.systemMessage, 'Proceed') },
        },
        dataRoot
      );
      appendJsonl(transcriptPath, { step_index: 58, type: 'PLANNER_RESPONSE', input_tokens: 60000, cache_read_tokens: 90000 });
      const preAdvance = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 59 }, dataRoot);
      assert.deepEqual(preAdvance, {});

      // 3. User rewinds in Antigravity UI to step 44 and edits prompt (append-only transcript appends step_index 44!)
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Test write gate block first</USER_REQUEST>' });
      const preRewind = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 45 }, dataRoot);
      assertStrictProtojson('PreInvocation', preRewind);
      assert.ok(Array.isArray(preRewind.injectSteps) && preRewind.injectSteps.length === 1);
      const rewoundCapsule = preRewind.injectSteps[0].systemMessage.systemMessage;
      assert.ok(rewoundCapsule.includes('=== AGY ENGRAM GROUND-TRUTH RECOVERY CAPSULE ==='));
      assert.ok(rewoundCapsule.includes('[ENGRAM-CANARY-7749]'));
      assert.ok(rewoundCapsule.includes('REWIND DETECTED: Conversation rewound from step 58 to step 44'));
      assert.ok(rewoundCapsule.includes('ACTION REQUIRED'));

      // 4. Write gate MUST now deny write_file (1/3)
      const denyAfterRewind = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          stepIdx: 46,
          toolCall: { id: 'probe-1', name: 'write_file', args: { Path: path.join(workspace, 'engram-gate-probe.txt') } },
        },
        dataRoot
      );
      assertStrictProtojson('PreToolUse', denyAfterRewind);
      assert.equal(denyAfterRewind.decision, 'deny');
      assert.ok(denyAfterRewind.reason.includes('1/3'));

      // 5. Follow-up invocation in the same rewound turn (step 45..46) must NOT re-inject a duplicate capsule
      appendJsonl(transcriptPath, { step_index: 45, type: 'SYSTEM_MESSAGE', content: 'capsule' });
      appendJsonl(transcriptPath, { step_index: 46, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 15000 });
      const preFollowUp = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 47 }, dataRoot);
      assertStrictProtojson('PreInvocation', preFollowUp);
      assert.deepEqual(preFollowUp, {});

      // 6. Calling engram_ack_rehydrate at step 48 unlocks writes again
      invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PostToolUse',
          stepIdx: 48,
          toolCall: { id: 'ack-rewound', name: 'mcp_agy-engram_engram_engram_ack_rehydrate', args: acknowledge(common, dataRoot, rewoundCapsule, 'Write probe file') },
        },
        dataRoot
      );
      const allowAfterAck = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          stepIdx: 49,
          toolCall: { id: 'probe-2', name: 'write_file', args: { Path: path.join(workspace, 'engram-gate-probe.txt') } },
        },
        dataRoot
      );
      assert.equal(allowAfterAck.decision, 'allow');

      // Verify SQLite recorded rewind_rehydrate event
      const verifyStore = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      const latestEvent = verifyStore.getLatestCompactionEvent('conv-hook-rewind');
      assert.equal(latestEvent.signal, 'rewind_rehydrate');
      assert.equal(latestEvent.epoch, 1);
      verifyStore.close();

      // 7. Rewind to step 52 (AFTER ack at step 48, from step 56): emits non-blocking Rewind Sync notice and keeps writes ALLOWED
      appendJsonl(transcriptPath, { step_index: 56, type: 'PLANNER_RESPONSE', input_tokens: 30000, cache_read_tokens: 40000 });
      invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 57 }, dataRoot);
      appendJsonl(transcriptPath, { step_index: 52, type: 'USER_INPUT', content: '<USER_REQUEST>Rewind after ack</USER_REQUEST>' });
      const prePostAckRewind = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 53 }, dataRoot);
      assertStrictProtojson('PreInvocation', prePostAckRewind);
      assert.ok(prePostAckRewind.injectSteps[0].systemMessage.systemMessage.includes('[AGY Engram Rewind Sync]'));

      const allowPostAckRewind = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          stepIdx: 53,
          toolCall: { id: 'probe-3', name: 'write_file', args: { Path: path.join(workspace, 'ok.txt') } },
        },
        dataRoot
      );
      assert.equal(allowPostAckRewind.decision, 'allow');

      // 8. Rewind to step 20 (BEFORE compaction at 43): unlocks gate and allows a subsequent CHECKPOINT at step 30 to fire cleanly
      appendJsonl(transcriptPath, { step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>Rewind before compact</USER_REQUEST>' });
      const preBeforeCompact = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 21 }, dataRoot);
      assertStrictProtojson('PreInvocation', preBeforeCompact);
      assert.ok(preBeforeCompact.injectSteps[0].systemMessage.systemMessage.includes('[AGY Engram Rewind Sync]'));

      appendJsonl(transcriptPath, { step_index: 30, type: 'CHECKPOINT', status: 'DONE' });
      const preReCompact = invokeHookSubprocess({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 31 }, dataRoot);
      assertStrictProtojson('PreInvocation', preReCompact);
      assert.ok(preReCompact.injectSteps[0].systemMessage.systemMessage.includes('=== AGY ENGRAM GROUND-TRUTH RECOVERY CAPSULE ==='));
      const denyAfterReCompact = invokeHookSubprocess(
        {
          ...common,
          hookEventName: 'PreToolUse',
          stepIdx: 31,
          toolCall: { id: 'probe-4', name: 'edit_file', args: { Path: path.join(workspace, 'ok.txt') } },
        },
        dataRoot
      );
      assert.equal(denyAfterReCompact.decision, 'deny');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
