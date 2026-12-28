import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { TeamCoordinator } from '../src/team.mjs';
import { isCommitOrPrRequest } from '../src/team-council.mjs';
import { buildUpstreamArtifactsBlock, evaluateTeamStalls } from '../src/team-ledger.mjs';
import { classifyCouncilEscalation, defaultAutorunState } from '../src/team-autorun.mjs';
import { createProjectWorktree, removeCleanMergedWorktree, sessionProjectIdentity } from '../src/web/projects.mjs';
import { HandoffCoordinator } from '../src/web/handoff-coordinator.mjs';

function makeTmpDir(prefix = 'fmux-wave2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHarness({ deliver, apiNew } = {}) {
  const dir = makeTmpDir();
  const rootCwd = path.join(dir, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });
  const project = { id: 'p-test', name: 'TestProj', rootCwd };
  const sessions = new Map();
  const projectStore = {
    get: (id) => (id === project.id ? project : null),
    list: () => [project],
    assign: () => {},
    readContext: () => ({ content: '' }),
    resolveForSession: (s) => (s ? { projectId: project.id, projectName: project.name } : null),
  };
  const router = {
    cfg: { web: { codexReviewer: false, teamModelSyncDelayMs: -1, quotaProbe: false }, agents: {} },
    registry: {
      sessions,
      poll: async () => {},
      pollOnce: async () => {},
      list: () => [...sessions.values()],
    },
    api: {
      new: apiNew || (async (opts) => {
        const key = `k-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const s = {
          key,
          name: opts.name,
          kind: opts.agent || 'agy',
          cwd: opts.cwd || rootCwd,
          tmuxSession: `tm-${opts.name}`,
          status: 'idle',
          statusSince: Date.now(),
          model: opts.model || '',
          effort: opts.effort || '',
        };
        sessions.set(key, s);
        return s;
      }),
    },
    tmux: {
      killSession: async () => {},
      capture: async () => '> \n',
      sendText: async () => {},
    },
    deliver: deliver || (async () => ({ ok: true })),
    emit: () => {},
  };
  const team = new TeamCoordinator({
    file: path.join(dir, 'teams.json'),
    router,
    projectStore,
    debounceMs: 60000,
  });
  team.setDeliverer(deliver || (async () => ({ ok: true })));
  return { dir, rootCwd, project, sessions, router, team, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('P1 #28: spawnWorker enforces autoDispatch pause and maxAutoRounds when dispatching, leaves pure session creation open', async () => {
  const h = makeHarness();
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    // Pure session creation works even when autoDispatch is paused
    team.autoDispatch = false;
    const pureRes = await h.team.spawnWorker(h.project.id, { name: 'pure-w', agent: 'agy', prompt: '' });
    assert.ok(pureRes.session);

    // Spawning WITH prompt while paused is rejected with 409
    await assert.rejects(
      () => h.team.spawnWorker(h.project.id, { name: 'blocked-w', agent: 'agy', prompt: 'Do work' }),
      (err) => err.status === 409,
    );

    // Re-enable autoDispatch, test maxAutoRounds melt-down
    team.autoDispatch = true;
    team.maxAutoRounds = 2;
    const task = h.team.createTaskInternal(team, { title: 'Loop Task', status: 'todo' });
    task.rounds = 2;
    await assert.rejects(
      () => h.team.spawnWorker(h.project.id, { name: 'loop-w', agent: 'agy', taskId: task.id, prompt: 'Retry' }),
      (err) => err.status === 429,
    );
    assert.equal(task.rounds, 2, 'rounds must not increment when rejected');
  } finally {
    h.cleanup();
  }
});

test('P1 #30: supervisor wakeup batch retained on offline/failure and observer waiter does not ack supervisor', async () => {
  let deliverCalls = 0;
  let shouldFail = true;
  const h = makeHarness({
    deliver: async () => {
      deliverCalls += 1;
      if (shouldFail) return { ok: false };
      return { ok: true };
    },
  });
  try {
    const sup = { key: 'k-sup', name: 'sup', kind: 'agy', cwd: h.rootCwd, status: 'idle', statusSince: Date.now() };
    const obs = { key: 'k-obs', name: 'observer-w', kind: 'agy', cwd: h.rootCwd, status: 'idle', statusSince: Date.now() };
    h.sessions.set(sup.key, sup);
    h.sessions.set(obs.key, obs);
    const { team } = h.team.ensureTeam(h.project.id);
    team.supervisorId = 'k-sup';
    team.autoDispatch = true;

    h.team.enqueueSupervisorEvent(h.project.id, { kind: 'report', workerName: 'w1', taskId: 'T-1', summary: 'done' });
    const bufBefore = h.team.wakeupBuffers.get(h.project.id);
    assert.ok(bufBefore?.batchId, 'wakeup batch must have stable batchId');
    const origBatchId = bufBefore.batchId;

    // Observer waiter must NOT clear supervisor's batch
    const observerWait = h.team.waitSupervisorEvents(h.project.id, { timeoutMs: 2000, sessionRef: 'observer-w' });
    const r1 = await h.team.flushSupervisorWakeup(h.project.id);
    const obsRes = await observerWait;
    assert.ok(obsRes.events.length === 1);
    assert.equal(r1.ok, false, 'deliver returned ok:false so flush must fail');
    assert.equal(h.team.wakeupBuffers.get(h.project.id)?.batchId, origBatchId, 'batchId must be preserved across retries');

    // Recovery succeeds and clears batch
    shouldFail = false;
    const r2 = await h.team.flushSupervisorWakeup(h.project.id);
    assert.equal(r2.ok, true);
    assert.equal(r2.batchId, origBatchId);
    assert.equal(h.team.wakeupBuffers.has(h.project.id), false);
    assert.ok(deliverCalls >= 2);
  } finally {
    h.cleanup();
  }
});

test('P1 #32: flushDeferredHandoffEvents confirms per event and retains unconfirmed items', async () => {
  let calls = 0;
  const h = makeHarness({
    deliver: async () => {
      calls += 1;
      if (calls === 2) return { ok: false };
      return { ok: true };
    },
  });
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.deferredHandoffEvents = [
      { seq: 1, kind: 'report', workerName: 'w1', summary: 'first' },
      { seq: 2, kind: 'report', workerName: 'w2', summary: 'second fails' },
      { seq: 3, kind: 'report', workerName: 'w3', summary: 'third ok' },
    ];
    const target = { key: 'k-new-sup', name: 'sup2', kind: 'agy', cwd: h.rootCwd, status: 'idle' };
    const res = await h.team.flushDeferredHandoffEvents(h.project.id, target);
    assert.equal(res.ok, false);
    assert.equal(res.replayed, 2);
    assert.equal(res.failed, 1);
    assert.equal(res.remaining, 1);
    assert.deepEqual(team.deferredHandoffEvents.map((e) => e.seq), [2]);
  } finally {
    h.cleanup();
  }
});

test('P1 #34: unresolved (open/escalated) councils are never evicted or hidden by history caps', async () => {
  const h = makeHarness();
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.councils.push({
      id: 'C-OPEN-OLD',
      status: 'escalated',
      topic: 'Pinned escalation',
      taskIds: ['T-1'],
      gateProject: false,
      hardGate: true,
      turns: [],
      createdAt: 1,
      updatedAt: 1,
    });
    for (let i = 1; i <= 50; i++) {
      team.councils.push({
        id: `C-RES-${i}`,
        status: 'closed',
        topic: `Closed ${i}`,
        taskIds: [],
        turns: [],
        createdAt: i + 1,
        updatedAt: i + 1,
      });
    }
    h.team._pruneCouncils(team);
    assert.ok(team.councils.some((c) => c.id === 'C-OPEN-OLD'), 'unresolved council must survive pruning');
    const snap = h.team.snapshotProject(h.project.id);
    assert.ok(snap.councils.some((c) => c.id === 'C-OPEN-OLD'), 'unresolved council must appear in snapshot');
    assert.equal(snap.escalatedCouncilCount, 1);
  } finally {
    h.cleanup();
  }
});

test('P1 #35: openCouncil registers preparing council before acquireReviewerSession completes', async () => {
  let sawPreparing = false;
  let teamRef = null;
  let projectIdRef = '';
  const h = makeHarness({
    apiNew: async (opts) => {
      const team = teamRef.data.teams[projectIdRef];
      if (team?.councils?.some((c) => c.preparing === true && c.status === 'open')) {
        sawPreparing = true;
      }
      const key = `k-rev-${Date.now()}`;
      const s = { key, name: opts.name, kind: opts.agent || 'agy', cwd: opts.cwd, tmuxSession: `tm-${opts.name}`, status: 'idle', statusSince: Date.now() };
      h.sessions.set(key, s);
      return s;
    },
  });
  teamRef = h.team;
  projectIdRef = h.project.id;
  try {
    const res = await h.team.openCouncil(h.project.id, { topic: 'Fast vote test', brief: 'check' });
    assert.equal(sawPreparing, true, 'council must be registered in team.councils before reviewer spawn completes');
    assert.equal(res.council.preparing, false);
    assert.ok(res.council.reviewers[0]?.dispatchedAt > 0);
  } finally {
    h.cleanup();
  }
});

test('P1 #36: respondCouncil failed delivery rollback does not overwrite concurrently decided council', async () => {
  let deliverStarted;
  let releaseDeliver;
  const startedP = new Promise((r) => { deliverStarted = r; });
  const releaseP = new Promise((r) => { releaseDeliver = r; });
  const h = makeHarness({
    deliver: async () => {
      deliverStarted();
      await releaseP;
      throw new Error('simulated transport failure');
    },
  });
  try {
    const rev = { key: 'k-rev', name: 'rev-1', kind: 'agy', cwd: h.rootCwd, status: 'idle', statusSince: Date.now() };
    h.sessions.set(rev.key, rev);
    const { team } = h.team.ensureTeam(h.project.id);
    const council = {
      id: 'C-LOCK',
      version: 1,
      status: 'open',
      waitingOn: 'lead',
      round: 1,
      maxRounds: 3,
      topic: 'Race check',
      taskIds: [],
      reviewerId: 'k-rev',
      reviewerKey: 'k-rev',
      reviewerName: 'rev-1',
      reviewers: [{ id: 'k-rev', key: 'k-rev', name: 'rev-1', agent: 'agy', lastVerdictRound: 1, roundVerdict: 'revise' }],
      turns: [{ round: 1, role: 'reviewer', actor: 'rev-1', verdict: 'revise', content: 'fix', ts: Date.now() }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    team.councils.push(council);

    const respondP = h.team.respondCouncil(h.project.id, council.id, { response: 'rework done' });
    await startedP;
    // Simulate concurrent terminal state change (e.g. from decideCouncil / external resolution)
    council.status = 'approved';
    council.version += 1;
    council.waitingOn = '';
    releaseDeliver();

    await assert.rejects(() => respondP, /simulated transport failure/);
    assert.equal(council.status, 'approved', 'failed rollback must not overwrite terminal status');
    assert.equal(council.waitingOn, '', 'failed rollback must not restore waitingOn');
  } finally {
    h.cleanup();
  }
});

test('P1 #37: commit_pr council triggerSource persists and classifies data loss P0 as hard_block', async () => {
  const h = makeHarness();
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.activeProposition = { id: 'PROP-1', triggerReason: 'commit_pr', stage: 'planning', startedAt: Date.now() };
    const opened = await h.team.openCouncil(h.project.id, { topic: 'Commit gate', brief: 'diff' });
    assert.equal(opened.council.triggerSource, 'commit_pr');
    const cls = classifyCouncilEscalation({
      council: opened.council,
      summary: 'P0 提交后存在明确的业务数据丢失风险，不能进入下一步。',
    });
    assert.equal(cls.kind, 'hard_block');
  } finally {
    h.cleanup();
  }
});

test('P1 #38: isCommitOrPrRequest handles mixed language, mid-sentence verbs, and local negation', () => {
  assert.equal(isCommitOrPrRequest('先运行测试然后 commit'), true);
  assert.equal(isCommitOrPrRequest('请先不要合并但要提交代码'), true);
  assert.equal(isCommitOrPrRequest('不要创建 PR'), false);
  assert.equal(isCommitOrPrRequest('git log'), false);
});

test('P1 #40: evaluateTeamStalls emits worker-offline alert after grace period', () => {
  const now = 1_000_000;
  const team = {
    supervisorId: 'k-sup',
    autoDispatch: true,
    tasks: [{
      id: 'T-OFF',
      title: 'Missing worker task',
      status: 'in_progress',
      assigneeId: 'k-gone',
      assigneeName: 'gone-w',
      rounds: 1,
      assigneeOfflineSince: now - 400_000,
      updatedAt: now - 400_000,
    }],
    members: {},
    councils: [],
  };
  const liveSessions = [{ key: 'k-sup', name: 'sup', status: 'idle', statusSince: now - 10_000 }];
  const alerts = evaluateTeamStalls({
    team,
    liveSessions,
    resolveIdentity: (s) => s.key,
    now,
    stallIdleMs: 300_000,
  });
  const off = alerts.find((a) => a.kind === 'stall_worker_offline');
  assert.ok(off, 'should emit stall_worker_offline');
  assert.equal(off.sig, 'worker-offline:T-OFF:1');
});

test('P1 #48: model switch stays unconfirmed when live model does not update after sendText', async () => {
  const h = makeHarness();
  try {
    const worker = {
      key: 'k-w',
      name: 'w1',
      kind: 'agy',
      cwd: h.rootCwd,
      status: 'idle',
      statusSince: Date.now(),
      model: 'gemini-4-neon-high',
      effort: 'high',
      paneId: '%1',
      panePid: 1234,
      paneInstanceId: 'pane-1',
    };
    h.sessions.set(worker.key, worker);
    const { team } = h.team.ensureTeam(h.project.id);
    const ctrl = h.team.getModelSwitchController(h.project.id, team);
    ctrl.enabled = true;
    const workerSid = sessionProjectIdentity(worker);
    const res = await h.team._sendModelSwitchCommandLocked(
      h.project.id,
      team,
      worker,
      { model: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen-medium', effort: 'medium', command: '/model gemini-4-hydrogen-medium' },
      { expected: { sid: workerSid, sessionKey: 'k-w', paneInstanceId: 'pane-1', projectId: h.project.id }, ctrl },
    );
    assert.equal(res.switched, false);
    assert.equal(res.pending, true, `expected pending:true, got ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'unconfirmed');
    assert.equal(worker.model, 'gemini-4-neon-high', 'must not optimistically overwrite model');
    assert.equal(ctrl.sessions['k-w']?.pendingModelSwitch?.status, 'unconfirmed');
  } finally {
    h.cleanup();
  }
});

