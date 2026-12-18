import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import { createDefaultCursor, scanTranscriptIncremental } from '../src/transcript.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function appendJsonl(filePath, obj) {
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

describe('Phase 3: Transcript incremental tail-reader & dual-signal compaction detector', () => {
  it('tail-reads incrementally, handles partial trailing lines, and recovers from file truncation', () => {
    const tmp = makeTempDir('engram-transcript-');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');

    try {
      let cursor = createDefaultCursor('conv-1');

      // Step 0 USER_INPUT with <USER_REQUEST> wrapper
      appendJsonl(transcriptPath, {
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nRefactor auth pipeline with zero downtime.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      });

      const scan1 = scanTranscriptIncremental(transcriptPath, cursor);
      assert.equal(scan1.entriesProcessed, 1);
      assert.equal(scan1.capturedInitialGoal, 'Refactor auth pipeline with zero downtime.');
      assert.equal(scan1.compaction.detected, false);
      cursor = scan1.cursor;
      cursor.initialGoalCaptured = true;
      const offsetAfter1 = cursor.byteOffset;

      // Partial line (mid-write without newline and incomplete JSON) should NOT advance offset
      fs.appendFileSync(transcriptPath, '{"step_index":1,"type":"PLANNER_RESPO', 'utf8');
      const scanPartial = scanTranscriptIncremental(transcriptPath, cursor);
      assert.equal(scanPartial.entriesProcessed, 0);
      assert.equal(scanPartial.cursor.byteOffset, offsetAfter1);

      // Complete the partial line
      fs.appendFileSync(
        transcriptPath,
        'NSE","input_tokens":12000,"cache_read_tokens":20000}\n',
        'utf8'
      );
      const scan2 = scanTranscriptIncremental(transcriptPath, scanPartial.cursor);
      assert.equal(scan2.entriesProcessed, 1);
      assert.equal(scan2.effectiveTokens, 32000);
      assert.equal(scan2.cursor.peakTokens, 32000);

      // File truncation/rewrite: overwrite with smaller content
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 1000 })}\n`,
        'utf8'
      );
      const scanTrunc = scanTranscriptIncremental(transcriptPath, scan2.cursor);
      assert.equal(scanTrunc.truncated, true);
      assert.equal(scanTrunc.entriesProcessed, 1);
      assert.equal(scanTrunc.effectiveTokens, 6000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects Signal A (CHECKPOINT/COMPACTION) and Signal B (token cliff) and locks write gate', () => {
    const tmp = makeTempDir('engram-signals-');
    const transcriptA = path.join(tmp, 'signal-a.jsonl');
    const transcriptB = path.join(tmp, 'signal-b.jsonl');

    try {
      // --- Signal A ---
      let cursorA = createDefaultCursor('conv-a');
      appendJsonl(transcriptA, {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        input_tokens: 40000,
        cache_read_tokens: 100000,
      });
      cursorA = scanTranscriptIncremental(transcriptA, cursorA).cursor;
      assert.equal(cursorA.peakTokens, 140000);

      appendJsonl(transcriptA, { step_index: 11, type: 'CHECKPOINT', status: 'DONE' });
      appendJsonl(transcriptA, {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        input_tokens: 15000,
        cache_read_tokens: 10000,
      });
      const resA = scanTranscriptIncremental(transcriptA, cursorA);
      assert.equal(resA.compaction.detected, true);
      assert.equal(resA.compaction.signal, 'step_type');
      assert.equal(resA.compaction.epoch, 1);
      assert.equal(resA.compaction.tokensBefore, 140000);
      assert.equal(resA.compaction.tokensAfter, 25000);
      assert.equal(resA.cursor.writeGate.locked, true);
      assert.equal(resA.cursor.writeGate.denyCount, 0);

      // Re-scanning with no new bytes must not re-trigger
      const resA2 = scanTranscriptIncremental(transcriptA, resA.cursor);
      assert.equal(resA2.compaction.detected, false);

      // --- Signal B (Token Cliff: peak >= 80K, drop > 30% AND >= 30K) ---
      let cursorB = createDefaultCursor('conv-b');
      appendJsonl(transcriptB, {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 30000,
        cache_read_tokens: 90000,
      });
      cursorB = scanTranscriptIncremental(transcriptB, cursorB).cursor;
      assert.equal(cursorB.peakTokens, 120000);

      // Small drop (120K -> 95K: < 30% and < 30K) should NOT trigger
      appendJsonl(transcriptB, {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        input_tokens: 25000,
        cache_read_tokens: 70000,
      });
      const resSmallDrop = scanTranscriptIncremental(transcriptB, cursorB);
      assert.equal(resSmallDrop.compaction.detected, false);

      // Large cliff (peak 120K -> 40K: 66.7% drop, 80K delta) MUST trigger Signal B
      appendJsonl(transcriptB, {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        input_tokens: 10000,
        cache_read_tokens: 30000,
      });
      const resB = scanTranscriptIncremental(transcriptB, resSmallDrop.cursor);
      assert.equal(resB.compaction.detected, true);
      assert.equal(resB.compaction.signal, 'token_cliff');
      assert.equal(resB.compaction.epoch, 1);
      assert.equal(resB.compaction.tokensBefore, 120000);
      assert.equal(resB.compaction.tokensAfter, 40000);
      assert.equal(resB.cursor.writeGate.locked, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('triggers soft (160K), hard (210K), and 45-step checkpoint reminders once per cycle', () => {
    const tmp = makeTempDir('engram-watermarks-');
    const transcriptPath = path.join(tmp, 'wm.jsonl');

    try {
      let cursor = createDefaultCursor('conv-wm');
      cursor.codeWritesSinceCheckpoint = 2;

      // Soft watermark at 165K
      appendJsonl(transcriptPath, { step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 65000, cache_read_tokens: 100000 });
      const r1 = scanTranscriptIncremental(transcriptPath, cursor);
      assert.equal(r1.watermarkAlert, 'soft');

      // Second invocation at 170K must NOT re-fire soft watermark in same epoch
      appendJsonl(transcriptPath, { step_index: 6, type: 'PLANNER_RESPONSE', input_tokens: 70000, cache_read_tokens: 100000 });
      const r2 = scanTranscriptIncremental(transcriptPath, r1.cursor);
      assert.equal(r2.watermarkAlert, null);

      // Hard watermark at 215K
      appendJsonl(transcriptPath, { step_index: 7, type: 'PLANNER_RESPONSE', input_tokens: 115000, cache_read_tokens: 100000 });
      const r3 = scanTranscriptIncremental(transcriptPath, r2.cursor);
      assert.equal(r3.watermarkAlert, 'hard');

      // Deduped hard watermark
      appendJsonl(transcriptPath, { step_index: 8, type: 'PLANNER_RESPONSE', input_tokens: 120000, cache_read_tokens: 100000 });
      const r4 = scanTranscriptIncremental(transcriptPath, r3.cursor);
      assert.equal(r4.watermarkAlert, null);

      // 45-step fallback reminder
      appendJsonl(transcriptPath, { step_index: 46, type: 'GENERIC', content: 'ok' });
      const r5 = scanTranscriptIncremental(transcriptPath, r4.cursor);
      assert.equal(r5.stepCheckpointReminder, true);

      // Deduped on step 47
      appendJsonl(transcriptPath, { step_index: 47, type: 'GENERIC', content: 'ok' });
      const r6 = scanTranscriptIncremental(transcriptPath, r5.cursor);
      assert.equal(r6.stepCheckpointReminder, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('completes 100 incremental tail-reads with monotonically advancing byteOffset and average latency < 15ms', () => {
    const tmp = makeTempDir('engram-perf-');
    const transcriptPath = path.join(tmp, 'perf.jsonl');

    try {
      let cursor = createDefaultCursor('conv-perf');
      const seedLines = [];
      for (let i = 0; i < 50; i += 1) {
        seedLines.push(
          JSON.stringify({
            step_index: i,
            type: i % 2 === 0 ? 'PLANNER_RESPONSE' : 'GENERIC',
            input_tokens: 5000 + i * 200,
            cache_read_tokens: 10000 + i * 300,
          })
        );
      }
      fs.writeFileSync(transcriptPath, `${seedLines.join('\n')}\n`, 'utf8');
      cursor = scanTranscriptIncremental(transcriptPath, cursor).cursor;
      const initialOffset = cursor.byteOffset;

      let totalScanMs = 0;
      let prevOffset = initialOffset;
      const wfd = fs.openSync(transcriptPath, 'a');
      try {
        for (let i = 50; i < 150; i += 1) {
          if (i % 2 === 0) {
            fs.writeSync(
              wfd,
              `${JSON.stringify({
                step_index: i,
                type: 'PLANNER_RESPONSE',
                input_tokens: 8000 + i * 100,
                cache_read_tokens: 20000 + i * 150,
              })}\n`,
              null,
              'utf8'
            );
          }
          const t0 = performance.now();
          const scan = scanTranscriptIncremental(transcriptPath, cursor);
          totalScanMs += performance.now() - t0;
          cursor = scan.cursor;
          assert.ok(cursor.byteOffset >= prevOffset, 'byteOffset must advance monotonically');
          prevOffset = cursor.byteOffset;
        }
      } finally {
        fs.closeSync(wfd);
      }
      assert.ok(cursor.byteOffset > initialOffset);
      const avgMs = totalScanMs / 100;
      const maxAvgMs = (process.env.CI || process.platform === 'win32') ? 60 : 15;
      assert.ok(avgMs < maxAvgMs, `Expected avg incremental tail-read < ${maxAvgMs}ms, got ${avgMs.toFixed(2)}ms`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects step_index rewind across post-compaction, post-ack, pre-compaction, same-step edit, initialNumSteps shrink, and v1 legacy cursors', () => {
    const tmp = makeTempDir('engram-rewind-');
    const transcriptPath = path.join(tmp, 'rewind.jsonl');

    try {
      let cursor = createDefaultCursor('conv-rewind');

      // Forward timeline: compaction at step 43, prompt at 44, ack at 49, high tokens at 58
      appendJsonl(transcriptPath, { step_index: 42, type: 'PLANNER_RESPONSE', input_tokens: 40000, cache_read_tokens: 80000 });
      appendJsonl(transcriptPath, { step_index: 43, type: 'CHECKPOINT', status: 'DONE' });
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Original post-compact prompt</USER_REQUEST>' });
      const s1 = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 45 });
      assert.equal(s1.compaction.detected, true);
      assert.equal(s1.cursor.writeGate.locked, true);
      cursor = s1.cursor;
      // Simulate PreInvocation capsule injection at step 45 and PostToolUse ack at step 49
      cursor.compactionHistory[0].capsuleInjectedAtStep = 45;
      cursor.compactionHistory[0].ackedAtStep = 49;
      cursor.writeGate.locked = false;

      appendJsonl(transcriptPath, { step_index: 58, type: 'PLANNER_RESPONSE', input_tokens: 60000, cache_read_tokens: 90000 });
      cursor = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 59 }).cursor;
      assert.equal(cursor.lastStepIndex, 58);
      assert.equal(cursor.peakTokens, 150000);

      // Case 1: Rewind from 58 -> 44 (after compaction 43, before ack 49) -> MUST re-lock & require rehydrate
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Edited prompt after rewind</USER_REQUEST>' });
      const rwPostCompact = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 45 });
      assert.equal(rwPostCompact.rewind.detected, true);
      assert.equal(rwPostCompact.rewind.source, 'transcript_step');
      assert.equal(rwPostCompact.rewind.fromStep, 58);
      assert.equal(rwPostCompact.rewind.toStep, 44);
      assert.equal(rwPostCompact.rewind.needsRehydrate, true);
      assert.equal(rwPostCompact.cursor.writeGate.locked, true);
      assert.equal(rwPostCompact.cursor.writeGate.denyCount, 0);
      assert.equal(rwPostCompact.cursor.peakTokens, 0);
      assert.equal(rwPostCompact.cursor.compactionEpoch, 1);
      assert.equal(rwPostCompact.cursor.compactionHistory[0].ackedAtStep, null);

      // Subsequent lower-token PLANNER_RESPONSE after rewind must NOT false-trigger Signal B token_cliff
      cursor = rwPostCompact.cursor;
      cursor.compactionHistory[0].capsuleInjectedAtStep = 45;
      appendJsonl(transcriptPath, { step_index: 46, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 18000 });
      const afterRwPlanner = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 47 });
      assert.equal(afterRwPlanner.rewind.detected, false);
      assert.equal(afterRwPlanner.compaction.detected, false);
      assert.equal(afterRwPlanner.cursor.peakTokens, 30000);

      // Case 2: Same-step USER_INPUT edit (step 44 edited again while at step 44)
      cursor = afterRwPlanner.cursor;
      cursor.lastStepIndex = 44;
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Edited same step 44 again</USER_REQUEST>' });
      const rwSameStep = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 45 });
      assert.equal(rwSameStep.rewind.detected, true);
      assert.equal(rwSameStep.rewind.toStep, 44);
      assert.equal(rwSameStep.rewind.needsRehydrate, true);

      // Case 3: Rewind to post-ack (ack at 49, reached 58, rewind to 52) -> stays UNLOCKED, no rehydrate lock
      cursor = rwSameStep.cursor;
      cursor.compactionHistory[0].capsuleInjectedAtStep = 45;
      cursor.compactionHistory[0].ackedAtStep = 49;
      cursor.writeGate.locked = false;
      appendJsonl(transcriptPath, { step_index: 58, type: 'PLANNER_RESPONSE', input_tokens: 70000, cache_read_tokens: 80000 });
      cursor = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 59 }).cursor;
      appendJsonl(transcriptPath, { step_index: 52, type: 'USER_INPUT', content: '<USER_REQUEST>Edit after ack</USER_REQUEST>' });
      const rwPostAck = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 53 });
      assert.equal(rwPostAck.rewind.detected, true);
      assert.equal(rwPostAck.rewind.needsRehydrate, false);
      assert.equal(rwPostAck.cursor.writeGate.locked, false);
      assert.equal(rwPostAck.cursor.compactionEpoch, 1);

      // Case 4: Rewind to pre-compaction (step 20 < compaction 43) -> prunes compaction, unlocks gate, allows new compaction at step 30
      cursor = rwPostAck.cursor;
      cursor.writeGate.locked = true;
      appendJsonl(transcriptPath, { step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>Rewind before compaction</USER_REQUEST>' });
      const rwPreCompact = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 21 });
      assert.equal(rwPreCompact.rewind.detected, true);
      assert.equal(rwPreCompact.rewind.needsRehydrate, false);
      assert.equal(rwPreCompact.cursor.compactionEpoch, 0);
      assert.equal(rwPreCompact.cursor.lastCompactionStep, -1);
      assert.equal(rwPreCompact.cursor.compactionHistory.length, 0);
      assert.equal(rwPreCompact.cursor.writeGate.locked, false);

      // New CHECKPOINT at step 30 (< old step 43) must be detected cleanly
      appendJsonl(transcriptPath, { step_index: 30, type: 'CHECKPOINT', status: 'DONE' });
      const newCompact = scanTranscriptIncremental(transcriptPath, rwPreCompact.cursor, { initialNumSteps: 31 });
      assert.equal(newCompact.compaction.detected, true);
      assert.equal(newCompact.compaction.epoch, 1);
      assert.equal(newCompact.compaction.stepIndex, 30);
      assert.equal(newCompact.cursor.writeGate.locked, true);

      // Case 5: Secondary initialNumSteps shrink signal before transcript flush + no double-trigger after flush
      cursor = newCompact.cursor;
      cursor.compactionHistory[0].capsuleInjectedAtStep = 31;
      cursor.compactionHistory[0].ackedAtStep = 34;
      cursor.writeGate.locked = false;
      appendJsonl(transcriptPath, { step_index: 40, type: 'PLANNER_RESPONSE', input_tokens: 20000, cache_read_tokens: 20000 });
      cursor = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 41 }).cursor;

      // Host reports initialNumSteps shrank to 32 (rewindToStep = 31) before transcript line flushed
      const rwShrink = scanTranscriptIncremental(transcriptPath, cursor, { initialNumSteps: 32 });
      assert.equal(rwShrink.rewind.detected, true);
      assert.equal(rwShrink.rewind.source, 'initial_num_steps');
      assert.equal(rwShrink.rewind.toStep, 31);
      assert.equal(rwShrink.rewind.needsRehydrate, true);
      assert.equal(rwShrink.cursor.writeGate.locked, true);

      // When step 31 flushes on the next scan, it advances cleanly without double-triggering rewind
      appendJsonl(transcriptPath, { step_index: 31, type: 'USER_INPUT', content: '<USER_REQUEST>Flushed rewound prompt</USER_REQUEST>' });
      const afterFlush = scanTranscriptIncremental(transcriptPath, rwShrink.cursor, { initialNumSteps: 32 });
      assert.equal(afterFlush.rewind.detected, false);
      assert.equal(afterFlush.cursor.lastStepIndex, 31);

      // Case 6: Backward compatibility with v1 legacy cursor (no compactionHistory field)
      const legacyCursor = {
        version: 1,
        conversationId: 'conv-legacy',
        byteOffset: fs.statSync(transcriptPath).size,
        lastStepIndex: 58,
        lastCompactionStep: 43,
        compactionEpoch: 1,
        writeGate: { locked: false, lockedAtEpoch: 1, denyCount: 0, maxDenies: 3 },
      };
      appendJsonl(transcriptPath, { step_index: 44, type: 'USER_INPUT', content: '<USER_REQUEST>Legacy cursor rewind</USER_REQUEST>' });
      const rwLegacy = scanTranscriptIncremental(transcriptPath, legacyCursor, { initialNumSteps: 45 });
      assert.equal(rwLegacy.rewind.detected, true);
      assert.equal(rwLegacy.rewind.needsRehydrate, true);
      assert.equal(rwLegacy.cursor.writeGate.locked, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
