import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRecoveryCapsule } from '../src/capsule.mjs';
import { processHookPayload } from '../src/hook-entry.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { openStore } from '../src/store.mjs';
import { parseCliArgs, runRelay } from '../scripts/agy-relay.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-replay-'));
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  const env = { ...process.env, AGY_ENGRAM_DATA_DIR: path.join(root, 'data') };
  const store = openStore(cwd, { env });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const hook = (id, hookEventName, args = {}) => processHookPayload({
    cwd, conversationId: id, hookEventName, ...args,
  }, { storeOptions: { env } });
  const feed = (id, entries, initialNumSteps) => {
    const transcriptPath = path.join(root, id + '.jsonl');
    for (const [step_index, type, content, input_tokens] of entries) {
      fs.appendFileSync(transcriptPath, JSON.stringify({ step_index, type, content, input_tokens }) + '\n');
    }
    return hook(id, 'PreInvocation', { transcriptPath, initialNumSteps }).injectSteps?.[0].systemMessage.systemMessage || '';
  };
  const call = (name, args) => handleToolCall('engram_' + name, { workspace_path: cwd, ...args }, { storeOptions: { env } });
  const gate = id => hook(id, 'PreToolUse', { toolCall: { name: 'edit_file', args: { Path: 'x' } } }).decision;
  const stop = () => hook('A', 'Stop', { fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' });
  const preview = goal => runRelay({ ...parseCliArgs(['--workspace', cwd, '--dry-run', '--goal', goal]), env }, { stdout: { write() {} } });
  return { cwd, env, root, store, hook, feed, call, gate, stop, preview };
}

const compact = [[0, 'USER_INPUT', 'first goal'], [5, 'CHECKPOINT']];

const expired = '2001-01-01T00:00:00Z';
const future = '2099-01-01T08:00:00+08:00';

test('checkpoint and pin bind provenance for direct and lazy calls without leaking session IDs', t => {
  const { hook, call, store } = fixture(t);
  const id = 'private-session';
  const direct = hook(id, 'PreToolUse', { stepIdx: 7, toolCall: { name: 'engram_pin', args: {} } });
  assert.equal(direct.overwrite?.source_step, 7);
  const pin = call('pin', { ...direct.overwrite, action: 'add', content: 'manual rule', source: 'user' });
  assert.equal(JSON.parse(pin.content[0].text).invariant.source_conversation, id);
  const args = { source_step: 999, decisions_add: [{ decision: 'prefer caching', rationale: 'speed',
    source: 'tool', git_head: 'abc1234', verified_at: expired }] };
  const lazy = hook(id, 'PreToolUse', { stepIdx: 9, toolCall: { name: 'call_mcp_tool', args: {
    ServerName: 'engram', ToolName: 'engram_checkpoint', Arguments: JSON.stringify(args),
  } } });
  assert.ok(!call('checkpoint', JSON.parse(lazy.overwrite.Arguments)).isError);
  const [d] = store.listDecisions();
  assert.equal(d.source_step, 9);
  assert.equal(d.source_conversation, id);
  assert.equal(d.git_head, 'abc1234');
  assert.equal(d.verified_at, '2001-01-01T00:00:00.000Z');
  const text = buildRecoveryCapsule(store, { conversationId: 'B' });
  assert.match(text, /source=tool/);
  assert.doesNotMatch(text, /private-session/);
  assert.equal(hook('B', 'PreToolUse', { toolCall: { name: 'engram_pin', args: { conversation_id: id } } }).decision, 'deny');
});

test('omitted source is unknown and refreshing a pin does not invent user provenance or extend its lifetime', t => {
  const { store } = fixture(t);
  store.checkpoint({ invariants_add: ['not attributed'] });
  assert.equal(store.listInvariants()[0].source, 'unknown');
  store.addInvariant({ content: 'temporary', source: 'model', valid_until: future });
  store.checkpoint({ invariants_add: ['temporary'] });
  const item = store.listInvariants().find(i => i.content === 'temporary');
  assert.equal(item.source, 'model');
  assert.equal(item.valid_until, '2099-01-01T00:00:00.000Z');
});

test('perpetual pins and checkpoint rules are searchable once across sessions', t => {
  const { call, store } = fixture(t);
  const pin = { action: 'add', id: 'u-SAMPLE', content: 'KEEP-SAMPLE', source: 'user', conversation_id: 'session-A', source_step: 4 };
  assert.ok(!call('pin', pin).isError);
  assert.ok(!call('checkpoint', { conversation_id: 'session-A', invariants_add: ['UNATTRIBUTED-SAMPLE'] }).isError);
  const query = (query, kind) => JSON.parse(call('search', { conversation_id: 'session-B', query, kind }).content[0].text);
  const result = query('KEEP-SAMPLE');
  assert.equal(result.count, 1);
  assert.equal(result.results[0].memory_status, 'active');
  assert.equal(result.results[0].source, 'user');
  assert.doesNotMatch(JSON.stringify(result), /session-A/);
  assert.equal(query('UNATTRIBUTED-SAMPLE', 'invariant').results[0].source, 'unknown');
  assert.equal(query('KEEP-SAMPLE', 'decision').count, 0);
  assert.equal(store.searchArchive('KEEP-SAMPLE')[0].source_step, 4);
  assert.equal(store.searchArchive('KEEP-SAMPLE')[0].source_conversation, 'session-A');
});

test('legacy missing rule indexes work in preview and after upgrade without touching source rows', t => {
  const { cwd, env, store } = fixture(t);
  store.addInvariant({ id: 'old', content: 'Legacy KEEP-SAMPLE 绝对禁止泄露凭据' });
  store.db.exec("DELETE FROM archive_fts WHERE kind='invariant'; DELETE FROM memory_meta");
  store.addInvariant({ id: 'temporary', content: 'TEMP-SAMPLE', valid_until: expired });
  store.addDecision({ decision: 'PLAN-SAMPLE', rationale: 'test' });
  const before = store.listInvariants();
  const preview = openStore(cwd, { env, preview: true });
  try {
    assert.equal(preview.searchArchive('"Legacy KEEP"')[0]?.ref_id, 'old');
    assert.equal(preview.searchArchive('禁止泄露', { kind: 'invariant' })[0]?.ref_id, 'old');
    assert.equal(preview.searchArchive('SAMPLE', { limit: 2 }).length, 2);
    assert.deepEqual(preview.searchArchive('SAMPLE', { kind: 'invariant' }).map(r => r.ref_id).sort(), ['old', 'temporary']);
  } finally { preview.close(); }
  assert.equal(store.db.prepare("SELECT count(*) n FROM archive_fts WHERE ref_id = 'old'").get().n, 0);
  assert.equal(store.searchArchive('KEEP-SAMPLE').length, 1);
  assert.deepEqual(store.listInvariants(), before);
  store.addInvariant({ id: 'old', content: 'changedrule' });
  assert.deepEqual(store.searchArchive('KEEP-SAMPLE'), []);
  assert.equal(store.searchArchive('changedrule').length, 1);
});

test('active rule index follows edits, retirement, reactivation and replacement without duplicates', t => {
  const { store } = fixture(t);
  const check = (query, status) => assert.deepEqual(store.searchArchive(query).map(r => r.memory_status), [status]);
  const pin = { id: 'rule', content: 'firstterm' };
  store.addInvariant(pin);
  store.addInvariant(pin);
  check('firstterm', 'active');
  store.addInvariant({ ...pin, content: 'secondterm' });
  assert.equal(store.searchArchive('firstterm').length, 0);
  store.retireInvariant('rule', 'retirereason');
  check('secondterm', 'retired');
  store.addInvariant({ ...pin, content: 'thirdterm' });
  assert.deepEqual(store.searchArchive('retirereason'), []);
  check('thirdterm', 'active');
  store.addInvariant({ id: 'new', content: 'fourthterm', supersedes: 'rule' });
  check('thirdterm', 'superseded');
  check('fourthterm', 'active');
});

test('direct and lazy search bind the calling workspace and conversation', t => {
  const { hook, cwd } = fixture(t);
  const pre = toolCall => hook('B', 'PreToolUse', { toolCall });
  const bound = pre({ name: 'engram_search', args: { query: 'KEEP' } }).overwrite;
  assert.deepEqual(bound, { conversation_id: 'B', workspace_path: cwd });
  const lazy = pre({ name: 'call_mcp_tool', args: { ServerName: 'engram', ToolName: 'engram_search',
    Arguments: JSON.stringify({ query: 'KEEP', kind: 'invariant' }) } });
  assert.deepEqual(JSON.parse(lazy.overwrite.Arguments), { ...bound, query: 'KEEP', kind: 'invariant' });
});

test('expired memories leave every automatic surface but remain searchable with provenance', async t => {
  const { store, call, hook, preview } = fixture(t);
  const meta = { valid_until: expired, source: 'test' };
  store.checkpoint({
    invariants_add: [{ content: 'obsoletepin', ...meta }],
    failures_add: [{ approach: 'obsoletefailure', why_failed: 'bad', ...meta }],
    decisions_add: [{ decision: '过期的历史决策', rationale: 'obsoletedecision', ...meta }],
  });
  assert.equal(store.hasActiveState(), false);
  assert.deepEqual(hook('A', 'SessionStart'), {});
  for (const text of [buildRecoveryCapsule(store), buildRecoveryCapsule(store, { invariantOffset: 0 }),
    (await preview('new goal')).preview.bootstrapPrompt]) assert.doesNotMatch(text, /obsolete|历史决策/);
  for (const query of ['obsoletepin', 'obsoletefailure', '历史决策']) {
    const [hit] = JSON.parse(call('search', { query }).content[0].text).results;
    assert.equal(hit.memory_status, 'expired');
    assert.equal(hit.source, 'test');
  }
});

test('same-kind replacement preserves searchable history and cannot silently revive the old ID', t => {
  const { store, call } = fixture(t);
  const write = (id, supersedes) => store.checkpoint({
    invariants_add: [{ id, content: id + 'rule', supersedes }],
    decisions_add: [{ id, decision: id + 'plan', rationale: 'why', supersedes }],
    failures_add: [{ id, approach: id + 'try', why_failed: 'why', supersedes }],
  });
  write('old');
  write('new', 'old');
  const text = buildRecoveryCapsule(store);
  assert.doesNotMatch(text, /oldrule|oldplan|oldtry/);
  for (const term of ['oldrule', 'oldplan', 'oldtry']) {
    const [hit] = store.searchArchive(term);
    assert.equal(hit.memory_status, 'superseded');
    assert.equal(hit.superseded_by, 'new');
  }
  assert.throws(() => write('old'), /superseded/);
  assert.ok(call('pin', { action: 'add', content: 'bad', supersedes: 'missing' }).isError);
  assert.throws(() => write('new', 'new'));
});

test('invalid lifecycle metadata rolls back the entire checkpoint', t => {
  const { call, store } = fixture(t);
  for (const invalid of [{ valid_until: '2030-02-30T12:00:00Z' }, { verified_at: 'yesterday' },
    { source: 'invented' }, { supersedes: 'missing' }, { git_head: 'not a revision' }]) {
    const result = call('checkpoint', { focus: 'bad', invariants_add: ['rollback'],
      decisions_add: [{ decision: 'bad', rationale: 'bad', ...invalid }] });
    assert.ok(result.isError, JSON.stringify(invalid));
  }
  assert.equal(store.hasActiveState(), false);
  assert.deepEqual(store.listDecisions(), []);
});

test('rank before limiting by active task, dependencies, branch and surviving conversation files', t => {
  const { store, cwd, hook } = fixture(t);
  store.checkpoint({ current_branch: 'main', invariants_add: ['always keep'],
    tasks_upsert: [{ id: 'base', title: 'dep', status: 'done' },
      { id: 'work', title: 'repair', status: 'blocked', depends_on: ['base'] }],
    failures_add: [{ approach: 'earlyblocker', why_failed: 'timeout', task_id: 'work' }],
    decisions_add: [
      { decision: 'earlydependency', rationale: 'why', task_id: 'base' },
      { decision: 'earlyfile', rationale: 'why', branch: 'other', affected_files: ['src/x.js'] },
      { decision: 'earlybranch', rationale: 'why', branch: 'main' },
    ] });
  store.recordAutoTrace({ conversation_id: 'A', tool_name: 'write_file', paths: [path.join(cwd, 'src', 'x.js')] });
  for (let i = 0; i < 35; ++i) {
    store.addFailure({ approach: 'noise' + i, why_failed: 'irrelevant'.repeat(20) });
    store.addDecision({ decision: 'noise' + i, rationale: 'irrelevant' });
  }
  const render = conversationId => buildRecoveryCapsule(store, { conversationId, includeGit: false, maxChars: 3600 });
  const text = render('A');
  assert.ok(text.length <= 3600);
  for (const marker of ['always keep', 'earlyblocker', 'earlydependency', 'earlyfile', 'earlybranch']) {
    assert.ok(text.includes(marker), marker);
  }
  assert.doesNotMatch(render('B'), /earlyfile/);
  assert.match(JSON.stringify(hook('A', 'SessionStart')), /earlyblocker/);
});

test('an unchanged pin keeps attribution, changed text cannot inherit a user claim', t => {
  const { store } = fixture(t);
  store.checkpoint({ conversation_id: 'A', source_step: 3, invariants_add: [
    { id: 'rule', content: 'explicit', source: 'user', verified_at: expired, git_head: 'abc1234' },
  ] });
  store.checkpoint({ conversation_id: 'B', source_step: 9, invariants_add: ['explicit'] });
  const [item] = store.listInvariants();
  assert.equal(item.source_conversation, 'A');
  assert.equal(item.source_step, 3);
  assert.equal(item.git_head, 'abc1234');
  const changed = store.addInvariant({ id: 'rule', content: 'inferred' });
  assert.equal(changed.source, 'unknown');
  assert.equal(changed.git_head, null);
  assert.equal(changed.source_step, null);
});

test('expiry is evaluated at read time, without background writes or manual retirement', t => {
  const { store } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') });
  const valid_until = '2030-01-01T00:00:01Z';
  store.addInvariant({ content: 'transient', valid_until });
  assert.match(buildRecoveryCapsule(store), /transient/);
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  t.mock.timers.tick(1000);
  assert.doesNotMatch(buildRecoveryCapsule(store), /transient/);
  assert.equal(store.listInvariants({ activeOnly: false })[0].active, false);
  assert.equal(store.searchArchive('transient')[0].memory_status, 'expired');
  assert.equal(changes(), before);
});

test('a changed Git revision marks a decision for review without expiring it', t => {
  const { store } = fixture(t);
  store.setMeta('git_head', 'abc1234');
  store.addDecision({ decision: 'keepchoice', rationale: 'why', git_head: 'abc123456789' });
  assert.doesNotMatch(buildRecoveryCapsule(store, { includeGit: false }), /STALE/);
  store.setMeta('git_head', 'def5678');
  assert.match(buildRecoveryCapsule(store, { includeGit: false }), /STALE: Git HEAD changed/);
  assert.equal(store.listDecisions().length, 1);
});

test('replaying a decision does not clear stale file evidence or move its original source', t => {
  const { store, cwd } = fixture(t);
  const plan = { id: 'design', decision: 'plan', rationale: 'why', affected_files: ['created.txt'],
    source: 'test', verified_at: expired };
  store.checkpoint({ conversation_id: 'A', decisions_add: [plan] });
  fs.writeFileSync(path.join(cwd, 'created.txt'), 'changed');
  store.checkpoint({ conversation_id: 'B', decisions_add: [plan] });
  assert.match(buildRecoveryCapsule(store), /STALE: created.txt/);
  assert.equal(store.listDecisions()[0].source_conversation, 'A');
  store.addDecision({ ...plan, verified_at: new Date().toISOString() });
  assert.doesNotMatch(buildRecoveryCapsule(store), /STALE/);
});

test('a backlog of completions leaves room for relevant failures and decisions', t => {
  const { store } = fixture(t);
  store.checkpoint({
    tasks_upsert: [{ id: 'live', title: 'fix', status: 'in_progress' },
      ...Array.from({ length: 20 }, () => ({ title: 'finished'.repeat(25), status: 'done', verified_by: 'passed' }))],
    decisions_add: [{ decision: 'requiredchoice', rationale: 'why', task_id: 'live' }],
    failures_add: [{ approach: 'requiredwarning', why_failed: 'why', task_id: 'live' }],
  });
  const text = buildRecoveryCapsule(store, { maxChars: 2400 });
  assert.match(text, /requiredwarning/);
  assert.match(text, /requiredchoice/);
  assert.ok(text.length <= 2400);
});

test('legacy preview and upgrade retain unversioned records without modifying them', t => {
  const { store, cwd, env } = fixture(t);
  store.addDecision({ decision: 'legacychoice', rationale: 'kept' });
  store.db.exec('DROP TABLE IF EXISTS memory_meta');
  const preview = openStore(cwd, { env, preview: true });
  try {
    assert.match(buildRecoveryCapsule(preview), /legacychoice/);
    assert.equal(preview.listDecisions()[0].source, 'unknown');
  } finally { preview.close(); }
  const upgraded = openStore(cwd, { env });
  try {
    assert.equal(upgraded.listDecisions()[0].decision, 'legacychoice');
    assert.equal(upgraded.searchArchive('legacychoice')[0].memory_status, 'active');
  } finally { upgraded.close(); }
});

const recoveryId = text => text.match(/recovery_id=([\w-]+)/)?.[1];

test('preflight catches a token cliff without a tool transcript path and preserves session isolation', t => {
  const { root, feed, hook, store, gate } = fixture(t);
  feed('A', [[1, 'PLANNER_RESPONSE', '', 180000]]);
  feed('B', [[1, 'PLANNER_RESPONSE', '', 180000]]);
  fs.appendFileSync(path.join(root, 'A.jsonl'), '{"step_index":2,"type":"PLANNER_RESPONSE","input_tokens":40000}\n');
  const write = { name: 'run_command', args: { CommandLine: 'echo x > out.txt' } };
  assert.equal(hook('A', 'PreToolUse', { toolCall: write }).decision, 'deny');
  assert.equal(store.getLatestCompactionEvent('A').signal, 'token_cliff');
  assert.equal(gate('B'), 'allow');
  assert.equal(store.getLatestCompactionEvent('B'), null);
  assert.match(feed('A', []), /ACTION REQUIRED/);
  assert.equal(feed('A', []), '');
});

test('preflight blocks every parallel write before injection, without blocking reads or artifacts', async t => {
  const { root, cwd, env, feed, hook, store } = fixture(t);
  const transcriptPath = path.join(root, 'A.jsonl');
  const artifactDirectoryPath = path.join(root, 'plans');
  feed('A', [[1, 'USER_INPUT']]);
  fs.appendFileSync(transcriptPath, '{"step_index":2,"type":"CHECKPOINT"}\n');
  const pre = (name, args) => hook('A', 'PreToolUse', { transcriptPath, artifactDirectoryPath, toolCall: { name, args } });
  assert.equal(pre('run_command', { CommandLine: 'git status' }).decision, 'allow');
  assert.equal(pre('write_file', { Path: path.join(artifactDirectoryPath, 'plan.md') }).decision, 'allow');
  const batch = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/hook-entry.mjs'], { env, windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(Error(String(code))));
    child.stdin.end(JSON.stringify({
      cwd, conversationId: 'A', hookEventName: 'PreToolUse', transcriptPath,
      toolCall: { name: 'call_mcp_tool', args: {
        ServerName: 'agy-fast', ToolName: 'fast_apply_edits', Arguments: { edits: [{ path: i + '.js' }] },
      } },
    }));
  }))).then(outputs => outputs.map(JSON.parse));
  assert.deepEqual(batch.map(x => x.decision), Array(5).fill('deny'));
  assert.equal(new Set(batch.map(x => recoveryId(x.reason))).size, 1);
  assert.equal(store.getLatestCompactionEvent('A').breaker_tripped, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM compaction_events').get().n, 1);
  assert.equal(recoveryId(feed('A', [])), recoveryId(batch[0].reason));
});

