import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveWorkspaceContext } from '../src/paths.mjs';
import { openStore } from '../src/store.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const RELAY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'agy-relay.mjs');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.mjs');
const STORE_MODULE_URL = new URL('../src/store.mjs', import.meta.url).href;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeScript(scriptPath, args, env = {}) {
  return spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', scriptPath, ...args],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 20_000,
    }
  );
}

function writeMockAgyScript(dir, filename, mode) {
  const filePath = path.join(dir, filename);
  const content = `
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from ${JSON.stringify(STORE_MODULE_URL)};

const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const promptIdx = args.indexOf('-p');
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : '';
const gen = Number(process.env.AGY_ENGRAM_RELAY_GEN || '1');

const recordFile = process.env.MOCK_AGY_RECORD_FILE;
if (recordFile) {
  fs.appendFileSync(recordFile, JSON.stringify({ gen, args, promptLength: prompt.length }) + '\\n', 'utf8');
}

if (mode === 'fail') {
  process.stderr.write('Mock agy simulated failure on gen ' + gen + '\\n');
  process.exit(1);
}

if (mode === 'timeout') {
  process.stdout.write('Mock agy sleeping to trigger timeout...\\n');
  setTimeout(() => {
    process.stdout.write('Done sleeping\\n');
    process.exit(0);
  }, 15000);
} else if (mode === 'failed_after_done') {
  const store = openStore(process.cwd());
  store.upsertTask({ id: 't', title: 'task', status: 'done' });
  store.close();
  process.stdout.write('private' + process.env.AGY_ENGRAM_RELAY_GEN);
  process.exitCode = 1;
} else if (mode === 'repeat') {
  const store = openStore(process.cwd());
  store.checkpoint({ focus: 'same' });
  store.close();
} else if (mode === 'stall') {
  process.stdout.write(JSON.stringify({ ok: true, gen, action: 'noop' }) + '\\n');
  process.exit(0);
} else if (mode === 'complete_slice') {
  const store = openStore(process.cwd(), { env: process.env });
  try {
    const ready = store.getReadyTasks({ includeInProgress: true });
    const slice = ready.slice(0, 2);
    for (const t of slice) {
      store.upsertTask({
        id: t.id,
        status: 'done',
        verified_by: 'mock-gen-' + gen + ' tests passed',
      });
    }
    store.checkpoint({
      focus: 'Completed generation ' + gen,
      next_action: ready.length > slice.length ? 'Continue remaining DAG tasks' : 'All tasks complete',
    });
    process.stdout.write(JSON.stringify({ ok: true, gen, completed: slice.map((t) => t.id) }) + '\\n');
  } finally {
    store.close();
  }
  process.exit(0);
}
`;
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

test('agy-relay completes multi-generation DAG tasks cleanly and writes logs/summary with zero workspace pollution', () => {
  const tempRoot = makeTempDir('agy-engram-relay-ok-');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const dataDir = path.join(tempRoot, 'data');
  const mocksDir = path.join(tempRoot, 'mocks');
  const recordFile = path.join(tempRoot, 'invocations.jsonl');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(mocksDir, { recursive: true });

  const mockBin = writeMockAgyScript(mocksDir, 'mock-complete.mjs', 'complete_slice');

  try {
    const store = openStore(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    try {
      store.addInvariant({ content: 'NEVER touch production secrets', scope: 'security' });
      store.upsertTask({ id: 't1', title: 'Implement schema', status: 'pending', priority: 10 });
      store.upsertTask({ id: 't2', title: 'Implement parser', status: 'pending', priority: 9 });
      store.upsertTask({
        id: 't3',
        title: 'Run integration suite',
        status: 'pending',
        depends_on: ['t1', 't2'],
        priority: 5,
      });
    } finally {
      store.close();
    }

    const res = runNodeScript(
      RELAY_SCRIPT,
      [
        '--workspace', workspaceDir,
        '--goal', 'Ship full feature cleanly',
        '--max-generations', '5',
        '--tasks-per-gen', '2',
        '--model', 'pro',
        '--yolo',
        '--agy-bin', mockBin,
      ],
      {
        AGY_ENGRAM_DATA_DIR: dataDir,
        MOCK_AGY_RECORD_FILE: recordFile,
      }
    );

    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(res.stdout, /COMPLETED/);

    const invocations = fs.readFileSync(recordFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(invocations.length, 2, 'Should complete 3 DAG tasks in 2 generations (2 + 1)');
    for (const inv of invocations) {
      assert.ok(inv.args.includes('--output-format'));
      assert.ok(inv.args.includes('json'));
      assert.ok(inv.args.includes('--model'));
      assert.ok(inv.args.includes('pro'));
      assert.ok(inv.args.includes('--dangerously-skip-permissions'));
    }

    const ctx = resolveWorkspaceContext(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    assert.ok(fs.existsSync(path.join(ctx.relayLogsDir, 'gen-001.log')));
    assert.ok(fs.existsSync(path.join(ctx.relayLogsDir, 'gen-002.log')));
    assert.ok(fs.existsSync(path.join(ctx.relayLogsDir, 'latest-summary.json')));
    assert.ok(fs.existsSync(path.join(ctx.relayLogsDir, 'relay-summary.json')));

    const summary = JSON.parse(fs.readFileSync(path.join(ctx.relayLogsDir, 'relay-summary.json'), 'utf8'));
    assert.equal(summary.status, 'COMPLETED');
    assert.equal(summary.exitCode, 0);
    assert.equal(summary.generations.length, 2);
    assert.deepEqual(summary.generations[0].completedTaskIds.sort(), ['t1', 't2']);
    assert.deepEqual(summary.generations[1].completedTaskIds, ['t3']);
    assert.equal(summary.taskCounts.done, 3);
    assert.equal(summary.taskCounts.pending, 0);

    // Zero workspace pollution
    assert.deepEqual(fs.readdirSync(workspaceDir), []);

    // Verify --status reflects completed run and latest summary
    const statusRes = runNodeScript(
      RELAY_SCRIPT,
      ['--workspace', workspaceDir, '--status', '--json'],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );
    assert.equal(statusRes.status, 0);
    const statusPayload = JSON.parse(statusRes.stdout);
    assert.equal(statusPayload.dbExists, true);
    assert.equal(statusPayload.dbState.taskCounts.done, 3);
    assert.equal(statusPayload.latestSummary.status, 'COMPLETED');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('agy-relay trips STALLED circuit breaker (exit 2) after consecutive zero-progress generations', () => {
  const tempRoot = makeTempDir('agy-engram-relay-stall-');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const dataDir = path.join(tempRoot, 'data');
  const mocksDir = path.join(tempRoot, 'mocks');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(mocksDir, { recursive: true });

  const mockBin = writeMockAgyScript(mocksDir, 'mock-stall.mjs', 'stall');

  try {
    const store = openStore(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    try {
      store.upsertTask({ id: 't1', title: 'Stuck task', status: 'pending' });
    } finally {
      store.close();
    }

    const res = runNodeScript(
      RELAY_SCRIPT,
      [
        '--workspace', workspaceDir,
        '--max-generations', '6',
        '--max-stall-gens', '2',
        '--agy-bin', mockBin,
      ],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );

    assert.equal(res.status, 2, `Expected exit 2 (STALLED), got ${res.status}\nstderr: ${res.stderr}`);
    const ctx = resolveWorkspaceContext(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    const summary = JSON.parse(fs.readFileSync(path.join(ctx.relayLogsDir, 'latest-summary.json'), 'utf8'));
    assert.equal(summary.status, 'STALLED');
    assert.equal(summary.exitCode, 2);
    assert.equal(summary.generations.length, 2);
    assert.equal(summary.generations[0].madeProgress, false);
    assert.equal(summary.generations[1].madeProgress, false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('failed final processes cannot report success or leak raw output into logs', t => {
  const workspace = makeTempDir('engram-final-');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const env = { AGY_ENGRAM_DATA_DIR: path.join(workspace, 'data') };
  const mock = writeMockAgyScript(workspace, 'failed.mjs', 'failed_after_done');
  const res = runNodeScript(RELAY_SCRIPT, ['--workspace', workspace, '--goal', 'test', '--agy-bin', mock], env);
  const ctx = resolveWorkspaceContext(workspace, { env });
  assert.doesNotMatch(fs.readFileSync(path.join(ctx.relayLogsDir, 'gen-001.log'), 'utf8'), /private1/);
  assert.equal(res.status, 3, res.stderr);
});

test('identical checkpoints cannot prevent Relay from stalling', t => {
  const workspace = makeTempDir('engram-repeat-');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const env = { AGY_ENGRAM_DATA_DIR: path.join(workspace, 'data') };
  const store = openStore(workspace, { env });
  store.checkpoint({ focus: 'same', tasks_upsert: [{ title: 'pending' }] });
  store.close();
  const mock = writeMockAgyScript(workspace, 'repeat.mjs', 'repeat');
  const res = runNodeScript(RELAY_SCRIPT, ['--workspace', workspace, '--max-generations', '2', '--max-stall-gens', '2', '--agy-bin', mock], env);
  assert.equal(res.status, 2, res.stderr);
});

test('agy-relay trips ERROR_LIMIT (exit 3) on consecutive process failures and generation timeout', () => {
  const tempRoot = makeTempDir('agy-engram-relay-err-');
  const wsFail = path.join(tempRoot, 'ws-fail');
  const wsTimeout = path.join(tempRoot, 'ws-timeout');
  const dataDir = path.join(tempRoot, 'data');
  const mocksDir = path.join(tempRoot, 'mocks');
  fs.mkdirSync(wsFail, { recursive: true });
  fs.mkdirSync(wsTimeout, { recursive: true });
  fs.mkdirSync(mocksDir, { recursive: true });

  const mockFailBin = writeMockAgyScript(mocksDir, 'mock-fail.mjs', 'fail');
  const mockTimeoutBin = writeMockAgyScript(mocksDir, 'mock-timeout.mjs', 'timeout');

  try {
    // Subcase A: 3 consecutive non-zero exits (with default max-stall-gens=2, must still hit ERROR_LIMIT=3)
    const storeA = openStore(wsFail, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    try {
      storeA.upsertTask({ id: 't1', title: 'Failing task', status: 'pending' });
    } finally {
      storeA.close();
    }

    const resFail = runNodeScript(
      RELAY_SCRIPT,
      [
        '--workspace', wsFail,
        '--max-generations', '6',
        '--max-stall-gens', '2',
        '--max-failures', '3',
        '--agy-bin', mockFailBin,
      ],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );

    assert.equal(resFail.status, 3, `Expected exit 3 (ERROR_LIMIT), got ${resFail.status}\nstderr: ${resFail.stderr}`);
    const ctxA = resolveWorkspaceContext(wsFail, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    const summaryA = JSON.parse(fs.readFileSync(path.join(ctxA.relayLogsDir, 'latest-summary.json'), 'utf8'));
    assert.equal(summaryA.status, 'ERROR_LIMIT');
    assert.equal(summaryA.generations.length, 3);
    assert.ok(summaryA.generations.every((g) => g.processFailed && g.exitCode === 1));

    // Subcase B: generation timeout
    const storeB = openStore(wsTimeout, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    try {
      storeB.upsertTask({ id: 't1', title: 'Hanging task', status: 'pending' });
    } finally {
      storeB.close();
    }

    const resTimeout = runNodeScript(
      RELAY_SCRIPT,
      [
        '--workspace', wsTimeout,
        '--max-generations', '3',
        '--max-failures', '1',
        '--gen-timeout-ms', '400',
        '--agy-bin', mockTimeoutBin,
      ],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );

    assert.equal(resTimeout.status, 3, `Expected exit 3 on timeout, got ${resTimeout.status}\nstderr: ${resTimeout.stderr}`);
    const ctxB = resolveWorkspaceContext(wsTimeout, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    const summaryB = JSON.parse(fs.readFileSync(path.join(ctxB.relayLogsDir, 'latest-summary.json'), 'utf8'));
    assert.equal(summaryB.status, 'ERROR_LIMIT');
    assert.equal(summaryB.generations.length, 1);
    assert.equal(summaryB.generations[0].timedOut, true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('agy-relay --dry-run and --status operate safely without spawning CLI', () => {
  const tempRoot = makeTempDir('agy-engram-relay-dry-');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(workspaceDir, { recursive: true });

  try {
    const store = openStore(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    try {
      store.addInvariant({ content: 'Keep pure ESM zero dependencies', scope: 'arch' });
      store.upsertTask({ id: 't1', title: 'Audit endpoints', status: 'pending', priority: 5 });
      store.upsertTask({ id: 't2', title: 'Write docs', status: 'pending', priority: 1 });
    } finally {
      store.close();
    }

    const dryRes = runNodeScript(
      RELAY_SCRIPT,
      [
        '--workspace', workspaceDir,
        '--tasks-per-gen', '1',
        '--model', 'pro',
        '--yolo',
        '--dry-run',
        '--json',
      ],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );
    assert.equal(dryRes.status, 0, `Dry-run failed: ${dryRes.stderr}`);
    const preview = JSON.parse(dryRes.stdout);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.targetTasks.length, 1);
    assert.equal(preview.targetTasks[0].id, 't1');
    assert.ok(preview.bootstrapPrompt.includes('Keep pure ESM zero dependencies'));
    assert.ok(preview.bootstrapPrompt.includes('Generation Stop Contract'));
    assert.ok(preview.commandPreview.includes('--dangerously-skip-permissions'));

    const ctx = resolveWorkspaceContext(workspaceDir, { env: { AGY_ENGRAM_DATA_DIR: dataDir } });
    assert.equal(fs.existsSync(ctx.relayLogsDir), false, 'Dry-run must not create relay-logs');

    const statusRes = runNodeScript(
      RELAY_SCRIPT,
      ['--workspace', workspaceDir, '--status'],
      { AGY_ENGRAM_DATA_DIR: dataDir }
    );
    assert.equal(statusRes.status, 0);
    assert.match(statusRes.stdout, /AGY Engram Relay Status/);
    assert.match(statusRes.stdout, /t1: Audit endpoints/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('install.mjs syncs all runtime plugin files cleanly, cleans stale src files, and passes --verify', () => {
  const tempRoot = makeTempDir('agy-engram-install-');
  const targetDir = path.join(tempRoot, 'plugins', 'agy-engram');

  try {
    // 1. Dry-run should not create target directory
    const dryRes = runNodeScript(INSTALL_SCRIPT, ['--target', targetDir, '--dry-run']);
    assert.equal(dryRes.status, 0, `Installer dry-run failed: ${dryRes.stderr}`);
    assert.match(dryRes.stdout, /\[INSTALL\]\[DRY-RUN\]/);
    assert.equal(fs.existsSync(targetDir), false);

    // 2. Plant a stale file to confirm cleanup on update
    fs.mkdirSync(path.join(targetDir, 'src'), { recursive: true });
    const staleFile = path.join(targetDir, 'src', 'obsolete-module.mjs');
    fs.writeFileSync(staleFile, '// stale\n', 'utf8');

    // 3. Real install into isolated temp target
    const installRes = runNodeScript(INSTALL_SCRIPT, ['--target', targetDir]);
    assert.equal(installRes.status, 0, `Installer failed: ${installRes.stderr}`);
    assert.match(installRes.stdout, /Complete/);
    assert.match(installRes.stdout, /restart the Engram MCP server/i);
    assert.doesNotMatch(installRes.stdout, /or open a new session/i);
    assert.equal(fs.existsSync(staleFile), false, 'Stale .mjs in src/ should be removed');

    const expectedFiles = [
      'package.json',
      'plugin.json',
      'assets/logo.svg',
      'hooks.json',
      'mcp_config.json',
      'rules/AGENTS.md',
      'skills/long-run-relay/SKILL.md',
      'scripts/agy-relay.mjs',
      'src/paths.mjs',
      'src/store.mjs',
      'src/capsule.mjs',
      'src/transcript.mjs',
      'src/hook-entry.mjs',
      'src/mcp-server.mjs',
    ];
    for (const rel of expectedFiles) {
      assert.ok(fs.existsSync(path.join(targetDir, rel)), `Installed plugin missing ${rel}`);
    }
    const installedManifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
    assert.equal(installedManifest.logo, 'assets/logo.svg');
    // Tests and docs must NOT be copied to installed plugin dir
    assert.equal(fs.existsSync(path.join(targetDir, 'tests')), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'docs')), false);

    // 4. Verify installed directory passes --verify
    const verifyRes = runNodeScript(INSTALL_SCRIPT, ['--target', targetDir, '--verify']);
    assert.equal(verifyRes.status, 0, `Installer verify failed: ${verifyRes.stderr}`);
    assert.match(verifyRes.stdout, /Verified OK/);

    // 5. Verify installed relay script runs --help cleanly from installed location
    const helpOut = execFileSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(targetDir, 'scripts', 'agy-relay.mjs'), '--help'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.match(helpOut, /AGY Engram Fresh-Context CLI Relay/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
