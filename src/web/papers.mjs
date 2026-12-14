import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBlockedSecretPath, resolveLocalPath } from './files.mjs';

export const DEFAULT_PAPERS_DIR = path.join(os.homedir(), 'research', 'papers');
export const PAPER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
export const ARXIV_ID_RE = /(?:(?:arxiv\.org|alphaxiv\.org)\/(?:abs|pdf|html|e-print)\/|huggingface\.co\/papers\/|arxiv:)?(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?/i;
export const DEFAULT_MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_MD_BYTES = 2 * 1024 * 1024;
export const MAX_HEAD_BYTES = 6144;
export const MAX_MANIFEST_BYTES = 512 * 1024;
export const MAX_NOTES_BYTES = 512 * 1024;
export const MAX_COMMENTS_BYTES = 512 * 1024;
export const MAX_HIGHLIGHTS_BYTES = 512 * 1024;
export const FOLDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NON_PAPER_DIR_RE = /(?:^|[_-])(?:print_pack|export_pack|exports|scripts|archive_pack|__pycache__)$/i;
const VALID_FOLDER_COLORS = new Set(['cyan', 'violet', 'green', 'amber', 'rose', 'blue', 'slate']);
const VALID_HIGHLIGHT_COLORS = new Set(['yellow', 'cyan', 'green', 'pink']);
const LIBRARY_META_FILE = '.fmux-library.json';
const NOTES_FILE = 'NOTES.md';
const COMMENTS_FILE = '.fmux-comments.json';
const HIGHLIGHTS_FILE = '.fmux-highlights.json';
export const PRINT_PDF_FILE = 'briefing_print.pdf';
const REDUNDANT_TITLE_PREFIX_RE = /^(?:文献精读|论文精读|论文速读|精读报告|Paper\s+Briefing)\s*[:：\-—|｜]\s*/i;
const PRINT_PDF_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/md_to_print_pdf.py');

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

// Fast O(1) PDF completeness guard (checks %PDF- magic header and %%EOF trailer in tail 4KB; zero SHA256).
// Prevents in-progress / truncated curl downloads from appearing in 03 // PAPERS and breaking the PDF viewer.
function isCompletePdfFile(realPath, size = 0) {
  if (!realPath || size < 10) return false;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(realPath, openFlags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size < 10) return false;
    const head = Buffer.allocUnsafe(5);
    if (fs.readSync(fd, head, 0, 5, 0) < 5) return false;
    if (head.toString('ascii') !== '%PDF-') return false;
    const tailLen = Math.min(fst.size, 4096);
    const tail = Buffer.allocUnsafe(tailLen);
    const n = fs.readSync(fd, tail, 0, tailLen, fst.size - tailLen);
    return tail.subarray(0, n).includes('%%EOF');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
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
  // Guard against matching 4-digit.4-digit numbers inside arbitrary non-arXiv URLs (e.g. versioned paths)
  if (/^https?:\/\//i.test(s) && !/(?:arxiv\.org|alphaxiv\.org|huggingface\.co\/papers\/)/i.test(s)) {
    return '';
  }
  const m = s.match(ARXIV_ID_RE);
  return m ? m[1] : '';
}

function isPrivateOrLocalHostname(rawHost = '') {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // Reject raw IPv6 literals (loopback [::1], ULA, link-local, v4-mapped)
  if (host.startsWith('[') || host.includes(':')) return true;
  // Reject single-label hostnames (including integer/hex/octal IPv4 obfuscations like 2130706433 or 0x7f000001)
  if (!host.includes('.')) return true;
  // Reject private / loopback / link-local / CGNAT / metadata IPv4 literals
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  // Reject numeric TLD (e.g. octal/mixed IPv4 encodings)
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (/^\d+$/.test(tld)) return true;
  return false;
}

const VENUE_HOSTS = [
  'openaccess.thecvf.com',
  'proceedings.neurips.cc',
  'papers.nips.cc',
  'proceedings.mlr.press',
  'aclanthology.org',
  'jmlr.org',
  'nature.com',
  'science.org',
  'ieeexplore.ieee.org',
  'dl.acm.org',
  'link.springer.com',
  'biorxiv.org',
  'medrxiv.org',
  'semanticscholar.org',
  'doi.org',
  'dx.doi.org',
  'pubs.acs.org',
  'pnas.org',
  'cell.com',
  'sciencedirect.com',
  'onlinelibrary.wiley.com',
];

function slugifyWebPaperUrl(u, kind, extraId = '') {
  const clean = (s, max = 24) => String(s || '')
    .toLowerCase()
    .replace(/\.pdf$|\.html?$|\.php$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);

  if (kind === 'openreview' && extraId) {
    return `openreview-${clean(extraId, 16) || 'paper'}`;
  }
  const segs = u.pathname.split('/').map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  }).filter((s) => s && !/^(abs|pdf|html|blog|posts?|articles?|papers?|research|index|content|en|docs?|wiki|tree|blob|main|master)$/i.test(s));
  const tail = segs.at(-1) || '';
  const hostSlug = clean(u.hostname.replace(/^www\./, '').replace(/\.github\.io$/, '').split('.')[0], 14);
  const tailSlug = clean(tail, 20);
  if (tailSlug && tailSlug.length >= 3) {
    if (hostSlug && !tailSlug.includes(hostSlug) && tailSlug.length <= 14) {
      return `${hostSlug}-${tailSlug}`.slice(0, 26);
    }
    return tailSlug;
  }
  return hostSlug ? `web-${hostSlug}` : 'web-paper';
}

