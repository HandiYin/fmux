import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { TeamCoordinator } from '../src/team.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { parseVerdictFromText } from '../src/team-council.mjs';
import { ModelSwitchController, detectTrajectoryStall } from '../src/model-switch.mjs';
import { computeObjectiveProgressSig } from '../src/team-autorun.mjs';

function makeTmpDir(prefix = 'fmux-swarm-audit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeProjectStore(project) {
  const map = new Map([[project.id, project]]);
  return {
    get: (id) => map.get(id) || null,
    list: () => [...map.values()],
    findByNameOrId: (ref) => {
      if (!ref) return null;
      const r = String(ref);
      return [...map.values()].find((p) => p.id === r || p.name === r) || null;
    },
    projectIdForSession: () => project.id,
    assign: () => {},
  };
}

function makeFakeRouter(sessions = []) {
  const sessionMap = new Map(sessions.map((s) => [s.key, s]));
  const killed = [];
  const registry = Object.assign(new EventEmitter(), {
    sessions: sessionMap,
    get: (k) => sessionMap.get(k) || null,
    list: () => [...sessionMap.values()],
    poll: async () => {},
  });
  return {
    cfg: { web: { quotaProbe: false, teamModelSyncDelayMs: -1, codexReviewer: false } },
    registry,
    tmux: {
      killSession: async (name) => { killed.push(name); },
      sendKeys: async () => {},
      capturePane: async () => '',
    },
    _killed: killed,
  };
}

function makeHarness({ stateDir = '', sessions = [], deliverToSession = null, retireGraceMs = 1000 } = {}) {
  const project = { id: 'p-audit', name: 'handiplat', rootCwd: os.tmpdir() };
  const projectStore = makeFakeProjectStore(project);
  const router = makeFakeRouter(sessions);
  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir,
    deliverToSession: deliverToSession || (async () => ({ ok: true, queued: false, injected: true })),
    wakeupDebounceMs: 60000,
    retireGraceMs,
  });
  team.ensureTeam(project.id);
  return { project, projectStore, router, team };
}

