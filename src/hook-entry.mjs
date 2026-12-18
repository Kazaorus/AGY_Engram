import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildColdStartSummary, buildRecoveryCapsule, probeGitState } from './capsule.mjs';
import {
  canonicalizePath,
  loadConfig,
  resolveWorkspaceContext,
  updateRegistry,
} from './paths.mjs';
import { openStore, storeExists } from './store.mjs';
import { createDefaultCursor, normalizeCursor, scanTranscriptIncremental } from './transcript.mjs';

const CODE_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'mcp_agy-fast_fast_apply_edits',
]);

const REDIRECT_OR_WRITE_RE = /(?<!-)>>?|\b(?:Out-File|Set-Content|Add-Content|Tee-Object|Remove-Item|Move-Item|Copy-Item|New-Item|Clear-Content|Rename-Item|Set-ItemProperty)\b|\b(?:rm|rmdir|del|erase|rd|mv|move|ren|rename|cp|copy|xcopy|robocopy|mkdir|md|touch|chmod|chown|tee)\s|\bsed\s+-i\b|\bperl\s+-i\b|\bgit\s+(?:add|commit|push|pull|fetch|merge|rebase|cherry-pick|reset|checkout|switch|restore|clean|stash|apply|am|rm|mv|init|clone|config\s+--)\b|\bgit\s+branch\s+-[dDmM]\b|\bgit\s+tag\s+-[ad]\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|rm|update|upgrade|publish|init|ci)\b|\bpip(?:3)?\s+(?:install|uninstall)\b/i;

const READ_ONLY_SEGMENT_PATTERNS = [
  /^git\s+(?:status|diff|log|show|rev-parse|ls-files|describe|shortlog|blame|grep|cat-file|check-ignore)(?:\s|$)/i,
  /^git\s+branch(?:\s+(?!.*(?:-[dDmM]\b|--delete\b|--move\b|--copy\b)).*)?$/i,
  /^(?:Get-Content|gc|cat|type|Select-String|sls|findstr|grep|rg|Test-Path|Get-ChildItem|gci|ls|dir|Get-Item|gi|Get-Location|gl|pwd|Select-Object|select|Measure-Object|measure|Sort-Object|sort|Where-Object|where|Format-Table|ft|Format-List|fl|head|tail|wc|which|where\.exe|echo|Write-Output)(?:\s|$)/i,
  /^node\s+(?:(?:--?[a-zA-Z0-9_-]+(?:=[^\s]+)?)\s+)*(?:--test|--version|-v)(?:\s|$)/i,
  /^(?:pytest|npm\s+test|vitest\s+run|cargo\s+test|go\s+test)(?:\s|$)/i,
  /^python(?:3)?\s+-m\s+(?:pytest|unittest)(?:\s|$)/i,
  /^jest(?:\s+(?!.*(?:-u\b|--updateSnapshot\b)).*)?$/i,
];

const TEST_OR_COMMIT_CMD_RE = /\bgit\s+commit\b|--test\b|\bpytest\b|\bnpm\s+test\b|\bvitest\b|\bjest\b|\bcargo\s+test\b|\bgo\s+test\b/i;

function makeInjectSteps(text) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: String(text),
        },
      },
    ],
  };
}

export function resolveWorkspaceFromPayload(payload) {
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    return payload.cwd.trim();
  }
  if (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) {
    return String(payload.workspacePaths[0]).trim();
  }
  return process.cwd();
}

export function resolveCursorPath(payload, context) {
  if (typeof payload?.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()) {
    return path.join(payload.artifactDirectoryPath.trim(), 'scratch', '.engram_cursor.json');
  }
  const convId = String(payload?.conversationId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(context.cursorsDir, `${convId}.json`);
}

export function loadCursor(cursorPath, conversationId, config) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    return normalizeCursor(parsed, conversationId, config);
  } catch {
    // Missing or corrupted cursor resets safely
  }
  return createDefaultCursor(conversationId, config);
}

export function saveCursor(cursorPath, cursor) {
  const serialized = JSON.stringify(cursor);
  try {
    fs.writeFileSync(cursorPath, serialized, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
        fs.writeFileSync(cursorPath, serialized, 'utf8');
      } catch {
        // Fail-open on cursor write error
      }
    }
  }
}

