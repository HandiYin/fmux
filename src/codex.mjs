import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultCodexHome } from './agent-files.mjs';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const EFFORT_TOKEN_RE = /^(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;
const DEFAULT_CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const FALLBACK_CODEX_MODELS = [
  { slug: 'gpt-5-codex', displayName: 'GPT-5-Codex', visibility: 'list', efforts: [...DEFAULT_CODEX_EFFORTS], defaultEffort: 'medium', isDefault: false },
  { slug: 'o3', displayName: 'o3', visibility: 'list', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: false },
  { slug: 'o4-mini', displayName: 'o4-mini', visibility: 'list', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: false },
];

export function formatCodexModelDisplay(family, effort = '') {
  const f = String(family || '').trim();
  const e = String(effort || '').trim().toLowerCase();
  if (!f) return '';
  return e ? `${f} · ${e}` : f;
}

function isPathSegment(seg) {
  const s = String(seg || '').trim();
  if (!s || /\s/.test(s)) return false;
  return s === '~' || /^~[/\\]/.test(s) || /^\/[^\s]*$/.test(s) || /^[A-Za-z]:[/\\]/.test(s);
}

function isPercentSegment(seg) {
  const s = String(seg || '').trim();
  return /^\d+(?:\.\d+)?%\s*(?:left|used|remaining|context(?:\s+left)?)?$/i.test(s)
    || /^(?:context|weekly|5h|daily)\b.*\d+(?:\.\d+)?%(?:\s*(?:left|used|remaining|context(?:\s+left)?))?$/i.test(s);
}

function isSpeedSegment(seg) {
  return /^fast$/i.test(String(seg || '').trim());
}

function isValidCodexModelSlug(slug) {
  const s = String(slug || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,48}$/i.test(s)) return false;
  if (!/[a-z]/i.test(s)) return false;
  // Real Codex / OpenAI model slugs contain a hyphen or digit (e.g. gpt-6.2-astra, o3, o4-mini, codex-mini).
  if (!/[-0-9]/.test(s)) return false;
  if (/^(?:https?|ctrl|shift|alt|cmd|tab|esc|enter|for|left|right|used|fast|main|master|v\d+(?:\.\d+)*)$/i.test(s)) return false;
  return true;
}

function isCodexChromeLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (/^[─━═╭╰│┌└]+$/.test(s)) return true;
  if (/(?:\?\s+for\s+shortcuts|\bfor\s+agents\b|\besc\s+to\s+(?:interrupt|cancel)\b|\bshift\+tab\b|\btab\s+to\s+queue\b|\bctrl\+[a-z]\b)/i.test(s)) {
    return true;
  }
  return false;
}

