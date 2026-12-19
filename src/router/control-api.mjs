import fs from 'node:fs';
import path from 'node:path';
import { listTasks, readTaskLog, runningTasks } from '../agy-tasks.mjs';
import { detectSessionAttention } from '../attention.mjs';
import { pick } from '../match.mjs';
import { extractActiveSubagents } from '../registry.mjs';
import { expandHome } from '../util.mjs';
import { resolveGitCommonRoot, sessionProjectIdentity } from '../web/projects.mjs';

const MAX_ANCESTOR_DEPTH = 16;

// Read a process's parent PID straight from /proc/<pid>/stat (no external commands, no content hashes).
export function readProcPpid(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return 0;
  try {
    const stat = fs.readFileSync(`/proc/${id}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return 0;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : 0;
  } catch {
    return 0;
  }
}

// Walk from `pid` up through ppid at most maxDepth times (self + maxDepth ancestors), stopping on
// cycles/dead pids. `readPpid` is injectable so unit tests can cover deep/cyclic process trees.
export function collectAncestorPids(pid, { maxDepth = MAX_ANCESTOR_DEPTH, readPpid = readProcPpid } = {}) {
  const out = [];
  const seen = new Set();
  let cur = Number(pid);
  for (let depth = 0; depth <= maxDepth; depth++) {
    if (!Number.isInteger(cur) || cur <= 0 || seen.has(cur)) break;
    seen.add(cur);
    out.push(cur);
    if (depth === maxDepth) break;
    cur = Number(readPpid(cur)) || 0;
  }
  return out;
}

// Match the nearest ancestor PID (including the starting PID) against live sessions' pane/agent PIDs.
export function findSessionByAncestorPid(pid, sessions = [], opts = {}) {
  const pids = collectAncestorPids(pid, opts);
  for (const candidate of pids) {
    const match = (Array.isArray(sessions) ? sessions : []).find(
      (s) => Number(s?.panePid) === candidate || Number(s?.agentPid) === candidate,
    );
    if (match) return match;
  }
  return null;
}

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
    const activeSubagents = Array.isArray(s.activeSubagents) ? s.activeSubagents : extractActiveSubagents(s);
    const activeSubagentCount = Number.isFinite(Number(s.activeSubagentCount))
      ? Number(s.activeSubagentCount)
      : activeSubagents.length;
    const allTasks = listTasks(s);
    const runningTaskList = allTasks.filter((t) => t && t.status === 'running');
    const finishedTaskList = allTasks.filter((t) => !t || t.status !== 'running');
    const visibleTasks = runningTaskList.length >= 10
      ? runningTaskList
      : [...runningTaskList, ...finishedTaskList.slice(0, 10 - runningTaskList.length)];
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
      isSuperadmin: Boolean(router.projectStore?.isSuperadmin?.(s)),
      title: s.title,
      model: s.model || '',
      modelFamily: s.modelFamily || '',
      effort: s.effort || '',
      attached: router.attachedKey() === s.key,
      runningTasks: Math.max(runningTasks(s).length, s.footerTaskCount || 0),
      activeSubagentCount,
      activeSubagents,
      tasks: visibleTasks.map((t) => ({
        id: t.id, shortId: t.shortId, kind: t.kind, status: t.status, description: t.description,
        startedAt: t.startedAt, endedAt: t.endedAt, summary: t.summary, hasLog: Boolean(t.logFile),
        subagentType: t.subagentType || '',
        subagentRole: t.subagentRole || '',
        subagentModel: t.subagentModel || '',
      })),
      lastPrompt: String(s.lastPrompt || '').slice(0, 300),
      lastText: String(s.lastText || '').slice(0, 600),
    };
  };

  const normDirPath = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    const expanded = expandHome(s);
    if (!path.isAbsolute(expanded)) return path.resolve(expanded);
    try { return fs.realpathSync(expanded); } catch { return path.resolve(expanded); }
  };

  const isSameOrInsidePath = (child, root) => {
    if (!child || !root) return false;
    if (child === root) return true;
    const rel = path.relative(root, child);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  };

  const isCwdAllowedInScope = (scope, rawCwd, { allowWorktree = false } = {}) => {
    const root = normDirPath(scope?.rootCwd);
    if (!root) return false;
    const target = normDirPath(rawCwd);
    if (!target) return false;
    if (isSameOrInsidePath(target, root)) return true;
    if (allowWorktree) {
      const gitCommon = resolveGitCommonRoot(target);
      if (gitCommon && isSameOrInsidePath(gitCommon, root)) return true;
    }
    return false;
  };

  const forbidden = (message) => Object.assign(new Error(message), { statusCode: 403 });

  const scopeFromSession = (caller) => {
    if (!caller || !router.projectStore?.resolveForSession) return null;
    const res = router.projectStore.resolveForSession(caller);
    if (!res?.projectId) return null;
    const proj = router.projectStore.get?.(res.projectId) || null;
    return {
      projectId: res.projectId,
      projectName: proj?.name || res.projectId,
      rootCwd: proj?.rootCwd || '',
      callerSession: caller,
    };
  };

  const scopeFromCwd = (rawCwd) => {
    const cwd = String(rawCwd || '').trim();
    if (!cwd || !router.projectStore?.resolveForSession) return null;
    const res = router.projectStore.resolveForSession({ cwd });
    if (!res?.projectId) return null;
    const proj = router.projectStore.get?.(res.projectId) || null;
    return {
      projectId: res.projectId,
      projectName: proj?.name || res.projectId,
      rootCwd: proj?.rootCwd || '',
      callerSession: null,
    };
  };

  const resolveCallerScope = (params = {}) => {
    if (!params) return null;
    const pane = String(params._callerPane || '').trim();
    const all = router.registry?.list ? router.registry.list() : [];

    // The client PID lets us verify real ancestry via /proc (blocks `env -u TMUX_PANE -u FMUX_SESSION`).
    const callerPid = Number(params._callerPid);
    const ancestor = Number.isInteger(callerPid) && callerPid > 0
      ? findSessionByAncestorPid(callerPid, all)
      : null;

    // Unknown/forged _callerPane must never escalate to privileged host (`null`).
    // However, shared agent daemons (such as Codex 0.179.0 `codex app-server`) inherit a stale
    // TMUX_PANE from when the daemon first started and run tool calls outside any tmux pane's
    // process tree. When no tmux pane ancestor exists AND `_callerCwd` resolves to a registered
    // project, bind strictly to that project's scope instead of blocking legitimate project work;
    // otherwise fail closed with 403.
    let claimed = null;
    if (pane) {
      claimed = all.find((s) => s.key === pane || s.paneId === pane || s.tmuxSession === pane || s.name === pane) || null;
      if (!claimed) {
        if (!ancestor && params._callerCwd) {
          const cwdScope = scopeFromCwd(params._callerCwd);
          if (cwdScope) return cwdScope;
        }
        throw forbidden(`严格项目隔离拦截：调用者窗格「${pane}」不是当前运行的已知会话，拒绝按宿主权限放行。`);
      }
    }

    if (ancestor && claimed && ancestor.key !== claimed.key) {
      throw forbidden(`严格项目隔离拦截：声称的窗格「${claimed.name || claimed.key}」与进程祖先所属会话「${ancestor.name || ancestor.key}」不一致，拒绝伪造调用者身份。`);
    }

    const caller = claimed || ancestor;
    if (caller) {
      if (router.projectStore?.isSuperadmin?.(caller)) {
        // Explicitly authorized super-admin sessions may cross project boundaries, but only when
        // the real /proc ancestor PID verifies the caller (unless no PID was supplied at all).
        const hasCallerPid = params._callerPid !== undefined
          && params._callerPid !== null
          && String(params._callerPid).trim() !== '';
        if (!hasCallerPid || (ancestor && ancestor.key === caller.key)) return null;
        throw forbidden(`严格项目隔离拦截：超管会话「${caller.name || caller.key}」未通过进程祖先校验，拒绝放行宿主权限。`);
      }
      return scopeFromSession(caller);
    }

    // Fallback: with no pane and no matching ancestor session, a cwd inside a registered project root
    // (or one of its git worktrees) still binds the caller to that project.
    if (!pane && !ancestor && params._callerCwd) {
      return scopeFromCwd(params._callerCwd);
    }
    return null;
  };

  const isSessionInScope = (scope, session) => {
    if (!scope || !session) return true;
    const targetPid = router.projectStore?.resolveForSession?.(session)?.projectId || '';
    if (targetPid) return targetPid === scope.projectId;
    const team = router.team?.getTeam?.(scope.projectId);
    if (!team) return false;
    const sid = sessionProjectIdentity(session);
    return Boolean(sid && (team.supervisorId === sid || team.members?.[sid]));
  };

  const assertSessionInScope = (scope, session, action = '操作') => {
    if (!scope || !session || !router.projectStore?.resolveForSession) return;
    if (isSessionInScope(scope, session)) return;
    const targetPid = router.projectStore.resolveForSession(session)?.projectId || '';
    const targetName = targetPid ? (router.projectStore.get?.(targetPid)?.name || targetPid) : '未归属/全局';
    const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止跨项目${action}属于项目「${targetName}」的会话「${session.name}」。`);
    err.statusCode = 403;
    throw err;
  };

  const needInScope = (scope, ref, action = '操作') => {
    if (!scope) return router.need(ref);
    const text = String(ref ?? '').trim();
    const allList = router.registry.list();
    const scopedList = allList.filter((s) => isSessionInScope(scope, s));
    if (!text) {
      throw new Error(`no session fits "${ref}". Sessions: ${scopedList.map((s) => s.name).join(', ') || 'none'}`);
    }
    if (/^\d+$/.test(text)) {
      const match = scopedList[Number(text) - 1] || null;
      if (match) return match;
      throw new Error(`no session fits "${ref}". Sessions: ${scopedList.map((s) => s.name).join(', ') || 'none'}`);
    }
    const exactScoped = scopedList.filter((s) => s.key === text || s.paneId === text || s.name === text || s.tmuxSession === text);
    if (exactScoped.length === 1) return exactScoped[0];
    if (exactScoped.length > 1) {
      throw new Error(`"${ref}" fits several sessions: ${exactScoped.map((s) => s.name).join(', ')}. Ask the owner which one.`);
    }
    const pickedScoped = pick(text, scopedList, (s) => [[s.name, 1], [s.title, 0.9], [path.basename(s.cwd || ''), 0.5], [s.kind, 0.4]]);
    if (pickedScoped.match) return pickedScoped.match;
    if (pickedScoped.candidates.length) {
      throw new Error(`"${ref}" fits several sessions: ${pickedScoped.candidates.map((s) => s.name).join(', ')}. Ask the owner which one.`);
    }
    const globalMatch = router.registry.lookup ? router.registry.lookup(text).match : null;
    if (globalMatch) assertSessionInScope(scope, globalMatch, action);
    throw new Error(`no session fits "${ref}". Sessions: ${scopedList.map((s) => s.name).join(', ') || 'none'}`);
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
      if (scope && all) {
        const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止使用 ls --all 查看其他项目会话。`);
        err.statusCode = 403;
        throw err;
      }
      let list = stable && router.registry.listStable ? router.registry.listStable() : router.registry.list();
      if (scope) {
        list = list.filter((s) => isSessionInScope(scope, s));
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
      const session = needInScope(scope, ref, '查看屏幕');
      assertSessionInScope(scope, session, '查看屏幕');
      const screen = await router.tmux.capture(session.key, { history: Math.max(0, lines - 50) });
      return { ...summary(session), screen: screen.split('\n').slice(-lines).join('\n') };
    },
    send: async (params = {}) => {
      const { ref, text, council = false, internal = false } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '发送消息');
      assertSessionInScope(scope, session, '发送消息');
      if (session.status === 'blocked') throw new Error(`${session.name} is waiting on a dialog; answer it with "fmuxctl keys" first`);
      const isAgentCaller = Boolean(scope?.callerSession);
      const hook = (!internal && !isAgentCaller) ? router.team?.onHumanMessage?.(session, text, { council: Boolean(council) }) : null;
      await router.deliver(session, hook?.augmentedText || text);
      return { sent: session.name, note: 'the reply will show up in the chat as a card' };
    },
    keys: async (params = {}) => {
      const { ref, keys } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '发送按键');
      assertSessionInScope(scope, session, '发送按键');
      await router.tmux.sendKeys(session.key, keys);
      return { sent: session.name, keys };
    },
    attach: async (params = {}) => {
      const { ref } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '切换会话');
      assertSessionInScope(scope, session, '切换会话');
      await router.attach(session);
      return { attached: session.name };
    },
    detach: async () => {
      await router.detach();
      return { attached: null };
    },
    history: async (opts = {}) => {
      const scope = resolveCallerScope(opts);
      if (scope) {
        if (opts.cwd && (!scope.rootCwd || !isCwdAllowedInScope(scope, opts.cwd, { allowWorktree: true }))) {
          const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止查询其他目录的历史会话 (${opts.cwd})。`);
          err.statusCode = 403;
          throw err;
        }
      }
      const hasQuery = Boolean(opts && (opts.agent || opts.limit || opts.offset || opts.q != null || opts.cwd));
      if (hasQuery) {
        const effOpts = scope ? { ...opts, cwd: opts.cwd || scope.rootCwd || '' } : opts;
        if (scope && !effOpts.cwd) {
          return { agent: String(opts.agent || 'all'), cwd: '', total: 0, offset: 0, limit: Number(opts.limit) || 50, hasMore: false, conversations: [] };
        }
        if (router.history.listConversations) return router.history.listConversations(effOpts);
        const all = router.history.recentConversations();
        const ag = String(effOpts.agent || '').trim().toLowerCase();
        const needle = String(effOpts.q || '').trim().toLowerCase();
        const rootCwd = effOpts.cwd ? path.resolve(expandHome(String(effOpts.cwd).trim())) : '';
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
        const offset = Math.max(0, Number(effOpts.offset) || 0);
        const limit = Math.max(1, Math.min(200, Number(effOpts.limit) || 50));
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
      const recent = router.history.recentConversations();
      if (!scope) return recent;
      if (!scope.rootCwd) return [];
      return recent.filter((c) => c?.cwd && isCwdAllowedInScope(scope, c.cwd, { allowWorktree: true }));
    },
    form: async () => ({ messageId: await router.post(router.newSessionForm()) }),
    new: async (params = {}) => {
      const { name, agent, cwd, prompt, resume, exactResume = false, model = '', effort = '', keepDefaultModel = false, yolo = true, attach = true, createDir = false } = params;
      const scope = resolveCallerScope(params);
      let effectiveCwd = cwd;
      if (scope) {
        if (effectiveCwd) {
          if (scope.rootCwd) {
            if (!isCwdAllowedInScope(scope, effectiveCwd, { allowWorktree: true })) {
              const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止在其他目录 (${effectiveCwd}) 创建会话。`);
              err.statusCode = 403;
              throw err;
            }
          } else {
            const otherPid = router.projectStore?.resolveForSession?.({ cwd: effectiveCwd })?.projectId || '';
            if (otherPid && otherPid !== scope.projectId) {
              const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止在其他项目目录 (${effectiveCwd}) 创建会话。`);
              err.statusCode = 403;
              throw err;
            }
          }
        } else {
          effectiveCwd = scope.rootCwd || '~';
        }
      } else if (!effectiveCwd) {
        effectiveCwd = '~';
      }
      const normAgent = String(agent || '').trim();
      const autoModel = (!keepDefaultModel && !model && !effort && normAgent === 'agy' && router.team?.defaultWorkerAgyModel)
        ? router.team.defaultWorkerAgyModel({ cwd: effectiveCwd })
        : '';
      const finalModel = model || autoModel;
      const autoEffort = (!keepDefaultModel && !effort && router.team?.defaultNonLeadEffort)
        ? (normAgent === 'agy'
          ? (autoModel ? router.team.defaultNonLeadEffort({ agent: normAgent }) : '')
          : router.team.defaultNonLeadEffort({ agent: normAgent }))
        : '';
      const finalEffort = effort || autoEffort;
      // `--resume` may replace cwd with a conversation's own directory from global history; validate
      // the final resolved cwd inside createSession before any tmux session or attach occurs.
      const assertAllowedCwd = (targetCwd) => {
        if (!scope) return;
        if (scope.rootCwd) {
          if (!isCwdAllowedInScope(scope, targetCwd, { allowWorktree: true })) {
            throw forbidden(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止恢复到其他目录 (${targetCwd}) 的会话。`);
          }
        } else {
          const otherPid = router.projectStore?.resolveForSession?.({ cwd: targetCwd })?.projectId || '';
          if (otherPid && otherPid !== scope.projectId) {
            throw forbidden(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止恢复到其他项目目录 (${targetCwd}) 的会话。`);
          }
        }
      };
      const session = await router.createSession({ name, agent, cwd: effectiveCwd, prompt, resume, exactResume, model: finalModel, effort: finalEffort, keepDefaultModel, yolo, assertAllowedCwd, createDir });
      if (scope && router.projectStore?.assign) {
        router.projectStore.assign(session, scope.projectId);
      }
      if (attach) await router.attach(session);
      const stable = router.registry.listStable ? router.registry.listStable() : router.registry.list();
      const idx = stable.findIndex((s) => s.key === session.key);
      return { ...summary(session), unitId: idx >= 0 ? idx + 1 : (session.unitId || stable.length || 1) };
    },
    kill: async (params = {}) => {
      const { ref } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '终止会话');
      assertSessionInScope(scope, session, '终止会话');
      await router.tmux.killSession(session.tmuxSession, { key: session.key });
      return { killed: session.tmuxSession };
    },
    rename: async (params = {}) => {
      const { ref, tmuxName = '', sessionTitle = '' } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '重命名会话');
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
      if (scope) {
        const nextParams = { ...params };
        if (params.from) {
          const fromSess = needInScope(scope, params.from, '读取跨项目交接源');
          assertSessionInScope(scope, fromSess, '读取跨项目交接源');
          nextParams.from = fromSess.key;
        }
        if (params.to) {
          const toSess = needInScope(scope, params.to, '推送跨项目交接目标');
          assertSessionInScope(scope, toSess, '推送跨项目交接目标');
          nextParams.to = toSess.key;
        }
        return router.handoff(nextParams);
      }
      return router.handoff(params);
    },
    tasks: async (params = {}) => {
      const { ref, taskId, lines = 40 } = params;
      const scope = resolveCallerScope(params);
      const session = needInScope(scope, ref, '查看后台任务日志');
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
      const session = needInScope(scope, ref, '展示会话卡片');
      assertSessionInScope(scope, session, '展示会话卡片');
      const messageId = await (tasks ? router.sendTasks(session) : terminal ? router.sendTerminal(session) : router.sendPeek(session));
      return { messageId };
    },
    'gpu.ls': async () => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      await router.gpu.poll({ forceGongji: true });
      return router.gpu.snapshot();
    },
    'gpu.register': async (params = {}) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      const scope = resolveCallerScope(params);
      if (scope && params.jobId && Array.isArray(router.gpu.leases)) {
        const normJobId = String(params.jobId).trim();
        const existing = router.gpu.leases.find((l) => l.jobId && l.jobId === normJobId);
        if (existing && existing.projectId && existing.projectId !== scope.projectId) {
          const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止覆盖属于其他项目的 GPU 租约 ${existing.id}。`);
          err.statusCode = 403;
          throw err;
        }
      }
      const lease = router.gpu.register(scope ? { ...params, projectId: scope.projectId } : params);
      if (scope && lease && lease.projectId !== scope.projectId) {
        lease.projectId = scope.projectId;
        router.gpu.save?.();
      }
      return lease;
    },
    'gpu.heartbeat': async (params = {}) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      const { id, ...rest } = params;
      const scope = resolveCallerScope(params);
      if (scope && Array.isArray(router.gpu.leases)) {
        const lease = router.gpu.leases.find((l) => l.id === id || (l.jobId && l.jobId === id));
        if (lease && lease.projectId && lease.projectId !== scope.projectId) {
          const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止操作属于其他项目的 GPU 租约 ${lease.id}。`);
          err.statusCode = 403;
          throw err;
        }
      }
      return router.gpu.heartbeat(id, rest);
    },
    'gpu.release': async (params = {}) => {
      if (!router.gpu) throw new Error('GPU registry is not initialized');
      const scope = resolveCallerScope(params);
      if (scope && Array.isArray(router.gpu.leases)) {
        const { id, jobId, session, cluster } = params;
        const normC = cluster ? String(cluster).trim().toLowerCase() : '';
        const matches = router.gpu.leases.filter((l) => {
          if (id) return l.id === id;
          if (jobId) return l.jobId === String(jobId) && (!normC || l.cluster === normC);
          if (session) return l.session === session && (!normC || l.cluster === normC);
          return false;
        });
        const foreign = matches.find((l) => l.projectId && l.projectId !== scope.projectId);
        if (foreign) {
          const err = new Error(`严格项目隔离拦截：当前会话属于项目「${scope.projectName}」，禁止释放属于其他项目的 GPU 租约 ${foreign.id}。`);
          err.statusCode = 403;
          throw err;
        }
      }
      return router.gpu.release(params);
    },
    'ops.ls': async (params = {}) => {
      if (!router.ops) return { heartbeats: [], goals: [] };
      const snap = router.ops.snapshot();
      const scope = resolveCallerScope(params);
      if (!scope) return snap;
      const refAllowed = (ref) => {
        if (!ref) return false;
        const sess = router.registry?.lookup ? router.registry.lookup(ref).match : null;
        if (sess) return isSessionInScope(scope, sess);
        const team = router.team?.getTeam?.(scope.projectId);
        if (!team) return false;
        const lower = String(ref).trim().toLowerCase();
        return Boolean(
          team.supervisorId === ref
          || team.members?.[ref]
          || Object.values(team.members || {}).some((m) => String(m?.name || '').toLowerCase() === lower),
        );
      };
      return {
        heartbeats: (snap.heartbeats || []).filter((hb) => refAllowed(hb.targetRef)),
        goals: (snap.goals || []).filter((g) => refAllowed(g.workerRef) || refAllowed(g.supervisorRef)),
      };
    },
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
      return router.team.spawnWorker(p.id, { name, agent, role, prompt, taskId, taskTitle, model, effort, useWorktree, cwd, injectContext, spawnedBy, force });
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
      const { project = '', cwd = '', workerRef = '', taskId = '', title = '', instruction = '', force = false, actor = '', dispatchId = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: workerRef, cwd });
      return router.team.assignTask({ projectId: p.id, workerRef, taskId, title, instruction, force, actor, dispatchId });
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
      const { project = '', cwd = '', title = '', description = '', assignee = '', dependsOn = [], deliverable = '', deliverTo = '', status = 'todo', actor = 'Supervisor', dispatchId = '' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef: assignee, cwd });
      return router.team.addTask(p.id, { title, description, assignee, dependsOn, deliverable, deliverTo, status, actor, dispatchId });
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
      const { project = '', cwd = '', from = '', taskId = '', question = '', hardBlock = false } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const effectiveProject = scope ? resolveScopedTeamProject(params, { project, sessionRef: from, cwd }).id : project;
      return router.team.askUser({ projectId: effectiveProject, cwd, from, taskId, question, hardBlock: Boolean(hardBlock) });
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
    'team.watchdog': async (params = {}) => {
      const { stallIdleMs } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const scope = resolveCallerScope(params);
      const opts = {
        ...(stallIdleMs ? { stallIdleMs } : {}),
        ...(scope ? { projectId: scope.projectId } : {}),
      };
      const alerts = await router.team.runWatchdog(opts);
      return { ok: true, alerts: scope ? alerts.filter((a) => a.projectId === scope.projectId) : alerts };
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
    'team.autorun': async (params = {}) => {
      const { project = '', cwd = '', sessionRef = '', action = 'status' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const p = resolveScopedTeamProject(params, { project, sessionRef, cwd });
      const op = String(action || 'status').trim().toLowerCase();
      if (op === 'status') return router.team.autorunStatus(p.id);
      if (op === 'start') {
        return router.team.startAutorun(p.id, {
          goal: params.goal,
          hours: params.hours,
          maxWaves: params.maxWaves,
          metricName: params.metricName,
          direction: params.direction,
          targetValue: params.targetValue,
          minDelta: params.minDelta,
          plateauPatience: params.plateauPatience,
          maxConsecutiveNudges: params.maxConsecutiveNudges,
          idleNudgeMs: params.idleNudgeMs,
          softCouncilPolicy: params.softCouncilPolicy,
          actor: params.actor || 'user',
        });
      }
      if (op === 'pause') return router.team.pauseAutorun(p.id, { reason: params.reason || 'manual_pause', actor: params.actor || 'user' });
      if (op === 'update') {
        return router.team.updateAutorun(p.id, {
          goal: params.goal,
          hours: params.hours,
          maxWaves: params.maxWaves,
          metricName: params.metricName,
          direction: params.direction,
          targetValue: params.targetValue,
          minDelta: params.minDelta,
          plateauPatience: params.plateauPatience,
        });
      }
      if (op === 'resume') {
        return router.team.resumeAutorun(p.id, {
          goal: params.goal,
          hours: params.hours,
          maxWaves: params.maxWaves,
          metricName: params.metricName,
          direction: params.direction,
          targetValue: params.targetValue,
          minDelta: params.minDelta,
          plateauPatience: params.plateauPatience,
          actor: params.actor || 'user',
        });
      }
      if (op === 'stop') return router.team.stopAutorun(p.id, { reason: params.reason || 'manual_stop', actor: params.actor || 'user' });
      if (op === 'wave') {
        return router.team.recordAutorunWave(p.id, {
          waveId: params.waveId,
          summary: params.summary,
          evidence: params.evidence,
          metricValue: params.metricValue,
          metricName: params.metricName,
          actor: params.actor || 'Supervisor',
        });
      }
      if (op === 'finish') {
        return router.team.finishAutorun(p.id, {
          outcome: params.outcome,
          summary: params.summary,
          evidence: params.evidence,
          metricValue: params.metricValue,
          actor: params.actor || 'Supervisor',
        });
      }
      throw new Error(`unknown team.autorun action: ${op} (use status|start|pause|resume|stop|wave|finish)`);
    },
    'session.autorun': async (params = {}) => {
      const { sessionRef = '', action = 'status' } = params;
      if (!router.team) throw new Error('Team coordinator is not initialized');
      const ref = String(sessionRef || params.callerSession || '').trim();
      if (!ref) throw new Error('sessionRef is required');
      const scope = resolveCallerScope(params);
      if (scope) {
        const sess = router.registry.resolve(ref) || router.registry.sessions.get(ref);
        if (sess) {
          const sp = router.team.projectStore?.resolveForSession?.(sess);
          if (sp?.projectId && sp.projectId !== scope.projectId) {
            throw Object.assign(new Error('跨项目操作被严格项目隔离拦截'), { status: 403 });
          }
        }
      }
      return router.team.dispatchSessionAutorun(ref, action, params);
    },
  };
}