test('preflight defers writes on a missing or empty rotated log without inventing a recovery', t => {
  const { root, feed, gate, store } = fixture(t);
  feed('A', [[1, 'USER_INPUT']]);
  const log = path.join(root, 'A.jsonl');
  fs.renameSync(log, log + '.old');
  assert.equal(gate('A'), 'deny');
  fs.writeFileSync(log, '');
  assert.equal(gate('A'), 'deny');
  assert.equal(store.getLatestCompactionEvent('A'), null);
  feed('A', [[0, 'USER_INPUT', 'replacement']]);
  assert.equal(gate('A'), 'allow');
});

test('preflight postpones a write when the transcript lags, then denies on the flushed checkpoint', t => {
  const { root, hook, feed, store } = fixture(t);
  const transcriptPath = path.join(root, 'A.jsonl');
  feed('A', [[38, 'USER_INPUT']], 39);
  const write = stepIdx => hook('A', 'PreToolUse', { transcriptPath, stepIdx, toolCall: { name: 'edit_file', args: { Path: 'x' } } });
  assert.equal(write(42).decision, 'deny');
  fs.appendFileSync(transcriptPath, '{"step_index":39,"type":"SYSTEM_MESSAGE"}\n{"step_index":40,"type":"CHECK');
  assert.equal(write().decision, 'deny');
  assert.equal(store.getLatestCompactionEvent('A'), null);
  fs.appendFileSync(transcriptPath, 'POINT"}\n');
  assert.match(write().reason, /Write Gate 1\/3/);
  assert.match(feed('A', []), /ACTION REQUIRED/);
});

