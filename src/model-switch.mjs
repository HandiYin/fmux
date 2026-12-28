// Zero-cost trajectory stall detection + DeepSeek Flash model handoff/return controller.
// Pure Node.js ESM, no third-party dependencies.
import { resolveDeepSeekKey } from './highlight.mjs';

export const STALL_FAIL_REPEATS = 4;
export const STALL_ERROR_WINDOW = 10;
export const STALL_ERROR_COUNT = 6;
export const STALL_REPEAT_WINDOW = 15;
export const STALL_REPEAT_COUNT = 3;
export const STALL_MINUTES = 10;
export const STALL_CALLS = 20;

const PROGRESS_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'write',
  'edit',
]);

// Pure bookkeeping/wait/schedule tools that never edit files but are legitimate repeated
// calls (progress checklists, task boundaries, waiting/scheduling). Never treat them as
// repeated_action stuck loops.
const NON_ACTION_REPEAT_TOOL_NAMES = new Set([
  'update_steps',
  'todo_write',
  'todowrite',
  'update_plan',
  'task_boundary',
  'manage_task',
  'schedule',
  'wait',
]);

function isNonActionRepeatToolName(name) {
  const n = normalizeName(name);
  if (!n) return false;
  if (NON_ACTION_REPEAT_TOOL_NAMES.has(n)) return true;
  const parts = n.split(/::|__|[.:/\\]/).filter(Boolean);
  const tail = parts.length ? parts[parts.length - 1] : n;
  return NON_ACTION_REPEAT_TOOL_NAMES.has(tail);
}

const FAILURE_RE = /error|failed|exit code [1-9]|exception|traceback|ENOENT|ERR_/i;
const BENIGN_ZERO_RE = /\b0\s+(?:failed|failures?|errors?)\b|\bfail(?:ed|s)?\s*[:=]?\s*0\b|\berrors?\s*[:=]?\s*0\b/i;

function toNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase();
}

function normalizeSummary(summary) {
  return String(summary ?? '').replace(/\s+/g, ' ').trim();
}

function callKey(name, summary) {
  return `${normalizeName(name)}\u0000${normalizeSummary(summary)}`;
}

function isProgressToolName(name) {
  const n = normalizeName(name);
  if (!n) return false;
  if (PROGRESS_TOOL_NAMES.has(n)) return true;
  const tail = n.split(/[.:/\\]/).pop();
  return PROGRESS_TOOL_NAMES.has(tail);
}

function toolCallOutcome(tl) {
  if (!tl || typeof tl !== 'object') return 'unknown';
  if (tl.isError === true || tl.is_error === true || tl.failed === true || tl.ok === false) return 'failed';
  const exitRaw = tl.exitCode ?? tl.exit_code;
  if (exitRaw !== undefined && exitRaw !== null && exitRaw !== '') {
    const code = Number(exitRaw);
    if (Number.isFinite(code)) return code === 0 ? 'success' : 'failed';
  }
  const statusRaw = String(tl.status ?? tl.outcome ?? '').trim().toLowerCase();
  if (statusRaw) {
    if (statusRaw === 'error' || statusRaw === 'failed' || statusRaw === 'fail' || statusRaw === 'failure') return 'failed';
    if (statusRaw === 'ok' || statusRaw === 'success' || statusRaw === 'succeeded' || statusRaw === 'completed' || statusRaw === 'done') return 'success';
  }
  if (tl.isError === false || tl.is_error === false || tl.failed === false || tl.ok === true) return 'success';
  // Check explicit result/output payload only when no status field was provided; NEVER scan tool input (args/command/summary).
  if (tl.output !== undefined || tl.result !== undefined) {
    const outputText = String(tl.output ?? tl.result ?? '');
    if (outputText) {
      if (BENIGN_ZERO_RE.test(outputText)) return 'success';
      if (FAILURE_RE.test(outputText)) return 'failed';
      return 'success';
    }
  }
  return 'unknown';
}

function isFailedToolCall(tl) {
  return toolCallOutcome(tl) === 'failed';
}

function isProgressCall(call) {
  if (call.outcome !== 'success') return false;
  if (isProgressToolName(call.name)) return true;
  const combined = `${call.name || ''} ${call.summary || ''}`;
  if (/\bgit\s+commit\b/i.test(combined)) return true;
  return false;
}

function tsOf(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['ts', 'timestamp', 'time', 'at', 'updatedAt', 'created_at', 'createdAt']) {
    const v = obj[k];
    if (v instanceof Date && Number.isFinite(v.getTime())) return v.getTime();
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

// `updatedAt` moves while the same turn is still growing; stable first-touch timestamps
// (`ts`/`created_at`/...) identify which turn a window entry belongs to.
function hasStableTurnTs(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const k of ['ts', 'timestamp', 'time', 'at', 'created_at', 'createdAt']) {
    const v = obj[k];
    if (v == null || v === '') continue;
    if (v instanceof Date && Number.isFinite(v.getTime())) return true;
    if (typeof v === 'number' && Number.isFinite(v)) return true;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v))) return true;
  }
  return false;
}

function isTurnLike(item) {
  if (!item || typeof item !== 'object') return false;
  return Array.isArray(item.tools)
    || Array.isArray(item.toolCalls)
    || 'prompt' in item
    || Array.isArray(item.texts)
    || Array.isArray(item.thoughts)
    || Number.isFinite(Number(item.toolCount));
}

function declaredToolCount(item) {
  if (!item || typeof item !== 'object') return 0;
  const values = [item.toolCount, item.toolsCount, item.tool_calls_count]
    .map((v) => Math.floor(Number(v)))
    .filter((n) => Number.isFinite(n) && n > 0);
  return values.length ? Math.max(...values) : 0;
}

// Flatten both fmux transcript turns and flat tool-event arrays into normalized calls.
function collectCalls(input, options = {}) {
  const { fallbackTs = null, currentTurnOnly = false } = options;
  const calls = [];
  const turnTimestamps = [];
  const turnStats = [];
  const rawTurns = Array.isArray(input) ? input : [];
  const arr = (currentTurnOnly && rawTurns.length > 0 && rawTurns.some(isTurnLike))
    ? (() => {
      const last = rawTurns[rawTurns.length - 1];
      if (!last || typeof last !== 'object') return [];
      const isFinished = last.completed === true || last.done === true || last.finished === true
        || last.status === 'completed' || last.status === 'done' || last.status === 'idle'
        || Boolean(last.endedAt || last.completedAt || last.finishedAt);
      return isFinished ? [] : [last];
    })()
    : rawTurns;
  const fallback = fallbackTs != null && Number.isFinite(Number(fallbackTs)) ? Number(fallbackTs) : null;
  let totalCalls = 0;
  let omittedCalls = 0;
  let turnIndex = 0;
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    if (isTurnLike(item)) {
      const rawTurnTs = tsOf(item);
      const turnTs = rawTurnTs != null ? rawTurnTs : fallback;
      if (turnTs != null) turnTimestamps.push(turnTs);
      const tools = Array.isArray(item.tools)
        ? item.tools
        : (Array.isArray(item.toolCalls) ? item.toolCalls : []);
      const callStart = calls.length;
      for (const tl of tools) {
        if (!tl || typeof tl !== 'object') continue;
        const name = tl.name ?? tl.tool ?? tl.toolName ?? '';
        const summary = tl.summary ?? tl.output ?? tl.args ?? tl.command ?? '';
        const outcome = toolCallOutcome(tl);
        const call = {
          name: normalizeName(name),
          rawName: String(name || ''),
          summary: normalizeSummary(summary),
          key: callKey(name, summary),
          outcome,
          failed: outcome === 'failed',
          ts: tsOf(tl) ?? turnTs,
          turnIndex,
        };
        call.progress = isProgressCall(call);
        calls.push(call);
      }
      const callEnd = calls.length;
      const declared = declaredToolCount(item);
      const count = Math.max(tools.length, declared);
      const omitted = Math.max(0, count - tools.length);
      totalCalls += count;
      if (omitted > 0) omittedCalls += omitted;

      let explicitKey = '';
      for (const k of ['id', 'turnId', 'turnKey', 'uuid']) {
        if (item[k] != null && String(item[k]).trim()) {
          explicitKey = `id:${String(item[k]).trim()}`;
          break;
        }
      }
      // Internal stats only need a positional ordinal; never embed prompt/text content.
      const key = explicitKey || `idx:${turnIndex}`;
      turnStats.push({ key, count, omitted, callStart, callEnd, ts: turnTs, stableTs: hasStableTurnTs(item) });
      turnIndex += 1;
    } else if (typeof item.name === 'string' || item.type === 'tool' || item.tool) {
      const name = item.name ?? item.tool ?? item.toolName ?? '';
      const summary = item.summary ?? item.output ?? item.args ?? item.command ?? '';
      const outcome = toolCallOutcome(item);
      const call = {
        name: normalizeName(name),
        rawName: String(name || ''),
        summary: normalizeSummary(summary),
        key: callKey(name, summary),
        outcome,
        failed: outcome === 'failed',
        ts: tsOf(item) ?? fallback,
        turnIndex: -1,
      };
      call.progress = isProgressCall(call);
      calls.push(call);
      totalCalls += 1;
    }
  }
  if (!turnStats.length && totalCalls > 0) {
    turnStats.push({ key: 'flat', count: totalCalls, omitted: 0, callStart: 0, callEnd: calls.length, ts: tsOf(arr[0]) ?? fallback, stableTs: hasStableTurnTs(arr[0]) });
  }
  return { calls, turnTimestamps, totalCalls, omittedCalls, turnStats };
}

