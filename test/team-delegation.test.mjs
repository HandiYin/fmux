import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildSupervisorProtocolPrompt,
  buildWorkerTaskEnvelope,
  DELEGATE_FIRST_REMINDER,
  detectSupervisorDriftSignal,
  TeamCoordinator,
} from '../src/team.mjs';
import { HandoffCoordinator } from '../src/web/handoff-coordinator.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';

function mkTempDir(prefix = 'fmux-delegation-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

function makeHarness({ tmp, rootCwd, driftCooldownMs = 30 * 60 * 1000, driftSelfMinMs = 2 * 60 * 1000 } = {}) {
  const registry = new EventEmitter();
  registry.sessions = new Map();
  registry.list = () => [...registry.sessions.values()];
  registry.poll = async () => {};

  const killed = [];
  const delivered = [];
  let nextPane = 20;

  const router = {
    cfg: {
      web: {
        supervisorDriftCooldownMs: driftCooldownMs,
        supervisorDriftSelfMinMs: driftSelfMinMs,
      },
    },
    registry,
    tmux: {
      capture: async () => '',
      killSession: async (name, opts) => {
        killed.push({ name, key: opts?.key || '' });
        if (opts?.key) registry.sessions.delete(opts.key);
        else {
          for (const [k, s] of registry.sessions) {
            if (s.tmuxSession === name || s.name === name) registry.sessions.delete(k);
          }
        }
      },
    },
    deliver: async (sess, text) => {
      delivered.push({ key: sess.key, name: sess.name, text });
      return { ok: true };
    },
    api: {
      new: async ({ name, agent = 'agy', cwd = rootCwd }) => {
        const key = `%${nextPane++}`;
        const sess = makeSession({
          key,
          name,
          tmuxSession: name,
          kind: agent,
          cwd,
          logicalId: `session:init-${nextPane}`,
        });
        registry.sessions.set(key, sess);
        return sess;
      },
    },
  };

  const projectStore = createProjectStore(tmp);
  const project = projectStore.add({ name: 'handiplat-test', rootCwd });
  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir: tmp,
    deliverToSession: router.deliver,
    wakeupDebounceMs: 10,
    retireGraceMs: 25,
  });
  team.wire();

  return { registry, router, projectStore, project, team, killed, delivered };
}

test('Track A.1: 3-tier protocol prompt, medium Worker envelope, and 2-line DELEGATE_FIRST_REMINDER', () => {
  const proto = buildSupervisorProtocolPrompt({
    project: { id: 'p1', name: 'handiplat', rootCwd: '/repo' },
    team: { tasks: [] },
    members: [],
  });
  assert.match(proto, /Tier 0/);
  assert.match(proto, /Tier 1/);
  assert.match(proto, /Tier 2/);
  assert.match(proto, /research.*image-generator.*run_workflow.*schedule/);
  assert.match(proto, /invoke_subagent\(self\)/);
  assert.match(proto, /Handoff 简报须记录在挂的 `schedule` 巡检意图/);
  assert.match(proto, /禁止亲自下场干重活/);
  assert.match(proto, /fmuxctl team spawn/);

  const env = buildWorkerTaskEnvelope({
    project: { id: 'p1', name: 'handiplat', rootCwd: '/repo' },
    task: { id: 'T-01', title: 'Implement feature' },
    instruction: 'Do the work',
  });
  assert.match(env, /medium/);
  assert.match(env, /invoke_subagent\(Workspace:'share'\)/);
  assert.match(env, /define_subagent/);
  assert.match(env, /run_workflow/);
  assert.match(env, /Agent\(isolation='worktree'\)/);

  const reminderLines = DELEGATE_FIRST_REMINDER.split('\n');
  assert.equal(reminderLines.length, 2, 'DELEGATE_FIRST_REMINDER must be strictly 2 lines');
  assert.match(DELEGATE_FIRST_REMINDER, /\[DELEGATE-FIRST\]/);
});