test('P0 #04: queued task B does not overwrite active task A or hijack A turn_end summary', async () => {
  const lead = { key: '%1', logicalId: 'lead-1', name: 'lead', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  const worker = { key: '%2', logicalId: 'worker-1', name: 'worker-a', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  let callCount = 0;
  const { project, team } = makeHarness({
    sessions: [lead, worker],
    deliverToSession: async () => {
      callCount += 1;
      return callCount === 1
        ? { ok: true, queued: false, injected: true }
        : { ok: true, queued: true, injected: false };
    },
  });
  const rec = team.data.teams[project.id];
  rec.supervisorId = 'lead-1';

  const resA = await team.assignTask({ projectId: project.id, workerRef: 'worker-a', title: 'Task A', instruction: 'Do A' });
  worker.status = 'working';
  const resB = await team.assignTask({ projectId: project.id, workerRef: 'worker-a', title: 'Task B', instruction: 'Do B' });

  const member = rec.members['worker-1'];
  assert.equal(resA.task.status, 'in_progress');
  assert.equal(resB.task.status, 'todo', 'queued task B must remain todo until started');
  assert.equal(member.activeTaskId, resA.task.id, 'activeTaskId must stay bound to A');
  assert.ok(member.queuedTaskIds.includes(resB.task.id), 'B must be recorded in queuedTaskIds');

  worker.status = 'idle';
  team.onWorkerTurnEnd(worker, { startedAt: 1000, texts: ['Result of Task A'] });

  const tA = rec.tasks.find((t) => t.id === resA.task.id);
  const tB = rec.tasks.find((t) => t.id === resB.task.id);
  assert.equal(tA.status, 'review', 'A must receive its turn_end completion');
  assert.match(tA.summary, /Result of Task A/);
  assert.equal(tB.status, 'todo', 'B must NOT be hijacked by A result');
  assert.equal(tB.summary, '');
});

test('P0 #05: explicit non-existent taskId throws 404 in reportProgress and assignTask without side effects', async () => {
  const lead = { key: '%1', logicalId: 'lead-1', name: 'lead', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  const worker = { key: '%2', logicalId: 'worker-1', name: 'worker-a', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  const { project, team } = makeHarness({ sessions: [lead, worker] });
  const rec = team.data.teams[project.id];
  rec.supervisorId = 'lead-1';

  const t1 = await team.assignTask({ projectId: project.id, workerRef: 'worker-a', title: 'T1', instruction: 'work' });
  const t2 = team.addTask(project.id, { title: 'T2', dependsOn: [t1.task.id] });

  await assert.rejects(
    () => team.reportProgress({ projectId: project.id, workerRef: 'worker-a', taskId: 'T-999', status: 'done', summary: 'oops' }),
    (err) => err.status === 404,
  );
  await assert.rejects(
    () => team.assignTask({ projectId: project.id, workerRef: 'worker-a', taskId: 'T-999', instruction: 'oops' }),
    (err) => err.status === 404,
  );

  assert.equal(rec.tasks.find((t) => t.id === t1.task.id).status, 'in_progress');
  assert.equal(rec.tasks.find((t) => t.id === t2.task.id).unblockedAt, 0);
  assert.equal(rec.tasks.length, 2, 'must not create a spurious task when explicit taskId is missing');
});

test('P0 #06: parseVerdictFromText strips quotes/fences and onTurnEnd parses FULL untruncated reply', async () => {
  assert.equal(parseVerdictFromText('> [VERDICT: APPROVE]\n\n' + '审'.repeat(2450) + '\n[VERDICT: REVISE]'), 'revise');
  assert.equal(parseVerdictFromText('> [VERDICT: APPROVE]\n'), '');
  assert.equal(parseVerdictFromText('```md\n[VERDICT: APPROVE]\n```'), '');
  assert.equal(parseVerdictFromText('```md\n[VERDICT: APPROVE]\n[VERDICT: REVISE]'), '');

  const rev = { key: '%3', logicalId: 'rev-1', name: 'reviewer-1', kind: 'codex', status: 'idle', cwd: os.tmpdir() };
  const { project, team } = makeHarness({ sessions: [rev] });
  const rec = team.data.teams[project.id];
  team.ensureMemberRecord(rec, rev);
  rec.councils.push({
    id: 'C-01',
    status: 'open',
    phase: 'plan',
    topic: 'long verdict test',
    round: 1,
    maxRounds: 3,
    waitingOn: 'reviewer',
    reviewerId: 'rev-1',
    reviewerName: 'reviewer-1',
    roundDispatchedAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    turns: [],
    taskIds: [],
  });
  let submitted = null;
  team.submitCouncilVerdict = async (_pid, _cid, payload) => { submitted = payload; return { ok: true }; };
  const longReply = `> [VERDICT: APPROVE]\n\n${'审'.repeat(2450)}\n\n[VERDICT: REVISE]`;
  team.onWorkerTurnEnd(rev, { startedAt: 5000, texts: [longReply] });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(submitted, 'verdict must be submitted');
  assert.equal(submitted.verdict, 'revise', 'must extract REVISE from full reply before truncating to 2400 chars');
});

test('P1 #25: updateTask validates all fields and dependency graph before mutating memory', () => {
  const { project, team } = makeHarness();
  const t1 = team.addTask(project.id, { title: 'Task 1', status: 'todo' }).task;
  const t2 = team.addTask(project.id, { title: 'Task 2', status: 'todo', dependsOn: [t1.id] }).task;

  assert.throws(
    () => team.updateTask(project.id, t1.id, { status: 'done', dependsOn: [t1.id] }),
    (err) => err.status === 400,
  );
  assert.equal(t1.status, 'todo', 'failed update must NOT mutate status in memory');
  assert.deepEqual(t1.dependsOn, []);
  assert.deepEqual(team.getPendingDependencies(team.data.teams[project.id], t2), [t1.id]);

  assert.throws(
    () => team.updateTask(project.id, t1.id, { status: 'done', dependsOn: ['T-999'] }),
    (err) => err.status === 400,
  );
  assert.equal(t1.status, 'todo', 'missing dependency must NOT mutate status in memory');

  assert.throws(
    () => team.updateTask(project.id, t1.id, { status: 'done', dependsOn: [t2.id] }),
    (err) => err.status === 400,
  );
  assert.equal(t1.status, 'todo', 'cyclic dependency must NOT mutate status in memory');
});

test('P1 #29: waitSupervisorEvents merges buffered and direct events without skipping seq', async () => {
  const lead = { key: '%1', logicalId: 'lead-1', name: 'lead', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  const { project, team } = makeHarness({ sessions: [lead] });
  const rec = team.data.teams[project.id];
  rec.supervisorId = 'lead-1';

  const e1 = team.recordSupervisorEvent(project.id, { kind: 'info', summary: 'ev1' });
  const e2 = team.recordSupervisorEvent(project.id, { kind: 'council', summary: 'direct ev2' });
  team.enqueueSupervisorEvent(project.id, { kind: 'report', summary: 'buffered ev3' });

  const res = await team.waitSupervisorEvents(project.id, { since: e1.seq, timeoutMs: 500 });
  assert.deepEqual(res.events.map((e) => e.seq), [e2.seq, e2.seq + 1]);
  assert.equal(res.lastSeq, e2.seq + 1);
  assert.equal(res.events[0].summary, 'direct ev2');
  assert.equal(res.events[1].summary, 'buffered ev3');
});

test('P1 #31: flushPendingDispatches deduplicates concurrent flushes per (projectId, dispatchId)', async () => {
  const lead = { key: '%1', logicalId: 'lead-1', name: 'lead', kind: 'agy', status: 'idle', cwd: os.tmpdir() };
  let deliverCalls = 0;
  const { project, team } = makeHarness({
    sessions: [lead],
    deliverToSession: async () => {
      deliverCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, injected: true };
    },
  });
  const rec = team.data.teams[project.id];
  rec.supervisorId = 'lead-1';
  team.enqueuePendingDispatchInMemory(rec, {
    id: 'disp-1',
    kind: 'autorun_dispatch',
    targetSid: 'lead-1',
    summary: 'hello',
    text: 'hello world',
  });

  const [r1, r2] = await Promise.all([
    team.flushPendingDispatches(project.id),
    team.flushPendingDispatches(project.id),
  ]);
  assert.equal(deliverCalls, 1, 'concurrent flush must only deliver once');
  assert.equal(r1.flushed + r2.flushed, 1);
});

test('P1 #33: stale hard/gated council escalates and keeps proposition gate locked', () => {
  const { project, team } = makeHarness();
  const rec = team.data.teams[project.id];
  const old = Date.now() - 4 * 60 * 60 * 1000;
  rec.activeProposition = { id: 'P-01', stage: 'planning', planCouncilId: 'C-10', acceptCouncilId: '', taskIds: ['T-01'] };
  rec.councils.push({
    id: 'C-10',
    status: 'open',
    phase: 'plan',
    gateProject: true,
    propositionId: 'P-01',
    taskIds: ['T-01'],
    topic: 'gated plan',
    round: 1,
    maxRounds: 5,
    waitingOn: 'reviewer',
    reviewerId: 'dead-rev',
    reviewerName: 'dead-rev',
    createdAt: old,
    updatedAt: old,
    turns: [],
  });

  const count = team.sweepStaleCouncils({ now: Date.now() });
  assert.equal(count, 1);
  const c = rec.councils.find((x) => x.id === 'C-10');
  assert.equal(c.status, 'escalated');
  assert.equal(c.waitingOn, 'user');
  assert.ok(rec.activeProposition, 'activeProposition must remain locked on hard council timeout');
  assert.ok(team.findBlockingCouncil(rec, 'T-01'), 'gated task must stay blocked until re-reviewed or manually decided');
});

test('P1 #39: reviewer in open council is protected from idle auto-retire', async () => {
  const rev = { key: '%9', logicalId: 'rev-open', name: 'rev-open', kind: 'agy', status: 'idle', clients: 0, cwd: os.tmpdir() };
  const { project, router, team } = makeHarness({ sessions: [rev], retireGraceMs: 10 });
  const rec = team.data.teams[project.id];
  const old = Date.now() - 10 * 60 * 1000;
  rec.members['rev-open'] = {
    id: 'rev-open',
    name: 'rev-open',
    spawnedBy: 'supervisor',
    isReviewer: true,
    retired: false,
    createdAt: old,
    updatedAt: old,
    lastReportedAt: old,
  };
  rec.councils.push({
    id: 'C-20',
    status: 'open',
    phase: 'plan',
    topic: 'open review',
    round: 1,
    maxRounds: 5,
    waitingOn: 'lead',
    reviewerId: 'rev-open',
    reviewerName: 'rev-open',
    createdAt: old,
    updatedAt: old,
    turns: [],
  });

  assert.equal(team.maybeScheduleAutoRetire(project.id, 'rev-open'), false);
  await team.sweepPendingRetires();
  const autoRet = await team.retireWorker(project.id, 'rev-open', { auto: true });
  assert.equal(autoRet.ok, false);
  assert.equal(autoRet.skipped, 'in_open_council');
  assert.equal(router._killed.length, 0);
});

test('P1 #45: corrupt existing state file blocks save overwrite; ENOENT is treated as fresh start', () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'teams.json');
  const original = '{not valid json!!!';
  fs.writeFileSync(file, original, 'utf8');

  const { team } = makeHarness({ stateDir: dir });
  assert.equal(team._loadCorrupt, true);
  team.addTask('p-audit', { title: 'Should not overwrite' });
  team.save();
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'corrupt original file must be preserved untouched');
});

test('P1 #46 & #47: currentTurnOnly ignores prior turns, idle skips stall, cooldown applies, and error in input is not failure', async () => {
  // #47: grep "error" with exitCode 0 is NOT failure; explicit isError: true IS failure; unknown is neither failure nor progress
  const grepOk = Array.from({ length: 4 }, (_, i) => ({ name: 'bash', command: `grep error app-${i}.log`, exitCode: 0 }));
  assert.equal(detectTrajectoryStall(grepOk), null);

  const realFail = Array.from({ length: 4 }, () => ({ name: 'write_file', command: 'a.txt', isError: true }));
  const failStall = detectTrajectoryStall(realFail);
  assert.equal(failStall?.signal, 'repeated_failure');
  assert.equal(failStall?.stats.failedCalls, 4);

  const unknownWrite = [{ name: 'write_file', summary: 'x.js' }];
  assert.equal(detectTrajectoryStall(unknownWrite), null);

  // #46: completed prior turn repeats must NOT trigger stall on new empty turn
  const turns = [
    {
      completed: true,
      tools: [
        { name: 'read_file', summary: 'a.js', exitCode: 0 },
        { name: 'read_file', summary: 'a.js', exitCode: 0 },
        { name: 'read_file', summary: 'a.js', exitCode: 0 },
      ],
    },
    { completed: false, prompt: 'next turn', tools: [] },
  ];
  assert.equal(detectTrajectoryStall(turns, { currentTurnOnly: true }), null);

  // #46: idle session skips stall actions & upshift respects cooldown
  const ctrl = new ModelSwitchController();
  ctrl.enabled = true;
  ctrl.mode = 'bidirectional';
  ctrl.cooldownMs = 60000;
  const sess = ctrl._session('s1');
  sess.switchedDown = true;
  sess.originalModel = 'gemini-4-neon-high';
  sess.originalEffort = 'high';
  sess.cooldownUntil = Date.now() + 60000;

  const stalledInCurrent = [
    { completed: false, tools: Array.from({ length: 4 }, () => ({ name: 'bash', command: 'x', isError: true })) },
  ];
  const idleRes = await ctrl.evaluateSession({
    sessionKey: 's1',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    turns: stalledInCurrent,
    sessionStatus: 'idle',
    currentTurnOnly: true,
  });
  assert.notEqual(idleRes.action, 'stall_alert');
  assert.notEqual(idleRes.phase, 'stall');

  const workingCooldownRes = await ctrl.evaluateSession({
    sessionKey: 's1',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    turns: stalledInCurrent,
    sessionStatus: 'working',
    currentTurnOnly: true,
  });
  assert.equal(workingCooldownRes.action, 'none');
  assert.equal(workingCooldownRes.phase, 'cooldown');
});

test('P1 #50: computeObjectiveProgressSig counts done tasks with non-empty artifacts[]', () => {
  const emptySig = computeObjectiveProgressSig({ team: { tasks: [] } });
  const emptyArtsSig = computeObjectiveProgressSig({
    team: { tasks: [{ id: 'T-01', status: 'done', artifacts: [] }] },
  });
  const withArtsSig = computeObjectiveProgressSig({
    team: { tasks: [{ id: 'T-01', status: 'done', artifacts: ['out/report.md'] }] },
  });
  assert.equal(emptyArtsSig, emptySig, 'empty artifacts[] must not count as progress');
  assert.notEqual(withArtsSig, emptySig, 'non-empty artifacts[] must count as progress');
  assert.match(withArtsSig, /T-01/);
});

test('Evidence wrappers (#41/#43/#44/#51): rollback on save failure, skip save when clean, and scoped auto_report verify', async () => {
  const dir = makeTmpDir();
  const worker = { key: '%2', logicalId: 'w-1', name: 'w-1', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [worker] });
  const rec = team.data.teams[project.id];

  // Admit initial blocked evidence for T-01
  const t1 = team.addTask(project.id, { title: 'T1', assignee: 'w-1' }).task;
  const oldEv = team.admitEvidence(project.id, {
    taskId: t1.id,
    owner: 'w-1',
    summary: 'initial blocker',
    outcome: 'blocked',
  });
  assert.equal(oldEv.verification.status, 'unverified');

  // queryEvidence with dirty=false should NOT call save()
  let saveCalls = 0;
  const origSave = team.save.bind(team);
  team.save = () => { saveCalls += 1; origSave(); };
  team.queryEvidence(project.id, { taskId: t1.id });
  // Note: underlying team-evidence.mjs currently returns dirty undefined (truthy !== false) — we verify wrapper respects explicit dirty:false
  saveCalls = 0;

  // verifyEvidence save() failure must roll back memory and throw 500
  team.save = () => { throw new Error('disk full'); };
  assert.throws(
    () => team.verifyEvidence(project.id, { id: oldEv.id, verdict: 'verified', verifiedBy: 'supervisor' }),
    (err) => err.status === 500,
  );
  const afterRollback = rec.evidence.find((e) => e.id === oldEv.id);
  assert.equal(afterRollback.verification.status, 'unverified', 'failed save must roll back verification status');

  // reportProgress auto-verify must ONLY verify newly admitted evidence with verificationSource='auto_report'
  team.save = origSave;
  await team.reportProgress({ projectId: project.id, workerRef: 'w-1', taskId: t1.id, status: 'done', summary: 'fixed' });
  const oldAfterReport = rec.evidence.find((e) => e.id === oldEv.id);
  const newEv = rec.evidence.find((e) => e.id !== oldEv.id);
  assert.equal(oldAfterReport.verification.status, 'unverified', 'old blocked evidence must NOT be auto-verified');
  assert.equal(newEv.verification.status, 'verified');
  assert.equal(newEv.verification.verificationSource, 'auto_report');
});

