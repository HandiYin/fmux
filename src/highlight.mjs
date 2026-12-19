import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from './util.mjs';

// Agentboard-style semantic highlighter backed by DeepSeek API (fast model) with instant
// local fallback and zero content hashing.

const DEEPSEEK_TIMEOUT_MS = 25000;

function deepSeekModelBody(model) {
  return model === 'deepseek-flash'
    ? { model, thinking: { type: 'disabled' } }
    : { model };
}

function parseJsonObjectText(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(s.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

const HL_MARKS = `"marks": a strictly selective list of {"q": "...", "k": "..."} highlighting ONLY the key conclusions so a busy reader grasps the bottom line in 2 seconds.
q: exact verbatim phrase copied character for character from the message, in its own language, without ** or \` marks. Keep each phrase tight (at most 14 words, or 28 Chinese characters). Never copy a whole paragraph.
k is one of:
- "result": the core conclusion, final answer, root cause, or primary outcome
- "problem": a critical blocker, failure, risk, or major caveat (skip minor notes)
- "action": a decision or concrete action required from the reader
- "fact": ONLY a decisive metric/verdict if it IS the conclusion (skip routine file paths, commands, or background stats)
Be VERY sparing:
- Short messages (<300 chars): 1-2 marks max.
- Medium messages (300-1200 chars): 2-4 marks max.
- Long messages (>1200 chars): 3-5 marks max.
SKIP routine progress steps, explanations, background context, and lists of minor details. Only mark the handful of core conclusions. Do not change any words.`;

const HL_TLDR = `"tldr": the message's bottom line in at most 3 short "- " lines, in the message's own language: the core conclusion, the main blocker if any, and what the reader must decide/do if anything. Use only what the message says. Copy numbers and names exactly. No heading, no preamble.`;

const NEGATED_PROBLEM_RE = /(?:没有|无|未|零|\b0\s*个?|\bno\b|\bzero\b|\bwithout\b)\s*(?:发现|出现|任何)?\s*(?:报错|失败|异常|错误|风险|问题|errors?|failed|failures?|bugs?|warnings?)/gi;
const PROBLEM_RE = /\b(error|failed|failure|bug|broken|warning|timeout|denied|missing|crash|exception|blocked|invalid|conflict)\b|报错|失败|异常|错误|阻塞|风险|遗留|缺失|无法|冲突|误报|拦截|拒绝/i;
const ACTION_RE = /\b(please|confirm|choose|restart|next step|todo|should we|would you|run |configure|enable)\b|请确认|下一步|需要你|是否|要不要|建议你|重启|你可以|告诉我|？|\?$/i;
const RESULT_RE = /\b(passed|fixed|completed|created|added|removed|updated|done|resolved|verified|committed|ready|success)\b|已完成|已修复|全部通过|通过|成功|已提交|已创建|已清理|已接入|生效|完成/i;
const FACT_RE = /\b\d+(?:\.\d+)?\s*(?:%|ms|s|kb|mb|gb|passed|failed|lines?|files?|ports?)\b|:\d{4,5}\b|\b[0-9a-f]{7,10}\b|`[^`]{2,40}`|\d+\s*(?:个|行|处|项|秒|分钟|字节)/i;

function plainText(s) {
  return String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanMarks(marks, text) {
  const plain = plainText(text);
  const maxMarks = plain.length < 300 ? 2 : plain.length < 1200 ? 4 : 5;
  const maxChars = Math.max(90, Math.floor(plain.length * 0.18));
  const keep = [];
  const seen = new Set();
  for (const m of Array.isArray(marks) ? marks : []) {
    if (!m || typeof m !== 'object') continue;
    const q = plainText(m.q || '');
    const k = m.k;
    if (!q || seen.has(q) || !plain.includes(q) || !['result', 'problem', 'action', 'fact'].includes(k)) continue;
    if (keep.some((x) => x.q.includes(q) || q.includes(x.q))) continue;
    seen.add(q);
    keep.push({ q, k });
  }
  // Drop lowest-priority noise first (`fact` -> `action` -> `problem` -> `result`) until within strict conclusion budget.
  const dropOrder = ['fact', 'action', 'problem', 'result'];
  for (const kind of dropOrder) {
    while (keep.length > maxMarks && keep.some((x) => x.k === kind)) {
      let dropIdx = -1;
      for (let i = keep.length - 1; i >= 0; i--) {
        if (keep[i].k === kind) { dropIdx = i; break; }
      }
      if (dropIdx >= 0) keep.splice(dropIdx, 1);
    }
  }
  for (const kind of ['fact', 'action', 'problem', 'result']) {
    while (keep.length > 1 && keep.reduce((sum, x) => sum + x.q.length, 0) > maxChars && keep.some((x) => x.k === kind)) {
      let longestIdx = -1;
      for (let i = 0; i < keep.length; i++) {
        if (keep[i].k === kind && (longestIdx < 0 || keep[i].q.length > keep[longestIdx].q.length)) longestIdx = i;
      }
      if (longestIdx >= 0) keep.splice(longestIdx, 1);
    }
  }
  return keep;
}

export function cleanTldr(tldr, text) {
  if (typeof tldr !== 'string') return '';
  const trimmed = tldr.trim();
  if (!trimmed) return '';
  const nums = (s) => new Set(String(s).match(/\d+(?:\.\d+)?/g) || []);
  const srcNums = nums(text);
  for (const n of nums(trimmed)) if (!srcNums.has(n)) return '';
  return trimmed.slice(0, 800);
}

const COT_PROMPT_GUIDE = `严格只输出合法 JSON 对象，不要输出任何额外字段、Markdown 代码块或说明文字：
{"headline":"1句中文主线概括思考目标与结论(<=28字)","steps":["要点1(<=45字)","要点2","要点3"]}
强制规则：
- 无论原始思维链是英文、中英混合还是中文，headline 与每一条 steps 必须全部使用简洁、自然、通俗的简体中文。
- 仅允许保留必要的文件路径、代码标识符、命令名或专有名词，严禁输出英文整句。
- steps 输出 2 到 4 条中文要点（每条<=45字），提炼关键判断、排查路径或权衡结论；不要在要点内添加 Markdown 项目符号或数字编号前缀。
- 严禁编造原文或已调用工具列表中不存在的数字、指标、文件名或命令。`;

const LIVE_COT_PROMPT_GUIDE = `严格只输出合法 JSON 对象，不要输出任何额外字段、Markdown 代码块或说明文字：
{"headline":"1句中文主线说明当前正在思考或排查什么(<=28字)","steps":["已推进到哪步(<=42字)","下一步判断或待验证点"]}
强制规则：
- 当前思考仍在进行中，请概括目前正在思考/排查的内容与最新进展，严禁编造尚未得出的最终结论。
- 无论原始思维链是英文、中英混合还是中文，headline 与每一条 steps 必须全部使用简洁、自然、通俗的简体中文。
- 仅允许保留必要的文件路径、代码标识符、命令名或专有名词，严禁输出英文整句。
- steps 输出 2 到 3 条中文要点（每条<=42字），说明已推进到哪步及下一步判断；不要在要点内添加 Markdown 项目符号或数字编号前缀。
- 严禁编造原文或已调用工具列表中不存在的数字、指标、文件名或命令。`;

export function needsChineseRewrite(cleaned) {
  if (!cleaned || typeof cleaned !== 'object') return false;
  const combined = [cleaned.headline || '', ...(Array.isArray(cleaned.steps) ? cleaned.steps : [])].join(' ').trim();
  if (!combined) return false;
  return !/[\u4e00-\u9fff]/.test(combined) && /[A-Za-z]{6,}/.test(combined);
}

function extractNumSet(s) {
  return new Set(String(s || '').match(/\d+(?:\.\d+)?/g) || []);
}

function normalizeThoughtLine(s) {
  return String(s || '')
    .replace(/^\s*(?:[-*•+]|\d+[.)、])\s+/, '')
    .replace(/[*`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Hallucination guard for CoT summary: drop any headline/step introducing numbers absent from source text/tools.
export function cleanThoughtSummary(obj, rawText, tools = []) {
  if (!obj || typeof obj !== 'object') return { headline: '', steps: [] };
  const toolStr = Array.isArray(tools) ? tools.map((x) => String(x || '')).join(' ') : '';
  const srcNums = extractNumSet(`${rawText || ''} ${toolStr}`);
  const hasUngroundedNum = (line) => {
    for (const n of extractNumSet(line)) {
      if (!srcNums.has(n)) return true;
    }
    return false;
  };

  const steps = [];
  const seen = new Set();
  for (const item of Array.isArray(obj.steps) ? obj.steps : []) {
    const clean = normalizeThoughtLine(item).slice(0, 120);
    if (!clean || seen.has(clean) || hasUngroundedNum(clean)) continue;
    seen.add(clean);
    steps.push(clean);
    if (steps.length >= 4) break;
  }

  let headline = normalizeThoughtLine(obj.headline).slice(0, 64);
  if (headline && hasUngroundedNum(headline)) headline = '';
  if (!headline && steps.length) {
    headline = steps[0].length > 40 ? `${steps[0].slice(0, 39)}…` : steps[0];
  }
  return { headline, steps };
}

// Fast local heuristic fallback for CoT summary (missing API key, cooldown, error, or short text < 60 chars).
export function heuristicThoughtSummary(text, tools = []) {
  const raw = String(text || '').trim();
  const toolList = Array.isArray(tools) ? tools.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8) : [];
  if (!raw) return { headline: '', steps: [], source: 'local' };

  const prose = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*-{3,}\s*$/gm, '\n');

  const clauses = [];
  const seen = new Set();
  for (const rawLine of prose.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const part of line.split(/(?<=[。！？!?]|\.(?=\s|$))/)) {
      const q = normalizeThoughtLine(part).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();
      if (q.length < 4 || seen.has(q)) continue;
      seen.add(q);
      clauses.push(q);
    }
  }

  const first = clauses[0] || normalizeThoughtLine(raw);
  const headline = first.length > 36 ? `${first.slice(0, 35)}…` : first;
  if (raw.length < 60) {
    return { headline, steps: clauses.slice(0, 2).map((c) => (c.length > 60 ? `${c.slice(0, 59)}…` : c)), source: 'local' };
  }

  const scored = clauses.map((q, idx) => {
    let score = 0;
    if (PROBLEM_RE.test(q.replace(NEGATED_PROBLEM_RE, ''))) score += 3;
    if (RESULT_RE.test(q)) score += 3;
    if (ACTION_RE.test(q)) score += 2;
    if (/因此|所以|结论|根因|决定|方案|排查|检查|先|然后|需要|should|because|therefore|instead|check|fix|plan|verify/i.test(q)) score += 2;
    if (idx === 0 || idx === clauses.length - 1) score += 1.5;
    if (q.length >= 12 && q.length <= 90) score += 1;
    return { q, idx, score };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = [];
  for (const item of scored) {
    if (picked.length >= 3) break;
    if (picked.some((p) => p.q.includes(item.q) || item.q.includes(p.q))) continue;
    picked.push(item);
  }
  picked.sort((a, b) => a.idx - b.idx);
  const steps = picked.map((x) => (x.q.length > 64 ? `${x.q.slice(0, 63)}…` : x.q));
  if (!steps.length && headline) steps.push(headline);
  if (steps.length < 2 && toolList.length) {
    steps.push(`涉及工具：${toolList.slice(0, 4).join(', ')}`);
  }
  return { headline, steps: steps.slice(0, 4), source: 'local' };
}

// Fast local heuristic fallback when no DeepSeek API key is configured or the API is unreachable.
export function heuristicHighlights(text, { marksOnly = false } = {}) {
  const raw = String(text || '');
  if (raw.trim().length < 40) return { marks: [], tldr: '', source: 'heuristic' };
  const prose = raw.replace(/```[\s\S]*?```/g, '\n').replace(/\$\$[\s\S]*?\$\$/g, ' ').replace(/\\\[[\s\S]*?\\\]/g, ' ');
  const clauses = [];
  for (const rawLine of prose.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const part of line.split(/(?<=[。！？!?]|\.(?=\s|$))/)) {
      const q = part.replace(/^\s*(?:[-*•+]|\d+[.)]|#{1,4}|>)\s+/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`~]/g, '').replace(/\s+/g, ' ').trim();
      if (q.length >= 10 && q.length <= 140) clauses.push(q);
    }
  }
  const scored = [];
  for (let i = 0; i < clauses.length; i++) {
    const q = clauses[i];
    const withoutNeg = q.replace(NEGATED_PROBLEM_RE, '');
    const candidates = [
      ['problem', PROBLEM_RE.test(withoutNeg) ? 4 : 0],
      ['action', ACTION_RE.test(q) ? 3.5 : 0],
      ['result', RESULT_RE.test(q) ? 3 : 0],
      ['fact', FACT_RE.test(q) ? 2.2 : 0],
    ].sort((a, b) => b[1] - a[1]);
    if (candidates[0][1] > 0) scored.push({ q, k: candidates[0][0], score: candidates[0][1], idx: i });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = [];
  for (const item of scored) {
    if (picked.length >= 3) break;
    if (picked.some((p) => p.q.includes(item.q) || item.q.includes(p.q))) continue;
    picked.push(item);
  }
  picked.sort((a, b) => a.idx - b.idx);
  const tldr = !marksOnly && raw.length >= 260 && picked.length
    ? picked.slice(0, 3).map((x) => `- ${x.q}`).join('\n')
    : '';
  return { marks: picked.map(({ q, k }) => ({ q, k })), tldr, source: 'heuristic' };
}

// Resolve DeepSeek API key from config, env, or ~/.dsh/.credentials.yaml (never logged).
export function resolveDeepSeekKey(cfgKey = '', home = os.homedir()) {
  if (cfgKey && String(cfgKey).trim()) return String(cfgKey).trim();
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  try {
    const raw = fs.readFileSync(path.join(home, '.dsh', '.credentials.yaml'), 'utf8');
    const m = raw.match(/^\s*DEEPSEEK_API_KEY:\s*['"]?([^'"\s#]+)['"]?/m);
    if (m?.[1]) return m[1].trim();
  } catch {
    // no dsh credentials file
  }
  return '';
}

function cacheKeyOf(text, marksOnly) {
  return `v2:${marksOnly ? 'm' : 'f'}:${text.length}:${text.slice(0, 120)}:${text.slice(-80)}`;
}

export function thoughtCacheKeyOf(text, tools = [], { live = false } = {}) {
  const raw = String(text || '');
  const toolList = Array.isArray(tools) ? tools.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : [];
  const toolSuffix = toolList.length ? `:${toolList.join(',').slice(0, 80)}` : '';
  const prefix = live ? 'cot:live:v2' : 'cot:v2';
  return `${prefix}:${raw.length}:${raw.slice(0, 120)}:${raw.slice(-80)}${toolSuffix}`;
}

// Creates a DeepSeek API highlighter with disk-backed cache, concurrency cap, and graceful fallback.
export function createHighlighter({
  stateDir = '',
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-flash',
  apiKey = '',
  enabled = true,
  fetchImpl = globalThis.fetch,
} = {}) {
  const file = stateDir ? path.join(stateDir, 'highlights.json') : '';
  const cache = new Map();
  const liveCache = new Map(); // In-memory LRU (max 80) for streaming CoT summaries; never persisted to disk.
  const inflight = new Map(); // key -> Promise or cooldown timestamp
  let active = 0;
  let cachedApiKey = null;
  let persistTimer = null;

  function liveCacheGet(key) {
    if (!liveCache.has(key)) return undefined;
    const hit = liveCache.get(key);
    liveCache.delete(key);
    liveCache.set(key, hit);
    return hit;
  }

  function liveCacheSet(key, val) {
    liveCache.delete(key);
    liveCache.set(key, val);
    while (liveCache.size > 80) liveCache.delete(liveCache.keys().next().value);
  }

  if (file && fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(saved || {})) cache.set(k, v);
    } catch {
      // ignore damaged cache
    }
  }

  function persistNow() {
    if (!file) return;
    try {
      while (cache.size > 400) cache.delete(cache.keys().next().value);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(cache)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // non-fatal
    }
  }

  function persist() {
    if (!file) return;
    if (!fs.existsSync(file)) {
      persistNow();
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistNow();
    }, 500);
    persistTimer.unref?.();
  }

  function stripFencedCodeForHighlight(text) {
    return String(text || '').replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1[code]');
  }

  async function callDeepSeek(text, marksOnly, keyVal) {
    const isLong = text.length >= 260 && !marksOnly;
    const stripped = stripFencedCodeForHighlight(text);
    const prompt = `Reply with JSON only: ${isLong ? `{"tldr": "...", "marks": [...]}\n${HL_TLDR}` : '{"marks": [...]}\n'}${HL_MARKS}\n\nMESSAGE:\n${stripped.slice(0, 12000)}`;
    const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
    const tryModels = model === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-chat'] : [model];
    let lastErr;
    for (const m of tryModels) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyVal}` },
          signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS),
          body: JSON.stringify({
            ...deepSeekModelBody(m),
            temperature: 0.1,
            max_tokens: 900,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: 'You extract verbatim highlight quotes and concise TL;DR summaries in strict JSON.' },
              { role: 'user', content: prompt },
            ],
          }),
        });
      } catch (err) {
        lastErr = err;
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`DeepSeek HTTP ${res.status}`);
        if (res.status !== 400 && res.status !== 404) break;
        continue;
      }
      try {
        const data = await res.json();
        const raw = data.choices?.[0]?.message?.content || '';
        const parsed = parseJsonObjectText(raw);
        if (!parsed) throw new Error('DeepSeek returned non-JSON highlight payload');
        return {
          marks: cleanMarks(parsed.marks, text),
          tldr: isLong ? cleanTldr(parsed.tldr, text) : '',
          source: `deepseek:${m}`,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('DeepSeek highlight request failed');
  }

  async function callDeepSeekThought(text, tools, keyVal, { live = false } = {}) {
    const toolLine = tools.length ? `\n已调用工具：${tools.join(', ')}\n` : '\n';
    const guide = live ? LIVE_COT_PROMPT_GUIDE : COT_PROMPT_GUIDE;
    const prompt = `${guide}${toolLine}思维链原文：\n${String(text || '').slice(0, 12000)}`;
    const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
    const tryModels = model === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-chat'] : [model];
    const maxTokens = live ? 320 : 450;
    let lastErr;
    for (const m of tryModels) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyVal}` },
          signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS),
          body: JSON.stringify({
            ...deepSeekModelBody(m),
            temperature: 0.1,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content: live
                  ? '你是 AI 思维链实时总结助手。当前思考仍在进行中，请将思维链提炼为简洁、自然、通俗的简体中文主线与 2-3 条进展要点。无论原文是英文、中英混合还是中文，必须全部使用简体中文输出（仅可保留必要的文件路径、代码标识符、命令名或专有名词，严禁输出英文整句），严禁编造原文或已调用工具中不存在的数字、指标、文件名或命令，严格只输出合法 JSON。'
                  : '你是 AI 思维链总结助手。请将思维链提炼为简洁、自然、通俗的简体中文主线与 2-4 条关键要点。无论原文是英文、中英混合还是中文，必须全部使用简体中文输出（仅可保留必要的文件路径、代码标识符、命令名或专有名词，严禁输出英文整句），严禁编造原文或已调用工具中不存在的数字、指标、文件名或命令，严格只输出合法 JSON。',
              },
              { role: 'user', content: prompt },
            ],
          }),
        });
      } catch (err) {
        lastErr = err;
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`DeepSeek HTTP ${res.status}`);
        if (res.status !== 400 && res.status !== 404) break;
        continue;
      }
      try {
        const data = await res.json();
        const raw = data.choices?.[0]?.message?.content || '';
        const parsed = parseJsonObjectText(raw);
        if (!parsed) throw new Error('DeepSeek returned non-JSON thought summary payload');
        const cleaned = cleanThoughtSummary(parsed, text, tools);
        if (!cleaned.headline && !cleaned.steps.length) {
          return heuristicThoughtSummary(text, tools);
        }
        let finalCleaned = cleaned;
        if (needsChineseRewrite(cleaned)) {
          try {
            const rewriteRes = await fetchImpl(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyVal}` },
              signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS),
              body: JSON.stringify({
                ...deepSeekModelBody(m),
                temperature: 0.1,
                max_tokens: maxTokens,
                response_format: { type: 'json_object' },
                messages: [
                  {
                    role: 'system',
                    content: '你是简体中文改写助手。请把输入 JSON 中的 headline 与 steps 全部翻译改写为简洁、自然、通俗的简体中文，仅允许保留必要的文件路径、代码标识符、命令名或专有名词，严禁新增任何原文中不存在的数字，严格只输出合法 JSON 对象 {"headline":"...","steps":[...]}。',
                  },
                  {
                    role: 'user',
                    content: `请将下面 JSON 的 headline 与 steps 全部翻译改写为简洁简体中文，严格不新增任何数字，只输出合法 JSON：\n${JSON.stringify({ headline: cleaned.headline, steps: cleaned.steps })}`,
                  },
                ],
              }),
            });
            if (rewriteRes.ok) {
              const rewriteData = await rewriteRes.json();
              const rewriteRaw = rewriteData.choices?.[0]?.message?.content || '';
              const rewriteParsed = parseJsonObjectText(rewriteRaw);
              if (rewriteParsed) {
                const rewritten = cleanThoughtSummary(rewriteParsed, text, tools);
                if (rewritten.headline || rewritten.steps.length) {
                  finalCleaned = rewritten;
                }
              }
            }
          } catch {
            // Rewrite failure falls back to original cleaned result without throwing.
          }
        }
        return {
          headline: finalCleaned.headline,
          steps: finalCleaned.steps,
          source: `deepseek:${m}`,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('DeepSeek thought summary request failed');
  }

  const INTERNAL_ORCH_RE = /^(?:\[(?:TEAM EVENT|TEAM TASK|TEAM PEER|COUNCIL|WATCHDOG|RESUMED TEMPORARY WORKER)\b|<TEAM_SUPERVISOR_PROTOCOL\b|<AUTO_COUNCIL_GATE\b)/i;

  return {
    request(text, { marksOnly = false } = {}) {
      const raw = String(text || '');
      const trimmed = raw.trim();
      if (trimmed.length < 40) return { marks: [], tldr: '', source: 'short' };
      const key = cacheKeyOf(raw, marksOnly);
      if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }

      // Skip DeepSeek LLM calls on internal orchestration plumbing (0-token local heuristic instead).
      if (INTERNAL_ORCH_RE.test(trimmed)) {
        const local = heuristicHighlights(raw, { marksOnly });
        cache.set(key, local);
        return local;
      }

      if (cachedApiKey === null) {
        cachedApiKey = enabled ? resolveDeepSeekKey(apiKey) : '';
      }
      const resolvedKey = enabled ? (cachedApiKey || '') : '';
      if (!resolvedKey) {
        const fallback = heuristicHighlights(raw, { marksOnly });
        cache.set(key, fallback);
        return fallback;
      }

      const now = Date.now();
      if (inflight.size > 64) {
        for (const [k, v] of inflight) {
          if (typeof v === 'number' && v <= now) inflight.delete(k);
        }
      }
      const busy = inflight.get(key);
      if (busy === 'running') return { pending: true, source: 'deepseek' };
      if (typeof busy === 'number' && busy > now) {
        return heuristicHighlights(raw, { marksOnly });
      }
      if (active >= 4) return { pending: true, source: 'deepseek' };

      inflight.set(key, 'running');
      active++;
      callDeepSeek(raw, marksOnly, resolvedKey)
        .then((res) => {
          cache.set(key, res);
          inflight.delete(key);
          persist();
        })
        .catch((err) => {
          log('warn', 'highlight.deepseek', { message: err.message });
          inflight.set(key, Date.now() + 60000);
        })
        .finally(() => {
          active--;
        });
      return { pending: true, source: 'deepseek' };
    },

    requestThought(text, { tools = [], live = false } = {}) {
      const raw = String(text || '');
      const trimmed = raw.trim();
      const toolList = Array.isArray(tools) ? tools.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : [];
      if (trimmed.length < 60) return heuristicThoughtSummary(trimmed, toolList);

      const isLive = Boolean(live);
      const finalKey = thoughtCacheKeyOf(raw, toolList, { live: false });
      const key = isLive ? thoughtCacheKeyOf(raw, toolList, { live: true }) : finalKey;
      if (isLive) {
        const liveHit = liveCacheGet(key);
        if (liveHit) return liveHit;
        if (cache.has(finalKey)) {
          const hit = cache.get(finalKey);
          cache.delete(finalKey);
          cache.set(finalKey, hit);
          return hit;
        }
      } else if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }

      if (cachedApiKey === null) {
        cachedApiKey = enabled ? resolveDeepSeekKey(apiKey) : '';
      }
      const resolvedKey = enabled ? (cachedApiKey || '') : '';
      if (!resolvedKey) {
        return heuristicThoughtSummary(raw, toolList);
      }

      const now = Date.now();
      if (inflight.size > 64) {
        for (const [k, v] of inflight) {
          if (typeof v === 'number' && v <= now) inflight.delete(k);
        }
      }
      const busy = inflight.get(key);
      if (busy === 'running') return { pending: true, source: 'deepseek' };
      if (typeof busy === 'number' && busy > now) {
        return heuristicThoughtSummary(raw, toolList);
      }
      if (active >= 4) return { pending: true, source: 'deepseek' };

      inflight.set(key, 'running');
      active++;
      callDeepSeekThought(raw, toolList, resolvedKey, { live: isLive })
        .then((res) => {
          if (isLive) {
            liveCacheSet(key, res);
          } else {
            cache.set(key, res);
            persist();
          }
          inflight.delete(key);
        })
        .catch((err) => {
          log('warn', 'highlight.thought.deepseek', { message: err.message, live: isLive });
          inflight.set(key, Date.now() + 60000);
        })
        .finally(() => {
          active--;
        });
      return { pending: true, source: 'deepseek' };
    },
  };
}
