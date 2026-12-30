import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyPresenceConversationId, createAgyAdapter, hasAgyActiveDb, inferEffortFromModel, parseAgyStatusBar, readAgyConversationTitle } from './agy.mjs';
import { applyTaskEvent, convIdFromTranscript, runningTasks, seedTasksFromTranscript, taskNote } from './agy-tasks.mjs';
import { formatCodexModelDisplay, parseCodexArgs, parseCodexBackgroundCount, parseCodexStatusBar, readCodexDefaults } from './codex.mjs';
import { CodexBindingStore } from './codex-bindings.mjs';
import { parseJsonLinesWithOffsets, readTailSliceWithMeta } from './jsonl.mjs';
import { pick } from './match.mjs';
import { findAgent, procArgs, snapshot } from './procs.mjs';
import { findDialog, looksWorking } from './screen.mjs';
import { HUB_SESSION } from './service.mjs';
import * as realTmux from './tmux.mjs';
import { Tail, adapters, lastExchange, lastTurns, locateTranscript, locateTranscriptDetail, readClaudeMeta } from './transcript.mjs';
import { log } from './util.mjs';
import { sessionFilter } from './session-filter.mjs';

const SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash', 'pwsh', 'powershell', 'cmd', 'nu']);
// psmux keeps a spare server under this name to start sessions fast. It is not a session of the user.
const INTERNAL_SESSION = /^__warm/;
const CLAUDE_STATUS = { busy: 'working', idle: 'idle', shell: 'idle', waiting: 'blocked' };
const MAX_TURN_TEXTS = 60;
const MAX_TURN_TOOL_CALLS = 64;

