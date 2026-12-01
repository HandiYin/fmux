import fs from 'node:fs';
import { parseAgyStatusBar } from '../agy.mjs';
import { findDialog, looksWorking } from '../screen.mjs';
import { adapters, lastTurns } from '../transcript.mjs';
import { log } from '../util.mjs';

const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const VERIFY_DELAY_MS = 4500;
const normPrompt = (s) => String(s || '')
  .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF\u2060\u00AD]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

// Matches interactive slash commands (/compact, /rename foo, /model bar) while NOT matching
// Unix file paths like `/home/ubuntu/...` or `/tmp/foo.png`.
function isSlashCommand(text) {
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?:\s|$)/.test(String(text || '').trim());
}

// Detect whether an injected prompt is visibly sitting unsubmitted inside the agent's `>` input box.
function promptVisibleInInputBox(screen, text) {
  const needle = normPrompt(text).slice(0, 20);
  if (!needle || needle.length < 3) return false;
  const tail = String(screen || '').split('\n').slice(-12);
  let collecting = false;
  const boxLines = [];
  for (const line of tail) {
    if (/^\s*[>›❯]\s+\S/.test(line)) {
      collecting = true;
      boxLines.push(line.replace(/^\s*[>›❯]\s+/, ''));
    } else if (collecting) {
      if (/^[\s─━═]*$/.test(line) || /^\s*(?:\?\s+for\s+shortcuts|esc\s+to\s+cancel)/i.test(line)) break;
      boxLines.push(line);
    }
  }
  if (!boxLines.length) return false;
  const boxNorm = normPrompt(boxLines.join(' '));
  return boxNorm.includes(needle) || (needle.length >= 10 && boxNorm.includes(needle.slice(0, 10)));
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

// Match an injected prompt against a transcript USER_INPUT segment, tolerating
// 1-2 character paste/IME/punctuation differences (e.g. 77 chars sent vs 76 recorded).
function matchPromptInSegment(needleFull, segText, fromIdx) {
  const slice = fromIdx > 0 ? segText.slice(fromIdx) : segText;
  if (!slice || !needleFull) return -1;

  const exactNeedle = needleFull.slice(0, 64);
  const exactHit = slice.indexOf(exactNeedle);
  if (exactHit >= 0) return fromIdx + exactHit + exactNeedle.length;

  if (needleFull.length >= 20) {
    const head = needleFull.slice(0, 16);
    const tail = needleFull.slice(-16);
    const headHit = slice.indexOf(head);
    if (headHit >= 0) return fromIdx + headHit + Math.min(needleFull.length, slice.length - headHit);
    const tailHit = slice.indexOf(tail);
    if (tailHit >= 0) return fromIdx + tailHit + tail.length;
    if (fromIdx === 0 && bigramDice(needleFull.slice(0, 120), slice.slice(0, 160)) >= 0.72) {
      return segText.length;
    }
  }
  return -1;
}

function readUserSegmentsSince(file, kind, minOffset) {
  const adapter = adapters[kind];
  if (!file || !adapter) return [];
  if (file.endsWith('.zstd')) {
    try {
      const turns = lastTurns(file, adapter, 512 * 1024);
      return turns.map((t, idx) => ({ endOffset: idx + 1, normText: normPrompt(t.prompt || '') })).filter((s) => s.normText);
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
      const endOffset = start + nl + 1;
      pos = nl + 1;
      if (!lineStr.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(lineStr); } catch { continue; }
      const evs = adapter(parsed) || [];
      for (const ev of evs) {
        if (ev.type === 'user' && ev.text) {
          segs.push({ endOffset, normText: normPrompt(ev.text) });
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

// Per-session FIFO candidate message queue: holds prompts while a session is busy/blocked,
// auto-dispatches on turn completion, pauses on manual STOP, and reconciles injected prompts
// against newly appended transcript bytes (or zstd turn count) with zero full-file hashing.
export class SessionQueueManager {
  constructor({ router, broadcast, verifyDelayMs = VERIFY_DELAY_MS }) {
    this.router = router;
    this.broadcast = broadcast;
    this.verifyDelayMs = verifyDelayMs;
    this.queues = new Map(); // session.key -> { items: [], paused: false, flushing: false, nextSeq: 1 }
    this.verifyTimers = new Map(); // `${sessionKey}:${itemId}` -> timer
  }

  get(key) {
    let q = this.queues.get(key);
    if (!q) {
      q = { items: [], paused: false, flushing: false, nextSeq: 1 };
      this.queues.set(key, q);
    }
    return q;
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

  delete(key) {
    this.clearVerifyTimers(key);
    this.queues.delete(key);
  }

  close() {
    for (const timer of this.verifyTimers.values()) clearTimeout(timer);
    this.verifyTimers.clear();
  }

  pauseIfQueued(key) {
    const q = this.queues.get(key);
    if (q?.items.some((x) => x.state === 'queued')) q.paused = true;
  }

  isPaused(session) {
    if (!session) return false;
    const q = this.queues.get(session.key);
    return Boolean(q?.paused && q.items.some((x) => x.state === 'queued'));
  }

  // Called when the agent finishes a turn: clear injected items that were genuinely consumed
  // (transcript grew, slash command, or shell). NEVER silently delete a real user message when
  // curSize === baseSize (that happens when optimistic `working` times out after a swallowed paste!).
  onTurnEnd(session) {
    if (!session) return false;
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return false;
    const now = Date.now();
    const hasTranscript = Boolean(session.kind !== 'shell' && session.transcript && adapters[session.kind]);
    const curSize = hasTranscript ? currentTranscriptMarker(session) : 0;
    const before = q.items.length;
    const unverifiedIds = [];
    q.items = q.items.filter((x) => {
      if (x.state !== 'injected' || now - (x.injectedAt || x.createdAt) < 800) return true;
      if (!hasTranscript || isSlashCommand(x.text) || curSize > (x.baseSize || 0)) {
        return false; // consumed cleanly
      }
      unverifiedIds.push(x.id);
      return true; // keep until verifyOrRecover checks/retries or preserves it!
    });
    for (const id of unverifiedIds) {
      this.scheduleVerify(session.key, id, 250);
    }
    if (q.items.length === before) return false;
    if (!q.items.some((x) => x.state === 'queued')) q.paused = false;
    return true;
  }

  reconcile(session) {
    if (!session) return false;
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return false;
    const injected = q.items.filter((x) => x.state === 'injected');
    if (!injected.length) return false;

    const removeIds = new Set();
    const now = Date.now();
    if (session.kind === 'shell' || !session.transcript || !adapters[session.kind]) {
      for (const item of injected) {
        if (now - (item.injectedAt || item.createdAt) >= 1200) removeIds.add(item.id);
      }
    } else {
      const curSize = currentTranscriptMarker(session);
      for (const item of injected) {
        if (curSize < (item.baseSize || 0)) item.baseSize = 0;
      }
      const minBase = Math.min(...injected.map((x) => x.baseSize || 0));
      const segs = readUserSegmentsSince(session.transcript, session.kind, minBase);
      const matchedItems = [];
      if (segs.length) {
        const segCursor = new Map();
        for (const item of injected) {
          const needle = normPrompt(item.text);
          if (!needle) { removeIds.add(item.id); continue; }
          for (let si = 0; si < segs.length; si++) {
            const seg = segs[si];
            if (seg.endOffset <= (item.baseSize || 0)) continue;
            const fromIdx = segCursor.get(si) || 0;
            const nextCursor = matchPromptInSegment(needle, seg.normText, fromIdx);
            if (nextCursor >= 0) {
              segCursor.set(si, nextCursor);
              removeIds.add(item.id);
              matchedItems.push(item);
              break;
            }
          }
        }
      }

      // FIFO progression: if a distinct later injected message already entered the transcript,
      // any earlier injected message with different text was already processed/superseded.
      for (const later of matchedItems) {
        const laterNorm = normPrompt(later.text);
        const laterAt = later.injectedAt || later.createdAt || 0;
        for (const earlier of injected) {
          if (removeIds.has(earlier.id)) continue;
          const earlierAt = earlier.injectedAt || earlier.createdAt || 0;
          if (earlierAt < laterAt && (normPrompt(earlier.text) !== laterNorm || laterAt - earlierAt >= 2000)) {
            removeIds.add(earlier.id);
          }
        }
      }

      // Fallback eviction so slash commands (/compact, /rename, etc.) or heavily rewritten prompts
      // that genuinely caused transcript growth never remain stuck forever — while NEVER silently
      // deleting a normal user message when ZERO bytes entered the transcript!
      const isIdle = session.status !== 'working' && session.status !== 'blocked';
      for (const item of injected) {
        if (removeIds.has(item.id)) continue;
        const age = now - (item.injectedAt || item.createdAt || now);
        const grew = curSize > (item.baseSize || 0);
        const slash = isSlashCommand(item.text);
        const hasNewUserSeg = segs.some((seg) => seg.endOffset > (item.baseSize || 0));
        if (isIdle && age >= 8000 && (grew || slash)) {
          removeIds.add(item.id);
        } else if (hasNewUserSeg && age >= 4000 && !injected.some((o) => o.id !== item.id && normPrompt(o.text) === normPrompt(item.text))) {
          removeIds.add(item.id);
        } else if (grew && age >= 25000) {
          removeIds.add(item.id);
        }
      }
    }

    if (!removeIds.size) return false;
    q.items = q.items.filter((x) => !removeIds.has(x.id));
    if (!q.items.some((x) => x.state === 'queued')) q.paused = false;
    return true;
  }

  serialize(session) {
    if (!session) return [];
    this.reconcile(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length) return [];
    return q.items.map((x, idx) => ({
      id: x.id,
      rank: idx + 1,
      text: x.text,
      state: x.state,
      createdAt: x.createdAt,
      injectedAt: x.injectedAt || 0,
      failedNote: x.failedNote || '',
      retries: x.retries || 0,
    }));
  }

  scheduleVerify(sessionKey, itemId, delayMs = this.verifyDelayMs) {
    if (!this.verifyDelayMs || this.verifyDelayMs <= 0) return;
    const tk = `${sessionKey}:${itemId}`;
    const prev = this.verifyTimers.get(tk);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.verifyTimers.delete(tk);
      this.verifyOrRecover(sessionKey, itemId).catch((err) => {
        log('warn', 'web.queue_verify', { key: sessionKey, message: err.message });
      });
    }, Math.max(50, delayMs));
    timer.unref?.();
    this.verifyTimers.set(tk, timer);
  }

  // Post-delivery safeguard: if a real message did not enter the transcript AND the pane is still
  // sitting idle at the prompt, press Enter (if stuck in `>`) or auto-retry delivery ONCE; if it
  // still cannot be confirmed, preserve it back in the Candidate Queue instead of swallowing it.
  async verifyOrRecover(sessionKey, itemId) {
    const session = this.router.registry?.sessions?.get?.(sessionKey);
    const q = this.queues.get(sessionKey);
    if (!session || !q || q.flushing) return;
    this.reconcile(session);
    const item = q.items.find((x) => x.id === itemId && x.state === 'injected');
    if (!item) return;
    if (session.kind === 'shell' || !session.transcript || !adapters[session.kind] || isSlashCommand(item.text)) return;

    const curSize = currentTranscriptMarker(session);
    if (curSize > (item.baseSize || 0)) return; // transcript grew -> agent received it

    let screen = '';
    try {
      if (this.router.tmux?.capture) screen = await this.router.tmux.capture(session.key);
    } catch {
      return;
    }
    if (findDialog(screen)) return;
    const statusBar = session.kind === 'agy' ? parseAgyStatusBar(screen) : null;
    const screenBusy = (session.kind === 'agy' && statusBar?.state === 'working')
      || (session.kind !== 'agy' && looksWorking(screen))
      || (session.kind === 'agy' && !statusBar && looksWorking(screen));
    if (screenBusy) return; // agent is genuinely processing, transcript just hasn't flushed yet

    // Case 1: Prompt text is visibly sitting inside the input box (`> ...`), only Enter was missed.
    if (promptVisibleInInputBox(screen, item.text) && (item.enterRetries || 0) < 1 && this.router.tmux?.sendKeys) {
      item.enterRetries = (item.enterRetries || 0) + 1;
      item.injectedAt = Date.now();
      log('warn', 'web.queue_recover_enter', { session: session.name, chars: item.text.length });
      await this.router.tmux.sendKeys(session.key, ['enter']);
      this.scheduleVerify(session.key, item.id, this.verifyDelayMs);
      return;
    }

    // Case 2: Input box is empty (paste was dropped/ignored by TUI) -> auto-retry ONCE cleanly.
    if ((item.retries || 0) < 1) {
      item.retries = (item.retries || 0) + 1;
      log('warn', 'web.queue_auto_retry', { session: session.name, chars: item.text.length, retry: item.retries });
      q.flushing = true;
      try {
        await this.inject(session, item);
      } finally {
        q.flushing = false;
      }
      this.broadcast();
      return;
    }

    // Case 3: Still unconfirmed after recovery -> preserve in Candidate Queue (NEVER silently drop!).
    item.state = 'queued';
    item.injectedAt = 0;
    item.failedNote = '未能确认送达，已保留在队列（可点 INJECT 重发或 ✎ 编辑）';
    q.paused = true;
    log('warn', 'web.queue_unverified_preserved', { session: session.name, chars: item.text.length });
    this.broadcast();
  }

  async inject(session, item) {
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
    const baseSize = currentTranscriptMarker(session);
    const prevState = item.state;
    item.state = 'injecting';
    item.failedNote = '';
    session.stoppedAt = 0;
    let sent = false;
    try {
      sent = await this.router.deliver(session, item.text);
    } catch (err) {
      item.state = prevState;
      throw err;
    }
    if (!sent) {
      item.state = prevState;
      return false;
    }
    item.state = 'injected';
    item.injectedAt = Date.now();
    item.baseSize = baseSize;
    if (session.kind !== 'shell') {
      session.sentAt = Date.now();
      this.router.registry.commit?.(session, 'working');
      if (session.transcript && adapters[session.kind] && !isSlashCommand(item.text)) {
        this.scheduleVerify(session.key, item.id, this.verifyDelayMs);
      }
    }
    const t1 = setTimeout(() => this.router.registry.poll().then(() => this.broadcast()).catch(() => {}), 800);
    const t2 = setTimeout(() => this.router.registry.poll().then(() => this.broadcast()).catch(() => {}), 2200);
    t1.unref?.();
    t2.unref?.();
    return true;
  }

  async maybeFlush(session) {
    if (!session) return;
    this.reconcile(session);
    const q = this.queues.get(session.key);
    if (!q || !q.items.length || q.paused || q.flushing) return;
    if (session.status === 'working' || session.status === 'blocked') return;
    if (session.kind !== 'shell' && q.items.some((x) => (x.state === 'injected' && Date.now() - x.injectedAt < 4000) || x.state === 'injecting')) return;
    const head = q.items.find((x) => x.state === 'queued');
    if (!head) return;
    q.flushing = true;
    try {
      const ok = await this.inject(session, head);
      if (ok) this.broadcast();
    } catch (err) {
      log('warn', 'web.queue_flush', { session: session.name, message: err.message });
    } finally {
      q.flushing = false;
    }
  }

  async enqueueOrSend(session, text, { immediate = false } = {}) {
    this.reconcile(session);
    const q = this.get(session.key);
    q.paused = false;
    const item = {
      id: `q-${Date.now().toString(36)}-${q.nextSeq++}`,
      text,
      state: 'queued',
      createdAt: Date.now(),
      injectedAt: 0,
      baseSize: 0,
    };
    const hasQueuedAhead = q.flushing
      || q.items.some((x) => x.state === 'queued' || x.state === 'injecting')
      || (session.kind !== 'shell' && q.items.some((x) => x.state === 'injected' && Date.now() - x.injectedAt < 2500));
    const busyOrBlocked = session.status === 'working' || session.status === 'blocked';

    if (!immediate && (busyOrBlocked || hasQueuedAhead)) {
      q.items.push(item);
      this.broadcast();
      const pendingQueue = this.serialize(session);
      return { ok: true, queued: true, injected: false, item: pendingQueue.find((x) => x.id === item.id) || item, pendingQueue, queuePaused: false };
    }

    q.items.push(item);
    q.flushing = true;
    let sent = false;
    try {
      sent = await this.inject(session, item);
    } catch (err) {
      const idx = q.items.indexOf(item);
      if (idx >= 0) q.items.splice(idx, 1);
      throw err;
    } finally {
      q.flushing = false;
    }
    this.broadcast();
    const pendingQueue = this.serialize(session);
    return {
      ok: true,
      queued: !sent,
      injected: sent,
      blocked: !sent && session.status === 'blocked',
      item: pendingQueue.find((x) => x.id === item.id) || item,
      pendingQueue,
      queuePaused: false,
    };
  }

  async applyAction(session, { action, id = '', dir = 'down', all = false }) {
    const q = this.get(session.key);
    this.reconcile(session);

    if (action === 'remove') {
      const idx = q.items.findIndex((x) => x.id === id);
      const removed = idx >= 0 ? q.items.splice(idx, 1)[0] : null;
      if (!q.items.some((x) => x.state === 'queued')) q.paused = false;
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
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: this.isPaused(session) } };
    }
    if (action === 'flush') {
      if (session.status === 'blocked') {
        return { status: 409, body: { error: '当前会话正在等待终端确认，请先响应确认框后再注入' } };
      }
      q.paused = false;
      if (!q.flushing) {
        const target = id
          ? q.items.find((x) => x.id === id && x.state === 'queued')
          : q.items.find((x) => x.state === 'queued');
        if (target) {
          target.retries = 0;
          target.enterRetries = 0;
          target.failedNote = '';
          q.flushing = true;
          try { await this.inject(session, target); }
          finally { q.flushing = false; }
        }
      }
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: this.isPaused(session) } };
    }
    if (action === 'resume') {
      q.paused = false;
      for (const item of q.items) {
        if (item.state === 'queued') {
          item.retries = 0;
          item.enterRetries = 0;
          item.failedNote = '';
        }
      }
      await this.maybeFlush(session);
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: false } };
    }
    if (action === 'clear') {
      q.items = all ? [] : q.items.filter((x) => x.state !== 'queued');
      q.paused = false;
      this.broadcast();
      return { status: 200, body: { ok: true, pendingQueue: this.serialize(session), queuePaused: false } };
    }
    return { status: 400, body: { error: `unknown queue action: ${action}` } };
  }
}
