import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TeamCoordinator } from '../src/team.mjs';
import { createControlApi } from '../src/router/control-api.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';

function makeSession(overrides = {}) {
  const key = overrides.key || '%1';
  const name = overrides.name || 'lead';
  return {
    key,
    name,
    tmuxSession: overrides.tmuxSession || name,
    kind: overrides.kind || 'codex',
    status: overrides.status || 'working',
    cwd: overrides.cwd || '/tmp',
    logicalId: overrides.logicalId || '',
    conversationId: overrides.conversationId || '',
    transcript: overrides.transcript || '',
    lastText: overrides.lastText || '',
    tasks: overrides.tasks || new Map(),
    footerTaskCount: overrides.footerTaskCount || 0,
    statusSince: overrides.statusSince || Date.now(),
    ...overrides,
  };
}

function makeHarness(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-sup-events-'));
  const registry = new EventEmitter();
  registry.sessions = new Map();
  registry.list = () => [...registry.sessions.values()];
  registry.poll = async () => {};
  const delivered = [];
  const killed = [];
  const router = {
    cfg: { web: {} },
    registry,
    tmux: {
      capture: async () => '',
      killSession: async (name, opts = {}) => {
        killed.push({ name, key: opts?.key || '' });
        if (opts?.key) registry.sessions.delete(opts.key);
      },
      sendText: async () => {},
    },
    deliver: async (sess, text) => {
      delivered.push({ key: sess.key, name: sess.name, text });
      return { ok: true, queued: false, injected: true };
    },
    api: {
      new: async () => {
        throw new Error('no spawning in unit tests');
      },
    },
  };
  const projectStore = createProjectStore(tmp);
  const project = projectStore.add({ name: 'CodexDedupProj', rootCwd: tmp });
  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir: tmp,
    deliverToSession: router.deliver,
    wakeupDebounceMs: 5,
    retireGraceMs: 25,
  });
  t.after(() => {
    try { team.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const lead = makeSession({ key: '%10', name: 'codex-lead', tmuxSession: 'codex-lead', kind: 'codex', status: 'working', cwd: tmp });
  const w1 = makeSession({ key: '%11', name: 'worker-1', tmuxSession: 'worker-1', kind: 'dsh', status: 'idle', cwd: tmp });
  const w2 = makeSession({ key: '%12', name: 'worker-2', tmuxSession: 'worker-2', kind: 'dsh', status: 'idle', cwd: tmp });
  for (const s of [lead, w1, w2]) {
    registry.sessions.set(s.key, s);
    projectStore.assign(s, project.id);
  }
  const { team: teamRec } = team.ensureTeam(project.id);
  teamRec.autoDispatch = true;
  teamRec.supervisorId = sessionProjectIdentity(lead);
  teamRec.members[sessionProjectIdentity(w1)] = { id: sessionProjectIdentity(w1), name: w1.name, agent: 'dsh', spawnedBy: 'supervisor' };
  teamRec.members[sessionProjectIdentity(w2)] = { id: sessionProjectIdentity(w2), name: w2.name, agent: 'dsh', spawnedBy: 'supervisor' };
  teamRec.councils = [
    { id: 'C-01', status: 'approved', round: 1, maxRounds: 5, topic: 'Approve topic', turns: [] },
    { id: 'C-02', status: 'open', round: 1, maxRounds: 5, waitingOn: 'lead', topic: 'Revise topic', turns: [] },
  ];

  return { tmp, registry, router, projectStore, project, team, teamRec, lead, w1, w2, delivered, killed };
}

test('working supervisor holds multiple reports and council_approved without dumping to tmux queue', async (t) => {
  const h = makeHarness(t);

  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-01', status: 'done', summary: 'first report' });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-2', taskId: 'T-02', status: 'done', summary: 'second report' });
  const r1 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    workerName: 'reviewer',
    taskId: 'C-01',
    councilId: 'C-01',
    status: 'approved',
    summary: 'v1 approved',
    fallbackText: '[COUNCIL APPROVED C-01] v1',
  });
  const r2 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    workerName: 'reviewer',
    taskId: 'C-01',
    councilId: 'C-01',
    status: 'approved',
    summary: 'v2 approved',
    fallbackText: '[COUNCIL APPROVED C-01] v2',
  });

  assert.equal(r1.heldWhileWorking, true);
  assert.equal(r2.heldWhileWorking, true);

  const flushRes = await h.team.flushSupervisorWakeup(h.project.id);
  assert.equal(flushRes.heldWhileWorking, true);
  assert.equal(h.delivered.length, 0);

  // Deduplication keeps latest notice for same councilId + kind
  const heldNotices = h.team.pendingNotices.get(h.project.id) || [];
  assert.equal(heldNotices.length, 1);
  assert.equal(heldNotices[0].fallbackText, '[COUNCIL APPROVED C-01] v2');
});

