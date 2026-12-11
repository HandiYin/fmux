import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Registry } from '../src/registry.mjs';
import { createControlApi } from '../src/router/control-api.mjs';
import {
  buildSupervisorProtocolPrompt,
  buildWorkerTaskEnvelope,
  DELEGATE_FIRST_REMINDER,
  detectSupervisorDriftSignal,
  TeamCoordinator,
} from '../src/team.mjs';
import { startWebServer } from '../src/web.mjs';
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

test('Track A.2 & C-05 cx#2/cx#3: strict credential migration for Workers & Supervisors, fail-closed on same-name/same-cwd reuse', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  const wtDir = path.join(tmp, 'wt-w1');
  fs.mkdirSync(rootCwd, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const { registry, router, projectStore, project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    const lead = makeSession({
      key: '%1',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'session:lead-init',
      conversationId: 'conv-lead-real',
    });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);
    const tObj = team.getTeam(project.id);

    // --- Supervisor identity security (cx#3) ---
    // Positive 1: same live pane key drifts session:lead-init -> agy:conv-lead-real
    lead.logicalId = 'agy:conv-lead-real';
    assert.equal(team.syncSupervisorIdIfDrifted(project.id, tObj, lead, 'agy:conv-lead-real'), true);
    assert.equal(tObj.supervisorId, 'agy:conv-lead-real');

    // Positive 2: restart with new pane key but SAME stable conversationId succeeds
    registry.sessions.delete(lead.key);
    const leadRestarted = makeSession({
      key: '%11',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:conv-lead-real-v2',
      conversationId: 'conv-lead-real',
    });
    registry.sessions.set(leadRestarted.key, leadRestarted);
    assert.equal(team.syncSupervisorIdIfDrifted(project.id, tObj, leadRestarted, 'agy:conv-lead-real-v2'), true);
    assert.equal(tObj.supervisorId, 'agy:conv-lead-real-v2');

    // Negative (cx#3): old Supervisor goes offline; human creates a brand-new session with SAME name + SAME tmux + SAME cwd
    registry.sessions.delete(leadRestarted.key);
    const impostorLead = makeSession({
      key: '%77',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:human-impostor-lead',
      conversationId: 'human-impostor-lead',
    });
    registry.sessions.set(impostorLead.key, impostorLead);
    projectStore.assign(impostorLead, project.id);
    assert.equal(
      team.syncSupervisorIdIfDrifted(project.id, tObj, impostorLead, 'agy:human-impostor-lead'),
      false,
      'Same-name human session must NEVER hijack offline supervisorId',
    );
    assert.equal(tObj.supervisorId, 'agy:conv-lead-real-v2');

    // Restore live supervisor for worker tests
    registry.sessions.set(leadRestarted.key, leadRestarted);

    // --- Worker identity security (cx#2) ---
    // 1) spawnWorker persists verifiable credentials
    const spawned = await team.spawnWorker(project.id, {
      name: 'w-alpha',
      agent: 'agy',
      role: 'Track A Worker',
      cwd: wtDir,
      prompt: 'Execute task',
    });
    const oldSid = sessionProjectIdentity(spawned.session);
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

    // Positive 1: same live session key drifts session:init-* -> agy:conv-alpha
    spawned.session.logicalId = 'agy:conv-alpha';
    spawned.session.conversationId = 'conv-alpha';
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, spawned.session, { projectId: project.id }), true);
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

    // Positive 2: restart reload with new pane key + SAME persisted conversationId migrates & remains retirable
    registry.sessions.delete(spawned.session.key);
    const reloadedSameConv = makeSession({
      key: '%88',
      name: 'w-alpha',
      tmuxSession: 'w-alpha',
      cwd: wtDir,
      logicalId: 'agy:conv-alpha-reloaded',
      conversationId: 'conv-alpha',
    });
    registry.sessions.set(reloadedSameConv.key, reloadedSameConv);
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, reloadedSameConv, { projectId: project.id }), true);
    assert.equal(tObj.members['agy:conv-alpha-reloaded']?.migratedFromSid, 'agy:conv-alpha');
    assert.equal(tObj.members['agy:conv-alpha-reloaded']?.spawnedBy, 'supervisor');

    // Negative (cx#2): human reuses EXACT SAME tmuxSession AND EXACT SAME cwd (different key + different conversationId) -> MUST fail-closed (403, never killed)!
    registry.sessions.delete(reloadedSameConv.key);
    const humanSameNameSameCwd = makeSession({
      key: '%99',
      name: 'w-alpha',
      tmuxSession: 'w-alpha',
      cwd: wtDir, // SAME worktree/cwd as the old worker!
      logicalId: 'agy:human-conv-reuse',
      conversationId: 'human-conv-reuse',
    });
    registry.sessions.set(humanSameNameSameCwd.key, humanSameNameSameCwd);
    projectStore.assign(humanSameNameSameCwd, project.id);
    assert.equal(
      team.syncMemberIdentityIfDrifted(tObj, humanSameNameSameCwd, { projectId: project.id }),
      false,
      'Must NOT migrate spawnedBy:supervisor across different sessionKey by tmuxSession+cwd alone',
    );
    await assert.rejects(
      () => team.retireWorker(project.id, 'w-alpha'),
      (err) => err.status === 403,
      'retireWorker must fail-closed (403) on human session reusing same tmux name + same cwd',
    );
    team.sweepPendingRetires({ now: Date.now() + 30 * 60 * 1000 });
    assert.equal(killed.some((k) => k.key === '%99'), false, 'sweepPendingRetires must never kill human session');

    // Negative: humanTakeover: true is preserved across legitimate spawnSessionKey drift and blocks retirement (409)
    const tkWorker = await team.spawnWorker(project.id, { name: 'w-tk', agent: 'agy', cwd: rootCwd });
    const tkOldSid = sessionProjectIdentity(tkWorker.session);
    tObj.members[tkOldSid].humanTakeover = true;
    tObj.members[tkOldSid].humanTakeoverAt = Date.now();
    tkWorker.session.logicalId = 'agy:w-tk-drifted';
    tkWorker.session.conversationId = 'w-tk-drifted';
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, tkWorker.session, { projectId: project.id }), true);
    assert.equal(tObj.members['agy:w-tk-drifted'].humanTakeover, true, 'humanTakeover must be preserved on migration');
    await assert.rejects(
      () => team.retireWorker(project.id, 'w-tk'),
      (err) => err.status === 409,
    );

    // Positive: legitimate drifted worker (without humanTakeover) CAN be retired cleanly
    const retWorker = await team.spawnWorker(project.id, { name: 'w-retire-ok', agent: 'agy', cwd: rootCwd });
    retWorker.session.logicalId = 'agy:w-retire-drifted';
    retWorker.session.conversationId = 'w-retire-drifted';
    const retRes = await team.retireWorker(project.id, 'w-retire-ok');
    assert.equal(retRes.ok, true);
    assert.equal(killed.some((k) => k.key === retWorker.session.key), true);

    // Fail-closed on load(): legacy record with unknown spawnedBy defaults to 'user'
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
    assert.equal(team.getTeam(project.id).supervisorId, 'agy:lead-v2-bound');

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
    assert.equal(team.getTeam(project.id).supervisorId, 'agy:lead-v3-bound');
    const actMsg = delivered.find((d) => d.key === liveNew3.key && d.text.includes('[HANDOFF COMPLETE'));
    assert.ok(actMsg);
    assert.match(actMsg.text, /\[DELEGATE-FIRST\]/);
  } finally {
    handoff.close();
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 P0-2 E2E: real Registry -> TeamCoordinator drift detection, flash exemption, and auto-clear on delegation & TTL', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const registry = new Registry({ intervalMs: 60_000 });
  const lead = makeSession({
    key: '%1',
    name: 'real-lead',
    tmuxSession: 'real-lead',
    cwd: rootCwd,
    logicalId: 'agy:real-lead',
    conversationId: 'real-lead',
    tasks: new Map(),
    turn: null,
  });
  const idleWorker = makeSession({
    key: '%2',
    name: 'real-w1',
    tmuxSession: 'real-w1',
    cwd: rootCwd,
    logicalId: 'agy:real-w1',
    conversationId: 'real-w1',
    tasks: new Map(),
  });
  registry.sessions.set(lead.key, lead);
  registry.sessions.set(idleWorker.key, idleWorker);

  const delivered = [];
  const router = {
    cfg: { web: { supervisorDriftCooldownMs: 30 * 60 * 1000, supervisorDriftSelfMinMs: 2 * 60 * 1000 } },
    registry,
    tmux: { capture: async () => '', killSession: async () => {} },
    deliver: async (s, text) => {
      delivered.push({ key: s.key, text });
      return { ok: true };
    },
    api: {
      new: async ({ name, agent = 'agy', cwd = rootCwd }) => {
        const s = makeSession({ key: '%3', name, tmuxSession: name, kind: agent, cwd, logicalId: `session:${name}` });
        registry.sessions.set(s.key, s);
        return s;
      },
    },
  };
  const projectStore = createProjectStore(tmp);
  const project = projectStore.add({ name: 'e2e-drift', rootCwd });
  projectStore.assign(lead, project.id);
  projectStore.assign(idleWorker, project.id);

  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir: tmp,
    deliverToSession: router.deliver,
    wakeupDebounceMs: 10,
  });
  team.wire();

  try {
    await team.setSupervisor(project.id, lead.key);
    team.addTask(project.id, { title: 'Open task proving openTasks independence' });
    const tObj = team.getTeam(project.id);

    // 1) Real Registry transcript events: 4 write tool calls -> turn.tools stays integer 4 AND turn.toolCalls has 4 entries!
    registry.applyTranscriptEvents(lead, [
      { type: 'user', text: 'Fix bug directly' },
      { type: 'tool', name: 'edit_file', summary: 'src/a.mjs' },
      { type: 'tool', name: 'edit_file', summary: 'src/b.mjs' },
      { type: 'tool', name: 'write_file', summary: 'src/c.mjs' },
      { type: 'tool', name: 'replace_file_content', summary: 'src/d.mjs' },
      { type: 'text', text: 'Done editing 4 files' },
      { type: 'turn_end' },
    ]);
    assert.equal(lead.turn.tools, 4, 'Registry s.turn.tools must remain an integer counter for backward compatibility');
    assert.equal(Array.isArray(lead.turn.toolCalls), true);
    assert.equal(lead.turn.toolCalls.length, 4);

    // Emit real turn_end from Registry -> TeamCoordinator detects write_tools drift!
    registry.emit('turn_end', lead, lead.turn);
    assert.equal(tObj.supervisorDrift?.active, true);
    assert.equal(tObj.supervisorDrift?.kind, 'write_tools');
    assert.equal(team.snapshotProject(project.id).supervisorDrift?.active, true);
    assert.equal(team.snapshotProjectSummary(project.id).supervisorDrift?.active, true);

    // 2) Normal Supervisor delegation via assignTask immediately clears supervisorDrift.active -> false!
    await team.assignTask({ projectId: project.id, workerRef: 'real-w1', instruction: 'Take over implementation' });
    assert.equal(tObj.supervisorDrift.active, false, 'assignTask must immediately clear supervisorDrift.active');
    assert.equal(tObj.supervisorDrift.clearReason, 'assign_task');

    // 3) Real Registry subagent task_start with subagentModel='flash' & subagentType='research' -> EXEMPTED!
    const now = Date.now();
    registry.applyTranscriptEvents(lead, [
      {
        type: 'task_start',
        taskId: 'sa-flash-1',
        kind: 'subagent',
        subagentType: 'self',
        subagentRole: 'Flash Helper',
        subagentModel: 'flash',
        description: 'Quick flash helper',
        startedAt: now - 10 * 60 * 1000,
      },
      {
        type: 'task_start',
        taskId: 'sa-res-1',
        kind: 'subagent',
        subagentType: 'research',
        subagentRole: 'Codebase Researcher',
        subagentModel: 'inherit',
        description: 'Survey files',
        startedAt: now - 10 * 60 * 1000,
      },
    ]);
    assert.equal(detectSupervisorDriftSignal({ session: lead, now }).signal, null, 'flash & research subagents must be exempted');

    // 4) Non-flash long-running self subagent triggers drift after cooldown, then auto-clears on TTL expiry & spawnWorker
    registry.applyTranscriptEvents(lead, [
      {
        type: 'task_start',
        taskId: 'sa-heavy-1',
        kind: 'subagent',
        subagentType: 'self',
        subagentRole: 'Heavy Coder',
        subagentModel: 'inherit',
        description: 'Rewrite module',
        startedAt: now - 5 * 60 * 1000,
      },
    ]);
    const afterCooldown = now + 31 * 60 * 1000;
    const d2 = team.evaluateSupervisorDrift(project.id, tObj, lead, { now: afterCooldown });
    assert.ok(d2);
    assert.equal(d2.active, true);
    assert.equal(d2.kind, 'self_subagent');

    // spawnWorker clears active immediately
    await team.spawnWorker(project.id, { name: 'real-w2', agent: 'agy', cwd: rootCwd });
    assert.equal(tObj.supervisorDrift.active, false, 'spawnWorker must immediately clear supervisorDrift.active');
    assert.equal(tObj.supervisorDrift.clearReason, 'spawn_worker');

    // TTL auto-clear: simulate active drift whose cooldownUntil has passed
    tObj.supervisorDrift.active = true;
    tObj.supervisorDrift.cooldownUntil = Date.now() - 1000;
    const snapExpired = team.snapshotProject(project.id);
    assert.equal(snapExpired.supervisorDrift.active, false, 'Expired supervisorDrift must auto-clear active=false');
    assert.equal(snapExpired.supervisorDrift.clearReason, 'ttl_expired');
  } finally {
    team.close();
    registry.stop?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 P0-3 E2E: Registry -> control-api -> web /api/state preserves activeSubagentCount, activeSubagents & task subagent metadata without truncation', async () => {
  const tmp = mkTempDir();
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const registry = new Registry({ intervalMs: 60_000 });
  const lead = makeSession({
    key: '%1',
    name: 'obs-lead',
    tmuxSession: 'obs-lead',
    cwd: rootCwd,
    logicalId: 'agy:obs-lead',
    conversationId: 'obs-lead',
    status: 'background',
    tasks: new Map(),
  });
  registry.sessions.set(lead.key, lead);

  const now = Date.now();
  // Seed 12 finished command tasks + 2 running subagents to prove running subagents are NEVER truncated by slice(0, 10)
  const evs = [];
  for (let i = 1; i <= 12; i++) {
    evs.push({ type: 'task_start', taskId: `cmd-${i}`, kind: 'command', description: `cmd ${i}`, startedAt: now - 60_000 - i * 1000 });
    evs.push({ type: 'task_end', taskId: `cmd-${i}`, status: 'done', endedAt: now - 30_000 - i * 1000 });
  }
  evs.push({
    type: 'task_start',
    taskId: 'sub-1',
    kind: 'subagent',
    subagentType: 'research',
    subagentRole: 'Codebase Researcher',
    subagentModel: 'flash',
    description: 'Inspect routing',
    startedAt: now - 15_000,
  });
  evs.push({
    type: 'task_start',
    taskId: 'sub-2',
    kind: 'subagent',
    subagentType: 'self',
    subagentRole: 'Parallel Implementer',
    subagentModel: 'inherit',
    description: 'Build module',
    startedAt: now - 10_000,
  });
  registry.applyTranscriptEvents(lead, evs);

  const router = {
    registry,
    startedAt: Date.now(),
    store: { get: () => null, set: () => {} },
    live: new Map(),
    localActive: () => false,
    tmux: { capture: async () => '', killSession: async () => {}, sendKeys: async () => {} },
    attachedKey: () => null,
    deliver: async () => ({ ok: true }),
    status: () => ({ ok: true, sessions: registry.list().length }),
    channels: [],
    cfg: {
      stateDir: tmp,
      agents: { agy: { command: 'agy' } },
      web: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: 'obs-tok',
        quotaProbe: false,
        teamModelSyncDelayMs: -1,
        teamWatchdogIntervalMs: -1,
      },
      highlight: { enabled: false },
    },
  };
  router.api = createControlApi(router);

  const web = await startWebServer({ router, cfg: router.cfg });
  try {
    // 1) Verify control-api summary directly
    const apiList = await router.api.ls();
    const apiLead = apiList.find((s) => s.key === '%1');
    assert.ok(apiLead);
    assert.equal(apiLead.activeSubagentCount, 2);
    assert.equal(apiLead.activeSubagents.length, 2);
    assert.equal(apiLead.activeSubagents[0].typeName, 'research');
    assert.equal(apiLead.activeSubagents[0].role, 'Codebase Researcher');
    assert.equal(apiLead.activeSubagents[0].model, 'flash');
    const apiSubTask = apiLead.tasks.find((t) => t.id === 'sub-2');
    assert.ok(apiSubTask, 'Running subagent task must not be truncated by finished tasks');
    assert.equal(apiSubTask.subagentType, 'self');
    assert.equal(apiSubTask.subagentRole, 'Parallel Implementer');
    assert.equal(apiSubTask.subagentModel, 'inherit');

    // 2) Verify HTTP GET /api/state end-to-end
    const resp = await fetch(`http://127.0.0.1:${web.port}/api/state`, {
      headers: { Authorization: 'Bearer obs-tok' },
    });
    assert.equal(resp.status, 200);
    const state = await resp.json();
    const webLead = state.sessions.find((s) => s.key === '%1');
    assert.ok(webLead);
    assert.equal(webLead.activeSubagentCount, 2);
    assert.equal(webLead.activeSubagents.length, 2);
    assert.equal(webLead.activeSubagents[0].typeName, 'research');
    assert.equal(webLead.activeSubagents[1].typeName, 'self');
    assert.equal(webLead.activeSubagents[1].role, 'Parallel Implementer');
    assert.equal(webLead.activeSubagents[1].model, 'inherit');
    const webSubTask1 = webLead.tasks.find((t) => t.id === 'sub-1');
    const webSubTask2 = webLead.tasks.find((t) => t.id === 'sub-2');
    assert.ok(webSubTask1 && webSubTask2, 'Both running subagent tasks must appear in /api/state');
    assert.equal(webSubTask1.subagentType, 'research');
    assert.equal(webSubTask1.subagentRole, 'Codebase Researcher');
    assert.equal(webSubTask1.subagentModel, 'flash');
    assert.equal(webSubTask2.subagentType, 'self');
    assert.equal(webSubTask2.subagentRole, 'Parallel Implementer');
    assert.equal(webSubTask2.subagentModel, 'inherit');
  } finally {
    await web.close();
    registry.stop?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