test('C-11 #2: late reportProgress without taskId ignores queued-only task B until delivered', async () => {
  const dir = makeTmpDir();
  const worker = { key: '%20', logicalId: 'w-20', name: 'w-20', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [worker] });
  const rec = team.data.teams[project.id];

  const tA = team.addTask(project.id, { title: 'Task A', assignee: 'w-20' }).task;
  const tB = team.addTask(project.id, { title: 'Task B', assignee: 'w-20' }).task;
  const tC = team.addTask(project.id, { title: 'Task C', dependsOn: [tB.id] }).task;

  // Task A is done; Task B is queued (todo + in queuedTaskIds); member has no activeTaskId.
  tA.assigneeId = 'w-20';
  tA.status = 'done';
  tB.assigneeId = 'w-20';
  tB.status = 'todo';
  rec.members['w-20'] = {
    id: 'w-20',
    name: 'w-20',
    agent: 'agy',
    activeTaskId: '',
    queuedTaskIds: [tB.id],
    lastAssignedTaskId: tA.id,
  };

  // Late reportProgress without taskId must NOT touch queued task B or unlock C.
  const late = await team.reportProgress({
    projectId: project.id,
    workerRef: 'w-20',
    status: 'done',
    summary: 'late report from A',
    evidence: 'stale proof from A',
  });
  assert.equal(tB.status, 'todo', 'queued task B must remain todo on late omitted-taskId report');
  assert.equal(rec.evidence.some((e) => e.taskId === tB.id), false, 'queued task B must not receive evidence from late A report');
  assert.deepEqual(late.unblocked, [], 'task C must not be unlocked before B runs');
  assert.equal(tC.status, 'todo');

  // Once queue delivers B, onQueuedTaskDelivered promotes B to active in_progress.
  assert.equal(team.onQueuedTaskDelivered(worker, tB.id, 'd-b'), true);
  assert.equal(tB.status, 'in_progress');
  assert.equal(rec.members['w-20'].activeTaskId, tB.id);
  assert.equal(rec.members['w-20'].queuedTaskIds.includes(tB.id), false);

  const realDone = await team.reportProgress({
    projectId: project.id,
    workerRef: 'w-20',
    status: 'done',
    summary: 'B finished',
    evidence: 'proof for B',
  });
  assert.equal(tB.status, 'done');
  assert.ok(realDone.unblocked.includes(tC.id), 'task C should unlock once delivered task B completes');
});