test('inspect, retire, and council_show while working prune all stale items -> 0 injections on idle', async (t) => {
  const h = makeHarness(t);

  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-01', status: 'done', summary: 'w1 done' });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'blocked', workerName: 'worker-1', taskId: 'T-01', status: 'blocked', summary: 'w1 blocked' });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'turn_end', workerName: 'worker-2', taskId: 'T-02', summary: 'w2 finished' });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'done',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });

  assert.equal(h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'inspect', workerName: 'worker-1' }), true);
  assert.equal(h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'retire', workerName: 'worker-2', taskIds: ['T-02'] }), true);
  assert.equal(h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'council_show', councilId: 'C-01' }), true);

  assert.equal(h.team.wakeupBuffers.has(h.project.id), false);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);

  h.lead.status = 'idle';
  const idleRes = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(idleRes.noticesDelivered, 0);
  assert.equal(h.delivered.length, 0);
});

test('unread blocked, council_revise, and council_approved survive and deliver in seq order on idle', async (t) => {
  const h = makeHarness(t);

  const n1 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'C-01 ok',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });
  h.team.enqueueSupervisorEvent(h.project.id, {
    kind: 'blocked',
    workerName: 'worker-1',
    taskId: 'T-03',
    status: 'blocked',
    summary: 'needs clarification',
  });
  const n2 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'fix edge case',
    fallbackText: '[COUNCIL REVISE C-02] fix edge case',
  });
  h.team.enqueueSupervisorEvent(h.project.id, {
    kind: 'report',
    workerName: 'worker-2',
    taskId: 'T-04',
    status: 'done',
    summary: 'T-04 done',
  });

  assert.ok(n1.seq < n2.seq);
  assert.equal(h.delivered.length, 0);

  h.lead.status = 'idle';
  const idleRes = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(idleRes.noticesDelivered, 2);
  // 2 notices in seq order + 1 batched [TEAM EVENT]
  assert.equal(h.delivered.length, 3);
  assert.equal(h.delivered[0].text, '[COUNCIL APPROVED C-01]');
  assert.equal(h.delivered[1].text, '[COUNCIL REVISE C-02] fix edge case');
  assert.match(h.delivered[2].text, /^\[TEAM EVENT /);
  assert.match(h.delivered[2].text, /BLOCKED.*T-03/);
  assert.match(h.delivered[2].text, /REPORT\(DONE\).*T-04/);
});

test('non-supervisor worker or null caller never prunes observations', async (t) => {
  const h = makeHarness(t);

  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-01', status: 'done', summary: 'still unread' });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'still unread',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });

  // Worker cannot prune
  assert.equal(h.team.markSupervisorObserved(h.project.id, h.w1, { kind: 'inspect', workerName: 'worker-1' }), false);
  assert.equal(h.team.markSupervisorObserved(h.project.id, h.w1, { kind: 'council_show', councilId: 'C-01' }), false);
  // Web UI (null caller) cannot prune
  assert.equal(h.team.markSupervisorObserved(h.project.id, null, { kind: 'inspect', workerName: 'worker-1' }), false);
  assert.equal(h.team.markSupervisorObserved(h.project.id, null, { kind: 'council_ls' }), false);

  assert.equal(h.team.wakeupBuffers.get(h.project.id).events.length, 1);
  assert.equal(h.team.pendingNotices.get(h.project.id).length, 1);
});