export function detectTrajectoryStall(turns = [], options = {}) {
  const now = toNumber(options.now, Date.now());
  const failRepeats = toNumber(options.failRepeats, STALL_FAIL_REPEATS);
  const errorWindow = Math.max(1, toNumber(options.errorWindow, STALL_ERROR_WINDOW));
  const errorCount = toNumber(options.errorCount, STALL_ERROR_COUNT);
  const repeatWindow = Math.max(1, toNumber(options.repeatWindow, STALL_REPEAT_WINDOW));
  const repeatCount = toNumber(options.repeatCount, STALL_REPEAT_COUNT);
  const stallMinutes = toNumber(options.stallMinutes, STALL_MINUTES);
  const stallCalls = toNumber(options.stallCalls, STALL_CALLS);

  const { calls, turnTimestamps, turnStats, totalCalls } = collectCalls(turns, {
    fallbackTs: options.fallbackTs != null ? options.fallbackTs : null,
    currentTurnOnly: Boolean(options.currentTurnOnly),
  });

  // A later successful execution of the same command or any newer valid progress call
  // supersedes old failures so they neither stick nor raise stale alerts.
  let latestProgressIdx = -1;
  const lastSuccessByIdx = new Map();
  for (let i = 0; i < calls.length; i += 1) {
    if (calls[i].progress) latestProgressIdx = i;
    if (!calls[i].failed && calls[i].outcome === 'success') lastSuccessByIdx.set(calls[i].key, i);
  }
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    if (!call.failed) continue;
    const recoveredByProgress = latestProgressIdx > i;
    const recoveredBySuccess = (lastSuccessByIdx.get(call.key) ?? -1) > i;
    call.recoveredFailure = recoveredByProgress || recoveredBySuccess;
  }
  const effectiveCalls = calls.filter((c) => !c.recoveredFailure);
  const failedCalls = effectiveCalls.filter((c) => c.failed).length;
  const progressCalls = calls.filter((c) => c.progress).length;

  // (a) repeated_failure: same normalized call fails repeatedly without an intervening success.
  const streaks = new Map();
  let maxFailureStreak = 0;
  let repeatedFailureKey = '';
  for (const call of calls) {
    if (call.recoveredFailure) continue;
    if (call.outcome === 'unknown') continue;
    if (!call.failed) {
      streaks.clear();
      continue;
    }
    const next = (streaks.get(call.key) || 0) + 1;
    streaks.set(call.key, next);
    if (next > maxFailureStreak) {
      maxFailureStreak = next;
      if (next >= failRepeats) repeatedFailureKey = call.key;
    }
  }

  // (b) invalid_actions: recent window has too many failures.
  const recentForErrors = calls.slice(-errorWindow);
  const recentFailureCount = recentForErrors.filter((c) => c.failed && !c.recoveredFailure).length;

  // (c) repeated_action: recent window has no progress and repeats the identical call.
  const recentForRepeat = effectiveCalls.slice(-repeatWindow);
  const recentProgressCount = recentForRepeat.filter((c) => c.progress).length;
  const counts = new Map();
  let topRepeatCount = 0;
  let topRepeatKey = '';
  for (const call of recentForRepeat) {
    // Ignore pure checklist/wait/schedule tool names (namespace prefixes stripped).
    if (isNonActionRepeatToolName(call.name)) continue;
    const n = (counts.get(call.key) || 0) + 1;
    counts.set(call.key, n);
    if (n > topRepeatCount) {
      topRepeatCount = n;
      topRepeatKey = call.key;
    }
  }

  // (d) no_progress: elapsed time since last progress (or first timestamped record) and calls since.
  let lastProgressIdx = -1;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i].progress) {
      lastProgressIdx = i;
      break;
    }
  }
  let lastProgressAt = null;
  let callsSinceProgress = 0;
  let elapsedMs = 0;
  if (lastProgressIdx >= 0) {
    lastProgressAt = calls[lastProgressIdx].ts;
    callsSinceProgress = calls.length - lastProgressIdx - 1;
    // Strictly count only calls that happened after the last successful progress. Omitted/truncated
    // calls in the same or earlier turns precede the retained tail tools and must never be added.
    for (const stat of turnStats) {
      if (!stat || !stat.count || !stat.omitted) continue;
      const start = Number.isFinite(Number(stat.callStart)) ? Number(stat.callStart) : 0;
      if (start > lastProgressIdx) callsSinceProgress += stat.omitted;
    }
  } else {
    lastProgressAt = calls.find((c) => c.ts != null)?.ts
      ?? turnTimestamps.find((t) => t != null)
      ?? null;
    callsSinceProgress = Math.max(calls.length, totalCalls);
  }
  if (lastProgressAt == null && lastProgressIdx < 0 && turnTimestamps.length) {
    lastProgressAt = Math.min(...turnTimestamps);
  }
  if (lastProgressAt != null) elapsedMs = Math.max(0, now - lastProgressAt);
  else if (lastProgressIdx >= 0) {
    // No progress timestamp at all: fall back to the first timestamped record.
    lastProgressAt = calls.find((c) => c.ts != null)?.ts ?? turnTimestamps.find((t) => t != null) ?? null;
    if (lastProgressAt != null) elapsedMs = Math.max(0, now - lastProgressAt);
  }

  const stats = {
    totalCalls,
    failedCalls,
    progressCalls,
    maxFailureStreak,
    recentFailureCount,
    recentProgressCount,
    topRepeatCount,
    lastProgressAt,
    callsSinceProgress,
    elapsedMs,
  };

  if (maxFailureStreak >= failRepeats) {
    const toolName = String(repeatedFailureKey || '').split('\u0000')[0] || 'tool';
    return {
      signal: 'repeated_failure',
      detail: redactSecrets(`${toolName} 连续失败 ${maxFailureStreak} 次`),
      severity: 'high',
      stats,
      dedupeKey: redactSecrets(`repeated_failure:${toolName}`),
    };
  }

  if (recentFailureCount >= errorCount) {
    const detail = `最近 ${recentForErrors.length} 次工具调用中有 ${recentFailureCount} 次失败`;
    return {
      signal: 'invalid_actions',
      detail: redactSecrets(detail),
      severity: 'high',
      stats,
      dedupeKey: redactSecrets(`invalid_actions:${lastProgressAt ?? ''}:${recentForErrors.length}`),
    };
  }

  if (recentForRepeat.length > 0 && recentProgressCount === 0 && topRepeatCount >= repeatCount) {
    const toolName = String(topRepeatKey || '').split('\u0000')[0] || 'tool';
    return {
      signal: 'repeated_action',
      detail: redactSecrets(`${toolName} 重复调用 ${topRepeatCount} 次且无文件进展`),
      severity: 'medium',
      stats,
      dedupeKey: redactSecrets(`repeated_action:${toolName}`),
    };
  }

  if (lastProgressAt != null && elapsedMs >= stallMinutes * 60_000 && callsSinceProgress >= stallCalls) {
    const detail = `已 ${Math.floor(elapsedMs / 60_000)} 分钟无文件改动或提交，期间累计 ${callsSinceProgress} 次工具调用`;
    return {
      signal: 'no_progress',
      detail: redactSecrets(detail),
      severity: 'medium',
      stats,
      dedupeKey: redactSecrets(`no_progress:${lastProgressAt}`),
    };
  }

  return null;
}

export const detectStall = detectTrajectoryStall;

const AGY_SLUG_FAMILIES = [
  { re: /\bgemini[- ]4[- ]neon\b/i, slug: 'gemini-4-neon' },
  { re: /\bgemini[- ]4[- ]carbon\b/i, slug: 'gemini-4-carbon' },
  { re: /\bgemini[- ]4[- ]argon\b/i, slug: 'gemini-4-argon' },
  { re: /\bgemini[- ]4[- ]hydrogen\b/i, slug: 'gemini-4-hydrogen' },
  { re: /\bgemini[- ]3\.?8[- ]flash\b/i, slug: 'gemini-3.8-flash' },
  { re: /\bclaude[- ]opus[- ]5[.-]5\b/i, slug: 'claude-opus-5-5' },
  { re: /\bclaude[- ]sonnet[- ]5[.-]5\b/i, slug: 'claude-sonnet-5-5' },
];
const FORMAT_EFFORT_RE = /^(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;

function normalizeEffort(effort, fallback = '') {
  const s = String(effort || '').trim().toLowerCase();
  if (FORMAT_EFFORT_RE.test(s)) return s;
  const fb = String(fallback || '').trim().toLowerCase();
  return FORMAT_EFFORT_RE.test(fb) ? fb : '';
}

function inferEffortFromRaw(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(?:[-·\s])(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i);
  return m ? m[1].toLowerCase() : '';
}

function normalizeAgyModel(raw, effort = '') {
  const s = String(raw || '').trim();
  const eff = normalizeEffort(effort, '');
  if (!s) return eff ? `gemini-4-neon-${eff}` : '';
  let base = '';
  for (const fam of AGY_SLUG_FAMILIES) {
    if (fam.re.test(s)) {
      base = fam.slug;
      break;
    }
  }
  const embedded = inferEffortFromRaw(s);
  const finalEffort = embedded || eff;
  if (base) return finalEffort ? `${base}-${finalEffort}` : base;
  let cleaned = s
    .replace(/\s*[·]\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!cleaned) return '';
  if (finalEffort && !new RegExp(`[-_]${finalEffort}$`, 'i').test(cleaned)) cleaned = `${cleaned}-${finalEffort}`;
  return cleaned;
}

function normalizeCodexModel(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/\s*[·]\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '').trim();
  s = s.replace(/\s+--reasoning=\S+$/i, '').trim();
  return s.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
}

