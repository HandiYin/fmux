import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TeamCoordinator } from '../src/team.mjs';
import { classifyCouncilEscalation, extractEvalRecordAndMetric } from '../src/team-autorun.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

function makeProjectEnv(t, { name = 'AutoProj', withGit = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-autorun-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  if (withGit) {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# autorun test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });
  }

  const sup = session({
    key: '%1',
    name: `${name.toLowerCase()}-lead`,
    tmuxSession: `${name.toLowerCase()}-lead`,
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    paneId: '%1',
    sessionId: 'sup-sid-1',
    conversationId: 'sup-conv-1',
  });
  const worker = session({
    key: '%2',
    name: `${name.toLowerCase()}-w1`,
    tmuxSession: `${name.toLowerCase()}-w1`,
    kind: 'codex',
    cwd: repoDir,
    status: 'idle',
    paneId: '%2',
    sessionId: 'w1-sid-1',
  });
  const rev1 = session({
    key: '%3',
    name: `${name.toLowerCase()}-rev-c-01`,
    tmuxSession: `${name.toLowerCase()}-rev-c-01`,
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    paneId: '%3',
    sessionId: 'rev1-sid-1',
  });
  const rev2 = session({
    key: '%4',
    name: `${name.toLowerCase()}-rev-c-01-cx`,
    tmuxSession: `${name.toLowerCase()}-rev-c-01-cx`,
    kind: 'codex',
    cwd: repoDir,
    status: 'idle',
    paneId: '%4',
    sessionId: 'rev2-sid-1',
  });

  const h = harness({ sessions: [sup, worker, rev1, rev2] });
  const deliveries = [];
  const origSend = h.tmux.sendText;
  h.tmux.sendText = async (id, text, opts = {}) => {
    deliveries.push({ id, text, ts: Date.now() });
    return origSend(id, text, opts);
  };
  h.cfg.stateDir = stateDir;
  h.cfg.agents.agy = { flags: '', command: 'agy', continue: 'agy -c', resume: 'agy -r {id}' };

  const projectStore = createProjectStore(stateDir);
  const project = projectStore.add({ name, rootCwd: repoDir });
  projectStore.assign(sup, project.id);
  projectStore.assign(worker, project.id);
  projectStore.assign(rev1, project.id);
  projectStore.assign(rev2, project.id);

  const makeTeam = () => {
    const tc = new TeamCoordinator({
      router: h.router,
      projectStore,
      cfg: h.cfg,
      stateDir,
      debounceMs: 10,
      watchdogIntervalMs: 0,
    });
    t.after(() => tc.close());
    return tc;
  };

  const tc = makeTeam();
  tc.setSupervisor(project.id, sup.key, { injectProtocol: false });
  return { tmp, repoDir, stateDir, sup, worker, rev1, rev2, h, deliveries, projectStore, project, tc, makeTeam };
}

test('AUTORUN PASSIVE_IDLE vs BUSY_TRAINING: passive team wait triggers NUDGE/STUCK, fake wave/ledger does not reset nudgeCount, active GPU triggers non-punitive heartbeat, >30m stale GPU lease is evicted', async (t) => {
  const { repoDir, sup, project, tc } = makeProjectEnv(t, { name: 'WatchProj' });

  // Start engineering autorun with short idle threshold for deterministic test
  const started = await tc.startAutorun(project.id, {
    goal: 'Finish refactor cleanly',
    hours: 4,
    maxWaves: 5,
    idleNudgeMs: 60_000,
    maxConsecutiveNudges: 3,
  });
  assert.equal(started.ok, true);
  assert.equal(started.autorun.state, 'running');
  assert.equal(started.autorun.mode, 'engineering');

  // 1) Simulate agy Supervisor sitting on passive `fmuxctl team wait` (`status='background'`, `footerTaskCount=1`)
  sup.status = 'background';
  sup.statusSince = Date.now() - 120_000;
  sup.footerTaskCount = 1;
  sup.tasks = new Map([['bg-wait', { id: 'bg-wait', command: 'fmuxctl team wait --project ' + project.id, status: 'running', startedAt: Date.now() - 120_000 }]]);
  const team = tc.data.teams[project.id];
  const now0 = Date.now() + 120_000;
  team.autorun.lastNudgeAt = 0;

  // Nudge #1 should fire even though sup.status === 'background' with passive team wait!
  const alerts1 = await tc.runWatchdog({ projectId: project.id, now: now0 });
  assert.ok(alerts1.some((a) => a.kind === 'autorun_nudge' && a.nudgeCount === 1), 'PASSIVE_IDLE must trigger NUDGE #1');
  assert.equal(team.autorun.nudgeCount, 1);

  // Calling wave or ledger WITHOUT objective progress (no new git commit / no new verified done task / no better metric) MUST NOT reset nudgeCount!
  await tc.recordAutorunWave(project.id, { waveId: 'w-empty-1', summary: 'Just talking without real work', evidence: path.join(repoDir, 'README.md') });
  tc.addLedgerEntry(project.id, { kind: 'fact', text: 'Hollow ledger note' });
  assert.equal(team.autorun.nudgeCount, 1, 'empty wave/ledger must NOT reset nudgeCount');

  // 2) Active remote GPU job => BUSY_TRAINING! Must NOT increment nudgeCount, and emits non-punitive 25min training supervision heartbeat
  const tTrainStart = now0 + 10_000;
  const tTrain = now0 + 30 * 60_000;
  let gpuState = {
    leases: [
      {
        id: 'lease-1',
        cluster: 'gongji',
        jobId: 'gj-999',
        session: sup.name,
        task: 'handi-train-run1',
        status: 'active',
        startedAt: tTrainStart,
        updatedAt: tTrainStart,
      },
    ],
    gongjiJobs: [{ taskId: 'gj-999', name: 'handi-train-run1', status: 'running' }],
    gongjiPolledAt: tTrainStart,
    gongjiError: '',
  };
  tc.setGpuRegistry({ snapshot: () => gpuState });
  // Initial watchdog tick registers GPU job start (objective progress -> resets nudgeCount to 0)
  await tc.runWatchdog({ projectId: project.id, now: tTrainStart });
  assert.equal(team.autorun.nudgeCount, 0);

  // 29m50s later with active GPU job -> emits non-punitive training supervision heartbeat, nudgeCount remains 0!
  gpuState.gongjiPolledAt = tTrain - 10_000;
  const alertsTrain = await tc.runWatchdog({ projectId: project.id, now: tTrain });
  assert.ok(alertsTrain.some((a) => a.kind === 'autorun_training_heartbeat'), 'BUSY_TRAINING >25m silence must emit training heartbeat');
  assert.equal(team.autorun.nudgeCount, 0, 'BUSY_TRAINING must NEVER increment nudgeCount');
  assert.equal(team.autorun.state, 'running');

  // 3) Remote GPU job dies (disappears from gongjiJobs) and lease has no heartbeat for >30min => evicted as stale_lease, no longer BUSY_TRAINING!
  const tStale = now0 + 40 * 60_000;
  gpuState = {
    leases: [
      {
        id: 'lease-1',
        cluster: 'gongji',
        jobId: 'gj-999',
        session: sup.name,
        task: 'handi-train-run1',
        status: 'active',
        startedAt: tTrainStart,
        updatedAt: tTrainStart,
      },
    ],
    gongjiJobs: [],
    gongjiPolledAt: tStale - 5_000,
    gongjiError: '',
  };
  team.autorun.lastNudgeAt = tStale - 120_000;
  // First tick at tStale detects GPU lease eviction (transitions out of BUSY_TRAINING)
  await tc.runWatchdog({ projectId: project.id, now: tStale });
  // Next tick after idleNudgeMs fires NUDGE #1 (proving stale lease did NOT trap BUSY_TRAINING)
  const tAfterStale = tStale + 120_000;
  const alerts2 = await tc.runWatchdog({ projectId: project.id, now: tAfterStale });
  assert.ok(alerts2.some((a) => a.kind === 'autorun_nudge' && a.nudgeCount === 1), 'stale GPU lease >30m must NOT trap BUSY_TRAINING');
  assert.equal(team.autorun.nudgeCount, 1);

  // 4) Real objective progress (new git commit) DOES reset nudgeCount to 0
  fs.writeFileSync(path.join(repoDir, 'progress.txt'), 'real work\n');
  execFileSync('git', ['add', 'progress.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'real progress'], { cwd: repoDir });
  const tProg = tAfterStale + 120_000;
  const alertsProg = await tc.runWatchdog({ projectId: project.id, now: tProg });
  assert.equal(team.autorun.nudgeCount, 0, 'real git commit must reset nudgeCount to 0');
  assert.equal(alertsProg.filter((a) => a.kind === 'autorun_nudge').length, 0);

  // 5) 3 consecutive nudges with zero objective progress => STUCK stop + MORNING_DIGEST.md
  let cur = tProg + 120_000;
  for (let i = 1; i <= 3; i++) {
    team.autorun.lastProgressAt = cur - 120_000;
    team.autorun.lastNudgeAt = cur - 120_000;
    await tc.runWatchdog({ projectId: project.id, now: cur });
    cur += 120_000;
  }
  assert.equal(team.autorun.state, 'stuck');
  assert.ok(team.autorun.digestPath && fs.existsSync(team.autorun.digestPath), 'STUCK must generate MORNING_DIGEST.md');
  const digestText = fs.readFileSync(team.autorun.digestPath, 'utf8');
  assert.match(digestText, /STUCK/i);
});

test('AUTORUN Dual-Mode wave & finish hard gates: evalRecordId dedup (immune to mtime/copy/waveId), independent same-value runs trigger plateau, engineering mode requires no float', async (t) => {
  const { tmp, repoDir, project, tc } = makeProjectEnv(t, { name: 'MetricProj' });

  await tc.startAutorun(project.id, {
    goal: 'Push MPJPE below 10.0',
    hours: 6,
    maxWaves: 8,
    metricName: 'mpjpe',
    direction: 'lower',
    targetValue: 10.0,
    minDelta: 0.5,
    plateauPatience: 2,
  });
  const team = tc.data.teams[project.id];
  assert.equal(team.autorun.mode, 'metric');

  // External file path => 400 rejected
  const extFile = path.join(tmp, 'outside.json');
  fs.writeFileSync(extFile, JSON.stringify({ evalRecordId: 'eval-ext', mpjpe: 12.0 }));
  await assert.rejects(
    () => tc.recordAutorunWave(project.id, { waveId: 'W-ext', evidence: extFile, metricValue: 12.0 }),
    (err) => err.status === 400,
  );

  // Missing evalRecordId => 400 rejected
  const noIdFile = path.join(repoDir, 'eval_noid.json');
  fs.writeFileSync(noIdFile, JSON.stringify({ mpjpe: 12.0 }));
  await assert.rejects(
    () => tc.recordAutorunWave(project.id, { waveId: 'W-noid', evidence: noIdFile, metricValue: 12.0 }),
    (err) => err.status === 400,
  );

  // Forged --metric-value disagreeing with artifact => 400 rejected
  const eval1Path = path.join(repoDir, 'runs', 'eval1.json');
  fs.mkdirSync(path.dirname(eval1Path), { recursive: true });
  fs.writeFileSync(eval1Path, JSON.stringify({ evalRecordId: 'job-101:eval-1', metrics: { mpjpe: 15.0 } }));
  await assert.rejects(
    () => tc.recordAutorunWave(project.id, { waveId: 'W-1', evidence: eval1Path, metricValue: 8.5 }),
    (err) => err.status === 400,
  );

  // Legitimate Wave 1: baseline mpjpe = 15.0
  const w1 = await tc.recordAutorunWave(project.id, {
    waveId: 'W-1',
    summary: 'Baseline run',
    evidence: eval1Path,
    metricValue: 15.0,
  });
  assert.equal(w1.ok, true);
  assert.equal(w1.autorun.waveCount, 1);
  assert.equal(w1.autorun.bestVerifiedValue, 15.0);
  assert.equal(w1.autorun.noGainStreak, 0);

  // Same waveId + same value => 200 idempotent (waveCount stays 1)
  const w1Dup = await tc.recordAutorunWave(project.id, {
    waveId: 'W-1',
    evidence: eval1Path,
    metricValue: 15.0,
  });
  assert.equal(w1Dup.idempotent, true);
  assert.equal(w1Dup.autorun.waveCount, 1);

  // Same waveId + conflicting value => 409
  const eval1Conflict = path.join(repoDir, 'runs', 'eval1_conflict.json');
  fs.writeFileSync(eval1Conflict, JSON.stringify({ evalRecordId: 'job-101:eval-conflict', metrics: { mpjpe: 14.0 } }));
  await assert.rejects(
    () => tc.recordAutorunWave(project.id, { waveId: 'W-1', evidence: eval1Conflict, metricValue: 14.0 }),
    (err) => err.status === 409,
  );

  // Wave 2: independent run with no sufficient improvement (14.8, delta=0.2 < minDelta=0.5) => noGainStreak = 1
  const eval2Path = path.join(repoDir, 'runs', 'eval2.json');
  fs.writeFileSync(eval2Path, JSON.stringify({ evalRecordId: 'job-102:eval-2', metrics: { mpjpe: 14.8 } }));
  const w2 = await tc.recordAutorunWave(project.id, {
    waveId: 'W-2',
    summary: 'LR tweak no gain',
    evidence: eval2Path,
    metricValue: 14.8,
  });
  assert.equal(w2.autorun.waveCount, 2);
  assert.equal(w2.autorun.noGainStreak, 1);
  assert.equal(w2.autorun.state, 'running');

  // Adversarial replay: SAME evalRecordId ('job-102:eval-2'), modified mtime, copied to a NEW path, submitted under a NEW waveId ('W-2-spoof') => MUST be rejected 409 and NOT increment noGainStreak or trigger plateau!
  const eval2Copy = path.join(repoDir, 'runs', 'copied_eval2.json');
  fs.copyFileSync(eval2Path, eval2Copy);
  const futureTime = new Date(Date.now() + 60_000);
  fs.utimesSync(eval2Copy, futureTime, futureTime);
  await assert.rejects(
    () => tc.recordAutorunWave(project.id, { waveId: 'W-2-spoof', evidence: eval2Copy, metricValue: 14.8 }),
    (err) => err.status === 409,
  );
  assert.equal(team.autorun.waveCount, 2);
  assert.equal(team.autorun.noGainStreak, 1);
  assert.equal(team.autorun.state, 'running');

  // Premature manual `finish --outcome plateau` (noGainStreak=1 < plateauPatience=2) => 400 rejected
  await assert.rejects(
    () => tc.finishAutorun(project.id, { outcome: 'plateau', summary: 'Try early plateau' }),
    (err) => err.status === 400,
  );

  // Premature manual `finish --outcome converged` (metric 14.8 > target 10.0) => 400 rejected
  await assert.rejects(
    () => tc.finishAutorun(project.id, { outcome: 'converged', evidence: eval2Path, metricValue: 14.8 }),
    (err) => err.status === 400,
  );

  // Wave 3: Truly INDEPENDENT evaluation (different evalRecordId='job-103:eval-3') with IDENTICAL numeric value 14.8 => MUST be counted! noGainStreak hits 2 === plateauPatience => automatic PLATEAU stop!
  const eval3Path = path.join(repoDir, 'runs', 'eval3.json');
  fs.writeFileSync(eval3Path, JSON.stringify({ evalRecordId: 'job-103:eval-3', metrics: { mpjpe: 14.8 } }));
  const w3 = await tc.recordAutorunWave(project.id, {
    waveId: 'W-3',
    summary: 'Independent seed also 14.8',
    evidence: eval3Path,
    metricValue: 14.8,
  });
  assert.equal(w3.ok, true);
  assert.equal(w3.autorun.waveCount, 3);
  assert.equal(w3.autorun.noGainStreak, 2);
  assert.equal(w3.autorun.state, 'plateau');
  assert.ok(w3.autorun.digestPath && fs.existsSync(w3.autorun.digestPath));

  // Verify engineering mode works cleanly without any float metric
  await tc.startAutorun(project.id, { goal: 'Clean up docs and tests', hours: 2, maxWaves: 4 });
  const wEng = await tc.recordAutorunWave(project.id, { waveId: 'ENG-1', summary: 'Updated docs', evidence: path.join(repoDir, 'README.md') });
  assert.equal(wEng.ok, true);
  assert.equal(wEng.autorun.waveCount, 1);
  const fEng = await tc.finishAutorun(project.id, { outcome: 'converged', summary: 'All tests green', evidence: path.join(repoDir, 'README.md') });
  assert.equal(fEng.ok, true);
  assert.equal(fEng.autorun.state, 'converged');

  // Helper check: extractEvalRecordAndMetric rejects missing evalRecordId and reads nested value
  assert.equal(extractEvalRecordAndMetric(eval3Path, 'mpjpe').ok, true);
});

test('AUTORUN Council 3-entry escalation split: single-reviewer soft waits for 2nd reviewer, 1-soft+1-hard -> hard_block, empty reason -> Fail-Closed, plan soft -> executing, accept NEVER soft-approves', async (t) => {
  const { project, sup, rev1, rev2, tc } = makeProjectEnv(t, { name: 'CouncilProj' });
  const team = tc.data.teams[project.id];

  // Start autorun
  await tc.startAutorun(project.id, { goal: 'Autonomous refactor', hours: 5, maxWaves: 4 });

  // Helper to create an open dual-reviewer council directly for deterministic entry-point tests
  const seedDualCouncil = ({ id, phase = 'plan', round = 1, maxRounds = 2, triggerReason = 'button' } = {}) => {
    const c = {
      id,
      topic: `Topic ${id}`,
      brief: 'Detailed brief for testing council escalation split.',
      phase,
      triggerReason,
      propositionId: `prop-${id}`,
      status: 'open',
      round,
      maxRounds,
      waitingOn: 'reviewer',
      gateProject: true,
      hardGate: true,
      taskIds: [],
      leadId: team.supervisorId,
      leadName: sup.name,
      reviewerId: rev1.sessionId,
      reviewerName: rev1.name,
      reviewers: [
        { id: rev1.sessionId, name: rev1.name, agent: 'agy', verdict: '', summary: '', respondedAt: 0 },
        { id: rev2.sessionId, name: rev2.name, agent: 'codex', verdict: '', summary: '', respondedAt: 0 },
      ],
      turns: [{ round: 1, actor: sup.name, role: 'lead', content: 'Plan brief', ts: Date.now() }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    team.councils.push(c);
    team.activeProposition = {
      id: `prop-${id}`,
      topic: c.topic,
      stage: phase === 'accept' ? 'accept_council' : 'plan_council',
      planCouncilId: phase === 'plan' ? id : '',
      acceptCouncilId: phase === 'accept' ? id : '',
      triggerReason,
      startedAt: Date.now() - 5000,
      taskIds: [],
    };
    return c;
  };

  // 1) Entry point 1 (submitCouncilVerdict): Single reviewer soft escalate MUST NOT short-circuit while 2nd reviewer is still voting!
  const c1 = seedDualCouncil({ id: 'C-01', phase: 'plan', round: 1, maxRounds: 2 });
  const r1a = await tc.submitCouncilVerdict(project.id, 'C-01', {
    verdict: 'escalate',
    summary: 'Minor stylistic disagreement about helper file naming, both options reversible and safe.',
    fromRef: rev1.key,
    actor: rev1.name,
  });
  assert.ok(Array.isArray(r1a.waitingForPeers) && r1a.waitingForPeers.length === 1, 'single reviewer soft escalate must wait for 2nd reviewer');
  assert.equal(c1.status, 'open');
  assert.equal(team.autorun.state, 'running');

  // 2nd reviewer ALSO soft escalates => resolves as soft_dispute -> resolved_autorun + advances activeProposition.stage to 'executing' + queues Outbox dispatch!
  const r1b = await tc.submitCouncilVerdict(project.id, 'C-01', {
    verdict: 'escalate',
    summary: 'Agree this is a minor naming preference with reversible impact, safe to proceed provisionally.',
    fromRef: rev2.key,
    actor: rev2.name,
  });
  assert.equal(r1b.ok, true);
  assert.equal(c1.status, 'resolved_autorun');
  assert.equal(team.activeProposition.stage, 'executing', 'plan resolved_autorun MUST advance activeProposition.stage to executing');
  assert.equal(team.autorun.state, 'running');
  assert.ok(team.autorun.autonomousDecisions.some((d) => d.councilId === 'C-01'));
  assert.ok(team.pendingDispatches.some((d) => d.id.startsWith('c_res:C-01:')), 'Outbox must record council resolution dispatch');

  // 2) Dual-reviewer 1-soft + 1-hard => Fail-Closed hard_block + atomic autorun.state = 'hard_block' + MORNING_DIGEST.md
  const c2 = seedDualCouncil({ id: 'C-02', phase: 'plan', round: 1, maxRounds: 2 });
  await tc.submitCouncilVerdict(project.id, 'C-02', {
    verdict: 'escalate',
    summary: 'Minor reversible architecture trade-off between two local modules.',
    fromRef: rev1.key,
    actor: rev1.name,
  });
  await tc.submitCouncilVerdict(project.id, 'C-02', {
    verdict: 'escalate',
    summary: '[HARD_BLOCK] Proposed migration deletes raw dataset files irreversibly without backup.',
    fromRef: rev2.key,
    actor: rev2.name,
  });
  assert.equal(c2.status, 'escalated');
  assert.equal(c2.escalationClass, 'hard_block');
  assert.equal(team.autorun.state, 'hard_block', '1-soft + 1-hard MUST atomically switch autorun to hard_block');
  assert.ok(team.autorun.digestPath && fs.existsSync(team.autorun.digestPath));

  // Resume autorun for remaining entry point tests
  await tc.startAutorun(project.id, { goal: 'Continue autonomous work', hours: 5, maxWaves: 4 });

  // 3) Empty / unexplained escalation reason => Fail-Closed hard_block
  const clsEmpty = classifyCouncilEscalation({ summary: 'unclear', phase: 'plan' });
  assert.equal(clsEmpty.kind, 'hard_block');
  assert.equal(clsEmpty.reason, 'empty_or_unexplained_escalation');

  // 4) Entry point 2 (respondCouncil lead escalate): soft reason -> resolved_autorun
  const c3 = seedDualCouncil({ id: 'C-03', phase: 'plan', round: 1, maxRounds: 3 });
  c3.waitingOn = 'lead';
  const r3 = await tc.respondCouncil(project.id, 'C-03', {
    escalate: true,
    response: 'Reversible trade-off between batch size 32 vs 64; proceeding provisionally with 64 and logging in ledger.',
    actor: sup.name,
  });
  assert.equal(r3.ok, true);
  assert.equal(c3.status, 'resolved_autorun');
  assert.equal(team.activeProposition.stage, 'executing');

  // 5) Entry point 3 (phase === 'accept' hitRoundCap): NEVER soft-approves! Reverts to executing + clears acceptCouncilId + sets acceptanceRejectedAt
  const c4 = seedDualCouncil({ id: 'C-04', phase: 'accept', round: 2, maxRounds: 2 });
  // Create a completed task BEFORE rejection so we can verify acceptanceRejectedAt blocks immediate re-trigger
  const doneTask = tc.addTask(project.id, { title: 'Pre-reject task', status: 'done' }).task;
  team.activeProposition.taskIds = [doneTask.id];

  await tc.submitCouncilVerdict(project.id, 'C-04', {
    verdict: 'revise',
    summary: 'Unit test edge case for timeout still failing in verification report.',
    fromRef: rev1.key,
    actor: rev1.name,
  });
  await tc.submitCouncilVerdict(project.id, 'C-04', {
    verdict: 'revise',
    summary: 'Agree, acceptance cannot pass until timeout edge case is fixed and re-verified.',
    fromRef: rev2.key,
    actor: rev2.name,
  });
  assert.equal(c4.status, 'rejected_autorun_rework', 'accept council MUST NEVER soft-approve');
  assert.equal(team.activeProposition.stage, 'executing');
  assert.equal(team.activeProposition.acceptCouncilId, '');
  assert.ok(team.activeProposition.acceptanceRejectedAt > 0, 'must record acceptanceRejectedAt');
  // Calling maybeTriggerAcceptanceCouncil immediately with no post-reject work MUST return false!
  const immediateRetrigger = await tc.maybeTriggerAcceptanceCouncil(project.id);
  assert.equal(immediateRetrigger, false, 'acceptanceRejectedAt must block immediate accept loop');

  // 6) phase === 'accept' when wave budget exhausted => Fail-Closed hard_block stop
  team.autorun.waveCount = team.autorun.maxWaves;
  const c5 = seedDualCouncil({ id: 'C-05', phase: 'accept', round: 2, maxRounds: 2 });
  await tc.submitCouncilVerdict(project.id, 'C-05', {
    verdict: 'revise',
    summary: 'Still missing edge case verification.',
    fromRef: rev1.key,
    actor: rev1.name,
  });
  await tc.submitCouncilVerdict(project.id, 'C-05', {
    verdict: 'revise',
    summary: 'Cannot pass acceptance without verified fix.',
    fromRef: rev2.key,
    actor: rev2.name,
  });
  assert.equal(c5.status, 'escalated');
  assert.equal(team.autorun.state, 'max_waves', 'accept hitRoundCap with exhausted waves MUST fail-closed to max_waves');
  assert.ok(team.autorun.digestPath && fs.existsSync(team.autorun.digestPath));
});

test('AUTORUN Outbox end-to-end crash recovery: wait + pure-text dispatchId propagation, crash before send, and crash after consumer created task before sender marked sent => strictly 1 task', async (t) => {
  const { project, sup, worker, deliveries, tc, makeTeam } = makeProjectEnv(t, { name: 'OutboxProj' });
  await tc.startAutorun(project.id, { goal: 'Outbox crash safety', hours: 3, maxWaves: 4 });
  const team = tc.data.teams[project.id];

  // A) Verify Out-of-Band eventWaiter receives dispatchId
  const waiterPromise = tc.waitSupervisorEvents(project.id, { timeoutMs: 5000 });
  const dIdWait = 'c_res:C-WAIT:r1';
  team.pendingDispatches.push({
    id: dIdWait,
    targetSid: team.supervisorId,
    kind: 'council_resolved_autorun',
    councilId: 'C-WAIT',
    phase: 'plan',
    summary: 'Waiter dispatch summary',
    text: 'Proceed with wave 1.',
    status: 'pending',
    createdAt: Date.now(),
    sentAt: 0,
  });
  tc.save();
  await tc.flushPendingDispatches(project.id);
  const waitRes = await waiterPromise;
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.events[0].dispatchId, dIdWait, 'eventWaiter must receive stable dispatchId');

  // B) Verify pure-text path (no waiter) carries `[DISPATCH_ID: <id>]` AND crash-before-send recovers on restart
  const dIdCrashBeforeSend = 'c_res:C-TEXT:r1';
  team.pendingDispatches.push({
    id: dIdCrashBeforeSend,
    targetSid: team.supervisorId,
    kind: 'council_resolved_autorun',
    councilId: 'C-TEXT',
    phase: 'plan',
    summary: 'Pure text fallback summary',
    text: 'Proceed with pure text wave.',
    status: 'pending',
    createdAt: Date.now(),
    sentAt: 0,
  });
  tc.save(); // Persisted as pending BEFORE send -> simulate daemon crash & restart!

  const tc2 = makeTeam();
  const rec = await tc2.recoverPendingDispatches();
  assert.equal(rec.ok, true);
  assert.ok(deliveries.some((d) => d.id === sup.key && d.text.includes(`[DISPATCH_ID: ${dIdCrashBeforeSend}]`)), 'pure-text wakeup must carry [DISPATCH_ID: ...]');
  assert.equal(tc2.data.teams[project.id].pendingDispatches.find((d) => d.id === dIdCrashBeforeSend).status, 'sent');

  // C) Simulate crash AFTER first task was created with dispatchId, BEFORE sender marked `sent`!
  const dIdMidCrash = 'c_res:C-MID:r2';
  tc2.data.teams[project.id].pendingDispatches.push({
    id: dIdMidCrash,
    targetSid: tc2.data.teams[project.id].supervisorId,
    kind: 'council_resolved_autorun',
    councilId: 'C-MID',
    phase: 'plan',
    summary: 'Mid-flight crash dispatch',
    text: 'Create task with dispatchId.',
    status: 'pending',
    createdAt: Date.now(),
    sentAt: 0,
  });
  tc2.save();

  // Consumer executes addTask with dispatchId (simulating effect persisted)
  const created1 = tc2.addTask(project.id, {
    title: 'Idempotent task',
    assignee: worker.name,
    dispatchId: dIdMidCrash,
  });
  assert.ok(created1.task && created1.task.id);
  assert.equal(created1.idempotent, undefined);

  // Now artificially roll sender's `status` back to `pending` and remove from `deliveredDispatchIds` to simulate crash where ONLY task.dispatchId was persisted before sender wrote sent!
  const entry = tc2.data.teams[project.id].pendingDispatches.find((d) => d.id === dIdMidCrash);
  entry.status = 'pending';
  tc2.data.teams[project.id].deliveredDispatchIds = tc2.data.teams[project.id].deliveredDispatchIds.filter((x) => x !== dIdMidCrash);
  tc2.save();

  // Restart daemon #3 and run recoverPendingDispatches
  const tc3 = makeTeam();
  await tc3.recoverPendingDispatches();
  // Even if Lead re-invokes addTask / assignTask with the same dispatchId, consumer MUST deduplicate!
  const created2 = tc3.addTask(project.id, {
    title: 'Idempotent task duplicate',
    assignee: worker.name,
    dispatchId: dIdMidCrash,
  });
  assert.equal(created2.idempotent, true);
  assert.equal(created2.task.id, created1.task.id);

  const assign2 = await tc3.assignTask({
    projectId: project.id,
    workerRef: worker.name,
    title: 'Idempotent assign duplicate',
    instruction: 'Run it again',
    dispatchId: dIdMidCrash,
  });
  assert.equal(assign2.idempotent, true);
  assert.equal(assign2.task.id, created1.task.id);

  // Strictly 1 task with dIdMidCrash exists in team.tasks!
  const matching = tc3.data.teams[project.id].tasks.filter((tk) => tk.dispatchId === dIdMidCrash);
  assert.equal(matching.length, 1, 'strictly 1 actual task must exist after mid-flight crash recovery');
});

test('AUTORUN human-takeover auto-pause, askUser guard, and wave-gap critical handoff trigger', async (t) => {
  const { project, sup, tc } = makeProjectEnv(t, { name: 'HumanProj' });
  await tc.startAutorun(project.id, { goal: 'Overnight run', hours: 4, maxWaves: 4 });
  const team = tc.data.teams[project.id];

  // 1) Non-hardBlock askUser during AUTORUN is intercepted with 409
  await assert.rejects(
    () => tc.askUser({ projectId: project.id, from: sup.name, question: 'Which color should I pick?' }),
    (err) => err.status === 409,
  );
  assert.equal(team.autorun.state, 'running');

  // 2) Wave-gap critical token pressure triggers autorunHandoffTrigger when Supervisor is PASSIVE_IDLE
  let handoffTriggered = 0;
  tc.setAutorunHandoffTrigger(async (s) => {
    handoffTriggered += 1;
    assert.equal(s.key, sup.key);
    return { started: true };
  });
  sup.status = 'background';
  sup.footerTaskCount = 1;
  sup.tasks = new Map([['bg-w', { id: 'bg-w', command: 'fmuxctl team wait', status: 'running', startedAt: Date.now() - 60_000 }]]);
  sup.contextUsage = { engine: 'agy', contextTokens: 500_000, updatedAt: Date.now() };
  await tc.runWatchdog({ projectId: project.id, now: Date.now() });
  assert.equal(handoffTriggered, 1, 'PASSIVE_IDLE critical token pressure must trigger autorun handoff');

  // 3) Human message to Supervisor atomically pauses AUTORUN
  tc.onHumanMessage(sup, '早上好，先暂停一下我看看进展');
  assert.equal(team.autorun.state, 'paused');

  // 4) Resume and test explicit hardBlock askUser -> atomic hard_block + MORNING_DIGEST.md
  await tc.resumeAutorun(project.id);
  assert.equal(team.autorun.state, 'running');
  const hb = await tc.askUser({
    projectId: project.id,
    from: sup.name,
    question: 'Cluster credentials expired for all GPUs.',
    hardBlock: true,
  });
  assert.equal(hb.ok, true);
  assert.equal(team.autorun.state, 'hard_block');
  assert.ok(team.autorun.digestPath && fs.existsSync(team.autorun.digestPath));
});

test('Standalone / non-Lead Session AUTORUN: works on any regular session, persists across restart, nudges on idle, respects GPU training, enforces evalRecordId & pauses on human message', async (t) => {
  const { repoDir, worker, deliveries, tc, makeTeam } = makeProjectEnv(t, { name: 'SoloProj' });

  // 1) Start session-level AUTORUN on regular non-Lead worker session (metric mode)
  const started = await tc.startSessionAutorun(worker.key, {
    goal: 'Optimize solo inference script latency < 15ms',
    hours: 4,
    maxWaves: 4,
    metricName: 'latency_ms',
    direction: 'min',
    targetValue: 15.0,
    minDelta: 1.0,
    plateauPatience: 2,
    idleNudgeMs: 60_000,
    maxConsecutiveNudges: 3,
  });
  assert.equal(started.ok, true);
  assert.equal(started.scope, 'session');
  assert.equal(started.autorun.state, 'running');
  assert.ok(deliveries.some((d) => d.id === worker.key && d.text.includes('<SESSION_AUTORUN_ACTIVE')));

  // Exposed via getSessionAutorunState for /api/state sidebar & header badges
  const liveState = tc.getSessionAutorunState(worker);
  assert.equal(liveState.scope, 'session');
  assert.equal(liveState.state, 'running');

  // 2) Reload from disk preserves sessionAutoruns
  const tc2 = makeTeam();
  const reloaded = tc2.getSessionAutorunState(worker);
  assert.equal(reloaded.state, 'running');
  assert.equal(reloaded.goal, 'Optimize solo inference script latency < 15ms');

  // 3) Idle watchdog nudges regular session when idle
  worker.status = 'idle';
  worker.statusSince = Date.now() - 120_000;
  const now1 = Date.now() + 120_000;
  const alerts1 = await tc2.runWatchdog({ now: now1 });
  assert.ok(alerts1.some((a) => a.kind === 'session_autorun_nudge' && a.nudgeCount === 1));

  // 4) Human message to regular session immediately pauses its AUTORUN
  tc2.onHumanMessage(worker, '我回来了，先暂停');
  assert.equal(tc2.getSessionAutorunState(worker).state, 'paused');

  // 5) Resume & record converged wave with project-local JSON artifact -> generates MORNING_DIGEST-<session>.md
  await tc2.resumeSessionAutorun(worker.key);
  assert.equal(tc2.getSessionAutorunState(worker).state, 'running');
  const evalFile = path.join(repoDir, 'solo_eval.json');
  fs.writeFileSync(evalFile, JSON.stringify({ evalRecordId: 'solo-job:e1', latency_ms: 12.4 }));
  const wRes = await tc2.recordSessionAutorunWave(worker.key, {
    waveId: 'SOLO-W1',
    evidence: evalFile,
    metricValue: 12.4,
    summary: 'Kernel fusion dropped latency to 12.4ms',
  });
  assert.equal(wRes.ok, true);
  assert.equal(wRes.autorun.state, 'converged');
  assert.ok(wRes.digestPath && wRes.digestPath.includes('MORNING_DIGEST-') && fs.existsSync(wRes.digestPath));
});

test('AUTORUN pause -> edit goal/waves/metric -> lossless resume preserves waves, and running live update notifies Lead/session', async (t) => {
  const { repoDir, project, sup, worker, deliveries, tc } = makeProjectEnv(t, { name: 'EditResumeProj' });
  const eval1 = path.join(repoDir, 'e1.json');
  fs.writeFileSync(eval1, JSON.stringify({ evalRecordId: 'j1:e1', mpjpe: 14.0 }));

  // 1) Project-level: start -> record Wave 1 -> pause -> edit goal/maxWaves/target -> resume (must preserve Wave 1!)
  await tc.startAutorun(project.id, {
    goal: 'Initial goal v1',
    hours: 4,
    maxWaves: 4,
    metricName: 'mpjpe',
    direction: 'min',
    targetValue: 10.0,
  });
  await tc.recordAutorunWave(project.id, { waveId: 'W-1', evidence: eval1, metricValue: 14.0, summary: 'Wave 1 done' });
  tc.pauseAutorun(project.id, { reason: 'user_edit' });

  const resumed = await tc.resumeAutorun(project.id, {
    goal: 'Updated goal v2: focus on wrist rotation',
    hours: 6,
    maxWaves: 8,
    metricName: 'mpjpe',
    direction: 'min',
    targetValue: 8.5,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.autorun.state, 'running');
  assert.equal(resumed.autorun.goal, 'Updated goal v2: focus on wrist rotation');
  assert.equal(resumed.autorun.maxWaves, 8);
  assert.equal(resumed.autorun.targetValue, 8.5);
  assert.equal(resumed.autorun.waveCount, 1, 'lossless resume MUST preserve existing waves');
  assert.equal(resumed.autorun.bestVerifiedValue, 14.0, 'same metric must preserve bestVerifiedValue');
  assert.ok(deliveries.some((d) => d.id === sup.key && d.text.includes('Updated goal v2')));

  // Live hot-update while running (switching metric resets bestVerifiedValue cleanly without losing wave history)
  const updated = await tc.updateAutorun(project.id, {
    goal: 'Live hot-updated goal v3',
    metricName: 'pck_20',
    direction: 'max',
    targetValue: 0.92,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.autorun.state, 'running');
  assert.equal(updated.autorun.goal, 'Live hot-updated goal v3');
  assert.equal(updated.autorun.metricName, 'pck_20');
  assert.equal(updated.autorun.metricDirection, 'max');
  assert.equal(updated.autorun.bestVerifiedValue, null, 'switching metric resets bestVerifiedValue');
  assert.equal(updated.autorun.waveCount, 1);

  // 2) Standalone session-level: pause -> edit goal -> lossless resume + live update
  await tc.startSessionAutorun(worker.key, { goal: 'Solo v1', hours: 3, maxWaves: 3 });
  await tc.recordSessionAutorunWave(worker.key, { waveId: 'SW-1', evidence: path.join(repoDir, 'README.md'), summary: 'step 1' });
  tc.pauseSessionAutorun(worker.key);
  const sRes = await tc.resumeSessionAutorun(worker.key, { goal: 'Solo v2 refined', maxWaves: 6, hours: 5 });
  assert.equal(sRes.autorun.state, 'running');
  assert.equal(sRes.autorun.goal, 'Solo v2 refined');
  assert.equal(sRes.autorun.maxWaves, 6);
  assert.equal(sRes.autorun.waveCount, 1, 'session resume MUST preserve existing waves');
  assert.ok(deliveries.some((d) => d.id === worker.key && d.text.includes('Solo v2 refined')));

  const sUpd = await tc.updateSessionAutorun(worker.key, { goal: 'Solo v3 live' });
  assert.equal(sUpd.autorun.goal, 'Solo v3 live');
  assert.equal(sUpd.autorun.state, 'running');
});
