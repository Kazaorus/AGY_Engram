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

function provenance(item) {
  const fields = [`source=${item.source}`];
  if (item.source_step != null) fields.push(`step=${item.source_step}`);
  if (item.valid_until) fields.push(`until=${item.valid_until}`);
  if (item.verified_at) fields.push(`verified=${item.verified_at}`);
  if (item.git_head) fields.push(`git=${item.git_head}`);
  return `[${fields.join(' ')}]`;
}

// Rank the full active set before applying display limits. Ties keep newest-first order.
function rankMemories(store, tasks, modifiedFiles, branch, conversationId) {
  const active = tasks.filter(t => t.status === 'in_progress' || t.status === 'blocked');
  const priorities = new Set(active.map(t => t.id));
  const dependencies = new Set(active.flatMap(t => t.depends_on));
  const byId = new Map(tasks.map(t => [t.id, t]));
  for (const id of dependencies) {
    for (const dep of byId.get(id)?.depends_on || []) dependencies.add(dep);
  }
  const fileKey = file => {
    const absolute = path.resolve(store.context.rawRoot, file);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  const touched = new Set(modifiedFiles.map(fileKey));
  const score = item => {
    let value = priorities.has(item.task_id) ? 16 : dependencies.has(item.task_id) ? 8 : 0;
    if ((item.related_files || item.affected_files).some(f => touched.has(fileKey(f)))) value += 4;
    if (branch && item.branch === branch) value += 2;
    if (conversationId && item.source_conversation === conversationId) value++;
    return value;
  };
  return (items, limit) => items.map(item => ({ item, score: score(item) }))
    .sort((a, b) => b.score - a.score).slice(0, limit).map(entry => entry.item);
}

export function buildRecoveryCapsule(store, options = {}) {
  const maxChars = Math.max(500, Number(options.maxChars) || DEFAULT_CONFIG.capsuleMaxChars);
  const maxPinnedInvariants = Number(options.maxPinnedInvariants) || DEFAULT_CONFIG.maxPinnedInvariants;
  const includeGit = options.includeGit !== false;
  const traceLimit = Math.max(1, Number(options.includeTraceLimit) || 15);

  const conversationId = options.conversationId || null;
  const meta = store.getAllMeta(conversationId);
  const cursor = conversationId ? store.getCursor(conversationId) : null;
  const latestCompaction = store.getLatestCompactionEvent(options.conversationId || null);
  const compactionEpoch = options.compactionEpoch !== undefined
    ? Number(options.compactionEpoch)
    : (cursor?.compactionEpoch ?? latestCompaction?.epoch ?? Number(meta.last_ack_epoch || 0));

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
  const statusShort = gitInfo.statusShort ?? '';

  const invariants = store.listInvariants({ limit: -1 });
  const rules = invariants.map(inv => `- [${inv.pinned ? 'PINNED' : 'RULE'}][${inv.id}][${inv.scope}]${provenance(inv)} ${inv.content}`);
  const rulePage = offset => {
    const lines = [];
    let used = 0;
    for (const line of rules.slice(offset, offset + maxPinnedInvariants)) {
      // Explicit page reads may exceed the injection budget for one indivisible rule.
      if (lines.length && used + line.length + 100 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    const end = offset + lines.length;
    if (end < rules.length) lines.push(`Next: engram_rehydrate(invariant_offset=${end})`);
    return lines.join('\n') || '(no more invariants)';
  };
  if (Number.isSafeInteger(options.invariantOffset) && options.invariantOffset >= 0) {
    return rulePage(options.invariantOffset);
  }

  const allActiveTasks = store.listTasks({ includeArchived: false, limit: -1 });
  const inProgressTasks = allActiveTasks.filter((t) => t.status === 'in_progress');
  const doneTasks = allActiveTasks
    .filter((t) => t.status === 'done')
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const blocked = allActiveTasks.filter(t => t.status === 'blocked');
  const pendingOrInProgressCount = allActiveTasks.filter(
    (t) => t.status === 'pending' || t.status === 'in_progress'
  ).length;
  const readyTasks = store.getReadyTasks({ includeInProgress: false });
  const recentTraces = store.listAutoTrace({ limit: traceLimit, conversationId });
  const modifiedFiles = store.getModifiedFilesFromTrace({ limit: 25, conversationId });

  const rank = rankMemories(store, allActiveTasks, modifiedFiles, branch, conversationId);
  const failures = rank(store.listFailures({ limit: -1 }), 25);
  const decisions = rank(store.listDecisions({ limit: -1 }), 12);

  // Reserve the protocol, next step and overflow notice before admitting whole rules.
  const p0Lines = ['=== AGY ENGRAM GROUND-TRUTH RECOVERY CAPSULE ==='];
  if (conversationId) p0Lines.push(`conversation_id=${conversationId}`);
  if (options.writeGateLocked ?? cursor?.writeGate.locked) {
    p0Lines.push(`ACTION REQUIRED: Reconcile, then call engram_ack_rehydrate with conversation_id, recovery_id=${cursor?.writeGate.recoveryId || 'n/a'} and confirmed_next_action.`);
  }
  const next = meta.next_action ? `- Next Action: ${truncateLine(meta.next_action, Math.min(400, Math.floor(maxChars / 6)))}` : '';
  const p1 = ['## P1: Invariants & Red Lines'];
  const overflow = n => `- ${rules.length - n} omitted. Call engram_rehydrate(invariant_offset=${n}).`;
  const reserved = next.length + p1[0].length + (rules.length ? overflow(0).length : 16) + 20;
  const addHeader = line => {
    const available = maxChars - reserved - p0Lines.join('\n').length - 1;
    if (available > 24) p0Lines.push(truncateLine(line, available));
  };
  addHeader(`Workspace: ${store.context.canonicalRoot} (${store.context.workspaceId})`);
  addHeader(`Compaction Epoch: ${compactionEpoch} | Branch: ${branch} | Git HEAD: ${gitHead}`);
  if (options.rewindInfo) {
    addHeader(`REWIND DETECTED: Conversation rewound from step ${options.rewindInfo.fromStep} to step ${options.rewindInfo.toStep}.`);
  }
  const goal = options.goal ?? meta.initial_goal;
  if (goal) addHeader(`Initial Goal: ${truncateLine(goal, 1200)}`);
  if (options.relayAdvisory ?? (compactionEpoch >= 2 && pendingOrInProgressCount > 0)) {
    addHeader('[RELAY_ADVISORY] Multiple compactions with unfinished work. Consider a fresh-context relay.');
  }
  const header = p0Lines.join('\n');
  let n = 0;
  let used = header.length + reserved;
  for (const line of rules.slice(0, maxPinnedInvariants)) {
    if (used + line.length + 1 > maxChars) break;
    p1.push(line);
    used += line.length + 1;
    n++;
  }
  if (n < rules.length) p1.push(overflow(n));
  if (!rules.length) p1.push('- (none recorded)');
  const sections = [header, p1.join('\n')];
  if (next) sections.push(next);
  let currentLength = sections.join('\n\n').length;
  let budgetExhausted = false;
  const appendSection = (header, lines, share = 1) => {
    if (budgetExhausted || !lines || lines.length === 0) return false;
    const separatorLen = 2; // '\n\n'
    const budget = Math.floor((maxChars - currentLength - separatorLen) * share);
    if (budget <= 0) {
      budgetExhausted = share === 1;
      return false;
    }
    const fitted = fitSection(header, lines, budget);
    if (!fitted) {
      budgetExhausted = share === 1;
      return false;
    }
    sections.push(fitted);
    currentLength += separatorLen + fitted.length;
    const fullyFitted = fitted === `${header}\n${lines.join('\n')}`;
    if (!fullyFitted) {
      budgetExhausted = share === 1;
    }
    return fullyFitted;
  };

  // --- P2: Active Focus & Next Exact Anchor ---
  const p2Lines = [];
  if (meta.active_focus) {
    p2Lines.push(`- Active Focus: ${truncateLine(meta.active_focus, 400)}`);
  }
  for (const t of blocked) {
    p2Lines.push(`- [blocked] ${t.id}: ${truncateLine(t.title, 180)} | ${truncateLine(t.notes, 180)}`);
  }
  for (const t of inProgressTasks) {
    const notePart = t.notes ? ` | notes: ${truncateLine(t.notes, 180)}` : '';
    p2Lines.push(`- [in_progress] ${t.id}: ${truncateLine(t.title, 200)}${notePart}`);
  }
  appendSection('## P2: Active Focus & In-Progress Tasks', p2Lines);

  // --- P3: Verified Completed Checklist ---
  const p3Lines = doneTasks.filter(t => t.verified_by?.trim()).slice(0, 15).map((t) => {
    const verifyPart = t.verified_by ? ` (verified: ${truncateLine(t.verified_by, 160)})` : '';
    return `- [done] ${t.id}: ${truncateLine(t.title, 180)}${verifyPart}`;
  });
  // A long completed checklist should not crowd out the next task's constraints.
  const completionShare = failures.length || decisions.length ? 0.4 : 1;
  appendSection('## P3: Verified Completed Tasks', p3Lines, completionShare);
  appendSection('## P3: Unverified completions', doneTasks.filter(t => !t.verified_by?.trim())
    .slice(0, 8).map(t => `- [unverified] ${t.id}: ${truncateLine(t.title, 180)}`), completionShare);

  // --- P4: Failures & Rejected Approaches Ledger ---
  const p4Lines = failures.map((f) => {
    const unlessPart = f.do_not_retry_unless ? ` | Do not retry unless: ${truncateLine(f.do_not_retry_unless, 160)}` : '';
    const filesPart = f.related_files.length ? ` | files: ${f.related_files.slice(0, 4).join(', ')}` : '';
    return `- [${f.id}]${provenance(f)} Approach: ${truncateLine(f.approach, 160)} | Failed: ${truncateLine(f.why_failed, 200)}${unlessPart}${filesPart}`;
  });
  appendSection('## P4: Failures & Rejected Approaches', p4Lines, decisions.length ? 0.5 : 1);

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
  for (const dec of decisions) {
    const freshness = checkDecisionFreshness(dec, store.context.rawRoot);
    const reasons = freshness.staleFiles.map(s => `${s.file}(${s.reason})`);
    if (dec.git_head && gitHead !== 'n/a') {
      const recorded = dec.git_head.toLowerCase();
      const current = gitHead.toLowerCase();
      if (!recorded.startsWith(current) && !current.startsWith(recorded)) reasons.unshift('Git HEAD changed');
    }
    const staleTag = reasons.length ? ` [STALE: ${reasons.join(', ')} - re-read required]` : '';
    const filesPart = dec.affected_files.length ? ` [${dec.affected_files.slice(0, 4).join(', ')}]` : '';
    p5Lines.push(
      `- Decision [${dec.id}]${staleTag}${provenance(dec)}${filesPart}: ${truncateLine(dec.decision, 180)} — ${truncateLine(dec.rationale, 180)}`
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
  const meta = store.getAllMeta(options.conversationId);
  const invariants = store.listInvariants({ limit: -1 });
  const blocked = store.listTasks({ status: 'blocked', limit: 8 });
  const inProgress = store.listTasks({ status: 'in_progress', limit: 8 });
  const ready = store.getReadyTasks({ includeInProgress: false }).slice(0, 8);
  const files = store.getModifiedFilesFromTrace({ limit: 25, conversationId: options.conversationId });
  const rank = rankMemories(store, store.listTasks({ limit: -1 }), files, meta.current_branch, options.conversationId);
  const failures = rank(store.listFailures({ limit: -1 }), 5);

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

  if (invariants.length) {
    const block = [`Active Invariants (${invariants.length}):`];
    for (const inv of invariants) {
      const line = `- [${inv.id}]${provenance(inv)} ${inv.content}`;
      if (block.length > 10 || currentLength + block.join('\n').length + line.length + 80 > maxChars) {
        block.push(`More: engram_rehydrate(invariant_offset=${block.length - 1})`);
        break;
      }
      block.push(line);
    }
    sections.push(block.join('\n'));
    currentLength += sections.at(-1).length + 2;
  }

  const taskLines = [
    ...inProgress.map((t) => `- [in_progress] ${t.id}: ${truncateLine(t.title, 140)}`),
    ...blocked.map(t => `- [blocked] ${t.id}: ${truncateLine(t.title, 140)}`),
    ...ready.map((t) => `- [ready] ${t.id}: ${truncateLine(t.title, 140)}`),
  ];
  appendBlock('Active / Ready Tasks:', taskLines);

  appendBlock(
    `Active Failures (${failures.length}):`,
    failures.map((f) => `- [${f.id}]${provenance(f)} ${truncateLine(f.approach, 120)} -> ${truncateLine(f.why_failed, 140)}`)
  );

  const output = sections.join('\n\n');
  return output.length <= maxChars ? output : output.slice(0, maxChars);
}
