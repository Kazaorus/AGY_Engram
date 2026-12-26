#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildRecoveryCapsule, probeGitState } from '../src/capsule.mjs';
import { atomicWriteJson, resolveWorkspaceContext } from '../src/paths.mjs';
import { openStore, redactSensitive, storeExists } from '../src/store.mjs';

export const EXIT_CODES = Object.freeze({
  COMPLETED: 0,
  USAGE_ERROR: 1,
  STALLED: 2,
  ERROR_LIMIT: 3,
  MAX_GENERATIONS: 4,
});

const DEFAULTS = Object.freeze({
  maxGenerations: 12,
  tasksPerGen: 2,
  genTimeoutMin: 25,
  maxStallGens: 2,
  maxFailures: 3,
});

function printHelp(stream = process.stdout) {
  stream.write(
`AGY Engram Fresh-Context CLI Relay

Usage:
  node scripts/agy-relay.mjs [options]

Options:
  --workspace <path>        Target workspace directory (default: cwd)
  --goal <text>             Override the saved goal for this run (previews never persist it)
  --goal-file <path>        Read initial goal text from a UTF-8 file
  --max-generations <n>     Maximum relay generations (default: ${DEFAULTS.maxGenerations})
  --tasks-per-gen <n>       Ready tasks sliced per generation (default: ${DEFAULTS.tasksPerGen})
  --gen-timeout-min <n>     Hard timeout per generation in minutes (default: ${DEFAULTS.genTimeoutMin})
  --gen-timeout-ms <n>      Hard timeout per generation in milliseconds (overrides --gen-timeout-min)
  --max-stall-gens <n>      Consecutive zero-progress generations before STALLED (default: ${DEFAULTS.maxStallGens})
  --max-failures <n>        Consecutive failed/timed-out generations before ERROR_LIMIT (default: ${DEFAULTS.maxFailures})
  --model <name>            Model passed to agy via --model
  --yolo                    Pass --dangerously-skip-permissions to agy
  --agy-bin <path>          Explicit path to agy binary or Node script (env: AGY_BIN)
  --dry-run                 Preview command, task slice, and bootstrap prompt without spawning agy
  --status                  Display current SQLite state and latest relay summary, then exit
  --json                    Emit machine-readable JSON for --status or --dry-run
  -h, --help                Show this help text

Exit codes:
  0  COMPLETED        All tasks done/archived (or --dry-run / --status / --help succeeded)
  1  USAGE_ERROR      Invalid CLI arguments or missing goal/tasks
  2  STALLED          Consecutive stall limit reached or all remaining tasks blocked
  3  ERROR_LIMIT      Failure/timeout limit reached or final generation exited unsuccessfully
  4  MAX_GENERATIONS  Reached --max-generations with unfinished tasks remaining
`
  );
}

function parsePositiveInt(flag, raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`${flag} must be a positive integer (received: ${raw})`);
  }
  return num;
}

