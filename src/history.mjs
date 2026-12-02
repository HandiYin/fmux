import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  agyTranscriptPath,
  defaultAgyHome,
  defaultCodexHome,
  defaultDshHome,
  listOpenClaudeSessionIds,
  readAgyConversationMeta,
  readAgyHistory,
  readCodexIndex,
  scanCodexRollouts,
} from './agent-files.mjs';
import { readZstdText } from './dsh.mjs';
import { parseJsonLines, readFileSlice } from './jsonl.mjs';
import { pick } from './match.mjs';
import { alive } from './procs.mjs';
import { expandHome } from './util.mjs';

// Past conversations of Claude Code, Codex, AGY, and DSH that a new tmux session can resume.
// Each item: { agent, id, title, cwd, updatedAt, lastPrompt, steps? }.

const HOME = os.homedir();
const dshMetaCache = new Map();

function parseFileUri(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (raw.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(raw).pathname);
    } catch {
      const stripped = raw.slice(7);
      try { return decodeURIComponent(stripped); } catch { return stripped; }
    }
  }
  return raw;
}

function parseIsoMs(val) {
  if (!val) return 0;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function claudeConversation(file, st) {
  let head;
  let tail;
  try {
    head = parseJsonLines(readFileSlice(file, 0, Math.min(st.size, 48 * 1024)));
    const first = head.find((d) => d.cwd);
    if (!first || (first.entrypoint && first.entrypoint !== 'cli')) return null;
    const tailStart = Math.max(0, st.size - 256 * 1024);
    tail = parseJsonLines(readFileSlice(file, tailStart, st.size - tailStart));
    let aiTitle = '';
    let customTitle = '';
    let lastPrompt = '';
    for (const d of tail) {
      if (d.type === 'ai-title' && d.aiTitle) aiTitle = d.aiTitle;
      else if (d.type === 'custom-title' && d.customTitle) customTitle = d.customTitle;
      else if (d.type === 'last-prompt' && d.lastPrompt) lastPrompt = d.lastPrompt;
    }
    const title = customTitle || aiTitle || lastPrompt;
    if (!title) return null;
    return { agent: 'claude', id: path.basename(file, '.jsonl'), title, cwd: first.cwd, updatedAt: st.mtimeMs, lastPrompt };
  } catch {
    return null;
  }
}

function claudeConversations(limit) {
  if (limit <= 0) return [];
  const root = path.join(HOME, '.claude', 'projects');
  const files = [];
  try {
    for (const project of fs.readdirSync(root)) {
      let names;
      try {
        names = fs.readdirSync(path.join(root, project));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(root, project, name);
        try {
          const st = fs.statSync(file);
          if (st.size > 2048) files.push({ file, st });
        } catch {
          // removed meanwhile
        }
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const open = listOpenClaudeSessionIds(alive);
  const out = [];
  for (const { file, st } of files) {
    if (out.length >= limit) break;
    if (open.has(path.basename(file, '.jsonl'))) continue;
    const conversation = claudeConversation(file, st);
    if (conversation) out.push(conversation);
  }
  return out;
}

function codexConversations(limit) {
  if (limit <= 0) return [];
  const root = defaultCodexHome();
  let latest;
  try {
    latest = readCodexIndex(root);
  } catch {
    return [];
  }
  const rows = [...latest.values()].sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
  const rollouts = scanCodexRollouts(root);
  const out = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    const file = rollouts.get(row.id);
    if (!file) continue;
    try {
      // The first line holds the whole system prompt, so the two fields are cut out of its start.
      const head = readFileSlice(file, 0, 4096);
      const cwd = head.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1];
      const originator = head.match(/"originator":"([^"]*)"/)?.[1];
      // Only conversations held in the terminal UI; threads driven by a script (app-server) are not resumable by hand.
      if (!cwd || (originator && originator !== 'codex-tui')) continue;
      out.push({ agent: 'codex', id: row.id, title: row.thread_name || '(未命名)', cwd: JSON.parse(`"${cwd}"`), updatedAt: Date.parse(row.updated_at) || 0, lastPrompt: '' });
    } catch {
      continue;
    }
  }
  return out;
}

function agyConversations(limit) {
  if (limit <= 0) return [];
  const root = defaultAgyHome();
  const byId = new Map();

  // 1. Official Antigravity metadata cache provides summarized titles, previews, and step counts.
  const meta = readAgyConversationMeta(root);
  for (const [id, entry] of Object.entries(meta)) {
    if (!id || !entry || typeof entry !== 'object' || entry.is_internal) continue;
    const summary = entry.summary && typeof entry.summary === 'object' ? entry.summary : null;
    if (!summary || summary.Internal) continue;
    const title = String(summary.Title || '').trim();
    const preview = String(summary.Preview || '').trim();
    const steps = Number(summary.NumSteps) || 0;
    if (!title && !preview && steps <= 0) continue;
    const cwd = parseFileUri(Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs[0] : '');
    const updatedAt = Math.max(parseIsoMs(summary.UpdatedAt), parseIsoMs(entry.last_modified_time));
    byId.set(id, {
      agent: 'agy',
      id,
      title: title || preview || '(未命名)',
      hasMetaTitle: Boolean(title),
      cwd,
      updatedAt,
      lastPrompt: preview,
      steps,
    });
  }

  // 2. Merge live history.jsonl entries (covers brand-new conversations before metadata cache flushes).
  for (const row of readAgyHistory(root)) {
    const id = row.conversationId;
    if (!id || !row.workspace) continue;
    const display = String(row.display || '').trim();
    const prev = byId.get(id);
    const updatedAt = Number(row.timestamp) || 0;
    const isSlash = display.startsWith('/');
    if (!prev) {
      const title = (!isSlash && display) ? display : (display || '(未命名)');
      byId.set(id, {
        agent: 'agy',
        id,
        title,
        hasMetaTitle: false,
        cwd: row.workspace,
        updatedAt,
        lastPrompt: !isSlash ? display : '',
        steps: 0,
      });
    } else {
      const nextUpdated = Math.max(prev.updatedAt, updatedAt);
      const nextTitle = prev.hasMetaTitle
        ? prev.title
        : ((!isSlash && display && updatedAt >= prev.updatedAt) ? display : prev.title);
      const nextPrompt = (!isSlash && display && updatedAt >= prev.updatedAt) ? display : prev.lastPrompt;
      byId.set(id, {
        ...prev,
        title: nextTitle || '(未命名)',
        cwd: prev.cwd || row.workspace,
        updatedAt: nextUpdated,
        lastPrompt: nextPrompt,
      });
    }
  }

  const out = [];
  for (const conv of [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (out.length >= limit) break;
    if (!conv.cwd) continue;
    if (!agyTranscriptPath(conv.id, root)) continue;
    const { hasMetaTitle: _drop, ...clean } = conv;
    out.push(clean);
  }
  return out;
}

function parseDshSessionFile(file, st) {
  const cached = dshMetaCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.conv;
  const raw = readZstdText(file);
  if (!raw) return null;
  let id = '';
  let cwd = '';
  let aiTitle = '';
  let firstPrompt = '';
  let lastPrompt = '';
  let turns = 0;
  for (const d of parseJsonLines(raw)) {
    if (d.type === 'session') {
      if (d.id) id = String(d.id);
      if (d.cwd) cwd = String(d.cwd);
    } else if (d.type === 'session/title' && d.data?.title) {
      const t = String(d.data.title).trim();
      if (t) aiTitle = t;
    } else if (d.type === 'user/message' && d.data?.source?.kind === 'user') {
      const content = d.data.content;
      const text = (Array.isArray(content)
        ? content.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join(' ')
        : String(content || '')
      ).replace(/\s+/g, ' ').trim();
      if (text) {
        if (!firstPrompt) firstPrompt = text;
        lastPrompt = text;
        turns += 1;
      }
    }
  }
  const conv = (id && cwd && (aiTitle || firstPrompt))
    ? { agent: 'dsh', id, title: aiTitle || firstPrompt, cwd, updatedAt: st.mtimeMs, lastPrompt: lastPrompt || firstPrompt, steps: turns }
    : null;
  if (dshMetaCache.size > 500) dshMetaCache.clear();
  dshMetaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, conv });
  return conv;
}

