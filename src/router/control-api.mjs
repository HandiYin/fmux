import path from 'node:path';
import { listTasks, readTaskLog, runningTasks } from '../agy-tasks.mjs';
import { detectSessionAttention } from '../attention.mjs';
import { expandHome } from '../util.mjs';

// Local control API exposed over the Unix socket / named pipe for fmuxctl and the concierge.
export function createControlApi(router) {
  const summary = (s) => {
    const teamBadge = router.team?.sessionBadge?.(s) || null;
    const attention = detectSessionAttention({
      session: s,
      dialog: s.dialog || null,
      teamBadge,
      lastText: s.lastText || '',
    });
    return {
      name: s.name,
      tmuxSession: s.tmuxSession || s.name,
      key: s.key,
      unitId: s.unitId || 0,
      kind: s.kind,
      status: s.status,
      attention,
      dormant: Boolean(s.dormant),
      since: new Date(s.statusSince).toISOString(),
      stoppedAt: s.stoppedAt || 0,
      note: s.note,
      cwd: s.cwd,
      title: s.title,
      model: s.model || '',
      modelFamily: s.modelFamily || '',
      effort: s.effort || '',
      attached: router.attachedKey() === s.key,
      runningTasks: Math.max(runningTasks(s).length, s.footerTaskCount || 0),
      tasks: listTasks(s).slice(0, 10).map((t) => ({
        id: t.id, shortId: t.shortId, kind: t.kind, status: t.status, description: t.description,
        startedAt: t.startedAt, endedAt: t.endedAt, summary: t.summary, hasLog: Boolean(t.logFile),
      })),
      lastPrompt: String(s.lastPrompt || '').slice(0, 300),
      lastText: String(s.lastText || '').slice(0, 600),
    };
  };

  const resolveCallerScope = (params = {}) => {
    if (!params || params._crossProject) return null;
    const pane = String(params._callerPane || '').trim();
    if (!pane || !router.projectStore?.resolveForSession) return null;
    const all = router.registry?.list ? router.registry.list() : [];
    const caller = all.find((s) => s.key === pane || s.paneId === pane || s.tmuxSession === pane || s.name === pane);
    if (!caller) return null;
    const res = router.projectStore.resolveForSession(caller);
    if (!res?.projectId) return null;
    const proj = router.projectStore.get?.(res.projectId) || null;
    return {
      projectId: res.projectId,
      projectName: proj?.name || res.projectId,
      callerSession: caller,
    };
  };

  const assertSessionInScope = (scope, session, action = '操作') => {
    if (!scope || !session || !router.projectStore?.resolveForSession) return;
    const targetPid = router.projectStore.resolveForSession(session)?.projectId || '';
    if (targetPid && targetPid !== scope.projectId) {
      const targetName = router.projectStore.get?.(targetPid)?.name || targetPid;
      const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止跨项目${action}属于项目「${targetName}」的会话「${session.name}」。`);
      err.statusCode = 403;
      throw err;
    }
  };

  const resolveScopedTeamProject = (params = {}, { project = '', sessionRef = '', cwd = '' } = {}) => {
    const scope = resolveCallerScope(params);
    if (!scope) return router.team.resolveProject({ projectRef: project, sessionRef, cwd });
    if (project) {
      const requested = router.team.resolveProject({ projectRef: project });
      if (requested.id !== scope.projectId) {
        const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止跨项目访问项目「${requested.name}」。`);
        err.statusCode = 403;
        throw err;
      }
      return requested;
    }
    return router.team.resolveProject({ projectRef: scope.projectId });
  };

  return {
    ls: async (params = {}) => {
      const { stable = false, all = false } = params;
      const scope = resolveCallerScope(params);
      let list = stable && router.registry.listStable ? router.registry.listStable() : router.registry.list();
      if (scope && !all) {
        list = list.filter((s) => router.projectStore?.resolveForSession?.(s)?.projectId === scope.projectId);
      }
      return list.map((s, idx) => (stable ? { ...summary(s), unitId: idx + 1 } : summary(s)));
    },
    status: async () => ({
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - router.startedAt) / 1000),
      sessions: router.registry.sessions.size,
      attached: router.store.get('attached')?.name || null,
      chatKnown: Boolean(router.chatId),
      conciergeRunning: Boolean(router.concierge?.child),
      liveCards: router.live.size,
      localKeyboardActive: router.localActive(),
    }),
    peek: async (params = {}) => {
      const { ref, lines = 40 } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '查看屏幕');
      const screen = await router.tmux.capture(session.key, { history: Math.max(0, lines - 50) });
      return { ...summary(session), screen: screen.split('\n').slice(-lines).join('\n') };
    },
    send: async (params = {}) => {
      const { ref, text, council = false, internal = false } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '发送消息');
      if (session.status === 'blocked') throw new Error(`${session.name} is waiting on a dialog; answer it with "fmuxctl keys" first`);
      const hook = !internal ? router.team?.onHumanMessage?.(session, text, { council: Boolean(council) }) : null;
      await router.deliver(session, hook?.augmentedText || text);
      return { sent: session.name, note: 'the reply will show up in the chat as a card' };
    },
    keys: async (params = {}) => {
      const { ref, keys } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '发送按键');
      await router.tmux.sendKeys(session.key, keys);
      return { sent: session.name, keys };
    },
    attach: async (params = {}) => {
      const { ref } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '切换会话');
      await router.attach(session);
      return { attached: session.name };
    },
    detach: async () => {
      await router.detach();
      return { attached: null };
    },
    history: async (opts) => {
      if (opts && (opts.agent || opts.limit || opts.offset || opts.q != null || opts.cwd)) {
        if (router.history.listConversations) return router.history.listConversations(opts);
        const all = router.history.recentConversations();
        const ag = String(opts.agent || '').trim().toLowerCase();
        const needle = String(opts.q || '').trim().toLowerCase();
        const rootCwd = opts.cwd ? path.resolve(expandHome(String(opts.cwd).trim())) : '';
        const filtered = all.filter((c) => {
          if (ag && ag !== 'all' && c.agent !== ag) return false;
          if (rootCwd) {
            const cDir = c.cwd ? path.resolve(expandHome(String(c.cwd))) : '';
            const rel = cDir ? path.relative(rootCwd, cDir) : '..';
            if (!cDir || (cDir !== rootCwd && (rel.startsWith('..') || path.isAbsolute(rel)))) return false;
          }
          if (!needle) return true;
          return `${c.title || ''} ${c.lastPrompt || ''} ${c.cwd || ''} ${c.id || ''}`.toLowerCase().includes(needle);
        });
        const offset = Math.max(0, Number(opts.offset) || 0);
        const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
        return {
          agent: ag || 'all',
          cwd: rootCwd || '',
          total: filtered.length,
          offset,
          limit,
          hasMore: offset + limit < filtered.length,
          conversations: filtered.slice(offset, offset + limit),
        };
      }
      return router.history.recentConversations();
    },
    form: async () => ({ messageId: await router.post(router.newSessionForm()) }),
    new: async ({ name, agent, cwd, prompt, resume, exactResume = false, model = '', effort = '', keepDefaultModel = false, yolo = true, attach = true }) => {
      const normAgent = String(agent || '').trim();
      const autoModel = (!keepDefaultModel && !model && !effort && normAgent === 'agy' && router.team?.defaultWorkerAgyModel)
        ? router.team.defaultWorkerAgyModel({ cwd })
        : '';
      const finalModel = model || autoModel;
      const autoEffort = (!keepDefaultModel && !effort && router.team?.defaultNonLeadEffort)
        ? (normAgent === 'agy'
          ? (autoModel ? router.team.defaultNonLeadEffort({ agent: normAgent }) : '')
          : router.team.defaultNonLeadEffort({ agent: normAgent }))
        : '';
      const finalEffort = effort || autoEffort;
      const session = await router.createSession({ name, agent, cwd, prompt, resume, exactResume, model: finalModel, effort: finalEffort, keepDefaultModel, yolo });
      if (attach) await router.attach(session);
      const stable = router.registry.listStable ? router.registry.listStable() : router.registry.list();
      const idx = stable.findIndex((s) => s.key === session.key);
      return { ...summary(session), unitId: idx >= 0 ? idx + 1 : (session.unitId || stable.length || 1) };
    },
    kill: async (params = {}) => {
      const { ref } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '终止会话');
      await router.tmux.killSession(session.tmuxSession, { key: session.key });
      return { killed: session.tmuxSession };
    },
    rename: async (params = {}) => {
      const { ref, tmuxName = '', sessionTitle = '' } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '重命名会话');
      return router.renameSession(session, { tmuxName, sessionTitle });
    },
    notify: async ({ title = 'fmux', text }) => {
      const session = router.attachedSession();
      const rootId = session ? await router.sessionRoot(session) : await router.sendDashboard();
      return { messageId: await router.notifyThread(session, `**${title}**\n${text}`, rootId) };
    },
    dashboard: async () => ({ messageId: await router.sendDashboard() }),
    handoff: async (params = {}) => {
      const scope = resolveCallerScope(params);
      if (scope && params.from) assertSessionInScope(scope, router.need(params.from), '读取跨项目交接源');
      if (scope && params.to) assertSessionInScope(scope, router.need(params.to), '推送跨项目交接目标');
      return router.handoff(params);
    },
    tasks: async (params = {}) => {
      const { ref, taskId, lines = 40 } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '查看后台任务日志');
      const tasks = listTasks(session);
      const selected = taskId
        ? tasks.find((t) => t.id === taskId || t.shortId === taskId)
        : (tasks.find((t) => t.status === 'running' && t.logFile) || tasks.find((t) => t.logFile) || tasks[0] || null);
      return {
        ...summary(session),
        selectedTaskId: selected?.id || null,
        log: selected ? readTaskLog(selected, { maxLines: Math.max(1, lines) }) : '',
      };
    },
    show: async (params = {}) => {
      const { ref, terminal = false, tasks = false } = params;
      const scope = resolveCallerScope(params);
      const session = router.need(ref);
      assertSessionInScope(scope, session, '展示会话卡片');
      const messageId = await (tasks ? router.sendTasks(session) : terminal ? router.sendTerminal(session) : router.sendPeek(session));
      return { messageId };
    },
    'gpu.ls': async () => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      await router.gpu.poll({ forceGongji: true });
      return router.gpu.snapshot();
    },
    'gpu.register': async (params) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      return router.gpu.register(params);
    },
    'gpu.heartbeat': async ({ id, ...rest }) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      return router.gpu.heartbeat(id, rest);
    },
    'gpu.release': async (params) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      return router.gpu.release(params);
    },
    'ops.ls': async () => (router.ops ? router.ops.snapshot() : { heartbeats: [], goals: [] }),
    'team.status': async (params = {}) => {
      const { project = '', cwd = '', all = false } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      if (all) {
        if (scope) {
          const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止查看全项目 team.status --all。`);
          err.statusCode = 403;
          throw err;
        }
        return { teams: router.team.snapshotAll() };
      }
      const p = resolveScopedTeamProject(params, { project, cwd });
      return router.team.snapshotProject(p.id);
    },
    'team.supervisor': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', spawn = false, name = '', agent = 'agy', prompt = '', injectProtocol = true } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef, cwd });
      if (spawn) return router.team.spawnSupervisor(p.id, { name, agent, prompt });
      return router.team.setSupervisor(p.id, sessionRef, { injectProtocol });
    },
    'team.spawn': async (params = {}) => {
      const { project = '', cwd = '', name = '', agent = 'codex', role = '', prompt = '', taskId = '', taskTitle = '', model = '', effort = '', useWorktree = false, injectContext = true, spawnedBy = 'supervisor', force = false } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, cwd });
      return router.team.spawnWorker(p.id, { name, agent, role, prompt, taskId, taskTitle, model, effort, useWorktree, injectContext, spawnedBy, force });
    },
    'team.retire': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', reason = '', force = false, actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.retireWorker(p.id, workerRef, { reason, force, actor });
    },
    'team.revive': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', prompt = '', actor = 'Supervisor', force = false } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.reviveWorker(p.id, workerRef, { prompt, actor, force });
    },
    'team.assign': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', taskId = '', title = '', instruction = '', force = false, actor = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.assignTask({ projectId: p.id, workerRef, taskId, title, instruction, force, actor });
    },
    'team.report': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', taskId = '', status = 'done', summary = '', artifacts = [], evidence = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const effectiveProject = scope ? resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd }).id : project;
      return router.team.reportProgress({ projectId: effectiveProject, cwd, workerRef, taskId, status, summary, artifacts, evidence });
    },
    'team.inspect': async (params = {}) => {
      const { project = '', workerRef = '', turns = 2, screen = false, lines = 40 } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const effectiveProject = scope ? resolveScopedTeamProject(params, { project }).id : project;
      return router.team.inspectWorker({ projectId: effectiveProject, workerRef, turns, screen, lines });
    },
    'team.board.add': async (params = {}) => {
      const { project = '', cwd = '', title = '', description = '', assignee = '', dependsOn = [], deliverable = '', deliverTo = '', status = 'todo', actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: assignee, cwd });
      return router.team.addTask(p.id, { title, description, assignee, dependsOn, deliverable, deliverTo, status, actor });
    },
    'team.board.update': async (params = {}) => {
      const { project = '', cwd = '', taskId = '', title, description, status, summary, assignee, dependsOn, deliverable, deliverTo, artifacts, evidence, resetRounds = false, actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: assignee || '', cwd });
      return router.team.updateTask(p.id, taskId, { title, description, status, summary, assignee, dependsOn, deliverable, deliverTo, artifacts, evidence, resetRounds }, { actor });
    },
    'team.board.delete': async (params = {}) => {
      const { project = '', cwd = '', taskId = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, cwd });
      return router.team.deleteTask(p.id, taskId);
    },
    'team.ask_user': async (params = {}) => {
      const { project = '', cwd = '', from = '', taskId = '', question = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const effectiveProject = scope ? resolveScopedTeamProject(params, { project, sessionRef: from, cwd }).id : project;
      return router.team.askUser({ projectId: effectiveProject, cwd, from, taskId, question });
    },
    'team.ask': async (params = {}) => {
      const { project = '', cwd = '', fromRef = '', toRef = '', taskId = '', question = '', force = false } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const effectiveProject = scope ? resolveScopedTeamProject(params, { project, sessionRef: fromRef, cwd }).id : project;
      return router.team.askPeer({ projectId: effectiveProject, cwd, fromRef, toRef, taskId, question, force });
    },
    'team.council.open': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', topic = '', brief = '', taskIds = [], gateProject = false, hardGate = true, phase = '', propositionId = '', model = '', maxRounds = null, actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: sessionRef || actor, cwd });
      return router.team.openCouncil(p.id, { topic, brief, taskIds, gateProject, hardGate, phase, propositionId, model, maxRounds, actor });
    },
    'team.council.verdict': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', fromRef = '', councilId = '', verdict = '', summary = '', actor = 'Reviewer' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: sessionRef || fromRef || actor, cwd });
      return router.team.submitCouncilVerdict(p.id, councilId, { verdict, summary, actor, fromRef: fromRef || sessionRef || '' });
    },
    'team.council.respond': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', councilId = '', response = '', escalate = false, actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: sessionRef || actor, cwd });
      return router.team.respondCouncil(p.id, councilId, { response, escalate, actor });
    },
    'team.council.decide': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', councilId = '', decision = 'approve', note = '', actor = 'user' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: sessionRef || actor, cwd });
      return router.team.decideCouncil(p.id, councilId, { decision, note, actor });
    },
    'team.ledger.add': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', kind = 'fact', text = '', source = '', actor = 'Supervisor' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: sessionRef || actor, cwd });
      return router.team.addLedgerEntry(p.id, { kind, text, source, actor });
    },
    'team.ledger.rm': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', entryId = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef, cwd });
      return router.team.removeLedgerEntry(p.id, entryId);
    },
    'team.watchdog': async ({ stallIdleMs } = {}) => {
      if (!router.team) throw new Error('Team coordinator is not initialized');
      return { ok: true, alerts: await router.team.runWatchdog(stallIdleMs ? { stallIdleMs } : {}) };
    },
    'team.wait': async (params = {}, ctx = {}) => {
      const { project = '', cwd = '', sessionRef = '', timeoutMs = 1800000, since = 0 } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef, cwd });
      return router.team.waitSupervisorEvents(p.id, { timeoutMs, since, sessionRef, signal: ctx?.signal || null });
    },
    'team.config': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', autoDispatch, autoCouncil, autoCouncilMode, maxAutoRounds, reviewerModel, codexReviewerEnabled, codexReviewerModel, councilMaxRounds } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef, cwd });
      return router.team.setAutoDispatch(p.id, autoDispatch, { maxAutoRounds, reviewerModel, codexReviewerEnabled, codexReviewerModel, councilMaxRounds, autoCouncil, autoCouncilMode });
    },
    'team.takeover': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', active = true, notifySupervisor = true } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.setHumanTakeover(p.id, workerRef, active, { notifySupervisor });
    },
    'team.role': async (params = {}) => {
      const { project = '', cwd = '', workerRef = '', role = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.setMemberRole(p.id, workerRef, role);
    },
  };
}