test('council_ls only prunes closed approvals and NEVER prunes unread council_revise', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'approved',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'detailed critique that ls truncates',
    fallbackText: '[COUNCIL REVISE C-02] detailed critique',
  });

  assert.equal(h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'council_ls' }), true);
  const remaining = h.team.pendingNotices.get(h.project.id) || [];
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].councilId, 'C-02');
  assert.equal(remaining[0].kind, 'council_revise');
});

test('team wait drains and clears pendingNotices for supervisor but NOT for observerOnly worker', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'revise needed',
    fallbackText: '[COUNCIL REVISE C-02]',
  });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-05', status: 'done', summary: 'done' });

  // Observer-only worker sees wakeupBuffer event (non-destructive) and does NOT drain pendingNotices
  const workerWait = await h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.w1.name, timeoutMs: 500 });
  assert.equal(workerWait.ok, true);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Supervisor drains BOTH pendingNotices and wakeupBuffers in seq order
  const supWait = await h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.lead.name, timeoutMs: 500 });
  assert.equal(supWait.ok, true);
  assert.equal(supWait.events.length, 2);
  assert.equal(supWait.events[0].kind, 'council_revise');
  assert.equal(supWait.events[1].kind, 'report');
  assert.ok(supWait.events[0].seq < supWait.events[1].seq);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  assert.equal(h.team.wakeupBuffers.has(h.project.id), false);
});

test('task_action prunes report/turn_end for that taskId but keeps blocked intact', async (t) => {
  const h = makeHarness(t);

  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-10', status: 'done', summary: 'done' });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'turn_end', workerName: 'worker-1', taskId: 'T-10', summary: 'turn end' });
  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'blocked', workerName: 'worker-1', taskId: 'T-10', status: 'blocked', summary: 'still blocked' });

  assert.equal(h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'task_action', taskId: 'T-10' }), true);
  const kept = h.team.wakeupBuffers.get(h.project.id)?.events || [];
  assert.equal(kept.length, 1);
  assert.equal(kept[0].kind, 'blocked');
});

test('council_respond prunes stale council_revise for that councilId only', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'old revise',
    fallbackText: '[COUNCIL REVISE C-02] old',
  });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-03',
    status: 'revise',
    round: 1,
    summary: 'other council revise',
    fallbackText: '[COUNCIL REVISE C-03] other',
  });

  h.team._recordObservation(h.project.id, { kind: 'council_respond', councilId: 'C-02' });
  const remaining = h.team.pendingNotices.get(h.project.id) || [];
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].councilId, 'C-03');
});

test('(a) setAutoDispatch(false) keeps pendingNotices and flushSupervisorPendingOnIdle still delivers them', async (t) => {
  const h = makeHarness(t);

  h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'worker-1', taskId: 'T-20', status: 'done', summary: 'buffered report' });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'C-01 approved',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.idleFlushTimers.has(h.project.id), true);

  h.team.setAutoDispatch(h.project.id, false);
  assert.equal(h.team.wakeupBuffers.has(h.project.id), false);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.idleFlushTimers.has(h.project.id), true);

  // Even if a wakeupBuffer event exists while paused, flushSupervisorPendingOnIdle only delivers pendingNotices
  h.team.wakeupBuffers.set(h.project.id, { timer: null, events: [{ kind: 'report', taskId: 'T-21', summary: 'paused' }] });
  h.lead.status = 'idle';
  const res = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res.ok, true);
  assert.equal(res.noticesDelivered, 1);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].text, '[COUNCIL APPROVED C-01]');
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);
});

test('(b) concurrent flushSupervisorPendingOnIdle calls are serialized by flushingIdleProjects lock', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'once only',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });

  let releaseDeliver;
  const deliverStarted = new Promise((resolve) => {
    h.team.deliver = async (sess, text) => {
      h.delivered.push({ key: sess.key, name: sess.name, text });
      resolve();
      await new Promise((r) => { releaseDeliver = r; });
      return { ok: true };
    };
  });

  h.lead.status = 'idle';
  const p1 = h.team.flushSupervisorPendingOnIdle(h.project.id);
  await deliverStarted;
  const p2 = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(p2.skipped, true);
  assert.equal(p2.busy, true);

  releaseDeliver();
  const r1 = await p1;
  assert.equal(r1.noticesDelivered, 1);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.team.flushingIdleProjects.has(h.project.id), false);
});