function dshConversations(limit) {
  if (limit <= 0) return [];
  const root = path.join(defaultDshHome(), 'sessions');
  const files = [];
  try {
    for (const slug of fs.readdirSync(root)) {
      const slugDir = path.join(root, slug);
      let entries;
      try {
        entries = fs.readdirSync(slugDir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const file = path.join(slugDir, entry, 'session.v4.jsonl.zstd');
        try {
          const st = fs.statSync(file);
          if (st.size > 0) files.push({ file, st });
        } catch {
          // missing or removed
        }
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const out = [];
  for (const { file, st } of files) {
    if (out.length >= limit) break;
    const conv = parseDshSessionFile(file, st);
    if (conv) out.push(conv);
  }
  return out;
}

const COLLECTORS = {
  claude: claudeConversations,
  codex: codexConversations,
  agy: agyConversations,
  dsh: dshConversations,
};

// Newest first. Each agent has its own quota, so a busy Claude history does not hide Codex or agy.
// A conversation whose directory is gone cannot be resumed and is left out.
export function recentConversations({ claude = 10, codex = 5, agy = 5, dsh = 0 } = {}) {
  const quotas = { claude, codex, agy, dsh };
  const combined = [];
  for (const [agent, collect] of Object.entries(COLLECTORS)) {
    const q = Number(quotas[agent] || 0);
    if (q > 0) combined.push(...collect(q + 5));
  }
  return combined
    .filter((c) => c.cwd && fs.existsSync(c.cwd))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((c, i, all) => all.slice(0, i).filter((o) => o.agent === c.agent).length < (quotas[c.agent] ?? 5));
}

function normDirPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const expanded = expandHome(s);
  if (!path.isAbsolute(expanded)) return '';
  try { return fs.realpathSync(expanded); } catch { return path.resolve(expanded); }
}

function isInsideDir(candidate, rootDir) {
  if (!candidate || !rootDir) return false;
  if (candidate === rootDir) return true;
  const rel = path.relative(rootDir, candidate);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

// Paginated & filterable conversation archive for WebMUX (+ DEPLOY dialog & Project Hub).
export function listConversations({ agent = '', limit = 50, offset = 0, q = '', cwd = '' } = {}) {
  const normalizedAgent = String(agent || '').trim().toLowerCase();
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const needle = String(q || '').trim().toLowerCase();
  const rootDir = normDirPath(cwd);

  let pool = [];
  if (normalizedAgent && normalizedAgent !== 'all') {
    const collect = COLLECTORS[normalizedAgent];
    if (!collect) {
      return { agent: normalizedAgent, total: 0, offset: safeOffset, limit: safeLimit, hasMore: false, conversations: [] };
    }
    const maxScan = normalizedAgent === 'dsh' ? 200 : 500;
    pool = collect(maxScan);
  } else {
    pool = [
      ...agyConversations(rootDir ? 250 : 100),
      ...codexConversations(rootDir ? 250 : 150),
      ...claudeConversations(rootDir ? 200 : 100),
      ...dshConversations(rootDir ? 120 : 80),
    ];
  }

  let items = pool
    .filter((c) => c.cwd && fs.existsSync(c.cwd))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  if (rootDir) {
    items = items.filter((c) => isInsideDir(normDirPath(c.cwd), rootDir));
  }

  if (needle) {
    items = items.filter((c) => {
      const hay = `${c.title || ''} ${c.lastPrompt || ''} ${c.cwd || ''} ${c.id || ''}`.toLowerCase();
      return hay.includes(needle);
    });
  }

  return {
    agent: normalizedAgent || 'all',
    cwd: rootDir || '',
    total: items.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + safeLimit < items.length,
    conversations: items.slice(safeOffset, safeOffset + safeLimit),
  };
}

// By id (or the start of one), or loosely by title. Returns { match, candidates }.
export function lookupConversation(ref, { agent, list } = {}) {
  const wanted = String(ref || '').trim();
  const resolvedList = list ?? (agent && COLLECTORS[agent]
    ? recentConversations({ claude: 0, codex: 0, agy: 0, dsh: 0, [agent]: agent === 'dsh' ? 200 : 500 })
    : recentConversations({ claude: 200, codex: 300, agy: 200, dsh: 150 }));
  const pool = resolvedList.filter((c) => !agent || c.agent === agent);
  if (/^(?:session-)?[0-9a-f-]{6,}$/i.test(wanted)) {
    const byId = pool.filter((c) => c.id.toLowerCase().startsWith(wanted.toLowerCase()));
    if (byId.length === 1) return { match: byId[0], candidates: [] };
    if (byId.length > 1) return { match: null, candidates: byId };
  }
  return pick(wanted, pool, (c) => [[c.title, 1], [path.basename(c.cwd), 0.5], [c.agent, 0.3]]);
}