test('preflight permits parallel tools when a fresh uncompressed response is already visible', t => {
  const { root, feed, hook } = fixture(t);
  feed('A', [[0, 'USER_INPUT']]);
  fs.appendFileSync(path.join(root, 'A.jsonl'), '{"step_index":1,"type":"PLANNER_RESPONSE","input_tokens":50000}\n');
  for (const stepIdx of [2, 3]) {
    const result = hook('A', 'PreToolUse', { stepIdx, toolCall: { name: 'edit_file', args: { Path: 'x' } } });
    assert.equal(result.decision, 'allow');
  }
});

test('preflight detecting a rewind before ACK defers a replacement capsule with a new ID', t => {
  const { root, feed, call, gate, store } = fixture(t);
  const id = recoveryId(feed('A', compact));
  feed('A', [[10, 'USER_INPUT', 'resume']]);
  call('ack_rehydrate', { conversation_id: 'A', recovery_id: id, confirmed_next_action: 'abandoned' });
  feed('A', [[15, 'PLANNER_RESPONSE']]);
  fs.appendFileSync(path.join(root, 'A.jsonl'), '{"step_index":10,"type":"USER_INPUT","content":"replace"}\n');
  assert.equal(gate('A'), 'deny');
  const newId = store.getCursor('A').writeGate.recoveryId;
  assert.ok(newId && newId !== id);
  const capsule = feed('A', []);
  assert.equal(recoveryId(capsule), newId);
  assert.doesNotMatch(capsule, /abandoned/);
  assert.equal(feed('A', []), '');
});