function parsePositiveNumber(flag, raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${flag} must be a positive number (received: ${raw})`);
  }
  return num;
}

export function parseCliArgs(argv) {
  const opts = {
    workspace: process.cwd(),
    goal: null,
    goalFile: null,
    maxGenerations: DEFAULTS.maxGenerations,
    tasksPerGen: DEFAULTS.tasksPerGen,
    genTimeoutMin: DEFAULTS.genTimeoutMin,
    genTimeoutMs: null,
    maxStallGens: DEFAULTS.maxStallGens,
    maxFailures: DEFAULTS.maxFailures,
    model: null,
    yolo: false,
    agyBin: null,
    dryRun: false,
    status: false,
    json: false,
    help: false,
  };

  const requireValue = (i, flag) => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--workspace':
        opts.workspace = path.resolve(requireValue(i, arg));
        i += 1;
        break;
      case '--goal':
        opts.goal = requireValue(i, arg);
        i += 1;
        break;
      case '--goal-file':
        opts.goalFile = path.resolve(requireValue(i, arg));
        i += 1;
        break;
      case '--max-generations':
        opts.maxGenerations = parsePositiveInt(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--tasks-per-gen':
        opts.tasksPerGen = parsePositiveInt(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--gen-timeout-min':
        opts.genTimeoutMin = parsePositiveNumber(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--gen-timeout-ms':
        opts.genTimeoutMs = parsePositiveInt(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--max-stall-gens':
        opts.maxStallGens = parsePositiveInt(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--max-failures':
        opts.maxFailures = parsePositiveInt(arg, requireValue(i, arg));
        i += 1;
        break;
      case '--model':
        opts.model = requireValue(i, arg).trim() || null;
        i += 1;
        break;
      case '--yolo':
        opts.yolo = true;
        break;
      case '--agy-bin':
        opts.agyBin = requireValue(i, arg).trim() || null;
        i += 1;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--status':
        opts.status = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  opts.resolvedTimeoutMs = opts.genTimeoutMs ?? Math.max(100, Math.round(opts.genTimeoutMin * 60_000));
  return opts;
}

function isFileExecutableCandidate(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveAgyBinary(explicitBin = null, env = process.env) {
  const requested = (explicitBin || env.AGY_BIN || 'agy').trim();
  const isWindows = process.platform === 'win32';

  if (/\.(mjs|cjs|js)$/i.test(requested)) {
    const absScript = path.resolve(requested);
    return {
      requested,
      resolvedPath: absScript,
      found: isFileExecutableCandidate(absScript),
      command: process.execPath,
      prefixArgs: [absScript],
      useShell: false,
    };
  }

  const winExts = ['.exe', '.cmd', '.bat', '.com'];
  const tryWithExts = (basePath) => {
    if (isFileExecutableCandidate(basePath)) {
      return basePath;
    }
    if (isWindows && !path.extname(basePath)) {
      for (const ext of winExts) {
        const candidate = `${basePath}${ext}`;
        if (isFileExecutableCandidate(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  };

  if (requested.includes('/') || requested.includes('\\')) {
    const absPath = path.resolve(requested);
    const matched = tryWithExts(absPath);
    const useShell = isWindows && matched ? /\.(cmd|bat)$/i.test(matched) : false;
    return {
      requested,
      resolvedPath: matched || absPath,
      found: Boolean(matched),
      command: matched || absPath,
      prefixArgs: [],
      useShell,
    };
  }

  const pathEnv = env.PATH || env.Path || '';
  const searchDirs = pathEnv.split(path.delimiter).filter(Boolean);
  if (isWindows) {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    searchDirs.push(
      path.join(localAppData, 'Programs', 'antigravity', 'bin'),
      path.join(localAppData, 'Antigravity', 'bin'),
      path.join(os.homedir(), '.local', 'bin')
    );
  } else {
    searchDirs.push(
      path.join(os.homedir(), '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/Applications/Antigravity.app/Contents/Resources/app/bin'
    );
  }

  for (const dir of searchDirs) {
    const matched = tryWithExts(path.join(dir, requested));
    if (matched) {
      const useShell = isWindows && /\.(cmd|bat)$/i.test(matched);
      return {
        requested,
        resolvedPath: matched,
        found: true,
        command: matched,
        prefixArgs: [],
        useShell,
      };
    }
  }

  return {
    requested,
    resolvedPath: null,
    found: false,
    command: requested,
    prefixArgs: [],
    useShell: false,
  };
}

function runGitSafe(workspaceRoot, args, timeoutMs = 2000) {
  try {
    return execFileSync('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function summarizeTaskCounts(allTasks, readyTasks) {
  const counts = {
    total: allTasks.length,
    pending: 0,
    in_progress: 0,
    done: 0,
    blocked: 0,
    archived: 0,
    ready: readyTasks.length,
  };
  for (const t of allTasks) {
    if (Object.prototype.hasOwnProperty.call(counts, t.status)) {
      counts[t.status] += 1;
    }
  }
  return counts;
}

function captureStateFingerprint(workspacePath, options = {}) {
  const store = openStore(workspacePath, {
    env: options.env,
    preview: options.preview,
    persistPointer: !options.preview,
    registerWorkspace: options.registerWorkspace !== false,
  });
  try {
    const meta = store.getAllMeta();
    const allTasks = store.listTasks({ includeArchived: true, limit: -1 });
    const readyTasks = store.getReadyTasks({ includeInProgress: true });
    const latestCompaction = store.getLatestCompactionEvent();
    const taskMap = {};
    for (const t of allTasks) {
      taskMap[t.id] = {
        status: t.status,
        updated_at: t.updated_at,
        verified_by: t.verified_by || null,
      };
    }

    const gitInfo = probeGitState(store.context.rawRoot);
    const gitHeadFull = gitInfo.isGitRepo
      ? runGitSafe(store.context.rawRoot, ['rev-parse', 'HEAD'])
      : null;
    const gitDiffStat = gitInfo.isGitRepo
      ? (runGitSafe(store.context.rawRoot, ['diff', '--stat']) || '')
      : '';

    return {
      context: store.context,
      meta,
      allTasks,
      readyTasks,
      taskCounts: summarizeTaskCounts(allTasks, readyTasks),
      taskMap,
      checkpointContent: JSON.stringify([
        meta.active_focus, meta.next_action,
        store.listInvariants({ limit: -1 }).map(i => [i.scope, i.content, i.pinned]),
        store.listFailures({ limit: -1 }).map(f => [f.approach, f.why_failed, f.do_not_retry_unless]),
        store.listDecisions({ limit: -1 }).map(d => [d.decision, d.rationale, d.affected_files]),
      ]),
      latestCompactionId: latestCompaction?.id ?? 0,
      latestCompactionEpoch: latestCompaction?.epoch ?? 0,
      git: {
        ...gitInfo,
        headFull: gitHeadFull,
        diffStat: gitDiffStat,
      },
    };
  } finally {
    store.close();
  }
}

function compareFingerprints(before, after) {
  const completedTaskIds = [];
  let taskStatusChanged = false;

  for (const [id, afterState] of Object.entries(after.taskMap)) {
    const beforeState = before.taskMap[id];
    if (!beforeState) {
      taskStatusChanged = true;
      if (afterState.status === 'done' || afterState.status === 'archived') {
        completedTaskIds.push(id);
      }
      continue;
    }
    if (
      beforeState.status !== afterState.status ||
      beforeState.verified_by !== afterState.verified_by
    ) {
      taskStatusChanged = true;
    }
    const wasDone = beforeState.status === 'done' || beforeState.status === 'archived';
    const isDone = afterState.status === 'done' || afterState.status === 'archived';
    if (!wasDone && isDone) {
      completedTaskIds.push(id);
    }
  }

  const checkpointUpdated = after.checkpointContent !== before.checkpointContent;
  const gitCommitted = Boolean(
    after.git.headFull && after.git.headFull !== before.git.headFull
  );
  const compactionTriggered = after.latestCompactionId > before.latestCompactionId;

  return {
    madeProgress: taskStatusChanged || checkpointUpdated || gitCommitted,
    taskStatusChanged,
    completedTaskIds,
    checkpointUpdated,
    gitCommitted,
    compactionTriggered,
  };
}

export function buildGenerationPrompt({
  capsule,
  targetTasks = [],
  generation = 1,
  maxGenerations = 12,
  goal = '',
}) {
  const lines = [
    `# AGY Engram Fresh-Context Relay — Generation ${generation}/${maxGenerations}`,
    '',
    'You are executing a single clean-context relay generation for this workspace.',
    'Treat the Ground-Truth Recovery Capsule below as authoritative external memory.',
    '',
    capsule,
    '',
    '## Target Slice for This Generation',
  ];

  if (targetTasks.length > 0) {
    for (const task of targetTasks) {
      const notesPart = task.notes ? ` | notes: ${task.notes}` : '';
      lines.push(`- [${task.status}] ${task.id}: ${task.title}${notesPart}`);
    }
  } else if (goal) {
    lines.push(`- No concrete tasks exist in SQLite yet. Decompose and start executing the goal: ${goal}`);
  } else {
    lines.push('- Inspect active state and advance the next highest-priority ready work.');
  }

  lines.push(
    '',
    '## Generation Stop Contract (Mandatory)',
    '1. Complete ONLY the target task slice above (or create the initial task DAG and finish the first slice if no tasks existed).',
    '2. Verify your changes with the relevant automated tests/checks.',
    '3. Update task status (`done` with `verified_by`, or `blocked` with clear notes) via `engram_task`, and persist updated focus, next_action, failures, and decisions via `engram_checkpoint`.',
    '4. STOP immediately after checkpointing this slice so the relay orchestrator can launch the next generation with a clean 0-token context.'
  );

  return lines.join('\n');
}