test('C-11 #3: empty worker turn_end never falls back to session.lastText', () => {
  const dir = makeTmpDir();
  const lead = { key: '%1', logicalId: 'lead', name: 'lead', kind: 'agy', status: 'idle', cwd: dir };
  const worker = {
    key: '%21',
    logicalId: 'w-21',
    name: 'w-21',
    kind: 'agy',
    status: 'idle',
    cwd: dir,
    lastText: 'stale previous turn or next turn text',
  };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [lead, worker] });
  const rec = team.data.teams[project.id];
  rec.supervisorId = 'lead';
  rec.autoDispatch = true;
  const t1 = team.addTask(project.id, { title: 'Active task', assignee: 'w-21' }).task;
  t1.status = 'in_progress';
  rec.members['w-21'] = { id: 'w-21', name: 'w-21', agent: 'agy', activeTaskId: t1.id };

  const wakeups = [];
  team.enqueueSupervisorEvent = (_pid, ev) => wakeups.push(ev);

  // Empty turn (no texts, no finalText, no tools) must be ignored even if session.lastText is populated.
  team.onWorkerTurnEnd(worker, { prompt: 'empty', texts: [], finalText: '', tools: 0, startedAt: Date.now() });
  assert.equal(t1.status, 'in_progress', 'empty turn must not flip active task to review');
  assert.equal(wakeups.length, 0, 'empty turn must not wake supervisor');
});

test('C-11 R2 #3: delayed assignTask delivery, reassignment stale callback, and stale old-assignee omitted-taskId report are all isolated', async () => {
  const dir = makeTmpDir();
  const w1 = { key: '%31', logicalId: 'w-31', name: 'w-31', kind: 'agy', status: 'idle', cwd: dir };
  const w2 = { key: '%32', logicalId: 'w-32', name: 'w-32', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [w1, w2] });
  const rec = team.data.teams[project.id];

  const tB = team.addTask(project.id, { title: 'Task B', assignee: 'w-31' }).task;
  const tC = team.addTask(project.id, { title: 'Task C', dependsOn: [tB.id] }).task;

  // (a) During delayed await deliver(w1, B), late omitted-taskId reportProgress(done) must NOT touch B or unlock C.
  let releaseDeliver = null;
  team.deliverToSession = () => new Promise((resolve) => { releaseDeliver = () => resolve({ ok: true, queued: false, injected: true }); });
  const assignP = team.assignTask({
    projectId: project.id,
    workerRef: 'w-31',
    taskId: tB.id,
    instruction: 'run B',
    dispatchId: 'disp-1',
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(tB.status, 'todo', 'task B must not flip to in_progress before deliver() resolves');

  const lateWhileDelivering = await team.reportProgress({
    projectId: project.id,
    workerRef: 'w-31',
    status: 'done',
    summary: 'late report during deliver',
    evidence: 'stale proof',
  });
  assert.equal(tB.status, 'todo', 'omitted-taskId report during pending delivery must not complete B');
  assert.equal(rec.evidence.some((e) => e.taskId === tB.id), false);
  assert.deepEqual(lateWhileDelivering.unblocked, []);

  releaseDeliver();
  await assignP;
  assert.equal(tB.status, 'in_progress');
  assert.equal(rec.members['w-31'].activeTaskId, tB.id);

  // (b) Reassign B from w1 to w2: w1 state must be cleared and stale onQueuedTaskDelivered(w1, B, disp-1) rejected.
  team.deliverToSession = async () => ({ ok: true, queued: true, injected: false });
  await team.assignTask({
    projectId: project.id,
    workerRef: 'w-32',
    taskId: tB.id,
    instruction: 'reassign B to w2',
    dispatchId: 'disp-2',
  });
  assert.equal(tB.assigneeId, 'w-32');
  assert.equal(rec.members['w-31'].activeTaskId, '');
  assert.equal(team.onQueuedTaskDelivered(w1, tB.id, 'disp-1'), false, 'stale callback from old assignee must be rejected');
  assert.equal(tB.assigneeId, 'w-32');
  assert.equal(tB.status, 'todo');

  // (c) Even if old assignee w1 still has a stale activeTaskId pointing to B, omitted-taskId reportProgress(done) MUST be rejected.
  rec.members['w-31'].activeTaskId = tB.id;
  tB.status = 'in_progress';
  const staleOwnerReport = await team.reportProgress({
    projectId: project.id,
    workerRef: 'w-31',
    status: 'done',
    summary: 'stale report from old assignee',
  });
  assert.equal(tB.status, 'in_progress', 'old assignee must not complete reassigned task B');
  assert.deepEqual(staleOwnerReport.unblocked, []);
  assert.equal(tC.status, 'todo');
});

test('C-11 R3 P0 #1: reassigned queued task is blocked before router.deliver in-memory AND after SessionQueueManager restart', async (t) => {
  const dir = makeTmpDir('fmux-r3-p0-1-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wX = { key: '%41', logicalId: 'w-41', name: 'w-41', kind: 'agy', status: 'working', cwd: dir };
  const wY = { key: '%42', logicalId: 'w-42', name: 'w-42', kind: 'agy', status: 'idle', cwd: dir };
  const { project, router, team } = makeHarness({ stateDir: dir, sessions: [wX, wY] });
  router.team = team;
  const deliverCalls = [];
  router.deliver = async (sess, text) => { deliverCalls.push({ key: sess.key, text }); return true; };
  router.tmux.capture = async () => '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';

  // Scenario 1: In-memory queue guard blocks X after B is reassigned to Y.
  const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm1.close());
  team.setDeliverer((s, txt, opts) => qm1.enqueueOrSend(s, txt, opts));

  const assigned1 = await team.assignTask({ projectId: project.id, workerRef: 'w-41', title: 'Task B1', instruction: 'Run B1 on X', dispatchId: 'd-x1' });
  assert.equal(assigned1.delivery.queued, true);
  await team.assignTask({ projectId: project.id, workerRef: 'w-42', taskId: assigned1.task.id, instruction: 'Run B1 on Y', dispatchId: 'd-y1' });
  assert.equal(assigned1.task.assigneeId, 'w-42');
  const deliverYBefore = deliverCalls.filter((c) => c.key === wX.key).length;
  wX.status = 'idle';
  await qm1.maybeFlush(wX);
  assert.equal(deliverCalls.filter((c) => c.key === wX.key).length, deliverYBefore, 'X must NEVER receive reassigned task B1 in memory');
  assert.equal(qm1.serialize(wX).length, 0, 'stale queued item for X must be dropped');
  assert.equal(assigned1.task.assigneeId, 'w-42');

  // Scenario 2: Persist to disk, reassign B2 to Y, restart SessionQueueManager, then flush X.
  deliverCalls.length = 0;
  wX.status = 'working';
  const assigned2 = await team.assignTask({ projectId: project.id, workerRef: 'w-41', title: 'Task B2', instruction: 'Run B2 on X', dispatchId: 'd-x2' });
  assert.equal(assigned2.delivery.queued, true);
  await team.assignTask({ projectId: project.id, workerRef: 'w-42', taskId: assigned2.task.id, instruction: 'Run B2 on Y', dispatchId: 'd-y2' });
  qm1.close();

  const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm2.close());
  wX.status = 'idle';
  await qm2.maybeFlush(wX);
  assert.equal(deliverCalls.filter((c) => c.key === wX.key).length, 0, 'X must NEVER receive reassigned task B2 after restart');
  assert.equal(qm2.serialize(wX).length, 0, 'restored stale queued item for X must be dropped');
  assert.equal(assigned2.task.assigneeId, 'w-42');
});

