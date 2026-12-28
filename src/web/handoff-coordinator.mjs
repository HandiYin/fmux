import fs from 'node:fs';
import path from 'node:path';
import { runningTasks } from '../agy-tasks.mjs';
import { findDialog, looksWorking } from '../screen.mjs';
import { DEFAULT_WORKER_AGY_EFFORT, DELEGATE_FIRST_REMINDER, hasAgyPromptDraft } from '../team.mjs';
import { log } from '../util.mjs';
import {
  buildAckRequiredPrompt,
  buildHandoffLaunchPrompt,
  buildHandoffMilestoneEntry,
  buildInteractiveHandoffLaunchPrompt,
  buildNewLeaderQaReplyPrompt,
  buildOldLeaderDraftPrompt,
  buildOldLeaderQaPrompt,
  computeSessionHealth,
  DEFAULT_CRITICAL_RATIO,
  DEFAULT_SOFT_CONTEXT_CAP,
  extractOldLeaderBrief,
  generateHandoffBrief,
  parseHandoffDirective,
  suggestSuccessorName,
} from './handoff.mjs';
import { buildHandoffSnapshot } from './handoff-snapshot.mjs';
import { createProjectWorktree, readProjectGitInfo, sessionProjectIdentity } from './projects.mjs';

const DEFAULT_AUTO_HANDOFF_DELAY_MS = 5 * 60 * 1000; // 5 min human idle cooldown
const DEFAULT_MAX_QA_ROUNDS = 2;
const DEFAULT_DRAFT_TIMEOUT_MS = 60 * 1000;
const DEFAULT_QA_TIMEOUT_MS = 90 * 1000;

export class HandoffError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function isPassiveTeamWaitTask(task) {
  if (!task || typeof task !== 'object') return false;
  const desc = String(task.description || task.summary || task.command || '').toLowerCase();
  return /\bfmuxctl\s+team\s+wait\b/.test(desc);
}

// Determine whether a Supervisor is passively idle (either literally `idle`, or `background` ONLY
// because it holds a passive `fmuxctl team wait` listener with no substantive running tasks).
export function isSupervisorPassivelyIdle(session, { team = null, liveSessions = [] } = {}) {
  if (!session || session.dormant || session.kind === 'shell' || session.dialog) return false;
  const activeBg = runningTasks(session);
  const passiveWaitTasks = activeBg.filter(isPassiveTeamWaitTask);
  const substantiveTasks = activeBg.filter((t) => !isPassiveTeamWaitTask(t));
  if (substantiveTasks.length > 0) return false;
  // Compatible with agy footer showing `1 task(s)` for the passive `fmuxctl team wait` command.
  if ((session.footerTaskCount || 0) > passiveWaitTasks.length) return false;
  const isIdleOrPassiveBg = session.status === 'idle'
    || (session.status === 'background' && passiveWaitTasks.length > 0);
  if (!isIdleOrPassiveBg) return false;

  if (team) {
    const tasks = Array.isArray(team.tasks) ? team.tasks : [];
    if (tasks.some((t) => t && (t.status === 'in_progress' || t.status === 'review'))) return false;
    const councils = Array.isArray(team.councils) ? team.councils : [];
    if (councils.some((c) => c && (c.status === 'open' || c.status === 'escalated'))) return false;
    const supSid = sessionProjectIdentity(session);
    for (const s of liveSessions || []) {
      if (!s || s.dormant || s.kind === 'shell') continue;
      const sid = sessionProjectIdentity(s);
      if (sid === supSid) continue;
      if (!team.members?.[sid] || team.members[sid].retired || team.members[sid].isReviewer) continue;
      if (s.status === 'working' || s.status === 'blocked') return false;
    }
  }
  return true;
}

function extractTurnReplyText(turn, fallback = '') {
  if (!turn) return String(fallback || '').trim();
  const direct = String(turn.text || '').trim();
  if (direct) return direct;
  if (Array.isArray(turn.texts) && turn.texts.length) {
    const joined = turn.texts.map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    if (joined) return joined;
  }
  return String(fallback || '').trim();
}

export class HandoffCoordinator {
  constructor({
    router,
    projectStore,
    teamCoordinator,
    gpuRegistry = null,
    queueMgr,
    btwMgr,
    stateDir = '',
    cfg = {},
    webCfg = {},
    getCachedTurns,
    getHiddenSet,
    saveHiddenSet,
    sessionHideId,
    broadcast = () => {},
    onHandoffCompleted = null,
  }) {
    this.router = router;
    this.projectStore = projectStore;
    this.teamCoordinator = teamCoordinator;
    this.gpuRegistry = gpuRegistry;
    this.queueMgr = queueMgr;
    this.btwMgr = btwMgr;
    this.stateFile = stateDir ? path.join(stateDir, 'handovers.json') : '';
    this.cfg = cfg;
    this.webCfg = webCfg;
    this.getCachedTurns = getCachedTurns;
    this.getHiddenSet = getHiddenSet;
    this.saveHiddenSet = saveHiddenSet;
    this.sessionHideId = sessionHideId;
    this.broadcast = broadcast;
    this.onHandoffCompleted = typeof onHandoffCompleted === 'function' ? onHandoffCompleted : null;

    this.autoHandoffEnabled = webCfg.autoHandoff === true;
    this.autoHandoffDelayMs = typeof webCfg.autoHandoffDelayMs === 'number'
      ? Math.max(0, webCfg.autoHandoffDelayMs)
      : DEFAULT_AUTO_HANDOFF_DELAY_MS;
    // Default killOld=true after explicit ACK commit to prevent zombie multi-gen agy processes
    // from exceeding 60% RAM or triggering split-brain team-wait wakeups. Transcripts remain on disk.
    this.autoHandoffKillOld = webCfg.autoHandoffKillOld !== false;
    this.interactiveEnabled = webCfg.autoHandoffInteractive !== false;
    this.maxQaRounds = typeof webCfg.autoHandoffMaxQaRounds === 'number'
      ? Math.max(0, Math.min(4, Math.floor(webCfg.autoHandoffMaxQaRounds)))
      : DEFAULT_MAX_QA_ROUNDS;
    this.draftTimeoutMs = typeof webCfg.autoHandoffDraftTimeoutMs === 'number'
      ? Math.max(50, webCfg.autoHandoffDraftTimeoutMs)
      : DEFAULT_DRAFT_TIMEOUT_MS;
    this.qaTimeoutMs = typeof webCfg.autoHandoffQaTimeoutMs === 'number'
      ? Math.max(50, webCfg.autoHandoffQaTimeoutMs)
      : DEFAULT_QA_TIMEOUT_MS;
    this.softContextCap = Number(webCfg.handoffSoftContextCap) || DEFAULT_SOFT_CONTEXT_CAP;
    this.autorunHandoffRatio = Number(webCfg.autorunHandoffRatio) || DEFAULT_CRITICAL_RATIO;

    this.autoHandoffDone = new Set();
    this.autoHandoffInflight = new Set();
    this.autoHandoffTimers = new Map();

    // Active interactive handovers keyed by handover id
    this.active = new Map();
    // Persisted records (active + recent terminal) for crash-safe recovery & milestone dedup
    this.records = new Map();
    // Pending draft requests keyed by old session key -> { resolve, timer }
    this.pendingDrafts = new Map();
    // Session keys & project IDs currently locked in interactive handoff
    this.lockedOldKeys = new Set();
    this.lockedNewKeys = new Set();
    this.lockedProjectIds = new Set();

    this.loadRecords();

    this.onTurnEndBound = (session, turn) => {
      this.handleTurnEnd(session, turn).catch((err) => {
        log('warn', 'handoff.turn_end_error', { session: session?.name, message: err.message });
      });
    };
    this.onRemovedBound = (session) => {
      this.handleSessionRemoved(session).catch((err) => {
        log('warn', 'handoff.removed_error', { session: session?.name, message: err.message });
      });
    };
    this.router?.registry?.on?.('turn_end', this.onTurnEndBound);
    this.router?.registry?.on?.('removed', this.onRemovedBound);
  }