function cleanTitle(title, sessionName) {
  const t = String(title || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  return !t || t === os.hostname() || t === sessionName ? '' : t;
}

function newTurn(session) {
  return { startedAt: Date.now(), texts: [], tools: 0, toolCalls: [], lastTool: null, prompt: session.lastPrompt || null, inProgress: false, ended: false };
}

function paneNum(paneId) {
  const m = String(paneId || '').match(/^%(\d+)$/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

export function derivePaneInstanceId(pane, fallbackCreatedAt = 0) {
  if (!pane || typeof pane !== 'object') return '';
  const explicit = String(pane.paneInstanceId || '').trim();
  if (explicit) return explicit;
  const paneId = String(pane.paneId || pane.key || '').trim();
  const sessionCreated = Number(pane.sessionCreated || 0);
  const panePid = Number(pane.panePid || 0);
  if (paneId && (sessionCreated > 0 || panePid > 0)) {
    return `${paneId}:${sessionCreated}:${panePid}`;
  }
  const createdAt = Number(pane.createdAt || fallbackCreatedAt || 0);
  if (paneId && createdAt > 0) {
    return `${paneId}:at:${createdAt}`;
  }
  return '';
}

export function extractActiveSubagents(session) {
  if (!session?.tasks || typeof session.tasks.values !== 'function') return [];
  const out = [];
  for (const t of session.tasks.values()) {
    if (!t || t.status !== 'running' || t.kind !== 'subagent') continue;
    out.push({
      id: t.id,
      typeName: t.subagentType || '',
      role: t.subagentRole || '',
      model: t.subagentModel || '',
      startedAt: t.startedAt || 0,
    });
  }
  out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  return out;
}

function syncSubagentMetrics(s) {
  const activeSubagents = extractActiveSubagents(s);
  s.activeSubagents = activeSubagents;
  s.activeSubagentCount = activeSubagents.length;
  return activeSubagents;
}

function findCodexOffsetForBoundary(file, boundaryMs, maxBytes = 2 * 1024 * 1024) {
  if (!file || !boundaryMs) return null;
  const meta = readTailSliceWithMeta(file, maxBytes);
  if (!meta || !meta.bodyBuf?.length) return null;
  const entries = parseJsonLinesWithOffsets(meta.bodyBuf, meta.baseByteOffset);
  const threshold = boundaryMs - 2000;
  for (const { raw, byteOffset } of entries) {
    const rawTs = raw?.ts ?? raw?.timestamp ?? raw?.created_at ?? raw?.createdAt ?? null;
    const ms = typeof rawTs === 'number' ? rawTs : (rawTs ? Date.parse(String(rawTs)) : NaN);
    if (Number.isFinite(ms) && ms >= threshold) {
      return byteOffset;
    }
  }
  return null;
}

function codexUuidFromFile(file) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(String(file || ''));
  return m ? m[1].toLowerCase() : '';
}

function applyModelEvent(s, ev) {
  const rawModel = String(ev?.model || '').trim();
  const rawEffort = String(ev?.effort || '').trim().toLowerCase();
  if (s.kind === 'codex') {
    if (rawModel) {
      const sameFamily = s.modelFamily && s.modelFamily.toLowerCase() === rawModel.toLowerCase();
      s.modelFamily = rawModel;
      if (rawEffort) s.effort = rawEffort;
      else if (!sameFamily && !s.effort) s.effort = inferEffortFromModel(rawModel);
      s.model = formatCodexModelDisplay(s.modelFamily, s.effort);
    } else if (rawEffort) {
      s.effort = rawEffort;
      if (s.modelFamily) s.model = formatCodexModelDisplay(s.modelFamily, s.effort);
    }
    return;
  }
  if (rawModel) s.model = rawModel;
  if (rawEffort) s.effort = rawEffort;
}

// Watches every tmux pane and emits:
//   added(session) / removed(session)
//   status(session, previous)      status changed (debounced)
//   output(session, events)        new transcript events
//   blocked(session)               a dialog is waiting for a choice
//   turn_end(session, turn)        the agent handed control back
//   changed()                      something the dashboard shows is different
export class Registry extends EventEmitter {
  // `probe` is how the registry looks at processes and transcripts; tests replace it.
  // `store` keeps the last confirmed Codex transcript per pane across hub restarts.
  constructor({ tmux = realTmux, intervalMs = 2000, minHoldMs = null, now = Date.now, hide = [], include = [], exclude = [], probe = {}, store = null } = {}) {
    super();
    this.tmux = tmux;
    this.probe = { snapshot, findAgent, readClaudeMeta, locateTranscript, locateTranscriptDetail, hasAgyActiveDb, agyPresenceConversationId, procArgs, readCodexDefaults, ...probe };
    this.intervalMs = intervalMs;
    this.minHoldMs = (typeof minHoldMs === 'number' && Number.isFinite(minHoldMs) && minHoldMs >= 0) ? minHoldMs : null;
    this.now = typeof now === 'function' ? now : Date.now;
    this.hide = new Set([...hide, HUB_SESSION]);
    this.allows = sessionFilter({ include, exclude, hide: [...this.hide] });
    this.codexBindings = new CodexBindingStore(store);
    this.store = store;
    const savedIds = store?.get?.('unitIds') || {};
    this.unitIds = new Map(Object.entries(savedIds).map(([k, v]) => [k, Number(v)]).filter(([, v]) => Number.isFinite(v) && v > 0));
    this.nextUnitId = Math.max(0, ...this.unitIds.values()) + 1;
    this.sessions = new Map();
    this.localActiveAt = 0;
    this.polls = 0;
    this.signature = '';
    this.timer = null;
  }

  start() {
    if (this.timer && this.timer !== false) return;
    const token = {};
    this._startToken = token;
    const tick = async () => {
      if (this._startToken !== token || this.timer === false) return;
      try {
        await this.poll();
      } catch (err) {
        log('error', 'registry.poll', { message: err.message });
      }
      if (this._startToken === token && this.timer !== false) this.timer = setTimeout(tick, this.intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    this._startToken = null;
    clearTimeout(this.timer);
    this.timer = false;
  }

  list() {
    return [...this.sessions.values()].sort((a, b) =>
      a.tmuxSession.localeCompare(b.tmuxSession) || a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex);
  }

  // Creation-order list for WebMUX: ordered by compact sequential unitId / tmux paneId so sessions
  // never float up when tasks start or finish, while killing middle sessions compacts IDs forward (1..N).
  listStable() {
    return [...this.sessions.values()].sort((a, b) =>
      (a.unitId || Number.MAX_SAFE_INTEGER) - (b.unitId || Number.MAX_SAFE_INTEGER) || paneNum(a.key) - paneNum(b.key));
  }

  markStopped(s) {
    if (!s) return;
    s.stoppedAt = Date.now();
    s.sentAt = 0;
    s.turn = null;
    s.lastActivityAt = 0;
    s.pending = null;
    s.pendingAt = 0;
    if (s.status === 'working') {
      const next = Math.max(runningTasks(s).length, s.footerTaskCount || 0) > 0 ? 'background' : 'idle';
      this.commit(s, next, { emitTurnEnd: false });
      this.emit('changed');
    }
  }

  // A dashboard number, a pane id, or a loose name: part of the tmux name, of the agent's
  // title, of the directory, or the kind of agent. Returns { match, candidates }.
  lookup(ref) {
    const text = String(ref ?? '').trim();
    const list = this.list();
    if (!text) return { match: null, candidates: [] };
    if (/^\d+$/.test(text)) return { match: list[Number(text) - 1] || null, candidates: [] };
    const exact = list.filter((s) => s.key === text || s.paneId === text || s.name === text);
    if (exact.length === 1) return { match: exact[0], candidates: [] };
    if (exact.length > 1) return { match: null, candidates: exact };
    return pick(text, list, (s) => [[s.name, 1], [s.title, 0.9], [path.basename(s.cwd || ''), 0.5], [s.kind, 0.4]]);
  }

  resolve(ref) {
    return this.lookup(ref).match;
  }

  // Polls never overlap: a caller that needs fresh state right now queues behind the running one.
  poll() {
    this.chain = (this.chain || Promise.resolve()).catch(() => {}).then(() => this.pollOnce());
    return this.chain;
  }

  async pollOnce() {
    this.polls++;
    const panes = await this.tmux.listPanes();
    this.localActiveAt = await this.tmux.lastClientActivity();
    const snap = await this.probe.snapshot();
    const seen = new Set();
    const visible = panes
      .filter((p) => this.allows(p.sessionName) && !INTERNAL_SESSION.test(p.sessionName))
      .sort((a, b) => {
        const ua = this.unitIds.get(a.paneId) ?? Number.MAX_SAFE_INTEGER;
        const ub = this.unitIds.get(b.paneId) ?? Number.MAX_SAFE_INTEGER;
        return ua - ub || paneNum(a.paneId) - paneNum(b.paneId);
      });
    // Compact unitIds sequentially (1..N) in current top-to-bottom order so killing middle sessions
    // shifts remaining numbers forward cleanly without leaving gaps.
    const nextUnitIds = new Map();
    visible.forEach((pane, idx) => nextUnitIds.set(pane.paneId, idx + 1));
    let idsChanged = nextUnitIds.size !== this.unitIds.size;
    if (!idsChanged) {
      for (const [k, v] of nextUnitIds) {
        if (this.unitIds.get(k) !== v) {
          idsChanged = true;
          break;
        }
      }
    }
    this.unitIds = nextUnitIds;
    this.nextUnitId = visible.length + 1;
    if (idsChanged && this.store?.set) {
      this.store.set('unitIds', Object.fromEntries(this.unitIds.entries()));
    }
    const toRefresh = [];
    for (const pane of visible) {
      seen.add(pane.paneId);
      let session = this.sessions.get(pane.paneId);
      const incomingInstanceId = derivePaneInstanceId(pane);
      if (session && incomingInstanceId && session.paneInstanceId && session.paneInstanceId !== incomingInstanceId) {
        this.codexBindings.forget(session);
        this.sessions.delete(pane.paneId);
        this.emit('removed', session);
        session = null;
      }
      const isNew = !session;
      if (isNew) {
        const now = Date.now();
        session = {
          key: pane.paneId, unitId: this.unitIds.get(pane.paneId),
          panePid: Number(pane.panePid || 0),
          sessionCreated: Number(pane.sessionCreated || 0),
          paneInstanceId: incomingInstanceId || derivePaneInstanceId(pane, now),
          kind: null, agentPid: null, status: null, statusSince: now,
          note: '', dialog: null, lastText: '', lastPrompt: '', turn: null, transcript: null,
          tail: null, pending: null, pendingAt: 0, bindingLostAt: 0, agentSeenAt: 0, firstSeenAt: now,
          stoppedAt: 0, sentAt: 0, model: '', modelFamily: '', effort: '', tasks: new Map(),
          activeSubagentCount: 0, activeSubagents: [],
        };
        this.sessions.set(pane.paneId, session);
      } else {
        session.unitId = this.unitIds.get(pane.paneId) || session.unitId;
        if (incomingInstanceId && !session.paneInstanceId) session.paneInstanceId = incomingInstanceId;
      }
      toRefresh.push({ session, pane, isNew });
    }
    // Bounded parallel refresh (concurrency 6) so 20+ panes don't stall pollOnce sequentially.
    const CONCURRENCY = 6;
    for (let i = 0; i < toRefresh.length; i += CONCURRENCY) {
      const batch = toRefresh.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async ({ session, pane, isNew }) => {
        try {
          await this.refresh(session, pane, snap, isNew);
        } catch (err) {
          log('warn', 'registry.refresh', { session: session.name, message: err.message });
        }
        if (isNew) this.emit('added', session);
      }));
    }
    for (const [key, session] of this.sessions) {
      if (seen.has(key)) continue;
      this.codexBindings.forget(session);
      this.sessions.delete(key);
      this.emit('removed', session);
    }
    const signature = this.list().map((s) => [s.key, s.unitId, s.name, s.kind, s.status, s.model, s.effort, s.note, s.title, s.lastText.slice(0, 80), Math.max(runningTasks(s).length, s.footerTaskCount || 0), s.tasks.size, s.activeSubagentCount || 0].join('\u0001')).join('\u0002');
    if (signature !== this.signature) {
      this.signature = signature;
      this.emit('changed');
    }
  }

  async refresh(s, pane, snap, isNew) {
    s.tmuxSession = pane.sessionName;
    s.windowIndex = pane.windowIndex;
    s.paneIndex = pane.paneIndex;
    s.panePid = Number(pane.panePid || s.panePid || 0);
    s.sessionCreated = Number(pane.sessionCreated || s.sessionCreated || 0);
    if (!s.paneInstanceId) {
      s.paneInstanceId = derivePaneInstanceId(pane, s.firstSeenAt || 0);
    }
    s.name = pane.single ? pane.sessionName : `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`;
    s.cwd = pane.cwd;
    s.fgCommand = pane.command;
    s.activityAt = pane.activityAt;
    s.title = cleanTitle(pane.title, pane.sessionName);
    s.paneTitle = pane.title;
    s.hubLogicalId = pane.hubLogicalId ?? null;
    s.logicalId = pane.logicalId;
    s.clients = pane.clients;
    s.single = pane.single;

    const agent = await this.probe.findAgent(snap, pane.panePid, pane.tty);
    const kind = agent?.kind || 'shell';
    if (kind !== s.kind || (agent?.pid ?? null) !== s.agentPid) {
      // Drain any unread complete events from the old instance BEFORE clearing its tail/transcript,
      // and freeze/publish its pending turn snapshot so the final sentence is never lost or mixed.
      const exitedMidTurnToShell = !isNew && kind === 'shell' && (s.status === 'working' || s.status === 'blocked');
      if (!isNew && s.tail && !s.bindingPaused) {
        let drainEvents = [];
        try { drainEvents = s.tail.read() || []; } catch {}
        const sawDrainEnd = drainEvents.length ? this.applyTranscriptEvents(s, drainEvents) : false;
        if (s.turn && (sawDrainEnd || s.turn.ended || exitedMidTurnToShell || s.turn.texts?.length || s.turn.tools > 0 || s.turn.inProgress || s.turn.worked)) {
          this.endTurn(s);
          if (exitedMidTurnToShell) s._skipCommitTurnEnd = true;
        }
      } else if (!isNew && s.turn && (exitedMidTurnToShell || s.turn.ended || s.turn.texts?.length || s.turn.tools > 0)) {
        this.endTurn(s);
        if (exitedMidTurnToShell) s._skipCommitTurnEnd = true;
      }
      // A new session object may be the same pane after a hub restart: keep the saved
      // transcript long enough for codexBindings.restore() below to use it.
      if (!isNew) this.codexBindings.forget(s);
      s.kind = kind;
      s.agentPid = agent?.pid ?? null;
      s.agentSeenAt = isNew ? 0 : this.now();
      s.transcript = null;
      s.tail = null;
      s.contextUsage = null;
      s.bindingLostAt = 0;
      s.bindingPaused = false;
      s.bindingPausedReason = '';
      s.bindingPendingLockId = null;
      s.bindingPausedAt = 0;
      s.dialog = null;
      s.model = '';
      s.modelFamily = '';
      s.effort = '';
      s.tasks = new Map();
      s.activeSubagentCount = 0;
      s.activeSubagents = [];
      s.turn = null;
      s.lastActivityAt = 0;
      s.sentAt = 0;
      s.stoppedAt = 0;
      // Preserve old final sentence when exiting to shell; clear when replacing with a new agent.
      if (!isNew && kind !== 'shell') s.lastText = '';
    }
    const meta = kind === 'claude' ? this.probe.readClaudeMeta(s.agentPid) : null;
    s.conversationId = meta?.sessionId || null;
    s.hasChildren = Boolean((snap.children.get(agent?.pid) || []).length);

    await this.followTranscript(s, kind, meta);
    if (kind === 'agy' && s.transcript) {
      const agyTitle = readAgyConversationTitle(convIdFromTranscript(s.transcript));
      if (agyTitle) s.title = agyTitle;
    }
    const events = (s.tail && !s.bindingPaused) ? s.tail.read() : [];
    const sawTurnEnd = this.applyTranscriptEvents(s, events);

    const detected = await this.detectStatus(pane, snap, kind, meta);
    let { status, note } = detected;
    const { dialog, footer, statusBar, codexBar } = detected;
    const codexBgCount = kind === 'codex'
      ? (typeof codexBar?.backgroundCount === 'number' ? codexBar.backgroundCount : 0)
      : 0;
    const agyHasFooterCount = kind === 'agy' && (typeof statusBar?.taskCount === 'number' || typeof statusBar?.subagentCount === 'number');
    const agyFooterBgCount = agyHasFooterCount
      ? ((typeof statusBar?.taskCount === 'number' ? statusBar.taskCount : 0) + (typeof statusBar?.subagentCount === 'number' ? statusBar.subagentCount : 0))
      : null;
    s.footerTaskCount = kind === 'agy'
      ? agyFooterBgCount
      : (kind === 'codex' ? (codexBgCount > 0 ? codexBgCount : null) : null);
    if (footer) {
      s.modelFamily = footer.family;
      s.effort = footer.effort;
      s.model = footer.display;
    } else if (kind === 'codex' && !s.model && !s.modelFamily) {
      const cmdline = s.agentPid && this.probe.procArgs ? await this.probe.procArgs(s.agentPid).catch(() => '') : '';
      const fromArgs = parseCodexArgs(cmdline);
      const defaults = this.probe.readCodexDefaults ? this.probe.readCodexDefaults() : readCodexDefaults();
      const family = fromArgs.model || defaults?.model || '';
      const effort = fromArgs.effort || defaults?.effort || '';
      if (family) {
        s.modelFamily = family;
        s.effort = effort;
        s.model = formatCodexModelDisplay(family, effort);
      } else if (effort) {
        s.effort = effort;
      }
    } else if (s.model && !s.effort) {
      s.effort = inferEffortFromModel(s.model);
    }
    // Reconcile ghost running tasks independently by kind when agy's authoritative footer confirms 0 active tasks/subagents.
    if (kind === 'agy' && s.tasks?.size) {
      const zeroTasks = statusBar?.taskCount === 0;
      const zeroSubagents = statusBar?.subagentCount === 0;
      if (zeroTasks || zeroSubagents) {
        const now = Date.now();
        let reconciled = false;
        for (const t of s.tasks.values()) {
          if (t.status !== 'running' || now - (t.lastTickAt || t.startedAt || 0) < 12000) continue;
          const isSubagent = t.kind === 'subagent';
          if ((isSubagent && zeroSubagents) || (!isSubagent && zeroTasks)) {
            t.status = 'done';
            t.endedAt = now;
            if (!t.summary) t.summary = isSubagent ? '后台子代理已结束' : '后台任务已结束';
            reconciled = true;
          }
        }
        if (reconciled) {
          syncSubagentMetrics(s);
          this.safeEmit('task_update', s, { type: 'task_reconcile' });
        }
      }
    }
    // 1) Startup grace right after WebMUX/router delivers a prompt (prevents READY->RUNNING->READY dip).
    const activeSinceStop = !s.stoppedAt || (s.lastActivityAt && s.lastActivityAt > s.stoppedAt + 3000);
    const recentSend = s.sentAt && (!s.stoppedAt || s.sentAt > s.stoppedAt) && Date.now() - s.sentAt < 5000;
    if (status === 'idle' && !sawTurnEnd && recentSend) {
      status = 'working';
    }
    const agyFooterReady = kind === 'agy' && statusBar?.state === 'ready';
    const turnInFlight = Boolean(s.turn && !s.turn.ended && (s.turn.inProgress || s.turn.tools > 0 || s.turn.thinking));
    // 2) For `agy`, an open `conversations/<uuid>.db` FD bridges transient TUI redraws ONLY while a turn
    //    is genuinely in flight with recent incremental activity (finite 120s TTL) AND the live footer
    //    does NOT explicitly show `? for shortcuts` (`!agyFooterReady`).
    //    `agy` keeps `.db` open after turns end, so a lingering FD must NEVER trap READY/ASYNC in RUNNING!
    const nowMs = this.now();
    const maxDbBridgeMs = 120000;
    const lastEvidenceAt = s.lastActivityAt || s.turn?.startedAt || 0;
    const hasRecentDbEvidence = lastEvidenceAt > 0 && (nowMs - lastEvidenceAt) < maxDbBridgeMs;
    if (status === 'idle' && kind === 'agy' && !agyFooterReady && s.agentPid && !sawTurnEnd && turnInFlight && hasRecentDbEvidence && activeSinceStop && (!s.stoppedAt || nowMs - s.stoppedAt > 4000)) {
      if (await this.probe.hasAgyActiveDb?.(s.agentPid)) {
        status = 'working';
        if (!note && s.turn?.lastTool) note = s.turn.lastTool;
      }
    }
    // 3) Transcript-activity bridge: hold `working` across multi-step tool calls & long reasoning (up to 120s,
    //    or 5s if agy's footer already returned to `? for shortcuts` after an aborted/errored turn)
    //    until `turn_end` arrives, unless an explicit status file (`claude` idle) or `markStopped` says otherwise.
    const claudeExplicitIdle = kind === 'claude' && meta?.status === 'idle';
    const maxBridgeMs = agyFooterReady ? 5000 : 120000;
    if (status === 'idle' && !claudeExplicitIdle && !sawTurnEnd && turnInFlight && s.lastActivityAt && activeSinceStop && nowMs - s.lastActivityAt < maxBridgeMs) {
      status = 'working';
      if (!note && s.turn.lastTool) note = s.turn.lastTool;
    }
    const bgRunning = runningTasks(s);
    const bgCount = Math.max(bgRunning.length, s.footerTaskCount || 0);
    const fallbackBgNote = () => {
      if (kind === 'codex' && codexBgCount > 0) return `后台终端 ${codexBgCount} 个`;
      if (kind === 'agy' && statusBar?.subagentCount > 0 && !(statusBar?.taskCount > 0)) {
        return `后台子代理 ${statusBar.subagentCount} 个`;
      }
      return `后台任务 ${bgCount} 个`;
    };
    if (status === 'idle' && bgCount > 0) {
      status = 'background';
      note = taskNote(s) || fallbackBgNote();
    } else if (bgCount > 0 && !note) {
      note = taskNote(s) || fallbackBgNote();
    }
    s.note = note || (kind === 'codex' && !s.transcript ? '未定位到回复记录，请用 /rename 设置唯一会话名；可点「终端」查看回复。' : '');
    s.dialog = dialog;

    const minHoldMs = this.minHoldMs !== null ? this.minHoldMs : (this.timer ? 1500 : 0);
    if (status === s.status) {
      s.pending = null;
      s.pendingAt = 0;
    } else if (
      isNew
      || s.status === null
      || status === 'working'
      || (s.pending === status && nowMs - (s.pendingAt || 0) >= minHoldMs)
    ) {
      // Going to "working" shows at once; leaving it must hold for two polls (and >=1.5s on live daemon),
      // so a brief TUI redraw or gap between tool calls never flip-flops READY <-> RUNNING.
      this.commit(s, status, { silent: isNew, since: isNew ? Number(meta?.statusUpdatedAt) || 0 : 0 });
    } else if (s.pending !== status) {
      s.pending = status;
      s.pendingAt = nowMs;
    }

    // A reply that started and finished between two polls never showed as "working".
    if (s.turn && (s.status === 'idle' || s.status === 'background') && !s.pending) {
      s.turn.quietPolls = events.length ? 0 : (s.turn.quietPolls || 0) + 1;
      if (sawTurnEnd || s.turn.ended || s.turn.quietPolls >= 2) this.endTurn(s);
    }
    this.codexBindings.checkpoint(s);
  }

  safeEmit(event, ...args) {
    const listeners = this.listeners(event);
    for (const fn of listeners) {
      try {
        const res = fn(...args);
        if (res && typeof res.then === 'function') {
          res.catch((err) => {
            log('warn', 'registry.listener_async_error', { event, message: err?.message || String(err) });
          });
        }
      } catch (err) {
        log('warn', 'registry.listener_error', { event, message: err?.message || String(err) });
      }
    }
  }

  applyTranscriptEvents(s, events) {
    let sawTurnEnd = false;
    const endedTurns = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'user') {
        sawTurnEnd = false;
        if (s.turn && s.turn.ended) {
          endedTurns.push(s.turn);
          s.turn = null;
        }
        s.lastPrompt = ev.text;
        s.lastTurnText = '';
        s.stoppedAt = 0;
        if (!s.turn) s.turn = newTurn(s);
        s.turn.prompt = ev.text;
        s.turn.texts = [];
        s.turn.finalText = '';
        s.turn.inProgress = true;
        s.turn.ended = false;
        s.lastActivityAt = Date.now();
        continue;
      }
      if (ev.type === 'model') {
        applyModelEvent(s, ev);
        continue;
      }
      if (ev.type === 'task_start' || ev.type === 'task_tick' || ev.type === 'task_stopping' || ev.type === 'task_kill_failed' || ev.type === 'task_end' || ev.type === 'tasks_reset') {
        const normalizedEv = (ev.taskId || !ev.id)
          ? ev
          : { ...ev, taskId: ev.id, ...(ev.label && !ev.description ? { description: ev.label } : {}) };
        const ownerId = s.kind === 'agy' ? convIdFromTranscript(s.transcript) : '';
        if (applyTaskEvent(s.tasks, normalizedEv, { ownerId })) {
          if (normalizedEv.type === 'task_start' && normalizedEv.kind === 'subagent') {
            const task = s.tasks.get(normalizedEv.taskId);
            if (task) {
              if (normalizedEv.subagentType) task.subagentType = normalizedEv.subagentType;
              if (normalizedEv.subagentRole) task.subagentRole = normalizedEv.subagentRole;
              if (normalizedEv.subagentModel) task.subagentModel = normalizedEv.subagentModel;
              if (normalizedEv.promptPreview) task.promptPreview = normalizedEv.promptPreview;
            }
          }
          syncSubagentMetrics(s);
          this.safeEmit('task_update', s, normalizedEv);
        }
        continue;
      }
      if (ev.type === 'usage') {
        let fileSizeAtRead = 0;
        if (s.transcript) {
          try { fileSizeAtRead = fs.statSync(s.transcript).size; } catch {}
        }
        // Monotonic overwrite with the latest single usage sample so native compaction drops pressure immediately.
        s.contextUsage = {
          engine: ev.engine || s.kind || '',
          model: ev.model || s.model || '',
          contextTokens: Number(ev.contextTokens) || 0,
          modelContextWindow: Number(ev.modelContextWindow) || 0,
          transcriptPath: s.transcript || '',
          fileSizeAtRead,
          updatedAt: Date.now(),
        };
        continue;
      }
      if (ev.type === 'turn_end') {
        sawTurnEnd = true;
        if (s.turn) {
          s.turn.inProgress = false;
          s.turn.ended = true;
          s.turn.endedAt = Date.now();
          s.turn.finalText = s.turn.texts.length ? s.turn.texts[s.turn.texts.length - 1] : '';
        }
        s.sentAt = 0;
        s.lastActivityAt = 0;
        continue;
      }
      sawTurnEnd = false;
      if (s.turn && s.turn.ended) {
        endedTurns.push(s.turn);
        s.turn = null;
      }
      if (!s.turn) s.turn = newTurn(s);
      s.turn.inProgress = true;
      s.turn.ended = false;
      s.lastActivityAt = Date.now();
      if (ev.type === 'text') {
        if (ev.fallback && s.turn.texts.length > 0) continue;
        s.lastText = ev.text;
        s.lastTurnText = ev.text;
        s.turn.texts.push(ev.text);
        if (s.turn.texts.length > MAX_TURN_TEXTS) s.turn.texts.shift();
      } else if (ev.type === 'thinking') {
        s.turn.thinking = true;
      } else if (ev.type === 'tool') {
        s.turn.tools++;
        if (!Array.isArray(s.turn.toolCalls)) s.turn.toolCalls = [];
        s.turn.toolCalls.push({ name: ev.name || 'tool', summary: ev.summary || '' });
        if (s.turn.toolCalls.length > MAX_TURN_TOOL_CALLS) s.turn.toolCalls.shift();
        s.turn.lastTool = ev.summary ? `${ev.name} · ${ev.summary}` : ev.name;
      }
    }
    if (events.length) this.safeEmit('output', s, events);
    for (const finished of endedTurns) {
      this.safeEmit('turn_end', s, finished);
    }
    return sawTurnEnd;
  }

  async detectStatus(pane, snap, kind, meta) {
    if (kind === 'shell') {
      // A shell with a child is running something, even when tmux still reports the shell (a script).
      const child = (snap.children.get(pane.panePid) || [])[0];
      const note = SHELLS.has(pane.command.replace(/\.exe$/i, '').toLowerCase()) ? (child ? snap.procs.get(child)?.comm || '' : '') : pane.command;
      return { status: 'shell', note, dialog: null };
    }
    if (kind === 'claude' && CLAUDE_STATUS[meta?.status]) {
      let status = CLAUDE_STATUS[meta.status];
      let note = meta.status === 'shell' ? '后台命令运行中' : '';
      let dialog = null;
      if (status !== 'working') {
        // The status file does not cover every dialog (the folder trust prompt comes before it exists).
        dialog = findDialog(await this.tmux.capture(pane.paneId));
        if (dialog) status = 'blocked';
        if (status === 'blocked') note = meta.waitingFor || '';
      }
      return { status, note, dialog };
    }
    const screen = await this.tmux.capture(pane.paneId);
    // Strip native in-pane `/btw` side-card rows (`┃ ...`) so side questions never distort primary status.
    const mainScreen = kind === 'agy' ? screen.replace(/^[ \t]*┃[^\n]*(?:\n|$)/gm, '') : screen;
    const dialog = findDialog(mainScreen);
    const statusBar = kind === 'agy' ? parseAgyStatusBar(mainScreen) : null;
    const rawCodexBar = kind === 'codex' ? parseCodexStatusBar(screen) : null;
    const codexBgCount = kind === 'codex' ? parseCodexBackgroundCount(screen) : 0;
    const codexBar = kind === 'codex'
      ? (rawCodexBar
        ? { ...rawCodexBar, state: rawCodexBar.state ?? null, backgroundCount: codexBgCount }
        : { state: null, backgroundCount: codexBgCount })
      : null;
    const footer = statusBar?.family
      ? { family: statusBar.family, effort: statusBar.effort, display: statusBar.display }
      : (codexBar?.family ? { family: codexBar.family, effort: codexBar.effort, display: codexBar.display } : null);
    let status;
    if (dialog) status = 'blocked';
    else if (kind === 'agy' && statusBar?.state === 'working') status = 'working';
    else if (kind === 'agy' && statusBar?.state === 'ready') status = 'idle';
    else if (kind === 'codex' && codexBar?.state === 'working') status = 'working';
    else if (kind === 'codex' && codexBar?.state === 'ready') status = 'idle';
    else status = looksWorking(mainScreen) ? 'working' : 'idle';
    return { status, note: '', dialog, footer, statusBar: kind === 'codex' ? codexBar : statusBar, codexBar };
  }

  async followTranscript(s, kind, meta) {
    if (kind === 'shell') return;
    // Recheck Claude/Codex/agy/dsh identity every poll (agy/dsh can switch conversations inside one TUI).
    const every = kind === 'claude' || kind === 'codex' || kind === 'agy' || kind === 'dsh' ? 1 : s.transcript ? 15 : 3;
    if (this.polls % every !== 0) return;
    let file = null;
    let detail = null;
    if (kind === 'codex' && typeof this.probe.locateTranscriptDetail === 'function') {
      // Only use locateTranscriptDetail if caller didn't override locateTranscript without overriding locateTranscriptDetail.
      const usingCustomLocate = this.probe.locateTranscript !== locateTranscript && this.probe.locateTranscriptDetail === locateTranscriptDetail;
      if (usingCustomLocate) {
        file = await this.probe.locateTranscript(kind, s.agentPid, meta, { cwd: s.cwd, title: s.paneTitle });
        detail = { file, reason: file ? 'matched' : 'title_unmatched', lockId: null };
      } else {
        detail = await this.probe.locateTranscriptDetail(kind, s.agentPid, meta, { cwd: s.cwd, title: s.paneTitle });
        file = detail?.file || null;
      }
    } else {
      file = await this.probe.locateTranscript(kind, s.agentPid, meta, { cwd: s.cwd, title: s.paneTitle });
    }
    // Both unknown: after a hub restart this may be a pane whose confirmed rollout is on disk.
    if (!file && !s.transcript && kind === 'codex' && this.codexBindings.restore(s, kind)) return;
    if (file === s.transcript) {
      s.bindingLostAt = 0;
      s.bindingPaused = false;
      s.bindingPausedReason = '';
      s.bindingPendingLockId = null;
      s.bindingPausedAt = 0;
      return;
    }
    if (!file) {
      // If an interactive `agy` holds a presence lock for a brand-new conversation whose transcript
      // has not flushed to disk yet, immediately drop any stale transcript belonging to another UUID.
      if (kind === 'agy' && s.transcript && typeof this.probe.agyPresenceConversationId === 'function') {
        const activeConvId = await this.probe.agyPresenceConversationId(s.agentPid).catch(() => null);
        const boundConvId = convIdFromTranscript(s.transcript);
        if (activeConvId && boundConvId && activeConvId.toLowerCase() !== boundConvId.toLowerCase()) {
          log('info', 'transcript.unbound', { session: s.name, kind, prevConvId: boundConvId, activeConvId });
          s.transcript = null;
          s.tail = null;
          s.contextUsage = null;
          s.lastText = '';
          s.lastPrompt = '';
          s.turn = null;
          s.tasks = new Map();
          s.activeSubagentCount = 0;
          s.activeSubagents = [];
        }
      }
      // Distinguish temporary title flicker (keep reading A), explicit lock switch to B (B not ready),
      // and ambiguous multiple locks/rollouts. Pause consuming old stream A in the latter two cases.
      if (kind === 'codex' && s.transcript) {
        const reason = detail?.reason || 'title_unmatched';
        const boundId = codexUuidFromFile(s.transcript);
        const isAmbiguous = reason === 'ambiguous_lock' || reason === 'ambiguous_rollout';
        const isLockSwitch = reason === 'lock_pending' && detail?.lockId && (!boundId || detail.lockId.toLowerCase() !== boundId);
        if (isAmbiguous || isLockSwitch) {
          if (!s.bindingPaused || s.bindingPausedReason !== reason) {
            log('info', 'transcript.paused', { session: s.name, reason, file: path.basename(s.transcript), lockId: detail?.lockId || null });
          }
          s.bindingPaused = true;
          s.bindingPausedReason = reason;
          s.bindingPendingLockId = isLockSwitch ? detail.lockId : null;
          if (!s.bindingPausedAt) s.bindingPausedAt = this.now();
          if (!s.bindingLostAt) s.bindingLostAt = this.now();
        } else {
          s.bindingPaused = false;
          s.bindingPausedReason = '';
          if (!s.bindingLostAt) {
            s.bindingLostAt = this.now();
            log('info', 'transcript.holding', { session: s.name, title: s.paneTitle, file: path.basename(s.transcript) });
          }
        }
      }
      return;
    }
    const prevSendBoundaryAt = kind === 'codex' ? (s.sentAt || s.bindingPausedAt || 0) : 0;
    const wasPausedForSwitch = kind === 'codex' && Boolean(s.bindingPaused);
    if (kind === 'codex' || kind === 'agy' || kind === 'dsh' || (kind === 'claude' && s.transcript)) {
      log('info', 'transcript.bound', { session: s.name, kind, title: s.paneTitle, file: path.basename(file) });
      if (kind === 'codex') this.codexBindings.forget(s);
      s.transcript = null;
      s.tail = null;
      s.contextUsage = null;
      s.lastText = '';
      s.lastPrompt = '';
      s.turn = null;
      s.tasks = new Map();
      s.activeSubagentCount = 0;
      s.activeSubagents = [];
    }
    s.bindingLostAt = 0;
    s.bindingPaused = false;
    s.bindingPausedReason = '';
    s.bindingPendingLockId = null;
    s.bindingPausedAt = 0;
    let born = 0;
    try {
      born = fs.statSync(file).birthtimeMs;
    } catch {
      // keep 0
    }
    // A file created after we started watching this pane or agent holds nothing we should skip.
    const fromStart = born > 0 && born >= (s.agentSeenAt || s.firstSeenAt) - 2000;
    const boundaryOffset = (kind === 'codex' && wasPausedForSwitch && prevSendBoundaryAt > 0)
      ? findCodexOffsetForBoundary(file, prevSendBoundaryAt)
      : null;
    s.transcript = file;
    const adapter = kind === 'agy' ? createAgyAdapter() : adapters[kind];
    s.tail = new Tail(file, adapter, boundaryOffset !== null ? { fromStart: false, offset: boundaryOffset } : { fromStart });
    if (!fromStart && boundaryOffset === null) {
      const last = lastExchange(file, adapters[kind]);
      s.lastText = last.text || s.lastText;
      s.lastPrompt = last.prompt || s.lastPrompt;
      if (last.model || last.effort) applyModelEvent(s, { type: 'model', model: last.model, effort: last.effort });
      // If the transcript was just updated with an unfinished turn (thinking/tools), mark it active immediately.
      try {
        const mtime = fs.statSync(file).mtimeMs;
        if (Date.now() - mtime < 15000 && adapters[kind]) {
          const latest = lastTurns(file, adapters[kind], 512 * 1024).at(-1);
          if (latest && !latest.done && (latest.tools?.length || latest.thoughts?.length)) {
            s.turn = {
              ...newTurn(s),
              tools: latest.tools.length,
              thinking: Boolean(latest.thoughts.length),
              lastTool: latest.tools.at(-1) ? `${latest.tools.at(-1).name}${latest.tools.at(-1).summary ? ` · ${latest.tools.at(-1).summary}` : ''}` : null,
            };
            s.lastActivityAt = mtime;
          }
        }
      } catch {
        // ignore stat errors
      }
      if (kind === 'agy') {
        const seedAdapter = createAgyAdapter();
        const subMeta = new Map();
        const seeded = seedTasksFromTranscript(file, (row) => {
          const evs = seedAdapter(row);
          for (const ev of evs) {
            if (ev.type === 'task_start' && ev.kind === 'subagent' && ev.taskId) {
              subMeta.set(ev.taskId, {
                subagentType: ev.subagentType || '',
                subagentRole: ev.subagentRole || '',
                subagentModel: ev.subagentModel || '',
                promptPreview: ev.promptPreview || '',
              });
            }
          }
          return evs;
        });
        for (const [id, sub] of subMeta) {
          const task = seeded.tasks.get(id);
          if (task) Object.assign(task, sub);
        }
        s.tasks = seeded.tasks;
        syncSubagentMetrics(s);
        if (seeded.model) s.model = seeded.model;
      }
    }
    if (kind === 'codex') this.codexBindings.remember(s);
  }

  commit(s, status, { silent = false, since = 0, emitTurnEnd = true } = {}) {
    const previous = s.status;
    const skipTurnEnd = Boolean(s._skipCommitTurnEnd);
    s._skipCommitTurnEnd = false;
    s.status = status;
    s.statusSince = since || this.now();
    s.pending = null;
    s.pendingAt = 0;
    if (status === 'working') {
      s.turn ??= { ...newTurn(s), startedAt: s.statusSince };
      s.turn.worked = true;
    }
    if (silent || previous === null) return;
    this.safeEmit('status', s, previous);
    if (status === 'blocked') this.safeEmit('blocked', s);
    // Also when the agent exits to the shell in the middle of a turn.
    const active = (st) => st === 'working' || st === 'blocked';
    if (emitTurnEnd && !skipTurnEnd && active(previous) && !active(status)) this.endTurn(s);
  }

  endTurn(s) {
    const turn = s.turn || newTurn(s);
    s.turn = null;
    turn.endedAt = Date.now();
    turn.finalText = Array.isArray(turn.texts) && turn.texts.length ? turn.texts[turn.texts.length - 1] : '';
    this.safeEmit('turn_end', s, turn);
  }
}