test('P1 #49: finishAutorun rejects stale-metric wave after metricName/goalVersion change', async () => {
  const h = makeHarness();
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.autorun = {
      ...defaultAutorunState(),
      enabled: true,
      state: 'running',
      mode: 'metric',
      metricName: 'loss',
      metricDirection: 'min',
      targetValue: 0.05,
      goalVersion: 1,
      waves: [{
        waveId: 'w1',
        metricName: 'loss',
        metricDirection: 'min',
        goalVersion: 1,
        verifiedValue: 0.04,
      }],
    };
    h.team.applyAutorunPatch(team.autorun, { metricName: 'error_rate', direction: 'min', targetValue: 0.05 });
    assert.equal(team.autorun.goalVersion, 2);
    await assert.rejects(
      () => h.team.finishAutorun(h.project.id, { outcome: 'converged', waveId: 'w1' }),
      (err) => err.status === 400,
    );
  } finally {
    h.cleanup();
  }
});

test('P2 #55: snapshotProject shares a single taskById Map index across dependency lookups', () => {
  const h = makeHarness();
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    for (let i = 1; i <= 30; i++) {
      team.tasks.push({
        id: `T-${i}`,
        title: `Task ${i}`,
        status: i === 1 ? 'done' : 'todo',
        dependsOn: i > 1 ? [`T-${i - 1}`] : [],
      });
    }
    let buildCalls = 0;
    const orig = h.team._buildTaskIndex.bind(h.team);
    h.team._buildTaskIndex = (t) => {
      buildCalls += 1;
      return orig(t);
    };
    h.team.snapshotProject(h.project.id);
    assert.equal(buildCalls, 1, '_buildTaskIndex should be called once per snapshotProject');
  } finally {
    h.cleanup();
  }
});