export function parseWebPaperSource(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw httpError(400, '请输入论文网页链接或 arXiv ID');
  if (/[\r\n\0]/.test(trimmed) || /\s/.test(trimmed)) {
    throw httpError(400, '链接包含非法空白或控制字符');
  }
  if (trimmed.length > 2048) {
    throw httpError(400, '链接长度超过上限 (2048 字符)');
  }

  // 1) Bare arXiv ID (e.g. 2510.25889 or arxiv:2510.25889v2)
  if (/^(?:arxiv:)?\d{4}\.\d{4,5}(?:v\d+)?$/i.test(trimmed)) {
    const arxivId = parseArxivId(trimmed);
    return {
      kind: 'arxiv',
      arxivId,
      url: `https://arxiv.org/abs/${arxivId}`,
      host: 'arxiv.org',
      suggestedSlug: `paper-${arxivId.replace(/\./g, '')}`,
    };
  }

  // 2) Auto-prepend https:// for bare domain URLs (e.g. openreview.net/forum?id=xxx)
  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
      throw httpError(400, '仅支持 http:// 或 https:// 网页链接');
    }
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      throw httpError(400, '请输入有效的网页链接（https://...）或 arXiv ID（如 2510.25889）');
    }
  }

  let u;
  try {
    u = new URL(candidate);
  } catch {
    throw httpError(400, '无法解析该网页链接，请检查 URL 格式');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw httpError(400, '仅支持 http:// 或 https:// 网页链接');
  }
  if (u.username || u.password) {
    throw httpError(400, '网页链接不允许包含用户名或密码');
  }
  if (isPrivateOrLocalHostname(u.hostname)) {
    throw httpError(403, '禁止解析本机、内网或保留地址链接');
  }

  const normalizedUrl = u.toString();
  const host = u.hostname.toLowerCase();

  // Classify arXiv / alphaXiv / HuggingFace Papers URLs
  const arxivId = parseArxivId(normalizedUrl);
  if (arxivId) {
    return {
      kind: 'arxiv',
      arxivId,
      url: normalizedUrl,
      host,
      suggestedSlug: `paper-${arxivId.replace(/\./g, '')}`,
    };
  }

  // Classify OpenReview
  if (host === 'openreview.net' || host.endsWith('.openreview.net')) {
    const orId = (u.searchParams.get('id') || '').trim();
    const cleanOrId = /^[A-Za-z0-9_-]{4,64}$/.test(orId) ? orId : '';
    return {
      kind: 'openreview',
      openreviewId: cleanOrId,
      pdfUrl: cleanOrId ? `https://openreview.net/pdf?id=${encodeURIComponent(cleanOrId)}` : '',
      url: normalizedUrl,
      host,
      suggestedSlug: slugifyWebPaperUrl(u, 'openreview', cleanOrId),
    };
  }

  // Classify direct PDF URL
  if (/\.pdf$/i.test(u.pathname)) {
    return {
      kind: 'direct_pdf',
      url: normalizedUrl,
      host,
      suggestedSlug: slugifyWebPaperUrl(u, 'direct_pdf'),
    };
  }

  // Classify known academic venues / publishers / DOI
  const isVenue = VENUE_HOSTS.some((vh) => host === vh || host.endsWith(`.${vh}`));
  if (isVenue) {
    return {
      kind: 'venue_paper',
      url: normalizedUrl,
      host,
      suggestedSlug: slugifyWebPaperUrl(u, 'venue_paper'),
    };
  }

  // Generic academic project page / technical blog / GitHub repo / web report
  return {
    kind: 'webpage',
    url: normalizedUrl,
    host,
    suggestedSlug: slugifyWebPaperUrl(u, 'webpage'),
  };
}

