import fs from 'node:fs';
import { DEFAULT_CONFIG } from './paths.mjs';

const COMPACTION_TYPE_RE = /(CHECKPOINT|COMPACT)/i;
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;

export function createDefaultCursor(conversationId = '', config = DEFAULT_CONFIG) {
  return {
    version: 2,
    conversationId: String(conversationId || ''),
    byteOffset: 0,
    lastStepIndex: -1,
    lastInitialNumSteps: -1,
    lastCompactionStep: -1,
    compactionEpoch: 0,
    compactionHistory: [],
    rewindCount: 0,
    peakTokens: 0,
    lastEffectiveTokens: 0,
    softWatermarkFiredEpoch: -1,
    hardWatermarkFiredEpoch: -1,
    lastCheckpointStep: 0,
    lastStepNudgeAtStep: -1,
    codeWritesSinceCheckpoint: 0,
    totalCodeWrites: 0,
    stopNudgeCount: 0,
    lastTaskSignature: '',
    initialGoalCaptured: false,
    writeGate: {
      locked: false,
      lockedAtEpoch: 0,
      denyCount: 0,
      maxDenies: Number(config.writeGateMaxDenies) || 3,
    },
  };
}

function normalizeCompactionHistory(raw, writeGate) {
  if (Array.isArray(raw.compactionHistory)) {
    return raw.compactionHistory
      .filter((item) => item && typeof item === 'object' && Number.isFinite(Number(item.stepIndex)))
      .map((item, idx) => ({
        epoch: Number.isFinite(Number(item.epoch)) ? Number(item.epoch) : idx + 1,
        stepIndex: Number(item.stepIndex),
        signal: typeof item.signal === 'string' ? item.signal : 'step_type',
        capsuleInjectedAtStep:
          item.capsuleInjectedAtStep !== null && item.capsuleInjectedAtStep !== undefined && Number.isFinite(Number(item.capsuleInjectedAtStep))
            ? Number(item.capsuleInjectedAtStep)
            : null,
        ackedAtStep:
          item.ackedAtStep !== null && item.ackedAtStep !== undefined && Number.isFinite(Number(item.ackedAtStep))
            ? Number(item.ackedAtStep)
            : null,
        breakerTrippedAtStep:
          item.breakerTrippedAtStep !== null && item.breakerTrippedAtStep !== undefined && Number.isFinite(Number(item.breakerTrippedAtStep))
            ? Number(item.breakerTrippedAtStep)
            : null,
      }))
      .sort((a, b) => a.stepIndex - b.stepIndex);
  }

  // Backward compatibility for v1 cursors created before compactionHistory existed
  const legacyEpoch = Number(raw.compactionEpoch) || 0;
  const legacyStep = Number(raw.lastCompactionStep);
  if (legacyEpoch > 0 && Number.isFinite(legacyStep) && legacyStep >= 0) {
    const legacyLastStep = Number(raw.lastStepIndex);
    const ackedAtStep = writeGate.locked
      ? null
      : Math.max(Number.isFinite(legacyLastStep) ? legacyLastStep : 0, legacyStep + 2);
    return [
      {
        epoch: legacyEpoch,
        stepIndex: legacyStep,
        signal: 'legacy',
        capsuleInjectedAtStep: legacyStep + 1,
        ackedAtStep,
        breakerTrippedAtStep: null,
      },
    ];
  }

  return [];
}

export function normalizeCursor(raw, conversationId = '', config = DEFAULT_CONFIG) {
  const base = createDefaultCursor(conversationId, config);
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  const writeGate = {
    ...base.writeGate,
    ...(raw.writeGate && typeof raw.writeGate === 'object' ? raw.writeGate : {}),
  };
  const compactionHistory = normalizeCompactionHistory(raw, writeGate);
  return {
    ...base,
    ...raw,
    version: 2,
    conversationId: raw.conversationId || base.conversationId,
    compactionHistory,
    writeGate,
  };
}