function buildAgyArgs(bootstrapPrompt, options) {
  const args = ['-p', bootstrapPrompt, '--output-format', 'json'];
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.yolo) {
    args.push('--dangerously-skip-permissions');
  }
  return args;
}

function killProcessTree(child) {
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore if already exited
  }

  const forceTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore
    }
    if (process.platform === 'win32' && child.pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.unref();
      } catch {
        // Ignore taskkill errors
      }
    }
  }, 1500);
  forceTimer.unref();
}

function spawnGeneration({
  binaryInfo,
  agyArgs,
  workspaceRoot,
  dataRoot,
  generation,
  logFile,
  timeoutMs,
  targetTaskIds,
  env = process.env,
}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logStream = fs.createWriteStream(logFile, { flags: 'w', encoding: 'utf8' });

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  logStream.write(
    `[RELAY] Generation ${generation} started at ${startedAt}\n` +
    `[RELAY] Workspace: ${workspaceRoot}\n` +
    `[RELAY] Command: ${binaryInfo.command} ${[...binaryInfo.prefixArgs, ...agyArgs.slice(0, 1), '<bootstrapPrompt>', ...agyArgs.slice(2)].join(' ')}\n` +
    `[RELAY] Target tasks: ${targetTaskIds.length ? targetTaskIds.join(', ') : '(initial goal decomposition)'}\n` +
    `[RELAY] Timeout: ${timeoutMs}ms\n` +
    '------------------------------------------------------------------------\n'
  );

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let exitCode = null;
    let signal = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      const finishedAt = new Date().toISOString();
      const durationMs = Date.now() - startMs;
      logStream.write(
        '\n------------------------------------------------------------------------\n' +
        `[RELAY] Generation ${generation} finished at ${finishedAt} (duration=${durationMs}ms, exitCode=${exitCode}, signal=${signal}, timedOut=${timedOut}, spawnError=${spawnError || 'none'})\n`
      );
      logStream.end(() => {
        resolve({
          startedAt,
          finishedAt,
          durationMs,
          exitCode,
          signal,
          timedOut,
          spawnError,
        });
      });
    };

    const childEnv = {
      ...env,
      AGY_ENGRAM_DATA_DIR: dataRoot,
      AGY_ENGRAM_RELAY_GEN: String(generation),
    };

    let child;
    try {
      child = spawn(binaryInfo.command, [...binaryInfo.prefixArgs, ...agyArgs], {
        cwd: workspaceRoot,
        env: childEnv,
        shell: binaryInfo.useShell,
        windowsHide: true,
        // Tool output may contain credentials and private conversation history.
        stdio: 'ignore',
      });
    } catch (err) {
      spawnError = err?.message || String(err);
      exitCode = -1;
      logStream.write(`[RELAY][ERROR] Failed to spawn agy binary: ${spawnError}\n`);
      finish();
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      logStream.write(`\n[RELAY][TIMEOUT] Generation ${generation} exceeded ${timeoutMs}ms; terminating process.\n`);
      killProcessTree(child);
    }, timeoutMs);
    timer.unref();

    child.on('error', (err) => {
      clearTimeout(timer);
      spawnError = err?.message || String(err);
      exitCode = -1;
      logStream.write(`[RELAY][ERROR] Spawn error: ${spawnError}\n`);
      finish();
    });

    child.on('close', (code, sig) => {
      clearTimeout(timer);
      exitCode = code;
      signal = sig;
      finish();
    });
  });
}

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // Ignore malformed summary file
  }
  return null;
}

