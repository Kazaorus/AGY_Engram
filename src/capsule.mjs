import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from './paths.mjs';

function runGit(workspaceRoot, args, timeoutMs = 1500) {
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

export function probeGitState(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(path.join(workspaceRoot, '.git'))) {
    return { isGitRepo: false, branch: null, head: null, statusShort: '' };
  }
  const branch = runGit(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = runGit(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const statusShort = runGit(workspaceRoot, ['status', '--short']) ?? '';
  return {
    isGitRepo: true,
    branch: branch || null,
    head: head || null,
    statusShort,
  };
}

export function checkDecisionFreshness(decision, workspaceRoot) {
  const staleFiles = [];
  const recordedMtimes = decision.file_mtimes && typeof decision.file_mtimes === 'object'
    ? decision.file_mtimes
    : {};
  const fileSet = new Set([
    ...(Array.isArray(decision.affected_files) ? decision.affected_files : []),
    ...Object.keys(recordedMtimes),
  ]);

  for (const filePath of fileSet) {
    if (!filePath || typeof filePath !== 'string') continue;
    const hasRecorded = Object.prototype.hasOwnProperty.call(recordedMtimes, filePath);
    if (!hasRecorded) continue;

    const recordedMtime = recordedMtimes[filePath];
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(workspaceRoot, filePath);

    let currentMtime = null;
    try {
      const stat = fs.statSync(absPath);
      currentMtime = stat.mtimeMs;
    } catch {
      currentMtime = null;
    }

    if (typeof recordedMtime === 'number') {
      if (currentMtime === null) {
        staleFiles.push({ file: filePath, reason: 'missing' });
      } else if (Math.abs(currentMtime - recordedMtime) > 1) {
        staleFiles.push({ file: filePath, reason: 'modified' });
      }
    } else if (recordedMtime === null && currentMtime !== null) {
      staleFiles.push({ file: filePath, reason: 'created' });
    }
  }

  return {
    stale: staleFiles.length > 0,
    staleFiles,
  };
}

function truncateLine(text, maxLen) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  if (maxLen <= 3) return normalized.slice(0, maxLen);
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function fitSection(header, lines, budget) {
  if (budget <= 0 || lines.length === 0) return '';
  const full = `${header}\n${lines.join('\n')}`;
  if (full.length <= budget) {
    return full;
  }

  const truncationNote = '- ... (truncated to stay within capsule budget)';
  if (header.length + 1 + truncationNote.length > budget) {
    return '';
  }

  const kept = [header];
  let used = header.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const remainingForMore = budget - used - 1 - truncationNote.length - 1;
    if (line.length <= remainingForMore) {
      kept.push(line);
      used += 1 + line.length;
    } else {
      if (kept.length === 1) {
        if (remainingForMore < 24) {
          return '';
        }
        kept.push(truncateLine(line, remainingForMore));
        used += 1 + kept[kept.length - 1].length;
      }
      kept.push(truncationNote);
      return kept.join('\n');
    }
  }

  return kept.join('\n');
}

export function buildRecoveryCapsule(store, options = {}) {
  const maxChars = Math.max(500, Number(options.maxChars) || DEFAULT_CONFIG.capsuleMaxChars);
  const maxPinnedInvariants = Number(options.maxPinnedInvariants) || DEFAULT_CONFIG.maxPinnedInvariants;
  const includeGit = options.includeGit !== false;
  const traceLimit = Math.max(1, Number(options.includeTraceLimit) || 15);

  const meta = store.getAllMeta();
  const latestCompaction = store.getLatestCompactionEvent(options.conversationId || null);
  const compactionEpoch = options.compactionEpoch !== undefined
    ? Number(options.compactionEpoch)
    : (latestCompaction?.epoch ?? Number(meta.last_ack_epoch || 0));

  const gitInfo = includeGit
    ? probeGitState(store.context.rawRoot)
    : {
        isGitRepo: false,
        branch: meta.current_branch || null,
        head: meta.git_head || null,
        statusShort: meta.git_status || '',
      };

  const branch = gitInfo.branch || meta.current_branch || 'n/a';
  const gitHead = gitInfo.head || meta.git_head || 'n/a';
  const statusShort = gitInfo.statusShort || meta.git_status || '';

  const invariants = store.listInvariants({ activeOnly: true, limit: maxPinnedInvariants });
  const allActiveTasks = store.listTasks({ includeArchived: false, limit: 200 });
  const inProgressTasks = allActiveTasks.filter((t) => t.status === 'in_progress');
  const doneTasks = allActiveTasks
    .filter((t) => t.status === 'done')
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const pendingOrInProgressCount = allActiveTasks.filter(
    (t) => t.status === 'pending' || t.status === 'in_progress'
  ).length;
  const readyTasks = store.getReadyTasks({ includeInProgress: false });
  const failures = store.listFailures({ activeOnly: true, limit: 25 });
  const decisions = store.listDecisions({ activeOnly: true, limit: 25 });
  const recentTraces = store.listAutoTrace({ limit: traceLimit });
  const modifiedFiles = store.getModifiedFilesFromTrace({ limit: 25 });

  // --- P0: Recovery Protocol Header & Initial Goal (never truncated) ---
  const p0Lines = [
    '=== AGY ENGRAM GROUND-TRUTH RECOVERY CAPSULE ===',
    `Workspace: ${store.context.canonicalRoot} (${store.context.workspaceId})`,
    `Compaction Epoch: ${compactionEpoch} | Branch: ${branch} | Git HEAD: ${gitHead}`,
  ];
  if (meta.initial_goal) {
    p0Lines.push(`Initial Goal: ${meta.initial_goal}`);
  }
  if (options.rewindInfo) {
    p0Lines.push(
      `REWIND DETECTED: Conversation rewound from step ${options.rewindInfo.fromStep} to step ${options.rewindInfo.toStep}. Re-injected Ground-Truth capsule for compaction epoch ${compactionEpoch}.`
    );
  }
  if (options.writeGateLocked) {
    p0Lines.push(
      'ACTION REQUIRED: Context compaction detected. Reconcile this Ground-Truth capsule against your compacted summary, note any dropped details, and call `engram_ack_rehydrate` to unlock code writes.'
    );
  }
  const shouldRelayAdvise = options.relayAdvisory ?? (compactionEpoch >= 2 && pendingOrInProgressCount > 0);
  if (shouldRelayAdvise) {
    p0Lines.push(
      '[RELAY_ADVISORY] Multiple compactions occurred with unfinished tasks remaining. Consider offloading heavy subtasks to fresh subagents or running `scripts/agy-relay.mjs` for fresh-context relay.'
    );
  }
  const p0Section = p0Lines.join('\n');

  // --- P1: Pinned Invariants & Red Lines (up to 15, zero truncation of content) ---
  let p1Section = '';
  if (invariants.length > 0) {
    const invLines = invariants.map((inv) => {
      const tag = inv.pinned ? 'PINNED' : 'RULE';
      return `- [${tag}][${inv.id}][${inv.scope}] ${inv.content}`;
    });
    p1Section = `## P1: Invariants & Red Lines (${invariants.length})\n${invLines.join('\n')}`;
  } else {
    p1Section = '## P1: Invariants & Red Lines\n- (none recorded)';
  }

  const sections = [p0Section, p1Section];
  let currentLength = sections.join('\n\n').length;

  // Absolute ceiling safety guard only if P0+P1 alone exceed maxChars
  if (currentLength > maxChars) {
    return sections.join('\n\n').slice(0, maxChars);
  }

  let budgetExhausted = false;
  const appendSection = (header, lines) => {
    if (budgetExhausted || !lines || lines.length === 0) return false;
    const separatorLen = 2; // '\n\n'
    const budget = maxChars - currentLength - separatorLen;
    if (budget <= 0) {
      budgetExhausted = true;
      return false;
    }
    const fitted = fitSection(header, lines, budget);
    if (!fitted) {
      budgetExhausted = true;
      return false;
    }
    sections.push(fitted);
    currentLength += separatorLen + fitted.length;
    const fullyFitted = fitted === `${header}\n${lines.join('\n')}`;
    if (!fullyFitted) {
      budgetExhausted = true;
    }
    return fullyFitted;
  };

  // --- P2: Active Focus & Next Exact Anchor ---
  const p2Lines = [];
  if (meta.active_focus) {
    p2Lines.push(`- Active Focus: ${truncateLine(meta.active_focus, 400)}`);
  }
  if (meta.next_action) {
    p2Lines.push(`- Next Action: ${truncateLine(meta.next_action, 400)}`);
  }
  for (const t of inProgressTasks) {
    const notePart = t.notes ? ` | notes: ${truncateLine(t.notes, 180)}` : '';
    p2Lines.push(`- [in_progress] ${t.id}: ${truncateLine(t.title, 200)}${notePart}`);
  }
  appendSection('## P2: Active Focus & In-Progress Tasks', p2Lines);

  // --- P3: Verified Completed Checklist ---
  const p3Lines = doneTasks.slice(0, 15).map((t) => {
    const verifyPart = t.verified_by ? ` (verified: ${truncateLine(t.verified_by, 160)})` : '';
    return `- [done] ${t.id}: ${truncateLine(t.title, 180)}${verifyPart}`;
  });
  appendSection('## P3: Verified Completed Tasks', p3Lines);

  // --- P4: Failures & Rejected Approaches Ledger ---
  const p4Lines = failures.map((f) => {
    const unlessPart = f.do_not_retry_unless ? ` | Do not retry unless: ${truncateLine(f.do_not_retry_unless, 160)}` : '';
    const filesPart = f.related_files.length ? ` | files: ${f.related_files.slice(0, 4).join(', ')}` : '';
    return `- [${f.id}] Approach: ${truncateLine(f.approach, 160)} | Failed: ${truncateLine(f.why_failed, 200)}${unlessPart}${filesPart}`;
  });
  appendSection('## P4: Failures & Rejected Approaches', p4Lines);

  // --- P5: Mechanical Ground Truth & Decision Freshness ---
  const p5Lines = [];
  if (modifiedFiles.length > 0) {
    p5Lines.push(`- Observed Modified Files: ${modifiedFiles.slice(0, 15).join(', ')}`);
  }
  if (statusShort) {
    const statusLines = statusShort.split(/\r?\n/).filter(Boolean).slice(0, 15);
    p5Lines.push(`- Git Status: ${statusLines.join(' ; ')}`);
  }
  const commandTraces = recentTraces.filter((t) => t.command).slice(0, 5);
  if (commandTraces.length > 0) {
    for (const tr of commandTraces) {
      const outcome = tr.ok ? 'PASS' : 'FAIL';
      const errPart = !tr.ok && tr.error_summary ? ` (${truncateLine(tr.error_summary, 120)})` : '';
      p5Lines.push(`- Cmd [${outcome}]: ${truncateLine(tr.command, 160)}${errPart}`);
    }
  }
  for (const dec of decisions.slice(0, 12)) {
    const freshness = checkDecisionFreshness(dec, store.context.rawRoot);
    const staleTag = freshness.stale
      ? ` [STALE: ${freshness.staleFiles.map((s) => `${s.file}(${s.reason})`).join(', ')} - re-read required]`
      : '';
    const filesPart = dec.affected_files.length ? ` [${dec.affected_files.slice(0, 4).join(', ')}]` : '';
    p5Lines.push(
      `- Decision [${dec.id}]${filesPart}: ${truncateLine(dec.decision, 180)} — ${truncateLine(dec.rationale, 180)}${staleTag}`
    );
  }
  appendSection('## P5: Mechanical Ground Truth & Freshness Check', p5Lines);

  // --- P6: Ready Task Queue & Archive Hint ---
  const p6Lines = readyTasks.slice(0, 12).map((t) => {
    const prio = t.priority ? ` (p=${t.priority})` : '';
    return `- [ready] ${t.id}${prio}: ${truncateLine(t.title, 180)}`;
  });
  p6Lines.push('- Archive Hint: Call `engram_search` to recall archived tasks, retired invariants, past decisions, or full trace logs.');
  appendSection('## P6: Ready Queue & Archive Search', p6Lines);

  const output = sections.join('\n\n');
  return output.length <= maxChars ? output : output.slice(0, maxChars);
}

export function buildColdStartSummary(store, options = {}) {
  const maxChars = Math.max(400, Number(options.maxChars) || DEFAULT_CONFIG.coldStartMaxChars);
  const meta = store.getAllMeta();
  const invariants = store.listInvariants({ activeOnly: true, limit: 10 });
  const inProgress = store.listTasks({ status: 'in_progress', limit: 8 });
  const ready = store.getReadyTasks({ includeInProgress: false }).slice(0, 8);
  const failures = store.listFailures({ activeOnly: true, limit: 5 });

  const headerLines = [
    '=== AGY ENGRAM COLD-START SUMMARY ===',
    `Workspace: ${store.context.canonicalRoot} (${store.context.workspaceId})`,
  ];
  if (meta.active_focus) {
    headerLines.push(`Active Focus: ${truncateLine(meta.active_focus, 200)}`);
  }
  if (meta.next_action) {
    headerLines.push(`Next Action: ${truncateLine(meta.next_action, 200)}`);
  }
  headerLines.push('Tip: Call `engram_rehydrate` to fetch the complete Ground-Truth recovery capsule.');

  const sections = [headerLines.join('\n')];
  let currentLength = sections[0].length;

  const appendBlock = (title, lines) => {
    if (!lines.length) return;
    const budget = maxChars - currentLength - 2;
    if (budget <= 0) return;
    const fitted = fitSection(title, lines, budget);
    if (fitted) {
      sections.push(fitted);
      currentLength += 2 + fitted.length;
    }
  };

  appendBlock(
    `Pinned Invariants (${invariants.length}):`,
    invariants.map((inv) => `- [${inv.id}] ${inv.content}`)
  );

  const taskLines = [
    ...inProgress.map((t) => `- [in_progress] ${t.id}: ${truncateLine(t.title, 140)}`),
    ...ready.map((t) => `- [ready] ${t.id}: ${truncateLine(t.title, 140)}`),
  ];
  appendBlock('Active / Ready Tasks:', taskLines);

  appendBlock(
    `Active Failures (${failures.length}):`,
    failures.map((f) => `- [${f.id}] ${truncateLine(f.approach, 120)} -> ${truncateLine(f.why_failed, 140)}`)
  );

  const output = sections.join('\n\n');
  return output.length <= maxChars ? output : output.slice(0, maxChars);
}
