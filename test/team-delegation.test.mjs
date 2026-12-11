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

test('C-05 R2 P1-1: paneInstanceId distinguishes tmux pane lifecycle, blocks bare paneId reuse while preserving same-instance drift & conversationId recovery', async () => {
  const tmp = mkTempDir('fmux-p1-1-');
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { registry, projectStore, project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    // 1) Supervisor: bare paneId reuse across different paneInstanceId MUST NOT hijack supervisorId
    const lead = makeSession({
      key: '%3',
      paneInstanceId: '%3:1700000100:1001',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'session:lead-init',
      conversationId: 'conv-lead-1',
    });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);
    const tObj = team.getTeam(project.id);
    assert.equal(tObj.members['session:lead-init'].spawnPaneInstanceId, '%3:1700000100:1001');

    // Same pane instance drifts session:lead-init -> agy:conv-lead-1 (allowed)
    lead.logicalId = 'agy:conv-lead-1';
    assert.equal(team.syncSupervisorIdIfDrifted(project.id, tObj, lead, 'agy:conv-lead-1'), true);
    assert.equal(tObj.supervisorId, 'agy:conv-lead-1');
    assert.equal(tObj.members['agy:conv-lead-1'].spawnPaneInstanceId, '%3:1700000100:1001');

    // Old tmux pane %3 dies and a NEW tmux pane reuses bare paneId '%3' with a different paneInstanceId
    registry.sessions.delete('%3');
    const reusedPaneLead = makeSession({
      key: '%3',
      paneInstanceId: '%3:1700000999:2002',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:new-human-conv',
      conversationId: 'new-human-conv',
    });
    registry.sessions.set(reusedPaneLead.key, reusedPaneLead);
    projectStore.assign(reusedPaneLead, project.id);
    assert.equal(
      team.syncSupervisorIdIfDrifted(project.id, tObj, reusedPaneLead, 'agy:new-human-conv'),
      false,
      'Reused bare paneId %3 with a different paneInstanceId must NEVER hijack supervisorId',
    );
    assert.equal(tObj.supervisorId, 'agy:conv-lead-1');

    // Genuine conversationId recovery on a new pane instance STILL succeeds
    registry.sessions.delete('%3');
    const recoveredLead = makeSession({
      key: '%3',
      paneInstanceId: '%3:1700001000:3003',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:conv-lead-1-resumed',
      conversationId: 'conv-lead-1',
    });
    registry.sessions.set(recoveredLead.key, recoveredLead);
    assert.equal(team.syncSupervisorIdIfDrifted(project.id, tObj, recoveredLead, 'agy:conv-lead-1-resumed'), true);
    assert.equal(tObj.supervisorId, 'agy:conv-lead-1-resumed');
    assert.equal(tObj.members['agy:conv-lead-1-resumed'].spawnPaneInstanceId, '%3:1700001000:3003');

    // 2) Worker: bare paneId reuse across different paneInstanceId MUST NOT inherit retirable supervisor worker identity
    const spawned = await team.spawnWorker(project.id, { name: 'w-life', agent: 'agy', cwd: rootCwd });
    const workerKey = spawned.session.key;
    const initSid = sessionProjectIdentity(spawned.session);
    const origInstanceId = tObj.members[initSid].spawnPaneInstanceId;
    assert.ok(origInstanceId, 'spawnWorker must persist spawnPaneInstanceId');

    // Same pane instance first-time binding (session:init-* -> agy:w-life-1) succeeds
    spawned.session.logicalId = 'agy:w-life-1';
    spawned.session.conversationId = 'w-life-1';
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, spawned.session, { projectId: project.id }), true);
    assert.equal(tObj.members['agy:w-life-1'].spawnPaneInstanceId, origInstanceId);

    // Replace pane with SAME bare paneId (workerKey) but DIFFERENT paneInstanceId & different conversationId
    registry.sessions.delete(workerKey);
    const impostorSamePane = makeSession({
      key: workerKey,
      paneInstanceId: `${workerKey}:1700009999:9999`,
      name: 'w-life',
      tmuxSession: 'w-life',
      cwd: rootCwd,
      logicalId: 'agy:human-on-reused-pane',
      conversationId: 'human-on-reused-pane',
    });
    registry.sessions.set(workerKey, impostorSamePane);
    projectStore.assign(impostorSamePane, project.id);
    assert.equal(
      team.syncMemberIdentityIfDrifted(tObj, impostorSamePane, { projectId: project.id }),
      false,
      'Reused bare paneId with different paneInstanceId must NOT inherit supervisor worker identity',
    );
    await assert.rejects(
      () => team.retireWorker(project.id, workerKey),
      (err) => err.status === 403,
      'retireWorker must fail-closed (403) on new pane instance reusing bare paneId',
    );
    assert.equal(killed.some((k) => k.key === workerKey), false);

    // Real conversationId restart recovery on a new pane instance STILL migrates & can be retired
    registry.sessions.delete(workerKey);
    const recoveredWorker = makeSession({
      key: '%55',
      paneInstanceId: '%55:1700010000:5500',
      name: 'w-life',
      tmuxSession: 'w-life',
      cwd: rootCwd,
      logicalId: 'agy:w-life-1-resumed',
      conversationId: 'w-life-1',
    });
    registry.sessions.set(recoveredWorker.key, recoveredWorker);
    assert.equal(team.syncMemberIdentityIfDrifted(tObj, recoveredWorker, { projectId: project.id }), true);
    assert.equal(tObj.members['agy:w-life-1-resumed'].spawnPaneInstanceId, '%55:1700010000:5500');
    const ret = await team.retireWorker(project.id, '%55');
    assert.equal(ret.ok, true);
    assert.equal(killed.some((k) => k.key === '%55'), true);

    // 3) Registry.pollOnce detects replaced paneInstanceId on same paneId and emits removed + added
    let pollStep = 0;
    const mockTmux = {
      listPanes: async () => [{
        sessionName: 's-reused',
        windowIndex: 0,
        windowName: 'shell',
        paneIndex: 0,
        paneId: '%3',
        panePid: pollStep === 0 ? 1111 : 2222,
        sessionCreated: pollStep === 0 ? 1700000100 : 1700000200,
        paneInstanceId: pollStep === 0 ? '%3:1700000100:1111' : '%3:1700000200:2222',
        command: 'bash',
        cwd: rootCwd,
        title: '',
        tty: '/dev/pts/3',
        clients: 0,
        activityAt: 1000,
        inMode: false,
        single: true,
        logicalId: null,
      }],
      lastClientActivity: async () => 0,
      capture: async () => '',
    };
    const mockProbe = { snapshot: async () => ({}), findAgent: async () => null };
    const reg = new Registry({ tmux: mockTmux, probe: mockProbe, intervalMs: 60_000 });
    const events = [];
    reg.on('added', (s) => events.push(['added', s.paneInstanceId]));
    reg.on('removed', (s) => events.push(['removed', s.paneInstanceId]));
    await reg.pollOnce();
    assert.equal(reg.sessions.get('%3').paneInstanceId, '%3:1700000100:1111');
    pollStep = 1;
    await reg.pollOnce();
    assert.equal(reg.sessions.get('%3').paneInstanceId, '%3:1700000200:2222');
    assert.deepEqual(events, [
      ['added', '%3:1700000100:1111'],
      ['removed', '%3:1700000100:1111'],
      ['added', '%3:1700000200:2222'],
    ]);
    reg.stop?.();
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 R2 P1-2: syncMemberIdentityIfDrifted preserves existing target humanTakeover & cancels/forbids auto-retire timer rescheduling', async () => {
  const tmp = mkTempDir('fmux-p1-2-');
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    const { team: tObj } = team.ensureTeam(project.id);
    const spawned = await team.spawnWorker(project.id, { name: 'w-tk-target', agent: 'agy', cwd: rootCwd });
    const oldSid = sessionProjectIdentity(spawned.session);
    assert.equal(tObj.members[oldSid].humanTakeover, false);

    // Arm an imminent auto-retire timer on oldSid
    const oldTimerKey = team.retireTimerKey(project.id, oldSid);
    let oldTimerFired = false;
    const armed = setTimeout(() => { oldTimerFired = true; }, 40);
    armed.unref?.();
    team.retireTimers.set(oldTimerKey, { timer: armed, reason: 'auto-retire-before-takeover', dueAt: Date.now() + 40 });

    // Target newSid ALREADY has humanTakeover: true + humanTakeoverAt
    const takeoverAt = 1700000555666;
    spawned.session.logicalId = 'agy:w-tk-target-conv';
    spawned.session.conversationId = 'w-tk-target-conv';
    tObj.members['agy:w-tk-target-conv'] = {
      id: 'agy:w-tk-target-conv',
      name: 'w-tk-target',
      spawnedBy: 'user',
      humanTakeover: true,
      humanTakeoverAt: takeoverAt,
      retired: false,
    };

    assert.equal(team.syncMemberIdentityIfDrifted(tObj, spawned.session, { projectId: project.id }), true);
    const migrated = tObj.members['agy:w-tk-target-conv'];
    assert.ok(migrated);
    assert.equal(migrated.humanTakeover, true, 'existing target humanTakeover: true must be preserved');
    assert.equal(migrated.humanTakeoverAt, takeoverAt, 'existing target humanTakeoverAt must be preserved');
    assert.equal(team.retireTimers.has(oldTimerKey), false, 'old retire timer must be cancelled');
    assert.equal(
      team.retireTimers.has(team.retireTimerKey(project.id, 'agy:w-tk-target-conv')),
      false,
      'must NOT reschedule auto-retire timer when target has humanTakeover',
    );

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(oldTimerFired, false, 'cancelled timer must never fire');
    assert.equal(killed.length, 0, 'humanTakeover worker must never be auto-killed');
    await assert.rejects(
      () => team.retireWorker(project.id, 'w-tk-target'),
      (err) => err.status === 409,
    );

    // Fail-closed provenance conflict: existing user-owned target with conflicting conversationId must NOT be overwritten
    const spawned2 = await team.spawnWorker(project.id, { name: 'w-conflict', agent: 'agy', cwd: rootCwd });
    const oldSid2 = sessionProjectIdentity(spawned2.session);
    tObj.members[oldSid2].conversationId = 'conv-worker-original';
    spawned2.session.logicalId = 'agy:user-owned-target';
    spawned2.session.conversationId = 'conv-worker-original';
    tObj.members['agy:user-owned-target'] = {
      id: 'agy:user-owned-target',
      name: 'w-conflict',
      spawnedBy: 'user',
      conversationId: 'conv-completely-different-user',
      humanTakeover: true,
      humanTakeoverAt: 1700000777888,
      retired: false,
    };
    assert.equal(
      team.syncMemberIdentityIfDrifted(tObj, spawned2.session, { projectId: project.id }),
      false,
      'Conflicting user-owned target record must fail-closed and never be downgraded to supervisor-owned',
    );
    assert.equal(tObj.members['agy:user-owned-target'].spawnedBy, 'user');
    assert.equal(tObj.members['agy:user-owned-target'].humanTakeover, true);
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 R2 P1-3: retired Reviewer cleanup verifies original instance and never kills same-name human idle shell', async () => {
  const tmp = mkTempDir('fmux-p1-3-');
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { registry, projectStore, project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    const { team: tObj } = team.ensureTeam(project.id);

    // Retired reviewer persisted credentials
    tObj.members['agy:rev-old-1'] = {
      id: 'agy:rev-old-1',
      name: 'proj-rev-c-01',
      spawnedBy: 'supervisor',
      isReviewer: true,
      retired: true,
      conversationId: 'rev-old-1',
      spawnSessionKey: '%41',
      spawnPaneInstanceId: '%41:1700000100:4101',
      spawnTmuxSession: 'proj-rev-c-01',
    };

    // Negative 1: brand-new human idle shell with SAME name (different paneId & paneInstanceId) -> MUST NOT be killed
    const humanShell = makeSession({
      key: '%91',
      paneInstanceId: '%91:1700009999:9101',
      name: 'proj-rev-c-01',
      tmuxSession: 'proj-rev-c-01',
      kind: 'shell',
      status: 'shell',
      cwd: rootCwd,
    });
    registry.sessions.set(humanShell.key, humanShell);
    projectStore.assign(humanShell, project.id);
    team.sweepPendingRetires({ now: Date.now() });
    assert.equal(
      killed.some((k) => k.key === '%91' || k.name === 'proj-rev-c-01'),
      false,
      'sweepPendingRetires must NEVER kill a newly opened same-name human idle shell',
    );

    // Negative 2: brand-new human idle shell reusing the EXACT SAME bare paneId %41 but DIFFERENT paneInstanceId -> MUST NOT be killed
    registry.sessions.delete('%91');
    const humanShellSamePaneId = makeSession({
      key: '%41',
      paneInstanceId: '%41:1700009999:9999',
      name: 'proj-rev-c-01',
      tmuxSession: 'proj-rev-c-01',
      kind: 'shell',
      status: 'shell',
      cwd: rootCwd,
    });
    registry.sessions.set(humanShellSamePaneId.key, humanShellSamePaneId);
    projectStore.assign(humanShellSamePaneId, project.id);
    team.sweepPendingRetires({ now: Date.now() });
    assert.equal(
      killed.some((k) => k.key === '%41'),
      false,
      'sweepPendingRetires must NEVER kill a new shell instance that merely reused bare paneId %41',
    );

    // Positive: original retired Reviewer pane (verified by spawnSessionKey + spawnPaneInstanceId) exited to idle shell -> cleanly killed
    registry.sessions.delete('%41');
    const originalRevShell = makeSession({
      key: '%41',
      paneInstanceId: '%41:1700000100:4101',
      name: 'proj-rev-c-01',
      tmuxSession: 'proj-rev-c-01',
      kind: 'shell',
      status: 'shell',
      cwd: rootCwd,
    });
    registry.sessions.set(originalRevShell.key, originalRevShell);
    projectStore.assign(originalRevShell, project.id);
    team.sweepPendingRetires({ now: Date.now() });
    assert.equal(
      killed.some((k) => k.key === '%41'),
      true,
      'Verified original retired Reviewer orphan idle shell must be cleaned up',
    );
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 R3 P1: acceptance reviewer reuse respects humanTakeover (plan -> accept -> retire)', async () => {
  const tmp = mkTempDir('fmux-c05-r3-takeover-');
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { registry, projectStore, project, team, killed, delivered } = makeHarness({ tmp, rootCwd });
  try {
    const lead = makeSession({
      key: '%1',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:lead-c05-r3',
      conversationId: 'lead-c05-r3',
    });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);
    const tObj = team.getTeam(project.id);

    // --- Negative case: human takes over still-live Plan Reviewer between plan and acceptance ---
    const negPlan = await team.openCouncil(project.id, {
      topic: 'Neg: plan review before takeover',
      brief: 'Plan brief',
      phase: 'plan',
      propositionId: 'P-C05-NEG',
    });
    const negPlanRevSid = negPlan.council.reviewerId;
    const negPlanRevKey = negPlan.council.reviewerKey;
    const negPlanRevName = negPlan.council.reviewerName;
    assert.ok(negPlanRevSid && negPlanRevKey);

    await team.decideCouncil(project.id, negPlan.council.id, { decision: 'approve', note: 'plan approved' });

    // Human takes over the still-live Plan Reviewer before acceptance opens
    const takeoverAt = 1700000123456;
    team.setHumanTakeover(project.id, negPlanRevSid, true);
    tObj.members[negPlanRevSid].humanTakeoverAt = takeoverAt;
    assert.equal(tObj.members[negPlanRevSid].humanTakeover, true);

    const deliveredCountBeforeNegAccept = delivered.length;
    const negAccept = await team.openCouncil(project.id, {
      topic: 'Neg: acceptance review must spawn fresh reviewer',
      brief: 'Acceptance brief',
      phase: 'accept',
      propositionId: 'P-C05-NEG',
    });

    assert.equal(negAccept.council.reusedReviewer, false, 'Must NOT reuse a human-taken-over Plan Reviewer');
    assert.notEqual(negAccept.council.reviewerId, negPlanRevSid, 'Acceptance must use an independent fresh Reviewer');
    assert.notEqual(negAccept.council.reviewerKey, negPlanRevKey);

    const deliveriesDuringNegAccept = delivered.slice(deliveredCountBeforeNegAccept);
    assert.equal(
      deliveriesDuringNegAccept.some((d) => d.key === negPlanRevKey || d.name === negPlanRevName),
      false,
      'Must NOT deliver acceptance review prompt to human-taken-over Plan Reviewer',
    );
    assert.equal(tObj.members[negPlanRevSid].humanTakeover, true, 'humanTakeover must remain true');
    assert.equal(tObj.members[negPlanRevSid].humanTakeoverAt, takeoverAt, 'humanTakeoverAt must remain unchanged');
    assert.equal(tObj.members[negPlanRevSid].retired, false);

    // Close acceptance council and wait past retireGraceMs (25ms) + run sweep
    const negAcceptRevKey = negAccept.council.reviewerKey;
    await team.decideCouncil(project.id, negAccept.council.id, { decision: 'approve', note: 'accept approved' });
    await new Promise((r) => setTimeout(r, 80));
    team.sweepPendingRetires({ now: Date.now() + 60_000 });

    assert.equal(
      killed.some((k) => k.key === negPlanRevKey || k.name === negPlanRevName),
      false,
      'Must NEVER kill human-taken-over Plan Reviewer after council ends',
    );
    assert.equal(registry.sessions.has(negPlanRevKey), true, 'Human-taken-over Plan Reviewer must remain live');
    assert.equal(tObj.members[negPlanRevSid].humanTakeover, true);
    assert.equal(tObj.members[negPlanRevSid].humanTakeoverAt, takeoverAt);
    assert.equal(
      killed.some((k) => k.key === negAcceptRevKey),
      true,
      'Fresh independent Acceptance Reviewer must be auto-retired after council ends',
    );

    // --- Positive case: non-taken-over Plan Reviewer is reused in acceptance and retired afterwards ---
    const posPlan = await team.openCouncil(project.id, {
      topic: 'Pos: plan review without takeover',
      brief: 'Plan brief pos',
      phase: 'plan',
      propositionId: 'P-C05-POS',
    });
    const posPlanRevSid = posPlan.council.reviewerId;
    const posPlanRevKey = posPlan.council.reviewerKey;
    assert.equal(tObj.members[posPlanRevSid].humanTakeover, false);

    await team.decideCouncil(project.id, posPlan.council.id, { decision: 'approve', note: 'plan approved' });

    const deliveredCountBeforePosAccept = delivered.length;
    const posAccept = await team.openCouncil(project.id, {
      topic: 'Pos: acceptance review reuses plan reviewer',
      brief: 'Acceptance brief pos',
      phase: 'accept',
      propositionId: 'P-C05-POS',
    });

    assert.equal(posAccept.council.reusedReviewer, true, 'Non-taken-over Plan Reviewer must be reused');
    assert.equal(posAccept.council.reviewerId, posPlanRevSid);
    assert.equal(posAccept.council.reviewerKey, posPlanRevKey);

    const deliveriesDuringPosAccept = delivered.slice(deliveredCountBeforePosAccept);
    assert.equal(
      deliveriesDuringPosAccept.some((d) => d.key === posPlanRevKey),
      true,
      'Reused Plan Reviewer must receive acceptance review prompt',
    );

    await team.decideCouncil(project.id, posAccept.council.id, { decision: 'approve', note: 'accept approved' });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(
      killed.some((k) => k.key === posPlanRevKey),
      true,
      'Reused non-taken-over Plan Reviewer must be auto-retired after acceptance council ends',
    );
    assert.equal(tObj.members[posPlanRevSid].retired, true);
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-05 R4 P1: async TOCTOU takeover during acceptance reviewer deliver & reviveWorker preserves lock/timestamp and falls back to fresh reviewer', async () => {
  const mkDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const tmp = mkTempDir('fmux-c05-r4-toctou-');
  const rootCwd = path.join(tmp, 'repo');
  fs.mkdirSync(rootCwd, { recursive: true });

  const { registry, router, projectStore, project, team, killed } = makeHarness({ tmp, rootCwd });
  try {
    const lead = makeSession({
      key: '%1',
      name: 'lead',
      tmuxSession: 'lead',
      cwd: rootCwd,
      logicalId: 'agy:lead-c05-r4',
      conversationId: 'lead-c05-r4',
    });
    registry.sessions.set(lead.key, lead);
    projectStore.assign(lead, project.id);
    await team.setSupervisor(project.id, lead.key);
    const tObj = team.getTeam(project.id);

    // --- Path 1: Live reuse — human takes over while awaiting deliver(livePrior, revPrompt) ---
    const livePlan = await team.openCouncil(project.id, {
      topic: 'R4 Path 1: plan review (live reuse TOCTOU)',
      brief: 'Plan brief path 1',
      phase: 'plan',
      propositionId: 'P-C05-R4-LIVE',
    });
    const livePlanRevSid = livePlan.council.reviewerId;
    const livePlanRevKey = livePlan.council.reviewerKey;
    const livePlanRevName = livePlan.council.reviewerName;
    assert.ok(livePlanRevSid && livePlanRevKey);

    await team.decideCouncil(project.id, livePlan.council.id, { decision: 'approve', note: 'plan approved' });

    const deliverEntered = mkDeferred();
    const deliverGate = mkDeferred();
    const origDeliver = team.deliver.bind(team);
    team.deliver = async (sess, text) => {
      if (sess?.key === livePlanRevKey) {
        deliverEntered.resolve();
        await deliverGate.promise;
      }
      return origDeliver(sess, text);
    };

    const liveAcceptPromise = team.openCouncil(project.id, {
      topic: 'R4 Path 1: acceptance review',
      brief: 'Acceptance brief path 1',
      phase: 'accept',
      propositionId: 'P-C05-R4-LIVE',
    });

    await deliverEntered.promise;
    const liveTakeoverAt = 1700000888111;
    await team.setHumanTakeover(project.id, livePlanRevSid, true);
    tObj.members[livePlanRevSid].humanTakeoverAt = liveTakeoverAt;
    deliverGate.resolve();

    const liveAccept = await liveAcceptPromise;
    team.deliver = origDeliver;

    assert.equal(liveAccept.council.reusedReviewer, false, 'Must fall back to fresh Reviewer when taken over during deliver()');
    assert.notEqual(liveAccept.council.reviewerId, livePlanRevSid);
    assert.notEqual(liveAccept.council.reviewerKey, livePlanRevKey);
    assert.equal(tObj.members[livePlanRevSid].humanTakeover, true, 'Original Reviewer humanTakeover must remain true');
    assert.equal(tObj.members[livePlanRevSid].humanTakeoverAt, liveTakeoverAt, 'Original Reviewer humanTakeoverAt must be preserved');
    assert.equal(tObj.members[livePlanRevSid].retired, false);

    const liveAcceptFreshKey = liveAccept.council.reviewerKey;
    await team.decideCouncil(project.id, liveAccept.council.id, { decision: 'approve', note: 'accept approved' });
    await new Promise((r) => setTimeout(r, 80));
    team.sweepPendingRetires({ now: Date.now() + 60_000 });

    assert.equal(
      killed.some((k) => k.key === livePlanRevKey || k.name === livePlanRevName),
      false,
      'Taken-over Plan Reviewer must NEVER be killed after acceptance council closes',
    );
    assert.equal(registry.sessions.has(livePlanRevKey), true, 'Taken-over Plan Reviewer must remain live');
    assert.equal(tObj.members[livePlanRevSid].humanTakeover, true);
    assert.equal(tObj.members[livePlanRevSid].humanTakeoverAt, liveTakeoverAt);
    assert.equal(
      killed.some((k) => k.key === liveAcceptFreshKey),
      true,
      'Independent fresh Acceptance Reviewer must be auto-retired',
    );

    // --- Path 2: Retired restore — human takes over while awaiting reviveWorker() ---
    const retPlan = await team.openCouncil(project.id, {
      topic: 'R4 Path 2: plan review (retired revive TOCTOU)',
      brief: 'Plan brief path 2',
      phase: 'plan',
      propositionId: 'P-C05-R4-RETIRED',
    });
    const retPlanRevSid = retPlan.council.reviewerId;
    const retPlanRevKey = retPlan.council.reviewerKey;
    const retPlanSess = registry.sessions.get(retPlanRevKey);
    retPlanSess.conversationId = 'conv-plan-rev-r4';
    tObj.members[retPlanRevSid].conversationId = 'conv-plan-rev-r4';

    await team.decideCouncil(project.id, retPlan.council.id, { decision: 'approve', note: 'plan approved' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(tObj.members[retPlanRevSid].retired, true, 'Plan Reviewer must be retired before Path 2 revive');
    assert.equal(registry.sessions.has(retPlanRevKey), false);

    const reviveEntered = mkDeferred();
    const reviveGate = mkDeferred();
    let revivedSess = null;
    const origApiNew = router.api.new;
    router.api.new = async (opts) => {
      if (opts?.resume && opts.resume !== 'new') {
        reviveEntered.resolve();
        await reviveGate.promise;
        revivedSess = await origApiNew(opts);
        return revivedSess;
      }
      return origApiNew(opts);
    };

    const retAcceptPromise = team.openCouncil(project.id, {
      topic: 'R4 Path 2: acceptance review',
      brief: 'Acceptance brief path 2',
      phase: 'accept',
      propositionId: 'P-C05-R4-RETIRED',
    });

    await reviveEntered.promise;
    const reviveTakeoverAt = 1700000999222;
    await team.setHumanTakeover(project.id, retPlanRevSid, true);
    tObj.members[retPlanRevSid].humanTakeoverAt = reviveTakeoverAt;
    reviveGate.resolve();

    const retAccept = await retAcceptPromise;
    router.api.new = origApiNew;

    assert.ok(revivedSess, 'reviveWorker must have spawned the resumed session');
    const revivedSid = sessionProjectIdentity(revivedSess);
    assert.equal(retAccept.council.reusedReviewer, false, 'Must fall back to fresh Reviewer when taken over during reviveWorker()');
    assert.notEqual(retAccept.council.reviewerId, revivedSid);
    assert.notEqual(retAccept.council.reviewerId, retPlanRevSid);
    assert.notEqual(retAccept.council.reviewerKey, revivedSess.key);
    assert.equal(tObj.members[revivedSid]?.humanTakeover, true, 'Revived Reviewer humanTakeover must be preserved');
    assert.equal(tObj.members[revivedSid]?.humanTakeoverAt, reviveTakeoverAt, 'Revived Reviewer humanTakeoverAt must be preserved');
    assert.equal(tObj.members[revivedSid]?.retired, false);

    const retAcceptFreshKey = retAccept.council.reviewerKey;
    await team.decideCouncil(project.id, retAccept.council.id, { decision: 'approve', note: 'accept approved' });
    await new Promise((r) => setTimeout(r, 80));
    team.sweepPendingRetires({ now: Date.now() + 60_000 });

    assert.equal(
      killed.some((k) => k.key === revivedSess.key),
      false,
      'Taken-over revived Plan Reviewer must NEVER be killed after acceptance council closes',
    );
    assert.equal(registry.sessions.has(revivedSess.key), true, 'Taken-over revived Plan Reviewer must remain live');
    assert.equal(tObj.members[revivedSid]?.humanTakeover, true);
    assert.equal(tObj.members[revivedSid]?.humanTakeoverAt, reviveTakeoverAt);
    assert.equal(
      killed.some((k) => k.key === retAcceptFreshKey),
      true,
      'Independent fresh Acceptance Reviewer must be auto-retired',
    );
  } finally {
    team.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