test('preflight on a fresh store catches compaction even without PreInvocation', t => {
  const { root, cwd } = fixture(t);
  const transcriptPath = path.join(root, 'new.jsonl');
  fs.writeFileSync(transcriptPath, '{"step_index":4,"type":"COMPACTION"}\n');
  const result = processHookPayload({
    hookEventName: 'PreToolUse', cwd, conversationId: 'new', transcriptPath,
    toolCall: { name: 'edit_file', args: { Path: 'x' } },
  }, { storeOptions: { env: { AGY_ENGRAM_DATA_DIR: path.join(root, 'new-data') } } });
  assert.equal(result.decision, 'deny');
  assert.ok(recoveryId(result.reason));
});

test('preflight leaves ordinary watermarks for PreInvocation and cancels a pending injection on rewind', t => {
  const { root, feed, gate, store } = fixture(t);
  feed('A', [[0, 'USER_INPUT']]);
  const append = line => fs.appendFileSync(path.join(root, 'A.jsonl'), JSON.stringify(line) + '\n');
  append({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 220000 });
  assert.equal(gate('A'), 'allow');
  assert.match(feed('A', []), /Hard Watermark/);
  append({ step_index: 5, type: 'CHECKPOINT' });
  assert.equal(gate('A'), 'deny');
  assert.doesNotMatch(feed('A', [[3, 'USER_INPUT', 'replace']]), /ACTION REQUIRED/);
  assert.equal(store.getCursor('A').compactionEpoch, 0);
  assert.equal(gate('A'), 'allow');
});

