import fs from 'node:fs';
import path from 'node:path';
import { isAgyQuotaExhaustedScreen, planAgyRelaunch, selectRelaunchableAgySessions } from '../agy.mjs';
import { procStartMs } from '../procs.mjs';
import { extractSessionPaneInstanceId } from '../team.mjs';
import { log, sh, sleep } from '../util.mjs';

const DEFAULT_SWEEP_MS = 15_000;
const DEFAULT_PENDING_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_TERM_WAIT_MS = 3000;
const DEFAULT_KILL_WAIT_MS = 1000;
const DEFAULT_SHELL_SETTLE_MS = 150;

function defaultPidIsAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function defaultReadProcCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${Number(pid)}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

// Strictly parse NUL-delimited /proc/<pid>/cmdline argv boundaries:
// only return true when an exact `--dangerously-skip-permissions` flag appears
// BEFORE any prompt/terminator boundary (`-i`, `-p`, `--prompt`, `--prompt-interactive`, `--`).
export function parseAgyYoloFromCmdline(rawCmdline) {
  const raw = String(rawCmdline || '');
  if (!raw) return false;
  const argv = raw.split('\0').filter((part) => part.length > 0);
  if (argv.length <= 1) return false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (
      arg === '--'
      || arg === '-i'
      || arg === '-p'
      || arg === '--prompt'
      || arg === '--prompt-interactive'
      || arg.startsWith('--prompt=')
      || arg.startsWith('--prompt-interactive=')
    ) {
      return false;
    }
    if (arg === '--dangerously-skip-permissions') return true;
  }
  return false;
}

async function defaultPsParentIsShell(pid) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return false;
  try {
    const ppidOut = await sh('ps', ['-o', 'ppid=', '-p', String(target)], { timeout: 2000 });
    const ppid = Number(String(ppidOut || '').trim().split(/\s+/)[0]);
    if (!Number.isFinite(ppid) || ppid <= 0) return false;
    const commOut = await sh('ps', ['-o', 'comm=', '-p', String(ppid)], { timeout: 2000 });
    const comm = path.basename(String(commOut || '').trim().replace(/^-/, '')).toLowerCase();
    return /^(bash|zsh|sh|dash|fish)$/.test(comm);
  } catch {
    return false;
  }
}

export class AgyRelaunchCoordinator {
  constructor({
    router,
    broadcast = null,
    handoffGuard = null,
    onRelaunchReady = null,
    setQueueGuard = null,
    clearQueueGuard = null,
    getLaunchPolicy = null,
    readProcStartMs = procStartMs,
    readProcCmdline = defaultReadProcCmdline,
    readProcArgs = null,
    psParentIsShell = defaultPsParentIsShell,
    pidIsAlive = defaultPidIsAlive,
    killPid = (pid, sig) => process.kill(pid, sig),
    sleepFn = sleep,
    nowFn = () => Date.now(),
    termWaitMs = DEFAULT_TERM_WAIT_MS,
    killWaitMs = DEFAULT_KILL_WAIT_MS,
    shellSettleMs = DEFAULT_SHELL_SETTLE_MS,
    sweepMs = DEFAULT_SWEEP_MS,
    pendingTtlMs = DEFAULT_PENDING_TTL_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
  } = {}) {
    this.router = router;
    this.broadcast = typeof broadcast === 'function' ? broadcast : null;
    this.handoffGuard = typeof handoffGuard === 'function' ? handoffGuard : null;
    this.onRelaunchReady = typeof onRelaunchReady === 'function' ? onRelaunchReady : null;
    this.setQueueGuard = typeof setQueueGuard === 'function' ? setQueueGuard : null;
    this.clearQueueGuard = typeof clearQueueGuard === 'function' ? clearQueueGuard : null;
    this.customGetLaunchPolicy = typeof getLaunchPolicy === 'function' ? getLaunchPolicy : null;
    this.readProcStartMs = readProcStartMs;
    this.readProcCmdline = typeof readProcArgs === 'function' ? readProcArgs : readProcCmdline;
    this.psParentIsShell = psParentIsShell;
    this.pidIsAlive = pidIsAlive;
    this.killPid = killPid;
    this.sleepFn = sleepFn;
    this.nowFn = nowFn;
    this.termWaitMs = termWaitMs;
    this.killWaitMs = killWaitMs;
    this.shellSettleMs = shellSettleMs;
    this.sweepMs = sweepMs;
    this.pendingTtlMs = pendingTtlMs;
    this.maxRetries = maxRetries;

    this.inFlight = new Set();
    this.pendingSwitch = new Map();
    this.completedSwitchSeq = new Map();
    this.awaitingReady = new Map(); // key -> { paneId, oldPid, startedAt, timer }
    this.awaitingNewAgy = new Map(); // key -> { paneId, oldPid } (persistent until removed, pane changed, or new agy ready)
    this.latestSwitchSeq = 0;
    this.sweepTimer = null;
    this.sweeping = false;
    this.closed = false;

    this._onRegChange = (session) => { this.onSessionChange(session); };
    this._onRegRemoved = (session) => { this.onSessionRemoved(session); };
    const reg = this.router?.registry;
    if (reg?.on) {
      reg.on('status', this._onRegChange);
      reg.on('changed', this._onRegChange);
      reg.on('turn_end', this._onRegChange);
      reg.on('removed', this._onRegRemoved);
    }
  }