function applyRewindToCursor(cursor, rewindToStep, fromStep, source, config) {
  const maxDenies = Number(config.writeGateMaxDenies) || 3;
  cursor.rewindCount = (Number(cursor.rewindCount) || 0) + 1;
  cursor.peakTokens = 0;
  cursor.lastEffectiveTokens = 0;
  cursor.softWatermarkFiredEpoch = -1;
  cursor.hardWatermarkFiredEpoch = -1;
  cursor.lastStepNudgeAtStep = -1;
  cursor.stopNudgeCount = 0;

  if (cursor.lastCheckpointStep >= rewindToStep) {
    cursor.lastCheckpointStep = Math.max(0, rewindToStep - 1);
  }
  if (rewindToStep === 0) {
    cursor.initialGoalCaptured = false;
  }

  // Keep only compactions that strictly precede the rewound step
  const surviving = [];
  for (const item of cursor.compactionHistory) {
    if (item.stepIndex < rewindToStep) {
      const copy = { ...item };
      if (copy.capsuleInjectedAtStep !== null && copy.capsuleInjectedAtStep >= rewindToStep) {
        copy.capsuleInjectedAtStep = null;
      }
      if (copy.ackedAtStep !== null && copy.ackedAtStep >= rewindToStep) {
        copy.ackedAtStep = null;
      }
      if (copy.breakerTrippedAtStep !== null && copy.breakerTrippedAtStep >= rewindToStep) {
        copy.breakerTrippedAtStep = null;
      }
      surviving.push(copy);
    }
  }

  cursor.compactionHistory = surviving;
  const latest = surviving.length > 0 ? surviving[surviving.length - 1] : null;
  cursor.compactionEpoch = latest ? latest.epoch : 0;
  cursor.lastCompactionStep = latest ? latest.stepIndex : -1;

  let needsRehydrate = false;
  if (!latest) {
    cursor.writeGate = {
      locked: false,
      lockedAtEpoch: 0,
      denyCount: 0,
      maxDenies,
    };
  } else if (latest.ackedAtStep === null && latest.breakerTrippedAtStep === null) {
    cursor.writeGate = {
      locked: true,
      lockedAtEpoch: latest.epoch,
      denyCount: 0,
      maxDenies,
    };
    needsRehydrate = true;
  } else if (latest.capsuleInjectedAtStep === null) {
    cursor.writeGate = {
      locked: false,
      lockedAtEpoch: latest.epoch,
      denyCount: 0,
      maxDenies,
    };
    needsRehydrate = true;
  } else {
    cursor.writeGate = {
      locked: false,
      lockedAtEpoch: latest.epoch,
      denyCount: 0,
      maxDenies,
    };
  }

  return {
    detected: true,
    source,
    fromStep,
    toStep: rewindToStep,
    needsRehydrate,
    activeCompactionEpoch: latest ? latest.epoch : 0,
    activeCompactionStep: latest ? latest.stepIndex : -1,
  };
}

function extractUserGoal(entry) {
  const raw = typeof entry.content === 'string'
    ? entry.content
    : (typeof entry.text === 'string' ? entry.text : '');
  if (!raw) return null;
  const match = USER_REQUEST_RE.exec(raw);
  const extracted = (match ? match[1] : raw).trim();
  if (!extracted) return null;
  return extracted.slice(0, 1200);
}

function extractEffectiveTokens(entry) {
  const inputTokens = Number(entry.input_tokens ?? entry.inputTokens ?? 0) || 0;
  const cacheReadTokens = Number(entry.cache_read_tokens ?? entry.cacheReadTokens ?? 0) || 0;
  const cacheWriteTokens = Number(entry.cache_write_tokens ?? entry.cacheWriteTokens ?? 0) || 0;
  return inputTokens + cacheReadTokens + cacheWriteTokens;
}

function readIncrementalLines(transcriptPath, startOffset) {
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return { exists: false, truncated: false, newByteOffset: startOffset, entries: [] };
  }

  let effectiveStart = Number(startOffset) || 0;
  let truncated = false;
  if (stat.size < effectiveStart) {
    effectiveStart = 0;
    truncated = true;
  }

  const delta = stat.size - effectiveStart;
  if (delta <= 0) {
    return { exists: true, truncated, newByteOffset: effectiveStart, entries: [] };
  }

  const buf = Buffer.allocUnsafe(delta);
  let bytesRead = 0;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    while (bytesRead < delta) {
      const n = fs.readSync(fd, buf, bytesRead, delta - bytesRead, effectiveStart + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return { exists: false, truncated: false, newByteOffset: startOffset, entries: [] };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }

  const slice = bytesRead === delta ? buf : buf.subarray(0, bytesRead);
  const entries = [];
  let lineStart = 0;
  let consumedBytes = 0;

  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] === 0x0a) {
      const lineStr = slice.subarray(lineStart, i).toString('utf8').replace(/\r$/, '').trim();
      lineStart = i + 1;
      consumedBytes = lineStart;
      if (!lineStr) continue;
      try {
        const parsed = JSON.parse(lineStr);
        if (parsed && typeof parsed === 'object') {
          entries.push(parsed);
        }
      } catch {
        // Skip malformed historical line
      }
    }
  }

  // Handle optional trailing line without newline if it is already complete JSON
  if (lineStart < slice.length) {
    const tailStr = slice.subarray(lineStart).toString('utf8').replace(/\r$/, '').trim();
    if (tailStr) {
      try {
        const parsed = JSON.parse(tailStr);
        if (parsed && typeof parsed === 'object') {
          entries.push(parsed);
          consumedBytes = slice.length;
        }
      } catch {
        // Incomplete trailing line mid-write; leave offset at last newline
      }
    } else {
      consumedBytes = slice.length;
    }
  }

  return {
    exists: true,
    truncated,
    incomplete: consumedBytes < slice.length,
    newByteOffset: effectiveStart + consumedBytes,
    entries,
  };
}