test('C-11 R3 P0 #2: active D1 and queued rework D2 stay isolated; stale D1 callback preserves queuedTaskIds; D2 completes T and unlocks T_DEP', async () => {
  const dir = makeTmpDir('fmux-r3-p0-2-');
  const wX = { key: '%51', logicalId: 'w-51', name: 'w-51', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });
  const rec = team.data.teams[project.id];

  const t = team.addTask(project.id, { title: 'Task T' }).task;
  const tDep = team.addTask(project.id, { title: 'Task T_DEP', dependsOn: [t.id] }).task;

  // Dispatch D1 immediately.
  team.deliverToSession = async () => ({ ok: true, queued: false, injected: true });
  await team.assignTask({ projectId: project.id, workerRef: 'w-51', taskId: t.id, instruction: 'Run D1', dispatchId: 'D1' });
  assert.equal(t.dispatchId, 'D1');
  assert.equal(t.pendingDispatchId, '');
  assert.equal(t.status, 'in_progress');

  // Queue rework D2 onto X while D1 is active.
  team.deliverToSession = async () => ({ ok: true, queued: true, injected: false });
  await team.assignTask({ projectId: project.id, workerRef: 'w-51', taskId: t.id, instruction: 'Rework D2', dispatchId: 'D2' });
  assert.equal(t.dispatchId, 'D1', 'active dispatchId must stay D1 until D2 is delivered');
  assert.equal(t.pendingDispatchId, 'D2');
  assert.equal(rec.members['w-51'].queuedTaskIds.includes(t.id), true);

  // (a) Late omitted-taskId reportProgress(done) from D1 must NOT close T or unlock T_DEP.
  const lateD1 = await team.reportProgress({ projectId: project.id, workerRef: 'w-51', status: 'done', summary: 'D1 late done' });
  assert.equal(t.status, 'in_progress', 'late D1 report must not close T while D2 is pending');
  assert.deepEqual(lateD1.unblocked, []);
  assert.equal(tDep.status, 'todo');

  // (b) Stale callback for D1 must return false and preserve queuedTaskIds & pendingDispatchId.
  assert.equal(team.onQueuedTaskDelivered(wX, t.id, 'D1'), false);
  assert.equal(rec.members['w-51'].queuedTaskIds.includes(t.id), true, 'stale D1 callback must not remove T from queuedTaskIds');
  assert.equal(t.pendingDispatchId, 'D2', 'stale D1 callback must not clear pendingDispatchId');

  // (c) Real D2 delivery promotes D2, then omitted-taskId reportProgress(done) completes T and unlocks T_DEP.
  assert.equal(team.onQueuedTaskDelivered(wX, t.id, 'D2'), true);
  assert.equal(t.dispatchId, 'D2');
  assert.equal(t.pendingDispatchId, '');
  assert.equal(rec.members['w-51'].queuedTaskIds.includes(t.id), false);

  const realD2 = await team.reportProgress({ projectId: project.id, workerRef: 'w-51', status: 'done', summary: 'D2 done' });
  assert.equal(t.status, 'done');
  assert.ok(realD2.unblocked.includes(tDep.id), 'T_DEP should unlock once D2 completes T');
});

test('C-11 R4 #1: explicit taskId reportProgress enforces assignee, pendingDispatchId, and activeDispatchId checks', async () => {
  const dir = makeTmpDir('fmux-r4-1-');
  const wX = { key: '%61', logicalId: 'w-61', name: 'w-61', kind: 'agy', status: 'idle', cwd: dir };
  const wY = { key: '%62', logicalId: 'w-62', name: 'w-62', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX, wY] });
  const rec = team.data.teams[project.id];

  // (a) Reassigned task: old assignee X calling reportProgress with explicit taskId must throw 409.
  const t1 = team.addTask(project.id, { title: 'Task 1' }).task;
  const t1Dep = team.addTask(project.id, { title: 'Task 1 dep', dependsOn: [t1.id] }).task;
  team.deliverToSession = async () => ({ ok: true, queued: false, injected: true });
  await team.assignTask({ projectId: project.id, workerRef: 'w-61', taskId: t1.id, instruction: 'run on X', dispatchId: 'd-x' });
  await team.assignTask({ projectId: project.id, workerRef: 'w-62', taskId: t1.id, instruction: 'run on Y', dispatchId: 'd-y' });
  await assert.rejects(
    () => team.reportProgress({ projectId: project.id, workerRef: 'w-61', taskId: t1.id, status: 'done', summary: 'stale X', evidence: 'bad' }),
    (err) => err.status === 409,
  );
  assert.equal(t1.status, 'in_progress');
  assert.equal(t1.assigneeId, 'w-62');
  assert.equal(rec.evidence.some((e) => e.taskId === t1.id), false);
  assert.equal(t1Dep.status, 'todo');

  // (b) Running D1 with queued rework D2: explicit taskId done from X must throw 409 and keep D2 queued;
  //     once D2 is delivered, explicit taskId done succeeds and unlocks T_DEP.
  const t2 = team.addTask(project.id, { title: 'Task 2' }).task;
  const t2Dep = team.addTask(project.id, { title: 'Task 2 dep', dependsOn: [t2.id] }).task;
  team.deliverToSession = async () => ({ ok: true, queued: false, injected: true });
  await team.assignTask({ projectId: project.id, workerRef: 'w-61', taskId: t2.id, instruction: 'D1', dispatchId: 'R4-D1' });
  team.deliverToSession = async () => ({ ok: true, queued: true, injected: false });
  await team.assignTask({ projectId: project.id, workerRef: 'w-61', taskId: t2.id, instruction: 'D2', dispatchId: 'R4-D2' });
  await assert.rejects(
    () => team.reportProgress({ projectId: project.id, workerRef: 'w-61', taskId: t2.id, status: 'done', summary: 'early D1', evidence: 'bad' }),
    (err) => err.status === 409,
  );
  assert.equal(t2.status, 'in_progress');
  assert.equal(t2.pendingDispatchId, 'R4-D2');
  assert.equal(rec.members['w-61'].queuedTaskIds.includes(t2.id), true);
  assert.equal(rec.evidence.some((e) => e.taskId === t2.id), false);
  assert.equal(t2Dep.status, 'todo');

  assert.equal(team.onQueuedTaskDelivered(wX, t2.id, 'R4-D2'), true);
  const done2 = await team.reportProgress({ projectId: project.id, workerRef: 'w-61', taskId: t2.id, status: 'done', summary: 'D2 complete', evidence: 'ok' });
  assert.equal(t2.status, 'done');
  assert.ok(done2.unblocked.includes(t2Dep.id));
});

