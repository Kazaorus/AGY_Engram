import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildColdStartSummary,
  buildRecoveryCapsule,
  checkDecisionFreshness,
} from '../src/capsule.mjs';
import {
  canonicalizePath,
  findWorkspaceRoot,
  getWorkspaceId,
  loadConfig,
  readRegistry,
  resolveDataRoot,
  resolveWorkspaceContext,
} from '../src/paths.mjs';
import { openStore, storeExists } from '../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listTree(dir) {
  const entries = [];
  function walk(current, relBase) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      entries.push(item.isDirectory() ? `${rel}/` : rel);
      if (item.isDirectory()) {
        walk(path.join(current, item.name), rel);
      }
    }
  }
  walk(dir, '');
  return entries.sort();
}

describe('Phase 1: paths, store, and capsule', () => {
  it('resolves DATA_ROOT priority, pointer file persistence, and workspace keying', () => {
    const tmp = makeTempDir('engram-paths-');
    try {
      const fakeHome = path.join(tmp, 'home');
      const pluginData = path.join(tmp, 'plugin-data');
      const explicitData = path.join(tmp, 'explicit-data');
      const pointerFile = path.join(fakeHome, '.gemini', 'cache', 'agy-engram-data-root.txt');

      // 1. AGY_ENGRAM_DATA_DIR has highest priority
      const r1 = resolveDataRoot({
        env: { AGY_ENGRAM_DATA_DIR: explicitData, PLUGIN_DATA: pluginData },
        homeDir: fakeHome,
        pointerFile,
      });
      assert.equal(r1, path.resolve(explicitData));
      assert.equal(fs.existsSync(pointerFile), false);

      // 2. PLUGIN_DATA writes pointer file
      const r2 = resolveDataRoot({
        env: { PLUGIN_DATA: pluginData },
        homeDir: fakeHome,
        pointerFile,
      });
      assert.equal(r2, path.resolve(pluginData));
      assert.equal(fs.readFileSync(pointerFile, 'utf8').trim(), path.resolve(pluginData));

      // 3. Standalone CLI (no env) reads pointer file
      const r3 = resolveDataRoot({
        env: {},
        homeDir: fakeHome,
        pointerFile,
      });
      assert.equal(r3, path.resolve(pluginData));

      // 4. Fallback when pointer file absent
      fs.unlinkSync(pointerFile);
      const r4 = resolveDataRoot({
        env: {},
        homeDir: fakeHome,
        pointerFile,
      });
      assert.equal(r4, path.join(fakeHome, '.gemini', 'data', 'agy-engram'));

      // 5. Git root discovery (directory .git and worktree file .git)
      const gitRepo = path.join(tmp, 'repo');
      const nestedDir = path.join(gitRepo, 'packages', 'core', 'src');
      fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
      fs.mkdirSync(nestedDir, { recursive: true });
      assert.equal(canonicalizePath(findWorkspaceRoot(nestedDir)), canonicalizePath(gitRepo));
      assert.equal(getWorkspaceId(nestedDir), getWorkspaceId(nestedDir));
      assert.equal(getWorkspaceId(findWorkspaceRoot(nestedDir)), getWorkspaceId(gitRepo));
      assert.equal(getWorkspaceId(gitRepo).length, 16);

      const worktreeRepo = path.join(tmp, 'wt-repo');
      const wtNested = path.join(worktreeRepo, 'sub');
      fs.mkdirSync(wtNested, { recursive: true });
      fs.writeFileSync(path.join(worktreeRepo, '.git'), 'gitdir: ../repo/.git/worktrees/wt\n', 'utf8');
      assert.equal(canonicalizePath(findWorkspaceRoot(wtNested)), canonicalizePath(worktreeRepo));

      // 6. Non-git directory uses itself
      const plainDir = path.join(tmp, 'plain-dir');
      fs.mkdirSync(plainDir, { recursive: true });
      assert.equal(canonicalizePath(findWorkspaceRoot(plainDir)), canonicalizePath(plainDir));
      if (process.platform === 'win32') {
        const missingChild = path.join(plainDir.toUpperCase(), 'MISSING.TXT');
        assert.equal(
          canonicalizePath(missingChild),
          path.join(canonicalizePath(plainDir), 'MISSING.TXT').replace(/\\/g, '/')
        );
      }

      // 7. Config defaults
      const cfg = loadConfig({ dataRoot: explicitData });
      assert.equal(cfg.capsuleMaxChars, 10_500);
      assert.equal(cfg.writeGateMaxDenies, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('performs four-bucket CRUD, task DAG ready resolution, FTS5 search, and leaves workspace untouched', () => {
    const tmp = makeTempDir('engram-store-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'project');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'auth-service.mjs'), 'export const v = 1;\n', 'utf8');

    const beforeTree = listTree(workspace);
    const opts = { env: { AGY_ENGRAM_DATA_DIR: dataRoot } };

    try {
      assert.equal(storeExists(workspace, opts), false);
      const store = openStore(workspace, opts);
      assert.equal(storeExists(workspace, opts), true);
      assert.equal(store.hasActiveState(), false);

      // Registry populated outside workspace
      const reg = readRegistry({ dataRoot });
      assert.ok(reg[store.context.workspaceId]);
      assert.equal(reg[store.context.workspaceId].rootPath, store.context.canonicalRoot);

      // Bucket 1: Invariants + dedup + retire -> FTS5
      const inv1 = store.addInvariant({
        content: 'Never write files into target workspace root.',
        scope: 'storage',
        source: 'user',
        pinned: true,
      });
      const inv1Dup = store.addInvariant({
        content: 'Never write files into target workspace root.',
        scope: 'storage',
      });
      assert.equal(inv1.id, inv1Dup.id);

      const inv2 = store.addInvariant({
        content: 'Legacy SQLite v1 fallback flag must stay disabled.',
        scope: 'db',
        source: 'discovery',
      });
      const retired = store.retireInvariant(inv2.id, 'Migrated fully to WAL + FTS5.');
      assert.equal(retired.active, false);
      assert.equal(store.listInvariants({ activeOnly: true }).length, 1);

      // Bucket 2: Task DAG
      store.upsertTask({ id: 't1', title: 'Initialize schema', status: 'done', priority: 10, verified_by: 'node --test' });
      store.upsertTask({ id: 't2', title: 'Implement auth-service.mjs token refresh', status: 'pending', depends_on: ['t1'], priority: 8 });
      store.upsertTask({ id: 't3', title: 'Run end-to-end migration', status: 'pending', depends_on: ['t2'], priority: 9 });
      store.upsertTask({ id: 't4', title: 'Fix WAL busy retry', status: 'in_progress', depends_on: ['t1'], priority: 5 });

      const ready = store.getReadyTasks();
      assert.deepEqual(ready.map((t) => t.id), ['t4', 't2']);

      // Archive done tasks -> FTS5
      const archived = store.archiveDoneTasks({ keepRecent: 0 });
      assert.equal(archived.archivedCount, 1);
      assert.deepEqual(archived.archivedIds, ['t1']);
      assert.equal(store.listTasks({ includeArchived: false }).length, 3);

      // Bucket 3 & 4 + checkpoint
      const cp = store.checkpoint({
        initial_goal: 'Ship AGY Engram Phase 1 with zero dependencies.',
        focus: 'Completing storage engine tests',
        next_action: 'Run concurrent WAL stress test',
        autonomous_mode: true,
        failures_add: [
          {
            approach: 'Using synchronous lockfile polling for DB sync',
            why_failed: 'Caused 400ms spikes and stale lockfiles on Windows crash',
            do_not_retry_unless: 'OS-level advisory lock API is added to Node',
            related_files: ['src/store.mjs'],
          },
        ],
        decisions_add: [
          {
            decision: 'Use node:sqlite WAL with busy_timeout before journal_mode',
            rationale: 'Prevents SQLITE_BUSY during simultaneous cold opens',
            affected_files: ['src/auth-service.mjs'],
          },
        ],
      });
      assert.equal(cp.failures_added.length, 1);
      assert.equal(cp.decisions_added.length, 1);
      assert.equal(store.getMeta('autonomous_mode'), 'true');
      assert.equal(store.hasActiveState(), true);

      // Auto trace + compaction events
      store.recordAutoTrace({
        conversation_id: 'conv-1',
        step_idx: 7,
        tool_name: 'run_command',
        paths: ['src/auth-service.mjs'],
        command: 'node --test tests/store.test.mjs',
        ok: true,
      });
      const recoveryId = store.recordCompactionEvent({
        conversation_id: 'conv-1',
        epoch: 1,
        signal: 'token_cliff',
        tokens_before: 185000,
        tokens_after: 42000,
      });
      const ack = store.ackCompaction({
        recovery_id: recoveryId,
        conversation_id: 'conv-1',
        drift_notes: 'Summary dropped WAL busy_timeout ordering detail.',
        confirmed_next_action: 'Proceed with capsule budget test.',
      });
      assert.equal(ack.epoch, 1);
      assert.equal(store.getConversationMeta('conv-1').last_ack_epoch, '1');
      assert.equal(store.getConversationMeta('conv-1').next_action, 'Proceed with capsule budget test.');

      // FTS5 searches across archived task, decision, retired invariant, trace, and punctuation paths
      const taskHits = store.searchArchive('Initialize schema', { kind: 'task' });
      assert.equal(taskHits.length, 1);
      assert.equal(taskHits[0].ref_id, 't1');

      const decHits = store.searchArchive('busy_timeout WAL', { kind: 'decision' });
      assert.equal(decHits.length, 1);

      const invHits = store.searchArchive('Legacy SQLite', { kind: 'invariant' });
      assert.equal(invHits.length, 1);

      const pathHits = store.searchArchive('src/auth-service.mjs');
      assert.ok(pathHits.length >= 1, 'FTS5 query with slash/hyphen/dot should match cleanly without syntax error');

      store.close();

      // Zero new files in target workspace (Phase 1 criterion 4)
      const afterTree = listTree(workspace);
      assert.deepEqual(afterTree, beforeTree);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces <= 10,500 chars capsule ceiling with zero truncation of P0 and P1 invariants', () => {
    const tmp = makeTempDir('engram-capsule-budget-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const opts = { env: { AGY_ENGRAM_DATA_DIR: dataRoot } };

    try {
      const store = openStore(workspace, opts);
      const goal = 'GOAL_START: Build deterministic recovery capsule that preserves every critical red line without truncation :GOAL_END';
      store.setMeta('initial_goal', goal);
      store.setMeta('active_focus', 'Testing strict priority truncation '.repeat(12));
      store.setMeta('next_action', 'Verify capsule length ceiling and invariant fidelity '.repeat(8));

      // Add 15 substantial pinned invariants with start & end sentinels
      const expectedInvariants = [];
      for (let i = 1; i <= 15; i += 1) {
        const text = `INV_${i}_START: Critical red line #${i} requiring zero truncation across compaction cycles — ${'constraint_detail_'.repeat(6)} :INV_${i}_END`;
        store.addInvariant({
          id: `inv_${i}`,
          content: text,
          scope: `mod_${i}`,
          source: 'user',
          pinned: true,
        });
        expectedInvariants.push(text);
      }

      // Flood P2..P6 with oversized data (>40,000 chars)
      for (let i = 1; i <= 40; i += 1) {
        store.upsertTask({
          id: `task_done_${i}`,
          title: `Completed milestone task #${i} with verbose description ${'x'.repeat(120)}`,
          status: i <= 5 ? 'in_progress' : (i <= 25 ? 'done' : 'pending'),
          verified_by: `node --test suite-${i} passed ${'v'.repeat(80)}`,
          notes: `Detailed task notes ${'n'.repeat(150)}`,
          priority: i,
        });
      }
      for (let i = 1; i <= 20; i += 1) {
        store.addFailure({
          approach: `Rejected approach #${i} ${'a'.repeat(100)}`,
          why_failed: `Failure root cause #${i} ${'f'.repeat(120)}`,
          do_not_retry_unless: `Condition #${i} ${'c'.repeat(80)}`,
          related_files: [`src/file-${i}.mjs`],
        });
      }
      for (let i = 1; i <= 20; i += 1) {
        store.addDecision({
          decision: `Architecture decision #${i} ${'d'.repeat(100)}`,
          rationale: `Rationale details #${i} ${'r'.repeat(120)}`,
          affected_files: [`src/mod-${i}.mjs`],
        });
      }
      for (let i = 1; i <= 20; i += 1) {
        store.recordAutoTrace({
          tool_name: 'run_command',
          paths: [`src/file-${i}.mjs`],
          command: `node --test tests/suite-${i}.test.mjs --verbose ${'z'.repeat(80)}`,
          ok: i % 2 === 0,
          error_summary: i % 2 === 0 ? null : `Assertion failed at line ${i} ${'e'.repeat(80)}`,
        });
      }

      const capsule = buildRecoveryCapsule(store, {
        maxChars: 10_500,
        compactionEpoch: 2,
        writeGateLocked: true,
        includeGit: false,
      });

      assert.ok(capsule.length <= 10_500, `Expected capsule <= 10500 chars, got ${capsule.length}`);
      assert.ok(capsule.includes(goal), 'P0 initial_goal must not be truncated');
      assert.ok(capsule.includes('[RELAY_ADVISORY]'), 'Expected RELAY_ADVISORY when compactionEpoch >= 2');
      assert.ok(capsule.includes('engram_ack_rehydrate'), 'Expected unlock instruction when writeGateLocked is true');

      for (const invText of expectedInvariants) {
        assert.ok(capsule.includes(invText), `P1 invariant was truncated or missing: ${invText.slice(0, 40)}`);
      }

      const coldStart = buildColdStartSummary(store, { maxChars: 2_800 });
      assert.ok(coldStart.length <= 2_800, `Expected cold start summary <= 2800 chars, got ${coldStart.length}`);
      assert.ok(coldStart.includes('engram_rehydrate'));

      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('automatically marks decisions [STALE] in capsule after referenced files are modified or deleted', () => {
    const tmp = makeTempDir('engram-stale-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    const srcDir = path.join(workspace, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const targetFile = path.join(srcDir, 'engine.mjs');
    fs.writeFileSync(targetFile, 'export const version = 1;\n', 'utf8');

    const beforeTree = listTree(workspace);
    const opts = { env: { AGY_ENGRAM_DATA_DIR: dataRoot } };

    try {
      const store = openStore(workspace, opts);
      const dec = store.addDecision({
        decision: 'Keep engine synchronous for deterministic replay',
        rationale: 'Avoids race conditions in hook execution',
        affected_files: ['src/engine.mjs'],
      });

      // Initially fresh
      assert.equal(checkDecisionFreshness(dec, workspace).stale, false);
      const freshCapsule = buildRecoveryCapsule(store, { includeGit: false });
      assert.equal(freshCapsule.includes('[STALE'), false);

      // Modify file and bump mtime explicitly
      fs.writeFileSync(targetFile, 'export const version = 2;\n', 'utf8');
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(targetFile, futureTime, futureTime);

      const staleCheck = checkDecisionFreshness(dec, workspace);
      assert.equal(staleCheck.stale, true);
      assert.equal(staleCheck.staleFiles[0].reason, 'modified');

      const staleCapsule = buildRecoveryCapsule(store, { includeGit: false });
      assert.ok(staleCapsule.includes('[STALE:'), 'Capsule must include [STALE:] marker after file modification');
      assert.ok(staleCapsule.includes('src/engine.mjs(modified)'));

      // Delete file -> marked missing
      fs.unlinkSync(targetFile);
      const missingCapsule = buildRecoveryCapsule(store, { includeGit: false });
      assert.ok(missingCapsule.includes('src/engine.mjs(missing)'));

      store.close();
      // Restore file to verify workspace had no extra files created by engram
      fs.writeFileSync(targetFile, 'export const version = 1;\n', 'utf8');
      assert.deepEqual(listTree(workspace), beforeTree);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles concurrent reads and writes from two Node child processes with zero SQLITE_BUSY errors', async () => {
    const tmp = makeTempDir('engram-wal-concurrency-');
    const dataRoot = path.join(tmp, 'data');
    const workspace = path.join(tmp, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });

    const storeModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'store.mjs')).href;
    const workerScript = `
      import { openStore } from ${JSON.stringify(storeModuleUrl)};
      const workerId = process.env.WORKER_ID;
      const workspace = process.env.TARGET_WORKSPACE;
      const store = openStore(workspace);
      for (let i = 0; i < 35; i += 1) {
        store.upsertTask({
          id: \`task_\${workerId}_\${i}\`,
          title: \`Concurrent task \${workerId}-\${i}\`,
          status: i % 3 === 0 ? 'done' : 'pending',
          priority: i,
        });
        store.recordAutoTrace({
          conversation_id: \`conv_\${workerId}\`,
          step_idx: i,
          tool_name: 'edit_file',
          paths: [\`src/w\${workerId}_\${i}.mjs\`],
          ok: true,
        });
        if (i % 5 === 0) {
          store.checkpoint({
            focus: \`Worker \${workerId} iteration \${i}\`,
            invariants_add: [{ id: \`inv_\${workerId}_\${i}\`, content: \`Invariant \${workerId}-\${i}\` }],
          });
          store.getSnapshot();
          store.searchArchive('Concurrent');
        }
      }
      store.close();
    `;

    const runWorker = (workerId) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', workerScript],
          {
            env: {
              ...process.env,
              AGY_ENGRAM_DATA_DIR: dataRoot,
              WORKER_ID: workerId,
              TARGET_WORKSPACE: workspace,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          }
        );

        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ workerId, code, stderr });
        });
      });

    try {
      const results = await Promise.all([runWorker('A'), runWorker('B')]);
      for (const res of results) {
        assert.equal(res.code, 0, `Worker ${res.workerId} failed with stderr: ${res.stderr}`);
        assert.equal(res.stderr.trim(), '', `Expected clean stderr for worker ${res.workerId}, got: ${res.stderr}`);
      }

      const verifyStore = openStore(workspace, { env: { AGY_ENGRAM_DATA_DIR: dataRoot } });
      const tasks = verifyStore.listTasks({ includeArchived: true, limit: 200 });
      const traces = verifyStore.listAutoTrace({ limit: 200 });
      const invariants = verifyStore.listInvariants({ activeOnly: true, limit: 100 });
      assert.equal(tasks.length, 70);
      assert.equal(traces.length, 70);
      assert.equal(invariants.length, 14);
      verifyStore.close();

      // Workspace directory remains completely clean
      assert.deepEqual(listTree(workspace), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
