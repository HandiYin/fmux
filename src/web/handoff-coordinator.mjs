import { runningTasks } from '../agy-tasks.mjs';
import { findDialog, looksWorking } from '../screen.mjs';
import { DEFAULT_WORKER_AGY_EFFORT, hasAgyPromptDraft } from '../team.mjs';
import { log } from '../util.mjs';
import {
  buildHandoffLaunchPrompt,
  buildHandoffMilestoneEntry,
  buildInteractiveHandoffLaunchPrompt,
  buildNewLeaderQaReplyPrompt,
  buildOldLeaderDraftPrompt,
  buildOldLeaderQaPrompt,
  computeSessionHealth,
  extractOldLeaderBrief,
  generateHandoffBrief,
  parseHandoffDirective,
  suggestSuccessorName,
} from './handoff.mjs';
import { createProjectWorktree, readProjectGitInfo, sessionProjectIdentity } from './projects.mjs';

const DEFAULT_AUTO_HANDOFF_DELAY_MS = 5 * 60 * 1000; // 5 min human idle cooldown
const DEFAULT_MAX_QA_ROUNDS = 2;
const DEFAULT_DRAFT_TIMEOUT_MS = 60 * 1000;
const DEFAULT_QA_TIMEOUT_MS = 90 * 1000;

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
    queueMgr,
    btwMgr,
    cfg = {},
    webCfg = {},
    getCachedTurns,
    getHiddenSet,
    saveHiddenSet,
    sessionHideId,
    broadcast = () => {},
  }) {
    this.router = router;
    this.projectStore = projectStore;
    this.teamCoordinator = teamCoordinator;
    this.queueMgr = queueMgr;
    this.btwMgr = btwMgr;
    this.cfg = cfg;
    this.webCfg = webCfg;
    this.getCachedTurns = getCachedTurns;
    this.getHiddenSet = getHiddenSet;
    this.saveHiddenSet = saveHiddenSet;
    this.sessionHideId = sessionHideId;
    this.broadcast = broadcast;

    // Conservative defaults:
    // - autoHandoff is opt-in (false by default; suggest via UI badge instead of silently hijacking live sessions)
    // - when opted in, wait for a 5-minute human idle cooldown before initiating handoff
    // - interactive Leader-to-Leader Q&A (up to 2 rounds) before releasing old Leader
    this.autoHandoffEnabled = webCfg.autoHandoff === true;
    this.autoHandoffDelayMs = typeof webCfg.autoHandoffDelayMs === 'number'
      ? Math.max(0, webCfg.autoHandoffDelayMs)
      : DEFAULT_AUTO_HANDOFF_DELAY_MS;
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

    this.autoHandoffDone = new Set();
    this.autoHandoffInflight = new Set();
    this.autoHandoffTimers = new Map();

    // Active interactive handovers keyed by handover id
    this.active = new Map();
    // Pending draft requests keyed by old session key -> { resolve, timer }
    this.pendingDrafts = new Map();
    // Session keys currently locked in interactive handoff (old or new)
    this.lockedOldKeys = new Set();
    this.lockedNewKeys = new Set();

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

  isHandingOff(sessionOrKey) {
    const key = typeof sessionOrKey === 'string' ? sessionOrKey : sessionOrKey?.key;
    if (!key) return false;
    return this.lockedOldKeys.has(key) || this.lockedNewKeys.has(key);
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
    // Block auto-handoff if the Supervisor has active tasks in flight or unresolved human escalations
    const tasks = Array.isArray(team.tasks) ? team.tasks : [];
    if (tasks.some((t) => t && (t.status === 'in_progress' || t.status === 'review'))) return true;
    const escalations = Array.isArray(team.escalations) ? team.escalations : [];
    if (escalations.some((e) => e && !e.resolved)) return true;
    const councils = Array.isArray(team.councils) ? team.councils : [];
    if (councils.some((c) => c && (c.status === 'open' || c.status === 'escalated'))) return true;
    return false;
  }

  async requestOldLeaderDraft(session, { project = null, gitInfo = null } = {}) {
    if (!session?.key || typeof this.router?.deliver !== 'function') return '';
    const prompt = buildOldLeaderDraftPrompt({ sourceName: session.name, project, gitInfo });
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
      timer.unref?.();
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

  async releaseOldSession(session, { killOld = false, archiveOld = true } = {}) {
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
    if (!brief) throw new Error('交接简报内容不能为空。');
    const targetProjectId = body.projectId === undefined ? (project?.id || null) : (body.projectId || null);
    const targetProject = targetProjectId ? this.projectStore.get(targetProjectId) : null;
    const existingTeam = targetProject ? this.teamCoordinator.getTeam(targetProject.id) : null;
    const isSupervisorHandoff = Boolean(existingTeam && existingTeam.supervisorId === sessionProjectIdentity(session));

    const useInteractive = body.interactive === true
      && this.interactiveEnabled
      && this.maxQaRounds > 0
      && Boolean(session?.key)
      && !this.isHandingOff(session.key);

    if (useInteractive) {
      return this.startInteractiveHandoff(session, {
        ...body,
        brief,
        targetProject,
        isSupervisorHandoff,
      });
    }

    const launchPrompt = buildHandoffLaunchPrompt({
      sourceName: session.name,
      project: targetProject,
      brief,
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
        await this.teamCoordinator.setSupervisor(targetProject.id, launched.liveNew.key, { injectProtocol: false }).catch(() => {});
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
    this.broadcast({ immediate: true });
    return { created: launched.created, liveNew: launched.liveNew, worktree: launched.worktree, archivedOld };
  }

  async startInteractiveHandoff(session, {
    brief,
    targetProject = null,
    isSupervisorHandoff = false,
    maxQaRounds = this.maxQaRounds,
    saveToProjectContext = true,
    archiveOld = true,
    killOld = false,
    userNote = '',
    ...launchBody
  }) {
    const oldKey = session.key;
    this.lockedOldKeys.add(oldKey);
    const launchPrompt = buildInteractiveHandoffLaunchPrompt({
      sourceName: session.name,
      project: targetProject,
      brief,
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
      throw err;
    }

    const id = `ho_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const newKey = launched.liveNew.key;
    this.lockedNewKeys.add(newKey);
    const state = {
      id,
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
      saveToProjectContext,
      archiveOld,
      killOld,
      stage: 'waiting_new_turn',
      round: 0,
      maxQaRounds,
      startedAt: Date.now(),
      timer: null,
      qaHistory: [],
      finalized: false,
    };
    this.active.set(id, state);
    this.armQaTimer(state);
    log('info', 'handoff.interactive.started', {
      id,
      oldSession: session.name,
      newSession: launched.liveNew.name,
      maxQaRounds,
      isSupervisorHandoff,
    });
    this.broadcast({ immediate: true });
    return {
      created: launched.created,
      liveNew: launched.liveNew,
      worktree: launched.worktree,
      archivedOld: false,
      interactive: true,
      handoverId: id,
    };
  }

  armQaTimer(state) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.finalized) return;
      log('warn', 'handoff.interactive.timeout', {
        id: state.id,
        stage: state.stage,
        round: state.round,
        oldSession: state.oldName,
        newSession: state.newName,
      });
      this.finalizeInteractiveHandoff(state, { reason: 'timeout' }).catch((err) => {
        log('warn', 'handoff.finalize_error', { id: state.id, message: err.message });
      });
    }, this.qaTimeoutMs);
    state.timer.unref?.();
  }

  async handleTurnEnd(session, turn) {
    if (!session?.key) return;
    // 1) Resolve pending old-leader self-draft request first
    const pendingDraft = this.pendingDrafts.get(session.key);
    if (pendingDraft) {
      const replyText = extractTurnReplyText(turn, session.lastText || '');
      pendingDraft.resolve(extractOldLeaderBrief(replyText));
      return;
    }

    // 2) Drive active interactive Leader-to-Leader Q&A state machine
    for (const state of [...this.active.values()]) {
      if (state.finalized) continue;
      if (state.stage === 'waiting_new_turn' && session.key === state.newKey) {
        const replyText = extractTurnReplyText(turn, session.lastText || '');
        const directive = parseHandoffDirective(replyText);
        const liveOld = this.router.registry.sessions.get(state.oldKey);
        if (directive.type === 'ask' && state.round < state.maxQaRounds && liveOld) {
          state.round += 1;
          state.stage = 'waiting_old_answer';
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
            await this.finalizeInteractiveHandoff(state, { reason: 'old_deliver_failed' });
          }
          return;
        }
        await this.finalizeInteractiveHandoff(state, {
          reason: directive.type === 'ack' ? 'ack' : (state.round >= state.maxQaRounds ? 'max_rounds' : 'implicit_ack'),
        });
        return;
      }

      if (state.stage === 'waiting_old_answer' && session.key === state.oldKey) {
        const answerText = extractTurnReplyText(turn, session.lastText || '').slice(0, 4000);
        const lastQa = state.qaHistory.at(-1);
        if (lastQa) lastQa.answer = answerText;
        const liveNew = this.router.registry.sessions.get(state.newKey);
        if (!liveNew) {
          await this.abortInteractiveHandoff(state, 'new_session_gone');
          return;
        }
        state.stage = 'waiting_new_turn';
        this.armQaTimer(state);
        const replyPrompt = buildNewLeaderQaReplyPrompt({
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
          await this.finalizeInteractiveHandoff(state, { reason: 'new_deliver_failed' });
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
      if (session.key === state.newKey) {
        // Successor died before ACK -> rollback & keep old Leader alive!
        await this.abortInteractiveHandoff(state, 'new_session_removed');
      } else if (session.key === state.oldKey) {
        // Old session disappeared mid-Q&A -> promote new Leader immediately
        await this.finalizeInteractiveHandoff(state, { reason: 'old_session_removed' });
      }
    }
  }

  async abortInteractiveHandoff(state, reason = 'aborted') {
    if (state.finalized) return;
    state.finalized = true;
    if (state.timer) clearTimeout(state.timer);
    this.active.delete(state.id);
    this.lockedOldKeys.delete(state.oldKey);
    this.lockedNewKeys.delete(state.newKey);
    if (state.isSupervisorHandoff && state.nextName) {
      this.teamCoordinator.trackPendingSupervisorName(state.nextName, false);
    }
    log('warn', 'handoff.interactive.aborted', {
      id: state.id,
      reason,
      oldSession: state.oldName,
      newSession: state.newName,
    });
    this.broadcast({ immediate: true });
  }

  async finalizeInteractiveHandoff(state, { reason = 'ack' } = {}) {
    if (state.finalized) return;
    state.finalized = true;
    if (state.timer) clearTimeout(state.timer);
    this.active.delete(state.id);
    try {
      const liveNew = this.router.registry.sessions.get(state.newKey) || state.liveNew;
      if (state.targetProject && state.isSupervisorHandoff && liveNew) {
        await this.teamCoordinator.setSupervisor(state.targetProject.id, liveNew.key, { injectProtocol: false }).catch(() => {});
      }
      if (state.targetProject && state.saveToProjectContext !== false) {
        this.projectStore.appendMilestone(state.targetProject.id, buildHandoffMilestoneEntry({
          sourceName: state.oldName,
          successorName: liveNew?.name || state.newName,
          brief: state.brief,
        }));
      }
      const liveOld = this.router.registry.sessions.get(state.oldKey) || state.oldSession;
      await this.releaseOldSession(liveOld, {
        killOld: Boolean(state.killOld),
        archiveOld: state.archiveOld !== false,
      });
      const hideId = this.sessionHideId(liveOld);
      if (hideId) this.autoHandoffDone.add(hideId);
      log('info', 'handoff.interactive.completed', {
        id: state.id,
        reason,
        rounds: state.round,
        oldSession: state.oldName,
        newSession: liveNew?.name || state.newName,
      });
    } finally {
      this.lockedOldKeys.delete(state.oldKey);
      this.lockedNewKeys.delete(state.newKey);
      if (state.isSupervisorHandoff && state.nextName) {
        this.teamCoordinator.trackPendingSupervisorName(state.nextName, false);
      }
      this.broadcast({ immediate: true });
    }
  }

  async maybeAutoHandoff(session) {
    if (!this.autoHandoffEnabled || !session || session.kind === 'shell') return null;
    const live = this.router.registry.sessions.get(session.key) || session;
    if (this.isHandingOff(live.key)) return null;
    const hideId = this.sessionHideId(live);
    if (!hideId || this.autoHandoffDone.has(hideId) || this.autoHandoffInflight.has(hideId)) return null;
    if (this.getHiddenSet().has(hideId)) return null;
    if (live.status !== 'idle' || live.dialog) return null;
    if ((live.footerTaskCount || 0) > 0 || runningTasks(live).length > 0) return null;
    if (this.queueMgr.serialize(live).length > 0) return null;
    if (this.btwMgr.liveState().byBranch.has(live.key)) return null;
    const badge = this.teamCoordinator.sessionBadge(live);
    if (badge?.isReviewer || badge?.discussing || badge?.escalatedCouncil) return null;
    if (this.hasBlockingTeamWork(live)) return null;

    const cachedTurns = live.transcript ? this.getCachedTurns(live) : null;
    const health = computeSessionHealth(live, cachedTurns);
    if (health.pressure !== 'high') return null;

    this.autoHandoffInflight.add(hideId);
    try {
      const screen = await this.router.tmux.capture(live.key, { history: 0 }).catch(() => '');
      if (findDialog(screen) || hasAgyPromptDraft(screen) || looksWorking(screen)) return null;
      const latest = this.router.registry.sessions.get(live.key);
      if (!latest || latest.status !== 'idle' || latest.dialog || this.queueMgr.serialize(latest).length > 0) return null;
      if (this.hasBlockingTeamWork(latest)) return null;

      const projRes = this.projectStore.resolveForSession(latest);
      const project = projRes.projectId ? this.projectStore.get(projRes.projectId) : null;
      const existingTeam = project ? this.teamCoordinator.getTeam(project.id) : null;
      const isSupervisor = Boolean(existingTeam && existingTeam.supervisorId === sessionProjectIdentity(latest));
      const ctx = project ? this.projectStore.readContext(project.id) : { content: '' };
      const turns = latest.transcript ? this.getCachedTurns(latest).turns : [];
      const gitInfo = latest.cwd ? await readProjectGitInfo(latest.cwd).catch(() => null) : null;

      // Prefer old Leader's own full-context self-draft when interactive mode is enabled;
      // fall back cleanly to DeepSeek/local summary on timeout or non-interactive sessions.
      let brief = '';
      if (isSupervisor && this.interactiveEnabled) {
        this.lockedOldKeys.add(latest.key);
        try {
          brief = await this.requestOldLeaderDraft(latest, { project, gitInfo });
        } finally {
          this.lockedOldKeys.delete(latest.key);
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

      // Re-verify session is STILL idle, dialog-free, queue-empty, and draft-free after async brief prep
      const postBrief = this.router.registry.sessions.get(live.key);
      if (
        !postBrief
        || postBrief.status !== 'idle'
        || postBrief.dialog
        || runningTasks(postBrief).length > 0
        || (postBrief.footerTaskCount || 0) > 0
        || this.queueMgr.serialize(postBrief).length > 0
        || this.hasBlockingTeamWork(postBrief)
      ) {
        return null;
      }
      const postScreen = await this.router.tmux.capture(postBrief.key, { history: 0 }).catch(() => '');
      if (findDialog(postScreen) || hasAgyPromptDraft(postScreen) || looksWorking(postScreen)) return null;

      const useInteractive = isSupervisor && this.interactiveEnabled && this.maxQaRounds > 0;
      const result = await this.executeHandoffLaunch(postBrief, {
        brief,
        saveToProjectContext: true,
        archiveOld: true,
        killOld: this.autoHandoffKillOld,
        interactive: useInteractive,
        userNote: useInteractive
          ? '长对话上下文压力达到 high，系统已启动新旧 Leader 交互式交接（签收后再释放旧会话）。'
          : '长对话上下文压力达到 high，系统已完成摘要交接并归档旧会话。',
      });
      if (!useInteractive) {
        this.autoHandoffDone.add(hideId);
      }
      log('info', 'web.auto_handoff', {
        source: latest.name,
        successor: result.liveNew?.name || result.created?.name || '',
        interactive: useInteractive,
        turns: health.turnCount,
        bytes: health.fileBytes,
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
    const health = computeSessionHealth(session, cachedTurns);
    if (health.pressure !== 'high') return;
    if (this.autoHandoffTimers.has(session.key)) clearTimeout(this.autoHandoffTimers.get(session.key));
    const t = setTimeout(() => {
      this.autoHandoffTimers.delete(session.key);
      this.maybeAutoHandoff(session).catch(() => {});
    }, this.autoHandoffDelayMs);
    t.unref?.();
    this.autoHandoffTimers.set(session.key, t);
  }
}