const CODEX_BG_TERMINAL_RE = /\b(\d+)\s+background\s+terminals?\s+running\b/i;
const CODEX_INTERRUPT_RE = /\besc\s+to\s+(?:interrupt|cancel)\b/i;
const CODEX_BRAILLE_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+/;
const CODEX_BULLET_ACTIVITY_RE = /^[•◦]\s+(?:Working|Running|Thinking|Waiting)\s*(?:\(\s*\d+[hms][^)]*\)|…|\.{3})\s*$/i;
const CODEX_RIGHT_ALIGNED_INTERRUPT_RE = /\S\s{2,}.*\besc\s+to\s+(?:interrupt|cancel)\s*$/i;
const CODEX_READY_HINT_RE = /(?:\?\s+for\s+shortcuts|←\s+for\s+agents|\bfor\s+agents\b)/i;
const CODEX_PROSE_PREFIX_RE = /^\s*(?:[-*+]|>|\/\/|#|"|'|`|\|)/;

function attachCodexState(obj, state) {
  Object.defineProperty(obj, 'state', {
    value: state,
    enumerable: false,
    configurable: true,
  });
  return obj;
}

// Determine authoritative Codex TUI state ('working' | 'ready' | null) from bottom chrome only,
// ignoring response prose, markdown quotes, and fenced code blocks.
function detectCodexBarState(allLines, hasModelBar) {
  const nonEmpty = allLines.map((l) => l.trimEnd()).filter(Boolean);
  if (!nonEmpty.length) return null;

  // Track fenced code blocks from index 0 across all non-empty lines so a >24-line preceding
  // code block never flips fence parity and hides the real bottom status bar.
  const inFence = new Array(nonEmpty.length).fill(false);
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    const t = nonEmpty[i].trim();
    if (!fenceChar) {
      const openMatch = t.match(/^(`{3,}|~{3,})/);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        inFence[i] = true;
      }
    } else {
      inFence[i] = true;
      const closeRe = new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(t)) {
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }

  // Locate the bottom input prompt (`›`) outside code fences.
  let promptIdx = -1;
  for (let i = nonEmpty.length - 1; i >= Math.max(0, nonEmpty.length - 10); i--) {
    if (inFence[i]) continue;
    if (/^\s*›(?:\s|$)/.test(nonEmpty[i])) {
      promptIdx = i;
      break;
    }
  }

  const chromeStart = promptIdx >= 0
    ? Math.max(0, promptIdx - 2)
    : Math.max(0, nonEmpty.length - 6);

  let hasReadyHint = false;
  for (let i = nonEmpty.length - 1; i >= chromeStart; i--) {
    if (inFence[i]) continue;
    const raw = nonEmpty[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Ignore quoted/prose/list lines when checking for working indicators.
    const isProse = CODEX_PROSE_PREFIX_RE.test(trimmed);
    const inFooter = promptIdx < 0 || i >= promptIdx;
    const isBrailleSpinner = CODEX_BRAILLE_SPINNER_RE.test(trimmed);
    const isBulletActivity = CODEX_BULLET_ACTIVITY_RE.test(trimmed)
      || (/^[•◦]\s+/.test(trimmed) && /\([^)]*\besc\s+to\s+(?:interrupt|cancel)\s*\)\s*$/i.test(trimmed));
    const isSpinnerLine = isBrailleSpinner || isBulletActivity;
    const isRightAlignedHint = CODEX_RIGHT_ALIGNED_INTERRUPT_RE.test(raw)
      && (inFooter || (trimmed.includes('·') && /\b(?:gpt|o\d|codex|left|used|agents|shortcuts)\b/i.test(trimmed)));

    if (!isProse && CODEX_INTERRUPT_RE.test(trimmed)) {
      const isStandaloneInterrupt = inFooter && /^(?:(?:press\s+)?esc\s+to\s+(?:interrupt|cancel)|[·•|]\s*esc\s+to\s+(?:interrupt|cancel))(?:\s*[·•|].*)?$/i.test(trimmed);
      const isFooterHint = isRightAlignedHint
        || (inFooter && trimmed.includes('·') && /\b(?:gpt|o\d|codex|left|used|agents|shortcuts)\b/i.test(trimmed));
      if (isStandaloneInterrupt || isSpinnerLine || isFooterHint) {
        return 'working';
      }
    }
    if (isSpinnerLine && (promptIdx < 0 || Math.abs(i - promptIdx) <= 2 || i >= nonEmpty.length - 4)) {
      return 'working';
    }
    if (!isProse && CODEX_READY_HINT_RE.test(trimmed)) {
      hasReadyHint = true;
    }
  }

  if (promptIdx >= 0 && (hasModelBar || hasReadyHint)) {
    return 'ready';
  }
  return null;
}

// Parse Codex TUI bottom background terminal count, e.g.:
//   "  1 background terminal running · /ps to view · /stop to close"
//   "  2 background terminals running · /ps to view · /stop to close"
// Scans only the bottom ~12 non-empty lines and ignores prose mentions.
export function parseCodexBackgroundCount(screen) {
  const clean = String(screen || '').replace(ANSI_RE, '').replace(/\r/g, '\n');
  const lines = clean.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-12);
  if (!lines.length) return 0;

  let promptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*›(?:\s|$)/.test(lines[i])) {
      promptIdx = i;
      break;
    }
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(CODEX_BG_TERMINAL_RE);
    if (!m) continue;
    const hasPsHint = /\/ps\b/i.test(trimmed);
    const isStandalone = /^\d+\s+background\s+terminals?\s+running(?:\s*·\s*[^\n]*)?$/i.test(trimmed);
    const nearPrompt = promptIdx >= 0 && Math.abs(i - promptIdx) <= 2;
    const nearChrome = (i > 0 && isCodexChromeLine(lines[i - 1]))
      || (i + 1 < lines.length && isCodexChromeLine(lines[i + 1]));
    if ((hasPsHint && !/^[>"'`]/.test(trimmed)) || (isStandalone && (nearPrompt || nearChrome))) {
      return Number(m[1]) || 0;
    }
  }
  return 0;
}

