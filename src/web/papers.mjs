import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBlockedSecretPath, resolveLocalPath } from './files.mjs';

export const DEFAULT_PAPERS_DIR = path.join(os.homedir(), 'research', 'papers');
export const PAPER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
export const ARXIV_ID_RE = /(?:arxiv\.org\/(?:abs|pdf|html|e-print)\/|arxiv:)?(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?/i;
export const DEFAULT_MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_MD_BYTES = 2 * 1024 * 1024;
export const MAX_HEAD_BYTES = 6144;
export const MAX_MANIFEST_BYTES = 512 * 1024;
export const MAX_NOTES_BYTES = 512 * 1024;
export const MAX_COMMENTS_BYTES = 512 * 1024;
export const FOLDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NON_PAPER_DIR_RE = /(?:^|[_-])(?:print_pack|export_pack|exports|scripts|archive_pack|__pycache__)$/i;
const VALID_FOLDER_COLORS = new Set(['cyan', 'violet', 'green', 'amber', 'rose', 'blue', 'slate']);
const LIBRARY_META_FILE = '.fmux-library.json';
const NOTES_FILE = 'NOTES.md';
const COMMENTS_FILE = '.fmux-comments.json';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif']);
const ASSET_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.ipynb': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const LOCAL_SOURCE_EXTS = new Set(['.pdf', '.md', '.txt']);

export class PaperError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'PaperError';
    this.status = status;
  }
}

function httpError(status, message) {
  return new PaperError(status, message);
}