test('(c) anti-stall retry timer is scheduled on held notice and on delivery failure', async (t) => {
  const h = makeHarness(t);

  const r1 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'held notice',
    fallbackText: '[COUNCIL REVISE C-02]',
  });
  assert.equal(r1.heldWhileWorking, true);
  assert.equal(h.team.idleFlushTimers.has(h.project.id), true);

  // Clear timer and simulate failed delivery on idle -> retry timer must be re-scheduled
  clearTimeout(h.team.idleFlushTimers.get(h.project.id));
  h.team.idleFlushTimers.delete(h.project.id);
  h.lead.status = 'idle';
  h.team.deliver = async () => ({ ok: false });

  const res = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res.noticesDelivered, 0);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.idleFlushTimers.has(h.project.id), true);
});

test('(d) flushSupervisorPendingOnIdle delivers pendingNotices out-of-band to active supervisor waiters with zero tmux injection', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'oob priority',
    fallbackText: '[COUNCIL APPROVED C-01]',
  });

  let waiterResult = null;
  const waiterEntry = {
    observerOnly: false,
    callerSession: h.lead,
    signal: null,
    cleanup() { h.team.eventWaiters.get(h.project.id)?.delete(waiterEntry); },
    resolve(val) { waiterResult = val; },
  };
  h.team.eventWaiters.set(h.project.id, new Set([waiterEntry]));

  const res = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res.ok, true);
  assert.equal(res.noticesDelivered, 1);
  assert.equal(h.delivered.length, 0);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  assert.ok(waiterResult);
  assert.equal(waiterResult.outOfBand, true);
  assert.equal(waiterResult.events.length, 1);
  assert.equal(waiterResult.events[0].kind, 'council_approved');
});

test('(e) waitSupervisorEvents with sinceNum > 0 prunes stale pendingNotices for supervisor only', async (t) => {
  const h = makeHarness(t);

  const n1 = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'already seen',
    fallbackText: '[COUNCIL REVISE C-02]',
  });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);

  // Non-supervisor (observerOnly) caller must NOT prune pendingNotices
  const workerAc = new AbortController();
  const workerWait = h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.w1.name, since: n1.seq, timeoutMs: 2000, signal: workerAc.signal });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  workerAc.abort();
  await workerWait;

  // Supervisor caller with since >= n1.seq prunes stale notice even when blocking
  const supAc = new AbortController();
  const supWait = h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.lead.name, since: n1.seq, timeoutMs: 2000, signal: supAc.signal });
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  supAc.abort();
  await supWait;
});

test('P1-1: retireWorker(auto:true) never prunes unread report; supervisor receives it once on idle', async (t) => {
  const h = makeHarness(t);

  const w1Id = sessionProjectIdentity(h.w1);
  h.teamRec.members[w1Id].lastAssignedTaskId = 'T-30';
  h.teamRec.members[w1Id].spawnedBy = 'supervisor';
  h.team.enqueueSupervisorEvent(h.project.id, {
    kind: 'report',
    workerName: h.w1.name,
    taskId: 'T-30',
    status: 'done',
    summary: 'unread auto-retire report',
  });

  const ret = await h.team.retireWorker(h.project.id, h.w1.name, { reason: 'auto done', auto: true, actor: 'system' });
  assert.equal(ret.ok, true);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  h.lead.status = 'idle';
  const flushRes = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(flushRes.ok, true);
  assert.equal(h.delivered.length, 1);
  assert.match(h.delivered[0].text, /T-30/);
});

