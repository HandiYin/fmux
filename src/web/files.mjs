import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expandHome, log } from '../util.mjs';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.cjs': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.css': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.svg']);
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.mkv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);
const MD_EXTS = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTS = new Set(['.html', '.htm']);
const TEXT_EXTS = new Set([
  '.txt', '.log', '.json', '.jsonl', '.csv', '.tsv', '.xml', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env.example',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh', '.css', '.scss', '.less',
  '.sql', '.rs', '.go', '.c', '.h', '.cc', '.cpp', '.hpp', '.java', '.kt', '.swift', '.rb', '.php', '.lua', '.r',
  '.tex', '.bib', '.cmake', '.dockerfile', '.gitignore', '.diff', '.patch',
]);

const BLOCKED_PATH_PATTERNS = [
  /^\/etc\/g?shadow$/,
  /^\/proc\/.*\/environ$/,
  /[/\\]\.ssh[/\\](?:id_[^/\\]+|authorized_keys|config)$/,
  /[/\\]\.config[/\\]fmux[/\\](?:app-secret|config\.json)$/,
  /[/\\]fmux[/\\]oidc-sessions\.json$/,
  /[/\\]gongji[/\\]\.env$/,
  /[/\\]\.env(?:\.[^/\\]+)?$/,
  /[/\\]\.aws[/\\]credentials$/,
  /[/\\]\.netrc$/,
  /[/\\]\.(?:dsh|claude)[/\\]\.?credentials\.(?:ya?ml|json)$/i,
  /[/\\]userconfig\.json$/i,
  /\.(?:pem|key|p12|pfx|p8)$/i,
];

export function isBlockedSecretPath(filePath) {
  const p = String(filePath || '');
  return BLOCKED_PATH_PATTERNS.some((re) => re.test(p));
}

export function classifyFileKind(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (HTML_EXTS.has(ext)) return 'html';
  if (MD_EXTS.has(ext)) return 'markdown';
  if (TEXT_EXTS.has(ext)) return 'text';
  const base = path.basename(filePath || '').toLowerCase();
  if (['makefile', 'dockerfile', 'readme', 'license', 'agents.md', 'claude.md'].includes(base)) return 'text';
  return 'binary';
}

export function resolveLocalPath(rawInput, cwd = '') {
  let raw = String(rawInput || '').trim();
  if (!raw || raw.includes('\0')) throw new Error('invalid path');

  let lineStart = 0;
  let lineEnd = 0;

  // Strip #L10-L20 anchor
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    const frag = raw.slice(hashIdx + 1);
    raw = raw.slice(0, hashIdx);
    const lm = frag.match(/^L?(\d+)(?:-L?(\d+))?$/i);
    if (lm) {
      lineStart = Number(lm[1]) || 0;
      lineEnd = Number(lm[2]) || lineStart;
    }
  }

  // Handle file:///... or file://localhost/...
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, '');
    try { raw = decodeURIComponent(raw); } catch {}
    if (!raw || raw.includes('\0')) throw new Error('invalid path');
  }

  // Strip :line or :line:col suffix when path itself doesn't exist verbatim
  const colonMatch = raw.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (colonMatch && !fs.existsSync(expandHome(raw))) {
    raw = colonMatch[1];
    if (!lineStart) {
      lineStart = Number(colonMatch[2]) || 0;
      lineEnd = lineStart;
    }
  }

  if (raw.startsWith('~')) raw = expandHome(raw);
  else if (!path.isAbsolute(raw)) {
    const baseDir = cwd ? expandHome(cwd) : os.homedir();
    raw = path.resolve(baseDir, raw);
  } else {
    raw = path.resolve(raw);
  }

  if (isBlockedSecretPath(raw)) {
    const err = new Error('出于安全策略，禁止通过浏览器读取私密密钥/凭证文件');
    err.statusCode = 403;
    throw err;
  }

  let real = raw;
  try {
    real = fs.realpathSync(raw);
    if (isBlockedSecretPath(real)) {
      const err = new Error('出于安全策略，禁止通过浏览器读取私密密钥/凭证文件');
      err.statusCode = 403;
      throw err;
    }
  } catch (err) {
    if (err.statusCode === 403) throw err;
  }

  return { filePath: real, lineStart, lineEnd };
}