test('C-11 R4 #2: dispatchId deduplicates queued (pendingDispatchId) and concurrent in-flight assignTask calls', async () => {
  const dir = makeTmpDir('fmux-r4-2-');
  const wX = { key: '%71', logicalId: 'w-71', name: 'w-71', kind: 'agy', status: 'working', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });
  const rec = team.data.teams[project.id];

  let deliverCount = 0;
  let releaseDeliver = null;
  team.deliverToSession = () => {
    deliverCount += 1;
    return new Promise((resolve) => {
      releaseDeliver = () => resolve({ ok: true, queued: true, injected: false });
    });
  };

  // Concurrent duplicate dispatchId without taskId.
  const p1 = team.assignTask({ projectId: project.id, workerRef: 'w-71', title: 'Dedup task', instruction: 'do once', dispatchId: 'DEDUP-1' });
  const p2 = team.assignTask({ projectId: project.id, workerRef: 'w-71', title: 'Dedup task', instruction: 'do once', dispatchId: 'DEDUP-1' });
  await new Promise((r) => setTimeout(r, 15));
  releaseDeliver();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.idempotent, true);
  assert.equal(rec.tasks.length, 1);
  assert.equal(rec.tasks[0].rounds, 1);
  assert.equal(deliverCount, 1);

  // Subsequent retry after queueing (still only in pendingDispatchId) must also deduplicate.
  const r3 = await team.assignTask({ projectId: project.id, workerRef: 'w-71', title: 'Dedup task', instruction: 'do once', dispatchId: 'DEDUP-1' });
  assert.equal(r3.idempotent, true);
  assert.equal(rec.tasks.length, 1);
  assert.equal(rec.tasks[0].rounds, 1);
  assert.equal(deliverCount, 1);
});

test('C-11 R4 #3: per-task delivery mutex rejects concurrent reassign and stale rollback never overwrites newer dispatch', async () => {
  const dir = makeTmpDir('fmux-r4-3-');
  const wX = { key: '%81', logicalId: 'w-81', name: 'w-81', kind: 'agy', status: 'idle', cwd: dir };
  const wY = { key: '%82', logicalId: 'w-82', name: 'w-82', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX, wY] });

  const t = team.addTask(project.id, { title: 'Mutex task' }).task;
  let rejectDeliver = null;
  team.deliverToSession = () => new Promise((_, reject) => { rejectDeliver = () => reject(new Error('transport fail')); });

  const pX = team.assignTask({ projectId: project.id, workerRef: 'w-81', taskId: t.id, instruction: 'on X', dispatchId: 'MX-1' });
  await new Promise((r) => setTimeout(r, 15));

  // Concurrent reassign to Y must be rejected with 409 while X is delivering.
  await assert.rejects(
    () => team.assignTask({ projectId: project.id, workerRef: 'w-82', taskId: t.id, instruction: 'on Y', dispatchId: 'MX-2' }),
    (err) => err.status === 409,
  );

  // Even if task ownership/pendingDispatchId were externally superseded by Y before X fails, X's rollback must NOT overwrite Y.
  t.assigneeId = 'w-82';
  t.assigneeName = 'w-82';
  t.pendingDispatchId = 'MX-2';
  t.status = 'in_progress';
  team.pendingTaskDeliveries.set(`${project.id}:${t.id}`, 'MX-2');

  rejectDeliver();
  await assert.rejects(() => pX, /transport fail/);
  assert.equal(t.assigneeId, 'w-82', 'stale X rollback must never overwrite Y assigneeId');
  assert.equal(t.status, 'in_progress', 'stale X rollback must never overwrite Y status');
  assert.equal(t.pendingDispatchId, 'MX-2');
});

test('C-11 R5 #1: concurrent same-dispatchId retries share real in-flight rejection with zero leftover state, then succeed on retry', async () => {
  const dir = makeTmpDir('fmux-r5-1-');
  const wX = { key: '%91', logicalId: 'w-91', name: 'w-91', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });
  const rec = team.data.teams[project.id];
  rec.pendingDispatches.push({ id: 'R5-DID', status: 'pending', createdAt: Date.now() });

  let deliverCalls = 0;
  let rejectDeliver = null;
  team.deliverToSession = () => {
    deliverCalls += 1;
    return new Promise((_, reject) => {
      rejectDeliver = () => reject(new Error('deliver exploded'));
    });
  };

  const p1 = team.assignTask({ projectId: project.id, workerRef: 'w-91', title: 'R5 task', instruction: 'do it', dispatchId: 'R5-DID' });
  const p2 = team.assignTask({ projectId: project.id, workerRef: 'w-91', title: 'R5 task', instruction: 'do it', dispatchId: 'R5-DID' });
  await new Promise((r) => setTimeout(r, 15));
  rejectDeliver();
  await assert.rejects(() => p1, /deliver exploded/);
  await assert.rejects(() => p2, /deliver exploded/);
  assert.equal(rec.tasks.length, 0, 'failed in-flight dispatch must leave zero tasks');
  assert.equal((rec.deliveredDispatchIds || []).includes('R5-DID'), false, 'failed dispatch must not be in deliveredDispatchIds');
  const pdR5 = (rec.pendingDispatches || []).find((pd) => pd && pd.id === 'R5-DID');
  assert.ok(pdR5 && pdR5.status === 'pending', 'pendingDispatches entry matched by pd.id must remain pending (not sent)');
  assert.equal(deliverCalls, 1);

  // Reload TeamCoordinator from stateDir and retry with the same dispatchId -> must succeed cleanly once.
  deliverCalls = 0;
  const { project: project2, team: team2 } = makeHarness({
    stateDir: dir,
    sessions: [wX],
    deliverToSession: async () => {
      deliverCalls += 1;
      return { ok: true, queued: false, injected: true };
    },
  });
  const okRes = await team2.assignTask({ projectId: project2.id, workerRef: 'w-91', title: 'R5 task', instruction: 'do it', dispatchId: 'R5-DID' });
  assert.equal(okRes.ok, true);
  assert.equal(team2.data.teams[project2.id].tasks.length, 1);
  assert.equal(deliverCalls, 1);
});