test('P1-1: unverified waitSupervisorEvents callers (null, missing, unresolved, worker, spoofed control-api) cannot consume unread items', async (t) => {
  const h = makeHarness(t);
  h.router.team = h.team;
  h.router.projectStore = h.projectStore;
  const controlApi = createControlApi(h.router);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'still unread revise',
    fallbackText: '[COUNCIL REVISE C-02] unread',
  });
  h.team.enqueueSupervisorEvent(h.project.id, {
    kind: 'report',
    workerName: h.w1.name,
    taskId: 'T-31',
    status: 'done',
    summary: 'still unread report',
  });

  // Direct call with explicit callerSession: null even when sessionRef names lead
  await h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.lead.name, callerSession: null, timeoutMs: 500 });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Direct call with missing sessionRef
  await h.team.waitSupervisorEvents(h.project.id, { timeoutMs: 500 });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Direct call with unresolved sessionRef
  await h.team.waitSupervisorEvents(h.project.id, { sessionRef: 'non-existent-lead', timeoutMs: 500 });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Direct call as worker
  await h.team.waitSupervisorEvents(h.project.id, { sessionRef: h.w1.name, timeoutMs: 500 });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Control API team.wait spoofing sessionRef: h.lead.name without verified callerSession
  const spoofedRes = await controlApi['team.wait']({
    project: h.project.id,
    sessionRef: h.lead.name,
    timeoutMs: 500,
  });
  assert.equal(spoofedRes.ok, true);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(h.project.id)?.events?.length, 1);

  // Verified supervisor consumes both exactly once
  const supRes = await h.team.waitSupervisorEvents(h.project.id, { callerSession: h.lead, timeoutMs: 500 });
  assert.equal(supRes.events.length, 2);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  assert.equal(h.team.wakeupBuffers.has(h.project.id), false);
});

test('P1-2: paused waitSupervisorEvents cursor never jumps past unread pendingNotices', async (t) => {
  const h = makeHarness(t);

  h.lead.status = 'working';
  h.team.setAutoDispatch(h.project.id, false);
  const revise = await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'must not skip while paused',
    fallbackText: '[COUNCIL REVISE C-02] paused',
  });
  assert.equal(revise.heldWhileWorking, true);

  const pausedRes = await h.team.waitSupervisorEvents(h.project.id, { callerSession: h.lead, since: revise.seq, timeoutMs: 500 });
  assert.equal(pausedRes.paused, true);
  assert.deepEqual(pausedRes.events, []);
  assert.ok(pausedRes.lastSeq < revise.seq, `expected pausedLastSeq (${pausedRes.lastSeq}) < revise.seq (${revise.seq})`);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);

  h.team.setAutoDispatch(h.project.id, true);
  const resumedRes = await h.team.waitSupervisorEvents(h.project.id, {
    callerSession: h.lead,
    since: pausedRes.lastSeq,
    timeoutMs: 500,
  });
  assert.equal(resumedRes.events.length, 1);
  assert.equal(resumedRes.events[0].seq, revise.seq);
  assert.equal(resumedRes.events[0].kind, 'council_revise');
  assert.equal(h.team.pendingNotices.has(h.project.id), false);

  h.lead.status = 'idle';
  const idleRes = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(idleRes.noticesDelivered, 0);
  assert.equal(h.delivered.length, 0);
});

test('P1-3A: flushSupervisorPendingOnIdle prunes N2 if supervisor observes N2 while N1 is in flight', async (t) => {
  const h = makeHarness(t);

  h.teamRec.councils.push({ id: 'C-03', status: 'approved', round: 1, maxRounds: 5, topic: 'Third topic', turns: [] });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'N1',
    fallbackText: '[N1]',
  });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-03',
    status: 'approved',
    summary: 'N2',
    fallbackText: '[N2]',
  });

  h.team.deliver = async (sess, text) => {
    h.delivered.push({ key: sess.key, name: sess.name, text });
    if (text === '[N1]') {
      // Simulate supervisor inspecting C-03 while N1 delivery is awaiting
      h.team.markSupervisorObserved(h.project.id, h.lead, { kind: 'council_show', councilId: 'C-03' });
    }
    return { ok: true };
  };

  h.lead.status = 'idle';
  const res = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res.noticesDelivered, 1);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].text, '[N1]');
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
});

