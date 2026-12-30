import fs from 'node:fs';
import path from 'node:path';
import { parseAgyStatusBar } from '../agy.mjs';
import { parseCodexStatusBar } from '../codex.mjs';
import { findDialog, looksWorking } from '../screen.mjs';
import { adapters, lastTurns } from '../transcript.mjs';
import { log } from '../util.mjs';
import { sessionProjectIdentity } from './projects.mjs';

const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const VERIFY_DELAY_MS = 4500;
const FLUSH_COOLDOWN_MS = 4000;
const HR_RE = /^[\s─━═]{4,}$/;
const FOOTER_HINT_RE = /^\s*(?:\?\s+for\s+shortcuts|esc\s+to\s+(?:cancel|interrupt)|↑\s+to\s+edit)/i;
const PASTED_TOKEN_RE = /\[(?:pasted(?:\s+text)?(?:\s+#\d+)?|image\s+#\d+)[^\]]*\]/i;
const BRAILLE_BUSY_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/;
const QUEUED_BANNER_RE = /\b\d+\s+queued\b|queued\s+message|↑\s+to\s+edit\s+queued|press\s+↑\s+to\s+edit/i;

const normPrompt = (s) => String(s || '')
  .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF\u2060\u00AD]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const compactPrompt = (s) => normPrompt(s).replace(/\s+/g, '');

// Matches interactive slash commands (/compact, /rename foo, /model bar) while NOT matching
// Unix file paths like `/home/ubuntu/...` or `/tmp/foo.png`.
function isSlashCommand(text) {
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?:\s|$)/.test(String(text || '').trim());
}

// Isolate the bottom TUI prompt input box (strictly between the last two horizontal rules above
// the footer, or fallback to the trailing `> / › / ❯` input block) so earlier scrollback lines
// starting with `> ` are never mistaken for unsubmitted input.
function extractInputBox(screen) {
  const lines = String(screen || '').split('\n');
  let end = lines.length - 1;
  while (end >= 0 && (!lines[end].trim() || FOOTER_HINT_RE.test(lines[end]))) end--;
  if (end < 0) return { text: '', startLine: lines.length };

  // Pattern A: boxed input framed by two horizontal rules (`──── ... ────`) at bottom.
  if (HR_RE.test(lines[end])) {
    for (let i = end - 1; i >= Math.max(0, end - 18); i--) {
      if (HR_RE.test(lines[i])) {
        const inner = lines.slice(i + 1, end);
        const promptIdx = inner.findIndex((l) => /^\s*[>›❯](?:\s|$)/.test(l));
        if (promptIdx >= 0) {
          const boxLines = inner.slice(promptIdx).map((l, idx) => (idx === 0 ? l.replace(/^\s*[>›❯]\s*/, '') : l));
          return { text: boxLines.join(' ').trim(), startLine: i };
        }
        break;
      }
    }
  }

  // Pattern B: unboxed prompt (`> ...` / `❯ ...` / `› ...`) in bottom 10 lines.
  const startScan = Math.max(0, end - 10);
  let lastPrompt = -1;
  for (let i = end; i >= startScan; i--) {
    if (/^\s*[>›❯](?:\s|$)/.test(lines[i])) {
      lastPrompt = i;
      break;
    }
  }
  if (lastPrompt < 0) return { text: '', startLine: lines.length };
  const boxLines = [];
  for (let i = lastPrompt; i <= end; i++) {
    const line = lines[i];
    if (i > lastPrompt && (HR_RE.test(line) || FOOTER_HINT_RE.test(line))) break;
    boxLines.push(i === lastPrompt ? line.replace(/^\s*[>›❯]\s*/, '') : line);
  }
  return { text: boxLines.join(' ').trim(), startLine: lastPrompt };
}

// Detect whether an injected prompt is visibly sitting unsubmitted inside the bottom `>` input box
// (including Ink/Claude/AGY collapsed paste tokens like `[Pasted text #1 +5 lines]`).
function promptVisibleInInputBox(screen, text) {
  const { text: rawBox } = extractInputBox(screen);
  if (!rawBox) return false;
  if (PASTED_TOKEN_RE.test(rawBox)) return true;
  const needle = normPrompt(text).slice(0, 24);
  if (!needle || needle.length < 2) return false;
  const boxNorm = normPrompt(rawBox);
  if (boxNorm.includes(needle) || (needle.length >= 10 && boxNorm.includes(needle.slice(0, 10)))) return true;
  // Handle CJK / wrapped lines where terminal soft-wrap inserted spaces inside the sentence.
  const cNeedle = compactPrompt(text).slice(0, 18);
  const cBox = compactPrompt(rawBox);
  return Boolean(cNeedle.length >= 6 && (cBox.includes(cNeedle) || cBox.includes(cNeedle.slice(0, 8))));
}

// Detect whether the prompt already landed in the pane scrollback or AGY's native queued-message area
// above the bottom input box (proves the TUI received it even before transcript.jsonl flushes).
function promptAlreadyVisibleInPane(screen, text) {
  const cNeedle = compactPrompt(text).slice(0, 20);
  if (cNeedle.length < 6) return false;
  const lines = String(screen || '').split('\n');
  const { startLine } = extractInputBox(screen);
  const above = lines.slice(Math.max(0, startLine - 28), startLine).join('\n');
  const cAbove = compactPrompt(above);
  return cAbove.includes(cNeedle) || (cNeedle.length >= 12 && cAbove.includes(cNeedle.slice(0, 12)));
}

// Detect whether the TUI is actively working or holding user-queued messages internally.
function isScreenBusyOrQueued(session, screen) {
  const statusBar = session.kind === 'agy'
    ? parseAgyStatusBar(screen)
    : (session.kind === 'codex' ? parseCodexStatusBar(screen) : null);
  const hasAuthoritativeState = (session.kind === 'agy' || session.kind === 'codex')
    && (statusBar?.state === 'working' || statusBar?.state === 'ready');
  if (hasAuthoritativeState && statusBar.state === 'working') return true;
  if (!hasAuthoritativeState && looksWorking(screen)) return true;
  const lines = String(screen || '').split('\n');
  const { startLine } = extractInputBox(screen);
  const tailAbove = lines.slice(Math.max(0, startLine - 10), startLine).join('\n');
  const bottom = lines.slice(-8).join('\n');
  if (BRAILLE_BUSY_RE.test(tailAbove)) return true;
  if (QUEUED_BANNER_RE.test(bottom) || QUEUED_BANNER_RE.test(tailAbove)) return true;
  return false;
}

function safeFileSize(file) {
  if (!file) return 0;
  try { return fs.statSync(file).size; } catch { return 0; }
}

function bigramDice(a, b) {
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const counts = new Map();
  let totalA = 0;
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    counts.set(g, (counts.get(g) || 0) + 1);
    totalA++;
  }
  let inter = 0;
  let totalB = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = counts.get(g) || 0;
    if (c > 0) {
      counts.set(g, c - 1);
      inter++;
    }
    totalB++;
  }
  return (2 * inter) / (totalA + totalB);
}

const KNOWN_WRAPPER_RE = /<(?:USER_REQUEST|PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE)\b[^>]*>[\s\S]*?<\/(?:USER_REQUEST|PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE)>/gi;

function unwrapKnownContext(segText) {
  const s = String(segText || '').trim();
  if (!s) return '';
  const stripped = normPrompt(s.replace(/<(?:PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE)\b[^>]*>[\s\S]*?<\/(?:PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE)>/gi, ' ')
    .replace(/<\/?USER_REQUEST\b[^>]*>/gi, ' '));
  return stripped || normPrompt(s);
}

// Strictly match an injected prompt against a transcript USER_INPUT segment (1-to-1 accounting).
// Requires exact normalized equality (allowing known system context wrappers to be stripped).
// Never performs substring or prefix/suffix fuzzy matching.
function matchPromptInSegment(needleFull, segText, _fromIdx = 0) {
  if (!segText || !needleFull) return -1;
  const normNeedle = normPrompt(needleFull);
  if (!normNeedle) return -1;

  const candidates = [normPrompt(segText)];
  const unwrapped = unwrapKnownContext(segText);
  if (unwrapped && unwrapped !== candidates[0]) candidates.push(unwrapped);

  for (const cand of candidates) {
    if (cand && cand === normNeedle) return cand.length;
  }
  return -1;
}