  async resolveLaunchPolicy(session, pid) {
    if (this.customGetLaunchPolicy) return this.customGetLaunchPolicy(session);
    const key = session?.key;
    const policies = this.router?.registry?.policies;
    if (key && policies?.has?.(key)) {
      const flags = String(policies.get(key) || '').trim();
      return { yolo: Boolean(flags) };
    }
    // Policy missing (e.g. after fmux service restart): inspect live /proc/<pid>/cmdline
    // using strict NUL-delimited argv boundaries. Unreadable defaults safely to false.
    if (pid && this.readProcCmdline) {
      try {
        const raw = await this.readProcCmdline(pid);
        return { yolo: parseAgyYoloFromCmdline(raw) };
      } catch {
        return { yolo: false };
      }
    }
    return { yolo: false };
  }

  isRelaunching(key) {
    return Boolean(key && (this.inFlight.has(key) || this.awaitingReady.has(key)));
  }

  isQueueDeliveryBlocked(key) {
    return Boolean(key && (this.inFlight.has(key) || this.awaitingNewAgy.has(key)));
  }

  isQueueBlocked(key) {
    return this.isQueueDeliveryBlocked(key);
  }

  _clearAwaitingReady(key) {
    const entry = this.awaitingReady.get(key);
    if (!entry) return null;
    if (entry.timer) clearInterval(entry.timer);
    this.awaitingReady.delete(key);
    return entry;
  }

  _isNewAgyReady(session, rec) {
    return Boolean(
      session
      && rec
      && (!rec.paneId || session.paneId === rec.paneId)
      && session.kind === 'agy'
      && Number(session.agentPid || 0) > 0
      && Number(session.agentPid || 0) !== Number(rec.oldPid || 0)
      && (session.status === 'idle' || session.status === 'background'),
    );
  }