test('Track A.2: credential-based syncMemberIdentityIfDrifted migrates [TMP] worker and fail-closes on name collisions', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  const wtDir = path.join(tmp, 'wt-w1');
  const otherCwd = path.join(tmp, 'other-dir');
  fs.mkdirSync(rootCwd, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(otherCwd, { recursive: true });

  const { registry, router, projectStore, project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    const lead = makeSession({ key: '%1', name: 'lead', tmuxSession: 'lead', cwd: rootCwd, logicalId: 'agy:lead-1' });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);

    // 1) spawnWorker persists verifiable credentials
    const spawned = await team.spawnWorker(project.id, {
      name: 'w-alpha',
      agent: 'agy',
      role: 'Track A Worker',
      cwd: wtDir,
      prompt: 'Execute task',
    });
    const oldSid = sessionProjectIdentity(spawned.session);
    const tObj = team.getTeam(project.id);
    const oldRec = tObj.members[oldSid];
    assert.equal(oldRec.spawnedBy, 'supervisor');
    assert.equal(oldRec.spawnSessionKey, spawned.session.key);
    assert.equal(oldRec.spawnTmuxSession, 'w-alpha');
    assert.ok(oldRec.spawnedAt > 0);
    oldRec.worktreePath = wtDir;
    oldRec.worktree = 'fmux/w-alpha';

    // Attach manualModelOverride + retireTimer to verify both migrate atomically
    team.manualModelOverrides.add(oldSid);
    team.data.manualModelOverrides = [...team.manualModelOverrides];
    const oldTimerKey = team.retireTimerKey(project.id, oldSid);
    const dummyTimer = setTimeout(() => {}, 60_000);
    dummyTimer.unref?.();
    team.retireTimers.set(oldTimerKey, { timer: dummyTimer, reason: 'test', dueAt: Date.now() + 60_000 });

    // 2) Drift same live session from session:init-* -> agy:conv-alpha
    spawned.session.logicalId = 'agy:conv-alpha';
    spawned.session.conversationId = 'conv-alpha';
    const migrated = team.syncMemberIdentityIfDrifted(tObj, spawned.session, { projectId: project.id });
    assert.equal(migrated, true);
    assert.equal(tObj.members[oldSid], undefined);
    const newRec = tObj.members['agy:conv-alpha'];
    assert.ok(newRec);
    assert.equal(newRec.spawnedBy, 'supervisor');
    assert.equal(newRec.worktree, 'fmux/w-alpha');
    assert.equal(newRec.worktreePath, wtDir);
    assert.equal(newRec.role, 'Track A Worker');
    assert.equal(newRec.lastAssignedTaskId, spawned.task.id);
    assert.equal(newRec.spawnSessionKey, spawned.session.key);
    assert.equal(newRec.spawnTmuxSession, 'w-alpha');
    assert.equal(newRec.migratedFromSid, oldSid);
    assert.equal(tObj.tasks.find((t) => t.id === spawned.task.id).assigneeId, 'agy:conv-alpha');
    assert.equal(team.manualModelOverrides.has(oldSid), false);
    assert.equal(team.manualModelOverrides.has('agy:conv-alpha'), true);
    assert.equal(team.retireTimers.has(oldTimerKey), false);
    assert.equal(team.retireTimers.has(team.retireTimerKey(project.id, 'agy:conv-alpha')), true);
    team.cancelAutoRetire(project.id, 'agy:conv-alpha');

    // 3) Restart reload case: new pane key, same spawnTmuxSession + matching worktreePath/cwd
    registry.sessions.delete(spawned.session.key);
    const reloaded = makeSession({
      key: '%88',
      name: 'w-alpha',
      tmuxSession: 'w-alpha',
      cwd: wtDir,
      logicalId: 'agy:conv-alpha-reloaded',
      conversationId: 'conv-alpha-reloaded',
    });
    registry.sessions.set(reloaded.key, reloaded);
    const migratedReload = team.syncMemberIdentityIfDrifted(tObj, reloaded, { projectId: project.id });
    assert.equal(migratedReload, true);
    assert.equal(tObj.members['agy:conv-alpha-reloaded']?.migratedFromSid, 'agy:conv-alpha');
    assert.equal(tObj.members['agy:conv-alpha-reloaded']?.spawnedBy, 'supervisor');

    // 4) Fail-closed: same-name human session with DIFFERENT key & DIFFERENT cwd must NEVER be adopted or retired!
    registry.sessions.delete(reloaded.key);
    const humanSameName = makeSession({
      key: '%99',
      name: 'w-alpha',
      tmuxSession: 'w-alpha',
      cwd: otherCwd,
      logicalId: 'agy:human-conv',
      conversationId: 'human-conv',
    });
    registry.sessions.set(humanSameName.key, humanSameName);
    projectStore.assign(humanSameName, project.id);
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, humanSameName, { projectId: project.id }), false);
    await assert.rejects(
      () => team.retireWorker(project.id, 'w-alpha'),
      (err) => err.status === 403,
      'retireWorker must fail-closed (403) on same-name human session without matching credentials',
    );
    team.sweepPendingRetires({ now: Date.now() + 30 * 60 * 1000 });
    assert.equal(killed.some((k) => k.key === '%99'), false, 'sweepPendingRetires must never kill human session');

    // 5) Fail-closed: human-created `<worker>-v2` session must NOT be adopted by name
    const humanV2 = makeSession({
      key: '%100',
      name: 'w-alpha-v2',
      tmuxSession: 'w-alpha-v2',
      cwd: rootCwd,
      logicalId: 'agy:human-v2',
    });
    registry.sessions.set(humanV2.key, humanV2);
    projectStore.assign(humanV2, project.id);
    assert.equal(team.adoptHandoffEphemeralWorker(humanV2), false);
    assert.notEqual(tObj.members['agy:human-v2']?.spawnedBy, 'supervisor');

    // 6) Fail-closed: humanTakeover: true must NEVER be destroyed by retireWorker or sweep
    const tkWorker = await team.spawnWorker(project.id, { name: 'w-tk', agent: 'agy', cwd: rootCwd });
    const tkSid = sessionProjectIdentity(tkWorker.session);
    tObj.members[tkSid].humanTakeover = true;
    await assert.rejects(
      () => team.retireWorker(project.id, 'w-tk'),
      (err) => err.status === 409,
    );

    // 7) Fail-closed on load(): legacy record with unknown spawnedBy defaults to 'user' even if name is in spawn feed
    tObj.members['legacy:unknown-1'] = { id: 'legacy:unknown-1', name: 'w-alpha', retired: false };
    team.save();
    const teamReloaded = new TeamCoordinator({ router, projectStore, stateDir: tmp });
    teamReloaded.load();
    assert.equal(teamReloaded.getTeam(project.id).members['legacy:unknown-1'].spawnedBy, 'user');
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Track A.3: Single-step & interactive Handoff preserve team.supervisorId across session:<uuid> -> agy:<convId> drift', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { registry, router, projectStore, project, team, delivered } = makeHarness({ tmp, rootCwd });
  const hidden = new Set();
  const handoff = new HandoffCoordinator({
    router,
    projectStore,
    teamCoordinator: team,
    queueMgr: { serialize: () => [], delete: () => {} },
    btwMgr: { liveState: () => ({ byBranch: new Map() }), unlinkParent: () => {} },
    stateDir: tmp,
    getCachedTurns: () => ({ turns: [] }),
    getHiddenSet: () => hidden,
    saveHiddenSet: () => {},
    sessionHideId: (s) => s?.key || '',
  });

  try {
    // 1) Single-step Handoff: successor binds agy:<convId> during releaseOldSession's registry.poll()
    const lead1 = makeSession({ key: '%1', name: 'lead-v1', tmuxSession: 'lead-v1', cwd: rootCwd, logicalId: 'agy:lead-v1' });
    registry.sessions.set(lead1.key, lead1);
    projectStore.assign(lead1, project.id);
    await team.setSupervisor(project.id, lead1.key);

    let pollBindTarget = null;
    registry.poll = async () => {
      if (pollBindTarget) {
        pollBindTarget.logicalId = `agy:${pollBindTarget.name}-bound`;
        pollBindTarget.conversationId = `${pollBindTarget.name}-bound`;
      }
    };

    const origNew = router.api.new;
    router.api.new = async (opts) => {
      const created = await origNew(opts);
      pollBindTarget = created;
      return created;
    };

    const res1 = await handoff.executeHandoffLaunch(lead1, {
      brief: 'Single-step handoff brief',
      interactive: false,
      killOld: true,
    });
    assert.equal(res1.liveNew.logicalId, 'agy:lead-v2-bound');
    assert.equal(team.getTeam(project.id).supervisorId, 'agy:lead-v2-bound', 'Single-step handoff must preserve supervisorId across poll() drift');
    const snap1 = team.snapshotProject(project.id);
    assert.equal(snap1.supervisorId, 'agy:lead-v2-bound');
    assert.equal(snap1.members.find((m) => m.id === 'agy:lead-v2-bound')?.isSupervisor, true);

    // 2) Interactive Handoff: successor drifts on poll() + receives DELEGATE_FIRST_REMINDER on activation
    const lead2 = res1.liveNew;
    const res2 = await handoff.executeHandoffLaunch(lead2, {
      brief: 'Interactive handoff brief',
      interactive: true,
      killOld: true,
    });
    assert.equal(res2.interactive, true);
    const liveNew3 = res2.liveNew;
    await handoff.handleTurnEnd(liveNew3, { text: `[HANDOFF_ACK ${res2.handoverId}] ready` });
    assert.equal(liveNew3.logicalId, 'agy:lead-v3-bound');
    assert.equal(team.getTeam(project.id).supervisorId, 'agy:lead-v3-bound', 'Interactive handoff must preserve supervisorId across poll() drift');
    const actMsg = delivered.find((d) => d.key === liveNew3.key && d.text.includes('[HANDOFF COMPLETE'));
    assert.ok(actMsg, 'Activation message must be delivered to new supervisor');
    assert.match(actMsg.text, /\[DELEGATE-FIRST\]/, 'Handoff activation must include 2-line DELEGATE-FIRST reminder');
  } finally {
    handoff.close();
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Track A.4: Non-blocking Supervisor soft drift detection (openTasks-independent, 30m cooldown, zero HEES/schedule false positives)', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const cooldownMs = 30 * 60 * 1000;
  const selfMinMs = 2 * 60 * 1000;
  const { registry, projectStore, project, team, delivered } = makeHarness({
    tmp,
    rootCwd,
    driftCooldownMs: cooldownMs,
    driftSelfMinMs: selfMinMs,
  });

  try {
    const lead = makeSession({ key: '%1', name: 'lead', tmuxSession: 'lead', cwd: rootCwd, logicalId: 'agy:lead-drift' });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);

    // Add an open task to prove drift detection is NOT coupled to openTasks === 0
    team.addTask(project.id, { title: 'Active task T-01' });
    const tObj = team.getTeam(project.id);
    assert.equal(tObj.tasks.length, 1);

    // 1) Safe HEES read-only schedule patrol & research / image-generator / flash subagents must NOT trigger drift!
    const now = Date.now();
    lead.tasks = new Map([
      ['t-sched', { id: 't-sched', kind: 'command', status: 'running', description: 'HEES schedule patrol check', startedAt: now - 10 * 60 * 1000 }],
      ['t-res', { id: 't-res', kind: 'subagent', subagentType: 'research', status: 'running', description: 'Survey codebase', startedAt: now - 10 * 60 * 1000 }],
      ['t-img', { id: 't-img', kind: 'subagent', subagentType: 'image-generator', status: 'running', description: 'Generate chart', startedAt: now - 10 * 60 * 1000 }],
      ['t-flash', { id: 't-flash', kind: 'subagent', subagentType: 'self', model: 'flash', status: 'running', description: 'Quick flash check', startedAt: now - 10 * 60 * 1000 }],
      ['t-hees-sub', { id: 't-hees-sub', kind: 'subagent', status: 'running', description: 'HEES 巡检 schedule monitor', startedAt: now - 10 * 60 * 1000 }],
    ]);
    assert.equal(detectSupervisorDriftSignal({ session: lead, now, selfSubagentMinMs: selfMinMs }).signal, null);

    // Bookkeeping writes to .fmux / PROJECT.md must NOT trigger drift
    const bookkeepingTurn = {
      tools: [
        { name: 'edit_file', summary: '.fmux/LEDGER.md' },
        { name: 'write_file', summary: 'PROJECT.md' },
        { name: 'edit_file', summary: '.fmux/TEAM_BOARD.md' },
        { name: 'write_file', summary: '/repo/.fmux/notes.md' },
      ],
    };
    assert.equal(detectSupervisorDriftSignal({ session: lead, turn: bookkeepingTurn, now }).signal, null);

    // 2) High-density code writes on Supervisor turn trigger advisory drift even with openTasks > 0
    const heavyWriteTurn = {
      tools: [
        { name: 'edit_file', summary: 'src/a.mjs' },
        { name: 'edit_file', summary: 'src/b.mjs' },
        { name: 'write_file', summary: 'src/c.mjs' },
        { name: 'replace_file_content', summary: 'src/d.mjs' },
      ],
    };
    const drift1 = team.evaluateSupervisorDrift(project.id, tObj, lead, { turn: heavyWriteTurn, now });
    assert.ok(drift1);
    assert.equal(drift1.kind, 'write_tools');
    assert.equal(drift1.pendingAdvice, true);
    assert.equal(team.snapshotProject(project.id).supervisorDrift?.kind, 'write_tools');

    // 3) Next Supervisor reminder includes 1 non-blocking advisory sentence and consumes pendingAdvice
    await team.deliverSupervisorNotice(project.id, lead, {
      kind: 'watchdog',
      workerName: 'watchdog',
      summary: 'check status',
      fallbackText: '[WATCHDOG] status ping',
    });
    const lastDelivery = delivered.at(-1);
    assert.match(lastDelivery.text, /💡 \[分工建议\]/);
    assert.equal(tObj.supervisorDrift.pendingAdvice, false);

    // 4) 30-minute cooldown suppresses immediate re-trigger
    lead.tasks.set('t-self', {
      id: 't-self',
      kind: 'subagent',
      subagentType: 'self',
      role: 'Heavy Coder',
      status: 'running',
      description: 'Refactor whole engine',
      startedAt: now - 5 * 60 * 1000,
    });
    assert.equal(team.evaluateSupervisorDrift(project.id, tObj, lead, { now: now + 5 * 60 * 1000 }), null, 'Must respect 30m cooldown');

    // 5) After 30m cooldown expires, long-running `self` subagent triggers drift
    const drift2 = team.evaluateSupervisorDrift(project.id, tObj, lead, { now: now + cooldownMs + 1000 });
    assert.ok(drift2);
    assert.equal(drift2.kind, 'self_subagent');
    assert.equal(drift2.count, 2);
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