function normalizeClaudeModel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/\bopus\b/i.test(s) || /claude[- ]?opus/i.test(s)) return 'opus';
  if (/\bsonnet\b/i.test(s) || /claude[- ]?sonnet/i.test(s)) return 'sonnet';
  return s.split(/[·]/)[0].trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
}

function makeSwitchTarget(model, effort, commands, label) {
  const list = (Array.isArray(commands) ? commands : [commands])
    .map((c) => String(c || '').trim())
    .filter(Boolean);
  return {
    model,
    effort,
    command: list[0] || '',
    commands: list,
    label,
  };
}

export function resolveSwitchTarget(kind, currentModel = '', currentEffort = '', direction = 'downshift', original = null) {
  const k = normalizeName(kind);
  const model = String(currentModel || '').trim();
  const effort = String(currentEffort || '').trim().toLowerCase();
  const origModel = String(original?.model || '').trim();
  const origEffort = String(original?.effort || '').trim().toLowerCase();

  if (direction === 'upshift') {
    if (k === 'agy') {
      const targetEffort = normalizeEffort(origEffort, inferEffortFromRaw(origModel) || 'high');
      const targetModel = normalizeAgyModel(origModel, targetEffort) || `gemini-4-neon-${targetEffort}`;
      const currentModelNorm = normalizeAgyModel(model, normalizeEffort(effort, inferEffortFromRaw(model) || ''));
      const currentEffortNorm = normalizeEffort(effort, inferEffortFromRaw(model) || '');
      const commands = [];
      if (!currentModelNorm || currentModelNorm !== targetModel) commands.push(`/model ${targetModel}`);
      else if (targetEffort && targetEffort !== currentEffortNorm) commands.push(`/effort ${targetEffort}`);
      if (!commands.length) commands.push(`/model ${targetModel}`);
      return makeSwitchTarget(
        targetModel,
        targetEffort,
        commands,
        targetModel === 'gemini-4-neon-high' ? 'Gemini 4 Neon · high' : `${targetModel} · ${targetEffort}`,
      );
    }
    if (k === 'codex') {
      const targetEffort = normalizeEffort(origEffort, inferEffortFromRaw(origModel) || 'high');
      const slug = normalizeCodexModel(origModel) || 'gpt-6.3-astra';
      const command = `/model ${slug} --reasoning=${targetEffort}`;
      return makeSwitchTarget(slug, targetEffort, [command], `${slug} · ${targetEffort}`);
    }
    if (k === 'claude') {
      const targetModel = normalizeClaudeModel(origModel) || 'opus';
      const targetEffort = normalizeEffort(origEffort, inferEffortFromRaw(origModel) || 'high');
      const currentModelNorm = normalizeClaudeModel(model);
      const currentEffortNorm = normalizeEffort(effort, inferEffortFromRaw(model) || '');
      const commands = [];
      if (currentModelNorm !== targetModel) commands.push(`/model ${targetModel}`);
      if (targetEffort && currentEffortNorm !== targetEffort) commands.push(`/effort ${targetEffort}`);
      if (!commands.length) commands.push(`/model ${targetModel}`);
      const display = targetModel.toLowerCase() === 'opus'
        ? 'Claude Opus'
        : targetModel.toLowerCase() === 'sonnet'
          ? 'Claude Sonnet'
          : targetModel;
      return makeSwitchTarget(targetModel, targetEffort, commands, display);
    }
    if (k === 'dsh') {
      if (!origModel) return null;
      const targetEffort = normalizeEffort(origEffort, 'high');
      return makeSwitchTarget(origModel, targetEffort, [`/model ${origModel}`], `${origModel} · ${targetEffort}`);
    }
    return null;
  }

  // downshift
  if (k === 'agy') {
    const currentEffortNorm = normalizeEffort(effort, inferEffortFromRaw(model) || '');
    const slug = normalizeAgyModel(model, currentEffortNorm);
    const isFlash = /flash/i.test(model) || /flash/i.test(slug);
    if (isFlash && (currentEffortNorm === 'low' || /-low$/i.test(slug))) return null;
    if (!isFlash) {
      return makeSwitchTarget(
        'gemini-3.8-flash-medium',
        'medium',
        ['/model gemini-3.8-flash-medium'],
        'Gemini 3.8 Flash · medium',
      );
    }
    const baseFlash = slug.replace(/-(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i, '');
    const targetModel = baseFlash ? `${baseFlash}-low` : 'gemini-3.8-flash-low';
    return makeSwitchTarget(targetModel, 'low', ['/effort low'], 'Flash · low');
  }
  if (k === 'codex') {
    const currentEffortNorm = normalizeEffort(effort, inferEffortFromRaw(model) || '');
    if (currentEffortNorm === 'low' || /-low$/i.test(model)) return null;
    const slug = normalizeCodexModel(model) || 'gpt-6.3-astra';
    const command = `/model ${slug} --reasoning=low`;
    return makeSwitchTarget(slug, 'low', [command], `${slug} · low`);
  }
  if (k === 'claude') {
    const lower = model.toLowerCase();
    const currentModelNorm = normalizeClaudeModel(model);
    const currentEffortNorm = normalizeEffort(effort, inferEffortFromRaw(model) || '');
    if (/opus/i.test(lower)) {
      const commands = [];
      if (currentModelNorm !== 'sonnet') commands.push('/model sonnet');
      if (currentEffortNorm !== 'medium') commands.push('/effort medium');
      if (!commands.length) commands.push('/model sonnet');
      return makeSwitchTarget('sonnet', 'medium', commands, 'Claude Sonnet');
    }
    if (/sonnet/i.test(lower)) {
      if (currentEffortNorm === 'low' || effort === 'low') return null;
      const commands = [];
      if (currentModelNorm && currentModelNorm !== 'sonnet') commands.push('/model sonnet');
      if (currentEffortNorm !== 'low') commands.push('/effort low');
      if (!commands.length) return null;
      return makeSwitchTarget('sonnet', 'low', commands, 'Sonnet · low');
    }
    return null;
  }
  if (k === 'dsh') {
    return null;
  }
  return null;
}

function truncateChars(value, max) {
  const s = String(value ?? '');
  const limit = Math.max(0, Number(max) || 0);
  if (s.length <= limit) return s;
  if (limit <= 1) return s.slice(0, limit);
  return `${s.slice(0, limit - 1)}…`;
}

export const MAX_TASK_PROMPT_CHARS = 4000;

function redactSecrets(value) {
  return String(value ?? '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._~+/=-]{4,}/gi, '[REDACTED]')
    .replace(/\bpj_token_[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]')
    .replace(
      /(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|ACCESS_KEY)\s*[:=]\s*(?:"(?:\\(?:[\s\S]|$)|[^"\\\r\n])*(?:"|(?=\r?\n|$))|'(?:\\(?:[\s\S]|$)|[^'\\\r\n])*(?:'|(?=\r?\n|$))|[^\s'",;]+)/gi,
      '<KEY>=[REDACTED]',
    );
}

const STALL_SIGNAL_SET = new Set(['repeated_failure', 'invalid_actions', 'repeated_action', 'no_progress']);
const STALL_SEVERITY_SET = new Set(['high', 'medium', 'low']);
const STALL_STAT_KEYS = [
  'totalCalls',
  'failedCalls',
  'progressCalls',
  'maxFailureStreak',
  'recentFailureCount',
  'recentProgressCount',
  'topRepeatCount',
  'lastProgressAt',
  'callsSinceProgress',
  'elapsedMs',
];
const SAFE_STALL_TOKEN_RE = /^[A-Za-z0-9_.:\/-]{1,40}$/;

function sanitizeStallStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const key of STALL_STAT_KEYS) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = n;
  }
  return out;
}

function safeStallToolToken(value) {
  const s = String(value ?? '').trim();
  if (!SAFE_STALL_TOKEN_RE.test(s)) return '';
  if (redactSecrets(s) !== s) return '';
  return s;
}

