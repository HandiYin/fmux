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

function isFailedToolCall(tl) {
  if (!tl || typeof tl !== 'object') return false;
  if (tl.isError === true || tl.is_error === true || tl.failed === true) return true;
  const summary = String(tl.summary ?? tl.output ?? '');
  if (BENIGN_ZERO_RE.test(summary)) return false;
  return FAILURE_RE.test(summary);
}

function isProgressCall(call) {
  if (call.failed) return false;
  if (isProgressToolName(call.name)) return true;
  const combined = `${call.name || ''} ${call.summary || ''}`;
  if (/\bgit\s+commit\b/i.test(combined)) return true;
  return false;
}

function tsOf(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['ts', 'timestamp', 'time', 'at', 'updatedAt', 'createdAt']) {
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

function isTurnLike(item) {
  if (!item || typeof item !== 'object') return false;
  return Array.isArray(item.tools)
    || 'prompt' in item
    || Array.isArray(item.texts)
    || Array.isArray(item.thoughts);
}

// Flatten both fmux transcript turns and flat tool-event arrays into normalized calls.
function collectCalls(input) {
  const calls = [];
  const turnTimestamps = [];
  const arr = Array.isArray(input) ? input : [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    if (isTurnLike(item)) {
      const turnTs = tsOf(item);
      if (turnTs != null) turnTimestamps.push(turnTs);
      const tools = Array.isArray(item.tools) ? item.tools : [];
      for (const tl of tools) {
        if (!tl || typeof tl !== 'object') continue;
        const name = tl.name ?? tl.tool ?? tl.toolName ?? '';
        const summary = tl.summary ?? tl.output ?? tl.args ?? tl.command ?? '';
        const call = {
          name: normalizeName(name),
          rawName: String(name || ''),
          summary: normalizeSummary(summary),
          key: callKey(name, summary),
          failed: isFailedToolCall(tl),
          ts: tsOf(tl) ?? turnTs,
        };
        call.progress = isProgressCall(call);
        calls.push(call);
      }
    } else if (typeof item.name === 'string' || item.type === 'tool' || item.tool) {
      const name = item.name ?? item.tool ?? item.toolName ?? '';
      const summary = item.summary ?? item.output ?? item.args ?? item.command ?? '';
      const call = {
        name: normalizeName(name),
        rawName: String(name || ''),
        summary: normalizeSummary(summary),
        key: callKey(name, summary),
        failed: isFailedToolCall(item),
        ts: tsOf(item),
      };
      call.progress = isProgressCall(call);
      calls.push(call);
    }
  }
  return { calls, turnTimestamps };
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

  const { calls, turnTimestamps } = collectCalls(turns);
  const totalCalls = calls.length;
  const failedCalls = calls.filter((c) => c.failed).length;
  const progressCalls = calls.filter((c) => c.progress).length;

  // (a) repeated_failure: same normalized call fails repeatedly without an intervening success.
  const streaks = new Map();
  let maxFailureStreak = 0;
  let repeatedFailureKey = '';
  for (const call of calls) {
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
  const recentFailureCount = recentForErrors.filter((c) => c.failed).length;

  // (c) repeated_action: recent window has no progress and repeats the identical call.
  const recentForRepeat = calls.slice(-repeatWindow);
  const recentProgressCount = recentForRepeat.filter((c) => c.progress).length;
  const counts = new Map();
  let topRepeatCount = 0;
  let topRepeatKey = '';
  for (const call of recentForRepeat) {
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
  } else {
    lastProgressAt = calls.find((c) => c.ts != null)?.ts
      ?? turnTimestamps.find((t) => t != null)
      ?? null;
    callsSinceProgress = calls.length;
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
    const [name, summary] = String(repeatedFailureKey || '').split('\u0000');
    return {
      signal: 'repeated_failure',
      detail: `同一工具调用连续失败 ${maxFailureStreak} 次（${name}${summary ? `: ${summary}` : ''}）`,
      severity: 'high',
      stats,
    };
  }

  if (recentFailureCount >= errorCount) {
    return {
      signal: 'invalid_actions',
      detail: `最近 ${recentForErrors.length} 次工具调用中有 ${recentFailureCount} 次失败`,
      severity: 'high',
      stats,
    };
  }

  if (recentForRepeat.length > 0 && recentProgressCount === 0 && topRepeatCount >= repeatCount) {
    const [name, summary] = String(topRepeatKey || '').split('\u0000');
    return {
      signal: 'repeated_action',
      detail: `最近 ${recentForRepeat.length} 次工具调用无进展，相同调用重复 ${topRepeatCount} 次（${name}${summary ? `: ${summary}` : ''}）`,
      severity: 'medium',
      stats,
    };
  }

  if (lastProgressAt != null && elapsedMs >= stallMinutes * 60_000 && callsSinceProgress >= stallCalls) {
    return {
      signal: 'no_progress',
      detail: `已 ${Math.floor(elapsedMs / 60_000)} 分钟无文件改动或提交，期间累计 ${callsSinceProgress} 次工具调用`,
      severity: 'medium',
      stats,
    };
  }

  return null;
}

export const detectStall = detectTrajectoryStall;

export function resolveSwitchTarget(kind, currentModel = '', currentEffort = '', direction = 'downshift', original = null) {
  const k = normalizeName(kind);
  const model = String(currentModel || '').trim();
  const effort = String(currentEffort || '').trim().toLowerCase();
  const origModel = String(original?.model || '').trim();
  const origEffort = String(original?.effort || '').trim().toLowerCase();

  if (direction === 'upshift') {
    if (k === 'agy') {
      const targetModel = origModel || 'gemini-4-neon-high';
      const targetEffort = origEffort || (origModel ? (origModel.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase() || 'high') : 'high');
      return {
        model: targetModel,
        effort: targetEffort,
        command: `/model ${targetModel}`,
        label: targetModel === 'gemini-4-neon-high' ? 'Gemini 4 Neon · high' : `${targetModel} · ${targetEffort}`,
      };
    }
    if (k === 'codex') {
      const slug = (origModel || 'gpt-6.3-astra').toLowerCase();
      const targetEffort = origEffort || 'high';
      return {
        model: slug,
        effort: targetEffort,
        command: `/model ${slug} --reasoning=${targetEffort}`,
        label: `${slug} · ${targetEffort}`,
      };
    }
    if (k === 'claude') {
      const targetModel = origModel || 'opus';
      const targetEffort = origEffort || 'high';
      const display = targetModel.toLowerCase() === 'opus'
        ? 'Claude Opus'
        : targetModel.toLowerCase() === 'sonnet'
          ? 'Claude Sonnet'
          : targetModel;
      return {
        model: targetModel,
        effort: targetEffort,
        command: `/model ${targetModel}`,
        label: display,
      };
    }
    if (k === 'dsh') {
      if (!origModel) return null;
      const targetEffort = origEffort || 'high';
      return {
        model: origModel,
        effort: targetEffort,
        command: `/model ${origModel}`,
        label: `${origModel} · ${targetEffort}`,
      };
    }
    return null;
  }

  // downshift
  if (k === 'agy') {
    const isFlash = /flash/i.test(model);
    if (isFlash && effort === 'low') return null;
    if (!isFlash) {
      return {
        model: 'gemini-3.8-flash-medium',
        effort: 'medium',
        command: '/model gemini-3.8-flash-medium',
        label: 'Gemini 3.8 Flash · medium',
      };
    }
    return {
      model,
      effort: 'low',
      command: '/effort low',
      label: 'Flash · low',
    };
  }
  if (k === 'codex') {
    if (effort === 'low') return null;
    const slug = (model || 'gpt-6.3-astra').toLowerCase();
    return {
      model: slug,
      effort: 'low',
      command: `/model ${slug} --reasoning=low`,
      label: `${slug} · low`,
    };
  }
  if (k === 'claude') {
    const lower = model.toLowerCase();
    if (/opus/i.test(lower)) {
      return {
        model: 'sonnet',
        effort: 'medium',
        command: '/model sonnet',
        label: 'Claude Sonnet',
      };
    }
    if (/sonnet/i.test(lower) && effort !== 'low') {
      return {
        model: 'sonnet',
        effort: 'low',
        command: '/effort low',
        label: 'Sonnet · low',
      };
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
    for (const key of ['texts', 'thoughts']) {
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
  const taskPrompt = extractTaskPrompt(arr);
  if (taskPrompt) lines.push(`任务目标: ${truncateChars(taskPrompt, 2000)}`);

  const texts = collectTexts(arr).slice(-3);
  if (texts.length) {
    lines.push('最近文本:');
    for (const text of texts) lines.push(`- ${truncateChars(text, 400)}`);
  }

  const { calls } = collectCalls(arr);
  const recentCalls = stepLimit > 0 ? calls.slice(-stepLimit) : [];
  if (recentCalls.length) {
    lines.push('最近工具调用:');
    for (const call of recentCalls) {
      const failed = call.failed ? ' [FAILED]' : '';
      lines.push(`- ${call.name || 'tool'}: ${truncateChars(call.summary, 300)}${failed}`);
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

async function requestDeepSeek({
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
  system,
  user,
  maxTokens = 600,
  json = true,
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
  taskPrompt = '',
  turns = [],
  currentModel = '',
  kind = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const trajectory = renderCompactTrajectory(turns, { maxSteps: 40, maxChars: 16000 });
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
    return {
      handoff: false,
      phase: 'fallback',
      reason: `裁判不可用，保守不交接：${errorMessage(err)}`,
      source: 'fallback',
    };
  }
}

export async function judgeModelReturn({
  taskPrompt = '',
  turns = [],
  brief = '',
  currentModel = '',
  kind = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const trajectory = renderCompactTrajectory(turns, { maxSteps: 40, maxChars: 16000 });
    const prompt = [
      '你是模型回升裁判。当前由轻量模型继续执行任务，请判断是否需要交回强模型。',
      '需要交回（handback=true）的情形：轻量模型已卡住（重复失败、原地打转）、结果质量明显退化，或遇到新的架构/关键设计决策、超出常规执行范围的问题。',
      `当前 Agent: ${kind || 'unknown'}；当前模型: ${currentModel || 'unknown'}。`,
      '只返回严格 JSON（简体中文）：{"handback": true 或 false, "phase": "简短阶段名", "reason": "20-80字理由"}。',
      '',
      `任务目标：\n${taskPrompt || '（未提供）'}`,
      brief ? `\n交接简报：\n${truncateChars(brief, 3000)}` : '',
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
    `已完成：${truncateChars(done, 60)}`,
    `当前状态：${truncateChars(state, 60)}`,
    `未解决：${truncateChars(open, 65)}`,
    `未核验项：${truncateChars(unverified, 45)}`,
  ].join('\n');
  return truncateChars(note, 300);
}

export async function buildHandbackNote({
  turns = [],
  brief = '',
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const taskPrompt = extractTaskPrompt(turns);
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
    return localHandbackNote({ turns, brief });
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
  return {
    switchedDown: s.switchedDown === true,
    originalModel: typeof s.originalModel === 'string' ? s.originalModel : '',
    originalEffort: typeof s.originalEffort === 'string' ? s.originalEffort : '',
    currentTarget: s.currentTarget && typeof s.currentTarget === 'object' ? deepClone(s.currentTarget) : null,
    lastJudgedCalls: Number.isFinite(Number(s.lastJudgedCalls)) ? Number(s.lastJudgedCalls) : 0,
    lastStall: s.lastStall && typeof s.lastStall === 'object' ? deepClone(s.lastStall) : null,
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

  _session(sessionKey) {
    const key = String(sessionKey || 'default');
    if (!this.sessions[key]) {
      this.sessions[key] = normalizeSession({});
    }
    return this.sessions[key];
  }

  _pushSwitch(session, record) {
    session.switches.push(record);
    if (session.switches.length > 100) {
      session.switches.splice(0, session.switches.length - 100);
    }
  }

  checkStall(sessionKey, turns = [], { now = Date.now() } = {}) {
    const session = this._session(sessionKey);
    const result = detectTrajectoryStall(turns, { now });
    session.lastStall = result
      ? {
        signal: result.signal,
        detail: result.detail,
        severity: result.severity,
        stats: deepClone(result.stats),
        at: now,
      }
      : null;
    return result;
  }

  async evaluateSession({
    sessionKey,
    kind = '',
    model = '',
    effort = '',
    role = 'worker',
    turns = [],
    now = Date.now(),
  } = {}) {
    const key = String(sessionKey || 'default');
    const session = this._session(key);
    const stall = this.checkStall(key, turns, { now });
    const steps = collectCalls(turns).calls.length;

    if (stall) {
      if (this.enabled && session.switchedDown && this.mode === 'bidirectional') {
        const target = resolveSwitchTarget(kind, model, effort, 'upshift', {
          model: session.originalModel,
          effort: session.originalEffort,
        });
        if (target) {
          const handbackNote = await buildHandbackNote({
            turns,
            brief: '',
            apiKey: this.apiKey,
            baseUrl: this.baseUrl,
            model: this.model,
            fetchImpl: this.fetchImpl,
          });
          const reason = `检测到轨迹卡死信号 ${stall.signal}，自动回切强模型`;
          this._pushSwitch(session, {
            at: now,
            action: 'upshift',
            from: model,
            fromModel: model,
            fromEffort: effort,
            to: target.model,
            toModel: target.model,
            toEffort: target.effort,
            command: target.command,
            label: target.label,
            reason,
            phase: 'stall',
            signal: stall.signal,
          });
          session.switchedDown = false;
          session.currentTarget = null;
          session.cooldownUntil = now + this.cooldownMs;
          session.lastJudgedCalls = Math.max(session.lastJudgedCalls, steps);
          return {
            action: 'upshift',
            target,
            reason,
            phase: 'stall',
            signal: stall.signal,
            handbackNote,
          };
        }
      }
      return {
        action: 'stall_alert',
        target: null,
        reason: stall.detail || `检测到轨迹卡死：${stall.signal}`,
        phase: 'stall',
        signal: stall.signal,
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
      const judged = await judgeModelHandoff({
        taskPrompt,
        turns,
        currentModel: model,
        kind,
        apiKey: this.apiKey,
        baseUrl: this.baseUrl,
        model: this.model,
        fetchImpl: this.fetchImpl,
      });
      session.lastJudgedCalls = steps;
      session.cooldownUntil = now + this.cooldownMs;
      if (judged.handoff) {
        const target = resolveSwitchTarget(kind, model, effort, 'downshift');
        if (target) {
          session.originalModel = model;
          session.originalEffort = effort;
          session.currentTarget = target;
          session.switchedDown = true;
          session.estimatedSavedCalls = (session.estimatedSavedCalls || 0) + Math.max(this.judgeEvery, 1);
          const reason = judged.reason || `裁判判定进入常规执行阶段（${judged.phase}）`;
          this._pushSwitch(session, {
            at: now,
            action: 'downshift',
            from: model,
            fromModel: model,
            fromEffort: effort,
            to: target.model,
            toModel: target.model,
            toEffort: target.effort,
            command: target.command,
            label: target.label,
            reason,
            phase: judged.phase,
            signal: null,
          });
          return {
            action: 'downshift',
            target,
            reason,
            phase: judged.phase,
            signal: null,
            handbackNote: null,
          };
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
      session.estimatedSavedCalls = (session.estimatedSavedCalls || 0) + delta;
      return {
        action: 'none',
        target: null,
        reason: '单向降档模式不自动回升',
        phase: 'one_way',
        signal: null,
        handbackNote: null,
      };
    }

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
    });
    const delta = Math.max(0, steps - prevJudged);
    session.lastJudgedCalls = steps;
    session.cooldownUntil = now + this.cooldownMs;
    session.estimatedSavedCalls = (session.estimatedSavedCalls || 0) + delta;

    if (judged.handback) {
      const target = resolveSwitchTarget(kind, model, effort, 'upshift', {
        model: session.originalModel,
        effort: session.originalEffort,
      });
      if (target) {
        const handbackNote = await buildHandbackNote({
          turns,
          brief: session.brief || '',
          apiKey: this.apiKey,
          baseUrl: this.baseUrl,
          model: this.model,
          fetchImpl: this.fetchImpl,
        });
        const reason = judged.reason || `裁判判定需回切强模型（${judged.phase}）`;
        this._pushSwitch(session, {
          at: now,
          action: 'upshift',
          from: model,
          fromModel: model,
          fromEffort: effort,
          to: target.model,
          toModel: target.model,
          toEffort: target.effort,
          command: target.command,
          label: target.label,
          reason,
          phase: judged.phase,
          signal: null,
        });
        session.switchedDown = false;
        session.currentTarget = null;
        return {
          action: 'upshift',
          target,
          reason,
          phase: judged.phase,
          signal: null,
          handbackNote,
        };
      }
    }
    return {
      action: 'none',
      target: null,
      reason: judged.reason || '裁判判定继续由轻量模型执行',
      phase: judged.phase,
      signal: null,
      handbackNote: null,
    };
  }

  snapshot() {
    let totalDownshifts = 0;
    let totalUpshifts = 0;
    let activeStalls = 0;
    let estimatedSavedCalls = 0;
    const recentSwitches = [];
    const sessions = {};
    for (const [key, session] of Object.entries(this.sessions)) {
      sessions[key] = deepClone(session);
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
      totalDownshifts,
      totalUpshifts,
      activeStalls,
      estimatedSavedCalls,
      recentSwitches: recentSwitches.slice(0, 10),
      sessions,
    };
  }

  serialize() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      judgeEvery: this.judgeEvery,
      cooldownMs: this.cooldownMs,
      sessions: deepClone(this.sessions),
    };
  }
}