export function extractToolTargetPaths(toolName, toolArgs, baseCwd) {
  const args = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};
  const results = [];

  if (toolName === 'edit_file' || toolName === 'write_file') {
    const p = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile;
    if (typeof p === 'string' && p.trim()) {
      results.push(p.trim());
    }
    return results;
  }

  if (toolName === 'mcp_agy-fast_fast_apply_edits') {
    const editCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : baseCwd;
    let edits = args.edits;
    if (typeof edits === 'string') {
      try {
        edits = JSON.parse(edits);
      } catch {
        edits = [];
      }
    }
    if (Array.isArray(edits)) {
      for (const item of edits) {
        if (item && typeof item.path === 'string' && item.path.trim()) {
          const raw = item.path.trim();
          results.push(path.isAbsolute(raw) ? raw : path.resolve(editCwd, raw));
        }
      }
    }
    return results;
  }

  return results;
}

function areAllPathsInsideDir(targetPaths, dirPath, baseCwd) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim() || targetPaths.length === 0) {
    return false;
  }
  const canonDir = canonicalizePath(dirPath.trim());
  for (const p of targetPaths) {
    const resolved = path.isAbsolute(p) ? p : path.resolve(baseCwd, p);
    const canonTarget = canonicalizePath(resolved);
    if (canonTarget !== canonDir && !canonTarget.startsWith(`${canonDir}/`)) {
      return false;
    }
  }
  return true;
}

export function isReadOnlyCommand(commandLine) {
  if (typeof commandLine !== 'string') return false;
  const trimmed = commandLine.trim();
  if (!trimmed) return false;

  if (REDIRECT_OR_WRITE_RE.test(trimmed)) {
    return false;
  }

  const segments = trimmed
    .split(/(?:&&|\|\||[;|\r\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) return false;

  for (const seg of segments) {
    const allowed = READ_ONLY_SEGMENT_PATTERNS.some((re) => re.test(seg));
    if (!allowed) {
      return false;
    }
  }
  return true;
}

function resolveLogicalToolName(toolCall) {
  const rawName = String(toolCall?.name || '');
  if (rawName === 'call_mcp_tool' && toolCall?.args && typeof toolCall.args.ToolName === 'string') {
    return toolCall.args.ToolName;
  }
  return rawName;
}

function handleSessionStart(payload, context, config, storeOpts) {
  try {
    updateRegistry(context);
  } catch {
    // Best-effort lazy registration
  }

  if (!storeExists(context.rawRoot, storeOpts)) {
    return {};
  }

  const store = openStore(context.rawRoot, { ...storeOpts, registerWorkspace: false });
  try {
    if (!store.hasActiveState()) {
      return {};
    }
    const summary = buildColdStartSummary(store, { maxChars: config.coldStartMaxChars });
    return makeInjectSteps(summary);
  } finally {
    store.close();
  }
}

function getLatestCompactionEntry(cursor) {
  if (!Array.isArray(cursor?.compactionHistory) || cursor.compactionHistory.length === 0) {
    return null;
  }
  return cursor.compactionHistory[cursor.compactionHistory.length - 1];
}

function resolveInjectedStepIndex(payload, cursor) {
  const raw = payload?.initialNumSteps;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    return Number(raw);
  }
  return Math.max(0, (Number(cursor?.lastStepIndex) || 0) + 1);
}

function resolveToolStepIndex(payload, cursor, fallbackOffset = 2) {
  const raw = payload?.stepIdx;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) > 0) {
    return Number(raw);
  }
  const latest = getLatestCompactionEntry(cursor);
  return Math.max(
    (Number(cursor?.lastStepIndex) || 0) + 1,
    ((latest?.stepIndex ?? 0) + fallbackOffset)
  );
}