// Parse Codex TUI bottom status bar, e.g.:
//   "  gpt-6.2-astra xhigh · ~"
//   "  gpt-6.2-astra medium · 100% left · ~/fmux"
//   "  gpt-6-luna high · fast · ~/repo"
//   "  o3 · ~"
//   "  gpt-5.6-luna ultra · ~/fmux · handiplat · main"
export function parseCodexStatusBar(screen) {
  const clean = String(screen || '').replace(ANSI_RE, '').replace(/\r/g, '\n');
  const allLines = clean.split('\n');
  const lines = allLines.map((l) => l.trimEnd()).filter(Boolean).slice(-8);
  if (!lines.length) return null;

  const backgroundCount = parseCodexBackgroundCount(screen);

  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.includes('·')) continue;
    // Reject obvious bullets, quotes, shell prompts, or markdown list lines.
    if (/^[-*+>•›$#|`"']/.test(trimmed)) continue;

    // Strip optional right-aligned shortcut hint on the same line (separated by 2+ spaces).
    const withoutRightHint = trimmed.replace(
      /\s{2,}(?:\?\s+for\s+shortcuts|for\s+agents|esc\s+to\s+(?:interrupt|cancel)|shift\+tab|tab\s+to\s+queue|ctrl\+[a-z]).*$/i,
      '',
    ).trim();

    const segments = withoutRightHint.split(/\s*·\s*/).map((s) => s.trim()).filter(Boolean);
    if (segments.length < 2) continue;

    const head = segments[0];
    const headMatch = head.match(/^((?:gpt-\d+(?:\.\d+)*(?:\s+(?!(?:minimal|low|medium|high|xhigh|max|ultra|persistent)\b)[a-z][a-z0-9._-]{0,24})+)|[a-z0-9][a-z0-9._-]{1,48})(?:\s+\(?(minimal|low|medium|high|xhigh|max|ultra|persistent)\)?)?$/i);
    if (!headMatch) continue;

    const rawFamily = headMatch[1].trim();
    const family = /\s/.test(rawFamily)
      ? rawFamily.toLowerCase().replace(/\s+/g, '-')
      : rawFamily;
    if (!isValidCodexModelSlug(family)) continue;

    let effort = headMatch[2] ? headMatch[2].toLowerCase() : '';
    let rest = segments.slice(1);
    if (!effort && rest.length >= 2 && EFFORT_TOKEN_RE.test(rest[0])) {
      effort = rest[0].toLowerCase();
      rest = rest.slice(1);
    }
    if (!rest.length) continue;

    // Reject lines whose trailing segments look like prose sentences.
    if (rest.some((seg) => seg.length > 80 || seg.split(/\s+/).length > 5)) continue;

    const hasPath = rest.some(isPathSegment);
    const hasPercent = rest.some(isPercentSegment);
    const fast = rest.some(isSpeedSegment);
    const nearChrome = (i > 0 && isCodexChromeLine(lines[i - 1]))
      || (i + 1 < lines.length && isCodexChromeLine(lines[i + 1]));

    if (!hasPath && !hasPercent && !(fast && nearChrome)) continue;

    const state = detectCodexBarState(allLines, true);
    return attachCodexState({
      family,
      effort,
      display: formatCodexModelDisplay(family, effort),
      fast,
      backgroundCount,
    }, state);
  }
  const state = detectCodexBarState(allLines, false);
  if (state !== null) {
    return attachCodexState({
      family: '',
      effort: '',
      display: '',
      fast: false,
      backgroundCount,
    }, state);
  }
  return null;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === '\'') {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith('\'') && s.endsWith('\'') && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

// Parse top-level `model` and `model_reasoning_effort` from ~/.codex/config.toml.
// Strictly ignores comments and keys inside any [table] or [[array_table]] section.
export function readCodexDefaults({ codexHome = defaultCodexHome() } = {}) {
  const file = path.join(codexHome, 'config.toml');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { model: '', effort: '' };
  }
  let model = '';
  let effort = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    // Once a TOML table header starts, all subsequent keys belong to that table, not top-level.
    if (line.startsWith('[')) break;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = unquoteTomlString(line.slice(eq + 1));
    if (key === 'model') model = val.trim();
    else if (key === 'model_reasoning_effort') effort = val.trim().toLowerCase();
  }
  return { model, effort };
}

function normalizeEfforts(list, extra = '') {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const raw = typeof item === 'string'
      ? item
      : (item?.effort || item?.reasoningEffort || item?.reasoning_effort || '');
    const val = String(raw).trim().toLowerCase();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  const ex = String(extra || '').trim().toLowerCase();
  if (ex && !seen.has(ex)) out.push(ex);
  return out;
}