export function isSubpath(baseRealDir, targetRealPath) {
  const rel = path.relative(baseRealDir, targetRealPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Unified bounded regular-file reader used by listPapers, getPaper, manifest & inbox checks.
// Strictly enforces realpath containment, rejects symlinks escaping baseRealDir,
// rejects FIFO/device/directory via O_RDONLY|O_NONBLOCK + fstatSync().isFile(), and caps read bytes.
// Zero SHA256 / zero content hashing.
export function readBoundedRegularFile(baseRealDir, targetPath, { maxBytes = MAX_MD_BYTES } = {}) {
  if (!baseRealDir || !targetPath) return null;
  let real;
  try {
    real = fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  if (!isSubpath(baseRealDir, real)) return null;

  let st;
  try {
    st = fs.statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(real, openFlags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return null;
    const toRead = Math.min(fst.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const content = buf.subarray(0, offset).toString('utf8');
    return {
      realPath: real,
      size: fst.size,
      mtimeMs: fst.mtimeMs,
      truncated: fst.size > maxBytes,
      content,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Verify that targetPath resolves strictly inside baseRealDir and is a regular file (zero blocking on FIFO).
function statBoundedRegularFile(baseRealDir, targetPath) {
  if (!baseRealDir || !targetPath) return null;
  let real;
  try {
    real = fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  if (!isSubpath(baseRealDir, real)) return null;
  let st;
  try {
    st = fs.statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return { realPath: real, size: st.size, mtimeMs: st.mtimeMs };
}

// Atomic regular-file writer strictly bounded inside baseRealDir (rejects symlink target via lstatSync).
function writeBoundedRegularFile(baseRealDir, filename, content, { maxBytes = MAX_NOTES_BYTES } = {}) {
  const safeFile = path.basename(String(filename || '').trim());
  if (!safeFile || safeFile === '.' || safeFile === '..' || safeFile.includes('/') || safeFile.includes('\\')) {
    throw httpError(400, '非法的文件名');
  }
  const text = String(content ?? '');
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength > maxBytes) {
    throw httpError(413, `内容超过大小上限 (${Math.round(maxBytes / 1024)}KB)`);
  }
  const targetPath = path.join(baseRealDir, safeFile);
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      throw httpError(403, `拒绝写入符号链接文件: ${safeFile}`);
    }
    if (!lst.isFile()) {
      throw httpError(400, `目标不是普通文件: ${safeFile}`);
    }
  } catch (err) {
    if (err.status) throw err;
    if (err.code !== 'ENOENT') throw httpError(400, `无法访问目标文件: ${err.message}`);
  }
  const tmpPath = path.join(baseRealDir, `.tmp-${safeFile}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    fs.writeFileSync(fd, buf);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
    const st = fs.statSync(targetPath);
    return { realPath: targetPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    if (err.status) throw err;
    throw httpError(500, `保存文件失败: ${err.message}`);
  }
}

// Strictly validate that <rootReal>/_inbox is a real directory inside rootReal (never an external symlink).
export function ensureBoundedInboxDir(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) {
    fs.mkdirSync(resolvedRoot, { recursive: true });
  }
  const rootReal = fs.realpathSync(resolvedRoot);
  const inboxPath = path.join(rootReal, '_inbox');

  let exists = false;
  try {
    const lst = fs.lstatSync(inboxPath);
    exists = true;
    if (lst.isSymbolicLink()) {
      throw httpError(403, '收件目录 _inbox 不能是符号链接');
    }
    if (!lst.isDirectory()) {
      throw httpError(400, '收件目录 _inbox 不是有效目录');
    }
  } catch (err) {
    if (err.status) throw err;
    if (err.code !== 'ENOENT') throw httpError(400, `无法访问收件目录: ${err.message}`);
  }

  if (!exists) {
    fs.mkdirSync(inboxPath, { recursive: false });
    const lst = fs.lstatSync(inboxPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw httpError(403, '收件目录 _inbox 校验失败');
    }
  }

  const inboxReal = fs.realpathSync(inboxPath);
  if (path.relative(rootReal, inboxReal) !== '_inbox') {
    throw httpError(403, '收件目录 _inbox 越界，已拒绝');
  }
  return { rootReal, inboxReal };
}

export function sanitizePdfFilename(rawName = 'paper.pdf') {
  const base = path.basename(String(rawName || 'paper.pdf').trim());
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 96) || 'paper.pdf';
  return /\.pdf$/i.test(cleaned) ? cleaned : `${cleaned}.pdf`;
}

export function parseArxivId(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(ARXIV_ID_RE);
  return m ? m[1] : '';
}

function extractMarkdownSummary(text = '', fallbackTitle = '') {
  const lines = String(text || '').split('\n');
  let title = '';
  let takeaway = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!title && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, '').replace(/\*\*/g, '').trim().slice(0, 180);
      continue;
    }
    if (!takeaway && /^>\s*\*\*Takeaway\*\*/i.test(line)) {
      takeaway = line.replace(/^>\s*\*\*Takeaway\*\*\s*[:：]?\s*/i, '').replace(/\*\*/g, '').trim().slice(0, 220);
      continue;
    }
    if (!takeaway && /^>\s+/.test(line) && !/^>\s*\[!/.test(line)) {
      const candidate = line.replace(/^>\s+/, '').replace(/\*\*/g, '').trim();
      if (candidate.length >= 16) takeaway = candidate.slice(0, 220);
    }
    if (title && takeaway) break;
  }
  if (!takeaway) {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('!') || line.startsWith('|') || line.startsWith('---')) continue;
      if (line.length >= 20) {
        takeaway = line.replace(/^[-*]\s+/, '').replace(/\*\*/g, '').trim().slice(0, 220);
        break;
      }
    }
  }
  const arxivFromText = parseArxivId(text.slice(0, 1500));
  return {
    title: title || fallbackTitle,
    takeaway,
    arxivFromText,
  };
}

function paperAssetUrl(paperId, relPath) {
  return `/api/papers/${encodeURIComponent(paperId)}/asset?path=${encodeURIComponent(relPath)}`;
}

function loadFeishuManifest(rootReal) {
  const res = readBoundedRegularFile(rootReal, path.join(rootReal, 'feishu_wiki_manifest.json'), {
    maxBytes: MAX_MANIFEST_BYTES,
  });
  if (!res) return null;
  try {
    const parsed = JSON.parse(res.content);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function findFeishuUrl(manifest, paperId, arxivId) {
  const nodes = manifest?.nodes;
  if (!nodes || typeof nodes !== 'object') return '';
  const idLower = String(paperId || '').toLowerCase();
  const slugPart = idLower.replace(/^\d{4}\.\d{4,5}_?/, '');
  for (const [k, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object' || !node.url) continue;
    const kl = k.toLowerCase();
    const tl = String(node.title || '').toLowerCase();
    if (kl === idLower || (arxivId && (kl.includes(arxivId) || tl.includes(arxivId)))) {
      return String(node.url);
    }
    if (slugPart && slugPart.length >= 3 && (kl.includes(slugPart) || tl.includes(slugPart))) {
      return String(node.url);
    }
  }
  return '';
}

function scanBoundedSubdirFiles(paperRealDir, subdirRel, extSet) {
  const subPath = subdirRel ? path.join(paperRealDir, subdirRel) : paperRealDir;
  let subReal;
  try {
    subReal = fs.realpathSync(subPath);
  } catch {
    return [];
  }
  if (subdirRel && !isSubpath(paperRealDir, subReal)) return [];
  let entries;
  try {
    entries = fs.readdirSync(subReal, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent || ent.name.startsWith('.')) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (extSet && !extSet.has(ext)) continue;
    const candidate = path.join(subReal, ent.name);
    const info = statBoundedRegularFile(paperRealDir, candidate);
    if (!info) continue;
    const relPath = path.relative(paperRealDir, info.realPath).split(path.sep).join('/');
    out.push({
      name: ent.name,
      relPath,
      ext,
      size: info.size,
      mtimeMs: info.mtimeMs,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function createPaperLibrary({ papersDir = DEFAULT_PAPERS_DIR } = {}) {
  const configuredDir = path.resolve(papersDir || DEFAULT_PAPERS_DIR);

  function resolveRootReal() {
    try {
      const r = fs.realpathSync(configuredDir);
      const st = fs.statSync(r);
      return st.isDirectory() ? r : '';
    } catch {
      return '';
    }
  }

  function resolvePaperRealDir(rootReal, paperId) {
    const id = String(paperId || '').trim();
    if (!PAPER_ID_RE.test(id) || id === '_inbox') {
      throw httpError(400, `无效的论文 ID: ${paperId}`);
    }
    const candidate = path.join(rootReal, id);
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      throw httpError(404, `找不到论文目录: ${id}`);
    }
    if (!isSubpath(rootReal, real)) {
      throw httpError(403, `论文目录越界: ${id}`);
    }
    const st = fs.statSync(real);
    if (!st.isDirectory()) {
      throw httpError(404, `找不到论文目录: ${id}`);
    }
    return { id, paperRealDir: real, dirMtimeMs: st.mtimeMs };
  }

  function readLibraryMeta(rootReal) {
    const empty = { version: 1, folders: [], assignments: {} };
    if (!rootReal) return empty;
    const raw = readBoundedRegularFile(rootReal, path.join(rootReal, LIBRARY_META_FILE), { maxBytes: MAX_MANIFEST_BYTES });
    if (!raw) return empty;
    try {
      const parsed = JSON.parse(raw.content);
      const folders = Array.isArray(parsed?.folders)
        ? parsed.folders
          .filter((f) => f && typeof f === 'object' && FOLDER_ID_RE.test(String(f.id || '')))
          .map((f, idx) => ({
            id: String(f.id),
            name: String(f.name || f.id).trim().slice(0, 80) || String(f.id),
            color: VALID_FOLDER_COLORS.has(f.color) ? f.color : 'cyan',
            order: Number.isFinite(Number(f.order)) ? Number(f.order) : idx,
          }))
          .sort((a, b) => a.order - b.order)
        : [];
      const validIds = new Set(folders.map((f) => f.id));
      const assignments = {};
      if (parsed?.assignments && typeof parsed.assignments === 'object') {
        for (const [pid, fid] of Object.entries(parsed.assignments)) {
          if (PAPER_ID_RE.test(pid) && validIds.has(String(fid || ''))) {
            assignments[pid] = String(fid);
          }
        }
      }
      return { version: 1, folders, assignments };
    } catch {
      return empty;
    }
  }

  function writeLibraryMeta(rootReal, meta) {
    writeBoundedRegularFile(rootReal, LIBRARY_META_FILE, JSON.stringify(meta, null, 2) + '\n', { maxBytes: MAX_MANIFEST_BYTES });
  }

  function readPaperCommentsList(paperRealDir) {
    const raw = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, COMMENTS_FILE), { maxBytes: MAX_COMMENTS_BYTES });
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw.content);
      const list = Array.isArray(parsed?.comments) ? parsed.comments : (Array.isArray(parsed) ? parsed : []);
      return list
        .filter((c) => c && typeof c === 'object' && c.id && c.text)
        .map((c) => ({
          id: String(c.id),
          section: String(c.section || '').slice(0, 140),
          quote: String(c.quote || '').slice(0, 600),
          text: String(c.text || '').slice(0, 4000),
          resolved: Boolean(c.resolved),
          createdAt: Number(c.createdAt || 0),
          updatedAt: Number(c.updatedAt || c.createdAt || 0),
        }));
    } catch {
      return [];
    }
  }

  function inspectPaperDir(rootReal, id, manifest, libMeta = null) {
    if (!PAPER_ID_RE.test(id) || id === '_inbox' || NON_PAPER_DIR_RE.test(id)) return null;
    let paperRealDir;
    let dirStat;
    try {
      paperRealDir = fs.realpathSync(path.join(rootReal, id));
      if (!isSubpath(rootReal, paperRealDir)) return null;
      dirStat = fs.statSync(paperRealDir);
      if (!dirStat.isDirectory()) return null;
    } catch {
      return null;
    }

    const briefingHead = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, 'README.md'), { maxBytes: MAX_HEAD_BYTES });
    const rl101Head = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, 'rl101', 'RL101_Tutorial.md'), { maxBytes: MAX_HEAD_BYTES });
    const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf']));
    const rootScripts = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.py', '.sh']));
    const figures = scanBoundedSubdirFiles(paperRealDir, 'figures', IMAGE_EXTS);
    const animations = scanBoundedSubdirFiles(paperRealDir, 'rl101/animations', IMAGE_EXTS);
    const rl101Figs = scanBoundedSubdirFiles(paperRealDir, 'rl101/figures', IMAGE_EXTS);
    const notebooks = scanBoundedSubdirFiles(paperRealDir, 'rl101', new Set(['.ipynb', '.py']));

    if (!briefingHead && !rl101Head) {
      // Without README.md or RL101_Tutorial.md, exclude bulk PDF packs / utility script folders (e.g. rua_print_pack)
      if (pdfs.length === 0 || pdfs.length >= 4 || rootScripts.length > 0) return null;
    }

    const notesStat = statBoundedRegularFile(paperRealDir, path.join(paperRealDir, NOTES_FILE));
    const comments = readPaperCommentsList(paperRealDir);
    const unresolvedCommentCount = comments.filter((c) => !c.resolved).length;

    const primaryText = briefingHead?.content || rl101Head?.content || '';
    const { title, takeaway, arxivFromText } = extractMarkdownSummary(primaryText, id);
    const arxivId = parseArxivId(id) || arxivFromText || '';
    const allVisuals = [...figures, ...rl101Figs, ...animations];
    const gifCount = allVisuals.filter((f) => f.ext === '.gif').length;
    const figureCount = allVisuals.length - gifCount;

    const mtimes = [
      briefingHead?.mtimeMs || 0,
      rl101Head?.mtimeMs || 0,
      notesStat?.mtimeMs || 0,
      ...pdfs.map((p) => p.mtimeMs),
      ...allVisuals.map((f) => f.mtimeMs),
    ].filter((n) => n > 0);
    const updatedAt = mtimes.length ? Math.max(...mtimes) : dirStat.mtimeMs;

    return {
      id,
      title,
      takeaway,
      arxivId,
      arxivUrl: arxivId ? `https://arxiv.org/abs/${arxivId}` : '',
      feishuUrl: findFeishuUrl(manifest, id, arxivId),
      folderId: libMeta?.assignments?.[id] || '',
      hasBriefing: Boolean(briefingHead),
      hasRl101: Boolean(rl101Head),
      hasNotes: Boolean(notesStat && notesStat.size > 0),
      commentCount: comments.length,
      unresolvedCommentCount,
      figureCount,
      gifCount,
      pdfCount: pdfs.length,
      notebookCount: notebooks.length,
      updatedAt: Math.round(updatedAt),
    };
  }

  function listPapers({ q = '' } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) return { papersDir: configuredDir, folders: [], assignments: {}, papers: [] };
    const manifest = loadFeishuManifest(rootReal);
    const libMeta = readLibraryMeta(rootReal);
    let entries;
    try {
      entries = fs.readdirSync(rootReal, { withFileTypes: true });
    } catch {
      return { papersDir: rootReal, folders: libMeta.folders, assignments: libMeta.assignments, papers: [] };
    }
    const items = [];
    for (const ent of entries) {
      if (!ent || ent.name.startsWith('.') || ent.name === '_inbox') continue;
      const meta = inspectPaperDir(rootReal, ent.name, manifest, libMeta);
      if (meta) items.push(meta);
    }
    items.sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
    const cleanQ = String(q || '').trim().toLowerCase();
    const filtered = cleanQ
      ? items.filter((p) => `${p.id} ${p.title} ${p.takeaway} ${p.arxivId}`.toLowerCase().includes(cleanQ))
      : items;
    return { papersDir: rootReal, folders: libMeta.folders, assignments: libMeta.assignments, papers: filtered };
  }

  function getPaper(paperId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const manifest = loadFeishuManifest(rootReal);
    const libMeta = readLibraryMeta(rootReal);
    const meta = inspectPaperDir(rootReal, id, manifest, libMeta);
    if (!meta) throw httpError(404, `找不到有效论文产物: ${id}`);

    const briefingFile = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, 'README.md'), { maxBytes: MAX_MD_BYTES });
    const rl101File = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, 'rl101', 'RL101_Tutorial.md'), { maxBytes: MAX_MD_BYTES });
    const notesFile = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, NOTES_FILE), { maxBytes: MAX_NOTES_BYTES });
    const comments = readPaperCommentsList(paperRealDir);
    const figuresRaw = [
      ...scanBoundedSubdirFiles(paperRealDir, 'figures', IMAGE_EXTS),
      ...scanBoundedSubdirFiles(paperRealDir, 'rl101/figures', IMAGE_EXTS),
      ...scanBoundedSubdirFiles(paperRealDir, 'rl101/animations', IMAGE_EXTS),
    ];
    const seenRel = new Set();
    const figures = [];
    for (const f of figuresRaw) {
      if (seenRel.has(f.relPath)) continue;
      seenRel.add(f.relPath);
      figures.push({
        name: f.name,
        relPath: f.relPath,
        kind: f.ext === '.gif' ? 'gif' : 'image',
        size: f.size,
        url: paperAssetUrl(id, f.relPath),
      });
    }
    const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf'])).map((p) => ({
      name: p.name,
      relPath: p.relPath,
      size: p.size,
      url: paperAssetUrl(id, p.relPath),
    }));
    const notebooks = scanBoundedSubdirFiles(paperRealDir, 'rl101', new Set(['.ipynb', '.py'])).map((n) => ({
      name: n.name,
      relPath: n.relPath,
      size: n.size,
      url: paperAssetUrl(id, n.relPath),
    }));

    return {
      meta,
      briefing: briefingFile
        ? { exists: true, relPath: 'README.md', docSubdir: '', truncated: briefingFile.truncated, content: briefingFile.content }
        : { exists: false, relPath: 'README.md', docSubdir: '', truncated: false, content: '' },
      rl101: rl101File
        ? { exists: true, relPath: 'rl101/RL101_Tutorial.md', docSubdir: 'rl101', truncated: rl101File.truncated, content: rl101File.content }
        : { exists: false, relPath: 'rl101/RL101_Tutorial.md', docSubdir: 'rl101', truncated: false, content: '' },
      notes: notesFile
        ? { exists: true, content: notesFile.content, updatedAt: Math.round(notesFile.mtimeMs) }
        : { exists: false, content: '', updatedAt: 0 },
      comments,
      figures,
      pdfs,
      notebooks,
    };
  }

  function createFolder({ name = '', color = 'cyan' } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const cleanName = String(name || '').trim().slice(0, 80);
    if (!cleanName) throw httpError(400, '文件夹名称不能为空');
    const meta = readLibraryMeta(rootReal);
    const id = `fld_${crypto.randomBytes(4).toString('hex')}`;
    const folder = {
      id,
      name: cleanName,
      color: VALID_FOLDER_COLORS.has(color) ? color : 'cyan',
      order: meta.folders.length,
    };
    meta.folders.push(folder);
    writeLibraryMeta(rootReal, meta);
    return { ok: true, folder, folders: meta.folders, assignments: meta.assignments };
  }

  function updateFolder(folderId, { name, color } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const fid = String(folderId || '').trim();
    if (!FOLDER_ID_RE.test(fid)) throw httpError(400, '无效的文件夹 ID');
    const meta = readLibraryMeta(rootReal);
    const folder = meta.folders.find((f) => f.id === fid);
    if (!folder) throw httpError(404, `找不到文件夹: ${fid}`);
    if (name !== undefined) {
      const cleanName = String(name || '').trim().slice(0, 80);
      if (!cleanName) throw httpError(400, '文件夹名称不能为空');
      folder.name = cleanName;
    }
    if (color !== undefined && VALID_FOLDER_COLORS.has(color)) {
      folder.color = color;
    }
    writeLibraryMeta(rootReal, meta);
    return { ok: true, folder, folders: meta.folders, assignments: meta.assignments };
  }

  function deleteFolder(folderId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const fid = String(folderId || '').trim();
    if (!FOLDER_ID_RE.test(fid)) throw httpError(400, '无效的文件夹 ID');
    const meta = readLibraryMeta(rootReal);
    const idx = meta.folders.findIndex((f) => f.id === fid);
    if (idx < 0) throw httpError(404, `找不到文件夹: ${fid}`);
    meta.folders.splice(idx, 1);
    for (const [pid, assigned] of Object.entries(meta.assignments)) {
      if (assigned === fid) delete meta.assignments[pid];
    }
    writeLibraryMeta(rootReal, meta);
    return { ok: true, folders: meta.folders, assignments: meta.assignments };
  }

  function assignPaperFolder(paperId, folderId = '') {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id } = resolvePaperRealDir(rootReal, paperId);
    const meta = readLibraryMeta(rootReal);
    const fid = String(folderId || '').trim();
    if (!fid) {
      delete meta.assignments[id];
    } else {
      if (!meta.folders.some((f) => f.id === fid)) {
        throw httpError(404, `找不到目标文件夹: ${fid}`);
      }
      meta.assignments[id] = fid;
    }
    writeLibraryMeta(rootReal, meta);
    return { ok: true, paperId: id, folderId: meta.assignments[id] || '', folders: meta.folders, assignments: meta.assignments };
  }

  function savePaperNotes(paperId, content = '') {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const saved = writeBoundedRegularFile(paperRealDir, NOTES_FILE, String(content ?? ''), { maxBytes: MAX_NOTES_BYTES });
    return {
      ok: true,
      paperId: id,
      notes: { exists: saved.size > 0, content: String(content ?? ''), updatedAt: saved.mtimeMs },
    };
  }

  function addPaperComment(paperId, { section = '', quote = '', text = '' } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const cleanText = String(text || '').trim().slice(0, 4000);
    if (!cleanText) throw httpError(400, '评论内容不能为空');
    const comments = readPaperCommentsList(paperRealDir);
    const now = Date.now();
    const comment = {
      id: `cmt_${crypto.randomBytes(4).toString('hex')}`,
      section: String(section || '').trim().slice(0, 140),
      quote: String(quote || '').trim().slice(0, 600),
      text: cleanText,
      resolved: false,
      createdAt: now,
      updatedAt: now,
    };
    comments.push(comment);
    writeBoundedRegularFile(paperRealDir, COMMENTS_FILE, JSON.stringify({ version: 1, comments }, null, 2) + '\n', { maxBytes: MAX_COMMENTS_BYTES });
    return { ok: true, paperId: id, comment, comments };
  }

  function updatePaperComment(paperId, commentId, { text, resolved } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const comments = readPaperCommentsList(paperRealDir);
    const target = comments.find((c) => c.id === String(commentId || '').trim());
    if (!target) throw httpError(404, `找不到评论: ${commentId}`);
    if (text !== undefined) {
      const cleanText = String(text || '').trim().slice(0, 4000);
      if (!cleanText) throw httpError(400, '评论内容不能为空');
      target.text = cleanText;
    }
    if (resolved !== undefined) {
      target.resolved = Boolean(resolved);
    }
    target.updatedAt = Date.now();
    writeBoundedRegularFile(paperRealDir, COMMENTS_FILE, JSON.stringify({ version: 1, comments }, null, 2) + '\n', { maxBytes: MAX_COMMENTS_BYTES });
    return { ok: true, paperId: id, comment: target, comments };
  }

  function deletePaperComment(paperId, commentId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const comments = readPaperCommentsList(paperRealDir);
    const idx = comments.findIndex((c) => c.id === String(commentId || '').trim());
    if (idx < 0) throw httpError(404, `找不到评论: ${commentId}`);
    comments.splice(idx, 1);
    writeBoundedRegularFile(paperRealDir, COMMENTS_FILE, JSON.stringify({ version: 1, comments }, null, 2) + '\n', { maxBytes: MAX_COMMENTS_BYTES });
    return { ok: true, paperId: id, comments };
  }

  function resolvePaperAsset(paperId, rawRelPath) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { paperRealDir } = resolvePaperRealDir(rootReal, paperId);

    const raw = String(rawRelPath || '').trim();
    if (!raw || raw.includes('\0')) throw httpError(400, '缺少或非法的资源路径');
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      throw httpError(403, '禁止绝对路径或协议路径');
    }
    const norm = path.posix.normalize(raw.replace(/\\/g, '/'));
    if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      throw httpError(403, '禁止目录穿越路径');
    }
    const candidate = path.resolve(paperRealDir, norm);
    let targetReal;
    try {
      targetReal = fs.realpathSync(candidate);
    } catch {
      throw httpError(404, `资源不存在: ${norm}`);
    }
    if (!isSubpath(paperRealDir, targetReal)) {
      throw httpError(403, '资源路径越界，已拒绝');
    }
    let st;
    try {
      st = fs.statSync(targetReal);
    } catch {
      throw httpError(404, `资源不可读: ${norm}`);
    }
    if (!st.isFile()) {
      throw httpError(400, '仅允许读取普通文件资源');
    }
    const ext = path.extname(targetReal).toLowerCase();
    const mime = ASSET_MIME[ext];
    if (!mime) {
      throw httpError(403, `不支持的论文资源类型: ${ext || '(无扩展名)'}`);
    }
    return {
      realPath: targetReal,
      relPath: path.relative(paperRealDir, targetReal).split(path.sep).join('/'),
      size: st.size,
      mtimeMs: st.mtimeMs,
      mime,
      isSvg: ext === '.svg',
    };
  }

  async function streamUploadPdf(req, rawFilename, { maxBytes = DEFAULT_MAX_UPLOAD_BYTES } = {}) {
    const { rootReal, inboxReal } = ensureBoundedInboxDir(configuredDir);
    const safeName = sanitizePdfFilename(rawFilename);
    const tmpName = `.tmp-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.pdf`;
    const tmpPath = path.join(inboxReal, tmpName);
    const finalName = `${Date.now()}_${safeName}`;
    const finalPath = path.join(inboxReal, finalName);

    return new Promise((resolve, reject) => {
      let ws = null;
      let tmpCreated = false;
      let finished = false;
      let totalBytes = 0;
      let headerBuf = Buffer.alloc(0);
      let magicChecked = false;

      const unlinkTmp = () => {
        if (!tmpCreated) return;
        try { fs.unlinkSync(tmpPath); } catch {}
      };

      const cleanupAndReject = (err) => {
        if (finished) return;
        finished = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onReqError);
        req.removeListener('aborted', onAborted);
        if (ws) {
          ws.once('close', unlinkTmp);
          try { ws.destroy(); } catch {}
        }
        unlinkTmp();
        reject(err);
      };

      const openSink = () => {
        const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        tmpCreated = true;
        ws = fs.createWriteStream(tmpPath, { fd, autoClose: true });
        ws.on('error', (err) => cleanupAndReject(httpError(500, `写入上传文件失败: ${err.message}`)));
        ws.on('finish', () => {
          if (finished) return;
          try {
            fs.renameSync(tmpPath, finalPath);
            tmpCreated = false;
            finished = true;
            resolve({
              ok: true,
              inboxRelPath: `_inbox/${finalName}`,
              absPath: finalPath,
              rootDir: rootReal,
              filename: finalName,
              size: totalBytes,
            });
          } catch (err) {
            cleanupAndReject(httpError(500, `保存上传文件失败: ${err.message}`));
          }
        });
      };

      const onData = (chunk) => {
        if (finished) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          req.pause();
          cleanupAndReject(httpError(413, `PDF 文件超过大小上限 (${Math.round(maxBytes / (1024 * 1024))}MB)`));
          return;
        }
        if (!magicChecked) {
          headerBuf = Buffer.concat([headerBuf, buf]);
          if (headerBuf.length < 5) return;
          magicChecked = true;
          if (headerBuf.subarray(0, 5).toString('ascii') !== '%PDF-') {
            req.pause();
            cleanupAndReject(httpError(400, '上传文件不是有效的 PDF（文件头须为 %PDF-）'));
            return;
          }
          try {
            openSink();
          } catch (err) {
            cleanupAndReject(httpError(500, `创建上传临时文件失败: ${err.message}`));
            return;
          }
          const initial = headerBuf;
          headerBuf = Buffer.alloc(0);
          if (!ws.write(initial)) {
            req.pause();
            ws.once('drain', () => { if (!finished) req.resume(); });
          }
          return;
        }
        if (!ws.write(buf)) {
          req.pause();
          ws.once('drain', () => {
            if (!finished) req.resume();
          });
        }
      };

      const onEnd = () => {
        if (finished) return;
        if (totalBytes < 5 || !magicChecked || !ws) {
          cleanupAndReject(httpError(400, '上传文件为空或不是有效的 PDF（文件头须为 %PDF-）'));
          return;
        }
        ws.end();
      };

      const onReqError = (err) => cleanupAndReject(httpError(400, `上传流中断: ${err.message}`));
      const onAborted = () => cleanupAndReject(httpError(400, '上传连接已中断'));

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onReqError);
      req.on('aborted', onAborted);
    });
  }

  function validateLocalPaperSource(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw) throw httpError(400, '请提供本地论文文件路径');
    if (isBlockedSecretPath(raw) || isBlockedSecretPath(path.resolve(configuredDir, raw))) {
      throw httpError(403, '禁止读取敏感路径文件');
    }
    let resolved;
    try {
      resolved = resolveLocalPath(raw, configuredDir).resolved;
    } catch (err) {
      if (/sensitive|blocked|forbidden/i.test(String(err?.message || ''))) {
        throw httpError(403, '禁止读取敏感路径文件');
      }
      throw httpError(400, '非法的本地文件路径');
    }
    if (isBlockedSecretPath(resolved)) {
      throw httpError(403, '禁止读取敏感路径文件');
    }
    let real;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      throw httpError(404, `本地文件不存在: ${raw}`);
    }
    if (isBlockedSecretPath(real)) {
      throw httpError(403, '禁止读取敏感路径文件');
    }
    const st = fs.statSync(real);
    if (!st.isFile()) {
      throw httpError(400, '目标路径必须是普通文件');
    }
    const ext = path.extname(real).toLowerCase();
    if (!LOCAL_SOURCE_EXTS.has(ext)) {
      throw httpError(400, `本地论文仅支持 .pdf / .md / .txt 文件（收到 ${ext || '无扩展名'}）`);
    }
    return { absPath: real, ext, size: st.size };
  }

  function validateInboxPdfSource(rawPath) {
    const { inboxReal } = ensureBoundedInboxDir(configuredDir);
    const raw = String(rawPath || '').trim();
    if (!raw || raw.includes('\0')) throw httpError(400, '缺少上传 PDF 路径');
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(configuredDir, raw);
    const info = readBoundedRegularFile(inboxReal, candidate, { maxBytes: 8 });
    if (!info) throw httpError(403, '上传文件不在合法的 _inbox 目录内或不是普通文件');
    if (path.extname(info.realPath).toLowerCase() !== '.pdf' || !info.content.startsWith('%PDF-')) {
      throw httpError(400, '收件目录文件不是有效 PDF');
    }
    return { absPath: info.realPath, size: info.size };
  }

  function prepareReadSession({
    sourceType = 'arxiv',
    source = '',
    mode = 'briefing',
    focus = '',
    paperId = '',
  } = {}) {
    const cleanMode = String(mode || 'briefing').trim().toLowerCase() === 'rl101' ? 'rl101' : 'briefing';
    const stype = String(sourceType || 'arxiv').trim().toLowerCase();
    const cleanFocus = String(focus || '').trim().slice(0, 800);
    const rootReal = resolveRootReal() || configuredDir;

    let lockedDir = '';
    let sourceDesc = '';
    let suggestedSlug = 'paper';

    if (paperId) {
      const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
      lockedDir = paperRealDir;
      suggestedSlug = id;
      const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf']));
      const arxivId = parseArxivId(id);
      if (pdfs.length) {
        sourceDesc = `本地已有论文目录 \`${paperRealDir}\`（主 PDF：\`${path.join(paperRealDir, pdfs[0].relPath)}\`${arxivId ? `，arXiv: ${arxivId}` : ''}）`;
      } else if (arxivId) {
        sourceDesc = `arXiv 论文 \`${arxivId}\`（https://arxiv.org/abs/${arxivId}），已有目录 \`${paperRealDir}\``;
      } else {
        sourceDesc = `本地已有论文目录 \`${paperRealDir}\`（参考 \`${path.join(paperRealDir, 'README.md')}\`）`;
      }
    } else if (stype === 'arxiv') {
      const arxivId = parseArxivId(source);
      if (!arxivId) throw httpError(400, '请输入有效的 arXiv ID 或链接（如 2510.25889 或 https://arxiv.org/abs/2510.25889）');
      suggestedSlug = `paper-${arxivId.replace(/\./g, '')}`;
      sourceDesc = `arXiv 论文 \`${arxivId}\`（https://arxiv.org/abs/${arxivId}）`;
    } else if (stype === 'local') {
      const v = validateLocalPaperSource(source);
      suggestedSlug = path.basename(v.absPath, v.ext).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 28) || 'local-paper';
      sourceDesc = `本地文件 \`${v.absPath}\``;
    } else if (stype === 'upload') {
      const v = validateInboxPdfSource(source);
      suggestedSlug = path.basename(v.absPath, '.pdf').replace(/^\d+_/, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 28) || 'uploaded-paper';
      sourceDesc = `上传的 PDF 文件 \`${v.absPath}\``;
    } else {
      throw httpError(400, `未知的论文来源类型: ${sourceType}`);
    }

    const outputDirective = lockedDir
      ? `3. **锁定输出目录（严禁新建其他目录名）**：请直接落盘到既有目录 \`${lockedDir}/\`（${cleanMode === 'rl101' ? `生成 \`${lockedDir}/rl101/RL101_Tutorial.md\`、可运行 \`.ipynb\`/\`.py\` 与 \`${lockedDir}/rl101/animations/*.gif\`` : `更新 \`${lockedDir}/README.md\` 与 \`${lockedDir}/figures/*.png\``}）。`
      : `3. **落盘目录**：按 Skill 规范落盘到 \`${rootReal}/<arxiv_id_or_slug>/\`（不要留在 \`_inbox\` 内）。`;

    const prompt = [
      `请先完整读取并严格遵循 \`/home/ubuntu/.agents/skills/paper-reading/SKILL.md\` 规范，以 **\`${cleanMode}\`** 模式精读以下论文：`,
      '',
      `1. **论文来源**：${sourceDesc}`,
      `2. **精读模式**：\`${cleanMode}\`${cleanMode === 'rl101' ? '（第一性原理递进教程 + 真实可运行 Toy Demo + OmniEgoCap 风格 GIF 动画）' : '（Takeaway-First 速读简报 + 直观 OmniEgoCap 图解 + Supplement 数学推导）'}`,
      outputDirective,
      ...(cleanFocus ? [`4. **用户特别关注点**：${cleanFocus}`] : []),
      '',
      '完成后请确认所有图片/GIF 已逐张目视核验，并在末尾给出落盘文件路径。',
    ].join('\n');

    const suffix = cleanMode === 'rl101' ? 'rl101' : 'read';
    const sessionName = `${suggestedSlug.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26) || 'paper'}-${suffix}`;
    return {
      mode: cleanMode,
      cwd: lockedDir || rootReal,
      sessionName,
      prompt,
    };
  }

  function prepareFollowupSession(paperId, { doc = 'briefing', question = '' } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const cleanQ = String(question || '').trim().slice(0, 2000);
    if (!cleanQ) throw httpError(400, '请输入你想追问的问题');

    const preferRl101 = String(doc || '').toLowerCase() === 'rl101';
    const rl101Path = path.join(paperRealDir, 'rl101', 'RL101_Tutorial.md');
    const briefingPath = path.join(paperRealDir, 'README.md');
    const primaryFile = (preferRl101 && statBoundedRegularFile(paperRealDir, rl101Path))
      ? rl101Path
      : (statBoundedRegularFile(paperRealDir, briefingPath) ? briefingPath : (statBoundedRegularFile(paperRealDir, rl101Path) ? rl101Path : ''));

    const prompt = [
      `请基于论文精读目录 \`${paperRealDir}\`${primaryFile ? `（先阅读 \`${primaryFile}\`）` : ''}，直接回答以下追问，需要核对细节时可查阅同目录下的原论文 PDF 或代码：`,
      '',
      cleanQ,
    ].join('\n');

    const sessionName = `${id.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 24) || 'paper'}-ask`;
    return {
      cwd: paperRealDir,
      sessionName,
      prompt,
    };
  }

  return {
    papersDir: configuredDir,
    resolveRootReal,
    listPapers,
    getPaper,
    resolvePaperAsset,
    streamUploadPdf,
    validateLocalPaperSource,
    validateInboxPdfSource,
    prepareReadSession,
    prepareFollowupSession,
    createFolder,
    updateFolder,
    deleteFolder,
    assignPaperFolder,
    savePaperNotes,
    addPaperComment,
    updatePaperComment,
    deletePaperComment,
  };
}