test('rewind restores the last surviving checkpoint or ACK before reinjection and cold start', t => {
  const { feed, call, hook, store, gate } = fixture(t);
  const commit = (tool, stepIdx, args) => {
    assert.ok(!call(tool, { conversation_id: 'A', ...args }).isError);
    hook('A', 'PostToolUse', { stepIdx, toolCall: { name: 'engram_' + tool, args } });
  };
  feed('A', [[0, 'USER_INPUT', 'goal']]);
  commit('checkpoint', 8, { next_action: 'HOLD-A' });
  const id = recoveryId(feed('A', [[16, 'CHECKPOINT'], [24, 'USER_INPUT', 'resume']]));
  commit('ack_rehydrate', 27, { recovery_id: id, confirmed_next_action: 'ACK-A' });
  commit('checkpoint', 31, { next_action: 'BRANCH-A' });
  feed('A', [[36, 'PLANNER_RESPONSE'], [31, 'USER_INPUT', 'replace checkpoint']]);
  assert.equal(store.getConversationMeta('A').next_action, 'ACK-A');
  assert.equal(gate('A'), 'allow');
  const capsule = feed('A', [[26, 'USER_INPUT', 'before ACK']]);
  assert.match(capsule, /Next Action: HOLD-A/);
  assert.doesNotMatch(capsule, /ACK-A|BRANCH-A/);
  assert.equal(gate('A'), 'deny');
  assert.notEqual(recoveryId(capsule), id);
  feed('A', [[14, 'USER_INPUT', 'before compaction']]);
  assert.equal(gate('A'), 'allow');
  assert.match(JSON.stringify(hook('A', 'SessionStart')), /Next Action: HOLD-A/);
  feed('A', [[8, 'USER_INPUT', 'before checkpoint']]);
  assert.doesNotMatch(call('rehydrate', { conversation_id: 'A' }).content[0].text, /Next Action:/);
});

test('discarded writes stay searchable but never reappear on reused steps or leak across sessions', t => {
  const { feed, hook, call, store } = fixture(t);
  const write = (id, stepIdx, Path) => hook(id, 'PostToolUse', { stepIdx, toolCall: { name: 'write_file', args: { Path } } });
  feed('A', compact);
  write('A', 3, 'keep.txt');
  write('A', 9, 'discarded.txt');
  write('B', 9, 'other.txt');
  const capsule = feed('A', [[12, 'PLANNER_RESPONSE'], [9, 'USER_INPUT', 'replace']]);
  assert.match(capsule, /Observed Modified Files: .*keep.txt/);
  assert.doesNotMatch(capsule, /discarded|other.txt/);
  write('A', 9, 'new.txt');
  feed('A', [[15, 'PLANNER_RESPONSE']]);
  const text = call('rehydrate', { conversation_id: 'A' }).content[0].text;
  assert.match(text, /new.txt/);
  assert.doesNotMatch(text, /discarded/);
  assert.match(store.getModifiedFilesFromTrace({ conversationId: 'B' }).join(), /other.txt/);
  assert.doesNotMatch(buildRecoveryCapsule(store), /discarded/);
  assert.ok(store.searchArchive('discarded').length);
});

test('trajectory shrink clears a discarded ACK even without PostToolUse and preserves other sessions', t => {
  const { feed, call, store } = fixture(t);
  const id = recoveryId(feed('A', compact, 6));
  call('checkpoint', { conversation_id: 'B', next_action: 'stay' });
  call('ack_rehydrate', { conversation_id: 'A', recovery_id: id, confirmed_next_action: 'gone' });
  feed('A', [[10, 'PLANNER_RESPONSE']], 11);
  assert.doesNotMatch(feed('A', [], 7), /Next Action: gone/);
  assert.equal(store.getConversationMeta('B').next_action, 'stay');
});