const codexModelsCache = new Map();
const codexLiveModelsCache = new Map();
const LIVE_MODELS_CACHE_TTL_MS = 60 * 1000;

function fileStatInfo(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, sig: `${st.mtimeMs}:${st.size}` };
  } catch {
    return { exists: false, mtimeMs: 0, sig: 'missing' };
  }
}

function buildCodexModelCatalog(rawModels, { defaults, includeHidden = false, preserveRawDefault = false } = {}) {
  const defaultSlugLower = defaults?.model ? defaults.model.toLowerCase() : '';
  const hasRawModels = Array.isArray(rawModels) && rawModels.length > 0;
  const seenSlugs = new Set();
  const bySlug = new Map();

  if (hasRawModels) {
    rawModels.forEach((m, idx) => {
      const slug = String(m?.slug || m?.id || m?.model || '').trim();
      if (!slug) return;
      const key = slug.toLowerCase();
      if (seenSlugs.has(key)) return;
      seenSlugs.add(key);

      const rawVis = m?.visibility !== undefined && m?.visibility !== null && String(m.visibility).trim() !== ''
        ? String(m.visibility).trim().toLowerCase()
        : (m?.hidden === true ? 'hide' : 'list');
      const isHidden = rawVis === 'hide' || m?.hidden === true;
      const matchesConfigDefault = Boolean(defaultSlugLower && key === defaultSlugLower);
      if (isHidden && !includeHidden && !matchesConfigDefault) return;

      const efforts = normalizeEfforts(
        m.supported_reasoning_levels || m.supportedReasoningEfforts || m.efforts,
        matchesConfigDefault ? defaults.effort : '',
      );
      const defaultEffort = (matchesConfigDefault && defaults.effort)
        || String(m.default_reasoning_level || m.defaultReasoningEffort || m.defaultEffort || '').trim().toLowerCase()
        || efforts[0]
        || 'medium';
      bySlug.set(key, {
        slug,
        displayName: String(m.display_name || m.displayName || slug).trim(),
        visibility: isHidden ? 'hide' : rawVis,
        efforts: efforts.length ? efforts : [...DEFAULT_CODEX_EFFORTS],
        defaultEffort,
        isDefault: matchesConfigDefault,
        _rawDefault: Boolean(preserveRawDefault && m?.isDefault === true),
        _priority: Number.isFinite(Number(m.priority)) ? Number(m.priority) : idx,
      });
    });
  }

  // Only fall back to config.toml defaults.model when no real model catalog was available.
  if (!hasRawModels && defaults?.model && !bySlug.has(defaultSlugLower)) {
    bySlug.set(defaultSlugLower, {
      slug: defaults.model,
      displayName: defaults.model,
      visibility: 'list',
      efforts: normalizeEfforts(DEFAULT_CODEX_EFFORTS, defaults.effort),
      defaultEffort: defaults.effort || 'medium',
      isDefault: true,
      _rawDefault: false,
      _priority: -1,
    });
  }

  let list = [...bySlug.values()];
  if (!list.length) {
    list = FALLBACK_CODEX_MODELS.map((m, idx) => ({ ...m, efforts: [...m.efforts], _rawDefault: false, _priority: idx }));
  }

  if (preserveRawDefault && !list.some((m) => m.isDefault)) {
    const rawDef = list.find((m) => m._rawDefault);
    if (rawDef) rawDef.isDefault = true;
  }

  list.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const aList = a.visibility === 'list' ? 0 : 1;
    const bList = b.visibility === 'list' ? 0 : 1;
    if (aList !== bList) return aList - bList;
    if (a._priority !== b._priority) return a._priority - b._priority;
    return a.slug.localeCompare(b.slug);
  });

  if (list.length && !list.some((m) => m.isDefault)) {
    list[0].isDefault = true;
  }

  return list.map(({ _priority, _rawDefault, ...rest }) => rest);
}

// Merge ~/.codex/config.toml defaults + ~/.codex/models_cache.json into a clean catalog.
export function listCodexModels({ codexHome = defaultCodexHome(), force = false, includeHidden = false } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  const cachePath = path.join(codexHome, 'models_cache.json');
  const cacheKey = `${codexHome}|${includeHidden ? '1' : '0'}`;
  const sig = `${fileStatInfo(configPath).sig}|${fileStatInfo(cachePath).sig}`;
  if (!force) {
    const hit = codexModelsCache.get(cacheKey);
    if (hit && hit.sig === sig) return hit.models;
  }

  const defaults = readCodexDefaults({ codexHome });

  let rawModels = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (Array.isArray(parsed?.models)) rawModels = parsed.models;
  } catch {
    // models_cache.json absent or unreadable; fall back gracefully below
  }

  const result = buildCodexModelCatalog(rawModels, { defaults, includeHidden, preserveRawDefault: false });
  codexModelsCache.set(cacheKey, { sig, models: result });
  return result;
}