function handlePreInvocation(payload, context, config, storeOpts) {
  const convId = String(payload?.conversationId || '');
  const cursorPath = resolveCursorPath(payload, context);
  const cursor = loadCursor(cursorPath, convId, config);

  const scan = scanTranscriptIncremental(payload?.transcriptPath, cursor, {
    config,
    conversationId: convId,
    initialNumSteps: payload?.initialNumSteps,
  });

  const isStepZeroRewind = scan.rewind.detected && scan.rewind.toStep === 0;
  if (scan.capturedInitialGoal && (!scan.cursor.initialGoalCaptured || isStepZeroRewind)) {
    const store = openStore(context.rawRoot, storeOpts);
    try {
      if (!store.getMeta('initial_goal') || isStepZeroRewind) {
        store.setMeta('initial_goal', scan.capturedInitialGoal);
      }
      scan.cursor.initialGoalCaptured = true;
      scan.changed = true;
    } finally {
      store.close();
    }
  }

  if (scan.compaction.detected) {
    const store = openStore(context.rawRoot, storeOpts);
    try {
      store.recordCompactionEvent({
        conversation_id: convId,
        epoch: scan.compaction.epoch,
        signal: scan.compaction.signal,
        tokens_before: scan.compaction.tokensBefore,
        tokens_after: scan.compaction.tokensAfter,
      });

      const capsule = buildRecoveryCapsule(store, {
        maxChars: config.capsuleMaxChars,
        maxPinnedInvariants: config.maxPinnedInvariants,
        compactionEpoch: scan.compaction.epoch,
        writeGateLocked: true,
        conversationId: convId,
      });

      const latest = getLatestCompactionEntry(scan.cursor);
      if (latest) {
        latest.capsuleInjectedAtStep = resolveInjectedStepIndex(payload, scan.cursor);
      }
      saveCursor(cursorPath, scan.cursor);
      return makeInjectSteps(capsule);
    } finally {
      store.close();
    }
  }

  if (scan.rewind.detected) {
    if (scan.rewind.needsRehydrate) {
      const store = openStore(context.rawRoot, storeOpts);
      try {
        store.recordCompactionEvent({
          conversation_id: convId,
          epoch: scan.rewind.activeCompactionEpoch,
          signal: 'rewind_rehydrate',
          tokens_before: null,
          tokens_after: null,
        });

        const capsule = buildRecoveryCapsule(store, {
          maxChars: config.capsuleMaxChars,
          maxPinnedInvariants: config.maxPinnedInvariants,
          compactionEpoch: scan.rewind.activeCompactionEpoch,
          writeGateLocked: Boolean(scan.cursor.writeGate?.locked),
          conversationId: convId,
          rewindInfo: {
            fromStep: scan.rewind.fromStep,
            toStep: scan.rewind.toStep,
          },
        });

        const latest = getLatestCompactionEntry(scan.cursor);
        if (latest) {
          latest.capsuleInjectedAtStep = resolveInjectedStepIndex(payload, scan.cursor);
        }
        saveCursor(cursorPath, scan.cursor);
        return makeInjectSteps(capsule);
      } finally {
        store.close();
      }
    }

    saveCursor(cursorPath, scan.cursor);
    if (storeExists(context.rawRoot, storeOpts)) {
      const store = openStore(context.rawRoot, { ...storeOpts, registerWorkspace: false });
      try {
        if (store.hasActiveState()) {
          return makeInjectSteps(
            `[AGY Engram Rewind Sync] Conversation rewound from step ${scan.rewind.fromStep} to step ${scan.rewind.toStep}. External workspace files and SQLite memory are not rolled back by chat rewind; verify workspace state or call \`engram_rehydrate\` if prior edits occurred.`
          );
        }
      } finally {
        store.close();
      }
    }
    return {};
  }

  if (scan.changed) {
    saveCursor(cursorPath, scan.cursor);
  }

  if (scan.watermarkAlert === 'hard') {
    return makeInjectSteps(
      `[AGY Engram Hard Watermark: ~${scan.effectiveTokens.toLocaleString('en-US')} tokens] Compaction is imminent. Pause new code edits and immediately call \`engram_checkpoint\` to flush all active invariants, verified completions, failures, decisions, and exact next_action to external SQLite storage.`
    );
  }

  if (scan.watermarkAlert === 'soft') {
    return makeInjectSteps(
      `[AGY Engram Soft Watermark: ~${scan.effectiveTokens.toLocaleString('en-US')} tokens] Context usage is elevated. Before starting your next milestone, sync your current focus, invariants, tasks, and decisions via \`engram_checkpoint\`.`
    );
  }

  if (scan.stepCheckpointReminder) {
    return makeInjectSteps(
      `[AGY Engram Checkpoint Reminder] Over ${config.checkpointStepInterval} steps with code edits have elapsed since your last \`engram_checkpoint\`. Persist current progress, failures, and next_action now to prevent drift.`
    );
  }

  return {};
}