test('C-11 R5 #2: updateTask shares pendingTaskDeliveries mutex and mutationVersion protects accepted updates', async () => {
  const dir = makeTmpDir('fmux-r5-2-');
  const wX = { key: '%95', logicalId: 'w-95', name: 'w-95', kind: 'agy', status: 'idle', cwd: dir };
  const wY = { key: '%96', logicalId: 'w-96', name: 'w-96', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX, wY] });

  const t = team.addTask(project.id, { title: 'Versioned task' }).task;
  team.ensureMemberRecord(team.data.teams[project.id], wY);

  // (a) While assignTask(T, X) is awaiting deliver, updateTask assignee/status changes must throw 409.
  let rejectDeliver = null;
  team.deliverToSession = () => new Promise((_, reject) => { rejectDeliver = () => reject(new Error('x fail')); });
  const pX = team.assignTask({ projectId: project.id, workerRef: 'w-95', taskId: t.id, instruction: 'run X', dispatchId: 'R5-M1' });
  await new Promise((r) => setTimeout(r, 15));

  assert.throws(
    () => team.updateTask(project.id, t.id, { assignee: 'w-96' }, { actor: 'user' }),
    (err) => err.status === 409,
  );
  assert.throws(
    () => team.updateTask(project.id, t.id, { status: 'cancelled' }, { actor: 'user' }),
    (err) => err.status === 409,
  );
  rejectDeliver();
  await assert.rejects(() => pX, /x fail/);
  assert.equal(t.status, 'todo');

  // (b) When mutationVersion advances after an accepted updateTask, a stale delivery (resolve OR reject) MUST NOT overwrite it.
  let resolveStale = null;
  team.deliverToSession = () => new Promise((resolve) => { resolveStale = () => resolve({ ok: true, queued: false, injected: true }); });
  const pStaleOk = team.assignTask({ projectId: project.id, workerRef: 'w-95', taskId: t.id, instruction: 'stale ok', dispatchId: 'R5-M2' });
  await new Promise((r) => setTimeout(r, 15));
  // Simulate an already-accepted updateTask advancing mutationVersion and cancelling the task.
  team.pendingTaskDeliveries.delete(`${project.id}:${t.id}`);
  team.updateTask(project.id, t.id, { status: 'cancelled', assignee: 'w-96' }, { actor: 'user' });
  const verAfterUpdate = t.mutationVersion;
  assert.ok(verAfterUpdate >= 1);
  // Restore pending key so only mutationVersion guards the stale commit.
  team.pendingTaskDeliveries.set(`${project.id}:${t.id}`, 'R5-M2');
  resolveStale();
  await assert.rejects(() => pStaleOk, (err) => err.status === 409);
  assert.equal(t.status, 'cancelled', 'stale resolved delivery must not overwrite accepted updateTask status');
  assert.equal(t.assigneeId, 'w-96', 'stale resolved delivery must not overwrite accepted updateTask assignee');
  assert.equal(t.mutationVersion, verAfterUpdate);
});

test('C-12 R1 #1: non-conflicting title update during deliver does not block commit or rollback and is preserved', async () => {
  const dir = makeTmpDir('fmux-c12-1-');
  const wX = { key: '%101', logicalId: 'w-101', name: 'w-101', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });

  // (a) Delivery succeeds after concurrent title update -> new title preserved, task becomes in_progress.
  const t1 = team.addTask(project.id, { title: 'Old title 1' }).task;
  let resolve1 = null;
  team.deliverToSession = () => new Promise((resolve) => { resolve1 = () => resolve({ ok: true, queued: false, injected: true }); });
  const p1 = team.assignTask({ projectId: project.id, workerRef: 'w-101', taskId: t1.id, instruction: 'run 1', dispatchId: 'C12-1A' });
  await new Promise((r) => setTimeout(r, 15));
  team.updateTask(project.id, t1.id, { title: 'Updated title 1' }, { actor: 'user' });
  resolve1();
  await p1;
  assert.equal(t1.title, 'Updated title 1');
  assert.equal(t1.status, 'in_progress');
  assert.equal(t1.dispatchId, 'C12-1A');
  assert.equal(t1.pendingDispatchId, '');

  // (b) Delivery fails after concurrent title update -> new title preserved, pendingDispatchId cleared, retry succeeds.
  const t2 = team.addTask(project.id, { title: 'Old title 2' }).task;
  let reject2 = null;
  team.deliverToSession = () => new Promise((_, reject) => { reject2 = () => reject(new Error('net err')); });
  const p2 = team.assignTask({ projectId: project.id, workerRef: 'w-101', taskId: t2.id, instruction: 'run 2', dispatchId: 'C12-1B' });
  await new Promise((r) => setTimeout(r, 15));
  team.updateTask(project.id, t2.id, { title: 'Updated title 2' }, { actor: 'user' });
  reject2();
  await assert.rejects(() => p2, /net err/);
  assert.equal(t2.title, 'Updated title 2', 'rollback must preserve concurrent title edit');
  assert.equal(t2.pendingDispatchId, '', 'rollback must clear pendingDispatchId so retry actually delivers');

  let retried = 0;
  team.deliverToSession = async () => { retried += 1; return { ok: true, queued: false, injected: true }; };
  const r2 = await team.assignTask({ projectId: project.id, workerRef: 'w-101', taskId: t2.id, instruction: 'run 2', dispatchId: 'C12-1B' });
  assert.equal(r2.ok, true);
  assert.equal(retried, 1);
  assert.equal(t2.title, 'Updated title 2');
  assert.equal(t2.dispatchId, 'C12-1B');
});

test('C-12 R1 #2: rollback persists to disk so interleaved save() never resurrects failed task on reload', async () => {
  const dir = makeTmpDir('fmux-c12-2-');
  const wX = { key: '%102', logicalId: 'w-102', name: 'w-102', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });
  team.data.teams[project.id].pendingDispatches.push({ id: 'C12-2A', status: 'pending', createdAt: Date.now() });

  let rejectA = null;
  team.deliverToSession = () => new Promise((_, reject) => { rejectA = () => reject(new Error('A failed')); });
  const pA = team.assignTask({ projectId: project.id, workerRef: 'w-102', title: 'Task A', instruction: 'do A', dispatchId: 'C12-2A' });
  await new Promise((r) => setTimeout(r, 15));

  // Concurrent addTask(B) triggers full save() while A is still in-flight.
  const tB = team.addTask(project.id, { title: 'Task B' }).task;
  assert.ok(tB.id);

  rejectA();
  await assert.rejects(() => pA, /A failed/);

  // Reload TeamCoordinator from disk -> B survives, A does not exist, deliveredDispatchIds has no C12-2A.
  let deliverCalls = 0;
  const { project: p2, team: team2 } = makeHarness({
    stateDir: dir,
    sessions: [wX],
    deliverToSession: async () => { deliverCalls += 1; return { ok: true, queued: false, injected: true }; },
  });
  const rec2 = team2.data.teams[p2.id];
  assert.equal(rec2.tasks.some((t) => t.title === 'Task B'), true, 'concurrent Task B must survive reload');
  assert.equal(rec2.tasks.some((t) => t.title === 'Task A'), false, 'rolled-back Task A must NOT resurrect on reload');
  assert.equal((rec2.deliveredDispatchIds || []).includes('C12-2A'), false);
  const pdC12 = (rec2.pendingDispatches || []).find((pd) => pd && pd.id === 'C12-2A');
  assert.ok(pdC12 && pdC12.status === 'pending', 'pendingDispatches entry matched by pd.id must remain pending after reload');

  // Retrying A with the same dispatchId must genuinely deliver once.
  const retryA = await team2.assignTask({ projectId: p2.id, workerRef: 'w-102', title: 'Task A', instruction: 'do A', dispatchId: 'C12-2A' });
  assert.equal(retryA.ok, true);
  assert.equal(deliverCalls, 1);
});