function mimeFor(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function looksTextBuffer(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

export function listLocalDirs(rawPath = '~', { showHidden = false } = {}) {
  const home = os.homedir();
  let target = '';
  try {
    target = resolveLocalPath(String(rawPath || '').trim() || '~').filePath;
  } catch (err) {
    if (err.statusCode === 403) throw err;
    target = home;
  }
  // Walk up if the typed path doesn't exist yet so the browser still opens at the nearest valid folder.
  while (target && !fs.existsSync(target)) {
    const up = path.dirname(target);
    if (!up || up === target) { target = home; break; }
    target = up;
  }
  try {
    const st = fs.statSync(target);
    if (!st.isDirectory()) target = path.dirname(target);
  } catch {
    target = home;
  }
  const current = resolveLocalPath(target).filePath;
  const parent = path.dirname(current);
  const isGit = fs.existsSync(path.join(current, '.git'));
  const entries = [];
  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(current, { withFileTypes: true });
  } catch (err) {
    throw Object.assign(new Error(`无法读取目录：${err.message}`), { statusCode: 403 });
  }
  for (const ent of rawEntries) {
    if (entries.length >= 300) break;
    if (!showHidden && ent.name.startsWith('.')) continue;
    const full = path.join(current, ent.name);
    if (isBlockedSecretPath(full)) continue;
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    let childGit = false;
    try { childGit = fs.existsSync(path.join(full, '.git')); } catch {}
    entries.push({ name: ent.name, path: full, isGit: childGit });
  }
  entries.sort((a, b) => Number(b.isGit) - Number(a.isGit) || a.name.localeCompare(b.name));
  return {
    current,
    parent: parent && parent !== current ? parent : '',
    home,
    isGit,
    entries,
  };
}

function dirError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function isStrictlyInside(child, root) {
  if (!child || !root) return false;
  const rel = path.relative(root, child);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveHomeRoot(home) {
  const rawHome = String(home || '').trim();
  if (!rawHome) throw dirError('无效的主目录配置');
  const absHome = path.resolve(rawHome);
  let realHome;
  try {
    realHome = fs.realpathSync(absHome);
  } catch {
    throw dirError('主目录不存在');
  }
  return { absHome, realHome };
}

function nearestExistingAncestor(target) {
  let cur = target;
  while (cur) {
    try {
      fs.lstatSync(cur);
      return cur;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const up = path.dirname(cur);
    if (!up || up === cur) return cur;
    cur = up;
  }
  return target;
}

// Create a new directory directly under an existing parent, restricted to $HOME.
export function createLocalDir({ parentPath, name, home = os.homedir() } = {}) {
  const cleanName = typeof name === 'string' ? name : '';
  if (
    cleanName.length < 1 || cleanName.length > 120
    || cleanName === '.' || cleanName === '..'
    || /[/\\\x00-\x1f\x7f]/.test(cleanName)
  ) {
    throw dirError('目录名须为 1–120 个字符，且不能包含 /、\\、控制字符或 . / ..');
  }
  const { absHome, realHome } = resolveHomeRoot(home);
  const rawParent = typeof parentPath === 'string' ? parentPath.trim() : '';
  if (!rawParent) throw dirError('父目录不能为空');
  let expandedParent = rawParent;
  if (expandedParent === '~') expandedParent = absHome;
  else if (expandedParent.startsWith('~/') || expandedParent.startsWith('~\\')) expandedParent = path.join(absHome, expandedParent.slice(2));
  if (!path.isAbsolute(expandedParent)) throw dirError('父目录必须是绝对路径');
  let parentReal;
  try {
    const st = fs.statSync(expandedParent);
    if (!st.isDirectory()) throw dirError('父路径不是文件夹');
    parentReal = fs.realpathSync(expandedParent);
  } catch (err) {
    if (err.statusCode) throw err;
    throw dirError('父目录不存在');
  }
  if (parentReal !== realHome && !isStrictlyInside(parentReal, realHome)) {
    throw dirError('只能在自己的主目录内新建文件夹');
  }
  const target = path.join(parentReal, cleanName);
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw dirError(`无法检查目标目录：${err.message}`);
  }
  if (targetStat) {
    if (!targetStat.isDirectory()) throw dirError(`目标已存在且不是文件夹：${cleanName}`);
    return { ok: true, created: false, path: target };
  }
  try {
    fs.mkdirSync(target, { mode: 0o755 });
  } catch (err) {
    if (err.code === 'EEXIST') {
      try {
        if (fs.lstatSync(target).isDirectory()) return { ok: true, created: false, path: target };
      } catch {}
      throw dirError(`目标已存在且不是文件夹：${cleanName}`);
    }
    throw dirError(`新建目录失败：${err.message}`);
  }
  return { ok: true, created: true, path: target };
}

// Resolve and (recursively) create a user directory that is strictly inside $HOME,
// verifying the nearest existing ancestor's realpath to block symlink escapes.
export function ensureSafeUserDir(rawPath, { home = os.homedir() } = {}) {
  if (typeof rawPath !== 'string') throw dirError('目录路径无效');
  let input = rawPath.trim();
  if (!input || input.includes('\0')) throw dirError('目录路径无效');
  const { absHome, realHome } = resolveHomeRoot(home);
  if (input === '~') input = absHome;
  else if (input.startsWith('~/') || input.startsWith('~\\')) input = path.join(absHome, input.slice(2));
  if (!path.isAbsolute(input)) throw dirError('目录路径必须是绝对路径或 ~ 开头');
  const target = path.resolve(input);
  const fsRoot = path.parse(target).root;
  if (target === fsRoot) throw dirError('不能使用系统根目录');
  if (target === absHome || target === realHome) throw dirError('不能使用主目录本身');
  const lexicallyInside = isStrictlyInside(target, absHome) || isStrictlyInside(target, realHome);
  if (!lexicallyInside) throw dirError('只能在自己的主目录内创建目录');

  const ancestor = nearestExistingAncestor(target);
  let ancestorReal;
  try {
    ancestorReal = fs.realpathSync(ancestor);
  } catch (err) {
    throw dirError(`目录路径无效：${err.message}`);
  }
  if (ancestorReal !== realHome && !isStrictlyInside(ancestorReal, realHome)) {
    throw dirError('目录路径越出主目录范围');
  }

  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw dirError(`无法检查目录：${err.message}`);
  }
  if (existing) {
    let st;
    try {
      st = fs.statSync(target);
    } catch (err) {
      throw dirError(`目录路径无效：${err.message}`);
    }
    if (!st.isDirectory()) throw dirError(`路径已存在且不是文件夹：${target}`);
    const realTarget = fs.realpathSync(target);
    if (realTarget === realHome || !isStrictlyInside(realTarget, realHome)) {
      throw dirError('目录路径越出主目录范围');
    }
    return realTarget;
  }

  try {
    fs.mkdirSync(target, { recursive: true, mode: 0o755 });
    const realTarget = fs.realpathSync(target);
    if (realTarget === realHome || !isStrictlyInside(realTarget, realHome)) {
      throw dirError('目录路径越出主目录范围');
    }
    return realTarget;
  } catch (err) {
    if (err.statusCode) throw err;
    throw dirError(`新建目录失败：${err.message}`);
  }
}

export function readFileMetaPayload(rawPath, cwd = '') {
  const { filePath, lineStart, lineEnd } = resolveLocalPath(rawPath, cwd);
  if (!fs.existsSync(filePath)) {
    const err = new Error(`文件不存在：${filePath}`);
    err.statusCode = 404;
    throw err;
  }
  const st = fs.statSync(filePath);
  const name = path.basename(filePath) || filePath;
  const rawUrl = `/api/file?path=${encodeURIComponent(filePath)}`;
  const downloadUrl = `${rawUrl}&download=1`;

  if (st.isDirectory()) {
    const parent = path.dirname(filePath);
    const items = fs.readdirSync(filePath, { withFileTypes: true })
      .slice(0, 300)
      .map((ent) => {
        const full = path.join(filePath, ent.name);
        let size = 0;
        let mtimeMs = 0;
        let isDir = ent.isDirectory();
        try {
          const s = fs.statSync(full);
          size = s.size;
          mtimeMs = Math.trunc(s.mtimeMs);
          isDir = s.isDirectory();
        } catch {}
        return {
          name: ent.name,
          path: full,
          isDir,
          size,
          mtimeMs,
          kind: isDir ? 'dir' : classifyFileKind(full),
        };
      })
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    return {
      kind: 'dir',
      path: filePath,
      parent: parent !== filePath ? parent : '',
      name,
      entries: items,
      rawUrl,
    };
  }

  if (!st.isFile()) {
    const err = new Error('仅支持读取常规文件，禁止访问管道/设备/特殊文件');
    err.statusCode = 400;
    throw err;
  }

  let kind = classifyFileKind(filePath);
  const mime = mimeFor(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const baseMeta = {
    kind,
    path: filePath,
    dir: path.dirname(filePath),
    name,
    ext,
    mime,
    size: st.size,
    mtimeMs: Math.trunc(st.mtimeMs),
    lineStart,
    lineEnd,
    rawUrl,
    downloadUrl,
  };

  if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
    return baseMeta;
  }

  const MAX_TEXT_PREVIEW = 512 * 1024;
  if (kind === 'binary' && st.size <= MAX_TEXT_PREVIEW) {
    try {
      const fd = fs.openSync(filePath, 'r');
      const probe = Buffer.alloc(Math.min(st.size, 4096));
      try {
        if (probe.length > 0) fs.readSync(fd, probe, 0, probe.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (looksTextBuffer(probe)) kind = 'text';
    } catch {}
  }

  if (kind === 'markdown' || kind === 'text' || kind === 'html') {
    const readLen = Math.min(st.size, MAX_TEXT_PREVIEW);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(readLen);
    try {
      if (readLen > 0) fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    return {
      ...baseMeta,
      kind,
      text: buf.toString('utf8'),
      truncated: st.size > MAX_TEXT_PREVIEW,
    };
  }

  return baseMeta;
}

export function serveLocalFile(req, res, rawPath, { cwd = '', download = false } = {}) {
  const { filePath } = resolveLocalPath(rawPath, cwd);
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `file not found: ${filePath}` }));
    return;
  }
  const st = fs.statSync(filePath);
  if (st.isDirectory()) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'path is a directory; use /api/file-meta' }));
    return;
  }
  if (!st.isFile()) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'only regular files are supported' }));
    return;
  }

  const mime = mimeFor(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const headers = {
    'Content-Type': download ? 'application/octet-stream' : mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=30',
    'X-Content-Type-Options': 'nosniff',
  };
  if (download) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(baseName)}`;
  }
  // Sandbox inline SVG, XML & HTML so untrusted local/uploaded files cannot access WebMUX cookies/origin.
  if ((ext === '.svg' || ext === '.xml' || ext === '.html' || ext === '.htm') && !download) {
    headers['Content-Security-Policy'] = (ext === '.svg' || ext === '.xml')
      ? "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; sandbox"
      : 'sandbox allow-scripts allow-forms';
  }

  const pipeFile = (opts) => {
    const stream = fs.createReadStream(filePath, opts);
    const abort = () => { if (!stream.destroyed) stream.destroy(); };
    res.on('close', abort);
    stream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  };

  const rangeHeader = String(req.headers.range || '');
  if (rangeHeader && st.size > 0) {
    const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      if (!m[1] && !m[2]) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : st.size - 1;
      if (!m[1] && m[2]) {
        const suffixLen = Number(m[2]);
        if (!suffixLen) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        start = Math.max(0, st.size - suffixLen);
        end = st.size - 1;
      }
      end = Math.min(end, st.size - 1);
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      pipeFile({ start, end });
      return;
    }
  }

  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  pipeFile();
}

// ---- Tailscale / Localhost smart opener & authenticated loopback proxy ----

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '0.0.0.0', '::1', '[::1]']);

export function parseLoopbackUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return null;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    protocol: u.protocol,
    port,
    pathname: u.pathname || '/',
    search: u.search || '',
    hash: u.hash || '',
  };
}

export function detectTailscaleIpv4() {
  const ifaces = os.networkInterfaces();
  if (ifaces.tailscale0) {
    const v4 = ifaces.tailscale0.find((a) => a.family === 'IPv4' && !a.internal);
    if (v4?.address) return v4.address;
  }
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) {
        return a.address;
      }
    }
  }
  return '';
}

function probeTcpReachable(host, port, timeoutMs = 180) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function extractRequestHost(req) {
  const raw = String(req.headers.host || '').split(',')[0].trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  return raw.replace(/:\d+$/, '');
}

function isLocalInterfaceIp(host) {
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host.toLowerCase())) return true;
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info && info.address === host) return true;
    }
  }
  return false;
}

function escapeHtmlBasic(s) {
  return String(s || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function extractRequestProto(req) {
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xf === 'https' || xf === 'http') return xf;
  return req.socket?.encrypted ? 'https' : 'http';
}

// Decides the best reachable URL for a server-local http://127.0.0.1:<port>/... link:
// 1) If accessed locally on loopback -> direct 127.0.0.1:<port>
// 2) If accessed over HTTP via Tailscale / LAN and <port> is bound non-loopback -> direct http://<clientHost>:<port>
// 3) Otherwise (service only listens on 127.0.0.1, or accessed via HTTPS tunnel) -> /proxy/<port>/...
export async function resolveOpenLocalTarget(req, rawUrl, { selfPort = 0, probeTcp = probeTcpReachable } = {}) {
  const target = parseLoopbackUrl(rawUrl);
  if (!target) {
    const err = new Error('仅支持跳转本机 localhost / 127.0.0.1 / 0.0.0.0 链接');
    err.statusCode = 400;
    throw err;
  }
  const rawSuffix = `${target.pathname}${target.search}${target.hash}`;
  const suffix = rawSuffix.replace(/^\/+/, '/');
  if (selfPort && target.port === selfPort) {
    return { mode: 'self', location: suffix };
  }
  const clientHost = extractRequestHost(req);
  const proto = extractRequestProto(req);

  if (!clientHost || LOOPBACK_HOSTS.has(clientHost.toLowerCase())) {
    return { mode: 'direct-local', location: `${target.protocol}//127.0.0.1:${target.port}${suffix}` };
  }

  if (proto === 'http' && target.protocol === 'http:') {
    // Only probe local/Tailscale interface IPs to prevent SSRF TCP port scanning via spoofed Host headers.
    const tsIp = detectTailscaleIpv4();
    const candidate = /^\d+\.\d+\.\d+\.\d+$/.test(clientHost) ? clientHost : tsIp;
    const probeHost = candidate && isLocalInterfaceIp(candidate) ? candidate : '';
    if (probeHost && await probeTcp(probeHost, target.port)) {
      return { mode: 'direct-tailscale', location: `http://${probeHost}:${target.port}${suffix}` };
    }
  }

  return { mode: 'proxy', location: `/proxy/${target.port}${suffix}` };
}