function handlePreToolUse(payload, context, config, storeOpts) {
  const convId = String(payload?.conversationId || '');
  const cursorPath = resolveCursorPath(payload, context);
  const cursor = loadCursor(cursorPath, convId, config);

  // Fast allow path (< 3ms, zero SQLite access)
  if (!cursor.writeGate?.locked) {
    return { decision: 'allow' };
  }

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || '');
  const toolArgs = toolCall.args || {};
  const baseCwd = resolveWorkspaceFromPayload(payload);

  // Allow writes strictly inside artifactDirectoryPath (plans, scratch files)
  if (CODE_WRITE_TOOLS.has(toolName)) {
    const targetPaths = extractToolTargetPaths(toolName, toolArgs, baseCwd);
    if (areAllPathsInsideDir(targetPaths, payload?.artifactDirectoryPath, baseCwd)) {
      return { decision: 'allow' };
    }
  }

  // Allow strictly read-only run_command invocations
  if (toolName === 'run_command') {
    const cmd = toolArgs.CommandLine ?? toolArgs.command ?? '';
    if (isReadOnlyCommand(cmd)) {
      return { decision: 'allow' };
    }
  }

  // Gate hit: increment deny counter and check 3-strike circuit breaker
  const maxDenies = Number(cursor.writeGate.maxDenies) || Number(config.writeGateMaxDenies) || 3;
  cursor.writeGate.denyCount = (Number(cursor.writeGate.denyCount) || 0) + 1;

  if (cursor.writeGate.denyCount <= maxDenies) {
    saveCursor(cursorPath, cursor);
    return {
      decision: 'deny',
      reason: `[AGY Engram Write Gate ${cursor.writeGate.denyCount}/${maxDenies}] Context compaction occurred (epoch ${cursor.writeGate.lockedAtEpoch || cursor.compactionEpoch}). Reconcile the injected Ground-Truth Recovery Capsule against your compacted summary, then call \`engram_ack_rehydrate\` with \`confirmed_next_action\` (and \`summary_drift_notes\` if any details drifted) to unlock code writes.`,
    };
  }

  // Circuit breaker tripped (> maxDenies): unlock automatically to prevent autonomous deadlock
  cursor.writeGate.locked = false;
  const latestComp = getLatestCompactionEntry(cursor);
  if (latestComp) {
    latestComp.breakerTrippedAtStep = resolveToolStepIndex(payload, cursor, 2);
  }
  saveCursor(cursorPath, cursor);

  try {
    const store = openStore(context.rawRoot, storeOpts);
    try {
      store.markBreakerTripped({
        conversation_id: convId,
        epoch: cursor.writeGate.lockedAtEpoch || cursor.compactionEpoch,
      });
    } finally {
      store.close();
    }
  } catch {
    // Fail-open even if DB update fails
  }

  return { decision: 'allow' };
}

function handlePostToolUse(payload, context, config, storeOpts) {
  const convId = String(payload?.conversationId || '');
  const cursorPath = resolveCursorPath(payload, context);
  const toolCall = payload?.toolCall || {};
  const rawName = String(toolCall.name || '');
  const logicalName = resolveLogicalToolName(toolCall);
  const toolArgs = toolCall.args || {};
  const stepIdx = Number(payload?.stepIdx) || 0;
  const hasError = Boolean(payload?.error);

  // Immediate write-gate unlock on engram_ack_rehydrate success
  if (/(?:^|_)engram_ack_rehydrate$/i.test(logicalName) && !hasError) {
    const cursor = loadCursor(cursorPath, convId, config);
    cursor.writeGate.locked = false;
    cursor.writeGate.denyCount = 0;
    cursor.stopNudgeCount = 0;
    const latestComp = getLatestCompactionEntry(cursor);
    if (latestComp) {
      latestComp.ackedAtStep = resolveToolStepIndex(payload, cursor, 2);
    }
    saveCursor(cursorPath, cursor);
    return {};
  }

  if (/(?:^|_)engram_checkpoint$/i.test(logicalName) && !hasError) {
    const cursor = loadCursor(cursorPath, convId, config);
    cursor.lastCheckpointStep = Math.max(cursor.lastCheckpointStep || 0, stepIdx);
    cursor.codeWritesSinceCheckpoint = 0;
    cursor.stopNudgeCount = 0;
    saveCursor(cursorPath, cursor);
    return {};
  }

  if (/(?:^|_)engram_task$/i.test(logicalName) && !hasError) {
    const cursor = loadCursor(cursorPath, convId, config);
    cursor.stopNudgeCount = 0;
    saveCursor(cursorPath, cursor);
    return {};
  }

  if (!CODE_WRITE_TOOLS.has(rawName) && rawName !== 'run_command') {
    return {};
  }

  const baseCwd = resolveWorkspaceFromPayload(payload);
  const targetPaths = CODE_WRITE_TOOLS.has(rawName)
    ? extractToolTargetPaths(rawName, toolArgs, baseCwd)
    : [];
  const command = rawName === 'run_command'
    ? String(toolArgs.CommandLine ?? toolArgs.command ?? '').slice(0, 240)
    : null;

  const cursor = loadCursor(cursorPath, convId, config);
  if (CODE_WRITE_TOOLS.has(rawName) && !hasError) {
    cursor.codeWritesSinceCheckpoint = (Number(cursor.codeWritesSinceCheckpoint) || 0) + 1;
    cursor.totalCodeWrites = (Number(cursor.totalCodeWrites) || 0) + 1;
  }

  const shouldRefreshGit =
    (CODE_WRITE_TOOLS.has(rawName) && cursor.totalCodeWrites > 0 && cursor.totalCodeWrites % 5 === 0) ||
    (command && TEST_OR_COMMIT_CMD_RE.test(command));

  const store = openStore(context.rawRoot, storeOpts);
  try {
    let gitHead = store.getMeta('git_head', null);
    if (shouldRefreshGit) {
      const gitInfo = probeGitState(context.rawRoot);
      if (gitInfo.isGitRepo) {
        if (gitInfo.head) {
          gitHead = gitInfo.head;
          store.setMeta('git_head', gitInfo.head);
        }
        if (gitInfo.branch) {
          store.setMeta('current_branch', gitInfo.branch);
          try {
            updateRegistry(context, { gitBranch: gitInfo.branch });
          } catch {
            // Best-effort
          }
        }
        store.setMeta('git_status', gitInfo.statusShort || '');
      }
    }

    store.recordAutoTrace({
      conversation_id: convId,
      step_idx: stepIdx,
      tool_name: rawName,
      paths: targetPaths,
      command,
      ok: !hasError,
      error_summary: hasError ? String(payload.error).slice(0, 400) : null,
      git_head: gitHead,
    });
  } finally {
    store.close();
  }

  saveCursor(cursorPath, cursor);
  return {};
}