  loadRecords() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const list = Array.isArray(parsed?.records) ? parsed.records : [];
      for (const r of list) {
        if (r && r.id) this.records.set(r.id, r);
      }
    } catch {
      // start clean
    }
  }

  saveRecords() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const all = [...this.records.values()].slice(-40);
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ records: all }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      log('warn', 'handoff.save_failed', { message: err.message });
    }
  }

  persistState(state) {
    if (!state?.id) return;
    const rec = {
      id: state.id,
      projectId: state.targetProject?.id || state.projectId || '',
      expectedOldSupervisorId: state.expectedOldSupervisorId || '',
      newSupervisorId: state.newSupervisorId || '',
      oldKey: state.oldKey || '',
      oldName: state.oldName || '',
      oldTmuxSession: state.oldSession?.tmuxSession || state.oldTmuxSession || state.oldName || '',
      newKey: state.newKey || '',
      newName: state.newName || '',
      nextName: state.nextName || state.newName || '',
      isSupervisorHandoff: Boolean(state.isSupervisorHandoff),
      saveToProjectContext: state.saveToProjectContext !== false,
      archiveOld: state.archiveOld !== false,
      killOld: Boolean(state.killOld),
      brief: String(state.brief || '').slice(0, 6000),
      checkpointPath: state.checkpointPath || '',
      stage: state.stage || 'qa',
      milestoneWritten: Boolean(state.milestoneWritten),
      oldReleased: Boolean(state.oldReleased),
      eventsReplayed: Boolean(state.eventsReplayed),
      activationSent: Boolean(state.activationSent),
      startedAt: state.startedAt || Date.now(),
      updatedAt: Date.now(),
    };
    this.records.set(rec.id, rec);
    this.saveRecords();
  }

  // Crash-safe startup recovery driven strictly by persisted `team.supervisorId` as the single source of truth.
  // Covers the full Cartesian product of (supervisorId in {old, new}) x (stage in {launching, qa, switching, releasing_old, replaying_events}).
  async recoverFromDisk() {
    const recovered = [];
    for (const rec of [...this.records.values()]) {
      if (!rec || rec.stage === 'done' || rec.stage === 'aborted') continue;
      const projectId = rec.projectId || '';
      const project = projectId ? this.projectStore?.get?.(projectId) : null;
      const team = projectId ? this.teamCoordinator?.getTeam?.(projectId) : null;
      const liveNewForRecovery = this.router?.registry?.sessions?.get?.(rec.newKey)
        || (rec.newSupervisorId ? this.teamCoordinator?.findLiveSessionByIdOrRef?.(rec.newSupervisorId, { allowFuzzy: false, projectId }) : null)
        || (rec.newName ? this.teamCoordinator?.findLiveSessionByIdOrRef?.(rec.newName, { allowFuzzy: false, projectId }) : null)
        || null;
      if (rec.isSupervisorHandoff && team && liveNewForRecovery) {
        this.teamCoordinator?.syncSupervisorIdIfDrifted?.(projectId, team, liveNewForRecovery, sessionProjectIdentity(liveNewForRecovery));
      }
      const currentSupId = team?.supervisorId || '';
      const liveNewSupId = liveNewForRecovery ? sessionProjectIdentity(liveNewForRecovery) : '';

      // Case 1: teams.json ALREADY switched to newSupervisorId (even if crash occurred while handovers.json was still `switching`)
      // -> NEVER roll back to old Supervisor; idempotently complete remaining post-switch steps.
      if (rec.isSupervisorHandoff && rec.newSupervisorId && (currentSupId === rec.newSupervisorId || (liveNewSupId && currentSupId === liveNewSupId))) {
        const liveNew = liveNewForRecovery;
        const liveOld = this.router?.registry?.sessions?.get?.(rec.oldKey)
          || (rec.expectedOldSupervisorId ? this.teamCoordinator?.findLiveSessionByIdOrRef?.(rec.expectedOldSupervisorId, { allowFuzzy: false, projectId }) : null)
          || null;

        await this.completePostSwitchSteps({
          id: rec.id,
          projectId,
          targetProject: project,
          oldKey: rec.oldKey,
          oldName: rec.oldName,
          oldSession: liveOld || (rec.oldKey ? { key: rec.oldKey, name: rec.oldName, tmuxSession: rec.oldTmuxSession || rec.oldName } : null),
          newKey: liveNew?.key || rec.newKey,
          newName: liveNew?.name || rec.newName,
          nextName: rec.nextName,
          liveNew,
          expectedOldSupervisorId: rec.expectedOldSupervisorId,
          newSupervisorId: rec.newSupervisorId,
          isSupervisorHandoff: true,
          brief: rec.brief,
          checkpointPath: rec.checkpointPath,
          saveToProjectContext: rec.saveToProjectContext,
          archiveOld: rec.archiveOld,
          killOld: rec.killOld,
          stage: rec.stage,
          milestoneWritten: rec.milestoneWritten,
          oldReleased: rec.oldReleased,
          eventsReplayed: rec.eventsReplayed,
          activationSent: rec.activationSent,
          startedAt: rec.startedAt,
        }, { reason: 'crash_recovery_forward' });
        recovered.push({ id: rec.id, action: 'completed_forward' });
        continue;
      }

      // Case 2: persisted supervisorId is STILL expectedOldSupervisorId (covers launching, qa, AND switching-before-setSupervisor crash!)
      // -> Safely abort, release locks, replay deferred events back to old Supervisor, allowing immediate retry.
      rec.stage = 'aborted';
      rec.updatedAt = Date.now();
      this.records.set(rec.id, rec);
      this.saveRecords();
      this.lockedOldKeys.delete(rec.oldKey);
      this.lockedNewKeys.delete(rec.newKey);
      if (projectId) this.lockedProjectIds.delete(projectId);
      if (rec.isSupervisorHandoff && rec.nextName) {
        this.teamCoordinator?.trackPendingSupervisorName?.(rec.nextName, false);
      }
      if (projectId) {
        const liveOld = this.router?.registry?.sessions?.get?.(rec.oldKey)
          || (rec.expectedOldSupervisorId ? this.teamCoordinator?.findLiveSessionByIdOrRef?.(rec.expectedOldSupervisorId, { allowFuzzy: false, projectId }) : null)
          || null;
        if (liveOld && typeof this.teamCoordinator?.flushDeferredHandoffEvents === 'function') {
          await this.teamCoordinator.flushDeferredHandoffEvents(projectId, liveOld).catch(() => {});
        }
      }
      log('warn', 'handoff.recovery.aborted_to_old', { id: rec.id, projectId, oldName: rec.oldName, prevStage: rec.stage });
      recovered.push({ id: rec.id, action: 'aborted_to_old' });
    }
    return recovered;
  }

  isHandingOff(sessionOrKey) {
    const key = typeof sessionOrKey === 'string' ? sessionOrKey : sessionOrKey?.key;
    if (!key) return false;
    return this.lockedOldKeys.has(key) || this.lockedNewKeys.has(key);
  }

  isProjectHandingOff(projectId) {
    if (!projectId) return false;
    return this.lockedProjectIds.has(projectId);
  }

  isOldLocked(sessionOrKey) {
    const key = typeof sessionOrKey === 'string' ? sessionOrKey : sessionOrKey?.key;
    if (!key) return false;
    return this.lockedOldKeys.has(key);
  }

  activeList() {
    return [...this.active.values()].map((h) => ({
      id: h.id,
      projectId: h.targetProject?.id || null,
      oldKey: h.oldKey,
      oldName: h.oldName,
      newKey: h.newKey,
      newName: h.newName,
      stage: h.stage,
      round: h.round,
      maxQaRounds: h.maxQaRounds,
      startedAt: h.startedAt,
    }));
  }

  close() {
    for (const t of this.autoHandoffTimers.values()) clearTimeout(t);
    this.autoHandoffTimers.clear();
    for (const d of this.pendingDrafts.values()) {
      if (d.timer) clearTimeout(d.timer);
      d.resolve('');
    }
    this.pendingDrafts.clear();
    for (const h of this.active.values()) {
      if (h.timer) clearTimeout(h.timer);
    }
    this.active.clear();
    this.lockedOldKeys.clear();
    this.lockedNewKeys.clear();
    this.lockedProjectIds.clear();
    this.router?.registry?.off?.('turn_end', this.onTurnEndBound);
    this.router?.registry?.off?.('removed', this.onRemovedBound);
  }

  hasBlockingTeamWork(session) {
    const projRes = this.projectStore?.resolveForSession?.(session);
    const projectId = projRes?.projectId;
    if (!projectId) return false;
    const team = this.teamCoordinator?.getTeam?.(projectId);
    if (!team) return false;
    const sid = sessionProjectIdentity(session);
    const isSup = Boolean(team.supervisorId && team.supervisorId === sid);
    if (!isSup) return false;
    const tasks = Array.isArray(team.tasks) ? team.tasks : [];
    if (tasks.some((t) => t && (t.status === 'in_progress' || t.status === 'review'))) return true;
    const escalations = Array.isArray(team.escalations) ? team.escalations : [];
    if (escalations.some((e) => e && !e.resolved)) return true;
    const councils = Array.isArray(team.councils) ? team.councils : [];
    if (councils.some((c) => c && (c.status === 'open' || c.status === 'escalated'))) return true;
    return false;
  }

  async requestOldLeaderDraft(session, { project = null, gitInfo = null, hasMachineSnapshot = true } = {}) {
    if (!session?.key || typeof this.router?.deliver !== 'function') return '';
    const prompt = buildOldLeaderDraftPrompt({ sourceName: session.name, project, gitInfo, hasMachineSnapshot });
    return new Promise((resolve) => {
      const done = (text) => {
        const cur = this.pendingDrafts.get(session.key);
        if (cur) {
          if (cur.timer) clearTimeout(cur.timer);
          this.pendingDrafts.delete(session.key);
        }
        resolve(text);
      };
      const timer = setTimeout(() => {
        log('warn', 'handoff.draft_timeout', { session: session.name, timeoutMs: this.draftTimeoutMs });
        done('');
      }, this.draftTimeoutMs);
      this.pendingDrafts.set(session.key, { resolve: done, timer });
      Promise.resolve(this.router.deliver(session, prompt)).catch((err) => {
        log('warn', 'handoff.draft_deliver_failed', { session: session.name, message: err.message });
        done('');
      });
    });
  }

  async launchSuccessorSession(session, {
    targetProject,
    isSupervisorHandoff,
    body = {},
    launchPrompt,
  }) {
    const agent = String(body.agent || session.kind || 'agy').trim();
    let targetCwd = String(body.cwd || session.cwd || targetProject?.rootCwd || '~').trim() || '~';
    let worktree = null;
    if (body.useWorktree) {
      const wtBase = targetProject?.rootCwd || session.cwd;
      worktree = await createProjectWorktree(wtBase, body.name || session.name);
      targetCwd = worktree.path;
    }
    const taken = new Set(this.router.registry.list().map((s) => s.tmuxSession));
    const nextName = String(body.name || '').trim() || suggestSuccessorName(session.tmuxSession || session.name, taken);
    const defaultModel = (!body.model && !body.effort && agent === 'agy')
      ? (isSupervisorHandoff
        ? this.teamCoordinator.defaultLeaderAgyModel()
        : this.teamCoordinator.defaultWorkerAgyModel({ projectId: targetProject?.id || '' }))
      : '';
    const defaultEffort = !body.effort
      ? (isSupervisorHandoff
        ? this.teamCoordinator.defaultLeaderEffort({ agent })
        : (agent === 'agy'
          ? (defaultModel ? DEFAULT_WORKER_AGY_EFFORT : '')
          : this.teamCoordinator.defaultNonLeadEffort({ agent })))
      : '';
    if (isSupervisorHandoff) this.teamCoordinator.trackPendingSupervisorName(nextName, true);
    let created;
    let liveNew;
    try {
      created = await this.router.api.new({
        name: nextName,
        agent,
        cwd: targetCwd,
        prompt: launchPrompt,
        resume: 'new',
        model: body.model || defaultModel,
        effort: body.effort || defaultEffort,
        keepDefaultModel: isSupervisorHandoff,
        yolo: true,
      });
      liveNew = this.router.registry.sessions.get(created.key) || created;
      if (targetProject) {
        this.projectStore.assign(liveNew, targetProject.id);
      }
    } catch (err) {
      if (isSupervisorHandoff) this.teamCoordinator.trackPendingSupervisorName(nextName, false);
      throw err;
    }
    return { created, liveNew, worktree, nextName };
  }

  async releaseOldSession(session, { killOld = true, archiveOld = true } = {}) {
    if (!session) return false;
    let archivedOld = false;
    if (killOld) {
      this.btwMgr?.unlinkParent?.(session.key);
      await this.router.tmux.killSession(session.tmuxSession, { key: session.key }).catch(() => {});
      this.queueMgr?.delete?.(session.key);
      const hid = this.getHiddenSet();
      const id = this.sessionHideId(session);
      if (id && hid.delete(id)) this.saveHiddenSet(hid);
      await this.router.registry.poll().catch(() => {});
      archivedOld = true;
    } else if (archiveOld !== false) {
      const hid = this.getHiddenSet();
      const id = this.sessionHideId(session);
      if (id) {
        hid.add(id);
        this.saveHiddenSet(hid);
        archivedOld = true;
      }
    }
    return archivedOld;
  }

  async executeHandoffLaunch(session, body = {}) {
    const projRes = this.projectStore.resolveForSession(session);
    const project = projRes.projectId ? this.projectStore.get(projRes.projectId) : null;
    const brief = String(body?.brief || '').trim();
    if (!brief) throw new HandoffError(400, '交接简报内容不能为空。');
    const targetProjectId = body.projectId === undefined ? (project?.id || null) : (body.projectId || null);
    const targetProject = targetProjectId ? this.projectStore.get(targetProjectId) : null;
    const existingTeam = targetProject ? this.teamCoordinator.getTeam(targetProject.id) : null;
    if (targetProject && existingTeam) {
      this.teamCoordinator.syncSupervisorIdIfDrifted?.(targetProject.id, existingTeam, session, sessionProjectIdentity(session));
    }
    const isSupervisorHandoff = Boolean(existingTeam && existingTeam.supervisorId === sessionProjectIdentity(session));

    if (targetProject?.id && this.isProjectHandingOff(targetProject.id)) {
      throw new HandoffError(409, `项目 ${targetProject.name} 当前已有一笔进行中的交接，请等待签收或中止后再试。`);
    }
    if (session?.key && this.isHandingOff(session.key)) {
      throw new HandoffError(409, `会话 ${session.name} 当前正在交接中，禁止并发重复交接。`);
    }

    const useInteractive = body.interactive === true
      && this.interactiveEnabled
      && this.maxQaRounds > 0
      && Boolean(session?.key);

    if (useInteractive) {
      return this.startInteractiveHandoff(session, {
        ...body,
        brief,
        targetProject,
        isSupervisorHandoff,
      });
    }

    const cachedTurns = session.transcript ? this.getCachedTurns(session) : null;
    const health = computeSessionHealth(session, cachedTurns, { softCap: this.softContextCap });
    const snap = body.includeSnapshot !== false
      ? await buildHandoffSnapshot({
        session,
        project: targetProject,
        teamCoordinator: this.teamCoordinator,
        gpuRegistry: this.gpuRegistry,
        health,
        persist: Boolean(targetProject?.rootCwd),
      }).catch(() => ({ checkpointPath: '', markdown: '' }))
      : { checkpointPath: '', markdown: '' };

    const combinedBrief = snap.markdown ? `${snap.markdown}\n\n${brief}` : brief;
    const launchPrompt = buildHandoffLaunchPrompt({
      sourceName: session.name,
      project: targetProject,
      brief: combinedBrief,
      projectInstructions: targetProject?.instructions || '',
      userNote: body.userNote || '',
    });
    let launched;
    try {
      launched = await this.launchSuccessorSession(session, {
        targetProject,
        isSupervisorHandoff,
        body,
        launchPrompt,
      });
      if (targetProject && isSupervisorHandoff) {
        await this.teamCoordinator.setSupervisor(targetProject.id, launched.liveNew.key, { injectProtocol: false });
        const freshNew = this.router.registry.sessions.get(launched.liveNew.key) || launched.liveNew;
        const teamAfter = this.teamCoordinator.getTeam(targetProject.id);
        if (teamAfter && freshNew) {
          this.teamCoordinator.syncSupervisorIdIfDrifted?.(targetProject.id, teamAfter, freshNew, sessionProjectIdentity(freshNew));
          this.projectStore.assign(freshNew, targetProject.id);
        }
      }
    } finally {
      if (isSupervisorHandoff && launched?.nextName) {
        this.teamCoordinator.trackPendingSupervisorName(launched.nextName, false);
      }
    }
    if (targetProject && body.saveToProjectContext !== false) {
      this.projectStore.appendMilestone(targetProject.id, buildHandoffMilestoneEntry({
        sourceName: session.name,
        successorName: launched.liveNew.name,
        brief,
      }));
    }
    const archivedOld = await this.releaseOldSession(session, {
      killOld: Boolean(body.killOld),
      archiveOld: body.archiveOld !== false,
    });
    if (targetProject && isSupervisorHandoff) {
      const postPollNew = this.router.registry.sessions.get(launched.liveNew.key) || launched.liveNew;
      const teamPostPoll = this.teamCoordinator.getTeam(targetProject.id);
      if (teamPostPoll && postPollNew) {
        this.teamCoordinator.syncSupervisorIdIfDrifted?.(targetProject.id, teamPostPoll, postPollNew, sessionProjectIdentity(postPollNew));
        this.projectStore.assign(postPollNew, targetProject.id);
      }
    }
    this.broadcast({ immediate: true });
    if (targetProject) this.notifyHandoffCompleted(targetProject, { handoverId: '', mode: 'direct' });
    return { created: launched.created, liveNew: launched.liveNew, worktree: launched.worktree, archivedOld, checkpointPath: snap.checkpointPath || '' };
  }

  notifyHandoffCompleted(project, meta = {}) {
    if (!project || !this.onHandoffCompleted) return;
    try {
      const ret = this.onHandoffCompleted(project, meta);
      if (ret && typeof ret.catch === 'function') {
        ret.catch((err) => log('warn', 'handoff.completed_hook', { projectId: project.id, message: err?.message || String(err) }));
      }
    } catch (err) {
      log('warn', 'handoff.completed_hook', { projectId: project.id, message: err?.message || String(err) });
    }
  }

  async startInteractiveHandoff(session, {
    brief,
    targetProject = null,
    isSupervisorHandoff = false,
    maxQaRounds = this.maxQaRounds,
    saveToProjectContext = true,
    archiveOld = true,
    killOld = this.autoHandoffKillOld,
    userNote = '',
    snapshotMarkdown = '',
    checkpointPath = '',
    ...launchBody
  }) {
    const projectId = targetProject?.id || '';
    if (projectId && this.isProjectHandingOff(projectId)) {
      throw new HandoffError(409, `项目 ${targetProject.name} 已存在进行中的交接。`);
    }
    const oldKey = session.key;
    const expectedOldSupervisorId = isSupervisorHandoff ? sessionProjectIdentity(session) : '';
    const id = `ho_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    this.lockedOldKeys.add(oldKey);
    if (projectId) this.lockedProjectIds.add(projectId);

    let snapMd = snapshotMarkdown;
    let cpPath = checkpointPath;
    if (!snapMd) {
      const cachedTurns = session.transcript ? this.getCachedTurns(session) : null;
      const health = computeSessionHealth(session, cachedTurns, { softCap: this.softContextCap });
      const snap = await buildHandoffSnapshot({
        session,
        project: targetProject,
        teamCoordinator: this.teamCoordinator,
        gpuRegistry: this.gpuRegistry,
        health,
        handoverId: id,
        persist: Boolean(targetProject?.rootCwd),
      }).catch(() => ({ checkpointPath: '', markdown: '' }));
      snapMd = snap.markdown || '';
      cpPath = snap.checkpointPath || '';
    }

    const launchPrompt = buildInteractiveHandoffLaunchPrompt({
      handoverId: id,
      sourceName: session.name,
      project: targetProject,
      brief,
      snapshotMarkdown: snapMd,
      projectInstructions: targetProject?.instructions || '',
      userNote,
      maxQaRounds,
    });

    let launched;
    try {
      launched = await this.launchSuccessorSession(session, {
        targetProject,
        isSupervisorHandoff,
        body: launchBody,
        launchPrompt,
      });
    } catch (err) {
      this.lockedOldKeys.delete(oldKey);
      if (projectId) this.lockedProjectIds.delete(projectId);
      throw err;
    }

    const newKey = launched.liveNew.key;
    const newSupervisorId = isSupervisorHandoff ? sessionProjectIdentity(launched.liveNew) : '';
    this.lockedNewKeys.add(newKey);
    const state = {
      id,
      projectId,
      expectedOldSupervisorId,
      newSupervisorId,
      oldKey,
      oldName: session.name,
      oldSession: session,
      newKey,
      newName: launched.liveNew.name,
      nextName: launched.nextName,
      liveNew: launched.liveNew,
      targetProject,
      isSupervisorHandoff,
      brief,
      checkpointPath: cpPath,
      saveToProjectContext,
      archiveOld,
      killOld,
      stage: 'qa',
      qaSubstage: 'waiting_new_turn',
      round: 0,
      ackReminders: 0,
      maxQaRounds,
      milestoneWritten: false,
      oldReleased: false,
      eventsReplayed: false,
      activationSent: false,
      startedAt: Date.now(),
      timer: null,
      qaHistory: [],
      finalized: false,
    };
    this.active.set(id, state);
    this.persistState(state);
    this.armQaTimer(state);
    log('info', 'handoff.interactive.started', {
      id,
      oldSession: session.name,
      newSession: launched.liveNew.name,
      maxQaRounds,
      isSupervisorHandoff,
      checkpointPath: cpPath,
    });
    this.broadcast({ immediate: true });
    return {
      created: launched.created,
      liveNew: launched.liveNew,
      worktree: launched.worktree,
      archivedOld: false,
      interactive: true,
      handoverId: id,
      checkpointPath: cpPath,
    };
  }

  armQaTimer(state) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.finalized) return;
      // Timeout without explicit [HANDOFF_ACK <handoverId>] MUST ABORT & preserve old Supervisor (never hijack!).
      log('warn', 'handoff.interactive.timeout_abort', {
        id: state.id,
        stage: state.stage,
        qaSubstage: state.qaSubstage,
        round: state.round,
        oldSession: state.oldName,
        newSession: state.newName,
      });
      this.abortInteractiveHandoff(state, 'timeout_without_explicit_ack').catch((err) => {
        log('warn', 'handoff.abort_error', { id: state.id, message: err.message });
      });
    }, this.qaTimeoutMs);
    state.timer.unref?.();
  }

  async handleTurnEnd(session, turn) {
    if (!session?.key) return;
    const pendingDraft = this.pendingDrafts.get(session.key);
    if (pendingDraft) {
      const replyText = extractTurnReplyText(turn, session.lastText || '');
      pendingDraft.resolve(extractOldLeaderBrief(replyText));
      return;
    }

    for (const state of [...this.active.values()]) {
      if (state.finalized || state.stage !== 'qa') continue;
      if (state.qaSubstage === 'waiting_new_turn' && session.key === state.newKey) {
        const replyText = extractTurnReplyText(turn, session.lastText || '');
        const directive = parseHandoffDirective(replyText, state.id);
        if (directive.type === 'ack') {
          await this.finalizeInteractiveHandoff(state, { reason: 'explicit_ack' });
          return;
        }
        const liveOld = this.router.registry.sessions.get(state.oldKey);
        if (directive.type === 'ask' && state.round < state.maxQaRounds && liveOld) {
          state.round += 1;
          state.qaSubstage = 'waiting_old_answer';
          state.qaHistory.push({ round: state.round, question: directive.question, answer: '' });
          this.armQaTimer(state);
          const qaPrompt = buildOldLeaderQaPrompt({
            newName: state.newName,
            round: state.round,
            maxRounds: state.maxQaRounds,
            question: directive.question,
          });
          log('info', 'handoff.interactive.ask', {
            id: state.id,
            round: state.round,
            maxRounds: state.maxQaRounds,
            from: state.newName,
            to: state.oldName,
          });
          try {
            await this.router.deliver(liveOld, qaPrompt);
          } catch (err) {
            log('warn', 'handoff.interactive.ask_deliver_failed', { id: state.id, message: err.message });
            await this.abortInteractiveHandoff(state, 'old_deliver_failed');
          }
          return;
        }

        // Plain prose reply without explicit `[HANDOFF_ACK <handoverId>]` NEVER triggers switch!
        // Send at most 1 explicit ACK reminder; if still unacknowledged, abort & preserve old Supervisor.
        const liveNew = this.router.registry.sessions.get(state.newKey);
        if (state.ackReminders < 1 && liveNew) {
          state.ackReminders += 1;
          this.armQaTimer(state);
          try {
            await this.router.deliver(liveNew, buildAckRequiredPrompt({ handoverId: state.id, sourceName: state.oldName }));
          } catch {
            await this.abortInteractiveHandoff(state, 'ack_reminder_failed');
          }
          return;
        }
        await this.abortInteractiveHandoff(state, 'missing_explicit_ack');
        return;
      }

      if (state.qaSubstage === 'waiting_old_answer' && session.key === state.oldKey) {
        const answerText = extractTurnReplyText(turn, session.lastText || '').slice(0, 4000);
        const lastQa = state.qaHistory.at(-1);
        if (lastQa) lastQa.answer = answerText;
        const liveNew = this.router.registry.sessions.get(state.newKey);
        if (!liveNew) {
          await this.abortInteractiveHandoff(state, 'new_session_gone');
          return;
        }
        state.qaSubstage = 'waiting_new_turn';
        this.armQaTimer(state);
        const replyPrompt = buildNewLeaderQaReplyPrompt({
          handoverId: state.id,
          sourceName: state.oldName,
          round: state.round,
          maxRounds: state.maxQaRounds,
          answer: answerText || '（旧 Leader 未返回文字内容）',
        });
        log('info', 'handoff.interactive.answer', {
          id: state.id,
          round: state.round,
          from: state.oldName,
          to: state.newName,
        });
        try {
          await this.router.deliver(liveNew, replyPrompt);
        } catch (err) {
          log('warn', 'handoff.interactive.reply_deliver_failed', { id: state.id, message: err.message });
          await this.abortInteractiveHandoff(state, 'new_deliver_failed');
        }
        return;
      }
    }
  }

  async handleSessionRemoved(session) {
    if (!session?.key) return;
    const pendingDraft = this.pendingDrafts.get(session.key);
    if (pendingDraft) pendingDraft.resolve('');

    for (const state of [...this.active.values()]) {
      if (state.finalized) continue;
      if (session.key === state.newKey && state.stage === 'qa') {
        await this.abortInteractiveHandoff(state, 'new_session_removed');
      } else if (session.key === state.oldKey && state.stage === 'qa') {
        // Old session died before ACK; wait for explicit ACK from new session (no blind cutover).
        log('warn', 'handoff.interactive.old_removed_during_qa', { id: state.id, oldName: state.oldName });
      }
    }
  }

  async abortInteractiveHandoff(state, reason = 'aborted') {
    if (state.finalized) return;
    state.finalized = true;
    state.stage = 'aborted';
    if (state.timer) clearTimeout(state.timer);
    this.active.delete(state.id);
    this.persistState(state);
    this.lockedOldKeys.delete(state.oldKey);
    this.lockedNewKeys.delete(state.newKey);
    if (state.projectId) this.lockedProjectIds.delete(state.projectId);
    if (state.isSupervisorHandoff && state.nextName) {
      this.teamCoordinator.trackPendingSupervisorName(state.nextName, false);
    }
    // Replay any deferred Supervisor events back to the surviving old Supervisor.
    if (state.projectId && typeof this.teamCoordinator?.flushDeferredHandoffEvents === 'function') {
      const liveOld = this.router.registry.sessions.get(state.oldKey);
      if (liveOld) {
        await this.teamCoordinator.flushDeferredHandoffEvents(state.projectId, liveOld).catch(() => {});
      }
    }
    log('warn', 'handoff.interactive.aborted', {
      id: state.id,
      reason,
      oldSession: state.oldName,
      newSession: state.newName,
    });
    this.broadcast({ immediate: true });
  }

  async finalizeInteractiveHandoff(state, { reason = 'explicit_ack' } = {}) {
    if (state.finalized) return;
    state.finalized = true;
    if (state.timer) clearTimeout(state.timer);
    this.active.delete(state.id);

    const projectId = state.targetProject?.id || state.projectId || '';
    const liveNew = this.router.registry.sessions.get(state.newKey) || state.liveNew;

    // Step 1: Verify persisted old Supervisor identity and live successor before switching.
    if (state.isSupervisorHandoff && projectId) {
      const team = this.teamCoordinator.getTeam(projectId);
      if (!team || !liveNew || !this.router.registry.sessions.has(liveNew.key)) {
        state.finalized = false;
        await this.abortInteractiveHandoff(state, 'successor_not_live');
        return;
      }
      const liveOld = this.router.registry.sessions.get(state.oldKey) || state.oldSession;
      if (liveOld) {
        this.teamCoordinator.syncSupervisorIdIfDrifted?.(projectId, team, liveOld, sessionProjectIdentity(liveOld));
      }
      const oldMatches = !state.expectedOldSupervisorId
        || team.supervisorId === state.expectedOldSupervisorId
        || Boolean(liveOld && sessionProjectIdentity(liveOld) === team.supervisorId);
      if (!oldMatches) {
        state.finalized = false;
        await this.abortInteractiveHandoff(state, 'supervisor_drifted_before_switch');
        return;
      }
      state.stage = 'switching';
      this.persistState(state);

      // Step 2: Atomic Supervisor switch — NEVER swallow errors; verify persisted supervisorId!
      try {
        await this.teamCoordinator.setSupervisor(projectId, liveNew.key, { injectProtocol: false });
      } catch (err) {
        log('warn', 'handoff.set_supervisor_failed', { id: state.id, projectId, message: err.message });
        state.finalized = false;
        await this.abortInteractiveHandoff(state, 'set_supervisor_failed');
        return;
      }
      const latestNew = this.router.registry.sessions.get(state.newKey) || liveNew;
      const afterTeam = this.teamCoordinator.getTeam(projectId);
      if (afterTeam && latestNew) {
        this.teamCoordinator.syncSupervisorIdIfDrifted?.(projectId, afterTeam, latestNew, sessionProjectIdentity(latestNew));
        this.projectStore.assign(latestNew, projectId);
      }
      const expectedNewSupId = sessionProjectIdentity(latestNew);
      if (!afterTeam || afterTeam.supervisorId !== expectedNewSupId) {
        state.finalized = false;
        await this.abortInteractiveHandoff(state, 'supervisor_switch_verify_failed');
        return;
      }
      state.liveNew = latestNew;
      state.newSupervisorId = expectedNewSupId;
    }

    await this.completePostSwitchSteps(state, { reason });
  }

  async completePostSwitchSteps(state, { reason = 'explicit_ack' } = {}) {
    const projectId = state.targetProject?.id || state.projectId || '';
    const liveNew = this.router.registry.sessions.get(state.newKey) || state.liveNew;
    try {
      // Step 3: Release old session (after Supervisor cutover is durably verified in teams.json)
      state.stage = 'releasing_old';
      this.persistState(state);

      if (state.targetProject && state.saveToProjectContext !== false && !state.milestoneWritten) {
        const existingCtx = this.projectStore.readContext(state.targetProject.id)?.content || '';
        const marker = `<!-- handoff:${state.id} -->`;
        if (!existingCtx.includes(marker)) {
          const entry = `${buildHandoffMilestoneEntry({
            sourceName: state.oldName,
            successorName: liveNew?.name || state.newName,
            brief: state.brief,
          })}\n${marker}`;
          this.projectStore.appendMilestone(state.targetProject.id, entry);
        }
        state.milestoneWritten = true;
        this.persistState(state);
      }

      if (!state.oldReleased) {
        // Cancel any passive eventWaiters held by the old Supervisor before terminating its tmux.
        if (projectId && typeof this.teamCoordinator?.clearEventWaiters === 'function') {
          this.teamCoordinator.clearEventWaiters(projectId);
        }
        const liveOld = this.router.registry.sessions.get(state.oldKey) || state.oldSession;
        await this.releaseOldSession(liveOld, {
          killOld: Boolean(state.killOld),
          archiveOld: state.archiveOld !== false,
        });
        const hideId = this.sessionHideId(liveOld);
        if (hideId) this.autoHandoffDone.add(hideId);
        state.oldReleased = true;
        this.persistState(state);
      }

      // Re-sync supervisorId after releaseOldSession's registry.poll() in case liveNew just bound its conversationId.
      const postPollNew = this.router.registry.sessions.get(state.newKey) || liveNew;
      if (state.isSupervisorHandoff && projectId && postPollNew) {
        const teamPostPoll = this.teamCoordinator?.getTeam?.(projectId);
        if (teamPostPoll) {
          this.teamCoordinator?.syncSupervisorIdIfDrifted?.(projectId, teamPostPoll, postPollNew, sessionProjectIdentity(postPollNew));
          this.projectStore?.assign?.(postPollNew, projectId);
          state.newSupervisorId = teamPostPoll.supervisorId || state.newSupervisorId;
          state.liveNew = postPollNew;
        }
      }

      // Step 4: Replay deferred Supervisor events and immediately activate the new Leader!
      state.stage = 'replaying_events';
      this.persistState(state);

      // Unlock new Leader BEFORE replaying events/activation so TeamCoordinator doesn't guard it out.
      this.lockedOldKeys.delete(state.oldKey);
      this.lockedNewKeys.delete(state.newKey);
      if (projectId) this.lockedProjectIds.delete(projectId);

      if (projectId && liveNew && !state.eventsReplayed) {
        let replayOk = true;
        if (typeof this.teamCoordinator?.flushDeferredHandoffEvents === 'function') {
          try {
            const replayRes = await this.teamCoordinator.flushDeferredHandoffEvents(projectId, liveNew);
            if (replayRes && (replayRes.ok === false || (Number(replayRes.remaining) || 0) > 0 || (Number(replayRes.failed) || 0) > 0)) {
              replayOk = false;
            }
          } catch (err) {
            replayOk = false;
            log('warn', 'handoff.replay_events_failed', { id: state.id, projectId, message: err?.message || String(err) });
          }
        }
        if (replayOk) {
          state.eventsReplayed = true;
          this.persistState(state);
        } else {
          state.stage = 'replaying_events';
          state.lastError = 'deferred_events_replay_pending';
          this.persistState(state);
          return;
        }
      }

      if (liveNew && !state.activationSent) {
        const activationId = `ho_act:${state.id}`;
        const team = projectId ? this.teamCoordinator?.getTeam?.(projectId) : null;
        const alreadySent = Boolean(team && typeof this.teamCoordinator?.hasDeliveredDispatch === 'function' && this.teamCoordinator.hasDeliveredDispatch(projectId, activationId));
        if (!alreadySent) {
          if (typeof this.router?.deliver !== 'function') {
            state.stage = 'replaying_events';
            state.lastError = 'activation_deliverer_missing';
            this.persistState(state);
            return;
          }
          const isAutorun = team?.autorun?.state === 'running';
          const delegateNote = state.isSupervisorHandoff ? `\n${DELEGATE_FIRST_REMINDER}` : '';
          const activationMsg = isAutorun
            ? `[DISPATCH_ID: ${activationId}]\n[AUTORUN HANDOFF COMPLETE ${state.id}] 切权已完成且旧主管 \`${state.oldName}\` 已释放。当前项目处于 AUTORUN 模式（目标：${team.autorun.goal || '持续收敛'}，波次 ${team.autorun.waveCount}/${team.autorun.maxWaves}）。请立即基于权威快照继续推进下一波，不要停在 idle！${delegateNote}`
            : `[DISPATCH_ID: ${activationId}]\n[HANDOFF COMPLETE ${state.id}] 原子切权已完成且旧主管 \`${state.oldName}\` 已释放。你现在是项目唯一正式主管，请立即推进待办任务或响应用户。${delegateNote}`;
          let deliverOk = false;
          try {
            const delivRes = await this.router.deliver(liveNew, activationMsg);
            deliverOk = !(delivRes === false || (delivRes && typeof delivRes === 'object' && delivRes.ok === false));
          } catch (err) {
            deliverOk = false;
            log('warn', 'handoff.activation_failed', { id: state.id, projectId, activationId, message: err?.message || String(err) });
          }
          if (!deliverOk) {
            state.stage = 'replaying_events';
            state.lastError = 'activation_delivery_failed';
            this.persistState(state);
            return;
          }
          if (projectId && typeof this.teamCoordinator?.markDeliveredDispatch === 'function') {
            this.teamCoordinator.markDeliveredDispatch(projectId, activationId);
          }
        }
        state.activationSent = true;
        state.lastError = '';
        this.persistState(state);
      }

      // Step 5: Mark done
      state.stage = 'done';
      this.persistState(state);
      if (projectId && typeof this.teamCoordinator?.recordAutorunHandoff === 'function') {
        this.teamCoordinator.recordAutorunHandoff(projectId, state.id);
      }
      const completedProject = state.targetProject || (projectId ? this.projectStore.get(projectId) : null);
      if (completedProject) this.notifyHandoffCompleted(completedProject, { handoverId: state.id, mode: 'interactive', reason });
      log('info', 'handoff.interactive.completed', {
        id: state.id,
        reason,
        rounds: state.round || 0,
        oldSession: state.oldName,
        newSession: liveNew?.name || state.newName,
      });
    } finally {
      this.lockedOldKeys.delete(state.oldKey);
      this.lockedNewKeys.delete(state.newKey);
      if (projectId) this.lockedProjectIds.delete(projectId);
      if (state.isSupervisorHandoff && state.nextName) {
        this.teamCoordinator?.trackPendingSupervisorName?.(state.nextName, false);
      }
      this.broadcast({ immediate: true });
    }
  }

  async maybeAutoHandoff(session, { fromAutorun = false } = {}) {
    if (!session || session.kind === 'shell') return null;
    if (!fromAutorun && !this.autoHandoffEnabled) return null;
    const live = this.router.registry.sessions.get(session.key) || session;
    if (this.isHandingOff(live.key)) return null;
    const projRes0 = this.projectStore.resolveForSession(live);
    const projectId0 = projRes0?.projectId || '';
    if (projectId0 && this.isProjectHandingOff(projectId0)) return null;

    const hideId = this.sessionHideId(live);
    if (!hideId || this.autoHandoffDone.has(hideId) || this.autoHandoffInflight.has(hideId)) return null;
    if (this.getHiddenSet().has(hideId)) return null;

    const team0 = projectId0 ? this.teamCoordinator?.getTeam?.(projectId0) : null;
    const isSup0 = Boolean(team0 && team0.supervisorId === sessionProjectIdentity(live));
    // Support PASSIVE_IDLE for Supervisors holding a passive `fmuxctl team wait` background listener!
    if (isSup0) {
      if (!isSupervisorPassivelyIdle(live, { team: team0, liveSessions: this.router.registry.list() })) return null;
    } else {
      if (live.status !== 'idle' || live.dialog) return null;
      if ((live.footerTaskCount || 0) > 0 || runningTasks(live).length > 0) return null;
    }

    if (this.queueMgr.serialize(live).length > 0) return null;
    if (this.btwMgr.liveState().byBranch.has(live.key)) return null;
    const badge = this.teamCoordinator.sessionBadge(live);
    if (badge?.isReviewer || badge?.discussing || badge?.escalatedCouncil) return null;
    if (this.hasBlockingTeamWork(live)) return null;

    const cachedTurns = live.transcript ? this.getCachedTurns(live) : null;
    const health = computeSessionHealth(live, cachedTurns, {
      softCap: this.softContextCap,
      criticalRatio: this.autorunHandoffRatio,
    });
    if (fromAutorun) {
      if (health.pressure !== 'critical') return null;
    } else {
      if (health.pressure !== 'high' && health.pressure !== 'critical') return null;
    }

    this.autoHandoffInflight.add(hideId);
    try {
      const screen = await this.router.tmux.capture(live.key, { history: 0 }).catch(() => '');
      if (findDialog(screen) || hasAgyPromptDraft(screen) || looksWorking(screen)) return null;
      const latest = this.router.registry.sessions.get(live.key);
      if (!latest || latest.dialog || this.queueMgr.serialize(latest).length > 0) return null;
      if (this.hasBlockingTeamWork(latest)) return null;

      const projRes = this.projectStore.resolveForSession(latest);
      const project = projRes.projectId ? this.projectStore.get(projRes.projectId) : null;
      const existingTeam = project ? this.teamCoordinator.getTeam(project.id) : null;
      const isSupervisor = Boolean(existingTeam && existingTeam.supervisorId === sessionProjectIdentity(latest));
      const ctx = project ? this.projectStore.readContext(project.id) : { content: '' };
      const turns = latest.transcript ? this.getCachedTurns(latest).turns : [];
      const gitInfo = latest.cwd ? await readProjectGitInfo(latest.cwd).catch(() => null) : null;

      const preSnap = await buildHandoffSnapshot({
        session: latest,
        project,
        teamCoordinator: this.teamCoordinator,
        gpuRegistry: this.gpuRegistry,
        health,
        persist: Boolean(project?.rootCwd),
      }).catch(() => ({ checkpointPath: '', markdown: '' }));

      let brief = '';
      if (isSupervisor && this.interactiveEnabled) {
        this.lockedOldKeys.add(latest.key);
        if (project?.id) this.lockedProjectIds.add(project.id);
        try {
          brief = await this.requestOldLeaderDraft(latest, {
            project,
            gitInfo,
            hasMachineSnapshot: Boolean(preSnap.markdown),
          });
        } finally {
          this.lockedOldKeys.delete(latest.key);
          if (project?.id) this.lockedProjectIds.delete(project.id);
        }
      }
      if (!brief) {
        const gen = await generateHandoffBrief(latest, {
          project,
          projectContext: ctx.content || '',
          turns,
          gitInfo,
          cfg: this.webCfg.autoHandoffDeepSeek === false
            ? { ...this.cfg, highlight: { ...(this.cfg.highlight || {}), enabled: false } }
            : this.cfg,
        });
        brief = gen.brief;
      }

      const postBrief = this.router.registry.sessions.get(live.key);
      if (!postBrief || postBrief.dialog || this.queueMgr.serialize(postBrief).length > 0 || this.hasBlockingTeamWork(postBrief)) {
        return null;
      }
      if (isSupervisor) {
        if (!isSupervisorPassivelyIdle(postBrief, { team: existingTeam, liveSessions: this.router.registry.list() })) return null;
      } else {
        if (postBrief.status !== 'idle' || runningTasks(postBrief).length > 0 || (postBrief.footerTaskCount || 0) > 0) return null;
      }
      const postScreen = await this.router.tmux.capture(postBrief.key, { history: 0 }).catch(() => '');
      if (findDialog(postScreen) || hasAgyPromptDraft(postScreen) || looksWorking(postScreen)) return null;

      const useInteractive = isSupervisor && this.interactiveEnabled && this.maxQaRounds > 0;
      const result = await this.executeHandoffLaunch(postBrief, {
        brief,
        snapshotMarkdown: preSnap.markdown || '',
        checkpointPath: preSnap.checkpointPath || '',
        includeSnapshot: false, // already built above
        saveToProjectContext: true,
        archiveOld: true,
        killOld: this.autoHandoffKillOld,
        interactive: useInteractive,
        userNote: useInteractive
          ? '长对话上下文压力达到换壳红线，系统已启动新旧 Leader 显式 ACK 交互式交接。'
          : '长对话上下文压力达到换壳红线，系统已完成结构化摘要交接并归档旧会话。',
      });
      if (!useInteractive) {
        this.autoHandoffDone.add(hideId);
      }
      log('info', 'web.auto_handoff', {
        source: latest.name,
        successor: result.liveNew?.name || result.created?.name || '',
        interactive: useInteractive,
        fromAutorun,
        turns: health.turnCount,
        contextTokens: health.contextTokens,
        ratio: health.ratio,
      });
      return result;
    } catch (err) {
      log('warn', 'web.auto_handoff_failed', { session: live.name, message: err.message });
      return null;
    } finally {
      this.autoHandoffInflight.delete(hideId);
    }
  }

  scheduleAutoHandoff(session) {
    if (!this.autoHandoffEnabled || !session?.key || session.kind === 'shell') return;
    if (this.isHandingOff(session.key)) return;
    const hideId = this.sessionHideId(session);
    if (!hideId || this.autoHandoffDone.has(hideId) || this.autoHandoffInflight.has(hideId)) return;
    const cachedTurns = session.transcript ? this.getCachedTurns(session) : null;
    const health = computeSessionHealth(session, cachedTurns, {
      softCap: this.softContextCap,
      criticalRatio: this.autorunHandoffRatio,
    });
    if (health.pressure !== 'high' && health.pressure !== 'critical') return;
    if (this.autoHandoffTimers.has(session.key)) clearTimeout(this.autoHandoffTimers.get(session.key));
    const t = setTimeout(() => {
      this.autoHandoffTimers.delete(session.key);
      this.maybeAutoHandoff(session).catch(() => {});
    }, this.autoHandoffDelayMs);
    t.unref?.();
    this.autoHandoffTimers.set(session.key, t);
  }
}