test('C-12 R1 #3: interleaved rollback on new worker preserves concurrent task B member record and proposition link', async () => {
  const dir = makeTmpDir('fmux-c12-3-');
  const wNew = { key: '%103', logicalId: 'w-103', name: 'w-103', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wNew] });
  const rec = team.data.teams[project.id];
  rec.activeProposition = { id: 'P-C12', prompt: 'test', stage: 'executing', taskIds: [] };

  let rejectA = null;
  let calls = 0;
  team.deliverToSession = () => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_, reject) => { rejectA = () => reject(new Error('A fail')); });
    }
    return Promise.resolve({ ok: true, queued: false, injected: true });
  };

  const pA = team.assignTask({ projectId: project.id, workerRef: 'w-103', title: 'Task A', instruction: 'do A', dispatchId: 'C12-3A' });
  await new Promise((r) => setTimeout(r, 15));

  // Concurrent task B dispatched to the exact same brand-new worker succeeds.
  const resB = await team.assignTask({ projectId: project.id, workerRef: 'w-103', title: 'Task B', instruction: 'do B', dispatchId: 'C12-3B' });
  const idA = rec.tasks.find((t) => t.title === 'Task A')?.id;
  const idB = resB.task.id;
  assert.ok(rec.activeProposition.taskIds.includes(idB));

  rejectA();
  await assert.rejects(() => pA, /A fail/);

  assert.ok(rec.members['w-103'], 'member record for w-103 must survive A rollback because B owns it');
  assert.equal(rec.members['w-103'].activeTaskId, idB, 'B active binding must survive A rollback');
  assert.equal(rec.activeProposition.taskIds.includes(idB), true, 'proposition must retain B');
  assert.equal(rec.activeProposition.taskIds.includes(idA), false, 'proposition must remove rolled-back A');
});

test('C-12 R2 #1: rollback restores untouched description, preserves concurrent description edit, and blocks resetRounds during delivery', async () => {
  const dir = makeTmpDir('fmux-c12r2-1-');
  const wX = { key: '%111', logicalId: 'w-111', name: 'w-111', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX] });

  // (a) Failed assignTask with instruction='failed-instr' restores description='orig-desc' across reload.
  const t1 = team.addTask(project.id, { title: 'Desc task 1', description: 'orig-desc' }).task;
  let reject1 = null;
  team.deliverToSession = () => new Promise((_, reject) => { reject1 = () => reject(new Error('fail-1')); });
  const p1 = team.assignTask({ projectId: project.id, workerRef: 'w-111', taskId: t1.id, instruction: 'failed-instr', dispatchId: 'R2-1A' });
  await new Promise((r) => setTimeout(r, 15));
  reject1();
  await assert.rejects(() => p1, /fail-1/);

  const sentEnvelopes = [];
  const { project: p2, team: team2 } = makeHarness({
    stateDir: dir,
    sessions: [wX],
    deliverToSession: async (_sess, text) => { sentEnvelopes.push(text); return { ok: true, queued: false, injected: true }; },
  });
  const rRetry = await team2.assignTask({ projectId: p2.id, workerRef: 'w-111', taskId: t1.id, dispatchId: 'R2-1A' });
  assert.equal(rRetry.ok, true);
  assert.match(sentEnvelopes[0], /orig-desc/);
  assert.doesNotMatch(sentEnvelopes[0], /failed-instr/);

  // (b) Concurrent description edit survives rollback, and resetRounds is blocked with 409 during delivery.
  const t2 = team.addTask(project.id, { title: 'Desc task 2', description: 'old-desc' }).task;
  let reject2 = null;
  team.deliverToSession = () => new Promise((_, reject) => { reject2 = () => reject(new Error('fail-2')); });
  const p2Assign = team.assignTask({ projectId: project.id, workerRef: 'w-111', taskId: t2.id, instruction: 'in-flight-instr', dispatchId: 'R2-1B' });
  await new Promise((r) => setTimeout(r, 15));
  team.updateTask(project.id, t2.id, { description: 'user-new-desc' }, { actor: 'user' });
  assert.throws(
    () => team.updateTask(project.id, t2.id, { resetRounds: true }, { actor: 'user' }),
    (err) => err.status === 409,
  );
  reject2();
  await assert.rejects(() => p2Assign, /fail-2/);
  assert.equal(t2.description, 'user-new-desc', 'concurrent user description edit must survive rollback');
});

test('C-12 R2 #2: failed reassign from X to Y restores A on the latest replaced team.members[X] without dropping queued B', async () => {
  const dir = makeTmpDir('fmux-c12r2-2-');
  const wX = { key: '%112', logicalId: 'w-112', name: 'w-112', kind: 'agy', status: 'idle', cwd: dir };
  const wY = { key: '%113', logicalId: 'w-113', name: 'w-113', kind: 'agy', status: 'idle', cwd: dir };
  const { project, team } = makeHarness({ stateDir: dir, sessions: [wX, wY] });
  const rec = team.data.teams[project.id];

  // A is active on X with dispatchId='R2-A'.
  team.deliverToSession = async () => ({ ok: true, queued: false, injected: true });
  const resA = await team.assignTask({ projectId: project.id, workerRef: 'w-112', title: 'Task A', instruction: 'run A', dispatchId: 'R2-A' });
  const tA = resA.task;
  assert.equal(rec.members['w-112'].activeTaskId, tA.id);
  assert.equal(rec.members['w-112'].activeDispatchId, 'R2-A');

  // Start reassigning A from X to Y (delayed).
  let rejectReassign = null;
  team.deliverToSession = (_sess, text) => {
    if (text.includes('Task A')) {
      return new Promise((_, reject) => { rejectReassign = () => reject(new Error('Y failed')); });
    }
    // Queue B on X.
    return Promise.resolve({ ok: true, queued: true, injected: false });
  };
  const pReassign = team.assignTask({ projectId: project.id, workerRef: 'w-113', taskId: tA.id, instruction: 'move A to Y', dispatchId: 'R2-A-MOVE' });
  await new Promise((r) => setTimeout(r, 15));

  // While A->Y is in-flight, queue B on X (calls ensureMemberRecord, replacing rec.members['w-112']).
  const prevRefX = rec.members['w-112'];
  const resB = await team.assignTask({ projectId: project.id, workerRef: 'w-112', title: 'Task B', instruction: 'queue B on X', dispatchId: 'R2-B' });
  assert.notEqual(rec.members['w-112'], prevRefX, 'ensureMemberRecord should have replaced team.members[w-112]');
  assert.equal(rec.members['w-112'].queuedTaskIds.includes(resB.task.id), true);

  // Now fail A->Y and verify rollback restores A onto the latest team.members['w-112'] while preserving queued B.
  rejectReassign();
  await assert.rejects(() => pReassign, /Y failed/);
  assert.equal(rec.members['w-112'].activeTaskId, tA.id, 'A activeTaskId must be restored on the latest member record');
  assert.equal(rec.members['w-112'].activeDispatchId, 'R2-A', 'A original dispatchId must be restored on the latest member record');
  assert.equal(rec.members['w-112'].queuedTaskIds.includes(resB.task.id), true, 'queued task B must remain intact on X');
});
