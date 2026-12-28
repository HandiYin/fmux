import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultCodexHome, readCodexIndex, readCodexSessionMeta } from './agent-files.mjs';
import { openFiles, procCwd } from './procs.mjs';

const isRollout = (file) => /[/\\]sessions[/\\].*[/\\]rollout-.*\.jsonl$/.test(file);
// Codex 0.179.0 writes rollouts through the shared app-server, so an interactive TUI
// holds a per-thread writer lock instead of the rollout file itself.
const threadLock = (file) => {
  const m = /[/\\]thread-writer-locks[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i.exec(file);
  return m ? { id: m[1].toLowerCase(), file } : null;
};
const sameCwd = (a, b) => typeof a === 'string' && typeof b === 'string'
  && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

const MAX_ROLLOUT_CACHE = 500;
const MAX_ROLLOUT_MISSES = 500;
const ROLLOUT_MISS_TTL_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

function dayDir(root, timestamp) {
  const d = new Date(timestamp);
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return path.join(root, 'sessions', yyyy, mm, dd);
}

function setBounded(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

// New Codex TUIs use a shared app-server, so the TUI no longer holds its rollout open.
// Match its displayed name to a unique indexed thread ID, never to the newest file in a cwd.
// Missing/ambiguous identity is deliberately unbound: forwarding another thread is worse
// than a visible "reply unavailable" notice. All Codex state is read-only.
export function createCodexLocator({ home = defaultCodexHome(), hostname = os.hostname(), files = openFiles, cwdOf = procCwd } = {}) {
  const indexes = new Map();
  const paths = new Map();
  const misses = new Map();

  function names(root) {
    const file = path.join(root, 'session_index.jsonl');
    try {
      const st = fs.statSync(file);
      const signature = `${st.mtimeMs}:${st.size}`;
      if (indexes.get(root)?.signature === signature) return indexes.get(root).names;
      const result = new Map();
      for (const [id, entry] of readCodexIndex(root)) {
        if (typeof entry.thread_name === 'string') result.set(id, entry.thread_name);
      }
      indexes.set(root, { signature, names: result });
      return result;
    } catch {
      indexes.delete(root);
      return new Map();
    }
  }

  const scanCache = new Map(); // root -> { at, byId: Map<id, string[]> }

  function rollout(root, id) {
    const now = Date.now();
    const tid = String(id || '').toLowerCase();
    if (!tid) return null;
    const suffix = `-${tid}.jsonl`;
    const recentDirs = new Set([dayDir(root, now), dayDir(root, now - DAY_MS)]);
    // 1) Always check today's & yesterday's shallow directories so brand-new rollouts bind
    //    immediately on the next poll (and duplicates in recent dirs fail closed at once).
    const found = new Set();
    for (const recentDir of recentDirs) {
      try {
        for (const name of fs.readdirSync(recentDir)) {
          if (name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix)) {
            found.add(path.join(recentDir, name));
          }
        }
      } catch {
        // day directory does not exist yet
      }
    }
    if (found.size > 1) return null;
    // 2) Maintain a 5s-TTL global index of all rollout files under sessions/ so 2s polls
    //    never trigger repeated recursive scans while still enforcing global uniqueness
    //    across recent + historical directories.
    let scan = scanCache.get(root);
    if (!scan || now - scan.at >= ROLLOUT_MISS_TTL_MS) {
      const byId = new Map();
      const dir = path.join(root, 'sessions');
      try {
        for (const rel of fs.readdirSync(dir, { recursive: true })) {
          const base = path.basename(rel);
          if (!base.startsWith('rollout-') || !base.endsWith('.jsonl')) continue;
          const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(base);
          if (!m) continue;
          const fileId = m[1].toLowerCase();
          const full = path.join(dir, rel);
          const arr = byId.get(fileId);
          if (arr) arr.push(full);
          else byId.set(fileId, [full]);
        }
      } catch {
        // sessions dir missing
      }
      scan = { at: now, byId };
      scanCache.set(root, scan);
    }
    for (const p of scan.byId.get(tid) || []) {
      if (fs.existsSync(p)) found.add(p);
    }
    if (found.size !== 1) return null;
    const [only] = found;
    setBounded(paths, `${root}:${tid}`, { file: only, at: now }, MAX_ROLLOUT_CACHE);
    misses.delete(`${root}:${tid}`);
    return only;
  }

  async function resolve(pid, hint = {}) {
    const opened = await files(pid);
    const direct = [...new Set(opened.filter(isRollout))];
    if (direct.length) {
      return direct.length === 1
        ? { file: direct[0], reason: 'matched', lockId: null }
        : { file: null, reason: 'ambiguous_rollout', lockId: null };
    }
    // A thread-writer lock names the exact thread regardless of /rename, index updates or
    // title decorations. Multiple distinct locks mean ambiguous ownership: fail closed.
    const locks = new Map();
    for (const lock of opened.map(threadLock).filter(Boolean)) {
      if (!locks.has(lock.id)) locks.set(lock.id, lock.file);
    }
    if (locks.size > 1) return { file: null, reason: 'ambiguous_lock', lockId: null };
    if (locks.size === 1) {
      const [id, lockFile] = locks.entries().next().value;
      const root = path.dirname(path.dirname(lockFile));
      const file = rollout(root, id);
      if (!file) return { file: null, reason: 'lock_pending', lockId: id };
      const meta = readCodexSessionMeta(file);
      return typeof meta?.id === 'string' && meta.id.toLowerCase() === id
        ? { file, reason: 'matched', lockId: id }
        : { file: null, reason: 'lock_pending', lockId: id };
    }
    const title = String(hint.title || '').trim();
    const cwd = (await cwdOf(pid)) || hint.cwd;
    if (!title || !cwd) return { file: null, reason: 'title_unmatched', lockId: null };
    // Codex decorates the same title with a spinner while working and a dot on completion.
    // While a dialog waits it prefixes "[ ! ] Action Required | ". Keep the literal form too:
    // a real name starting with a marker must not silently resolve to a different thread.
    const action = title.replace(/^\[\s*[.!]\s*\]\s*Action Required\s*\|\s*/iu, '');
    const titles = new Set();
    for (const form of [title, action]) {
      titles.add(form);
      titles.add(form.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●]\s+(?:\|\s+)?/u, ''));
    }
    const logDb = opened.find((f) => /^logs_\d+\.sqlite$/.test(path.basename(f)));
    const root = logDb ? path.dirname(logDb) : home;
    const directory = path.basename(cwd.replaceAll('\\', '/'));
    const ids = [...names(root)].filter(([, name]) => titles.has(name)
      || titles.has(`${name} | ${directory}`) || titles.has(`${name} | ${hostname}`));
    if (ids.length > 1) return { file: null, reason: 'ambiguous_title', lockId: null };
    if (ids.length !== 1) return { file: null, reason: 'title_unmatched', lockId: null };
    const id = ids[0][0];
    const file = rollout(root, id);
    const meta = file && readCodexSessionMeta(file);
    return meta?.id === id && sameCwd(meta.cwd, cwd)
      ? { file, reason: 'matched', lockId: id }
      : { file: null, reason: 'title_unmatched', lockId: null };
  }

  const locate = async (pid, hint = {}) => (await resolve(pid, hint)).file;
  locate.resolve = resolve;
  return locate;
}
