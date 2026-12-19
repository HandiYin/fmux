import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TeamCoordinator, TeamError } from '../src/team.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';

function makeSession(overrides = {}) {
  const key = overrides.key || '%1';
  const name = overrides.name || 'lead';
  return {
    key,
    name,
    tmuxSession: overrides.tmuxSession || name,
    kind: overrides.kind || 'agy',
    status: overrides.status || 'idle',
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-runtime-fixes-'));
  const registry = new EventEmitter();
  registry.sessions = new Map();
  registry.list = () => [...registry.sessions.values()];
  registry.poll = async () => {};
  const killed = [];
  const delivered = [];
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
        throw new Error('no session spawning in runtime-fix unit tests');
      },
    },
  };
  const projectStore = createProjectStore(tmp);
  const project = projectStore.add({ name: 'RuntimeFixProj', rootCwd: tmp });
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
  return { tmp, registry, router, projectStore, project, team, killed, delivered };
}

test('T-67.1: autorun max-round circuit breaker records ledger via addLedgerEntry instead of crashing on this.addLedger', async (t) => {
  const h = makeHarness(t);
  const worker = makeSession({ key: '%21', name: 'worker-a', tmuxSession: 'worker-a', kind: 'dsh', cwd: h.tmp });
  h.registry.sessions.set(worker.key, worker);
  h.projectStore.assign(worker, h.project.id);

  const { team: teamRec } = h.team.ensureTeam(h.project.id);
  const task = {
    id: 'T-01',
    title: 'Retry loop task',
    description: '',
    status: 'todo',
    rounds: teamRec.maxAutoRounds,
    assigneeId: '',
    assigneeName: '',
    dependsOn: [],
    artifacts: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  teamRec.tasks.push(task);
  teamRec.autorun = { ...(teamRec.autorun || {}), state: 'running' };

  await assert.rejects(
    () => h.team.assignTask({
      projectId: h.project.id,
      workerRef: worker.key,
      taskId: task.id,
      instruction: 'try again',
      force: false,
    }),
    (err) => err instanceof TeamError && err.status === 429,
    'must throw TeamError 429 instead of TypeError: this.addLedger is not a function',
  );

  assert.equal(task.status, 'blocked');
  const ledgerEntry = (teamRec.ledger || []).find((entry) => entry.kind === 'dead_end' && entry.text.includes(task.id));
  assert.ok(ledgerEntry, 'dead_end ledger entry must be written via addLedgerEntry');
  assert.equal(ledgerEntry.actor, 'autorun');
});

test('T-67.2: deliverSupervisorNotice does not swallow fallback when only observerOnly waiters are present', async (t) => {
  const h = makeHarness(t);
  const lead = makeSession({ key: '%1', name: 'lead', tmuxSession: 'lead', kind: 'agy', cwd: h.tmp });
  const worker = makeSession({ key: '%2', name: 'observer-worker', tmuxSession: 'observer-worker', kind: 'dsh', cwd: h.tmp });
  h.registry.sessions.set(lead.key, lead);
  h.registry.sessions.set(worker.key, worker);
  h.projectStore.assign(lead, h.project.id);
  h.projectStore.assign(worker, h.project.id);
  await h.team.setSupervisor(h.project.id, lead.key, { injectProtocol: false });

  // A non-supervisor worker attaches an observer-only `team wait`.
  const observerPromise = h.team.waitSupervisorEvents(h.project.id, {
    timeoutMs: 5000,
    sessionRef: worker.key,
  });
  const first = await h.team.deliverSupervisorNotice(h.project.id, lead, {
    kind: 'report',
    workerName: worker.name,
    status: 'done',
    summary: 'task finished',
    fallbackText: 'FALLBACK_SUPERVISOR_NOTICE',
  });
  const observerRes = await observerPromise;
  assert.equal(first.ok, true);
  assert.equal(observerRes.events.length, 1, 'observer waiter still receives the event');
  assert.ok(
    h.delivered.some((d) => d.key === lead.key && d.text.includes('FALLBACK_SUPERVISOR_NOTICE')),
    'real supervisor must still receive tmux fallback when only observerOnly waiters were awakened',
  );

  // A real supervisor waiter suppresses the fallback delivery.
  const deliveredBefore = h.delivered.length;
  const supervisorPromise = h.team.waitSupervisorEvents(h.project.id, {
    timeoutMs: 5000,
    sessionRef: lead.key,
  });
  const second = await h.team.deliverSupervisorNotice(h.project.id, lead, {
    kind: 'report',
    workerName: worker.name,
    status: 'done',
    summary: 'task finished again',
    fallbackText: 'SHOULD_NOT_BE_INJECTED',
  });
  const supervisorRes = await supervisorPromise;
  assert.equal(second.ok, true);
  assert.equal(second.outOfBand, true);
  assert.equal(supervisorRes.events.length, 1);
  assert.equal(h.delivered.length, deliveredBefore, 'fallback must be skipped when a non-observerOnly supervisor waiter wakes');
});

test('T-67.3: TeamCoordinator.deliver refuses shell sessions instead of injecting prompt text as bash commands', async (t) => {
  const h = makeHarness(t);
  const shell = makeSession({ key: '%31', name: 'fallback-shell', tmuxSession: 'fallback-shell', kind: 'shell', status: 'shell', cwd: h.tmp });
  h.registry.sessions.set(shell.key, shell);

  const res = await h.team.deliver(shell, 'long prompt text that must never run in bash\n');
  assert.deepEqual(res, { ok: false, reason: 'shell_session' });
  assert.equal(h.delivered.length, 0, 'deliverer must not be called for shell sessions');
  assert.equal(h.router.tmux.sent?.length || 0, 0);

  // Supervisor fallback to a shell session is rejected the same way.
  const notice = await h.team.deliverSupervisorNotice(h.project.id, shell, {
    kind: 'report',
    fallbackText: 'should be refused',
  });
  assert.equal(notice.ok, false);
  assert.equal(notice.reason, 'shell_session');
  assert.equal(h.delivered.length, 0);
});

test('T-67.4: sweepPendingRetires never kills human-resumed sessions matched only by name/conversationId, but still cleans strict orphans', async (t) => {
  const h = makeHarness(t);
  const { team: teamRec } = h.team.ensureTeam(h.project.id);
  teamRec.members['agy:rev-old'] = {
    id: 'agy:rev-old',
    name: 'rev-old',
    spawnedBy: 'supervisor',
    isReviewer: true,
    retired: true,
    conversationId: 'conv-shared',
    spawnSessionKey: '%41',
    spawnPaneInstanceId: '%41:1700000100:4101',
    spawnTmuxSession: 'rev-old',
  };

  // Human resumes the same conversation under the same name, on a brand-new pane instance.
  const humanResumed = makeSession({
    key: '%77',
    name: 'rev-old',
    tmuxSession: 'rev-old',
    kind: 'shell',
    status: 'shell',
    cwd: h.tmp,
    paneInstanceId: '%77:1700009999:7701',
    logicalId: 'agy:human-resumed',
    conversationId: 'conv-shared',
  });
  h.registry.sessions.set(humanResumed.key, humanResumed);
  h.projectStore.assign(humanResumed, h.project.id);

  h.team.sweepPendingRetires({ now: Date.now() });
  assert.equal(
    h.killed.some((k) => k.key === humanResumed.key || k.name === 'rev-old'),
    false,
    'human-resumed conversation must not be killed by retired-member orphan cleanup',
  );
  assert.equal(h.registry.sessions.has(humanResumed.key), true);

  // Original retired reviewer pane (same spawnSessionKey + spawnPaneInstanceId) is still cleaned up.
  h.registry.sessions.delete(humanResumed.key);
  const originalOrphan = makeSession({
    key: '%41',
    name: 'rev-old',
    tmuxSession: 'rev-old',
    kind: 'shell',
    status: 'shell',
    cwd: h.tmp,
    paneInstanceId: '%41:1700000100:4101',
    logicalId: 'agy:rev-old',
  });
  h.registry.sessions.set(originalOrphan.key, originalOrphan);
  h.projectStore.assign(originalOrphan, h.project.id);
  h.team.sweepPendingRetires({ now: Date.now() });
  assert.equal(
    h.killed.some((k) => k.key === '%41' || k.name === 'rev-old'),
    true,
    'strict matching original orphan shell must still be cleaned up',
  );

  // Identity match (orphanSid === retired sid) also remains allowed.
  const durableKey = 'session:11111111-1111-1111-1111-111111111111';
  teamRec.members[durableKey] = {
    id: durableKey,
    name: 'durable-retired',
    spawnedBy: 'supervisor',
    retired: true,
    createdAt: Date.now() - 1000,
  };
  const durableOrphan = makeSession({
    key: durableKey,
    name: 'durable-retired',
    tmuxSession: 'durable-retired',
    kind: 'shell',
    status: 'shell',
    cwd: h.tmp,
    paneInstanceId: `${durableKey}:999999:42`,
  });
  h.registry.sessions.set(durableOrphan.key, durableOrphan);
  h.projectStore.assign(durableOrphan, h.project.id);
  h.team.sweepPendingRetires({ now: Date.now() });
  assert.equal(h.killed.some((k) => k.key === durableKey), true, 'orphan matching retired sid identity must be cleaned up');
});

test('T-67.5: task done and acceptance council approval auto-verify unverified task evidence while preserving human overrides', async (t) => {
  const h = makeHarness(t);
  const { task: t1 } = h.team.addTask(h.project.id, { title: 'Task one' });
  const { task: t2 } = h.team.addTask(h.project.id, { title: 'Task two' });
  const e1 = h.team.admitEvidence(h.project.id, { taskId: t1.id, owner: 'w1', title: 'evidence one', evidenceText: 'tests pass' });
  const e2 = h.team.admitEvidence(h.project.id, { taskId: t1.id, owner: 'w1', title: 'evidence two', evidenceText: 'rejected claim' });
  const e3 = h.team.admitEvidence(h.project.id, { taskId: t2.id, owner: 'w2', title: 'other task', evidenceText: 'other' });
  h.team.verifyEvidence(h.project.id, { id: e2.id, verdict: 'rejected', verifiedBy: 'human', note: 'keep rejected' });

  h.team.updateTask(h.project.id, t1.id, { status: 'done' }, { actor: 'supervisor' });
  const rec = h.team.getTeam(h.project.id);
  const byId = (id) => rec.evidence.find((e) => e.id === id);
  assert.equal(byId(e1.id).verification.status, 'verified');
  assert.equal(byId(e1.id).verification.verifiedBy, 'supervisor');
  assert.ok(byId(e1.id).verification.verifiedAt > 0);
  assert.match(byId(e1.id).verification.verifyNote, new RegExp(t1.id));
  assert.equal(byId(e2.id).verification.status, 'rejected', 'manually rejected evidence must not be auto-verified');
  assert.equal(byId(e3.id).verification.status, 'unverified', 'evidence for another task must stay unverified');

  // Human override still works after automatic verification.
  h.team.verifyEvidence(h.project.id, { id: e1.id, verdict: 'rejected', verifiedBy: 'human', note: 'override' });
  assert.equal(byId(e1.id).verification.status, 'rejected');
  assert.equal(byId(e1.id).verification.verifiedBy, 'human');

  // Acceptance council approval auto-verifies evidence for tasks in that acceptance.
  const { task: t3 } = h.team.addTask(h.project.id, { title: 'Accept task' });
  const { task: t4 } = h.team.addTask(h.project.id, { title: 'Unrelated task' });
  h.team.updateTask(h.project.id, t3.id, { status: 'done' }, { actor: 'user' });
  h.team.updateTask(h.project.id, t4.id, { status: 'in_progress' }, { actor: 'user' });
  const e4 = h.team.admitEvidence(h.project.id, { taskId: t3.id, owner: 'w3', title: 'accept evidence', evidenceText: 'verified artifact' });
  const e5 = h.team.admitEvidence(h.project.id, { taskId: t4.id, owner: 'w4', title: 'unrelated evidence', evidenceText: 'still pending' });
  // Confirm t3 evidence is unverified again before acceptance (updateTask above already verified it; seed a new one).
  const e6 = h.team.admitEvidence(h.project.id, { taskId: t3.id, owner: 'w3', title: 'post-done evidence', evidenceText: 'late artifact' });
  assert.equal(byId(e6.id).verification.status, 'unverified');

  const now = Date.now();
  rec.activeProposition = {
    id: 'P-01',
    prompt: 'acceptance proposition',
    triggerReason: 'button',
    stage: 'executing',
    planCouncilId: '',
    acceptCouncilId: 'C-01',
    taskIds: [t3.id],
    startedAt: now - 1000,
    planApprovedAt: now - 900,
    acceptedAt: 0,
  };
  rec.councils.push({
    id: 'C-01',
    phase: 'accept',
    propositionId: 'P-01',
    leadId: '',
    leadName: 'lead',
    topic: '[验收评审] acceptance proposition',
    brief: 'verify artifacts',
    taskIds: [t3.id],
    reviewerModel: 'gpt-6.3-astra',
    maxRounds: 3,
    round: 1,
    status: 'open',
    waitingOn: 'reviewer',
    reviewerId: 'rev-sid',
    reviewerKey: '%50',
    reviewerName: 'rev-c-01',
    turns: [],
    decisionNote: '',
    decidedBy: '',
    escalationId: '',
    lastVerdictRound: 0,
    lastVerdictAt: 0,
    roundDispatchedAt: now,
    createdAt: now,
    updatedAt: now,
    reviewers: [{
      id: 'rev-sid',
      key: '%50',
      name: 'rev-c-01',
      agent: 'codex',
      model: 'gpt-6.3-astra',
      roundVerdict: '',
      roundSummary: '',
      lastVerdictRound: 0,
    }],
  });

  const verdictRes = await h.team.submitCouncilVerdict(h.project.id, 'C-01', {
    verdict: 'approve',
    summary: 'Independently verified all artifacts',
    actor: 'rev-c-01',
    fromRef: 'rev-c-01',
  });
  assert.equal(verdictRes.status, 'approved');
  assert.equal(rec.activeProposition.stage, 'accepted');
  assert.equal(byId(e6.id).verification.status, 'verified');
  assert.equal(byId(e6.id).verification.verifiedBy, 'reviewer');
  assert.match(byId(e6.id).verification.verifyNote, /C-01/);
  assert.equal(byId(e5.id).verification.status, 'unverified', 'unrelated task evidence must remain unverified');
  assert.equal(byId(e4.id).verification.status, 'verified');
});
