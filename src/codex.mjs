import fs from 'node:fs';
import path from 'node:path';
import { defaultCodexHome } from './agent-files.mjs';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const EFFORT_TOKEN_RE = /^(minimal|low|medium|high|xhigh|max|ultra)$/i;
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
    || /^(?:context|weekly|5h|daily)\b.*\d+(?:\.\d+)?%$/i.test(s);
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

// Parse Codex TUI bottom status bar, e.g.:
//   "  gpt-6.2-astra xhigh · ~"
//   "  gpt-6.2-astra medium · 100% left · ~/fmux"
//   "  gpt-6-luna high · fast · ~/repo"
//   "  o3 · ~"
//   "  gpt-5.6-luna ultra · ~/fmux · handiplat · main"
export function parseCodexStatusBar(screen) {
  const clean = String(screen || '').replace(ANSI_RE, '').replace(/\r/g, '\n');
  const lines = clean.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-8);
  if (!lines.length) return null;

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
    const headMatch = head.match(/^([a-z0-9][a-z0-9._-]{1,48})(?:\s+\(?(minimal|low|medium|high|xhigh|max|ultra)\)?)?$/i);
    if (!headMatch) continue;

    const family = headMatch[1];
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

    return {
      family,
      effort,
      display: formatCodexModelDisplay(family, effort),
      fast,
    };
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
    const val = String(typeof item === 'string' ? item : item?.effort || '').trim().toLowerCase();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  const ex = String(extra || '').trim().toLowerCase();
  if (ex && !seen.has(ex)) out.push(ex);
  return out;
}

const codexModelsCache = new Map();

function fileSig(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

// Merge ~/.codex/config.toml defaults + ~/.codex/models_cache.json into a clean catalog.
export function listCodexModels({ codexHome = defaultCodexHome(), force = false } = {}) {
  const configPath = path.join(codexHome, 'config.toml');
  const cachePath = path.join(codexHome, 'models_cache.json');
  const sig = `${fileSig(configPath)}|${fileSig(cachePath)}`;
  if (!force) {
    const hit = codexModelsCache.get(codexHome);
    if (hit && hit.sig === sig) return hit.models;
  }

  const defaults = readCodexDefaults({ codexHome });
  const defaultSlugLower = defaults.model ? defaults.model.toLowerCase() : '';
  const bySlug = new Map();

  let rawModels = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (Array.isArray(parsed?.models)) rawModels = parsed.models;
  } catch {
    // models_cache.json absent or unreadable; fall back gracefully below
  }

  for (const m of rawModels) {
    const slug = String(m?.slug || '').trim();
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (bySlug.has(key)) continue;
    const isDefault = Boolean(defaultSlugLower && key === defaultSlugLower);
    const efforts = normalizeEfforts(
      m.supported_reasoning_levels,
      isDefault ? defaults.effort : '',
    );
    const defaultEffort = (isDefault && defaults.effort)
      || String(m.default_reasoning_level || m.defaultEffort || '').trim().toLowerCase()
      || efforts[0]
      || 'medium';
    bySlug.set(key, {
      slug,
      displayName: String(m.display_name || m.displayName || slug).trim(),
      visibility: String(m.visibility || 'list').trim().toLowerCase(),
      efforts: efforts.length ? efforts : [...DEFAULT_CODEX_EFFORTS],
      defaultEffort,
      isDefault,
      _priority: Number.isFinite(Number(m.priority)) ? Number(m.priority) : 999,
    });
  }

  if (defaults.model && !bySlug.has(defaultSlugLower)) {
    bySlug.set(defaultSlugLower, {
      slug: defaults.model,
      displayName: defaults.model,
      visibility: 'list',
      efforts: normalizeEfforts(DEFAULT_CODEX_EFFORTS, defaults.effort),
      defaultEffort: defaults.effort || 'medium',
      isDefault: true,
      _priority: -1,
    });
  }

  let list = [...bySlug.values()];
  if (!list.length) {
    list = FALLBACK_CODEX_MODELS.map((m, idx) => ({ ...m, efforts: [...m.efforts], _priority: idx }));
  }

  list.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const aList = a.visibility === 'list' ? 0 : 1;
    const bList = b.visibility === 'list' ? 0 : 1;
    if (aList !== bList) return aList - bList;
    if (a._priority !== b._priority) return a._priority - b._priority;
    return a.slug.localeCompare(b.slug);
  });

  const result = list.map(({ _priority, ...rest }) => rest);
  codexModelsCache.set(codexHome, { sig, models: result });
  return result;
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