// Probe live account-visible Codex models via `codex app-server` stdio JSON-RPC (`initialize` -> `model/list`).
export function probeCodexModelsAppServer({ timeoutMs = 5000, codexHome = '' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {
          // ignore kill errors
        }
      }
      resolve(val);
    };

    try {
      const env = {
        ...process.env,
        PATH: `${process.env.HOME || ''}/.local/bin:${process.env.PATH || ''}`,
        ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      };
      child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => finish(null), Math.max(500, Number(timeoutMs) || 5000));
    timer.unref?.();

    let buf = '';
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg?.id === 1) {
          if (msg.error) {
            finish(null);
            return;
          }
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} })}\n`);
          } catch {
            finish(null);
            return;
          }
        } else if (msg?.id === 2) {
          const data = msg?.result?.data;
          finish(Array.isArray(data) ? data : null);
          return;
        }
      }
    });

    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdin.on('error', () => {});

    try {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'fmux', version: '0.1.0' } },
      })}\n`);
    } catch {
      finish(null);
    }
  });
}

// Live-aware Codex model catalog:
// - Uses `probeFn` (default: `codex app-server` `model/list`) when `force=true`,
//   when `models_cache.json` is missing, or when `auth.json` is newer than `models_cache.json`.
// - Smoothly falls back to synchronous `listCodexModels` if probing fails.
// - Fast synchronous cache path for normal requests so no subprocess is spawned on every call.
export async function listCodexModelsLive({
  codexHome = defaultCodexHome(),
  force = false,
  includeHidden = false,
  probeFn = probeCodexModelsAppServer,
} = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  const cachePath = path.join(codexHome, 'models_cache.json');
  const authPath = path.join(codexHome, 'auth.json');

  const configStat = fileStatInfo(configPath);
  const cacheStat = fileStatInfo(cachePath);
  const authStat = fileStatInfo(authPath);

  const authNewerThanCache = authStat.exists && (!cacheStat.exists || authStat.mtimeMs > cacheStat.mtimeMs);
  const needsLiveProbe = Boolean(force || !cacheStat.exists || authNewerThanCache);

  if (!needsLiveProbe) {
    return listCodexModels({ codexHome, force: false, includeHidden });
  }

  const cacheKey = `${codexHome}|${includeHidden ? '1' : '0'}`;
  const liveSig = `${authStat.sig}|${configStat.sig}|${cacheStat.sig}`;
  if (!force && probeFn === probeCodexModelsAppServer) {
    const hit = codexLiveModelsCache.get(cacheKey);
    if (hit && hit.sig === liveSig && Date.now() - hit.at < LIVE_MODELS_CACHE_TTL_MS) {
      return hit.models;
    }
  }

  try {
    const probed = await probeFn({ codexHome });
    if (Array.isArray(probed) && probed.length > 0) {
      const defaults = readCodexDefaults({ codexHome });
      const result = buildCodexModelCatalog(probed, { defaults, includeHidden, preserveRawDefault: true });
      if (probeFn === probeCodexModelsAppServer) {
        codexLiveModelsCache.set(cacheKey, { sig: liveSig, at: Date.now(), models: result });
      }
      return result;
    }
  } catch {
    // fall back to synchronous disk cache below
  }

  return listCodexModels({ codexHome, force, includeHidden });
}

// Parse `--model` / `-m` and `-c model_reasoning_effort=...` from a codex process command line.
export function parseCodexArgs(cmdline) {
  const s = String(cmdline || '');
  if (!s) return { model: '', effort: '' };
  let model = '';
  let effort = '';
  const modelMatch = s.match(/(?:^|\s)(?:--model|-m)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  if (modelMatch) model = (modelMatch[1] || modelMatch[2] || modelMatch[3] || '').trim();
  const effortMatch = s.match(/model_reasoning_effort\s*=\s*(?:\\?"([^"\\]+)\\?"|'([^']+)'|([A-Za-z0-9_-]+))/);
  if (effortMatch) effort = (effortMatch[1] || effortMatch[2] || effortMatch[3] || '').trim().toLowerCase();
  return { model, effort };
}