test('P2 #56: createProjectWorktree returns repoRoot/baseDir and nested repo worktree can be safely removed', async () => {
  const base = makeTmpDir('fmux-wt56-');
  const shellDir = path.join(base, 'shell');
  const nestedRepo = path.join(shellDir, 'subrepo');
  fs.mkdirSync(nestedRepo, { recursive: true });
  try {
    execFileSync('git', ['init'], { cwd: nestedRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: nestedRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(nestedRepo, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: nestedRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: nestedRepo, stdio: 'ignore' });

    const wt = await createProjectWorktree(shellDir, 'nested-check');
    assert.equal(fs.realpathSync(wt.worktreeRepoRoot), fs.realpathSync(nestedRepo));
    assert.ok(wt.worktreeBaseDir.endsWith('.fmux-worktrees'));

    const rm = await removeCleanMergedWorktree(wt.worktreeRepoRoot, wt.path, wt.branch, { worktreeBaseDir: wt.worktreeBaseDir });
    assert.equal(rm.removed, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2 #57: buildUpstreamArtifactsBlock lists all upstream IDs and trims only whole lines', () => {
  const longPathA = '/very/long/path/' + 'alpha/'.repeat(60) + 'out_a.json';
  const longPathB = '/very/long/path/' + 'beta/'.repeat(60) + 'out_b.json';
  const longPathC = '/very/long/path/' + 'gamma/'.repeat(60) + 'out_c.json';
  const tasks = [
    { id: 'T-1', status: 'done', title: 'Task A', artifacts: [longPathA, longPathB, longPathC], summary: 'done A' },
    { id: 'T-2', status: 'done', title: 'Task B', artifacts: [longPathA, longPathB, longPathC], summary: 'done B' },
    { id: 'T-3', status: 'done', title: 'Task C', artifacts: [longPathA, longPathB, longPathC], summary: 'done C' },
  ];
  const block = buildUpstreamArtifactsBlock({ dependsOn: ['T-1', 'T-2', 'T-3'] }, tasks);
  assert.ok(block.includes('**T-1**'));
  assert.ok(block.includes('**T-2**'));
  assert.ok(block.includes('**T-3**'));
  assert.ok(block.includes('已省略'), 'should explicitly report omitted line count');
  assert.ok(!block.includes('完整路径见上方'), 'must never claim full path is above when truncated');
  for (const line of block.split('\n')) {
    if (line.includes('产出路径/Artifact:')) {
      assert.ok(line.endsWith('.json'), `artifact path line must not be truncated mid-path: ${line}`);
    }
  }
});

test('P1 #35 (C-13 R1): dual-reviewer alternating delay blocks single-seat early approve and honors late revise', async () => {
  for (const scenario of ['delay-seat-2', 'delay-seat-1']) {
    let releaseDelayed;
    const delayedGate = new Promise((r) => { releaseDelayed = r; });
    let seat1Session = null;
    let seat2Session = null;
    let seat1Ready;
    let seat2Ready;
    const seat1ReadyP = new Promise((r) => { seat1Ready = r; });
    const seat2ReadyP = new Promise((r) => { seat2Ready = r; });

    const h = makeHarness({
      apiNew: async (opts) => {
        const isCodex = opts.agent === 'codex';
        if (scenario === 'delay-seat-2' && isCodex) await delayedGate;
        if (scenario === 'delay-seat-1' && !isCodex) await delayedGate;
        const key = isCodex ? 'k-codex-rev' : 'k-primary-rev';
        const s = {
          key,
          name: opts.name,
          kind: isCodex ? 'codex' : 'agy',
          cwd: opts.cwd,
          tmuxSession: `tm-${opts.name}`,
          status: 'idle',
          statusSince: Date.now(),
          model: opts.model || '',
          effort: opts.effort || '',
        };
        h.sessions.set(key, s);
        if (isCodex) {
          seat2Session = s;
          seat2Ready();
        } else {
          seat1Session = s;
          seat1Ready();
        }
        return s;
      },
    });
    h.router.cfg.agents.codex = { command: 'codex' };
    try {
      const { team } = h.team.ensureTeam(h.project.id);
      team.codexReviewerEnabled = true;

      const openP = h.team.openCouncil(h.project.id, {
        topic: `Dual delay ${scenario}`,
        brief: 'verify preparing barrier',
        model: 'gemini-4-carbon-high',
      });

      const firstSession = scenario === 'delay-seat-2' ? (await seat1ReadyP, seat1Session) : (await seat2ReadyP, seat2Session);
      const council = team.councils[0];
      assert.equal(council.preparing, true, `${scenario}: council must remain preparing while peer spawns`);
      assert.equal(council.expectedReviewerCount, 2, `${scenario}: expectedReviewerCount must be pre-registered as 2`);
      assert.equal(council.reviewers.length, 2, `${scenario}: both reviewer slots must be pre-populated`);

      // Wait a tick for .then(updateSlotInPlace) to populate the fast seat's id/key/name
      await new Promise((r) => setImmediate(r));

      // First (fast) seat approves early while peer is still delayed
      const v1 = await h.team.submitCouncilVerdict(h.project.id, council.id, {
        verdict: 'approve',
        summary: 'looks good from fast seat',
        actor: firstSession.name,
        fromRef: firstSession.name,
      });
      assert.equal(v1.status, 'open', `${scenario}: fast seat approve must NOT close council prematurely`);
      assert.equal(council.status, 'open', `${scenario}: council status must stay open`);
      assert.equal(council.waitingOn, 'reviewer', `${scenario}: council must stay waitingOn reviewer`);
      assert.equal(council.lastVerdictRound, 0, `${scenario}: round must NOT be settled yet`);

      // Duplicate vote from same fast seat in the same round must be rejected with 409
      await assert.rejects(
        () => h.team.submitCouncilVerdict(h.project.id, council.id, {
          verdict: 'approve',
          summary: 'duplicate vote',
          actor: firstSession.name,
          fromRef: firstSession.name,
        }),
        (err) => err.status === 409,
        `${scenario}: same seat must not vote twice in the same round`,
      );

      // P1 #35 (C-13 R2): Offline sweep past grace period (90s+) must NEVER degrade a preparing council or unready seat
      const swept = await h.team.sweepOfflineCouncilPeers({ now: Date.now() + 120_000 });
      assert.equal(swept, 0, `${scenario}: sweepOfflineCouncilPeers must skip preparing council`);
      assert.equal(council.status, 'open', `${scenario}: council must remain open after offline sweep during preparing`);
      assert.equal(council.waitingOn, 'reviewer', `${scenario}: council must remain waitingOn reviewer`);
      assert.equal(
        council.reviewers.some((r) => r.roundVerdict === 'abstain_offline'),
        false,
        `${scenario}: no slot may be marked abstain_offline while preparing`,
      );

      // Release delayed seat and wait for openCouncil to finish preparing
      releaseDelayed();
      const opened = await openP;
      assert.equal(opened.council.preparing, false, `${scenario}: preparing must clear after both seats ready`);
      assert.equal(opened.council.status, 'open', `${scenario}: council must still be open awaiting delayed seat`);
      assert.equal(opened.council.waitingOn, 'reviewer', `${scenario}: must still wait on delayed seat`);

      const secondSession = scenario === 'delay-seat-2' ? seat2Session : seat1Session;
      assert.ok(secondSession, `${scenario}: delayed seat session must exist`);

      // Delayed seat submits revise -> must override approve and wait for lead modification
      const v2 = await h.team.submitCouncilVerdict(h.project.id, council.id, {
        verdict: 'revise',
        summary: 'found blocking defect',
        actor: secondSession.name,
        fromRef: secondSession.name,
      });
      assert.equal(v2.status, 'open', `${scenario}: revise should keep council open`);
      assert.equal(council.status, 'open', `${scenario}: revise must not approve`);
      assert.equal(council.waitingOn, 'lead', `${scenario}: revise must switch waitingOn to lead`);
      assert.equal(council.lastVerdictRound, 1, `${scenario}: round 1 must now be settled`);
    } finally {
      releaseDelayed();
      h.cleanup();
    }
  }
});

test('P1 #35 (C-13 R2): primary spawn failure with an early vote clears preparing and escalates council', async () => {
  let rejectPrimary;
  const primaryGate = new Promise((_, rej) => { rejectPrimary = rej; });
  let codexReady;
  const codexReadyP = new Promise((r) => { codexReady = r; });
  let codexSession = null;

  const h = makeHarness({
    apiNew: async (opts) => {
      if (opts.agent === 'codex') {
        const s = {
          key: 'k-codex-early',
          name: opts.name,
          kind: 'codex',
          cwd: opts.cwd,
          tmuxSession: `tm-${opts.name}`,
          status: 'idle',
          statusSince: Date.now(),
        };
        h.sessions.set(s.key, s);
        codexSession = s;
        codexReady();
        return s;
      }
      await primaryGate;
      throw new Error('primary spawn boom');
    },
  });
  h.router.cfg.agents.codex = { command: 'codex' };
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.codexReviewerEnabled = true;

    const openP = h.team.openCouncil(h.project.id, {
      topic: 'Primary fail with early vote',
      brief: 'must not leave preparing zombie',
      model: 'gemini-4-carbon-high',
    });

    await codexReadyP;
    await new Promise((r) => setImmediate(r));
    const council = team.councils[0];
    assert.equal(council.preparing, true);

    await h.team.submitCouncilVerdict(h.project.id, council.id, {
      verdict: 'revise',
      summary: 'early vote from codex',
      actor: codexSession.name,
      fromRef: codexSession.name,
    });

    rejectPrimary(new Error('primary spawn boom'));
    await assert.rejects(() => openP, /primary spawn boom/);
    assert.equal(council.preparing, false, 'preparing must be cleared when primary fails with early vote');
    assert.equal(council.status, 'escalated', 'council with early vote must transition to escalated');
    assert.equal(council.waitingOn, '');
    assert.match(council.decisionNote, /primary spawn boom/);
  } finally {
    h.cleanup();
  }
});

test('P1 #35 (C-13 R2): single-reviewer preparing vote deduplicates revise against subsequent approve', async () => {
  let releasePrimary;
  const primaryGate = new Promise((r) => { releasePrimary = r; });
  let teamRef = null;
  let projectIdRef = '';

  const h = makeHarness({
    apiNew: async (opts) => {
      const s = {
        key: 'k-single-rev',
        name: opts.name,
        kind: 'agy',
        cwd: opts.cwd,
        tmuxSession: `tm-${opts.name}`,
        status: 'idle',
        statusSince: Date.now(),
      };
      h.sessions.set(s.key, s);
      // Simulate fast vote arriving during preparing BEFORE openCouncil resolves
      await new Promise((r) => setImmediate(r));
      const council = teamRef.data.teams[projectIdRef].councils[0];
      assert.equal(council.preparing, true);
      const v1 = await teamRef.submitCouncilVerdict(projectIdRef, council.id, {
        verdict: 'revise',
        summary: 'first revise vote',
        actor: s.name,
        fromRef: s.name,
      });
      assert.equal(v1.status, 'open');
      assert.equal(council.waitingOn, 'reviewer');
      // Second approve attempt in the same round must be rejected with 409 without overwriting revise
      await assert.rejects(
        () => teamRef.submitCouncilVerdict(projectIdRef, council.id, {
          verdict: 'approve',
          summary: 'late overwrite approve',
          actor: s.name,
          fromRef: s.name,
        }),
        (err) => err.status === 409,
      );
      await primaryGate;
      return s;
    },
  });
  teamRef = h.team;
  projectIdRef = h.project.id;
  try {
    const { team } = h.team.ensureTeam(h.project.id);
    team.codexReviewerEnabled = false;
    const openP = h.team.openCouncil(h.project.id, {
      topic: 'Single reviewer dedupe',
      brief: 'keep first revise',
      model: 'gemini-4-carbon-high',
    });
    // Release primary after early votes finish
    setTimeout(() => releasePrimary(), 20);
    const res = await openP;
    assert.equal(res.council.preparing, false);
    assert.equal(res.council.status, 'open', 'revise must not approve council');
    assert.equal(res.council.waitingOn, 'lead', 'settled revise must wait on lead');
    const revTurns = res.council.turns.filter((t) => t.role === 'reviewer');
    assert.equal(revTurns.length, 1, 'duplicate approve turn must not be appended');
    assert.equal(revTurns[0].verdict, 'revise');
  } finally {
    releasePrimary();
    h.cleanup();
  }
});