export function scanTranscriptIncremental(transcriptPath, rawCursor, options = {}) {
  const config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
  const cursor = normalizeCursor(rawCursor, options.conversationId || rawCursor?.conversationId, config);
  const hasInitialNumSteps =
    options.initialNumSteps !== undefined &&
    options.initialNumSteps !== null &&
    Number.isFinite(Number(options.initialNumSteps)) &&
    Number(options.initialNumSteps) >= 0;
  const initialNumSteps = hasInitialNumSteps ? Number(options.initialNumSteps) : null;
  const fallbackStepIdx = hasInitialNumSteps ? initialNumSteps : cursor.lastStepIndex;

  const result = {
    cursor,
    truncated: false,
    incomplete: false,
    entriesProcessed: 0,
    hasPlannerResponse: false,
    capturedInitialGoal: null,
    compaction: {
      detected: false,
      signal: null,
      epoch: cursor.compactionEpoch,
      tokensBefore: null,
      tokensAfter: null,
      stepIndex: null,
    },
    rewind: {
      detected: false,
      source: null,
      fromStep: null,
      toStep: null,
      needsRehydrate: false,
      activeCompactionEpoch: cursor.compactionEpoch,
      activeCompactionStep: cursor.lastCompactionStep,
    },
    watermarkAlert: null, // 'soft' | 'hard' | null
    stepCheckpointReminder: false,
    effectiveTokens: cursor.lastEffectiveTokens,
    changed: false,
  };

  if (!transcriptPath || typeof transcriptPath !== 'string') {
    if (
      hasInitialNumSteps &&
      cursor.lastInitialNumSteps >= 0 &&
      initialNumSteps < cursor.lastInitialNumSteps
    ) {
      const rewindToStep = Math.max(0, initialNumSteps - 1);
      const fromStep = Math.max(cursor.lastStepIndex, cursor.lastInitialNumSteps - 1);
      result.rewind = applyRewindToCursor(cursor, rewindToStep, fromStep, 'initial_num_steps', config);
      cursor.lastStepIndex = rewindToStep - 1;
      cursor.lastInitialNumSteps = initialNumSteps;
      result.changed = true;
    } else if (hasInitialNumSteps && initialNumSteps > cursor.lastInitialNumSteps) {
      cursor.lastInitialNumSteps = initialNumSteps;
      result.changed = true;
    }
    return result;
  }

  const read = readIncrementalLines(transcriptPath, cursor.byteOffset);
  if (!read.exists) {
    result.incomplete = cursor.byteOffset > 0;
    if (
      hasInitialNumSteps &&
      cursor.lastInitialNumSteps >= 0 &&
      initialNumSteps < cursor.lastInitialNumSteps
    ) {
      const rewindToStep = Math.max(0, initialNumSteps - 1);
      const fromStep = Math.max(cursor.lastStepIndex, cursor.lastInitialNumSteps - 1);
      result.rewind = applyRewindToCursor(cursor, rewindToStep, fromStep, 'initial_num_steps', config);
      cursor.lastStepIndex = rewindToStep - 1;
      cursor.lastInitialNumSteps = initialNumSteps;
      result.changed = true;
    } else if (hasInitialNumSteps && initialNumSteps > cursor.lastInitialNumSteps) {
      cursor.lastInitialNumSteps = initialNumSteps;
      result.changed = true;
    }
    return result;
  }

  result.truncated = read.truncated;
  result.incomplete = Boolean(read.incomplete || (read.truncated && !read.entries.length));
  if (read.truncated) {
    // A writer may have truncated the file but not flushed the replacement yet.
    if (!read.entries.length) return result;
    cursor.initialGoalCaptured = false;
    cursor.lastCheckpointStep = 0;
    cursor.lastStepNudgeAtStep = -1;
    cursor.codeWritesSinceCheckpoint = 0;
    cursor.lastStepIndex = -1;
    cursor.lastInitialNumSteps = -1;
    cursor.lastCompactionStep = -1;
    cursor.compactionEpoch = 0;
    cursor.compactionHistory = [];
    cursor.peakTokens = 0;
    cursor.lastEffectiveTokens = 0;
    cursor.softWatermarkFiredEpoch = -1;
    cursor.hardWatermarkFiredEpoch = -1;
    cursor.writeGate = {
      locked: false,
      lockedAtEpoch: 0,
      denyCount: 0,
      maxDenies: Number(config.writeGateMaxDenies) || 3,
    };
    result.changed = true;
  }
  if (read.newByteOffset !== cursor.byteOffset) {
    cursor.byteOffset = read.newByteOffset;
    result.changed = true;
  }

  result.entriesProcessed = read.entries.length;
  let compactedInThisBatch = false;

  for (const entry of read.entries) {
    const rawStep = entry.step_index ?? entry.stepIndex;
    const hasExplicitStep = rawStep !== undefined && rawStep !== null && Number.isFinite(Number(rawStep));
    const stepIndex = hasExplicitStep ? Number(rawStep) : cursor.lastStepIndex + 1;
    const stepType = String(entry.type || '');

    // Detect conversation rewind / edited historical message in append-only transcript.jsonl
    const isStepRewind =
      hasExplicitStep &&
      cursor.lastStepIndex >= 0 &&
      (stepIndex < cursor.lastStepIndex ||
        (stepIndex === cursor.lastStepIndex && stepType === 'USER_INPUT'));

    if (isStepRewind) {
      result.hasPlannerResponse = false;
      const fromStep = cursor.lastStepIndex;
      const earliest = result.rewind.firstReplacedStep ?? stepIndex;
      result.rewind = applyRewindToCursor(cursor, stepIndex, fromStep, 'transcript_step', config);
      result.rewind.firstReplacedStep = Math.min(earliest, stepIndex);
      cursor.lastStepIndex = stepIndex;
      compactedInThisBatch = false;
      result.changed = true;
    } else if (stepIndex > cursor.lastStepIndex) {
      cursor.lastStepIndex = stepIndex;
      result.changed = true;
    }

    // Initial goal capture at step 0 USER_INPUT
    if (!cursor.initialGoalCaptured && stepIndex === 0 && stepType === 'USER_INPUT') {
      const goal = extractUserGoal(entry);
      if (goal) {
        result.capturedInitialGoal = goal;
      }
    }

    // Signal A: explicit CHECKPOINT / COMPACTION step type
    if (COMPACTION_TYPE_RE.test(stepType) && stepIndex > cursor.lastCompactionStep) {
      const tokensBefore = cursor.peakTokens || cursor.lastEffectiveTokens || null;
      cursor.compactionEpoch += 1;
      cursor.lastCompactionStep = stepIndex;
      cursor.peakTokens = 0;
      cursor.lastEffectiveTokens = 0;
      result.effectiveTokens = 0;
      cursor.compactionHistory.push({
        epoch: cursor.compactionEpoch,
        stepIndex,
        signal: 'step_type',
        capsuleInjectedAtStep: null,
        ackedAtStep: null,
        breakerTrippedAtStep: null,
      });
      cursor.writeGate = {
        locked: true,
        lockedAtEpoch: cursor.compactionEpoch,
        denyCount: 0,
        maxDenies: Number(config.writeGateMaxDenies) || 3,
      };
      compactedInThisBatch = true;
      result.changed = true;
      result.compaction = {
        detected: true,
        signal: 'step_type',
        epoch: cursor.compactionEpoch,
        tokensBefore,
        tokensAfter: null,
        stepIndex,
      };
      continue;
    }

    // Token watermark & Signal B: token cliff on PLANNER_RESPONSE
    if (stepType === 'PLANNER_RESPONSE') {
      result.hasPlannerResponse = true;
      const effectiveTokens = extractEffectiveTokens(entry);
      if (effectiveTokens > 0) {
        const previousPeak = cursor.peakTokens;
        cursor.lastEffectiveTokens = effectiveTokens;
        result.effectiveTokens = effectiveTokens;
        result.changed = true;

        if (compactedInThisBatch && result.compaction.tokensAfter === null) {
          result.compaction.tokensAfter = effectiveTokens;
          cursor.peakTokens = effectiveTokens;
          continue;
        }

        const isTokenCliff =
          previousPeak >= config.tokenCliffMinPeak &&
          effectiveTokens < previousPeak * config.tokenCliffDropRatio &&
          previousPeak - effectiveTokens >= config.tokenCliffMinDelta;

        if (isTokenCliff) {
          cursor.compactionEpoch += 1;
          cursor.lastCompactionStep = Math.max(cursor.lastCompactionStep, stepIndex);
          cursor.peakTokens = effectiveTokens;
          cursor.compactionHistory.push({
            epoch: cursor.compactionEpoch,
            stepIndex,
            signal: 'token_cliff',
            capsuleInjectedAtStep: null,
            ackedAtStep: null,
            breakerTrippedAtStep: null,
          });
          cursor.writeGate = {
            locked: true,
            lockedAtEpoch: cursor.compactionEpoch,
            denyCount: 0,
            maxDenies: Number(config.writeGateMaxDenies) || 3,
          };
          compactedInThisBatch = true;
          result.compaction = {
            detected: true,
            signal: 'token_cliff',
            epoch: cursor.compactionEpoch,
            tokensBefore: previousPeak,
            tokensAfter: effectiveTokens,
            stepIndex,
          };
        } else if (effectiveTokens > cursor.peakTokens) {
          cursor.peakTokens = effectiveTokens;
        }
      }
    }
  }

  // Secondary rewind signal: host trajectory length shrank before transcript flush
  if (hasInitialNumSteps) {
    if (
      !result.rewind.detected &&
      cursor.lastInitialNumSteps >= 0 &&
      initialNumSteps < cursor.lastInitialNumSteps
    ) {
      const rewindToStep = Math.max(0, initialNumSteps - 1);
      const fromStep = Math.max(cursor.lastStepIndex, cursor.lastInitialNumSteps - 1);
      result.rewind = applyRewindToCursor(cursor, rewindToStep, fromStep, 'initial_num_steps', config);
      // Set lastStepIndex to rewindToStep - 1 so when the rewound step flushes to transcript.jsonl,
      // it advances cleanly without double-triggering rewind detection.
      cursor.lastStepIndex = rewindToStep - 1;
      result.changed = true;
    }
    if (cursor.lastInitialNumSteps !== initialNumSteps) {
      cursor.lastInitialNumSteps = initialNumSteps;
      result.changed = true;
    }
  }

  if (result.rewind.detected && result.compaction.detected &&
      result.compaction.stepIndex !== cursor.lastCompactionStep) {
    result.compaction = {
      detected: false, signal: null, epoch: cursor.compactionEpoch,
      tokensBefore: null, tokensAfter: null, stepIndex: null,
    };
  }

  // Watermark pre-evacuation & step-count fallback (only when not compacted or rewound in this batch)
  if (!result.compaction.detected && !result.rewind.detected) {
    const currentTokens = cursor.lastEffectiveTokens;
    if (
      currentTokens >= config.hardTokenWatermark &&
      cursor.hardWatermarkFiredEpoch !== cursor.compactionEpoch
    ) {
      cursor.hardWatermarkFiredEpoch = cursor.compactionEpoch;
      cursor.softWatermarkFiredEpoch = cursor.compactionEpoch;
      result.watermarkAlert = 'hard';
      result.changed = true;
    } else if (
      currentTokens >= config.softTokenWatermark &&
      cursor.softWatermarkFiredEpoch !== cursor.compactionEpoch
    ) {
      cursor.softWatermarkFiredEpoch = cursor.compactionEpoch;
      result.watermarkAlert = 'soft';
      result.changed = true;
    } else {
      const currentStep = Math.max(cursor.lastStepIndex, fallbackStepIdx);
      const stepsSinceCheckpoint = currentStep - (cursor.lastCheckpointStep || 0);
      if (
        stepsSinceCheckpoint >= config.checkpointStepInterval &&
        cursor.codeWritesSinceCheckpoint > 0 &&
        cursor.lastStepNudgeAtStep < cursor.lastCheckpointStep
      ) {
        cursor.lastStepNudgeAtStep = currentStep;
        result.stepCheckpointReminder = true;
        result.changed = true;
      }
    }
  }

  return result;
}
