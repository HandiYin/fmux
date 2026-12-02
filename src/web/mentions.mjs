import fs from 'node:fs';
import path from 'node:path';

const OMITTED = /^(?:\.|node_modules$|__pycache__$|dist$|build$|\.venv$|venv$|secrets?(?:[._-]|$)|credentials?(?:[._-]|$))|\.(?:key|pem|p12|pfx)$/i;
const CACHE_TTL_MS = 5000;
const MAX_SCAN_ENTRIES = 4500;
const MAX_CACHED_CWDS = 20;

const cwdIndexCache = new Map(); // cwd -> { at, entries: [{ path, lower, nameLower, absolute, directory }] }

async function scanWorkspaceEntries(cwd) {
  const entries = [];
  const dirs = [''];
  let budget = MAX_SCAN_ENTRIES;
  for (let i = 0; i < dirs.length && budget > 0; i++) {
    const dir = dirs[i];
    try {
      const handle = await fs.promises.opendir(path.join(cwd, dir));
      for await (const entry of handle) {
        if (--budget < 0) break;
        if (OMITTED.test(entry.name) || /[\u0000-\u001f\u007f]/.test(entry.name)) continue;
        const directory = entry.isDirectory();
        if (!directory && !entry.isFile()) continue; // skip symlinks & special files
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        const lower = rel.toLowerCase();
        entries.push({
          path: rel,
          lower,
          nameLower: entry.name.toLowerCase(),
          absolute: path.resolve(cwd, rel),
          directory,
          depth: dir ? dir.split('/').length : 0,
        });
        if (directory && dirs.length < 400) dirs.push(rel);
      }
    } catch {
      // ignore transient unreadable/missing dirs
    }
  }
  return entries;
}

// Fast, short-TTL-cached `@` workspace file & directory mention search for all coding agents.
export async function findWorkspaceMentions(cwd, query = '', { maxResults = 16 } = {}) {
  if (!cwd || !path.isAbsolute(cwd) || String(query || '').length > 240) return [];
  const needle = String(query || '').trim().toLowerCase().replace(/^\.\//, '');
  if (needle.startsWith('/') || needle.split('/').some((part) => part.startsWith('.'))) return [];

  const now = Date.now();
  let cached = cwdIndexCache.get(cwd);
  if (!cached || now - cached.at > CACHE_TTL_MS) {
    const entries = await scanWorkspaceEntries(cwd);
    cached = { at: now, entries };
    cwdIndexCache.set(cwd, cached);
    if (cwdIndexCache.size > MAX_CACHED_CWDS) {
      cwdIndexCache.delete(cwdIndexCache.keys().next().value);
    }
  }

  if (!needle) {
    return cached.entries
      .filter((e) => e.depth === 0)
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path))
      .slice(0, maxResults)
      .map(({ path: rel, absolute, directory }) => ({ path: rel, absolute, directory }));
  }

  const scored = [];
  for (const e of cached.entries) {
    if (!e.lower.includes(needle)) continue;
    const rank = e.lower === needle ? 0
      : e.lower.startsWith(needle) ? 1
        : e.nameLower.startsWith(needle) ? 2
          : 3;
    scored.push({ path: e.path, absolute: e.absolute, directory: e.directory, rank, depth: e.depth });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.depth - b.depth || a.path.localeCompare(b.path))
    .slice(0, maxResults)
    .map(({ path: rel, absolute, directory }) => ({ path: rel, absolute, directory }));
}

export function clearMentionsCache(cwd = '') {
  if (cwd) cwdIndexCache.delete(cwd);
  else cwdIndexCache.clear();
}