export function getRelayStatus(workspacePath, options = {}) {
  const env = options.env || process.env;
  const context = resolveWorkspaceContext(workspacePath, { env });
  const hasDb = storeExists(workspacePath, { env });
  const latestSummaryPath = path.join(context.relayLogsDir, 'latest-summary.json');
  const latestSummary = readJsonSafe(latestSummaryPath);

  let dbState = null;
  if (hasDb) {
    const store = openStore(workspacePath, { env, registerWorkspace: false });
    try {
      const meta = store.getAllMeta();
      const allTasks = store.listTasks({ includeArchived: true, limit: -1 });
      const readyTasks = store.getReadyTasks({ includeInProgress: true });
      const latestCompaction = store.getLatestCompactionEvent();
      dbState = {
        initialGoal: meta.initial_goal || null,
        activeFocus: meta.active_focus || null,
        nextAction: meta.next_action || null,
        autonomousMode: meta.autonomous_mode === 'true',
        lastCheckpointAt: meta.last_checkpoint_at || null,
        latestCompactionEpoch: latestCompaction?.epoch ?? 0,
        taskCounts: summarizeTaskCounts(allTasks, readyTasks),
        readyTasks: readyTasks.slice(0, 10).map((t) => ({
          id: t.id,
          status: t.status,
          priority: t.priority,
          title: t.title,
        })),
      };
    } finally {
      store.close();
    }
  }

  return {
    workspaceId: context.workspaceId,
    workspaceRoot: context.canonicalRoot,
    dataRoot: context.dataRoot,
    dbPath: context.dbPath,
    dbExists: hasDb,
    relayLogsDir: context.relayLogsDir,
    dbState,
    latestSummary,
  };
}