// Rebuild stall detail/dedupeKey strictly from whitelisted counts and a short tool token.
// Legacy states could embed raw shell commands or credentials in detail/dedupeKey; anything
// that does not match the canonical safe templates is reduced to safe fields only.
function rebuildSafeStallFields(signal, rawDetail, rawKey, stats) {
  const detailText = String(rawDetail ?? '').trim();
  const keyText = String(rawKey ?? '').trim();
  if (signal === 'repeated_failure') {
    let tool = '';
    let count = 0;
    const m = /^(\S+)\s+连续失败\s+(\d+)\s+次$/.exec(detailText);
    if (m) {
      tool = safeStallToolToken(m[1]);
      if (tool) count = Number(m[2]);
    }
    if (!Number.isFinite(count) || count <= 0) {
      const c = /连续失败\s*(\d+)\s*次/.exec(detailText);
      count = c ? Number(c[1]) : 0;
    }
    if (!tool) {
      const km = /^repeated_failure:(\S+)$/.exec(keyText);
      if (km) tool = safeStallToolToken(km[1]);
    }
    if (!tool) tool = 'tool';
    if (!Number.isFinite(count) || count <= 0) count = Number(stats.maxFailureStreak) || 0;
    if (!Number.isFinite(count) || count <= 0) return null;
    return {
      detail: redactSecrets(`${tool} 连续失败 ${count} 次`),
      dedupeKey: redactSecrets(`repeated_failure:${tool}`),
    };
  }
  if (signal === 'invalid_actions') {
    let total = 0;
    let fails = 0;
    const m = /^最近\s*(\d+)\s*次工具调用中有\s*(\d+)\s*次失败$/.exec(detailText);
    if (m) {
      total = Number(m[1]);
      fails = Number(m[2]);
    }
    const km = /^invalid_actions:(\d*):(\d+)$/.exec(keyText);
    if (!Number.isFinite(fails) || fails <= 0) fails = Number(stats.recentFailureCount) || 0;
    if (!Number.isFinite(total) || total <= 0) total = (km ? Number(km[2]) : 0) || fails;
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(fails) || fails <= 0) return null;
    let lastProgressAt = '';
    if (stats.lastProgressAt !== undefined && stats.lastProgressAt !== null && Number.isFinite(Number(stats.lastProgressAt))) {
      lastProgressAt = String(Number(stats.lastProgressAt));
    } else if (km && km[1]) {
      lastProgressAt = km[1];
    }
    return {
      detail: redactSecrets(`最近 ${total} 次工具调用中有 ${fails} 次失败`),
      dedupeKey: redactSecrets(`invalid_actions:${lastProgressAt}:${total}`),
    };
  }
  if (signal === 'repeated_action') {
    let tool = '';
    let count = 0;
    const m = /^(\S+)\s+重复调用\s+(\d+)\s+次且无文件进展$/.exec(detailText);
    if (m) {
      tool = safeStallToolToken(m[1]);
      if (tool) count = Number(m[2]);
    }
    if (!Number.isFinite(count) || count <= 0) {
      const c = /重复调用\s*(\d+)\s*次/.exec(detailText);
      count = c ? Number(c[1]) : 0;
    }
    if (!tool) {
      const km = /^repeated_action:(\S+)$/.exec(keyText);
      if (km) tool = safeStallToolToken(km[1]);
    }
    if (!tool) tool = 'tool';
    if (!Number.isFinite(count) || count <= 0) count = Number(stats.topRepeatCount) || 0;
    if (!Number.isFinite(count) || count <= 0) return null;
    return {
      detail: redactSecrets(`${tool} 重复调用 ${count} 次且无文件进展`),
      dedupeKey: redactSecrets(`repeated_action:${tool}`),
    };
  }
  if (signal === 'no_progress') {
    let minutes = null;
    let calls = 0;
    const m = /^已\s*(\d+)\s*分钟无文件改动或提交，期间累计\s*(\d+)\s*次工具调用$/.exec(detailText);
    if (m) {
      minutes = Number(m[1]);
      calls = Number(m[2]);
    }
    const km = /^no_progress:(\d+)$/.exec(keyText);
    if (!Number.isFinite(calls) || calls <= 0) calls = Number(stats.callsSinceProgress) || 0;
    if (minutes == null || !Number.isFinite(minutes)) {
      const fallback = Math.max(0, Math.floor((Number(stats.elapsedMs) || 0) / 60000));
      minutes = fallback;
    }
    if (!Number.isFinite(calls) || calls <= 0) return null;
    let lastProgressAt = '';
    if (stats.lastProgressAt !== undefined && stats.lastProgressAt !== null && Number.isFinite(Number(stats.lastProgressAt))) {
      lastProgressAt = String(Number(stats.lastProgressAt));
    } else if (km) {
      lastProgressAt = km[1];
    }
    return {
      detail: redactSecrets(`已 ${minutes} 分钟无文件改动或提交，期间累计 ${calls} 次工具调用`),
      dedupeKey: redactSecrets(`no_progress:${lastProgressAt}`),
    };
  }
  return null;
}

export function sanitizeLastStall(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const signal = String(raw.signal || '');
  if (!STALL_SIGNAL_SET.has(signal)) return null;
  const stats = sanitizeStallStats(raw.stats);
  const fields = rebuildSafeStallFields(
    signal,
    String(raw.detail ?? raw.reason ?? ''),
    String(raw.dedupeKey ?? ''),
    stats,
  );
  if (!fields) return null;
  const severity = STALL_SEVERITY_SET.has(String(raw.severity || ''))
    ? String(raw.severity)
    : ((signal === 'repeated_failure' || signal === 'invalid_actions') ? 'high' : 'medium');
  const rawAt = Number(raw.at);
  const at = Number.isFinite(rawAt) && rawAt > 0 ? rawAt : 0;
  return {
    signal,
    detail: fields.detail,
    severity,
    dedupeKey: fields.dedupeKey,
    stats,
    at,
  };
}

export function sanitizeStallAlertEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const meta = event.meta && typeof event.meta === 'object' && !Array.isArray(event.meta) ? event.meta : {};
  let signal = STALL_SIGNAL_SET.has(String(meta.signal || '')) ? String(meta.signal) : '';
  if (!signal) {
    const m = /\b(repeated_failure|invalid_actions|repeated_action|no_progress)\b/.exec(String(event.summary || ''));
    if (m) signal = m[1];
  }
  if (!signal) signal = 'stall';
  const stats = sanitizeStallStats(meta.stats);
  const rawDetail = String(meta.detail ?? meta.reason ?? event.summary ?? '');
  const fields = rebuildSafeStallFields(signal, rawDetail, String(meta.dedupeKey ?? ''), stats);
  const detail = fields ? fields.detail : `检测到轨迹卡死信号 ${signal}`;
  const severity = STALL_SEVERITY_SET.has(String(meta.severity || ''))
    ? String(meta.severity)
    : ((signal === 'repeated_failure' || signal === 'invalid_actions') ? 'high' : 'medium');
  const sessionName = redactSecrets(String(meta.sessionName || '').trim()).slice(0, 120);
  const sessionKey = redactSecrets(String(meta.sessionKey || '').trim()).slice(0, 120);
  const actor = redactSecrets(String(event.actor || sessionName || sessionKey || '').trim()).slice(0, 120);
  return {
    ...event,
    actor,
    summary: `轨迹卡死告警 [${sessionName || sessionKey || 'session'}] ${signal}: ${detail}`,
    meta: {
      sessionKey,
      sessionName,
      signal,
      severity,
      detail,
    },
  };
}

export function sanitizeTaskPrompt(value, maxChars = MAX_TASK_PROMPT_CHARS) {
  return truncateChars(redactSecrets(String(value ?? '')), maxChars);
}

function extractTaskPrompt(turns = []) {
  const arr = Array.isArray(turns) ? turns : [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.prompt === 'string' && item.prompt.trim()) return item.prompt.trim();
  }
  return '';
}

function collectTexts(turns = []) {
  const arr = Array.isArray(turns) ? turns : [];
  const texts = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object' || !isTurnLike(item)) continue;
    for (const key of ['texts']) {
      const list = Array.isArray(item[key]) ? item[key] : [];
      for (const text of list) {
        const s = normalizeSummary(text);
        if (s) texts.push(s);
      }
    }
  }
  return texts;
}

export function renderCompactTrajectory(turns = [], { maxSteps = 40, maxChars = 16000 } = {}) {
  const stepLimit = Math.max(0, Math.floor(toNumber(maxSteps, 40)));
  const charLimit = Math.max(1, Math.floor(toNumber(maxChars, 16000)));
  const arr = Array.isArray(turns) ? turns : [];
  const lines = [];
  const taskPrompt = sanitizeTaskPrompt(extractTaskPrompt(arr), MAX_TASK_PROMPT_CHARS);
  if (taskPrompt) lines.push(`任务目标: ${truncateChars(taskPrompt, 2000)}`);

  const texts = collectTexts(arr).slice(-3);
  if (texts.length) {
    lines.push('最近文本:');
    for (const text of texts) lines.push(`- ${truncateChars(redactSecrets(text), 400)}`);
  }

  const { calls } = collectCalls(arr);
  const recentCalls = stepLimit > 0 ? calls.slice(-stepLimit) : [];
  if (recentCalls.length) {
    lines.push('最近工具调用:');
    for (const call of recentCalls) {
      const failed = call.failed ? ' [FAILED]' : '';
      lines.push(`- ${call.name || 'tool'}: ${truncateChars(redactSecrets(call.summary), 300)}${failed}`);
    }
  }

  const out = lines.join('\n');
  if (out.length <= charLimit) return out;
  const marker = '\n...[已截断]...\n';
  if (charLimit <= marker.length + 4) return truncateChars(out, charLimit);
  const headBudget = Math.min(2000, Math.floor((charLimit - marker.length) * 0.4));
  const tailBudget = charLimit - marker.length - headBudget;
  let truncated = `${out.slice(0, headBudget)}${marker}${out.slice(out.length - tailBudget)}`;
  if (truncated.length > charLimit) truncated = truncateChars(truncated, charLimit);
  return truncated;
}

function resolveApiKeyFor(apiKey) {
  return resolveDeepSeekKey(apiKey || '');
}

function abortError() {
  const err = new Error('模型切换条件已变化，中止外派请求');
  err.code = 'MODEL_SWITCH_ABORTED';
  return err;
}

function proceedAllowed(canProceed) {
  if (typeof canProceed !== 'function') return true;
  try {
    return Boolean(canProceed());
  } catch {
    return false;
  }
}

