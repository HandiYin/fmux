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
    getLaunchPolicy = null,
    readProcStartMs = procStartMs,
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
    this.customGetLaunchPolicy = typeof getLaunchPolicy === 'function' ? getLaunchPolicy : null;
    this.readProcStartMs = readProcStartMs;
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

  getLaunchPolicy(session) {
    if (this.customGetLaunchPolicy) return this.customGetLaunchPolicy(session);
    const key = session?.key;
    const policies = this.router?.registry?.policies;
    if (!key || !policies?.has?.(key)) return { yolo: true };
    const flags = String(policies.get(key) || '').trim();
    return { yolo: Boolean(flags) };
  }

  isRelaunching(key) {
    return Boolean(key && this.inFlight.has(key));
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
    const entry = {
      seq: nextSeq,
      toEmail: toEmail || prev?.toEmail || '',
      paneInstanceId: paneInstanceId || prev?.paneInstanceId || '',
      queuedAt: prev && prev.seq >= seq ? prev.queuedAt : now,
      retries: prev && prev.seq >= seq ? prev.retries : 0,
      nextRetryAt: prev && prev.seq >= seq ? prev.nextRetryAt : now,
    };
    this.pendingSwitch.set(key, entry);
    this._scheduleSweepIfNeeded();
    return entry;
  }

  _clearPendingIfCovered(key, { seq = 0, force = false } = {}) {
    const pending = this.pendingSwitch.get(key);
    if (!pending) return;
    const pendingSeq = Number(pending.seq || 0);
    const doneSeq = Number(seq || 0);
    // Clear pending only when this completion covers the latest queued switch seq,
    // or when explicitly force/manually triggered with seq === 0.
    if (pendingSeq <= doneSeq || (force && doneSeq === 0)) {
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

  async relaunchOne(key, {
    force = false,
    allowNoConversation = false,
    seq = 0,
    callerSelf = false,
  } = {}) {
    void callerSelf;
    if (!key) return { ok: false, reason: 'session-not-found' };
    if (this.inFlight.has(key)) return { ok: false, reason: 'relaunch-in-progress' };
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
      const pid = Number(live.agentPid);
      if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: 'no-agent-pid' };

      const pidStartMs = await this.readProcStartMs(pid);
      if (!pidStartMs) return { ok: false, reason: 'no-proc-start-time' };

      const policy = this.getLaunchPolicy(live);
      const plan = planAgyRelaunch(live, {
        force: force === true,
        allowNoConversation: allowNoConversation === true,
        yolo: policy?.yolo !== false,
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };

      if (!(await this.psParentIsShell(pid))) return { ok: false, reason: 'parent-not-shell' };

      // Re-verify process start time immediately before SIGTERM to guard against PID reuse.
      const beforeTermStart = await this.readProcStartMs(pid);
      if (!beforeTermStart || beforeTermStart !== pidStartMs) {
        return { ok: false, reason: 'pid-reused' };
      }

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
        // Re-verify start time before escalating to SIGKILL.
        const beforeKillStart = await this.readProcStartMs(pid);
        if (beforeKillStart && beforeKillStart === pidStartMs) {
          try {
            this.killPid(pid, 'SIGKILL');
          } catch (err) {
            if (err?.code === 'ESRCH') exited = true;
          }
          if (!exited) {
            exited = await this._waitForExit(pid, this.killWaitMs);
          }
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
      this._clearPendingIfCovered(key, { seq, force: force === true });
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
      try {
        const out = await this.relaunchOne(item.key, {
          force: force === true,
          allowNoConversation: Boolean(includeAll || includeNoConversation),
          seq,
        });
        if (!out.ok) {
          allSkipped.push({ key: item.key, name: item.name, reason: out.reason });
          if (queueWorking && out.reason === 'working') {
            const live = this._liveSession(item.key);
            if (live) {
              this._enqueuePending(live, { seq, toEmail });
              queued.push({ key: item.key, name: item.name, seq });
            }
          }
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
        const live = this._liveSession(sk.key);
        if (!live || live.dormant || live.pending || live.kind !== 'agy') continue;
        this._enqueuePending(live, { seq, toEmail });
        queued.push({ key: sk.key, name: sk.name, seq });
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
    log('info', 'agy.account_switch.detected', { seq, from, to, at });
    return this.relaunchBatch({
      includeAll: true,
      force: false,
      queueWorking: true,
      seq,
      toEmail: to,
    });
  }

  onSessionRemoved(session) {
    const key = session?.key;
    if (!key) return;
    if (this.pendingSwitch.delete(key)) {
      this._scheduleSweepIfNeeded();
    }
  }

  onSessionChange(session) {
    if (this.closed || !session?.key) return;
    if (!this.pendingSwitch.has(session.key)) return;
    if (session.status !== 'working' || isAgyQuotaExhaustedScreen(session.screen)) {
      void this._tryPendingOne(session.key).catch((err) => {
        log('warn', 'agy.relaunch.pending', { key: session.key, message: err?.message || String(err) });
      });
    }
  }

  async _tryPendingOne(key) {
    const pending = this.pendingSwitch.get(key);
    if (!pending || this.inFlight.has(key)) return;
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
    const currentPaneInst = extractSessionPaneInstanceId(live);
    if (pending.paneInstanceId && currentPaneInst && pending.paneInstanceId !== currentPaneInst) {
      this.pendingSwitch.delete(key);
      this._scheduleSweepIfNeeded();
      return;
    }

    const quotaExhausted = isAgyQuotaExhaustedScreen(live.screen);
    if (live.status === 'working' && !quotaExhausted) return;

    const out = await this.relaunchOne(key, {
      force: quotaExhausted,
      allowNoConversation: true,
      seq: pending.seq,
    });
    if (out.ok) {
      this.broadcast?.({ immediate: true });
      return;
    }
    if (out.reason === 'working' || out.reason === 'relaunch-in-progress' || out.reason === 'handoff-in-progress' || out.reason === 'starting') {
      return;
    }

    const cur = this.pendingSwitch.get(key);
    if (!cur || cur.seq !== pending.seq) return;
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
        await this._tryPendingOne(key);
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