test('multiple rewinds in one scan invalidate traces from the earliest replaced step', t => {
  const { feed, store } = fixture(t);
  feed('A', [[20, 'PLANNER_RESPONSE']]);
  store.recordAutoTrace({ conversation_id: 'A', step_idx: 8, tool_name: 'write_file', paths: ['old.txt'] });
  feed('A', [[4, 'USER_INPUT'], [15, 'PLANNER_RESPONSE'], [10, 'USER_INPUT']]);
  assert.deepEqual(store.getModifiedFilesFromTrace(), []);
});

test('a replacement transcript clears abandoned memory only after complete entries arrive', t => {
  const { root, feed, store, call } = fixture(t);
  feed('A', [[0, 'USER_INPUT', 'long goal'.repeat(100)], [5, 'PLANNER_RESPONSE']]);
  call('checkpoint', { conversation_id: 'A', next_action: 'obsolete' });
  store.recordAutoTrace({ conversation_id: 'A', step_idx: 4, tool_name: 'write_file', paths: ['obsolete.txt'] });
  fs.truncateSync(path.join(root, 'A.jsonl'));
  feed('A', []);
  assert.equal(store.getConversationMeta('A').next_action, 'obsolete');
  const capsule = feed('A', [[0, 'USER_INPUT', 'replacement'], [2, 'CHECKPOINT']]);
  assert.match(capsule, /Initial Goal: replacement/);
  assert.doesNotMatch(capsule, /obsolete/);
});

test('legacy preview is read-only and an unversioned action is suppressed on rewind', t => {
  const { store, cwd, env, feed, call } = fixture(t);
  feed('A', [[10, 'PLANNER_RESPONSE']]);
  store.setConversationMeta('A', { next_action: 'unknown origin' });
  store.recordAutoTrace({ conversation_id: 'A', tool_name: 'write_file', paths: ['unknown.txt'] });
  store.db.exec('DROP VIEW active_traces; DROP TABLE discarded_traces; DROP TABLE next_actions');
  const preview = openStore(cwd, { env, preview: true });
  try {
    assert.match(buildRecoveryCapsule(preview), /unknown.txt/);
  } finally {
    preview.close();
  }
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='active_traces'").get(), undefined);
  feed('A', [[3, 'USER_INPUT', 'edit']]);
  assert.doesNotMatch(call('rehydrate', { conversation_id: 'A' }).content[0].text, /unknown/);
});