function sanitizeHttpUrl(raw = '') {
  const s = String(raw || '').trim().replace(/[)>.,;]+$/, '');
  if (!s || /[\r\n\0\s]/.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password || isPrivateOrLocalHostname(u.hostname)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function extractSourceUrl(text = '') {
  const head = String(text || '').slice(0, 2600);
  const lines = head.split('\n').slice(0, 36);
  const urlRe = /https?:\/\/[^\s<>()"'`]+/gi;
  let fallback = '';
  for (const line of lines) {
    const matches = line.match(urlRe);
    if (!matches) continue;
    const isMarked = /(?:source|原文|paper|project|blog|homepage|主页|链接|openreview|url|report)/i.test(line);
    for (const raw of matches) {
      const clean = sanitizeHttpUrl(raw);
      if (!clean) continue;
      let host = '';
      try { host = new URL(clean).hostname.toLowerCase(); } catch { continue; }
      if (host.includes('feishu.cn') || host.includes('larksuite.com') || host.includes('arxiv.org')) continue;
      if (isMarked) return clean;
      if (!fallback) fallback = clean;
    }
  }
  return fallback;
}

function extractMarkdownSummary(text = '', fallbackTitle = '') {
  const lines = String(text || '').split('\n');
  let title = '';
  let takeaway = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!title && /^#\s+/.test(line)) {
      const rawTitle = line.replace(/^#\s+/, '').replace(/[`*]/g, '').trim();
      const stripped = rawTitle.replace(REDUNDANT_TITLE_PREFIX_RE, '').trim();
      title = (stripped || rawTitle).slice(0, 180);
      continue;
    }
    if (!takeaway && /^>\s*\*\*Takeaway\*\*/i.test(line)) {
      takeaway = line.replace(/^>\s*\*\*Takeaway\*\*\s*[:：]?\s*/i, '').replace(/[`*]/g, '').trim().slice(0, 220);
      continue;
    }
    if (!takeaway && /^>\s+/.test(line) && !/^>\s*\[!/.test(line)) {
      const candidate = line.replace(/^>\s+/, '').replace(/[`*]/g, '').trim();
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
  const sourceFromText = extractSourceUrl(text);
  return {
    title: title || fallbackTitle,
    takeaway,
    arxivFromText,
    sourceFromText,
  };
}

const VALID_PAPER_SORTS = new Set(['updated_desc', 'updated_asc', 'published_desc', 'published_asc']);
const EN_MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export function normalizePaperSort(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_PAPER_SORTS.has(s) ? s : 'updated_desc';
}

function parseDateFromLine(line = '') {
  const s = String(line || '');
  if (!s) return null;
  let m = s.match(/(?:^|[^\d])((?:199\d|20\d{2}))[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])(?:[^\d]|$)/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    return { publishedAt: Date.UTC(y, mo - 1, d), publishedLabel: `${y}-${String(mo).padStart(2, '0')}` };
  }
  m = s.match(/((?:199\d|20\d{2}))\s*年\s*(0?[1-9]|1[0-2])\s*月(?:\s*(0?[1-9]|[12]\d|3[01])\s*日)?/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = m[3] ? Number(m[3]) : 1;
    return { publishedAt: Date.UTC(y, mo - 1, d), publishedLabel: `${y}-${String(mo).padStart(2, '0')}` };
  }
  m = s.match(/(?:^|[^\d])((?:199\d|20\d{2}))[-/.](0?[1-9]|1[0-2])(?:[^\d]|$)/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    return { publishedAt: Date.UTC(y, mo - 1, 1), publishedLabel: `${y}-${String(mo).padStart(2, '0')}` };
  }
  m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+((?:199\d|20\d{2}))\b/i);
  if (m) {
    const mo = EN_MONTH_MAP[m[1].toLowerCase()];
    const y = Number(m[2]);
    if (mo) return { publishedAt: Date.UTC(y, mo - 1, 1), publishedLabel: `${y}-${String(mo).padStart(2, '0')}` };
  }
  return null;
}

export function inferPublishedInfo({ arxivId = '', text = '', id = '' } = {}) {
  const aid = String(arxivId || '').trim();
  if (aid) {
    const am = aid.match(/^(\d{2})(\d{2})\.(\d{4,5})$/);
    if (am) {
      const yy = Number(am[1]);
      const mm = Number(am[2]);
      const seq = Number(am[3]);
      if (mm >= 1 && mm <= 12) {
        const year = 2000 + yy;
        return {
          publishedAt: Date.UTC(year, mm - 1, 1) + seq,
          publishedLabel: `${year}-${String(mm).padStart(2, '0')}`,
        };
      }
    }
  }

  const head = String(text || '').slice(0, 2400);
  if (head) {
    const lines = head.split('\n').slice(0, 36);
    const dateHintRe = /(?:date|published|发布|发表|日期|时间|venue|year|arxiv|preprint|blog|report)/i;
    let inFence = false;
    let fallback = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (line.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !line) continue;
      const parsed = parseDateFromLine(line);
      if (!parsed) continue;
      if (dateHintRe.test(line)) return parsed;
      if (!fallback && i < 24) fallback = parsed;
    }
    if (fallback) return fallback;
  }

  const dirId = String(id || '').trim();
  let dm = dirId.match(/^((?:199\d|20\d{2}))[_-](0[1-9]|1[0-2])(?:[_-]|$)/);
  if (dm) {
    const y = Number(dm[1]);
    const mo = Number(dm[2]);
    return {
      publishedAt: Date.UTC(y, mo - 1, 1),
      publishedLabel: `${y}-${String(mo).padStart(2, '0')}`,
    };
  }
  dm = dirId.match(/^((?:199\d|20\d{2}))(?:[_-]|$)/);
  if (dm) {
    const y = Number(dm[1]);
    return {
      publishedAt: Date.UTC(y, 0, 1),
      publishedLabel: String(y),
    };
  }

  return { publishedAt: 0, publishedLabel: '' };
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

  function readPaperHighlightsList(paperRealDir) {
    const raw = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, HIGHLIGHTS_FILE), { maxBytes: MAX_HIGHLIGHTS_BYTES });
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw.content);
      const list = Array.isArray(parsed?.highlights) ? parsed.highlights : (Array.isArray(parsed) ? parsed : []);
      return list
        .filter((h) => h && typeof h === 'object' && h.id && h.text)
        .map((h) => ({
          id: String(h.id),
          doc: String(h.doc || 'briefing').toLowerCase() === 'rl101' ? 'rl101' : 'briefing',
          text: String(h.text || '').slice(0, 1200),
          prefix: String(h.prefix || '').slice(0, 80),
          suffix: String(h.suffix || '').slice(0, 80),
          section: String(h.section || '').slice(0, 140),
          color: VALID_HIGHLIGHT_COLORS.has(h.color) ? h.color : 'yellow',
          note: String(h.note || '').slice(0, 1000),
          createdAt: Number(h.createdAt || 0),
          updatedAt: Number(h.updatedAt || h.createdAt || 0),
        }));
    } catch {
      return [];
    }
  }

  function inspectPrintPdf(paperRealDir, paperId) {
    const empty = { exists: false, name: PRINT_PDF_FILE, relPath: PRINT_PDF_FILE, size: 0, url: '' };
    const targetPath = path.join(paperRealDir, PRINT_PDF_FILE);
    let lst;
    try {
      lst = fs.lstatSync(targetPath);
    } catch {
      return empty;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return empty;
    const info = statBoundedRegularFile(paperRealDir, targetPath);
    if (!info || !isCompletePdfFile(info.realPath, info.size)) return empty;
    return {
      exists: true,
      name: PRINT_PDF_FILE,
      relPath: PRINT_PDF_FILE,
      size: info.size,
      url: paperAssetUrl(paperId, PRINT_PDF_FILE),
    };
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
    const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf']))
      .filter((p) => p.name.toLowerCase() !== PRINT_PDF_FILE && isCompletePdfFile(path.join(paperRealDir, p.relPath), p.size));
    const printPdf = inspectPrintPdf(paperRealDir, id);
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
    const highlights = readPaperHighlightsList(paperRealDir);
    const unresolvedCommentCount = comments.filter((c) => !c.resolved).length;

    const primaryText = briefingHead?.content || rl101Head?.content || '';
    const { title, takeaway, arxivFromText, sourceFromText } = extractMarkdownSummary(primaryText, id);
    const arxivId = parseArxivId(id) || arxivFromText || '';
    const sourceMetaFile = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, '.fmux-source.json'), { maxBytes: 4096 });
    let sourceFromMeta = '';
    if (sourceMetaFile) {
      try {
        const parsed = JSON.parse(sourceMetaFile.content);
        sourceFromMeta = sanitizeHttpUrl(parsed?.url || parsed?.sourceUrl || '');
      } catch {}
    }
    const sourceUrl = sourceFromMeta || sourceFromText || '';
    let sourceHost = '';
    if (sourceUrl) {
      try { sourceHost = new URL(sourceUrl).hostname.replace(/^www\./, ''); } catch {}
    }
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
    const { publishedAt, publishedLabel } = inferPublishedInfo({ arxivId, text: primaryText, id });

    return {
      id,
      title,
      takeaway,
      arxivId,
      arxivUrl: arxivId ? `https://arxiv.org/abs/${arxivId}` : '',
      sourceUrl,
      sourceHost,
      feishuUrl: findFeishuUrl(manifest, id, arxivId),
      folderId: libMeta?.assignments?.[id] || '',
      hasBriefing: Boolean(briefingHead),
      hasRl101: Boolean(rl101Head),
      hasPrintPdf: Boolean(printPdf.exists),
      hasNotes: Boolean(notesStat && notesStat.size > 0),
      commentCount: comments.length,
      unresolvedCommentCount,
      highlightCount: highlights.length,
      figureCount,
      gifCount,
      pdfCount: pdfs.length,
      notebookCount: notebooks.length,
      updatedAt: Math.round(updatedAt),
      publishedAt,
      publishedLabel,
    };
  }

  function listPapers({ q = '', sort = 'updated_desc' } = {}) {
    const sortMode = normalizePaperSort(sort);
    const rootReal = resolveRootReal();
    if (!rootReal) return { papersDir: configuredDir, folders: [], assignments: {}, sort: sortMode, papers: [] };
    const manifest = loadFeishuManifest(rootReal);
    const libMeta = readLibraryMeta(rootReal);
    let entries;
    try {
      entries = fs.readdirSync(rootReal, { withFileTypes: true });
    } catch {
      return { papersDir: rootReal, folders: libMeta.folders, assignments: libMeta.assignments, sort: sortMode, papers: [] };
    }
    const items = [];
    for (const ent of entries) {
      if (!ent || ent.name.startsWith('.') || ent.name === '_inbox') continue;
      const meta = inspectPaperDir(rootReal, ent.name, manifest, libMeta);
      if (meta) items.push(meta);
    }
    items.sort((a, b) => {
      const aDone = (a.hasBriefing || a.hasRl101) ? 1 : 0;
      const bDone = (b.hasBriefing || b.hasRl101) ? 1 : 0;
      if (aDone !== bDone) return bDone - aDone;
      if (sortMode === 'updated_asc') {
        return (a.updatedAt - b.updatedAt) || a.id.localeCompare(b.id);
      }
      if (sortMode === 'published_desc') {
        const aPub = a.publishedAt || a.updatedAt || 0;
        const bPub = b.publishedAt || b.updatedAt || 0;
        return (bPub - aPub) || (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id);
      }
      if (sortMode === 'published_asc') {
        const aPub = a.publishedAt || a.updatedAt || 0;
        const bPub = b.publishedAt || b.updatedAt || 0;
        return (aPub - bPub) || (a.updatedAt - b.updatedAt) || a.id.localeCompare(b.id);
      }
      return (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id);
    });
    const cleanQ = String(q || '').trim().toLowerCase();
    const filtered = cleanQ
      ? items.filter((p) => `${p.id} ${p.title} ${p.takeaway} ${p.arxivId} ${p.sourceHost} ${p.sourceUrl} ${p.publishedLabel || ''}`.toLowerCase().includes(cleanQ))
      : items;
    return { papersDir: rootReal, folders: libMeta.folders, assignments: libMeta.assignments, sort: sortMode, papers: filtered };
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
    const highlights = readPaperHighlightsList(paperRealDir);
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
    const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf']))
      .filter((p) => p.name.toLowerCase() !== PRINT_PDF_FILE && isCompletePdfFile(path.join(paperRealDir, p.relPath), p.size))
      .map((p) => ({
        name: p.name,
        relPath: p.relPath,
        size: p.size,
        url: paperAssetUrl(id, p.relPath),
      }));
    const printPdf = inspectPrintPdf(paperRealDir, id);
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
      printPdf,
      notes: notesFile
        ? { exists: true, content: notesFile.content, updatedAt: Math.round(notesFile.mtimeMs) }
        : { exists: false, content: '', updatedAt: 0 },
      comments,
      highlights,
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

  function removePaper(paperId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const id = String(paperId || '').trim();
    if (!PAPER_ID_RE.test(id) || id === '_inbox') {
      throw httpError(400, `无效的论文 ID: ${paperId}`);
    }
    const candidate = path.join(rootReal, id);
    let lst;
    try {
      lst = fs.lstatSync(candidate);
    } catch {
      throw httpError(404, `找不到论文目录: ${id}`);
    }
    if (lst.isSymbolicLink()) {
      throw httpError(403, `拒绝移除符号链接目录: ${id}`);
    }
    if (!lst.isDirectory()) {
      throw httpError(404, `找不到论文目录: ${id}`);
    }
    const real = fs.realpathSync(candidate);
    if (!isSubpath(rootReal, real)) {
      throw httpError(403, `论文目录越界: ${id}`);
    }
    // Move safely into <rootReal>/.trash/<ts>_<id> (dot-prefixed so immediately hidden from library, recoverable on disk)
    const trashPath = path.join(rootReal, '.trash');
    try {
      const tLst = fs.lstatSync(trashPath);
      if (tLst.isSymbolicLink() || !tLst.isDirectory()) {
        throw httpError(403, '回收站目录 .trash 非法');
      }
    } catch (err) {
      if (err.status) throw err;
      if (err.code === 'ENOENT') fs.mkdirSync(trashPath, { recursive: false });
      else throw httpError(500, `无法初始化回收站: ${err.message}`);
    }
    const trashReal = fs.realpathSync(trashPath);
    if (path.relative(rootReal, trashReal) !== '.trash') {
      throw httpError(403, '回收站目录越界');
    }
    const destName = `${Date.now()}_${id}`;
    const destPath = path.join(trashReal, destName);
    fs.renameSync(real, destPath);

    const meta = readLibraryMeta(rootReal);
    if (meta.assignments[id]) {
      delete meta.assignments[id];
      writeLibraryMeta(rootReal, meta);
    }
    return { ok: true, paperId: id, trashedTo: `.trash/${destName}`, folders: meta.folders, assignments: meta.assignments };
  }

  function deletePaperNotes(paperId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const targetPath = path.join(paperRealDir, NOTES_FILE);
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) {
        throw httpError(403, `拒绝删除符号链接文件: ${NOTES_FILE}`);
      }
      if (!lst.isFile()) {
        throw httpError(400, `目标不是普通文件: ${NOTES_FILE}`);
      }
      fs.unlinkSync(targetPath);
    } catch (err) {
      if (err.status) throw err;
      if (err.code !== 'ENOENT') throw httpError(500, `删除笔记失败: ${err.message}`);
    }
    return {
      ok: true,
      paperId: id,
      notes: { exists: false, content: '', updatedAt: 0 },
    };
  }

  function savePaperNotes(paperId, content = '') {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const text = String(content ?? '');
    if (!text.trim()) {
      return deletePaperNotes(paperId);
    }
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const saved = writeBoundedRegularFile(paperRealDir, NOTES_FILE, text, { maxBytes: MAX_NOTES_BYTES });
    return {
      ok: true,
      paperId: id,
      notes: { exists: saved.size > 0, content: text, updatedAt: saved.mtimeMs },
    };
  }

  function addPaperHighlight(paperId, { doc = 'briefing', text = '', prefix = '', suffix = '', section = '', color = 'yellow', note = '' } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const cleanText = String(text || '').trim().slice(0, 1200);
    if (cleanText.length < 2) throw httpError(400, '高亮内容至少需要 2 个字符');
    const highlights = readPaperHighlightsList(paperRealDir);
    const now = Date.now();
    const hl = {
      id: `hl_${crypto.randomBytes(4).toString('hex')}`,
      doc: String(doc || 'briefing').toLowerCase() === 'rl101' ? 'rl101' : 'briefing',
      text: cleanText,
      prefix: String(prefix || '').slice(0, 80),
      suffix: String(suffix || '').slice(0, 80),
      section: String(section || '').trim().slice(0, 140),
      color: VALID_HIGHLIGHT_COLORS.has(color) ? color : 'yellow',
      note: String(note || '').trim().slice(0, 1000),
      createdAt: now,
      updatedAt: now,
    };
    highlights.push(hl);
    writeBoundedRegularFile(paperRealDir, HIGHLIGHTS_FILE, JSON.stringify({ version: 1, highlights }, null, 2) + '\n', { maxBytes: MAX_HIGHLIGHTS_BYTES });
    return { ok: true, paperId: id, highlight: hl, highlights };
  }

  function updatePaperHighlight(paperId, hlId, { color, note } = {}) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const highlights = readPaperHighlightsList(paperRealDir);
    const target = highlights.find((h) => h.id === String(hlId || '').trim());
    if (!target) throw httpError(404, `找不到高亮: ${hlId}`);
    if (color !== undefined && VALID_HIGHLIGHT_COLORS.has(color)) {
      target.color = color;
    }
    if (note !== undefined) {
      target.note = String(note || '').trim().slice(0, 1000);
    }
    target.updatedAt = Date.now();
    writeBoundedRegularFile(paperRealDir, HIGHLIGHTS_FILE, JSON.stringify({ version: 1, highlights }, null, 2) + '\n', { maxBytes: MAX_HIGHLIGHTS_BYTES });
    return { ok: true, paperId: id, highlight: target, highlights };
  }

  function deletePaperHighlight(paperId, hlId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
    const highlights = readPaperHighlightsList(paperRealDir);
    const idx = highlights.findIndex((h) => h.id === String(hlId || '').trim());
    if (idx < 0) throw httpError(404, `找不到高亮: ${hlId}`);
    highlights.splice(idx, 1);
    writeBoundedRegularFile(paperRealDir, HIGHLIGHTS_FILE, JSON.stringify({ version: 1, highlights }, null, 2) + '\n', { maxBytes: MAX_HIGHLIGHTS_BYTES });
    return { ok: true, paperId: id, highlights };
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
    sourceType = 'url',
    source = '',
    mode = 'briefing',
    focus = '',
    paperId = '',
  } = {}) {
    const cleanMode = String(mode || 'briefing').trim().toLowerCase() === 'rl101' ? 'rl101' : 'briefing';
    const stype = String(sourceType || 'url').trim().toLowerCase();
    const cleanFocus = String(focus || '').trim().slice(0, 800);
    const rootReal = resolveRootReal() || configuredDir;

    let lockedDir = '';
    let sourceDesc = '';
    let sourceDirective = '';
    let suggestedSlug = 'paper';

    if (paperId) {
      const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);
      lockedDir = paperRealDir;
      suggestedSlug = id;
      const pdfs = scanBoundedSubdirFiles(paperRealDir, '', new Set(['.pdf']))
        .filter((p) => p.name.toLowerCase() !== PRINT_PDF_FILE);
      const arxivId = parseArxivId(id);
      const existingHead = readBoundedRegularFile(paperRealDir, path.join(paperRealDir, 'README.md'), { maxBytes: MAX_HEAD_BYTES });
      const existingSourceUrl = existingHead ? extractSourceUrl(existingHead.content) : '';
      if (pdfs.length) {
        sourceDesc = `本地已有论文目录 \`${paperRealDir}\`（主 PDF：\`${path.join(paperRealDir, pdfs[0].relPath)}\`${arxivId ? `，arXiv: ${arxivId}` : ''}${existingSourceUrl ? `，原文网页：${existingSourceUrl}` : ''}）`;
      } else if (arxivId) {
        sourceDesc = `arXiv 论文 \`${arxivId}\`（https://arxiv.org/abs/${arxivId}），已有目录 \`${paperRealDir}\``;
      } else if (existingSourceUrl) {
        sourceDesc = `本地已有论文目录 \`${paperRealDir}\`（参考 \`${path.join(paperRealDir, 'README.md')}\`，原文网页：${existingSourceUrl}）`;
      } else {
        sourceDesc = `本地已有论文目录 \`${paperRealDir}\`（参考 \`${path.join(paperRealDir, 'README.md')}\`）`;
      }
    } else if (stype === 'url' || stype === 'web' || stype === 'arxiv') {
      const parsed = parseWebPaperSource(source);
      suggestedSlug = parsed.suggestedSlug;
      if (parsed.kind === 'arxiv') {
        sourceDesc = `arXiv 论文 \`${parsed.arxivId}\`（${parsed.url}）`;
        sourceDirective = '优先下载 LaTeX 源码（`https://arxiv.org/e-print/' + parsed.arxivId + '`）与原论文 PDF 保存到落盘目录，确保公式与实验数据零 OCR 误差。';
      } else if (parsed.kind === 'openreview') {
        sourceDesc = `OpenReview 论文页：${parsed.url}${parsed.pdfUrl ? `（PDF 直链：${parsed.pdfUrl}）` : ''}`;
        sourceDirective = `先抓取 OpenReview 页面元数据/摘要与同行评审要点，并直接下载论文 PDF（\`${parsed.pdfUrl || parsed.url}\`）保存到落盘目录作为一手技术依据；请在 \`README.md\` 文首记录 \`> **Source**: ${parsed.url}\`。`;
      } else if (parsed.kind === 'direct_pdf') {
        sourceDesc = `远程 PDF 直链：${parsed.url}`;
        sourceDirective = `直接下载该 PDF 到落盘目录（如 \`paper.pdf\`）并解析全文公式、表格与原始插图；请在 \`README.md\` 文首记录 \`> **Source**: ${parsed.url}\`。`;
      } else if (parsed.kind === 'venue_paper') {
        sourceDesc = `学术出版/会议论文网页（${parsed.host}）：${parsed.url}`;
        sourceDirective = `先抓取并解析该网页 HTML 与元数据（检查 \`citation_pdf_url\`、页面内 PDF / arXiv / Supplemental 链接）：若能免费获取对应 PDF 或 arXiv 源码则一并下载保存为主要依据；若为纯网页正文或受付费墙限制则忠实解析可公开读取的网页正文、公式、表格与原图（若遇人机验证/付费墙无法读取全文请直接回报阻塞，严禁绕过验证）；并在 \`README.md\` 文首记录 \`> **Source**: ${parsed.url}\`。`;
      } else {
        sourceDesc = `网页论文 / 项目主页 / 技术博客（${parsed.host}）：${parsed.url}`;
        sourceDirective = `抓取并解析该网页完整内容（优先提取干净正文、公式、实验表与高清原图；同时检查页面内是否附带完整论文 PDF 或 arXiv 链接——若有则一并下载作为一手依据并结合网页视觉/Demo 一起整理，若网页本身即为完整技术报告/博客则直接基于网页全文高保真精读；遇前端 JS 渲染页可用无头抓取或可读文本提取，遇 CAPTCHA/登录墙直接回报阻塞）；并在 \`README.md\` 文首记录 \`> **Source**: ${parsed.url}\`。`;
      }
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
      : `3. **落盘目录**：按 Skill 规范落盘到 \`${rootReal}/<arxiv_id_or_slug>/\`（仅含英文/数字/下划线/短横线，如 \`2026_pi05_report\` 或 \`openreview_<id>_<slug>\`，不要留在 \`_inbox\` 内）。`;

    const downloadGuard = [
      '   - **防卡死与下载提速要求**：下载外部网页/arXiv/GitHub/PDF 前，先检测本机代理 `127.0.0.1:7897`（如 `(exec 3<>/dev/tcp/127.0.0.1/7897) 2>/dev/null && export http_proxy=http://127.0.0.1:7897 https_proxy=http://127.0.0.1:7897`，可比直连提速 50×+）；所有 `curl` 必须带 `--connect-timeout 15 --max-time 120` 严禁无超时挂死；大文件先下载到 `/tmp/` 或 `.part` 临时文件，下载完成后再原子 `mv` 入目标目录（避免半成品 PDF 提前暴露在 03 // PAPERS）。',
    ];

    const briefingDirectives = cleanMode === 'briefing'
      ? [
        '   - **彻底去黑话与裸代号**：严禁使用比喻和自造黑话（如「阶梯、黄金桥、甜点、两难撕裂、倒 U 顶点、指数级坍缩、稀释悬崖、病灶」等），禁止直接丢未解释的内部代号、论文缩写、代码变量名或裸公式符号；首次出现专业术语/缩写必须用平实中文写清含义，如实写清做了什么、改了什么、测出什么。',
        '   - **讲透细节、禁止走马观花**：正文须达到深度精读细度（建议 3,500–7,000 中文字，拒绝压缩成几百字提纲），必须包含：① 3–5 条平实核心结论；② 端到端真实任务具体实例逐步走查（从原始输入到每步处理/输出/异常纠错/结束判定）；③ 每个核心模块的完整步骤、数据构造/清洗、训练目标、超参工程细节、消融对比数字与适用边界；④ 评测基准/基线介绍、主实验逐项解读与失败案例/局限性分析；⑤ 完整符号定义表与不跳步推导统一放入文末 `Supplement`。',
        '   - **配图规范**：架构/流程/对比框图优先参考 SPAR 瑞士编辑单色风（纯白底细线 + 琥珀金 `#C98A00` 唯一高亮 + 砖红 `#A63A2B` 异常虚线 + 框内嵌关键指标），定量图基于论文真实数字绘制；所有生成图须逐张目视核验，确保零重叠、零截断、中文无乱码。',
        '   - **标题规范**：`README.md` 一级标题 `# <标题>` 直接写论文标题，**禁止**以「文献精读：」「论文精读：」开头。',
        `   - **可打印 A4 PDF 版本**：写完 \`README.md\` 后默认执行 \`python3 /home/ubuntu/.local/share/fmux-release/scripts/md_to_print_pdf.py --paper-dir ${lockedDir || `${rootReal}/<arxiv_id_or_slug>`}\` 生成 \`briefing_print.pdf\`。`,
      ]
      : [];

    const prompt = [
      `请先完整读取并严格遵循 \`/home/ubuntu/.agents/skills/paper-reading/SKILL.md\` 规范，以 **\`${cleanMode}\`** 模式精读以下论文/技术报告：`,
      '',
      `1. **论文来源**：${sourceDesc}`,
      ...(sourceDirective ? [`   - **抓取与解析要求**：${sourceDirective}`] : []),
      ...((stype === 'url' || stype === 'web' || stype === 'arxiv') && !lockedDir ? downloadGuard : []),
      `2. **精读模式**：\`${cleanMode}\`${cleanMode === 'rl101' ? '（第一性原理递进教程 + 真实可运行 Toy Demo + OmniEgoCap 风格 GIF 动画）' : '（深度平实精读：零黑话去裸代号 + 端到端实例走查 + 全模块实现细节与消融 + SPAR 极简框图 + Supplement 数学推导）'}`,
      outputDirective,
      ...briefingDirectives,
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

  async function buildPrintPdf(paperId) {
    const rootReal = resolveRootReal();
    if (!rootReal) throw httpError(404, '论文目录不存在');
    const { id, paperRealDir } = resolvePaperRealDir(rootReal, paperId);

    const readmePath = path.join(paperRealDir, 'README.md');
    let readmeLst;
    try {
      readmeLst = fs.lstatSync(readmePath);
    } catch {
      throw httpError(404, '该论文缺少 README.md，无法生成打印版 PDF');
    }
    if (readmeLst.isSymbolicLink()) {
      throw httpError(403, '拒绝编译符号链接 README.md');
    }
    if (!readmeLst.isFile()) {
      throw httpError(400, 'README.md 不是普通文件');
    }
    let readmeReal;
    try {
      readmeReal = fs.realpathSync(readmePath);
    } catch {
      throw httpError(404, '无法解析 README.md 路径');
    }
    if (!isSubpath(paperRealDir, readmeReal)) {
      throw httpError(403, 'README.md 路径越界，已拒绝');
    }

    const outPdfPath = path.join(paperRealDir, PRINT_PDF_FILE);
    try {
      const outLst = fs.lstatSync(outPdfPath);
      if (outLst.isSymbolicLink()) {
        throw httpError(403, `拒绝覆盖符号链接 ${PRINT_PDF_FILE}`);
      }
      if (!outLst.isFile()) {
        throw httpError(400, `${PRINT_PDF_FILE} 不是普通文件`);
      }
    } catch (err) {
      if (err.status) throw err;
      if (err.code !== 'ENOENT') throw httpError(400, `无法访问目标 PDF: ${err.message}`);
    }

    if (!fs.existsSync(PRINT_PDF_SCRIPT)) {
      throw httpError(500, '找不到打印版 PDF 编译脚本 md_to_print_pdf.py');
    }

    await new Promise((resolve, reject) => {
      execFile(
        'python3',
        [PRINT_PDF_SCRIPT, '--paper-dir', paperRealDir],
        { timeout: 60_000, maxBuffer: 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = String(stderr || err.message || '').trim().slice(0, 300);
            reject(httpError(500, `生成打印版 PDF 失败: ${detail}`));
            return;
          }
          resolve();
        },
      );
    });

    const printPdf = inspectPrintPdf(paperRealDir, id);
    if (!printPdf.exists) {
      throw httpError(500, '生成打印版 PDF 失败：输出文件缺失或不完整');
    }
    return { ok: true, paperId: id, printPdf };
  }

  return {
    papersDir: configuredDir,
    resolveRootReal,
    listPapers,
    getPaper,
    buildPrintPdf,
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
    removePaper,
    savePaperNotes,
    deletePaperNotes,
    addPaperHighlight,
    updatePaperHighlight,
    deletePaperHighlight,
    addPaperComment,
    updatePaperComment,
    deletePaperComment,
  };
}