async function requestDeepSeek({
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  system,
  user,
  maxTokens = 600,
  json = true,
  canProceed = null,
}) {
  const key = resolveApiKeyFor(apiKey);
  if (!key) throw new Error('缺少 DeepSeek API Key');
  const fetcher = fetchImpl || globalThis.fetch;
  if (typeof fetcher !== 'function') throw new Error('fetch 不可用');
  const url = `${String(baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const modelName = String(model || 'deepseek-flash');
  const tryModels = modelName === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-chat'] : [modelName];
  let lastErr = null;

  for (const m of tryModels) {
    if (!proceedAllowed(canProceed)) {
      lastErr = abortError();
      break;
    }
    const payload = {
      model: m,
      temperature: 0.1,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    if (json) payload.response_format = { type: 'json_object' };

    let timer = null;
    const controller = fetcher === globalThis.fetch && typeof AbortController === 'function'
      ? new AbortController()
      : null;
    if (controller) {
      timer = setTimeout(() => controller.abort(), 15_000);
      timer.unref?.();
    }
    try {
      const init = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(payload),
      };
      if (controller) init.signal = controller.signal;
      // Re-check immediately before every outbound request (including 404 backup-model fallback).
      if (!proceedAllowed(canProceed)) throw abortError();
      const res = await fetcher(url, init);
      if (res && res.ok) {
        const data = typeof res.json === 'function' ? await res.json() : res;
        const content = data?.choices?.[0]?.message?.content
          ?? data?.choices?.[0]?.text
          ?? data?.content
          ?? '';
        return { content, model: m };
      }
      const status = res?.status;
      lastErr = new Error(`DeepSeek HTTP ${status || 'error'}`);
      if (status !== 400 && status !== 404) break;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (lastErr?.code === 'MODEL_SWITCH_ABORTED') break;
      break;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('DeepSeek 请求失败');
}

function parseJsonObject(content) {
  if (content && typeof content === 'object' && !Array.isArray(content)) return content;
  const raw = String(content ?? '').trim();
  if (!raw) throw new Error('空响应');
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('响应中未找到 JSON');
  const parsed = JSON.parse(match[0]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 不是对象');
  return parsed;
}

function coerceBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === '0') return false;
  }
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function errorMessage(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return truncateChars(msg.replace(/\s+/g, ' ').trim() || '未知错误', 160);
}

export async function judgeModelHandoff({
  taskPrompt: rawTaskPrompt = '',
  turns = [],
  currentModel = '',
  kind = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  canProceed = null,
} = {}) {
  try {
    if (!proceedAllowed(canProceed)) {
      return {
        handoff: false,
        phase: 'aborted',
        reason: '模型切换条件已变化，中止裁判',
        source: 'aborted',
        aborted: true,
      };
    }
    const trajectory = renderCompactTrajectory(turns, { maxSteps: 40, maxChars: 16000 });
    const taskPrompt = sanitizeTaskPrompt(rawTaskPrompt, MAX_TASK_PROMPT_CHARS);
    const prompt = [
      '你是模型交接裁判。判断当前剩余工作是否已进入低推理密度的常规执行阶段（方案已确定、测试已跑通，剩余仅为批量修改、补测试、整理文档）。',
      `当前 Agent: ${kind || 'unknown'}；当前模型: ${currentModel || 'unknown'}。`,
      '只返回严格 JSON（简体中文）：{"handoff": true 或 false, "phase": "简短阶段名", "reason": "20-80字理由"}。',
      '规则：仅在方案明确且剩余工作机械、无需高层架构权衡或未知故障排查时 handoff=true；否则 false。',
      '',
      `任务目标：\n${taskPrompt || '（未提供）'}`,
      '',
      `近期轨迹：\n${trajectory || '（无）'}`,
    ].join('\n');
    const { content, model: usedModel } = await requestDeepSeek({
      apiKey,
      baseUrl,
      model,
      fetchImpl,
      system: '你是严谨的模型交接裁判，只输出合法 JSON，全部使用简体中文。',
      user: prompt,
      maxTokens: 500,
      json: true,
      canProceed,
    });
    const parsed = parseJsonObject(content);
    const handoff = coerceBool(parsed.handoff);
    if (handoff === null) throw new Error('响应缺少 handoff 布尔字段');
    return {
      handoff,
      phase: typeof parsed.phase === 'string' && parsed.phase.trim() ? truncateChars(parsed.phase.trim(), 60) : 'unknown',
      reason: typeof parsed.reason === 'string' ? truncateChars(parsed.reason.trim(), 240) : '',
      source: `deepseek:${usedModel}`,
    };
  } catch (err) {
    if (err?.code === 'MODEL_SWITCH_ABORTED') {
      return {
        handoff: false,
        phase: 'aborted',
        reason: '模型切换条件已变化，中止裁判',
        source: 'aborted',
        aborted: true,
      };
    }
    return {
      handoff: false,
      phase: 'fallback',
      reason: `裁判不可用，保守不交接：${errorMessage(err)}`,
      source: 'fallback',
    };
  }
}

export async function judgeModelReturn({
  taskPrompt: rawTaskPrompt = '',
  turns = [],
  brief = '',
  currentModel = '',
  kind = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  canProceed = null,
} = {}) {
  try {
    if (!proceedAllowed(canProceed)) {
      return {
        handback: false,
        phase: 'aborted',
        reason: '模型切换条件已变化，中止裁判',
        source: 'aborted',
        aborted: true,
      };
    }
    const trajectory = renderCompactTrajectory(turns, { maxSteps: 40, maxChars: 16000 });
    const taskPrompt = sanitizeTaskPrompt(rawTaskPrompt, MAX_TASK_PROMPT_CHARS);
    const prompt = [
      '你是模型回升裁判。当前由轻量模型继续执行任务，请判断是否需要交回强模型。',
      '需要交回（handback=true）的情形：轻量模型已卡住（重复失败、原地打转）、结果质量明显退化，或遇到新的架构/关键设计决策、超出常规执行范围的问题。',
      `当前 Agent: ${kind || 'unknown'}；当前模型: ${currentModel || 'unknown'}。`,
      '只返回严格 JSON（简体中文）：{"handback": true 或 false, "phase": "简短阶段名", "reason": "20-80字理由"}。',
      '',
      `任务目标：\n${taskPrompt || '（未提供）'}`,
      brief ? `\n交接简报：\n${truncateChars(redactSecrets(brief), 3000)}` : '',
      '',
      `近期轨迹：\n${trajectory || '（无）'}`,
    ].join('\n');
    const { content, model: usedModel } = await requestDeepSeek({
      apiKey,
      baseUrl,
      model,
      fetchImpl,
      system: '你是严谨的模型回升裁判，只输出合法 JSON，全部使用简体中文。',
      user: prompt,
      maxTokens: 500,
      json: true,
      canProceed,
    });
    const parsed = parseJsonObject(content);
    const handback = coerceBool(parsed.handback);
    if (handback === null) throw new Error('响应缺少 handback 布尔字段');
    return {
      handback,
      phase: typeof parsed.phase === 'string' && parsed.phase.trim() ? truncateChars(parsed.phase.trim(), 60) : 'unknown',
      reason: typeof parsed.reason === 'string' ? truncateChars(parsed.reason.trim(), 240) : '',
      source: `deepseek:${usedModel}`,
    };
  } catch (err) {
    if (err?.code === 'MODEL_SWITCH_ABORTED') {
      return {
        handback: false,
        phase: 'aborted',
        reason: '模型切换条件已变化，中止裁判',
        source: 'aborted',
        aborted: true,
      };
    }
    return {
      handback: true,
      phase: 'fallback',
      reason: `回升裁判不可用，保守交回强模型：${errorMessage(err)}`,
      source: 'fallback',
    };
  }
}

function localHandbackNote({ turns = [], brief = '' } = {}) {
  const arr = Array.isArray(turns) ? turns : [];
  const { calls } = collectCalls(arr);
  const texts = collectTexts(arr);
  const lastCall = calls[calls.length - 1] || null;
  const lastProgress = [...calls].reverse().find((c) => c.progress) || null;
  const lastFailed = [...calls].reverse().find((c) => c.failed) || null;
  const goal = extractTaskPrompt(arr);

  let done;
  if (lastProgress) {
    done = `已通过 ${lastProgress.name} 推进：${lastProgress.summary}`;
  } else if (texts.length) {
    done = texts[texts.length - 1];
  } else if (brief) {
    done = brief;
  } else if (goal) {
    done = `已接收任务：${goal}`;
  } else {
    done = '暂无明确完成记录';
  }

  const state = lastCall
    ? `最近调用 ${lastCall.name || 'tool'}：${lastCall.summary || '无摘要'}（共 ${calls.length} 次调用）`
    : `轨迹共 ${arr.length} 条记录，暂未提取到工具调用`;

  const open = lastFailed
    ? `最近失败 ${lastFailed.name || 'tool'}：${lastFailed.summary || '未知错误'}`
    : '暂无明确未解决阻塞项';

  const unverified = '交接后需重新运行相关测试并复核改动';

  const note = [
    `已完成：${truncateChars(redactSecrets(done), 60)}`,
    `当前状态：${truncateChars(redactSecrets(state), 60)}`,
    `未解决：${truncateChars(redactSecrets(open), 65)}`,
    `未核验项：${truncateChars(redactSecrets(unverified), 45)}`,
  ].join('\n');
  return truncateChars(note, 300);
}

export async function buildHandbackNote({
  turns = [],
  brief: rawBrief = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  canProceed = null,
} = {}) {
  try {
    if (!proceedAllowed(canProceed)) return localHandbackNote({ turns, brief: rawBrief });
    const taskPrompt = sanitizeTaskPrompt(extractTaskPrompt(turns), MAX_TASK_PROMPT_CHARS);
    const brief = redactSecrets(rawBrief);
    const trajectory = renderCompactTrajectory(turns, { maxSteps: 30, maxChars: 10000 });
    const prompt = [
      '请用简体中文生成一份不超过300字的交接摘要，供强模型接手。',
      '必须包含四个短段落：已完成、当前状态、未解决、未核验项。',
      '只输出摘要正文，不要 Markdown 标题，不要编造轨迹中不存在的信息。',
      '',
      `任务目标：\n${taskPrompt || '（未提供）'}`,
      brief ? `\n已有简报：\n${truncateChars(brief, 2000)}` : '',
      '',
      `近期轨迹：\n${trajectory || '（无）'}`,
    ].join('\n');
    const { content } = await requestDeepSeek({
      apiKey,
      baseUrl,
      model,
      fetchImpl,
      system: '你是简洁准确的交接摘要助手，全部使用简体中文。',
      user: prompt,
      maxTokens: 450,
      json: false,
      canProceed,
    });
    let text = '';
    if (content && typeof content === 'object') {
      text = content.summary ?? content.note ?? content.content ?? '';
    } else {
      text = String(content ?? '');
    }
    text = text.trim();
    if (!text && content && typeof content === 'object') text = JSON.stringify(content);
    if (!text) throw new Error('空摘要响应');
    // If a model returns a JSON payload, prefer its summary field when present.
    if (/^\{[\s\S]*\}$/.test(text)) {
      try {
        const obj = JSON.parse(text);
        const candidate = obj.summary ?? obj.note ?? obj.content ?? obj.text;
        if (typeof candidate === 'string' && candidate.trim()) text = candidate.trim();
      } catch {
        // keep raw text
      }
    }
    text = text.replace(/^```[a-zA-Z]*\s*|\s*```$/g, '').trim();
    if (!text) throw new Error('空摘要响应');
    return truncateChars(text, 300);
  } catch {
    return localHandbackNote({ turns, brief: rawBrief });
  }
}

function deepClone(value) {
  if (value == null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function normalizeSession(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const nonNegInt = (value) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const lastIndex = Number.isFinite(Number(s.lastTurnIndex)) ? Math.floor(Number(s.lastTurnIndex)) : -1;
  const rawStepTotal = Number.isFinite(Number(s.stepTotal))
    ? Number(s.stepTotal)
    : (Number.isFinite(Number(s.totalSteps)) ? Number(s.totalSteps) : 0);
  const seenTurnCount = nonNegInt(s.seenTurnCount ?? s.lastTurnCount);
  const lastTurnCount = nonNegInt(s.lastTurnCount ?? s.seenTurnCount);
  const lastTurnTs = Number.isFinite(Number(s.lastTurnTs)) && Number(s.lastTurnTs) > 0 ? Number(s.lastTurnTs) : 0;
  // Pure positional/integer cursor state only: legacy prompt-keyed count tables (turnCounts /
  // turnToolCounts / any string key) are intentionally dropped and never persisted or snapshotted.
  return {
    paneInstanceId: typeof s.paneInstanceId === 'string' ? s.paneInstanceId : '',
    switchedDown: s.switchedDown === true,
    originalModel: typeof s.originalModel === 'string' ? s.originalModel : '',
    originalEffort: typeof s.originalEffort === 'string' ? s.originalEffort : '',
    currentTarget: s.currentTarget && typeof s.currentTarget === 'object' ? deepClone(s.currentTarget) : null,
    lastJudgedCalls: Number.isFinite(Number(s.lastJudgedCalls)) ? Number(s.lastJudgedCalls) : 0,
    stepTotal: Math.max(0, rawStepTotal),
    cursorBaselineSet: s.cursorBaselineSet === true,
    seenTurnCount,
    lastTurnIndex: lastIndex >= 0 ? lastIndex : -1,
    lastTurnTs,
    lastTurnToolCount: nonNegInt(s.lastTurnToolCount),
    lastTurnCount,
    fallbackStartAt: Number.isFinite(Number(s.fallbackStartAt)) ? Number(s.fallbackStartAt) : 0,
    lastStall: sanitizeLastStall(s.lastStall),
    switches: Array.isArray(s.switches) ? s.switches.map((x) => deepClone(x)) : [],
    estimatedSavedCalls: Number.isFinite(Number(s.estimatedSavedCalls)) ? Number(s.estimatedSavedCalls) : 0,
    cooldownUntil: Number.isFinite(Number(s.cooldownUntil)) ? Number(s.cooldownUntil) : 0,
  };
}

export class ModelSwitchController {
  constructor({
    state = {},
    judgeEvery = 10,
    cooldownMs = 120000,
    apiKey = '',
    baseUrl = 'https://api.deepseek.com/v1',
    model = 'deepseek-flash',
    fetchImpl = globalThis.fetch,
  } = {}) {
    const st = state && typeof state === 'object' ? state : {};
    this.enabled = st.enabled === true;
    this.mode = st.mode === 'bidirectional' ? 'bidirectional' : 'one_way';
    const stateJudgeEvery = Number(st.judgeEvery);
    this.judgeEvery = Number.isFinite(stateJudgeEvery) && stateJudgeEvery >= 1
      ? Math.floor(stateJudgeEvery)
      : (Number.isFinite(Number(judgeEvery)) && Number(judgeEvery) >= 1 ? Math.floor(Number(judgeEvery)) : 10);
    const stateCooldown = Number(st.cooldownMs);
    this.cooldownMs = Number.isFinite(stateCooldown) && stateCooldown >= 0
      ? stateCooldown
      : Math.max(0, toNumber(cooldownMs, 120000));
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.model = model;
    this.fetchImpl = fetchImpl;
    this.sessions = {};
    if (st.sessions && typeof st.sessions === 'object') {
      for (const [key, value] of Object.entries(st.sessions)) {
        this.sessions[key] = normalizeSession(value);
      }
    }
  }

  getConfig() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      judgeEvery: this.judgeEvery,
    };
  }

  setConfig(patch = {}) {
    if (patch.enabled !== undefined) this.enabled = patch.enabled === true;
    if (patch.mode !== undefined) {
      this.mode = patch.mode === 'bidirectional' ? 'bidirectional' : 'one_way';
    }
    if (patch.judgeEvery !== undefined) {
      const n = Math.floor(Number(patch.judgeEvery));
      if (Number.isFinite(n) && n >= 1) this.judgeEvery = n;
    }
    return this.getConfig();
  }

  _session(sessionKey, paneInstanceId = '') {
    const key = String(sessionKey || 'default');
    const pane = String(paneInstanceId || '').trim();
    const existing = this.sessions[key];
    if (!existing) {
      this.sessions[key] = normalizeSession({ paneInstanceId: pane });
      return this.sessions[key];
    }
    // Drop any legacy prompt-keyed count tables from restored/injected session objects.
    delete existing.turnCounts;
    delete existing.turnToolCounts;
    if (pane) {
      const prevPane = String(existing.paneInstanceId || '').trim();
      if (prevPane && prevPane !== pane) {
        // Same pane key reused by a brand-new pane/session instance: never inherit old switch/stall state.
        this.sessions[key] = normalizeSession({ paneInstanceId: pane });
        return this.sessions[key];
      }
      if (!prevPane) existing.paneInstanceId = pane;
    }
    return existing;
  }

  syncPaneInstance(sessionKey, paneInstanceId = '') {
    const key = String(sessionKey || 'default');
    const pane = String(paneInstanceId || '').trim();
    const existing = this.sessions[key];
    if (!existing || !pane) return false;
    const prev = String(existing.paneInstanceId || '').trim();
    if (prev && prev !== pane) {
      this.sessions[key] = normalizeSession({ paneInstanceId: pane });
      return true;
    }
    if (!prev) existing.paneInstanceId = pane;
    return false;
  }

  _trackSteps(session, turns = []) {
    const { turnStats } = collectCalls(turns);
    const stats = (Array.isArray(turnStats) ? turnStats : []).map((stat) => {
      const count = Math.max(0, Number(stat?.count) || 0);
      const rawTs = Number(stat?.ts);
      const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0;
      return { count, ts, stableTs: stat?.stableTs === true };
    });
    const newCount = stats.length;
    const counts = stats.map((s) => s.count);
    const observedSum = counts.reduce((a, b) => a + b, 0);
    if (newCount > 0) {
      const oldCount = Math.max(0, Math.floor(Number(session.seenTurnCount) || 0));
      const oldLast = Math.max(0, Math.floor(Number(session.lastTurnToolCount) || 0));
      const rawOldTs = Number(session.lastTurnTs);
      const oldTs = Number.isFinite(rawOldTs) && rawOldTs > 0 ? rawOldTs : 0;
      const baselineSet = session.cursorBaselineSet === true && (oldCount > 0 || oldTs > 0);
      const curLastCount = counts[newCount - 1];
      const curLastTs = stats[newCount - 1].ts;
      if (!baselineSet) {
        // First observation after load/upgrade (or legacy state without cursor anchors):
        // align the baseline to the observed window instead of re-adding already counted steps.
        const existing = Math.max(0, Number(session.stepTotal) || 0);
        session.stepTotal = Math.max(existing, observedSum);
        session.cursorBaselineSet = true;
      } else {
        const byCounts = () => {
          if (oldCount <= 0) return observedSum;
          if (newCount === oldCount) {
            // Only the final turn may still be growing; earlier turns are finalized.
            return Math.max(0, curLastCount - oldLast);
          }
          if (newCount > oldCount) {
            let d = 0;
            const oldLastIdx = oldCount - 1;
            if (oldLastIdx >= 0 && oldLastIdx < counts.length) {
              d += Math.max(0, counts[oldLastIdx] - oldLast);
            }
            for (let i = oldCount; i < newCount; i += 1) d += counts[i];
            return d;
          }
          // Shrunk/rotated window: only credit growth of the current last turn.
          return Math.max(0, curLastCount - oldLast);
        };
        let delta = 0;
        if (oldTs > 0 && curLastTs > 0 && (curLastTs !== oldTs || newCount !== oldCount)) {
          if (curLastTs === oldTs) {
            // Same tail turn anchor; only its own tool count may grow.
            delta = Math.max(0, curLastCount - oldLast);
          } else if (curLastTs > oldTs) {
            // Sliding window / appended turns: anchor by the stable tail timestamp.
            let anchorIdx = -1;
            for (let i = newCount - 1; i >= 0; i -= 1) {
              if (stats[i].ts === oldTs) {
                anchorIdx = i;
                break;
              }
            }
            if (anchorIdx >= 0) {
              delta += Math.max(0, counts[anchorIdx] - oldLast);
              for (let i = anchorIdx + 1; i < newCount; i += 1) delta += counts[i];
            } else if (newCount === 1 && oldCount === 1 && !stats[newCount - 1].stableTs && curLastCount > oldLast) {
              // A single growing turn whose only timestamp is its moving updatedAt: count only its growth.
              delta = Math.max(0, curLastCount - oldLast);
            } else {
              // Old tail rotated out of a fixed-size window, or a same-length window (including a
              // single-turn window with a stable newer timestamp) was replaced by newer turns:
              // count every turn newer than the previous tail anchor, including the full tail turn.
              for (let i = 0; i < newCount; i += 1) {
                if (stats[i].ts > oldTs) delta += counts[i];
              }
            }
          } else {
            delta = byCounts();
          }
        } else if (oldTs > 0 && curLastTs === oldTs) {
          delta = Math.max(0, curLastCount - oldLast);
        } else {
          delta = byCounts();
        }
        session.stepTotal = (Number(session.stepTotal) || 0) + delta;
      }
      session.seenTurnCount = newCount;
      session.lastTurnIndex = newCount - 1;
      session.lastTurnTs = curLastTs;
      session.lastTurnToolCount = curLastCount;
      session.lastTurnCount = newCount;
    }
    delete session.turnCounts;
    delete session.turnToolCounts;
    return Number(session.stepTotal) || 0;
  }

  _pushSwitch(session, record) {
    session.switches.push(record);
    if (session.switches.length > 100) {
      session.switches.splice(0, session.switches.length - 100);
    }
  }

  checkStall(sessionKey, turns = [], { now = Date.now(), paneInstanceId = '', persist = true, currentTurnOnly = false } = {}) {
    const session = this._session(sessionKey, paneInstanceId);
    if (!session.fallbackStartAt) session.fallbackStartAt = now;
    const result = detectTrajectoryStall(turns, { now, fallbackTs: session.fallbackStartAt, currentTurnOnly });
    if (!result) {
      session.lastStall = null;
      return result;
    }
    if (!persist) return result;
    const prev = session.lastStall;
    const resultDedupeKey = String(result.dedupeKey || `${result.signal}:${result.detail}`);
    const prevDedupeKey = prev
      ? String(prev.dedupeKey || `${prev.signal}:${prev.detail}`)
      : '';
    const same = Boolean(prev && prevDedupeKey === resultDedupeKey && prev.severity === result.severity);
    if (!same) {
      session.lastStall = {
        signal: result.signal,
        detail: result.detail,
        severity: result.severity,
        dedupeKey: resultDedupeKey,
        stats: deepClone(result.stats),
        at: now,
      };
    }
    return result;
  }

  clearStall(sessionKey = '') {
    const key = String(sessionKey ?? '').trim();
    if (key) {
      const session = this.sessions[key];
      if (!session || !session.lastStall) return false;
      session.lastStall = null;
      return true;
    }
    let cleared = 0;
    for (const session of Object.values(this.sessions || {})) {
      if (session && session.lastStall) {
        session.lastStall = null;
        cleared += 1;
      }
    }
    return cleared;
  }

  clearInactiveStalls(workingSessionKeys) {
    const source = workingSessionKeys instanceof Set
      ? workingSessionKeys
      : (Array.isArray(workingSessionKeys)
        ? workingSessionKeys
        : (workingSessionKeys && typeof workingSessionKeys === 'object' ? Object.keys(workingSessionKeys) : []));
    const working = new Set([...source].map((x) => String(x)));
    let changed = false;
    for (const [key, session] of Object.entries(this.sessions || {})) {
      if (session && session.lastStall && !working.has(String(key))) {
        session.lastStall = null;
        changed = true;
      }
    }
    return changed;
  }

  _switchRecord({ at = Date.now(), action, fromModel = '', fromEffort = '', target = null, reason = '', phase = '', signal = null } = {}) {
    return {
      at,
      action,
      from: fromModel,
      fromModel,
      fromEffort,
      to: target?.model ?? '',
      toModel: target?.model ?? '',
      toEffort: target?.effort ?? '',
      command: target?.command ?? '',
      label: target?.label ?? '',
      reason,
      phase,
      signal: signal || null,
    };
  }

  _applyCommit(session, commit, now = Date.now()) {
    if (!session || !commit || typeof commit !== 'object') return false;
    const action = String(commit.action || '');
    const at = Number.isFinite(Number(commit.at)) ? Number(commit.at) : now;
    const target = commit.target && typeof commit.target === 'object' ? commit.target : null;
    const fromModel = String(commit.fromModel ?? commit.from ?? '');
    const fromEffort = String(commit.fromEffort ?? '');
    const savedDelta = Math.max(0, Number(commit.savedDelta) || 0);
    if (action === 'downshift') {
      if (!target) return false;
      session.originalModel = fromModel;
      session.originalEffort = fromEffort;
      session.currentTarget = deepClone(target);
      session.switchedDown = true;
      session.estimatedSavedCalls = (Number(session.estimatedSavedCalls) || 0) + savedDelta;
      this._pushSwitch(session, this._switchRecord({
        at,
        action,
        fromModel,
        fromEffort,
        target,
        reason: commit.reason || '',
        phase: commit.phase || '',
        signal: commit.signal ?? null,
      }));
      return true;
    }
    if (action === 'upshift') {
      if (!target) return false;
      session.switchedDown = false;
      session.currentTarget = null;
      session.estimatedSavedCalls = (Number(session.estimatedSavedCalls) || 0) + savedDelta;
      this._pushSwitch(session, this._switchRecord({
        at,
        action,
        fromModel,
        fromEffort,
        target,
        reason: commit.reason || '',
        phase: commit.phase || '',
        signal: commit.signal ?? null,
      }));
      return true;
    }
    if (action === 'saved') {
      if (savedDelta > 0) session.estimatedSavedCalls = (Number(session.estimatedSavedCalls) || 0) + savedDelta;
      return true;
    }
    return false;
  }

  commitSwitch(sessionKey, decision, { now = Date.now(), paneInstanceId = '' } = {}) {
    const key = String(sessionKey || 'default');
    const session = this.sessions[key];
    if (!session) return false;
    const pane = String(paneInstanceId || '').trim();
    if (pane) {
      const prevPane = String(session.paneInstanceId || '').trim();
      if (prevPane && prevPane !== pane) return false;
      if (!prevPane) session.paneInstanceId = pane;
    }
    const raw = decision?.pendingCommit || decision?.commit || decision;
    if (!raw || typeof raw !== 'object' || !raw.action) return false;
    const commit = {
      action: raw.action,
      at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : now,
      target: raw.target || decision?.target || null,
      reason: raw.reason ?? decision?.reason ?? '',
      phase: raw.phase ?? decision?.phase ?? '',
      signal: raw.signal ?? decision?.signal ?? null,
      fromModel: raw.fromModel ?? raw.from ?? decision?.fromModel ?? decision?.from ?? '',
      fromEffort: raw.fromEffort ?? decision?.fromEffort ?? '',
      savedDelta: Number(raw.savedDelta ?? decision?.savedDelta ?? 0) || 0,
    };
    return this._applyCommit(session, commit, now);
  }

  pruneOfflineSessions(activeSessionKeys) {
    const source = activeSessionKeys instanceof Set
      ? activeSessionKeys
      : (Array.isArray(activeSessionKeys)
        ? activeSessionKeys
        : (activeSessionKeys && typeof activeSessionKeys === 'object' ? Object.keys(activeSessionKeys) : []));
    const active = new Set([...source].map((x) => String(x)));
    const removed = [];
    for (const key of Object.keys(this.sessions)) {
      if (!active.has(key)) {
        delete this.sessions[key];
        removed.push(key);
      }
    }
    return removed;
  }

  async evaluateSession({
    sessionKey,
    kind = '',
    model = '',
    effort = '',
    role = 'worker',
    turns = [],
    now = Date.now(),
    dryCommit = false,
    paneInstanceId = '',
    canProceed = null,
    persistStall = true,
    sessionStatus = '',
    currentTurnOnly = false,
  } = {}) {
    const key = String(sessionKey || 'default');
    const allowProceed = () => proceedAllowed(canProceed);
    const abortedResult = (extra = {}) => ({
      action: 'none',
      target: null,
      reason: '模型切换条件已变化，中止自动切换',
      phase: 'aborted',
      signal: null,
      handbackNote: null,
      ...extra,
    });
    if (!allowProceed()) return abortedResult();
    const isWorking = sessionStatus ? sessionStatus === 'working' : Boolean(persistStall);
    const stall = isWorking
      ? this.checkStall(key, turns, { now, paneInstanceId, persist: persistStall, currentTurnOnly })
      : null;
    const session = this._session(key, paneInstanceId);
    const finish = (result, commit) => {
      if (dryCommit) {
        if (commit) result.pendingCommit = commit;
        return result;
      }
      if (commit) this._applyCommit(session, commit, now);
      return result;
    };

    if (stall) {
      if (this.enabled && session.switchedDown && this.mode === 'bidirectional') {
        if (now < session.cooldownUntil) {
          return {
            action: 'none',
            target: null,
            reason: '冷却期内暂不自动回切',
            phase: 'cooldown',
            signal: stall.signal,
            handbackNote: null,
          };
        }
        const target = resolveSwitchTarget(kind, model, effort, 'upshift', {
          model: session.originalModel,
          effort: session.originalEffort,
        });
        if (target) {
          if (!allowProceed()) return abortedResult({ signal: stall.signal });
          const steps = Math.max(Number(session.stepTotal) || 0, collectCalls(turns).totalCalls);
          const handbackNote = await buildHandbackNote({
            turns,
            brief: '',
            apiKey: this.apiKey,
            baseUrl: this.baseUrl,
            model: this.model,
            fetchImpl: this.fetchImpl,
            canProceed,
          });
          if (!allowProceed()) return abortedResult({ signal: stall.signal });
          const reason = `检测到轨迹卡死信号 ${stall.signal}，自动回切强模型`;
          session.cooldownUntil = now + this.cooldownMs;
          session.lastJudgedCalls = Math.max(session.lastJudgedCalls, steps);
          const commit = {
            action: 'upshift',
            at: now,
            fromModel: model,
            fromEffort: effort,
            target,
            reason,
            phase: 'stall',
            signal: stall.signal,
            savedDelta: 0,
          };
          return finish({
            action: 'upshift',
            target,
            reason,
            phase: 'stall',
            signal: stall.signal,
            dedupeKey: stall.dedupeKey || `${stall.signal}:${stall.detail}`,
            handbackNote,
          }, commit);
        }
      }
      return {
        action: 'stall_alert',
        target: null,
        reason: stall.detail || `检测到轨迹卡死：${stall.signal}`,
        phase: 'stall',
        signal: stall.signal,
        dedupeKey: stall.dedupeKey || `${stall.signal}:${stall.detail}`,
        handbackNote: null,
      };
    }

    if (!this.enabled) {
      return {
        action: 'none',
        target: null,
        reason: '自动切模型未开启',
        phase: 'disabled',
        signal: null,
        handbackNote: null,
      };
    }

    const steps = this._trackSteps(session, turns);
    if (steps < this.judgeEvery || steps - session.lastJudgedCalls < this.judgeEvery) {
      return {
        action: 'none',
        target: null,
        reason: `工具调用步数未达到裁判间隔（${steps}/${this.judgeEvery}）`,
        phase: 'below_threshold',
        signal: null,
        handbackNote: null,
      };
    }
    if (now < session.cooldownUntil) {
      return {
        action: 'none',
        target: null,
        reason: '冷却期内暂不重复裁判',
        phase: 'cooldown',
        signal: null,
        handbackNote: null,
      };
    }

    const taskPrompt = extractTaskPrompt(turns);
    const prevJudged = session.lastJudgedCalls || 0;

    if (!session.switchedDown) {
      if (!allowProceed()) return abortedResult();
      const judged = await judgeModelHandoff({
        taskPrompt,
        turns,
        currentModel: model,
        kind,
        apiKey: this.apiKey,
        baseUrl: this.baseUrl,
        model: this.model,
        fetchImpl: this.fetchImpl,
        canProceed,
      });
      if (judged?.aborted || !allowProceed()) return abortedResult();
      session.lastJudgedCalls = steps;
      session.cooldownUntil = now + this.cooldownMs;
      if (judged.handoff) {
        const target = resolveSwitchTarget(kind, model, effort, 'downshift');
        if (target) {
          const reason = judged.reason || `裁判判定进入常规执行阶段（${judged.phase}）`;
          const commit = {
            action: 'downshift',
            at: now,
            fromModel: model,
            fromEffort: effort,
            target,
            reason,
            phase: judged.phase,
            signal: null,
            savedDelta: Math.max(this.judgeEvery, 1),
          };
          return finish({
            action: 'downshift',
            target,
            reason,
            phase: judged.phase,
            signal: null,
            handbackNote: null,
          }, commit);
        }
        return {
          action: 'none',
          target: null,
          reason: '当前模型已是最低档或不可降档',
          phase: judged.phase,
          signal: null,
          handbackNote: null,
        };
      }
      return {
        action: 'none',
        target: null,
        reason: judged.reason || '裁判判定暂不交接',
        phase: judged.phase,
        signal: null,
        handbackNote: null,
      };
    }

    // Already downshifted.
    if (this.mode !== 'bidirectional') {
      const delta = Math.max(0, steps - prevJudged);
      session.lastJudgedCalls = steps;
      session.cooldownUntil = now + this.cooldownMs;
      return finish({
        action: 'none',
        target: null,
        reason: '单向降档模式不自动回升',
        phase: 'one_way',
        signal: null,
        handbackNote: null,
      }, { action: 'saved', savedDelta: delta });
    }

    if (!allowProceed()) return abortedResult();
    const judged = await judgeModelReturn({
      taskPrompt,
      turns,
      brief: session.brief || '',
      currentModel: model,
      kind,
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      model: this.model,
      fetchImpl: this.fetchImpl,
      canProceed,
    });
    if (judged?.aborted || !allowProceed()) return abortedResult();
    const delta = Math.max(0, steps - prevJudged);

    if (judged.handback) {
      const target = resolveSwitchTarget(kind, model, effort, 'upshift', {
        model: session.originalModel,
        effort: session.originalEffort,
      });
      if (target) {
        if (!allowProceed()) return abortedResult();
        const handbackNote = await buildHandbackNote({
          turns,
          brief: session.brief || '',
          apiKey: this.apiKey,
          baseUrl: this.baseUrl,
          model: this.model,
          fetchImpl: this.fetchImpl,
          canProceed,
        });
        if (!allowProceed()) return abortedResult();
        session.lastJudgedCalls = steps;
        session.cooldownUntil = now + this.cooldownMs;
        const reason = judged.reason || `裁判判定需回切强模型（${judged.phase}）`;
        const commit = {
          action: 'upshift',
          at: now,
          fromModel: model,
          fromEffort: effort,
          target,
          reason,
          phase: judged.phase,
          signal: null,
          savedDelta: delta,
        };
        return finish({
          action: 'upshift',
          target,
          reason,
          phase: judged.phase,
          signal: null,
          handbackNote,
        }, commit);
      }
    }
    session.lastJudgedCalls = steps;
    session.cooldownUntil = now + this.cooldownMs;
    return finish({
      action: 'none',
      target: null,
      reason: judged.reason || '裁判判定继续由轻量模型执行',
      phase: judged.phase,
      signal: null,
      handbackNote: null,
    }, { action: 'saved', savedDelta: delta });
  }

  snapshot() {
    let totalDownshifts = 0;
    let totalUpshifts = 0;
    let activeStalls = 0;
    let estimatedSavedCalls = 0;
    const recentSwitches = [];
    const sessions = {};
    for (const [key, session] of Object.entries(this.sessions)) {
      const visible = normalizeSession(session);
      // Internal positional counters stay private; never expose count tables in snapshots.
      delete visible.cursorBaselineSet;
      delete visible.seenTurnCount;
      delete visible.lastTurnIndex;
      delete visible.lastTurnTs;
      delete visible.lastTurnToolCount;
      delete visible.lastTurnCount;
      delete visible.turnCounts;
      delete visible.turnToolCounts;
      sessions[key] = visible;
      if (session.lastStall) activeStalls += 1;
      estimatedSavedCalls += Number(session.estimatedSavedCalls) || 0;
      for (const sw of session.switches || []) {
        if (sw.action === 'downshift') totalDownshifts += 1;
        if (sw.action === 'upshift') totalUpshifts += 1;
        recentSwitches.push({ sessionKey: key, ...deepClone(sw) });
      }
    }
    recentSwitches.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    return {
      enabled: this.enabled,
      mode: this.mode,
      judgeEvery: this.judgeEvery,
      totalDownshifts,
      totalUpshifts,
      activeStalls,
      estimatedSavedCalls,
      recentSwitches: recentSwitches.slice(0, 10),
      sessions,
    };
  }

  serialize() {
    const sessions = {};
    for (const [key, session] of Object.entries(this.sessions)) {
      // Whitelist-normalize every persisted session: legacy prompt-keyed tables are stripped.
      sessions[key] = normalizeSession(session);
    }
    return {
      enabled: this.enabled,
      mode: this.mode,
      judgeEvery: this.judgeEvery,
      cooldownMs: this.cooldownMs,
      sessions,
    };
  }
}