test('each conversation restores its own goal, focus, next action and trace', t => {
  const { feed, hook, call } = fixture(t);
  feed('A', compact);
  call('checkpoint', { conversation_id: 'A', focus: 'onlyA', next_action: 'onlyA' });
  hook('A', 'PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'echo onlyA' } } });
  const b = feed('B', [[0, 'USER_INPUT', 'second goal'], [2, 'CHECKPOINT']]);
  assert.match(b, /second goal/);
  assert.doesNotMatch(b, /onlyA|first goal/);
  assert.match(call('rehydrate', { conversation_id: 'A' }).content[0].text, /onlyA/);
});

test('ACK must match one pending recovery and unlock atomically even without PostToolUse', t => {
  const { feed, call, store, gate } = fixture(t);
  const a = recoveryId(feed('A', compact));
  const b = recoveryId(feed('B', compact));
  const ack = (conversation_id, recovery_id) => call('ack_rehydrate', { conversation_id, recovery_id, confirmed_next_action: 'next A' });
  assert.ok(a && b && a !== b);
  assert.ok(ack('A', b).isError);
  assert.ok(ack(undefined, a).isError);
  assert.ok(ack('missing', a).isError);
  assert.equal(gate('A'), 'deny');
  assert.equal(ack('A', a).isError, undefined);
  assert.ok(ack('A', a).isError);
  assert.equal(gate('A'), 'allow');
  assert.equal(gate('B'), 'deny');
  assert.ok(store.getLatestCompactionEvent('A').acked_at);
  assert.equal(store.getLatestCompactionEvent('B').acked_at, null);
  assert.equal(store.getMeta('next_action'), null);
  assert.match(call('rehydrate', { conversation_id: 'A' }).content[0].text, /next A/);
  feed('B', [[2, 'USER_INPUT', 'rewind']]);
  assert.ok(ack('B', b).isError);
});

test('a tool name alone cannot acknowledge or change the gate', t => {
  const { hook, feed, gate, call } = fixture(t);
  assert.ok(call('ack_rehydrate', { conversation_id: 'missing', confirmed_next_action: 'wrong' }).isError);
  feed('A', compact);
  hook('A', 'PostToolUse', { toolCall: { name: 'engram_ack_rehydrate' } });
  assert.equal(gate('A'), 'deny');
});

test('rewinding past compaction yields the same protocol across batch boundaries', t => {
  const { feed, gate } = fixture(t);
  const edit = [[3, 'USER_INPUT', 'edit']];
  feed('split', compact);
  for (const [id, rows] of [['same', [...compact, ...edit]], ['split', edit]]) {
    assert.doesNotMatch(feed(id, rows), /ACTION REQUIRED/);
    assert.equal(gate(id), 'allow');
  }
});

test('step-zero replacement may arrive after the trajectory shrinks', t => {
  const { feed } = fixture(t);
  feed('A', compact, 6);
  feed('A', [], 1);
  assert.match(feed('A', [[0, 'USER_INPUT', 'replacement'], [2, 'CHECKPOINT']], 3), /Initial Goal: replacement/);
});

test('empty transcript during rotation cannot unlock the gate', t => {
  const { root, gate, feed } = fixture(t);
  feed('A', compact);
  fs.truncateSync(path.join(root, 'A.jsonl'));
  feed('A', []);
  assert.equal(gate('A'), 'deny');
});

test('pre-compaction tokens cannot fire a new watermark on an idle scan', t => {
  const { feed } = fixture(t);
  feed('A', [[1, 'PLANNER_RESPONSE', '', 220000]]);
  feed('A', [[2, 'CHECKPOINT']]);
  assert.equal(feed('A', []), '');
});

test('capsule keeps whole rules, reports overflow, reserves next action and pages every pin', t => {
  const { store, call } = fixture(t);
  const rules = Array.from({ length: 17 }, (_, i) => 'start' + i + '-'.repeat(800) + 'end' + i);
  store.checkpoint({ invariants_add: rules, next_action: 'NEXT' });
  const text = buildRecoveryCapsule(store);
  assert.ok(text.length <= 10500);
  assert.match(text, /omitted/);
  assert.match(text, /NEXT/);
  for (const [i, rule] of rules.entries()) {
    if (text.includes('start' + i + '-')) assert.ok(text.includes(rule));
  }
  const page = call('rehydrate', { invariant_offset: 15 }).content[0].text;
  assert.ok(page.includes(rules.at(-1)));
  store.addInvariant({ content: 'z'.repeat(12000) });
  assert.ok(call('rehydrate', { invariant_offset: 17 }).content[0].text.includes('z'.repeat(12000)));
});

test('real clean git status wins over old cached dirt', t => {
  const { cwd, store } = fixture(t);
  execFileSync('git', ['init', '--quiet'], { cwd, windowsHide: true });
  store.setMeta('git_status', ' M ghost.txt');
  assert.doesNotMatch(buildRecoveryCapsule(store), /ghost.txt/);
});

test('failed writes and unverified completions are not facts, blocked tasks remain visible', t => {
  const { store, hook } = fixture(t);
  store.recordAutoTrace({ tool_name: 'edit_file', paths: ['failed.txt'], ok: false });
  store.upsertTask({ id: 'T', title: 'unchecked', status: 'done' });
  store.upsertTask({ title: 'waiting', status: 'blocked', notes: 'needs input' });
  const text = buildRecoveryCapsule(store);
  assert.doesNotMatch(text, /failed.txt|Verified Completed Tasks/);
  assert.match(text, /unverified/i);
  assert.match(text, /needs input/);
  assert.match(JSON.stringify(hook('A', 'SessionStart')), /waiting/);
});

test('old locked JSON cursors migrate once and require a fresh ACK', t => {
  const { env, feed, call, gate } = fixture(t);
  const dir = path.join(env.AGY_ENGRAM_DATA_DIR, 'cursors');
  fs.mkdirSync(dir);
  const old = { conversationId: 'A', compactionEpoch: 1, lastCompactionStep: 5, lastStepIndex: 6, writeGate: { locked: true } };
  fs.writeFileSync(path.join(dir, 'A.json'), JSON.stringify(old));
  const recovery_id = recoveryId(feed('A', []));
  assert.ok(recovery_id);
  assert.equal(gate('A'), 'deny');
  assert.ok(!call('ack_rehydrate', { recovery_id, conversation_id: 'A', confirmed_next_action: 'next' }).isError);
  assert.equal(gate('A'), 'allow');
});

test('reopening a completed task invalidates previous verification evidence', t => {
  const { store } = fixture(t);
  store.upsertTask({ id: 'T', title: 'task', status: 'done', verified_by: 'old proof' });
  store.checkpoint({ tasks_upsert: [{ id: 'T', status: 'in_progress' }] });
  store.upsertTask({ id: 'T', status: 'done' });
  assert.doesNotMatch(buildRecoveryCapsule(store), /old proof/);
  store.checkpoint({ tasks_upsert: [{ id: 'T', verified_by: 'second proof' }] });
  store.upsertTask({ id: 'T', status: 'pending' });
  store.checkpoint({ tasks_upsert: [{ id: 'T', status: 'done' }] });
  assert.doesNotMatch(buildRecoveryCapsule(store), /second proof/);
});

test('cold start never includes half of a pinned rule', t => {
  const { store, hook } = fixture(t);
  store.addInvariant({ content: 'NEVER-SPLIT' + 'x'.repeat(4000) });
  const text = hook('A', 'SessionStart').injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(text, /NEVER-SPLIT/);
  assert.match(text, /invariant_offset=0/);
});

test('sensitive assignments are redacted before MCP checkpoint storage and recall', t => {
  const { call, store } = fixture(t);
  const marker = 'private' + process.pid;
  const line = 'API_KEY=' + marker;
  call('checkpoint', { focus: line, tasks_upsert: [{ title: line }], failures_add: [{ approach: 'retry', why_failed: line }] });
  assert.ok(!JSON.stringify(store.getSnapshot()).includes(marker));
  assert.equal(store.searchArchive(marker).length, 0);
});

test('new goals after shrink also clear stale step-zero focus and next action', t => {
  const { feed, call } = fixture(t);
  feed('A', compact, 6);
  call('checkpoint', { conversation_id: 'A', focus: 'abandoned', next_action: 'abandoned' });
  feed('A', [], 1);
  assert.doesNotMatch(feed('A', [[0, 'USER_INPUT', 'replace'], [2, 'CHECKPOINT']], 3), /abandoned/);
});

test('cold start restores focus and next_action without tasks', t => {
  const { store, hook } = fixture(t);
  store.checkpoint({ focus: 'checkpoint only', next_action: 'read me' });
  assert.match(JSON.stringify(hook('A', 'SessionStart')), /read me/);
});

test('lazy writes are gated and recorded while Engram reads remain available', t => {
  const { store, feed, hook } = fixture(t);
  feed('A', compact);
  const toolCall = { name: 'call_mcp_tool', args: { ServerName: 'agy-fast', ToolName: 'fast_apply_edits', Arguments: JSON.stringify({ edits: [{ path: 'module.js' }] }) } };
  assert.equal(hook('A', 'PreToolUse', { toolCall }).decision, 'deny');
  hook('A', 'PostToolUse', { toolCall });
  assert.match(store.getModifiedFilesFromTrace().join(), /module.js/);
  const read = hook('A', 'PreToolUse', { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'engram', ToolName: 'engram_rehydrate', Arguments: {} } } });
  assert.equal(read.decision, 'allow');
  assert.equal(read.overwrite.Arguments.conversation_id, 'A');
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks.json', import.meta.url)))['agy-engram'];
  assert.match('call_mcp_tool', new RegExp(hooks.PreToolUse[0].matcher));
});

