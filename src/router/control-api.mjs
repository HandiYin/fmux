import path from 'node:path';
import { listTasks, readTaskLog, runningTasks } from '../agy-tasks.mjs';
import { expandHome } from '../util.mjs';

// Local control API exposed over the Unix socket / named pipe for fmuxctl and the concierge.
export function createControlApi(router) {
  const summary = (s) => ({
    name: s.name,
    tmuxSession: s.tmuxSession || s.name,
    key: s.key,
    unitId: s.unitId || 0,
    kind: s.kind,
    status: s.status,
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
  });

  return {
    ls: async ({ stable = false } = {}) => {
      const list = stable && router.registry.listStable ? router.registry.listStable() : router.registry.list();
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
    peek: async ({ ref, lines = 40 }) => {
      const session = router.need(ref);
      const screen = await router.tmux.capture(session.key, { history: Math.max(0, lines - 50) });
      return { ...summary(session), screen: screen.split('\n').slice(-lines).join('\n') };
    },
    send: async ({ ref, text }) => {
      const session = router.need(ref);
      if (session.status === 'blocked') throw new Error(`${session.name} is waiting on a dialog; answer it with "fmuxctl keys" first`);
      await router.deliver(session, text);
      return { sent: session.name, note: 'the reply will show up in the chat as a card' };
    },
    keys: async ({ ref, keys }) => {
      const session = router.need(ref);
      await router.tmux.sendKeys(session.key, keys);
      return { sent: session.name, keys };
    },
    attach: async ({ ref }) => {
      const session = router.need(ref);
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
    new: async ({ name, agent, cwd, prompt, resume, yolo = true, attach = true }) => {
      const session = await router.createSession({ name, agent, cwd, prompt, resume, yolo });
      if (attach) await router.attach(session);
      const stable = router.registry.listStable ? router.registry.listStable() : router.registry.list();
      const idx = stable.findIndex((s) => s.key === session.key);
      return { ...summary(session), unitId: idx >= 0 ? idx + 1 : (session.unitId || stable.length || 1) };
    },
    kill: async ({ ref }) => {
      const session = router.need(ref);
      await router.tmux.killSession(session.tmuxSession, { key: session.key });
      return { killed: session.tmuxSession };
    },
    rename: async ({ ref, tmuxName = '', sessionTitle = '' }) => {
      const session = router.need(ref);
      return router.renameSession(session, { tmuxName, sessionTitle });
    },
    notify: async ({ title = 'fmux', text }) => {
      const session = router.attachedSession();
      const rootId = session ? await router.sessionRoot(session) : await router.sendDashboard();
      return { messageId: await router.notifyThread(session, `**${title}**\n${text}`, rootId) };
    },
    dashboard: async () => ({ messageId: await router.sendDashboard() }),
    handoff: async (params) => router.handoff(params),
    tasks: async ({ ref, taskId, lines = 40 }) => {
      const session = router.need(ref);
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
    show: async ({ ref, terminal = false, tasks = false }) => {
      const session = router.need(ref);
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
  };
}