function handleStop(payload, context, config, storeOpts) {
  if (
    payload?.terminationReason !== 'NO_TOOL_CALL' ||
    payload?.continuationActive !== false ||
    payload?.fullyIdle !== true
  ) {
    return {};
  }

  if (!storeExists(context.rawRoot, storeOpts)) {
    return {};
  }

  const store = openStore(context.rawRoot, { ...storeOpts, registerWorkspace: false });
  try {
    if (store.getMeta('autonomous_mode') !== 'true') {
      return {};
    }

    const activeTasks = store.listTasks({ includeArchived: false, limit: 200 });
    const unfinished = activeTasks.filter(
      (t) => t.status === 'pending' || t.status === 'in_progress'
    );
    if (unfinished.length === 0) {
      return {};
    }

    const convId = String(payload?.conversationId || '');
    const cursorPath = resolveCursorPath(payload, context);
    const cursor = loadCursor(cursorPath, convId, config);

    const taskSignature = activeTasks
      .map((t) => `${t.id}:${t.status}:${t.updated_at}`)
      .sort()
      .join('|');
    if (cursor.lastTaskSignature && cursor.lastTaskSignature !== taskSignature) {
      cursor.stopNudgeCount = 0;
    }
    cursor.lastTaskSignature = taskSignature;

    const maxNudges = Number(config.stopMaxNudges) || 2;
    if (cursor.stopNudgeCount >= maxNudges) {
      saveCursor(cursorPath, cursor);
      return {};
    }

    cursor.stopNudgeCount += 1;
    saveCursor(cursorPath, cursor);

    const ready = store.getReadyTasks({ includeInProgress: true });
    const nextHint = ready.length > 0
      ? `Next ready task: ${ready[0].id} (${ready[0].title}).`
      : 'Check blocked dependencies via `engram_task(action="ready")`.';

    return {
      decision: 'continue',
      reason: `[AGY Engram Autonomous Guard ${cursor.stopNudgeCount}/${maxNudges}] autonomous_mode is enabled with ${unfinished.length} unfinished task(s). ${nextHint} Continue executing, or explicitly mark tasks done/blocked and set autonomous_mode=false via \`engram_checkpoint\` before stopping.`,
    };
  } finally {
    store.close();
  }
}

export function processHookPayload(payload, options = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {};
    }

    const eventName = String(payload.hookEventName || '');
    const workspacePath = resolveWorkspaceFromPayload(payload);
    const storeOpts = options.storeOptions || {};
    const context = resolveWorkspaceContext(workspacePath, storeOpts);
    const config = loadConfig({ dataRoot: context.dataRoot });

    switch (eventName) {
      case 'SessionStart':
        return handleSessionStart(payload, context, config, storeOpts);
      case 'PreInvocation':
        return handlePreInvocation(payload, context, config, storeOpts);
      case 'PreToolUse':
        return handlePreToolUse(payload, context, config, storeOpts);
      case 'PostToolUse':
        return handlePostToolUse(payload, context, config, storeOpts);
      case 'Stop':
        return handleStop(payload, context, config, storeOpts);
      default:
        return {};
    }
  } catch {
    return {};
  }
}

function readAllStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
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
  let output = {};
  try {
    const raw = readAllStdinSync().trim();
    if (raw) {
      const payload = JSON.parse(raw);
      output = processHookPayload(payload);
    }
  } catch {
    output = {};
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