  _startAwaitingReady(key, { paneId = '', oldPid = 0 } = {}) {
    this._clearAwaitingReady(key);
    const startedAt = this.nowFn();
    const maxWaitMs = 15_000;
    const pollMs = 300;
    const check = () => {
      const entry = this.awaitingReady.get(key);
      if (!entry) return;
      if (this.closed) {
        this._clearAwaitingReady(key);
        return;
      }
      const live = this._liveSession(key);
      if (!live || live.dormant) {
        this._clearAwaitingReady(key);
        return;
      }
      if (entry.paneId && live.paneId !== entry.paneId) {
        // Pane swapped: stop polling timer ONLY, preserve awaitingNewAgy and persisted queue guard.
        this._clearAwaitingReady(key);
        return;
      }
      if (!this.inFlight.has(key) && this._isNewAgyReady(live, entry)) {
        this._clearAwaitingReady(key);
        this.awaitingNewAgy.delete(key);
        this.clearQueueGuard?.(key);
        this.onRelaunchReady?.(live);
        return;
      }
      if (this.nowFn() - entry.startedAt >= maxWaitMs) {
        // Timed out still on shell/starting: stop the active poll timer ONLY.
        // Keep awaitingNewAgy intact so queued AGY messages can never leak into bare shell.
        this._clearAwaitingReady(key);
      }
    };
    const timer = setInterval(check, pollMs);
    timer.unref?.();
    this.awaitingReady.set(key, { paneId, oldPid, startedAt, timer });
  }

  pendingSwitchCount() {
    return this.pendingSwitch.size;
  }

  _liveSession(key) {
    return this.router?.registry?.sessions?.get?.(key) || null;
  }

  _listSessions() {
    const reg = this.router?.registry;
    if (!reg) return [];
    if (typeof reg.list === 'function') return reg.list();
    return reg.sessions ? [...reg.sessions.values()] : [];
  }