test('concurrent hook processes retain every write in the conversation cursor', async t => {
  const { cwd, env, store } = fixture(t);
  await Promise.all(Array.from({ length: 6 }, (_, stepIdx) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/hook-entry.mjs'], { env, windowsHide: true });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Error(String(code))));
    child.stdin.end(JSON.stringify({ cwd, conversationId: 'A', hookEventName: 'PostToolUse', stepIdx, toolCall: { name: 'edit_file', args: { Path: 'x' } } }));
  })));
  assert.equal(store.listAutoTrace().length, 6);
  assert.equal(store.getCursor('A')?.totalCodeWrites, 6);
});

test('redaction preserves ordinary token and password terminology', t => {
  const { feed } = fixture(t);
  const goal = 'Fix token accounting and password validation';
  assert.ok(feed('A', [[0, 'USER_INPUT', goal], [5, 'CHECKPOINT']]).includes(goal));
});

test('explicit compaction does not hide a later token cliff in the same batch', t => {
  const { feed } = fixture(t);
  const rows = [[1, 'CHECKPOINT'], [2, 'PLANNER_RESPONSE', '', 170000], [3, 'PLANNER_RESPONSE', '', 30000]];
  feed('split', rows.slice(0, 2));
  assert.match(feed('split', rows.slice(2)), /Compaction Epoch: 2/);
  assert.match(feed('single', rows), /Compaction Epoch: 2/);
});

test('trace redaction occurs before database and FTS persistence', t => {
  const { hook, store } = fixture(t);
  const marker = 'private' + process.pid;
  hook('A', 'PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'curl -H "Authorization: Bearer ' + marker + '" --password=' + marker } }, error: 'token=' + marker });
  assert.ok(!JSON.stringify(store.listAutoTrace()).includes(marker));
  assert.equal(store.searchArchive(marker).length, 0);
  assert.ok(!buildRecoveryCapsule(store).includes(marker));
});

test('search can find a Chinese substring inside a decision', t => {
  const { store } = fixture(t);
  store.addDecision({ decision: '使用增量读取避免上下文压缩后重复扫描', rationale: '减少文件读取' });
  assert.equal(store.searchArchive('上下文压缩', { kind: 'decision' }).length, 1);
  assert.equal(store.searchArchive('上下文压缩', { kind: 'task' }).length, 0);
});

test('preview in an empty workspace creates no data files', async t => {
  const { cwd, env, root } = fixture(t);
  const data = path.join(root, 'preview-data');
  await runRelay({ ...parseCliArgs(['--workspace', cwd, '--dry-run', '--goal', 'preview']),
    env: { ...env, AGY_ENGRAM_DATA_DIR: data } }, { stdout: { write() {} } });
  assert.equal(fs.existsSync(data), false);
});

test('runtime requirement matches releases shipping FTS5', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  assert.match(pkg.engines.node, /22\.16/);
  assert.match(pkg.engines.node, /24\.0/);
});

test('dry-run respects explicit goal and leaves saved goal and autonomy unchanged', async t => {
  const { store, preview } = fixture(t);
  store.checkpoint({ initial_goal: 'old goal', autonomous_mode: false });
  const run = await preview('new goal');
  assert.match(run.preview.bootstrapPrompt, /new goal/);
  assert.doesNotMatch(run.preview.bootstrapPrompt, /old goal/);
  assert.equal(store.getMeta('initial_goal'), 'old goal');
  assert.equal(store.getMeta('autonomous_mode'), 'false');
});

test('Relay and Stop consider tasks beyond display limits', async t => {
  const { store, preview, stop } = fixture(t);
  const done = Array.from({ length: 1000 }, (_, i) => ({ title: 'completed ' + i, status: 'done', priority: 2 }));
  store.checkpoint({ autonomous_mode: true, tasks_upsert: [...done, { title: 'remaining' }] });
  assert.equal((await preview('resume')).status, 'DRY_RUN');
  assert.equal(stop().decision, 'continue');
});

test('querying ready and identical updates do not reset Stop, Relay owns its own stop', t => {
  const { env, hook, store, stop } = fixture(t);
  store.checkpoint({ autonomous_mode: true, tasks_upsert: [{ id: 'T', title: 'one' }] });
  assert.equal(stop().decision, 'continue');
  assert.equal(stop().decision, 'continue');
  hook('A', 'PostToolUse', { toolCall: { name: 'engram_task', args: { action: 'ready' } } });
  store.upsertTask({ id: 'T', status: 'pending' });
  assert.deepEqual(stop(), {});
  env.AGY_ENGRAM_RELAY_GEN = '1';
  store.upsertTask({ id: 'T', status: 'in_progress' });
  assert.deepEqual(stop(), {});
});