export function handleLoopbackProxy(req, res, { port, restPath, selfPort = 0 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (selfPort && port === selfPort)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `invalid proxy target port: ${port}` }));
    return;
  }
  const prefix = `/proxy/${port}`;
  const targetPath = restPath && restPath.startsWith('/') ? restPath : `/${restPath || ''}`;
  const fwdHeaders = { ...req.headers };
  delete fwdHeaders.cookie;
  delete fwdHeaders.authorization;
  delete fwdHeaders['accept-encoding']; // simplify HTML base rewriting without double decompression
  fwdHeaders.host = `127.0.0.1:${port}`;

  const proxyReq = http.request({
    hostname: '127.0.0.1',
    port,
    path: targetPath,
    method: req.method,
    headers: fwdHeaders,
  }, (proxyRes) => {
    const outHeaders = { ...proxyRes.headers };
    delete outHeaders['set-cookie'];
    // Sandbox proxied loopback responses into an opaque origin so proxied apps cannot read WebMUX cookies or call /api/*.
    outHeaders['content-security-policy'] = 'sandbox allow-forms allow-modals allow-popups allow-scripts';
    if (outHeaders.location) {
      const loc = String(outHeaders.location);
      const localLoc = parseLoopbackUrl(loc);
      if (localLoc && localLoc.port === port) {
        outHeaders.location = `${prefix}${localLoc.pathname}${localLoc.search}${localLoc.hash}`;
      } else if (loc.startsWith('/') && !loc.startsWith(`${prefix}/`)) {
        outHeaders.location = `${prefix}${loc}`;
      }
    }
    const ct = String(outHeaders['content-type'] || '').toLowerCase();
    if (ct.includes('text/html') && !outHeaders['content-encoding']) {
      const MAX_HTML_REWRITE_BYTES = 4 * 1024 * 1024;
      const chunks = [];
      let totalBytes = 0;
      let overflow = false;
      proxyRes.on('error', () => { if (!res.writableEnded) res.end(); });
      const onData = (c) => {
        totalBytes += c.length;
        if (totalBytes > MAX_HTML_REWRITE_BYTES) {
          overflow = true;
          proxyRes.pause();
          proxyRes.removeListener('data', onData);
          proxyRes.removeListener('end', onEnd);
          res.writeHead(proxyRes.statusCode || 200, outHeaders);
          for (const prev of chunks) res.write(prev);
          chunks.length = 0;
          res.write(c);
          proxyRes.pipe(res);
          return;
        }
        chunks.push(c);
      };
      const onEnd = () => {
        if (overflow) return;
        let html = Buffer.concat(chunks).toString('utf8');
        if (!/<base\s/i.test(html)) {
          if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, `<head$1><base href="${prefix}/">`);
          else html = `<base href="${prefix}/">${html}`;
        }
        html = html.replace(/(\b(?:src|href|action)=["'])\/(?!\/|proxy\/)/gi, `$1${prefix}/`);
        const buf = Buffer.from(html, 'utf8');
        delete outHeaders['content-length'];
        delete outHeaders['transfer-encoding'];
        outHeaders['content-length'] = buf.length;
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        res.end(buf);
      };
      proxyRes.on('data', onData);
      proxyRes.on('end', onEnd);
      return;
    }
    proxyRes.on('error', () => { if (!res.writableEnded) res.end(); });
    res.writeHead(proxyRes.statusCode || 200, outHeaders);
    proxyRes.pipe(res);
  });

  res.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy();
  });
  proxyReq.on('error', (err) => {
    log('warn', 'web.proxy', { port, message: err.message });
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><body style="background:#0d0f13;color:#e8edf5;font-family:monospace;padding:32px"><h3>PRTS PROXY // 502 BAD GATEWAY</h3><p>无法连接本机 127.0.0.1:${port}（${escapeHtmlBasic(err.message)}）</p><p>请确认对应服务正在本机运行。</p></body>`);
    }
  });
  req.pipe(proxyReq);
}

export function handleLoopbackUpgrade(req, socket, head, { port, restPath, selfPort = 0 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (selfPort && port === selfPort)) {
    socket.destroy();
    return;
  }
  const targetPath = restPath && restPath.startsWith('/') ? restPath : `/${restPath || ''}`;
  const upstream = net.connect(port, '127.0.0.1', () => {
    if (socket.destroyed) {
      upstream.destroy();
      return;
    }
    const lines = [`${req.method || 'GET'} ${targetPath} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      const lk = k.toLowerCase();
      if (lk === 'host') { lines.push(`Host: 127.0.0.1:${port}`); continue; }
      if (lk === 'cookie' || lk === 'authorization') continue;
      lines.push(`${k}: ${v}`);
    }
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
}