  _scheduleSweepIfNeeded() {
    if (this.closed) return;
    if (this.pendingSwitch.size === 0) {
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
      return;
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this._sweepPending().catch((err) => {
          log('warn', 'agy.relaunch.sweep', { message: err?.message || String(err) });
        });
      }, this.sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  _enqueuePending(session, { seq = 0, toEmail = '' } = {}) {
    const key = session?.key;
    if (!key) return null;
    const now = this.nowFn();
    const paneInstanceId = extractSessionPaneInstanceId(session);
    const prev = this.pendingSwitch.get(key);
    const nextSeq = Math.max(Number(prev?.seq || 0), Number(seq || 0));
    const isNewer = Number(seq || 0) > Number(prev?.seq || 0);
    const entry = {
      seq: nextSeq,
      toEmail: isNewer ? (toEmail || prev?.toEmail || '') : (prev?.toEmail || toEmail || ''),
      paneInstanceId: paneInstanceId || prev?.paneInstanceId || '',
      queuedAt: !prev || isNewer ? now : prev.queuedAt,
      retries: !prev || isNewer ? 0 : prev.retries,
      nextRetryAt: !prev || isNewer ? now : prev.nextRetryAt,
    };
    this.pendingSwitch.set(key, entry);
    this._scheduleSweepIfNeeded();
    return entry;
  }

  _clearPendingIfCovered(key, { baselineSeq = 0 } = {}) {
    const pending = this.pendingSwitch.get(key);
    if (!pending) return;
    const pendingSeq = Number(pending.seq || 0);
    // Only clear when this completion covers the latest queued switch seq.
    // A manual force/seq=0 completion MUST NOT erase a newer switch seq queued mid-flight.
    if (pendingSeq <= Number(baselineSeq || 0)) {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
    }
  }

  async _waitForExit(pid, timeoutMs) {
    const deadline = this.nowFn() + Math.max(0, timeoutMs);
    while (this.nowFn() < deadline) {
      if (!this.pidIsAlive(pid)) return true;
      await this.sleepFn(100);
    }
    return !this.pidIsAlive(pid);
  }

  async _verifyTargetBeforeSignal({ key, paneId, paneInstanceId, pid, pidStartMs, force }) {
    const checkLive = () => {
      const cur = this._liveSession(key);
      if (!cur) return { ok: false, reason: 'session-not-found' };
      if (cur.kind !== 'agy') return { ok: false, reason: 'not-agy' };
      if (cur.dormant) return { ok: false, reason: 'dormant' };
      if (cur.pending) return { ok: false, reason: 'pending' };
      if (this.router?.registry?.starting?.has?.(key)) return { ok: false, reason: 'starting' };
      if (this.handoffGuard?.(cur)) return { ok: false, reason: 'handoff-in-progress' };
      if (cur.paneId !== paneId) return { ok: false, reason: 'pane-changed' };
      if (paneInstanceId && extractSessionPaneInstanceId(cur) !== paneInstanceId) {
        return { ok: false, reason: 'pane-instance-changed' };
      }
      if (Number(cur.agentPid) !== pid) return { ok: false, reason: 'pid-changed' };
      if (!force && cur.status === 'working') {
        return { ok: false, reason: 'working' };
      }
      return { ok: true, live: cur };
    };
    const first = checkLive();
    if (!first.ok) return first;
    if (!(await this.psParentIsShell(pid))) {
      return { ok: false, reason: 'parent-not-shell' };
    }
    const curStartMs = await this.readProcStartMs(pid);
    if (!curStartMs || curStartMs !== pidStartMs) {
      return { ok: false, reason: 'pid-reused' };
    }
    return checkLive();
  }

  async relaunchOne(key, {
    force = false,
    allowNoConversation = false,
    seq = 0,
    expectedPid = 0,
    expectedPaneInstanceId = '',
    callerSelf = false,
  } = {}) {
    void callerSelf;
    if (!key) return { ok: false, reason: 'session-not-found' };
    const reqSeq = Number(seq || 0);
    if (reqSeq > 0 && (this.completedSwitchSeq.get(key) || 0) >= reqSeq) {
      return { ok: true, key, status: 'already-completed', seq: reqSeq };
    }
    if (this.inFlight.has(key)) return { ok: false, reason: 'relaunch-in-progress' };

    const baselineSeq = reqSeq > 0
      ? reqSeq
      : Math.max(Number(this.pendingSwitch.get(key)?.seq || 0), this.latestSwitchSeq);

    this.inFlight.add(key);
    try {
      const live = this._liveSession(key);
      if (!live) return { ok: false, reason: 'session-not-found' };
      if (live.dormant) return { ok: false, reason: 'dormant' };
      if (live.pending) return { ok: false, reason: 'pending' };
      if (this.router?.registry?.starting?.has?.(key)) return { ok: false, reason: 'starting' };
      if (this.handoffGuard?.(live)) return { ok: false, reason: 'handoff-in-progress' };

      const paneId = live.paneId || '';
      const paneInstanceId = extractSessionPaneInstanceId(live);
      if (expectedPaneInstanceId && paneInstanceId && paneInstanceId !== expectedPaneInstanceId) {
        return { ok: false, reason: 'pane-instance-changed' };
      }
      const pid = Number(live.agentPid);
      if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: 'no-agent-pid' };
      if (expectedPid > 0 && pid !== Number(expectedPid)) {
        return { ok: false, reason: 'pid-changed' };
      }

      const pidStartMs = await this.readProcStartMs(pid);
      if (!pidStartMs) return { ok: false, reason: 'no-proc-start-time' };

      const policy = await this.resolveLaunchPolicy(live, pid);
      const plan = planAgyRelaunch(live, {
        force: force === true,
        allowNoConversation: allowNoConversation === true,
        yolo: policy?.yolo === true,
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };

      // Re-verify full live identity, kind, pid, starting/handoff, parent shell, and PID startMs right before SIGTERM.
      const preTerm = await this._verifyTargetBeforeSignal({
        key,
        paneId,
        paneInstanceId,
        pid,
        pidStartMs,
        force: force === true,
      });
      if (!preTerm.ok) return preTerm;

      // Hydrate & validate persisted queue relaunchGuard BEFORE killing or mutating awaitingNewAgy:
      // cross-pane conflict aborts cleanly before SIGTERM without overwriting original binding/messages.
      const gRes = this.setQueueGuard?.(key, { targetKind: 'agy', paneId, oldPid: pid });
      if (gRes && gRes.ok === false) {
        return { ok: false, reason: gRes.reason || 'relaunch-guard-conflict' };
      }
      this.awaitingNewAgy.set(key, { paneId, oldPid: pid });

      let exited = false;
      try {
        this.killPid(pid, 'SIGTERM');
      } catch (err) {
        if (err?.code !== 'ESRCH') {
          return { ok: false, reason: `kill-failed:${err?.code || err?.message || 'unknown'}` };
        }
        exited = true;
      }

      if (!exited) {
        exited = await this._waitForExit(pid, this.termWaitMs);
      }

      if (!exited && force === true) {
        const preKill = await this._verifyTargetBeforeSignal({
          key,
          paneId,
          paneInstanceId,
          pid,
          pidStartMs,
          force: true,
        });
        if (!preKill.ok) return preKill;
        try {
          this.killPid(pid, 'SIGKILL');
        } catch (err) {
          if (err?.code === 'ESRCH') exited = true;
        }
        if (!exited) {
          exited = await this._waitForExit(pid, this.killWaitMs);
        }
      }

      if (!exited) return { ok: false, reason: 'old-process-did-not-exit' };

      if (this.shellSettleMs > 0) await this.sleepFn(this.shellSettleMs);

      const afterLive = this._liveSession(key);
      if (!afterLive || afterLive.paneId !== paneId) {
        return { ok: false, reason: 'pane-changed' };
      }
      if (paneInstanceId && extractSessionPaneInstanceId(afterLive) !== paneInstanceId) {
        return { ok: false, reason: 'pane-instance-changed' };
      }

      try {
        await this.router.tmux.sendText(key, plan.command, { keys: true, allowBlocked: true });
      } catch (err) {
        return { ok: false, reason: `send-failed:${err?.message || String(err)}` };
      }

      this.router.touchAttached?.(afterLive);
      if (baselineSeq > 0) {
        this.completedSwitchSeq.set(key, Math.max(this.completedSwitchSeq.get(key) || 0, baselineSeq));
      }
      this._clearPendingIfCovered(key, { baselineSeq });
      this._startAwaitingReady(key, { paneId, oldPid: pid });
      return {
        ok: true,
        key,
        name: afterLive.name || afterLive.tmuxSession || '',
        conversationId: plan.conversationId,
        model: plan.model,
        status: 'relaunched',
      };
    } finally {
      this.inFlight.delete(key);
    }
  }

  async relaunchBatch({
    minAgeSec = 0,
    includeAll = false,
    force = false,
    includeBackground = false,
    includeBlocked = false,
    includeNoConversation = false,
    excludeKeys = null,
    queueWorking = false,
    seq = 0,
    toEmail = '',
  } = {}) {
    const reqSeq = Number(seq || 0);
    const sessions = this._listSessions();
    const { restartable, skipped } = selectRelaunchableAgySessions(sessions, {
      minAgeSec,
      includeAll,
      force,
      includeBackground,
      includeBlocked,
      includeNoConversation,
      excludeKeys,
      now: this.nowFn(),
    });
    const restarted = [];
    const queued = [];
    const allSkipped = [...skipped];

    for (const item of restartable) {
      if (reqSeq > 0 && (this.completedSwitchSeq.get(item.key) || 0) >= reqSeq) {
        allSkipped.push({ key: item.key, name: item.name, reason: 'already-completed' });
        continue;
      }
      if (this.inFlight.has(item.key)) {
        if (queueWorking && reqSeq > 0) {
          const live = this._liveSession(item.key);
          if (live && !live.dormant && !live.pending && live.kind === 'agy') {
            this._enqueuePending(live, { seq: reqSeq, toEmail });
            queued.push({ key: item.key, name: item.name, seq: reqSeq });
          }
        }
        allSkipped.push({ key: item.key, name: item.name, reason: 'relaunch-in-progress' });
        continue;
      }
      try {
        const out = await this.relaunchOne(item.key, {
          force: force === true,
          allowNoConversation: Boolean(includeAll || includeNoConversation),
          seq: reqSeq,
        });
        if (!out.ok) {
          allSkipped.push({ key: item.key, name: item.name, reason: out.reason });
          if (queueWorking && (out.reason === 'working' || out.reason === 'relaunch-in-progress')) {
            const live = this._liveSession(item.key);
            if (live) {
              this._enqueuePending(live, { seq: reqSeq, toEmail });
              queued.push({ key: item.key, name: item.name, seq: reqSeq });
            }
          }
          continue;
        }
        if (out.status === 'already-completed') {
          allSkipped.push({ key: item.key, name: item.name, reason: 'already-completed' });
          continue;
        }
        restarted.push({
          key: item.key,
          name: item.name,
          conversationId: out.conversationId,
          model: out.model,
        });
      } catch (err) {
        allSkipped.push({ key: item.key, name: item.name, reason: err?.message || String(err) });
      }
    }

    if (queueWorking) {
      for (const sk of skipped) {
        if (sk.reason !== 'working' || !sk.key) continue;
        if (reqSeq > 0 && (this.completedSwitchSeq.get(sk.key) || 0) >= reqSeq) continue;
        const live = this._liveSession(sk.key);
        if (!live || live.dormant || live.pending || live.kind !== 'agy') continue;
        this._enqueuePending(live, { seq: reqSeq, toEmail });
        queued.push({ key: sk.key, name: sk.name, seq: reqSeq });
      }
    }

    if (restarted.length) {
      setTimeout(() => {
        this.router?.registry?.poll?.().then(() => this.broadcast?.()).catch(() => {});
      }, 600).unref?.();
      this.broadcast?.({ immediate: true });
    }

    return {
      ok: true,
      restarted,
      queued,
      skipped: allSkipped,
      pendingSwitchCount: this.pendingSwitch.size,
    };
  }

  async handleAccountSwitch({ seq = 0, from = '', to = '', at = this.nowFn() } = {}) {
    if (this.closed) return { ok: false, reason: 'closed' };
    const nextSeq = Number(seq || 0);
    if (nextSeq > 0) this.latestSwitchSeq = Math.max(this.latestSwitchSeq, nextSeq);
    log('info', 'agy.account_switch.detected', { seq: nextSeq, from, to, at });

    if (nextSeq > 0) {
      for (const session of this._listSessions()) {
        if (!session?.key || session.kind !== 'agy' || session.dormant || session.pending) continue;
        if (this.inFlight.has(session.key)) {
          this._enqueuePending(session, { seq: nextSeq, toEmail: to });
        }
      }
    }

    return this.relaunchBatch({
      includeAll: true,
      force: false,
      queueWorking: true,
      seq: nextSeq,
      toEmail: to,
    });
  }

  onSessionRemoved(session) {
    const key = session?.key;
    if (!key) return;
    this.completedSwitchSeq.delete(key);
    this._clearAwaitingReady(key);
    if (this.pendingSwitch.delete(key)) {
      this._scheduleSweepIfNeeded();
    }
  }

  onSessionChange(session) {
    if (this.closed || !session?.key) return;
    const key = session.key;
    const awaiting = this.awaitingNewAgy.get(key) || this.awaitingReady.get(key);
    if (awaiting) {
      if (awaiting.paneId && session.paneId !== awaiting.paneId) {
        // Pane swapped: stop active poll timer ONLY, keep awaitingNewAgy and persisted queue guard.
        this._clearAwaitingReady(key);
      } else if (!this.inFlight.has(key) && this._isNewAgyReady(session, awaiting)) {
        this._clearAwaitingReady(key);
        this.awaitingNewAgy.delete(key);
        this.clearQueueGuard?.(key);
        this.onRelaunchReady?.(session);
      }
    }
    if (!this.pendingSwitch.has(key)) return;
    if (session.status !== 'working' || isAgyQuotaExhaustedScreen(session.screen)) {
      void this._tryPendingOne(key).catch((err) => {
        log('warn', 'agy.relaunch.pending', { key, message: err?.message || String(err) });
      });
    }
  }

  async _captureQuotaExhausted(live) {
    if (isAgyQuotaExhaustedScreen(live?.screen)) return true;
    const capture = this.router?.tmux?.capture;
    if (live?.status === 'working' && typeof capture === 'function') {
      try {
        const text = await capture.call(this.router.tmux, live.key);
        return isAgyQuotaExhaustedScreen(text);
      } catch {
        return false;
      }
    }
    return false;
  }

  async _tryPendingOne(key) {
    const pending = this.pendingSwitch.get(key);
    if (!pending || this.inFlight.has(key)) return;
    const entrySeq = pending.seq;
    const now = this.nowFn();
    if (now - pending.queuedAt > this.pendingTtlMs) {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
      return;
    }
    if (now < pending.nextRetryAt) return;

    const live = this._liveSession(key);
    if (!live || live.dormant || live.kind !== 'agy') {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
      return;
    }
    const expectedPaneInstanceId = extractSessionPaneInstanceId(live);
    if (pending.paneInstanceId && expectedPaneInstanceId && pending.paneInstanceId !== expectedPaneInstanceId) {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
      return;
    }
    const expectedPid = Number(live.agentPid || 0);

    const quotaExhausted = await this._captureQuotaExhausted(live);

    // Re-read live session after async capture() to guard against pane/instance/PID/seq drift.
    const fresh = this._liveSession(key);
    if (!fresh || fresh.dormant || fresh.kind !== 'agy') return;
    if (this.pendingSwitch.get(key)?.seq !== entrySeq) return;
    const freshPaneInst = extractSessionPaneInstanceId(fresh);
    if (expectedPaneInstanceId && freshPaneInst && freshPaneInst !== expectedPaneInstanceId) return;
    if (expectedPid > 0 && Number(fresh.agentPid || 0) !== expectedPid) return;
    if (fresh.status === 'working' && !quotaExhausted) return;

    const out = await this.relaunchOne(key, {
      force: quotaExhausted,
      allowNoConversation: true,
      seq: entrySeq,
      expectedPid,
      expectedPaneInstanceId,
    });
    if (out.ok) {
      if (out.status !== 'already-completed') this.broadcast?.({ immediate: true });
      else this._clearPendingIfCovered(key, { baselineSeq: entrySeq });
      return;
    }
    if (out.reason === 'working' || out.reason === 'relaunch-in-progress' || out.reason === 'handoff-in-progress' || out.reason === 'starting') {
      return;
    }

    const cur = this.pendingSwitch.get(key);
    if (!cur || cur.seq !== entrySeq) return;
    cur.retries += 1;
    if (cur.retries >= this.maxRetries) {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
      return;
    }
    const backoffMs = Math.min(5 * 60 * 1000, 5000 * (2 ** (cur.retries - 1)));
    cur.nextRetryAt = this.nowFn() + backoffMs;
  }

  async _sweepPending() {
    if (this.closed || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const key of [...this.pendingSwitch.keys()]) {
        if (this.closed) break;
        try {
          await this._tryPendingOne(key);
        } catch (err) {
          log('warn', 'agy.relaunch.sweep_item', { key, message: err?.message || String(err) });
        }
      }
      this._scheduleSweepIfNeeded();
    } finally {
      this.sweeping = false;
    }
  }

  close() {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.pendingSwitch.clear();
    for (const key of [...this.awaitingReady.keys()]) this._clearAwaitingReady(key);
    this.awaitingNewAgy.clear();
    const reg = this.router?.registry;
    if (reg?.off) {
      reg.off('status', this._onRegChange);
      reg.off('changed', this._onRegChange);
      reg.off('turn_end', this._onRegChange);
      reg.off('removed', this._onRegRemoved);
    }
  }
}

export function createAgyRelaunchCoordinator(options) {
  return new AgyRelaunchCoordinator(options);
}