function formatStatusText(statusObj) {
  const lines = [
    '=== AGY Engram Relay Status ===',
    `Workspace: ${statusObj.workspaceRoot} (${statusObj.workspaceId})`,
    `Data Root: ${statusObj.dataRoot}`,
    `SQLite DB: ${statusObj.dbExists ? 'present' : 'not initialized'} (${statusObj.dbPath})`,
  ];

  if (statusObj.dbState) {
    const s = statusObj.dbState;
    const c = s.taskCounts;
    lines.push(
      `Autonomous Mode: ${s.autonomousMode}`,
      `Initial Goal: ${s.initialGoal || '(none)'}`,
      `Active Focus: ${s.activeFocus || '(none)'}`,
      `Next Action: ${s.nextAction || '(none)'}`,
      `Last Checkpoint: ${s.lastCheckpointAt || '(none)'}`,
      `Compaction Epoch: ${s.latestCompactionEpoch}`,
      `Tasks: total=${c.total} (ready=${c.ready}, in_progress=${c.in_progress}, pending=${c.pending}, done=${c.done}, blocked=${c.blocked}, archived=${c.archived})`
    );
    if (s.readyTasks.length > 0) {
      lines.push('Next Ready Tasks:');
      for (const t of s.readyTasks) {
        lines.push(`  - [${t.status}] ${t.id}: ${t.title}`);
      }
    }
  }

  if (statusObj.latestSummary) {
    const sum = statusObj.latestSummary;
    lines.push(
      'Latest Relay Run:',
      `  Status: ${sum.status} (exit=${sum.exitCode ?? 'n/a'})`,
      `  Reason: ${sum.reason || '(none)'}`,
      `  Generations: ${Array.isArray(sum.generations) ? sum.generations.length : 0}`,
      `  Updated At: ${sum.updatedAt || '(n/a)'}`
    );
  } else {
    lines.push('Latest Relay Run: (none recorded)');
  }

  return `${lines.join('\n')}\n`;
}

function writeSummaries(relayLogsDir, summary, isFinal = false) {
  fs.mkdirSync(relayLogsDir, { recursive: true });
  summary.updatedAt = new Date().toISOString();
  if (isFinal) {
    summary.finishedAt = summary.updatedAt;
  }
  atomicWriteJson(path.join(relayLogsDir, 'latest-summary.json'), summary);
  if (isFinal) {
    atomicWriteJson(path.join(relayLogsDir, 'relay-summary.json'), summary);
  }
}

