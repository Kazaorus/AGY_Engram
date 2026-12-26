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
import { openStore, redactSensitive, storeExists } from './store.mjs';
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

function resolveTool(toolCall = {}) {
  const { name, args = {} } = toolCall;
  if (name !== 'call_mcp_tool') return { name, args };
  let nested = args.Arguments || {};
  if (typeof nested === 'string') {
    try { nested = JSON.parse(nested); } catch { nested = {}; }
  }
  const server = args.ServerName || '';
  const tool = args.ToolName || '';
  return { name: server ? `mcp_${server}_${tool}` : tool, args: nested || {} };
}

function scopeEngramCall(payload, context, relay) {
  const { name, args } = resolveTool(payload.toolCall);
  if (!/(?:^|_)engram_(?:checkpoint|pin|search|rehydrate|ack_rehydrate)$/.test(name)) return null;
  const id = payload.conversationId;
  if (!id || (relay && name.endsWith('engram_checkpoint'))) return { decision: 'allow' };
  if (args.conversation_id && args.conversation_id !== id) {
    return { decision: 'deny', reason: 'Engram conversation_id does not match this conversation.' };
  }
  const bound = { conversation_id: id, workspace_path: args.workspace_path || context.rawRoot };
  if (/engram_(?:checkpoint|pin)$/.test(name) && Number.isSafeInteger(payload.stepIdx) && payload.stepIdx >= 0) {
    bound.source_step = payload.stepIdx;
  }
  if (payload.toolCall.name !== 'call_mcp_tool') return { decision: 'allow', overwrite: bound };
  const merged = { ...args, ...bound };
  const serialized = typeof payload.toolCall.args.Arguments === 'string';
  return { decision: 'allow', overwrite: { Arguments: serialized ? JSON.stringify(merged) : merged } };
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

function applyTranscriptChanges(store, scan) {
  const convId = scan.cursor.conversationId;
  const replacedStep = scan.truncated && scan.entriesProcessed > 0
    ? 0
    : scan.rewind.firstReplacedStep ?? scan.rewind.toStep;
  if (replacedStep !== null) store.rewindConversation(convId, replacedStep);
  if (replacedStep === 0) {
    store.setConversationMeta(convId, { initial_goal: '', active_focus: '', autonomous_mode: 'false' });
  }
  if (scan.capturedInitialGoal) {
    store.setConversationMeta(convId, { initial_goal: redactSensitive(scan.capturedInitialGoal) });
    scan.cursor.initialGoalCaptured = true;
    scan.changed = true;
  }

  if (scan.cursor.writeGate.locked && !scan.cursor.writeGate.recoveryId) {
    store.recordCompactionEvent({
      conversation_id: convId, cursor: scan.cursor, epoch: scan.cursor.compactionEpoch,
      signal: scan.compaction.detected ? scan.compaction.signal : 'rewind_rehydrate',
      tokens_before: scan.compaction.tokensBefore, tokens_after: scan.compaction.tokensAfter,
    });
  } else if (scan.changed) {
    store.saveCursor(convId, scan.cursor);
  }
}

function handlePreInvocation(payload, store, config, cursor) {
  const convId = cursor.conversationId;
  const scan = scanTranscriptIncremental(payload.transcriptPath, cursor, {
    config, conversationId: convId, initialNumSteps: payload.initialNumSteps,
  });
  // Some tool callbacks omit the transcript path. Keep it scoped to this conversation.
  if (payload.transcriptPath && payload.transcriptPath !== cursor.transcriptPath) {
    scan.cursor.transcriptPath = payload.transcriptPath;
    scan.changed = true;
  }
  const latest = getLatestCompactionEntry(scan.cursor);
  const migratedLock = scan.cursor.writeGate.locked && !scan.cursor.writeGate.recoveryId;
  const inject = scan.compaction.detected || scan.rewind.needsRehydrate || migratedLock ||
    latest?.capsuleInjectedAtStep === null;
  if (inject && latest) {
    latest.capsuleInjectedAtStep = resolveInjectedStepIndex(payload, scan.cursor);
    scan.changed = true;
  }
  applyTranscriptChanges(store, scan);
  if (inject) {
    return makeInjectSteps(buildRecoveryCapsule(store, {
      maxChars: config.capsuleMaxChars,
      maxPinnedInvariants: config.maxPinnedInvariants,
      conversationId: convId,
      rewindInfo: scan.rewind.detected ? scan.rewind : null,
    }));
  }

  if (scan.rewind.detected) {
    return store.hasActiveState(convId) ? makeInjectSteps(
      `[AGY Engram Rewind Sync] Conversation rewound from step ${scan.rewind.fromStep} to step ${scan.rewind.toStep}. External files and shared memory were not rolled back. Verify workspace state.`
    ) : {};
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

function handlePreToolUse(payload, store, config, cursor) {
  const convId = cursor.conversationId;
  const { name: toolName, args: toolArgs } = resolveTool(payload.toolCall);
  if (!CODE_WRITE_TOOLS.has(toolName) && toolName !== 'run_command') {
    return { decision: 'allow' };
  }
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

  // Auto-compaction may occur after PreInvocation, inside the model request.
  // Only commit an early scan for recovery. Ordinary reminders belong to PreInvocation.
  const transcriptPath = payload.transcriptPath || cursor.transcriptPath;
  if (transcriptPath) {
    const scan = scanTranscriptIncremental(transcriptPath, cursor, { config });
    if (scan.compaction.detected || scan.rewind.needsRehydrate) {
      const latest = getLatestCompactionEntry(scan.cursor);
      if (latest) latest.capsuleInjectedAtStep = null;
      applyTranscriptChanges(store, scan);
      cursor = scan.cursor;
    } else if (!cursor.writeGate.locked) {
      const observedStep = Math.max(scan.cursor.lastStepIndex, getLatestCompactionEntry(cursor)?.ackedAtStep ?? -1);
      if (scan.incomplete || (!scan.hasPlannerResponse && Number(payload.stepIdx) > observedStep + 1)) {
        return { decision: 'deny', reason: '[AGY Engram] Transcript is behind this write. Retry after the next invocation.' };
      }
    }
  }
  if (!cursor.writeGate.locked) return { decision: 'allow' };

  // Parallel writes before the first capsule count as one denial, never a breaker trip.
  const pending = getLatestCompactionEntry(cursor)?.capsuleInjectedAtStep === null;
  const maxDenies = Number(cursor.writeGate.maxDenies) || Number(config.writeGateMaxDenies) || 3;
  cursor.writeGate.denyCount = pending ? 1 : (Number(cursor.writeGate.denyCount) || 0) + 1;

  if (cursor.writeGate.denyCount <= maxDenies) {
    store.saveCursor(convId, cursor);
    return {
      decision: 'deny',
      reason: `[AGY Engram Write Gate ${cursor.writeGate.denyCount}/${maxDenies}] Context compaction occurred (epoch ${cursor.writeGate.lockedAtEpoch || cursor.compactionEpoch}). ${pending ? 'Call engram_rehydrate or wait for the next capsule. ' : ''}Reconcile the Ground-Truth Recovery Capsule against your compacted summary, then call \`engram_ack_rehydrate\` with conversation_id=${convId}, recovery_id=${cursor.writeGate.recoveryId} and \`confirmed_next_action\` (and \`summary_drift_notes\` if any details drifted) to unlock code writes.`,
    };
  }

  // Circuit breaker tripped (> maxDenies): unlock automatically to prevent autonomous deadlock
  cursor.writeGate.locked = false;
  const latestComp = getLatestCompactionEntry(cursor);
  if (latestComp) {
    latestComp.breakerTrippedAtStep = resolveToolStepIndex(payload, cursor, 2);
  }
  store.saveCursor(convId, cursor);

  if (cursor.writeGate.eventId) store.markBreakerTripped(cursor.writeGate.eventId);
  return { decision: 'allow' };
}

function handlePostToolUse(payload, store, cursor) {
  const { context } = store;
  const convId = cursor.conversationId;
  const { name: logicalName, args: toolArgs } = resolveTool(payload.toolCall);
  const stepIdx = Number(payload?.stepIdx) || 0;
  const hasError = Boolean(payload?.error);

  // Only refine the step of an ACK already committed by the MCP server.
  if (/(?:^|_)engram_ack_rehydrate$/i.test(logicalName) && !hasError) {
    const latest = getLatestCompactionEntry(cursor);
    if (latest?.ackedAtStep != null && toolArgs.recovery_id === cursor.writeGate.recoveryId && stepIdx > 0) {
      latest.ackedAtStep = stepIdx;
      store.refineNextActionStep(convId, stepIdx, redactSensitive(toolArgs.confirmed_next_action ?? '').trim(), latest.epoch);
      store.saveCursor(convId, cursor);
    }
    return {};
  }
  if (/(?:^|_)engram_checkpoint$/i.test(logicalName) && !hasError) {
    if (stepIdx > 0 && toolArgs.next_action !== undefined) {
      store.refineNextActionStep(convId, stepIdx, redactSensitive(toolArgs.next_action ?? ''));
    }
    cursor.lastCheckpointStep = Math.max(cursor.lastCheckpointStep || 0, stepIdx);
    cursor.codeWritesSinceCheckpoint = 0;
    store.saveCursor(convId, cursor);
    return {};
  }
  if (!CODE_WRITE_TOOLS.has(logicalName) && logicalName !== 'run_command') return {};
  const baseCwd = resolveWorkspaceFromPayload(payload);
  const targetPaths = CODE_WRITE_TOOLS.has(logicalName)
    ? extractToolTargetPaths(logicalName, toolArgs, baseCwd)
    : [];
  const command = logicalName === 'run_command'
    ? String(toolArgs.CommandLine ?? toolArgs.command ?? '')
    : null;

  if (CODE_WRITE_TOOLS.has(logicalName) && !hasError) {
    cursor.codeWritesSinceCheckpoint = (Number(cursor.codeWritesSinceCheckpoint) || 0) + 1;
    cursor.totalCodeWrites = (Number(cursor.totalCodeWrites) || 0) + 1;
  }

  const shouldRefreshGit =
    (CODE_WRITE_TOOLS.has(logicalName) && cursor.totalCodeWrites > 0 && cursor.totalCodeWrites % 5 === 0) ||
    (command && TEST_OR_COMMIT_CMD_RE.test(command));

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
    tool_name: logicalName,
    paths: targetPaths,
    command,
    ok: !hasError,
    error_summary: hasError ? String(payload.error) : null,
    git_head: gitHead,
  });

  store.saveCursor(convId, cursor);
  return {};
}

function handleStop(store, config, cursor) {
  const convId = cursor.conversationId;
  if (store.getAllMeta(convId).autonomous_mode !== 'true') return {};
  const activeTasks = store.listTasks({ includeArchived: false, limit: -1 });
  const unfinished = activeTasks.filter(t => t.status === 'pending' || t.status === 'in_progress');
  if (!unfinished.length) return {};
  const taskSignature = activeTasks
    .map((t) => `${t.id}:${t.status}:${t.verified_by || ''}`)
    .sort()
    .join('|');
  if (cursor.lastTaskSignature && cursor.lastTaskSignature !== taskSignature) {
    cursor.stopNudgeCount = 0;
  }
  cursor.lastTaskSignature = taskSignature;

  const maxNudges = Number(config.stopMaxNudges) || 2;
  if (cursor.stopNudgeCount >= maxNudges) {
    store.saveCursor(convId, cursor);
    return {};
  }

  cursor.stopNudgeCount += 1;
  store.saveCursor(convId, cursor);

  const ready = store.getReadyTasks({ includeInProgress: true });
  const nextHint = ready.length > 0
    ? `Next ready task: ${ready[0].id} (${ready[0].title}).`
    : 'Check blocked dependencies via `engram_task(action="ready")`.';

  return {
    decision: 'continue',
    reason: `[AGY Engram Autonomous Guard ${cursor.stopNudgeCount}/${maxNudges}] autonomous_mode is enabled with ${unfinished.length} unfinished task(s). ${nextHint} Continue executing, or explicitly mark tasks done/blocked and set autonomous_mode=false via \`engram_checkpoint\` before stopping.`,
  };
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

    const relay = Boolean((storeOpts.env || process.env).AGY_ENGRAM_RELAY_GEN);
    const convId = String(payload.conversationId || '');
    if (eventName === 'SessionStart') {
      updateRegistry(context);
      if (!storeExists(workspacePath, storeOpts)) return {};
    } else if (eventName === 'PreToolUse') {
      const scoped = scopeEngramCall(payload, context, relay);
      if (scoped) return scoped;
      if (!payload.transcriptPath && !storeExists(workspacePath, storeOpts)) return { decision: 'allow' };
    } else if (eventName === 'Stop') {
      if (relay || payload.terminationReason !== 'NO_TOOL_CALL' || payload.continuationActive !== false ||
          payload.fullyIdle !== true || !storeExists(workspacePath, storeOpts)) return {};
    } else if (!['PreInvocation', 'PostToolUse'].includes(eventName)) {
      return {};
    }

    const store = openStore(workspacePath, { ...storeOpts, registerWorkspace: false });
    try {
      if (eventName === 'SessionStart') {
        return store.hasActiveState(convId)
          ? makeInjectSteps(buildColdStartSummary(store, { maxChars: config.coldStartMaxChars, conversationId: convId }))
          : {};
      }
      return store.withTransaction(() => {
        const raw = store.getCursor(convId) || loadCursor(resolveCursorPath(payload, context), convId, config);
        const cursor = normalizeCursor(raw.conversationId === convId ? raw : null, convId, config);
        switch (eventName) {
          case 'PreInvocation': return handlePreInvocation(payload, store, config, cursor);
          case 'PreToolUse': return handlePreToolUse(payload, store, config, cursor);
          case 'PostToolUse': return handlePostToolUse(payload, store, cursor);
          case 'Stop': return handleStop(store, config, cursor);
        }
      });
    } finally {
      store.close();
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