test('P1-3B: flushSupervisorPendingOnIdle stops after N1 if supervisor turns working in flight and delivers N2 on next idle', async (t) => {
  const h = makeHarness(t);

  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'N1',
    fallbackText: '[N1]',
  });
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'N2',
    fallbackText: '[N2]',
  });

  h.team.deliver = async (sess, text) => {
    h.delivered.push({ key: sess.key, name: sess.name, text });
    if (text === '[N1]') {
      h.lead.status = 'working';
    }
    return { ok: true };
  };

  h.lead.status = 'idle';
  const res1 = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res1.noticesDelivered, 1);
  assert.deepEqual(h.delivered.map((d) => d.text), ['[N1]']);
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  assert.equal(h.team.pendingNotices.get(h.project.id)[0].fallbackText, '[N2]');

  // Next idle delivers N2 exactly once
  h.lead.status = 'idle';
  const res2 = await h.team.flushSupervisorPendingOnIdle(h.project.id);
  assert.equal(res2.noticesDelivered, 1);
  assert.deepEqual(h.delivered.map((d) => d.text), ['[N1]', '[N2]']);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
});

test('T-160 P1-1: superadmin leading project P keeps verified callerSession for P, cannot consume project Q, and pendingSupervisorNames is rejected', async (t) => {
  const h = makeHarness(t);
  h.router.team = h.team;
  h.router.projectStore = h.projectStore;
  const controlApi = createControlApi(h.router);

  // Make lead a verified superadmin matching current process ancestry
  h.lead.panePid = process.pid;
  h.projectStore.setSuperadmin(h.lead, true);
  assert.equal(h.projectStore.isSuperadmin(h.lead), true);

  // Positive: superadmin leading P consumes P's unread notice via team.wait
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'P revise',
    fallbackText: '[P REVISE]',
  });
  const pWaitRes = await controlApi['team.wait']({
    project: h.project.id,
    _callerPane: h.lead.key,
    _callerPid: process.pid,
    timeoutMs: 500,
  });
  assert.equal(pWaitRes.events.length, 1);
  assert.equal(h.team.pendingNotices.has(h.project.id), false);

  // Positive: superadmin leading P marks C-01 observed via team.status(view=council_show)
  await h.team.deliverSupervisorNotice(h.project.id, h.lead, {
    kind: 'council_approved',
    councilId: 'C-01',
    status: 'approved',
    summary: 'P approved',
    fallbackText: '[P APPROVED]',
  });
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);
  await controlApi['team.status']({
    project: h.project.id,
    view: 'council_show',
    councilId: 'C-01',
    _callerPane: h.lead.key,
    _callerPid: process.pid,
  });
  assert.equal(h.team.pendingNotices.has(h.project.id), false);

  // Negative: create project Q led by a different session; superadmin leading P is observerOnly on Q
  const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-q-'));
  t.after(() => fs.rmSync(qDir, { recursive: true, force: true }));
  const projQ = h.projectStore.add({ name: 'OtherProjQ', rootCwd: qDir });
  const leadQ = makeSession({ key: '%20', name: 'lead-q', tmuxSession: 'lead-q', kind: 'codex', status: 'working', cwd: qDir });
  const workerQ = makeSession({ key: '%21', name: 'worker-q', tmuxSession: 'worker-q', kind: 'dsh', status: 'idle', cwd: qDir });
  h.registry.sessions.set(leadQ.key, leadQ);
  h.registry.sessions.set(workerQ.key, workerQ);
  h.projectStore.assign(leadQ, projQ.id);
  h.projectStore.assign(workerQ, projQ.id);
  const { team: teamQ } = h.team.ensureTeam(projQ.id);
  teamQ.autoDispatch = true;
  teamQ.supervisorId = sessionProjectIdentity(leadQ);
  teamQ.members[sessionProjectIdentity(workerQ)] = { id: sessionProjectIdentity(workerQ), name: workerQ.name, agent: 'dsh', spawnedBy: 'supervisor' };
  teamQ.councils = [{ id: 'C-Q1', status: 'approved', round: 1, maxRounds: 5, topic: 'Q topic', turns: [] }];

  await h.team.deliverSupervisorNotice(projQ.id, leadQ, {
    kind: 'council_approved',
    councilId: 'C-Q1',
    status: 'approved',
    summary: 'Q approved',
    fallbackText: '[Q APPROVED]',
  });
  h.team.enqueueSupervisorEvent(projQ.id, {
    kind: 'report',
    workerName: workerQ.name,
    taskId: 'T-Q1',
    status: 'done',
    summary: 'Q report',
  });

  await controlApi['team.wait']({
    project: projQ.id,
    _callerPane: h.lead.key,
    _callerPid: process.pid,
    timeoutMs: 500,
  });
  await controlApi['team.status']({
    project: projQ.id,
    view: 'council_show',
    councilId: 'C-Q1',
    _callerPane: h.lead.key,
    _callerPid: process.pid,
  });
  await controlApi['team.inspect']({
    project: projQ.id,
    workerRef: workerQ.name,
    _callerPane: h.lead.key,
    _callerPid: process.pid,
  });
  assert.equal(h.team.pendingNotices.get(projQ.id)?.length, 1);
  assert.equal(h.team.wakeupBuffers.get(projQ.id)?.events?.length, 1);

  // Negative: pendingSupervisorNames must NOT grant isCurrentProjectSupervisor
  const pendingSess = makeSession({ key: '%22', name: 'pending-sup', tmuxSession: 'pending-sup', kind: 'codex', cwd: h.tmp });
  h.team.trackPendingSupervisorName(pendingSess.name, true);
  assert.equal(h.team.isCurrentProjectSupervisor(pendingSess, h.teamRec), false);
  assert.equal(h.team.markSupervisorObserved(h.project.id, pendingSess, { kind: 'council_ls' }), false);
  h.team.trackPendingSupervisorName(pendingSess.name, false);
});