function makeSegKey(transcriptPath, seg) {
  return `${transcriptPath || ''}:${seg.startOffset ?? 0}:${seg.endOffset ?? 0}:${seg.seq ?? 0}`;
}

function segKeyEndOffset(key) {
  if (typeof key !== 'string') return 0;
  const parts = key.split(':');
  if (parts.length < 3) return 0;
  const val = Number(parts[parts.length - 2]);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function serializeConsumedByFile(consumedByFile, persistableItems = []) {
  if (!(consumedByFile instanceof Map) || !consumedByFile.size) return null;
  const minBaseByPath = new Map();
  for (const x of persistableItems) {
    if (!x || x.state !== 'injected' || !x.transcriptPath) continue;
    const p = String(x.transcriptPath);
    const b = Math.max(0, Number(x.baseSize) || 0);
    if (!minBaseByPath.has(p) || b < minBaseByPath.get(p)) {
      minBaseByPath.set(p, b);
    }
  }
  const out = {};
  for (const [filePath, bucket] of consumedByFile) {
    if (!filePath || !bucket) continue;
    const segArr = bucket.segs instanceof Set ? [...bucket.segs] : (Array.isArray(bucket.segs) ? bucket.segs : []);
    const valid = segArr.filter((k) => typeof k === 'string' && k);
    let kept;
    if (minBaseByPath.has(filePath)) {
      const minBase = minBaseByPath.get(filePath);
      // Keep ALL consumed keys whose endOffset > minBase (never evict a key still reachable by a pending injected item!).
      kept = valid.filter((k) => {
        const end = segKeyEndOffset(k);
        return end === 0 || end > minBase;
      });
    } else {
      kept = valid.slice(-64);
    }
    const maxOffset = Math.max(0, Number(bucket.maxOffset) || 0);
    if (kept.length || maxOffset > 0) {
      out[filePath] = { segs: kept, maxOffset };
    }
  }
  return Object.keys(out).length ? out : null;
}

function parseConsumedByFile(entry) {
  const map = new Map();
  if (!entry || typeof entry !== 'object') return map;
  if (entry.consumedByFile && typeof entry.consumedByFile === 'object') {
    for (const [filePath, bucket] of Object.entries(entry.consumedByFile)) {
      if (!filePath || !bucket || typeof bucket !== 'object') continue;
      const segs = Array.isArray(bucket.segs)
        ? new Set(bucket.segs.filter((k) => typeof k === 'string' && k))
        : new Set();
      const maxOffset = Math.max(0, Number(bucket.maxOffset) || 0);
      if (segs.size || maxOffset > 0) {
        map.set(filePath, { segs, maxOffset });
      }
    }
  }
  // Backwards compatibility: load legacy flat consumedSegs / consumedTranscriptPath / consumedMaxOffset
  const legacyPath = typeof entry.consumedTranscriptPath === 'string' ? entry.consumedTranscriptPath : '';
  const legacyMax = Math.max(0, Number(entry.consumedMaxOffset) || 0);
  if (Array.isArray(entry.consumedSegs) && entry.consumedSegs.length) {
    for (const k of entry.consumedSegs) {
      if (typeof k !== 'string' || !k) continue;
      let targetPath = legacyPath;
      if (!targetPath) {
        const m = k.match(/^(.*):\d+:\d+:\d+$/);
        targetPath = m ? m[1] : '';
      }
      if (!targetPath) continue;
      let bucket = map.get(targetPath);
      if (!bucket) {
        bucket = { segs: new Set(), maxOffset: 0 };
        map.set(targetPath, bucket);
      }
      bucket.segs.add(k);
      bucket.maxOffset = Math.max(bucket.maxOffset, segKeyEndOffset(k), legacyMax);
    }
  } else if (legacyPath && legacyMax > 0 && !map.has(legacyPath)) {
    map.set(legacyPath, { segs: new Set(), maxOffset: legacyMax });
  }
  return map;
}

function readUserSegmentsSince(file, kind, minOffset) {
  const adapter = adapters[kind];
  if (!file || !adapter) return [];
  if (file.endsWith('.zstd')) {
    try {
      const turns = lastTurns(file, adapter, 512 * 1024);
      return turns.map((t, idx) => ({ startOffset: idx, endOffset: idx + 1, seq: 0, normText: normPrompt(t.prompt || '') })).filter((s) => s.normText);
    } catch {
      return [];
    }
  }
  let fd = null;
  try {
    const size = fs.statSync(file).size;
    if (size <= minOffset) return [];
    // Always read the live tail (capped at MAX_SCAN_BYTES) so huge tool outputs never blind reconciliation.
    const capped = size - Math.max(0, minOffset) > MAX_SCAN_BYTES;
    const start = capped ? size - MAX_SCAN_BYTES : Math.max(0, minOffset);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    if (bytesRead <= 0) return [];
    const slice = buf.subarray(0, bytesRead);
    const segs = [];
    let pos = 0;
    if (capped) {
      const firstNl = slice.indexOf(10, 0);
      if (firstNl < 0) return [];
      pos = firstNl + 1;
    }
    while (pos < slice.length) {
      const nl = slice.indexOf(10, pos);
      if (nl < 0) break; // ignore incomplete trailing line
      const lineStr = slice.subarray(pos, nl).toString('utf8');
      const startOffset = start + pos;
      const endOffset = start + nl + 1;
      pos = nl + 1;
      if (!lineStr.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(lineStr); } catch { continue; }
      const evs = adapter(parsed) || [];
      let seq = 0;
      for (const ev of evs) {
        if (ev.type === 'user' && ev.text) {
          segs.push({ startOffset, endOffset, seq: seq++, normText: normPrompt(ev.text) });
        }
      }
    }
    return segs;
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

function currentTranscriptMarker(session) {
  if (!session?.transcript) return 0;
  if (session.transcript.endsWith('.zstd') && adapters[session.kind]) {
    try { return lastTurns(session.transcript, adapters[session.kind], 512 * 1024).length; } catch { return 0; }
  }
  return safeFileSize(session.transcript);
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const out = {};
  for (const k of ['projectId', 'expectedProjectId', 'expectedSid', 'taskId', 'dispatchId', 'kind']) {
    if (meta[k] !== undefined && meta[k] !== null && String(meta[k]).trim() !== '') {
      out[k] = String(meta[k]).trim();
    }
  }
  if (meta.allowHumanTakeover === true) out.allowHumanTakeover = true;
  return Object.keys(out).length ? out : null;
}

function sanitizeGuard(guard) {
  if (!guard || typeof guard !== 'object') return null;
  const out = {};
  for (const k of ['projectId', 'expectedProjectId', 'sid', 'expectedSid', 'sessionKey', 'paneInstanceId', 'taskId', 'dispatchId', 'kind']) {
    if (guard[k] !== undefined && guard[k] !== null && String(guard[k]).trim() !== '') out[k] = String(guard[k]).trim();
  }
  if (guard.allowHumanTakeover === true) out.allowHumanTakeover = true;
  return Object.keys(out).length ? out : null;
}

function fallbackPaneInstanceId(session) {
  if (!session || typeof session !== 'object') return '';
  const explicit = String(session.paneInstanceId || '').trim();
  if (explicit) return explicit;
  const key = String(session.paneId || session.key || '').trim();
  const sessionCreated = Number(session.sessionCreated || 0);
  const panePid = Number(session.panePid || 0);
  if (key && (sessionCreated > 0 || panePid > 0)) return `${key}:${sessionCreated}:${panePid}`;
  const createdAt = Number(session.createdAt || session.firstSeenAt || 0);
  if (key && createdAt > 0) return `${key}:at:${createdAt}`;
  return key;
}

// Per-session FIFO candidate message queue: holds prompts while a session is busy/blocked,
// persists queued items across daemon restarts, auto-dispatches on turn completion, pauses on
// manual STOP, and reconciles injected prompts strictly against real USER_INPUT transcript
// segments (never false-evicting on assistant/tool byte growth) with zero full-file hashing.
function sanitizeRelaunchGuard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const targetKind = String(raw.targetKind || 'agy').trim();
  const paneId = String(raw.paneId || '').trim();
  const oldPid = Number(raw.oldPid || 0);
  if (!targetKind || !paneId || !Number.isInteger(oldPid) || oldPid < 0) return null;
  return { targetKind, paneId, oldPid };
}

export class SessionQueueManager {
  constructor({ router, broadcast, verifyDelayMs = VERIFY_DELAY_MS, stateDir = '', isRelaunching = null }) {
    this.router = router;
    this.broadcast = broadcast;
    this.verifyDelayMs = verifyDelayMs;
    this.isRelaunching = typeof isRelaunching === 'function' ? isRelaunching : null;
    const resolvedStateDir = stateDir || router?.cfg?.stateDir || '';
    this.file = (resolvedStateDir && resolvedStateDir !== '/nonexistent')
      ? path.join(resolvedStateDir, 'queues.json')
      : '';
    this.queues = new Map(); // session.key -> { items: [], paused: false, flushing: false, nextSeq: 1 }
    this.restoredById = new Map(); // durable sessionProjectIdentity -> { items, paused }
    this.verifyTimers = new Map(); // `${sessionKey}:${itemId}` -> timer
    this.flushTimers = new Map(); // sessionKey -> timer
    this.injectLocks = new Map(); // sessionKey -> Promise tail for per-session serialized inject()
    this.beforeInject = null; // optional (session, item) => { augmentedText?, takeover?, proposition? } | null
    this.onItemInjected = null; // optional (session, item) => void
    this.load();
  }

  setBeforeInject(fn) {
    this.beforeInject = typeof fn === 'function' ? fn : null;
  }

  setOnItemInjected(fn) {
    this.onItemInjected = typeof fn === 'function' ? fn : null;
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const entries = parsed?.queues && typeof parsed.queues === 'object' ? parsed.queues : {};
      for (const [sid, entry] of Object.entries(entries)) {
        if (!sid || !entry || typeof entry !== 'object') continue;
        const rawItems = Array.isArray(entry.items) ? entry.items : [];
        const cleanItems = rawItems
          .filter((x) => x && typeof x.text === 'string' && x.text.trim())
          .map((x, idx) => {
            const isInjected = x.state === 'injected';
            return {
              id: String(x.id || `q-restored-${idx + 1}`),
              text: x.text,
              council: Boolean(x.council),
              humanOrigin: Boolean(x.humanOrigin),
              state: isInjected ? 'injected' : 'queued',
              createdAt: Number(x.createdAt) || Date.now(),
              injectedAt: isInjected ? (Number(x.injectedAt) || 0) : 0,
              baseSize: isInjected ? (Number(x.baseSize) || 0) : 0,
              transcriptPath: isInjected ? String(x.transcriptPath || '') : '',
              ...(isInjected && typeof x._deliveredText === 'string' && x._deliveredText ? { _deliveredText: x._deliveredText } : {}),
              ...(isInjected && x.stoppedByUser ? { stoppedByUser: true } : {}),
              ...(isInjected ? { restoredFromDisk: true, recoveredUnverified: true } : {}),
              failedNote: String(x.failedNote || ''),
              retries: 0,
              enterRetries: 0,
              ...(x.guard && typeof x.guard === 'object' ? { guard: sanitizeGuard(x.guard) } : {}),
              ...(sanitizeMeta(x.meta) ? { meta: sanitizeMeta(x.meta) } : {}),
            };
          });
        const relaunchGuard = sanitizeRelaunchGuard(entry.relaunchGuard);
        const consumedByFile = parseConsumedByFile(entry);
        if (cleanItems.length || relaunchGuard) {
          this.restoredById.set(sid, {
            items: cleanItems,
            paused: Boolean(entry.paused),
            ...(consumedByFile.size ? { consumedByFile } : {}),
            ...(relaunchGuard ? { relaunchGuard } : {}),
          });
        }
      }
    } catch (err) {
      log('warn', 'web.queue_load', { message: err.message });
    }
  }

  save() {
    if (!this.file) return;
    try {
      const out = {};
      for (const [sid, entry] of this.restoredById) {
        if (entry?.items?.length || entry?.relaunchGuard) {
          const consumedByFile = serializeConsumedByFile(entry.consumedByFile, entry.items || []);
          const { consumedByFile: _rawConsumed, ...rest } = entry;
          out[sid] = {
            ...rest,
            ...(consumedByFile ? { consumedByFile } : {}),
          };
        }
      }
      for (const [key, q] of this.queues) {
        const s = this.router?.registry?.sessions?.get?.(key);
        const sid = s ? sessionProjectIdentity(s) : key;
        const persistable = (q.items || []).filter((x) => x.state === 'queued' || x.state === 'injected');
        const relaunchGuard = sanitizeRelaunchGuard(q.relaunchGuard);
        if (persistable.length || relaunchGuard) {
          const consumedByFile = serializeConsumedByFile(q.consumedByFile, persistable);
          out[sid] = {
            paused: Boolean(q.paused),
            ...(consumedByFile ? { consumedByFile } : {}),
            items: persistable.map((x) => ({
              id: x.id,
              text: x.text,
              ...(x.council ? { council: true } : {}),
              ...(x.humanOrigin ? { humanOrigin: true } : {}),
              ...(x.state === 'injected' ? {
                state: 'injected',
                injectedAt: Number(x.injectedAt) || 0,
                baseSize: Number(x.baseSize) || 0,
                transcriptPath: String(x.transcriptPath || ''),
                ...(typeof x._deliveredText === 'string' && x._deliveredText ? { _deliveredText: x._deliveredText } : {}),
                ...(x.stoppedByUser ? { stoppedByUser: true } : {}),
                ...(x.recoveredUnverified ? { recoveredUnverified: true } : {}),
              } : {}),
              createdAt: x.createdAt,
              failedNote: x.failedNote || '',
              ...(x.guard && sanitizeGuard(x.guard) ? { guard: sanitizeGuard(x.guard) } : {}),
              ...(sanitizeMeta(x.meta) ? { meta: sanitizeMeta(x.meta) } : {}),
            })),
            ...(relaunchGuard ? { relaunchGuard } : {}),
          };
        } else {
          delete out[sid];
        }
      }
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, queues: out }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      log('warn', 'web.queue_save', { message: err.message });
    }
  }

  hydrateSession(session) {
    if (!session || !this.restoredById.size) return;
    const sid = sessionProjectIdentity(session);
    const saved = (sid && this.restoredById.get(sid)) || this.restoredById.get(session.key) || null;
    if (!saved) return;
    this.restoredById.delete(sid);
    this.restoredById.delete(session.key);
    const q = this.get(session.key);
    let hasRestoredInjected = false;
    if (!q.items.length && saved.items?.length) {
      q.items.push(...saved.items);
      q.paused = Boolean(saved.paused);
      q.nextSeq = Math.max(q.nextSeq, q.items.length + 1);
      hasRestoredInjected = saved.items.some((x) => x.state === 'injected' && x.restoredFromDisk);
      if (saved.consumedByFile instanceof Map && saved.consumedByFile.size) {
        q.consumedByFile = new Map(
          [...saved.consumedByFile.entries()].map(([p, b]) => [p, { segs: new Set(b.segs), maxOffset: b.maxOffset }]),
        );
      }
    }
    if (!q.relaunchGuard && saved.relaunchGuard) {
      q.relaunchGuard = sanitizeRelaunchGuard(saved.relaunchGuard);
    }
    if (hasRestoredInjected) {
      this.reconcile(session);
      let stillUnconfirmed = false;
      for (const item of q.items) {
        if (item.state === 'injected' && item.restoredFromDisk) {
          delete item.restoredFromDisk;
          item.recoveredUnverified = true;
          stillUnconfirmed = true;
          if (!item.failedNote) item.failedNote = '重启后待核对送达状态，已暂停自动重试';
        }
      }
      if (stillUnconfirmed) {
        q.paused = true;
      }
      this.save();
    }
  }

  get(key) {
    let q = this.queues.get(key);
    if (!q) {
      q = {
        items: [],
        paused: false,
        flushing: false,
        nextSeq: 1,
        opSeq: 0,
        relaunchGuard: null,
        consumedByFile: new Map(),
      };
      this.queues.set(key, q);
    }
    if (!(q.consumedByFile instanceof Map)) q.consumedByFile = new Map();
    return q;
  }

  setRelaunchGuard(key, guard) {
    if (!key) return { ok: false, reason: 'invalid-key' };
    const clean = sanitizeRelaunchGuard(guard);
    if (!clean) return { ok: false, reason: 'invalid-guard' };
    const session = this.router?.registry?.sessions?.get?.(key) || null;
    if (session) {
      this.hydrateSession(session);
    } else if (this.restoredById.has(key)) {
      const saved = this.restoredById.get(key);
      this.restoredById.delete(key);
      const qRest = this.get(key);
      if (!qRest.items.length && saved?.items?.length) {
        qRest.items.push(...saved.items);
        qRest.paused = Boolean(saved.paused);
        qRest.nextSeq = Math.max(qRest.nextSeq, qRest.items.length + 1);
        if (saved.consumedByFile instanceof Map && saved.consumedByFile.size) {
          qRest.consumedByFile = new Map(
            [...saved.consumedByFile.entries()].map(([p, b]) => [p, { segs: new Set(b.segs), maxOffset: b.maxOffset }]),
          );
        }
      }
      if (!qRest.relaunchGuard && saved?.relaunchGuard) {
        qRest.relaunchGuard = sanitizeRelaunchGuard(saved.relaunchGuard);
      }
    }
    const q = this.get(key);
    const existing = sanitizeRelaunchGuard(q.relaunchGuard);
    if (existing && existing.paneId && clean.paneId && existing.paneId !== clean.paneId) {
      return { ok: false, reason: 'relaunch-guard-pane-mismatch' };
    }
    q.relaunchGuard = clean;
    this.save();
    return { ok: true };
  }

  clearRelaunchGuard(key) {
    if (!key) return;
    const q = this.queues.get(key);
    if (q && q.relaunchGuard) {
      q.relaunchGuard = null;
      this.save();
    }
  }

  isRelaunchGuardBlocking(key, session) {
    if (!key) return false;
    if (session) this.hydrateSession(session);
    const q = this.queues.get(key);
    const guard = q?.relaunchGuard || null;
    if (!guard) return false;
    const ready = Boolean(
      session
      && session.paneId === guard.paneId
      && session.kind === (guard.targetKind || 'agy')
      && Number(session.agentPid || 0) > 0
      && Number(session.agentPid || 0) !== Number(guard.oldPid || 0)
      && (session.status === 'idle' || session.status === 'background'),
    );
    if (ready) {
      q.relaunchGuard = null;
      this.save();
      return false;
    }
    // Keep blocking across bare shell, oldPid, paneId swap, or unknown target.
    return true;
  }

  clearVerifyTimers(key) {
    const prefix = `${key}:`;
    for (const [tk, timer] of this.verifyTimers) {
      if (tk.startsWith(prefix)) {
        clearTimeout(timer);
        this.verifyTimers.delete(tk);
      }
    }
  }

  clearFlushTimer(key) {
    const t = this.flushTimers.get(key);
    if (t) {
      clearTimeout(t);
      this.flushTimers.delete(key);
    }
  }

  delete(key) {
    this.clearVerifyTimers(key);
    this.clearFlushTimer(key);
    this.queues.delete(key);
    this.save();
  }

  close() {
    this.save();
    for (const timer of this.verifyTimers.values()) clearTimeout(timer);
    this.verifyTimers.clear();
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
  }

  pauseIfQueued(key) {
    const q = this.queues.get(key);
    if (q?.items.some((x) => x.state === 'queued')) {
      q.paused = true;
      this.save();
    }
  }

  onSessionStopped(key) {
    this.clearVerifyTimers(key);
    this.clearFlushTimer(key);
    const q = this.queues.get(key);
    if (!q) return;
    q.opSeq = (q.opSeq || 0) + 1;
    let changed = false;
    for (const item of q.items) {
      if (item.state === 'injected' && !item.stoppedByUser) {
        item.stoppedByUser = true;
        changed = true;
      }
    }
    if (q.items.some((x) => x.state === 'queued') && !q.paused) {
      q.paused = true;
      changed = true;
    }
    if (changed) this.save();
  }

  isPaused(session) {
    if (!session) return false;
    this.hydrateSession(session);
    const q = this.queues.get(session.key);
    if (!q) return false;
    return Boolean(
      (q.paused && q.items.some((x) => x.state === 'queued' || (x.state === 'injected' && x.recoveredUnverified)))
      || q.items.some((x) => x.state === 'injected' && x.recoveredUnverified),
    );
  }

  _syncConsumedState(q, boundPath, curSize) {
    if (!(q.consumedByFile instanceof Map)) q.consumedByFile = new Map();
    let bucket = q.consumedByFile.get(boundPath);
    if (!bucket) {
      bucket = { segs: new Set(), maxOffset: 0 };
      q.consumedByFile.set(boundPath, bucket);
    }
    if (!(bucket.segs instanceof Set)) bucket.segs = new Set();
    // Only reset THIS file's bucket if this file was truncated; never clear other files' buckets (A -> B -> A safe!).
    if (curSize < (bucket.maxOffset || 0)) {
      bucket.segs.clear();
      bucket.maxOffset = 0;
    }
    return bucket;
  }

  hasMatchingUserSegment(session, item) {
    if (!session?.transcript || !adapters[session.kind]) return false;
    if (item.transcriptPath && item.transcriptPath !== session.transcript) return false;
    const candidates = [...new Set([item._deliveredText, item.text].filter(Boolean).map((t) => normPrompt(t)).filter(Boolean))];
    if (!candidates.length) return true;
    const base = item.baseSize || 0;
    const boundPath = session.transcript;
    const curSize = currentTranscriptMarker(session);
    const q = this.queues.get(session.key) || null;
    const bucket = q ? this._syncConsumedState(q, boundPath, curSize) : null;
    const segs = readUserSegmentsSince(boundPath, session.kind, base);
    return segs.some((seg) => {
      if (seg.endOffset <= base) return false;
      if (bucket && bucket.segs.has(makeSegKey(boundPath, seg))) return false;
      return candidates.some((needle) => matchPromptInSegment(needle, seg.normText, 0) >= 0);
    });
  }

  // Called when the agent finishes a turn: clear injected items ONLY if a matching USER_INPUT
  // segment genuinely entered the transcript (1-to-1 per segment) or explicit slash command / shell.
  // NEVER silently delete a real user message merely because bytes grew or another message arrived.
  onTurnEnd(session) {
    if (!session) return false;
    this.hydrateSession(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return false;
    const now = Date.now();
    const hasTranscript = Boolean(session.kind !== 'shell' && session.transcript && adapters[session.kind]);
    const confirmed = this.reconcile(session);
    const unverifiedIds = [];
    for (const x of q.items) {
      if (x.state !== 'injected' || x.recoveredUnverified || now - (x.injectedAt || x.createdAt) < 600) continue;
      if (!hasTranscript || isSlashCommand(x.text)) continue;
      x.injectedWhileBusy = false;
      unverifiedIds.push(x.id);
    }
    for (const id of unverifiedIds) {
      this.scheduleVerify(session.key, id, Math.min(350, this.verifyDelayMs), { phase: 'full' });
    }
    return confirmed;
  }

  reconcile(session) {
    if (!session) return false;
    this.hydrateSession(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return false;
    const injected = q.items.filter((x) => x.state === 'injected');
    if (!injected.length) return false;

    const removeIds = new Set();
    const now = Date.now();
    if (session.kind === 'shell') {
      for (const item of injected) {
        if (now - (item.injectedAt || item.createdAt) >= 1200) removeIds.add(item.id);
      }
    } else if (session.transcript && adapters[session.kind]) {
      const boundPath = session.transcript;
      const curSize = currentTranscriptMarker(session);
      const validInjected = [];
      for (const item of injected) {
        // Keep unconfirmed items safe across transcript switches/rebinds; never match old offsets against a new file.
        if (item.transcriptPath && item.transcriptPath !== boundPath) continue;
        if (curSize < (item.baseSize || 0)) item.baseSize = 0;
        validInjected.push(item);
      }
      if (validInjected.length) {
        const bucket = this._syncConsumedState(q, boundPath, curSize);
        const minBase = Math.min(...validInjected.map((x) => x.baseSize || 0));
        const segs = readUserSegmentsSince(boundPath, session.kind, minBase);
        if (segs.length) {
          for (const item of validInjected) {
            const candidates = [...new Set([item._deliveredText, item.text].filter(Boolean).map((t) => normPrompt(t)).filter(Boolean))];
            if (!candidates.length) { removeIds.add(item.id); continue; }
            for (let si = 0; si < segs.length; si++) {
              const seg = segs[si];
              const key = makeSegKey(boundPath, seg);
              // Strictly 1-to-1 across the lifetime of this transcript segment (even across >200 later messages, A->B->A rebinds, and restarts).
              if (bucket.segs.has(key)) continue;
              if (seg.endOffset <= (item.baseSize || 0)) continue;
              let matched = false;
              for (const needle of candidates) {
                if (matchPromptInSegment(needle, seg.normText, 0) >= 0) {
                  matched = true;
                  break;
                }
              }
              if (matched) {
                bucket.segs.add(key);
                bucket.maxOffset = Math.max(bucket.maxOffset || 0, seg.endOffset || 0);
                removeIds.add(item.id);
                break;
              }
            }
          }
        }
      }

      // Only slash commands (which write no USER_INPUT line) may age out on idle.
      const isIdle = session.status !== 'working' && session.status !== 'blocked';
      for (const item of injected) {
        if (removeIds.has(item.id)) continue;
        const age = now - (item.injectedAt || item.createdAt || now);
        if (isIdle && age >= 8000 && isSlashCommand(item.text)) {
          removeIds.add(item.id);
        }
      }
    }

    if (!removeIds.size) return false;
    q.items = q.items.filter((x) => !removeIds.has(x.id));
    if (!q.items.some((x) => x.state === 'queued' || (x.state === 'injected' && x.recoveredUnverified))) {
      q.paused = false;
    }
    this.save();
    return true;
  }

  // Strictly read-only snapshot for dashboard/API serialization: never mutates or deletes pending items.
  serialize(session) {
    if (!session) return [];
    this.hydrateSession(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return [];
    return q.items.map((x, idx) => ({
      id: x.id,
      rank: idx + 1,
      text: x.text,
      council: Boolean(x.council),
      humanOrigin: Boolean(x.humanOrigin),
      state: x.state,
      createdAt: x.createdAt,
      injectedAt: x.injectedAt || 0,
      failedNote: x.failedNote || '',
      retries: x.retries || 0,
      ...(x.recoveredUnverified ? { recoveredUnverified: true } : {}),
    }));
  }

  scheduleVerify(sessionKey, itemId, delayMs = this.verifyDelayMs, { phase = 'full' } = {}) {
    if (!this.verifyDelayMs || this.verifyDelayMs <= 0) return;
    const tk = `${sessionKey}:${itemId}`;
    const prev = this.verifyTimers.get(tk);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.verifyTimers.delete(tk);
      this.verifyOrRecover(sessionKey, itemId, { phase }).catch((err) => {
        log('warn', 'web.queue_verify', { key: sessionKey, message: err.message });
      });
    }, Math.max(40, delayMs));
    timer.unref?.();
    this.verifyTimers.set(tk, timer);
  }

  // Post-delivery safeguard:
  //   1) Confirms ONLY against a real matching USER_INPUT transcript segment (never raw byte growth).
  //   2) If text is stuck unsubmitted inside the bottom `>` input box (including `[Pasted text]`),
  //      presses Enter (up to 2 times) without duplicate pasting.
  //   3) If the TUI is actively working, has queued input, or already shows the prompt above the box,
  //      defers cleanly instead of duplicate-pasting!
  //   4) If genuinely dropped on an idle empty prompt, auto-retries ONCE; if still unconfirmed,
  //      preserves it safely back in the Candidate Queue (NEVER silently drops!).
  async verifyOrRecover(sessionKey, itemId, { phase = 'full' } = {}) {
    const q = this.queues.get(sessionKey);
    if (!q || q.flushing) return;
    let session = this._resolveLiveSession(sessionKey);
    if (!session) {
      const staleItem = q.items.find((x) => x.id === itemId && x.state === 'injected');
      if (staleItem && this._hasDeliveryGuard(staleItem)) {
        this.dropGuardedItem({ key: sessionKey }, staleItem, 'session_offline');
      }
      return;
    }
    this.reconcile(session);
    const item = q.items.find((x) => x.id === itemId && x.state === 'injected');
    if (!item) return;
    if (item.recoveredUnverified) return;
    if (q.paused || item.stoppedByUser || (session.stoppedAt && session.stoppedAt >= (item.injectedAt || 0) - 500)) return;
    if (session.kind === 'shell' || !session.transcript || !adapters[session.kind] || isSlashCommand(item.text)) return;

    if (this.hasMatchingUserSegment(session, item)) {
      this.reconcile(session);
      this.broadcast();
      return;
    }

    let screen = '';
    try {
      if (this.router.tmux?.capture) screen = await this.router.tmux.capture(session.key);
    } catch {
      return;
    }
    session = this._resolveLiveSession(sessionKey);
    if (!session) {
      if (this._hasDeliveryGuard(item)) this.dropGuardedItem({ key: sessionKey }, item, 'session_offline');
      return;
    }
    // Re-check queue/stop/removal guards AFTER async capture so STOP/clear racing with capture never fires Enter/retry!
    if (q.flushing || q.paused || item.recoveredUnverified || item.stoppedByUser || !q.items.includes(item) || item.state !== 'injected') return;
    if (session.stoppedAt && session.stoppedAt >= (item.injectedAt || 0) - 500) return;
    if (findDialog(screen)) return;

    const checkTexts = [...new Set([item._deliveredText, item.text].filter(Boolean))];

    // Case 1: Prompt text (or `[Pasted text #N]`) is visibly sitting inside the bottom `>` input box -> press Enter only!
    if (checkTexts.some((t) => promptVisibleInInputBox(screen, t)) && (item.enterRetries || 0) < 2 && this.router.tmux?.sendKeys) {
      // Re-fetch the live session and re-verify the delivery guard right before any recovery Enter.
      const preRetry = await this._verifyGuardBeforeRetry(sessionKey, session, item);
      if (!preRetry.ok) {
        this.dropGuardedItem(session, item, preRetry.reason);
        return;
      }
      if (q.flushing || q.paused || item.stoppedByUser || !q.items.includes(item) || item.state !== 'injected') return;
      const finalLive = this._resolveLiveSession(sessionKey);
      if (!finalLive) {
        if (this._hasDeliveryGuard(item)) this.dropGuardedItem(session, item, 'session_offline');
        return;
      }
      if (this._hasDeliveryGuard(item)) {
        const guardNow = await this.checkDeliveryGuard(finalLive, item);
        if (!guardNow.ok) {
          this.dropGuardedItem(finalLive, item, guardNow.reason);
          return;
        }
      }
      if (q.flushing || q.paused || item.stoppedByUser || !q.items.includes(item) || item.state !== 'injected') return;
      if (finalLive.stoppedAt && finalLive.stoppedAt >= (item.injectedAt || 0) - 500) return;
      item.enterRetries = (item.enterRetries || 0) + 1;
      item.injectedAt = Date.now();
      log('warn', 'web.queue_recover_enter', { session: finalLive.name || session.name, chars: item.text.length, attempt: item.enterRetries });
      await this.router.tmux.sendKeys(finalLive.key, ['enter']);
      this.scheduleVerify(finalLive.key, item.id, this.verifyDelayMs, { phase: 'full' });
      return;
    }

    // Case 2: TUI is genuinely working, already accepted the prompt into scrollback/internal queue,
    // or was explicitly injected while busy -> DO NOT duplicate-paste; re-check later or at turn_end!
    const busyOrQueued = isScreenBusyOrQueued(session, screen);
    const visibleAbove = checkTexts.some((t) => promptAlreadyVisibleInPane(screen, t));
    if (busyOrQueued || visibleAbove || item.injectedWhileBusy) {
      const checks = (item.busyChecks || 0) + 1;
      item.busyChecks = checks;
      if (checks <= 6) {
        this.scheduleVerify(session.key, item.id, Math.max(this.verifyDelayMs, 5000), { phase: 'full' });
      }
      return;
    }

    // On quick-check pass (e.g. 1.8s), if input box is already empty, wait for full verifyDelayMs
    // so slow transcript flush never triggers a premature duplicate paste.
    if (phase === 'quick') {
      const remaining = Math.max(400, this.verifyDelayMs - (Date.now() - (item.injectedAt || Date.now())));
      this.scheduleVerify(session.key, item.id, remaining, { phase: 'full' });
      return;
    }

    // Case 3: Pane is genuinely idle, input box is empty, and ZERO USER_INPUT entered -> auto-retry ONCE cleanly.
    if ((item.retries || 0) < 1) {
      let outcome = 'skip';
      await this.withInjectLock(session.key, async () => {
        if (q.paused || item.stoppedByUser || !q.items.includes(item) || item.state !== 'injected') return;
        if (session.stoppedAt && session.stoppedAt >= (item.injectedAt || 0) - 500) return;
        if (this.hasMatchingUserSegment(session, item)) {
          this.reconcile(session);
          outcome = 'matched';
          return;
        }
        item.retries = (item.retries || 0) + 1;
        item.enterRetries = 0;
        log('warn', 'web.queue_auto_retry', { session: session.name, chars: item.text.length, retry: item.retries });
        q.flushing = true;
        try {
          const ok = await this.inject(session, item);
          outcome = ok ? 'sent' : 'failed';
        } catch (err) {
          log('warn', 'web.queue_auto_retry_failed', { session: session.name, message: err.message });
          outcome = 'failed';
        } finally {
          q.flushing = false;
        }
      });
      if (outcome === 'sent' || outcome === 'matched') {
        this.broadcast();
        return;
      }
      if (outcome === 'skip') return;
      if (!q.items.includes(item) || item.stoppedByUser) return;
    }

    // Case 4: Still unconfirmed after recovery -> preserve in Candidate Queue (NEVER silently drop!).
    item.state = 'queued';
    item.injectedAt = 0;
    item.failedNote = '未能确认送达，已保留在队列（可点 INJECT 重发或 ✎ 编辑）';
    q.paused = true;
    this.save();
    log('warn', 'web.queue_unverified_preserved', { session: session.name, chars: item.text.length });
    this.broadcast();
  }

  setBeforeDeliver(fn) {
    this.beforeDeliver = typeof fn === 'function' ? fn : null;
  }

  _hasDeliveryGuard(item) {
    const guard = item?.guard && (typeof item.guard === 'function' || typeof item.guard === 'object') ? item.guard : null;
    const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
    return Boolean(guard || meta.expectedProjectId || meta.expectedPaneInstanceId || meta.expectedSid || meta.taskId);
  }

  _resolveLiveSession(sessionKey) {
    try {
      const sessions = this.router?.registry?.sessions;
      if (sessions && typeof sessions.get === 'function') {
        const current = sessions.get(sessionKey);
        if (current) return current;
      }
    } catch {}
    return null;
  }

  async _verifyGuardBeforeRetry(sessionKey, fallbackSession, item) {
    const guarded = this._hasDeliveryGuard(item);
    const live = this._resolveLiveSession(sessionKey);
    if (!live) {
      if (guarded) return { ok: false, live: null, reason: 'session_offline' };
      return { ok: true, live: fallbackSession };
    }
    if (guarded) {
      const res = await this.checkDeliveryGuard(live, item);
      if (!res.ok) return { ok: false, live, reason: res.reason || 'guard_rejected' };
    }
    return { ok: true, live };
  }

  async checkDeliveryGuard(session, item) {
    const guard = item?.guard && (typeof item.guard === 'function' || typeof item.guard === 'object') ? item.guard : null;
    const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {};
    const hasMetaGuard = Boolean(meta.expectedProjectId || meta.expectedPaneInstanceId || meta.expectedSid || meta.taskId);
    if (!guard && !hasMetaGuard) return { ok: true };
    // Guarded deliveries must always resolve a fresh online session from the registry.
    // Never fall back to a stale cached session object when the key is missing/offline.
    let live = null;
    try {
      const sessions = this.router?.registry?.sessions;
      if (sessions && typeof sessions.get === 'function') {
        live = sessions.get(session.key) || null;
      }
    } catch {
      live = null;
    }
    if (!live || live.dormant || live.status === 'offline') {
      return { ok: false, reason: 'session_offline' };
    }
    const verifier = typeof guard === 'function'
      ? guard
      : (guard && typeof guard.verify === 'function'
        ? guard.verify.bind(guard)
        : (guard && typeof guard.check === 'function' ? guard.check.bind(guard) : null));
    try {
      if (verifier) {
        const res = await verifier(live, item);
        if (res === false) return { ok: false, reason: 'guard_rejected' };
        if (res && typeof res === 'object' && res.ok === false) return { ok: false, reason: res.reason || 'guard_rejected' };
        return { ok: true };
      }
      const projectId = String(
        (guard && (guard.projectId || guard.expectedProjectId)) || meta.projectId || meta.expectedProjectId || '',
      ).trim();
      const expectedPane = String(
        (guard && (guard.paneInstanceId || guard.expectedPaneInstanceId)) || meta.expectedPaneInstanceId || '',
      ).trim();
      const expectedSid = String(
        (guard && (guard.sid || guard.expectedSid)) || meta.expectedSid || '',
      ).trim();
      const taskId = String(
        (guard && guard.taskId) || meta.taskId || '',
      ).trim();
      const dispatchId = String(
        (guard && guard.dispatchId) || meta.dispatchId || '',
      ).trim();
      const allowHumanTakeover = Boolean(guard?.allowHumanTakeover === true || meta?.allowHumanTakeover === true);
      if (expectedSid && sessionProjectIdentity(live) !== expectedSid) return { ok: false, reason: 'session_changed' };
      const teamApi = this.router?.team;
      if (projectId) {
        if (!teamApi || typeof teamApi.sessionBelongsToProject !== 'function') {
          return { ok: false, reason: 'project_mismatch' };
        }
        const team = typeof teamApi.getTeam === 'function' ? teamApi.getTeam(projectId) : null;
        if (!team || !teamApi.sessionBelongsToProject(projectId, team, live)) {
          return { ok: false, reason: 'project_mismatch' };
        }
        const sidNow = sessionProjectIdentity(live);
        if (team.supervisorId && sidNow === team.supervisorId) return { ok: false, reason: 'supervisor' };
        const member = team.members?.[sidNow] || null;
        if (member?.retired) return { ok: false, reason: 'retired' };
        if (member?.humanTakeover && !allowHumanTakeover) return { ok: false, reason: 'human_takeover' };
        if (member?.isReviewer || member?.isReviewerName) return { ok: false, reason: 'reviewer' };
        if (taskId) {
          const task = (Array.isArray(team.tasks) ? team.tasks : []).find((t) => t && t.id === taskId) || null;
          if (!task || task.status === 'done' || task.status === 'cancelled') {
            return { ok: false, reason: 'task_closed_or_missing' };
          }
          if (task.assigneeId !== sidNow) {
            return { ok: false, reason: 'task_reassigned' };
          }
          const activeDispatch = String(task.pendingDispatchId || task.dispatchId || '').trim();
          if (dispatchId && activeDispatch && dispatchId !== activeDispatch) {
            return { ok: false, reason: 'stale_dispatch' };
          }
        }
      }
      if (expectedPane && fallbackPaneInstanceId(live) !== expectedPane) return { ok: false, reason: 'pane_changed' };
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: `guard_error:${err?.message || String(err)}` };
    }
  }

  dropGuardedItem(session, item, reason) {
    const q = this.queues.get(session.key);
    if (q) {
      const idx = q.items.indexOf(item);
      if (idx >= 0) q.items.splice(idx, 1);
    }
    item.state = 'dropped';
    item.dropReason = reason || 'rejected';
    item.failedNote = `delivery guard dropped: ${reason || 'rejected'}`;
    this.save();
    this.broadcast();
  }

  async inject(session, item, { expectedOpSeq = null } = {}) {
    if (this.isRelaunching?.(session?.key) || this.isRelaunchGuardBlocking(session?.key, session)) return false;
    const q = this.get(session.key);
    const startOpSeq = expectedOpSeq !== null ? expectedOpSeq : (q.opSeq || 0);
    const stillValid = () => (
      (q.opSeq || 0) === startOpSeq
      && !q.paused
      && !item.stoppedByUser
      && q.items.includes(item)
    );
    if (!stillValid()) return false;
    if (this._hasDeliveryGuard(item)) {
      const guardRes = await this.checkDeliveryGuard(session, item);
      if (!guardRes.ok) {
        this.dropGuardedItem(session, item, guardRes.reason);
        return false;
      }
    }
    if (!stillValid()) return false;
    // Live pre-injection guard: never paste a message into a freshly-appeared confirmation/ask dialog.
    if (session.kind !== 'shell' && this.router.tmux?.capture) {
      try {
        const liveScreen = await this.router.tmux.capture(session.key);
        const liveDialog = findDialog(liveScreen);
        if (liveDialog) {
          session.dialog = liveDialog;
          this.router.registry.commit?.(session, 'blocked');
          return false;
        }
      } catch {}
    }
    // Re-check opSeq, membership, and paused state AFTER async tmux capture!
    if (!stillValid()) return false;
    if (session.status === 'blocked') return false;
    const baseSize = currentTranscriptMarker(session);
    const transcriptPath = session.transcript || '';
    const prevState = item.state;
    item.state = 'injecting';
    item.failedNote = '';
    let deliverText = item._deliveredText || item.text;
    if (!item._hookApplied && item.humanOrigin && this.beforeInject) {
      try {
        const hook = this.beforeInject(session, item);
        item._hookApplied = true;
        item._hookResult = hook || null;
        if (hook?.augmentedText) deliverText = hook.augmentedText;
        item._deliveredText = deliverText;
      } catch (err) {
        log('warn', 'web.queue_before_inject', { session: session.name, message: err.message });
      }
    }
    if (this._hasDeliveryGuard(item)) {
      const guardRes = await this.checkDeliveryGuard(session, item);
      if (!guardRes.ok) {
        this.dropGuardedItem(session, item, guardRes.reason);
        return false;
      }
    }
    if (!stillValid()) {
      if (q.items.includes(item)) item.state = prevState;
      return false;
    }
    if (this.beforeDeliver) {
      try {
        const hookRes = await this.beforeDeliver(session, item);
        if (hookRes === false || (hookRes && typeof hookRes === 'object' && hookRes.ok === false)) {
          this.dropGuardedItem(session, item, hookRes?.reason || 'before_deliver_rejected');
          return false;
        }
      } catch (err) {
        this.dropGuardedItem(session, item, `before_deliver_error:${err?.message || String(err)}`);
        return false;
      }
    }
    if (this._hasDeliveryGuard(item)) {
      const guardRes = await this.checkDeliveryGuard(session, item);
      if (!guardRes.ok) {
        this.dropGuardedItem(session, item, guardRes.reason);
        return false;
      }
    }
    if (!stillValid() || this.isRelaunching?.(session?.key) || this.isRelaunchGuardBlocking(session?.key, session)) {
      if (q.items.includes(item)) item.state = prevState;
      return false;
    }
    session.stoppedAt = 0;
    let sent = false;
    try {
      sent = await this.router.deliver(session, deliverText);
    } catch (err) {
      if (q.items.includes(item)) item.state = prevState;
      throw err;
    }
    if (!sent) {
      if (q.items.includes(item)) item.state = prevState;
      return false;
    }
    item.state = 'injected';
    item.injectedAt = Date.now();
    item.baseSize = baseSize;
    item.transcriptPath = transcriptPath;
    item.busyChecks = 0;
    this.save();
    if (this.onItemInjected) {
      try {
        this.onItemInjected(session, item);
      } catch (err) {
        log('warn', 'web.queue_on_injected', { session: session.name, message: err.message });
      }
    }
    if (session.kind !== 'shell') {
      session.sentAt = Date.now();
      this.router.registry.commit?.(session, 'working');
      if (session.transcript && adapters[session.kind] && !isSlashCommand(item.text)) {
        // In production (`verifyDelayMs >= 2000`), run a fast 1.8s Enter-recovery check first
        // so any dropped Enter is recovered immediately without waiting 4.5s!
        if (this.verifyDelayMs >= 2000) {
          this.scheduleVerify(session.key, item.id, Math.min(1800, Math.floor(this.verifyDelayMs * 0.45)), { phase: 'quick' });
        } else {
          this.scheduleVerify(session.key, item.id, this.verifyDelayMs, { phase: 'full' });
        }
      }
    }
    const t1 = setTimeout(() => this.router.registry.poll().then(() => this.broadcast()).catch(() => {}), 800);
    const t2 = setTimeout(() => this.router.registry.poll().then(() => this.broadcast()).catch(() => {}), 2200);
    t1.unref?.();
    t2.unref?.();
    return true;
  }

  scheduleDeferredFlush(sessionKey, delayMs) {
    if (this.flushTimers.has(sessionKey)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionKey);
      if (this.isRelaunching?.(sessionKey)) return;
      const live = this.router?.registry?.sessions?.get?.(sessionKey);
      if (live && !this.isRelaunchGuardBlocking(sessionKey, live)) this.maybeFlush(live).catch(() => {});
    }, Math.max(120, delayMs));
    timer.unref?.();
    this.flushTimers.set(sessionKey, timer);
  }

  drain(sessionKey) {
    if (!sessionKey || this.isRelaunching?.(sessionKey)) return Promise.resolve();
    const live = this.router?.registry?.sessions?.get?.(sessionKey);
    if (!live) return Promise.resolve();
    return this.maybeFlush(live).catch(() => {});
  }

  async withInjectLock(sessionKey, fn) {
    const prev = this.injectLocks.get(sessionKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    const tail = run.then(() => {}, () => {});
    this.injectLocks.set(sessionKey, tail);
    try {
      return await run;
    } finally {
      if (this.injectLocks.get(sessionKey) === tail) {
        this.injectLocks.delete(sessionKey);
      }
    }
  }

  async maybeFlush(session) {
    if (!session) return;
    if (this.isRelaunching?.(session.key) || this.isRelaunchGuardBlocking(session.key, session)) return;
    this.hydrateSession(session);
    this.reconcile(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length || q.paused) return;
    if (session.status === 'working' || session.status === 'blocked') return;
    const head = q.items.find((x) => x.state === 'queued' && x.humanOrigin)
      || q.items.find((x) => x.state === 'queued');
    if (!head) return;
    if (q.flushing || this.injectLocks.has(session.key)) {
      this.scheduleDeferredFlush(session.key, 500);
      return;
    }
    if (session.kind !== 'shell') {
      const now = Date.now();
      const recent = q.items.find((x) => (x.state === 'injected' && now - x.injectedAt < FLUSH_COOLDOWN_MS) || x.state === 'injecting');
      if (recent) {
        const waitMs = recent.state === 'injecting' ? 600 : Math.max(150, FLUSH_COOLDOWN_MS - (now - recent.injectedAt) + 120);
        this.scheduleDeferredFlush(session.key, waitMs);
        return;
      }
    }
    this.clearFlushTimer(session.key);
    await this.withInjectLock(session.key, async () => {
      if (this.isRelaunching?.(session.key) || this.isRelaunchGuardBlocking(session.key, session)) return;
      if (q.paused || !q.items.includes(head) || head.state !== 'queued') return;
      if (session.status === 'working' || session.status === 'blocked') return;
      q.flushing = true;
      try {
        const ok = await this.inject(session, head);
        if (ok) this.broadcast();
      } catch (err) {
        log('warn', 'web.queue_flush', { session: session.name, message: err.message });
      } finally {
        q.flushing = false;
      }
    });
  }

  async enqueueOrSend(session, text, { immediate = false, council = false, humanOrigin = false, deliveryGuard = null, guard: guardOpt = null, meta = null } = {}) {
    this.hydrateSession(session);
    this.reconcile(session);
    const q = this.get(session.key);
    // Automatic/non-explicit incoming messages must NEVER clear a user STOP pause.
    const guard = deliveryGuard || guardOpt || session?.__fmuxDeliveryGuard || null;
    const item = {
      id: `q-${Date.now().toString(36)}-${q.nextSeq++}`,
      text,
      council: Boolean(council),
      humanOrigin: Boolean(humanOrigin),
      state: 'queued',
      createdAt: Date.now(),
      injectedAt: 0,
      baseSize: 0,
      transcriptPath: session.transcript || '',
      injectedWhileBusy: false,
      ...(guard ? { guard } : {}),
      ...(meta && typeof meta === 'object' ? { meta } : {}),
    };
    if (this._hasDeliveryGuard(item)) {
      const guardRes = await this.checkDeliveryGuard(session, item);
      if (!guardRes.ok) {
        this.broadcast();
        return {
          ok: false,
          dropped: true,
          reason: guardRes.reason || 'guard_rejected',
          queued: false,
          injected: false,
          item: null,
          pendingQueue: this.serialize(session),
          queuePaused: Boolean(q.paused),
        };
      }
    }
    const hasQueuedAhead = q.flushing
      || q.paused
      || q.items.some((x) => x.state === 'queued' || x.state === 'injecting')
      || (session.kind !== 'shell' && q.items.some((x) => x.state === 'injected' && Date.now() - x.injectedAt < 2500));
    const busyOrBlocked = session.status === 'working' || session.status === 'blocked';

    if (!immediate && (busyOrBlocked || hasQueuedAhead)) {
      if (item.humanOrigin) {
        const firstAutoQueuedIdx = q.items.findIndex((x) => x.state === 'queued' && !x.humanOrigin);
        if (firstAutoQueuedIdx >= 0) q.items.splice(firstAutoQueuedIdx, 0, item);
        else q.items.push(item);
      } else {
        q.items.push(item);
      }
      this.save();
      this.broadcast();
      if (!busyOrBlocked && !q.paused) this.scheduleDeferredFlush(session.key, 800);
      const pendingQueue = this.serialize(session);
      return { ok: true, queued: true, injected: false, item: pendingQueue.find((x) => x.id === item.id) || item, pendingQueue, queuePaused: Boolean(q.paused) };
    }

    if (immediate && q.paused && !humanOrigin) {
      q.items.push(item);
      this.save();
      this.broadcast();
      const pendingQueue = this.serialize(session);
      return { ok: true, queued: true, injected: false, item: pendingQueue.find((x) => x.id === item.id) || item, pendingQueue, queuePaused: true };
    }

    item.injectedWhileBusy = Boolean(immediate && session.status === 'working');
    q.items.push(item);
    let sent = false;
    try {
      sent = await this.withInjectLock(session.key, async () => {
        q.flushing = true;
        try {
          return await this.inject(session, item);
        } finally {
          q.flushing = false;
        }
      });
    } catch (err) {
      const idx = q.items.indexOf(item);
      if (idx >= 0) q.items.splice(idx, 1);
      this.save();
      throw err;
    }
    this.save();
    this.broadcast();
    const pendingQueue = this.serialize(session);
    if (!sent && item.state === 'dropped') {
      return {
        ok: false,
        dropped: true,
        queued: false,
        injected: false,
        reason: item.dropReason || 'guard_rejected',
        item: null,
        pendingQueue,
        queuePaused: Boolean(q.paused),
      };
    }
    const hook = item._hookResult || null;
    return {
      ok: true,
      queued: !sent,
      injected: sent,
      blocked: !sent && session.status === 'blocked',
      item: pendingQueue.find((x) => x.id === item.id) || item,
      pendingQueue,
      queuePaused: Boolean(q.paused),
      ...(hook?.takeover ? { humanTakeover: true } : {}),
      ...(hook?.proposition ? { proposition: hook.proposition } : {}),
    };
  }

  async applyAction(session, { action, id = '', dir = 'down', all = false }) {
    this.hydrateSession(session);
    const q = this.get(session.key);
    this.reconcile(session);

    if (action === 'remove') {
      q.opSeq = (q.opSeq || 0) + 1;
      const idx = q.items.findIndex((x) => x.id === id);
      const removed = idx >= 0 ? q.items.splice(idx, 1)[0] : null;
      if (!q.items.some((x) => x.state === 'queued' || (x.state === 'injected' && x.recoveredUnverified))
        || (removed?.humanOrigin && !q.items.some((x) => (x.state === 'queued' && x.humanOrigin) || (x.state === 'injected' && x.recoveredUnverified)))) {
        q.paused = false;
      }
      this.save();
      this.broadcast();
      return { status: 200, body: { ok: true, removed, pendingQueue: this.serialize(session), queuePaused: this.isPaused(session) } };
    }
    if (action === 'move') {
      const step = dir === 'up' ? -1 : 1;
      const idx = q.items.findIndex((x) => x.id === id && x.state === 'queued');
      if (idx >= 0) {
        let swapIdx = idx + step;
        while (swapIdx >= 0 && swapIdx < q.items.length && q.items[swapIdx].state !== 'queued') swapIdx += step;
        if (swapIdx >= 0 && swapIdx < q.items.length) {
          const tmp = q.items[idx];
          q.items[idx] = q.items[swapIdx];
          q.items[swapIdx] = tmp;
        }
      }
      this.save();
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: this.isPaused(session) } };
    }
    if (action === 'flush') {
      if (session.status === 'blocked') {
        return { status: 409, body: { error: '当前会话正在等待终端确认，请先响应确认框后再注入' } };
      }
      q.opSeq = (q.opSeq || 0) + 1;
      const flushSeq = q.opSeq;
      q.paused = false;
      let blockedErr = false;
      let droppedResult = null;
      await this.withInjectLock(session.key, async () => {
        if (session.status === 'blocked') {
          blockedErr = true;
          return;
        }
        if (q.paused || (q.opSeq || 0) !== flushSeq) return;
        const target = id
          ? q.items.find((x) => x.id === id && x.state === 'queued')
          : q.items.find((x) => x.state === 'queued');
        if (!target) return;
        target.retries = 0;
        target.enterRetries = 0;
        target.failedNote = '';
        target.injectedWhileBusy = session.status === 'working';
        q.flushing = true;
        try {
          const injected = await this.inject(session, target, { expectedOpSeq: flushSeq });
          if (!injected && target.state === 'dropped') {
            droppedResult = { reason: target.dropReason || 'guard_rejected' };
          }
        } finally { q.flushing = false; }
      });
      if (blockedErr) {
        return { status: 409, body: { error: '当前会话正在等待终端确认，请先响应确认框后再注入' } };
      }
      this.save();
      this.broadcast();
      if (droppedResult) {
        return {
          status: 200,
          body: {
            ok: false,
            dropped: true,
            queued: false,
            injected: false,
            reason: droppedResult.reason,
            pendingQueue: this.serialize(session),
            queuePaused: this.isPaused(session),
          },
        };
      }
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: this.isPaused(session) } };
    }
    if (action === 'resume') {
      q.opSeq = (q.opSeq || 0) + 1;
      q.paused = false;
      for (const item of q.items) {
        if (item.state === 'queued') {
          item.retries = 0;
          item.enterRetries = 0;
          item.failedNote = '';
        }
      }
      this.save();
      await this.maybeFlush(session);
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: false } };
    }
    if (action === 'clear') {
      q.opSeq = (q.opSeq || 0) + 1;
      q.items = all ? [] : q.items.filter((x) => x.state !== 'queued');
      q.paused = false;
      this.save();
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: false } };
    }
    return { status: 400, body: { error: `unknown queue action: ${action}` } };
  }
}