export async function runRelay(options, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = options.env || process.env;

  if (options.help) {
    printHelp(stdout);
    return { exitCode: EXIT_CODES.COMPLETED, status: 'HELP' };
  }

  if (options.status) {
    const statusObj = getRelayStatus(options.workspace, { env });
    if (options.json) {
      stdout.write(`${JSON.stringify(statusObj, null, 2)}\n`);
    } else {
      stdout.write(formatStatusText(statusObj));
    }
    return { exitCode: EXIT_CODES.COMPLETED, status: 'STATUS', statusObj };
  }

  let resolvedGoal = options.goal ? options.goal.trim() : '';
  if (!resolvedGoal && options.goalFile) {
    if (!fs.existsSync(options.goalFile)) {
      stderr.write(`Error: --goal-file not found: ${options.goalFile}\n`);
      return { exitCode: EXIT_CODES.USAGE_ERROR, status: 'USAGE_ERROR' };
    }
    resolvedGoal = fs.readFileSync(options.goalFile, 'utf8').trim();
  }

  const binaryInfo = resolveAgyBinary(options.agyBin, env);
  const initialFp = captureStateFingerprint(options.workspace, { env, preview: options.dryRun });
  const context = initialFp.context;
  resolvedGoal = redactSensitive(resolvedGoal || initialFp.meta.initial_goal || '');

  const summary = {
    status: 'RUNNING',
    reason: '',
    exitCode: null,
    workspaceId: context.workspaceId,
    workspaceRoot: context.canonicalRoot,
    dataRoot: context.dataRoot,
    goal: resolvedGoal || null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    config: {
      maxGenerations: options.maxGenerations,
      tasksPerGen: options.tasksPerGen,
      genTimeoutMs: options.resolvedTimeoutMs,
      maxStallGens: options.maxStallGens,
      maxFailures: options.maxFailures,
      model: options.model,
      yolo: options.yolo,
      agyBin: binaryInfo.resolvedPath || binaryInfo.requested,
    },
    taskCounts: initialFp.taskCounts,
    generations: [],
  };

  const isAllComplete = (counts) =>
    counts.total > 0 && counts.pending === 0 && counts.in_progress === 0 && counts.blocked === 0;

  // Check if everything is already done before starting generation 1
  if (isAllComplete(initialFp.taskCounts)) {
    summary.status = 'COMPLETED';
    summary.reason = 'All workspace tasks are already done or archived.';
    summary.exitCode = EXIT_CODES.COMPLETED;
    if (!options.dryRun) {
      writeSummaries(context.relayLogsDir, summary, true);
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      stdout.write(`[RELAY] COMPLETED: ${summary.reason}\n`);
    }
    return { exitCode: EXIT_CODES.COMPLETED, status: 'COMPLETED', summary };
  }

  if (initialFp.taskCounts.total === 0 && !resolvedGoal) {
    stderr.write('Error: Workspace has no tasks and no --goal / --goal-file was provided.\n');
    return { exitCode: EXIT_CODES.USAGE_ERROR, status: 'USAGE_ERROR' };
  }

  if (initialFp.taskCounts.total > 0 && initialFp.readyTasks.length === 0) {
    summary.status = 'STALLED';
    summary.reason = 'No ready tasks available; remaining unfinished tasks are blocked or have unsatisfied dependencies.';
    summary.exitCode = EXIT_CODES.STALLED;
    if (!options.dryRun) {
      writeSummaries(context.relayLogsDir, summary, true);
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      stdout.write(`[RELAY] STALLED: ${summary.reason}\n`);
    }
    return { exitCode: EXIT_CODES.STALLED, status: 'STALLED', summary };
  }

  // Dry-run mode: build and print generation 1 preview without spawning agy
  if (options.dryRun) {
    const targetTasks = initialFp.readyTasks.slice(0, options.tasksPerGen);
    const previewStore = openStore(options.workspace, { env, preview: true, persistPointer: false });
    let capsule;
    try {
      capsule = buildRecoveryCapsule(previewStore, { includeGit: true, goal: resolvedGoal });
    } finally {
      previewStore.close();
    }
    const prompt = buildGenerationPrompt({
      capsule,
      targetTasks,
      generation: 1,
      maxGenerations: options.maxGenerations,
      goal: resolvedGoal,
    });
    const agyArgs = buildAgyArgs(prompt, options);
    const preview = {
      dryRun: true,
      workspaceId: context.workspaceId,
      workspaceRoot: context.canonicalRoot,
      dataRoot: context.dataRoot,
      agyBinary: {
        requested: binaryInfo.requested,
        resolvedPath: binaryInfo.resolvedPath,
        found: binaryInfo.found,
      },
      commandPreview: [
        binaryInfo.command,
        ...binaryInfo.prefixArgs,
        '-p',
        '<bootstrapPrompt>',
        ...agyArgs.slice(2),
      ],
      targetTasks: targetTasks.map((t) => ({ id: t.id, status: t.status, title: t.title })),
      promptLength: prompt.length,
      bootstrapPrompt: prompt,
    };

    if (options.json) {
      stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    } else {
      stdout.write(
        '=== AGY Engram Relay Dry-Run Preview ===\n' +
        `Workspace: ${preview.workspaceRoot} (${preview.workspaceId})\n` +
        `AGY Binary: ${preview.agyBinary.resolvedPath || preview.agyBinary.requested} (found=${preview.agyBinary.found})\n` +
        `Command: ${preview.commandPreview.join(' ')}\n` +
        `Target Tasks (${preview.targetTasks.length}): ${preview.targetTasks.map((t) => `${t.id}:${t.title}`).join(' | ') || '(initial goal)'}\n` +
        `Prompt Length: ${preview.promptLength} chars\n` +
        '--- Bootstrap Prompt ---\n' +
        `${preview.bootstrapPrompt}\n`
      );
    }
    return { exitCode: EXIT_CODES.COMPLETED, status: 'DRY_RUN', preview };
  }

  if (resolvedGoal && resolvedGoal !== initialFp.meta.initial_goal) {
    const store = openStore(options.workspace, { env, registerWorkspace: false });
    try {
      store.setMeta('initial_goal', resolvedGoal);
    } finally {
      store.close();
    }
  }

  let consecutiveStalls = 0;
  let consecutiveFailures = 0;
  let currentFp = initialFp;

  for (let gen = 1; gen <= options.maxGenerations; gen += 1) {
    if (isAllComplete(currentFp.taskCounts)) {
      summary.status = 'COMPLETED';
      summary.reason = 'All workspace tasks are done or archived.';
      summary.exitCode = EXIT_CODES.COMPLETED;
      writeSummaries(context.relayLogsDir, summary, true);
      stdout.write(`[RELAY] COMPLETED after ${gen - 1} generation(s).\n`);
      return { exitCode: EXIT_CODES.COMPLETED, status: 'COMPLETED', summary };
    }

    if (currentFp.taskCounts.total > 0 && currentFp.readyTasks.length === 0) {
      summary.status = 'STALLED';
      summary.reason = 'No ready tasks remain; unfinished tasks are blocked or have unsatisfied dependencies.';
      summary.exitCode = EXIT_CODES.STALLED;
      writeSummaries(context.relayLogsDir, summary, true);
      stdout.write(`[RELAY] STALLED before generation ${gen}: ${summary.reason}\n`);
      return { exitCode: EXIT_CODES.STALLED, status: 'STALLED', summary };
    }

    const targetTasks = currentFp.readyTasks.slice(0, options.tasksPerGen);
    const capsuleStore = openStore(options.workspace, { env, registerWorkspace: false });
    let capsule;
    try {
      capsule = buildRecoveryCapsule(capsuleStore, { includeGit: true });
    } finally {
      capsuleStore.close();
    }

    const bootstrapPrompt = buildGenerationPrompt({
      capsule,
      targetTasks,
      generation: gen,
      maxGenerations: options.maxGenerations,
      goal: resolvedGoal,
    });
    const agyArgs = buildAgyArgs(bootstrapPrompt, options);
    const logFile = path.join(context.relayLogsDir, `gen-${String(gen).padStart(3, '0')}.log`);

    stdout.write(
      `[RELAY] Starting generation ${gen}/${options.maxGenerations} ` +
      `(targets: ${targetTasks.map((t) => t.id).join(', ') || 'initial-goal'})\n`
    );

    const execResult = await spawnGeneration({
      binaryInfo,
      agyArgs,
      workspaceRoot: context.rawRoot,
      dataRoot: context.dataRoot,
      generation: gen,
      logFile,
      timeoutMs: options.resolvedTimeoutMs,
      targetTaskIds: targetTasks.map((t) => t.id),
      env,
    });

    const afterFp = captureStateFingerprint(options.workspace, { env });
    const diff = compareFingerprints(currentFp, afterFp);
    const processFailed = Boolean(
      execResult.spawnError || execResult.timedOut || execResult.exitCode !== 0
    );

    const genRecord = {
      generation: gen,
      startedAt: execResult.startedAt,
      finishedAt: execResult.finishedAt,
      durationMs: execResult.durationMs,
      targetTaskIds: targetTasks.map((t) => t.id),
      completedTaskIds: diff.completedTaskIds,
      exitCode: execResult.exitCode,
      signal: execResult.signal,
      timedOut: execResult.timedOut,
      spawnError: execResult.spawnError,
      processFailed,
      madeProgress: diff.madeProgress,
      taskStatusChanged: diff.taskStatusChanged,
      checkpointUpdated: diff.checkpointUpdated,
      gitCommitted: diff.gitCommitted,
      gitHeadBefore: currentFp.git.head,
      gitHeadAfter: afterFp.git.head,
      gitDiffStat: afterFp.git.diffStat,
      compactionTriggered: diff.compactionTriggered,
      logFile,
    };

    summary.generations.push(genRecord);
    summary.taskCounts = afterFp.taskCounts;
    currentFp = afterFp;

    writeSummaries(context.relayLogsDir, summary, false);

    // A failed generation may have marked its last task done before verification.
    if (processFailed && isAllComplete(currentFp.taskCounts)) {
      summary.status = 'ERROR_LIMIT';
      summary.reason = 'Final generation failed after marking all tasks complete. Verify before resuming.';
      summary.exitCode = EXIT_CODES.ERROR_LIMIT;
      writeSummaries(context.relayLogsDir, summary, true);
      stderr.write(`[RELAY] ERROR_LIMIT: ${summary.reason}\n`);
      return { exitCode: summary.exitCode, status: summary.status, summary };
    }
    if (isAllComplete(currentFp.taskCounts)) {
      summary.status = 'COMPLETED';
      summary.reason = `All tasks completed in ${gen} generation(s).`;
      summary.exitCode = EXIT_CODES.COMPLETED;
      writeSummaries(context.relayLogsDir, summary, true);
      stdout.write(`[RELAY] COMPLETED: ${summary.reason}\n`);
      return { exitCode: EXIT_CODES.COMPLETED, status: 'COMPLETED', summary };
    }

    if (processFailed) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= options.maxFailures) {
        summary.status = 'ERROR_LIMIT';
        summary.reason = `Reached ${consecutiveFailures} consecutive failed/timed-out generations (limit: ${options.maxFailures}).`;
        summary.exitCode = EXIT_CODES.ERROR_LIMIT;
        writeSummaries(context.relayLogsDir, summary, true);
        stderr.write(`[RELAY] ERROR_LIMIT: ${summary.reason}\n`);
        return { exitCode: EXIT_CODES.ERROR_LIMIT, status: 'ERROR_LIMIT', summary };
      }
    } else {
      consecutiveFailures = 0;
      if (diff.madeProgress) {
        consecutiveStalls = 0;
      } else {
        consecutiveStalls += 1;
        if (consecutiveStalls >= options.maxStallGens) {
          summary.status = 'STALLED';
          summary.reason = `Reached ${consecutiveStalls} consecutive zero-progress generations (limit: ${options.maxStallGens}).`;
          summary.exitCode = EXIT_CODES.STALLED;
          writeSummaries(context.relayLogsDir, summary, true);
          stderr.write(`[RELAY] STALLED: ${summary.reason}\n`);
          return { exitCode: EXIT_CODES.STALLED, status: 'STALLED', summary };
        }
      }
    }
  }

  summary.status = 'MAX_GENERATIONS';
  summary.reason = `Reached max generations (${options.maxGenerations}) with unfinished tasks remaining.`;
  summary.exitCode = EXIT_CODES.MAX_GENERATIONS;
  writeSummaries(context.relayLogsDir, summary, true);
  stdout.write(`[RELAY] MAX_GENERATIONS: ${summary.reason}\n`);
  return { exitCode: EXIT_CODES.MAX_GENERATIONS, status: 'MAX_GENERATIONS', summary };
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
  (async () => {
    let opts;
    try {
      opts = parseCliArgs(process.argv.slice(2));
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\nRun with --help for usage.\n`);
      process.exit(EXIT_CODES.USAGE_ERROR);
      return;
    }

    const result = await runRelay(opts);
    process.exit(result.exitCode);
  })().catch((err) => {
    process.stderr.write(`Fatal relay error: ${err?.stack || err}\n`);
    process.exit(EXIT_CODES.USAGE_ERROR);
  });
}