test('T-160 P1-2: setSupervisor revokes stale supervisor waiter and delivery-time revalidation blocks old waiters', async (t) => {
  const h = makeHarness(t);

  const leadB = makeSession({ key: '%15', name: 'codex-lead-b', tmuxSession: 'codex-lead-b', kind: 'codex', status: 'working', cwd: h.tmp });
  h.registry.sessions.set(leadB.key, leadB);
  h.projectStore.assign(leadB, h.project.id);

  // Old supervisor A attaches waitSupervisorEvents
  const waitA = h.team.waitSupervisorEvents(h.project.id, { callerSession: h.lead, timeoutMs: 5000 });

  // Switch supervisor from A -> B; A's waiter is immediately superseded
  await h.team.setSupervisor(h.project.id, leadB.name, { injectProtocol: false });
  const resA = await waitA;
  assert.equal(resA.superseded, true);
  assert.deepEqual(resA.events, []);

  // Even if a stale waiter entry for A somehow remained, delivery-time revalidation must refuse to let A sign off
  let staleResolved = null;
  const staleEntry = {
    observerOnly: false,
    callerSession: h.lead,
    signal: null,
    cleanup() { h.team.eventWaiters.get(h.project.id)?.delete(staleEntry); },
    resolve(val) { staleResolved = val; },
  };
  h.team.eventWaiters.set(h.project.id, new Set([staleEntry]));

  const revise = await h.team.deliverSupervisorNotice(h.project.id, leadB, {
    kind: 'council_revise',
    councilId: 'C-02',
    status: 'revise',
    round: 1,
    summary: 'for B only',
    fallbackText: '[REVISE FOR B]',
  });
  assert.equal(revise.heldWhileWorking, true);
  assert.ok(staleResolved, 'stale waiter gets closed on broadcast');
  assert.equal(h.team.pendingNotices.get(h.project.id)?.length, 1);

  h.team.enqueueSupervisorEvent(h.project.id, {
    kind: 'report',
    workerName: h.w1.name,
    taskId: 'T-99',
    status: 'done',
    summary: 'report for B only',
  });

  // New supervisor B receives both exactly once
  const waitB = await h.team.waitSupervisorEvents(h.project.id, { callerSession: leadB, timeoutMs: 500 });
  assert.equal(waitB.events.length, 2);
  assert.equal(waitB.events[0].kind, 'council_revise');
  assert.equal(waitB.events[1].kind, 'report');
  assert.equal(h.team.pendingNotices.has(h.project.id), false);
  assert.equal(h.team.wakeupBuffers.has(h.project.id), false);

  // Clearing supervisor with setSupervisor(pid, '') also revokes active waiter for B
  const waitB2 = h.team.waitSupervisorEvents(h.project.id, { callerSession: leadB, timeoutMs: 5000 });
  await h.team.setSupervisor(h.project.id, '', { injectProtocol: false });
  const resB2 = await waitB2;
  assert.equal(resB2.superseded, true);
  assert.deepEqual(resB2.events, []);
});
