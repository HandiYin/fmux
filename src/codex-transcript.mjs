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

  function rollout(root, id) {
    const key = `${root}:${id}`;
    const cached = paths.get(key);
    if (cached) {
      if (fs.existsSync(cached)) return cached;
      paths.delete(key);
    }
    const now = Date.now();
    const suffix = `-${id}.jsonl`;
    // Newly opened threads live in today's (or yesterday's, across midnight) directory.
    // Check those shallow directories first so the 2s poll stays O(1) on large histories.
    const recentMatches = [];
    for (const recentDir of [dayDir(root, now), dayDir(root, now - DAY_MS)]) {
      try {
        for (const name of fs.readdirSync(recentDir)) {
          if (name.startsWith('rollout-') && name.endsWith(suffix)) {
            recentMatches.push(path.join(recentDir, name));
          }
        }
      } catch {
        // day directory does not exist yet
      }
    }
    if (recentMatches.length === 1) {
      setBounded(paths, key, recentMatches[0], MAX_ROLLOUT_CACHE);
      misses.delete(key);
      return recentMatches[0];
    }
    if (recentMatches.length > 1) return null;
    const missedAt = misses.get(key);
    if (missedAt !== undefined) {
      if (now - missedAt < ROLLOUT_MISS_TTL_MS) return null;
      misses.delete(key);
    }
    // A resumed session may be months old. Its creation date is not the process start date.
    const dir = path.join(root, 'sessions');
    try {
      const matches = fs.readdirSync(dir, { recursive: true })
        .filter((f) => path.basename(f).startsWith('rollout-') && f.endsWith(suffix));
      if (matches.length !== 1) {
        setBounded(misses, key, now, MAX_ROLLOUT_MISSES);
        return null;
      }
      const file = path.join(dir, matches[0]);
      setBounded(paths, key, file, MAX_ROLLOUT_CACHE);
      misses.delete(key);
      return file;
    } catch {
      setBounded(misses, key, now, MAX_ROLLOUT_MISSES);
      return null;
    }
  }

  return async (pid, hint = {}) => {
    const opened = await files(pid);
    const direct = [...new Set(opened.filter(isRollout))];
    if (direct.length) return direct.length === 1 ? direct[0] : null;
    // A thread-writer lock names the exact thread regardless of /rename, index updates or
    // title decorations. Multiple distinct locks mean ambiguous ownership: fail closed.
    const locks = new Map();
    for (const lock of opened.map(threadLock).filter(Boolean)) {
      if (!locks.has(lock.id)) locks.set(lock.id, lock.file);
    }
    if (locks.size > 1) return null;
    if (locks.size === 1) {
      const [id, lockFile] = locks.entries().next().value;
      const root = path.dirname(path.dirname(lockFile));
      const file = rollout(root, id);
      if (!file) return null;
      const meta = readCodexSessionMeta(file);
      return typeof meta?.id === 'string' && meta.id.toLowerCase() === id ? file : null;
    }
    const title = String(hint.title || '').trim();
    const cwd = (await cwdOf(pid)) || hint.cwd;
    if (!title || !cwd) return null;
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
    if (ids.length !== 1) return null;
    const id = ids[0][0];
    const file = rollout(root, id);
    const meta = file && readCodexSessionMeta(file);
    return meta?.id === id && sameCwd(meta.cwd, cwd) ? file : null;
  };
}
