import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFakeFeishu } from '../src/feishu.mjs';
import { ManagedRegistry } from '../src/managed-registry.mjs';
import { Router } from '../src/router.mjs';
import { Store } from '../src/store.mjs';
import { DEFAULT_RETIRE_GRACE_MS, DEFAULT_TAKEOVER_IDLE_EXPIRE_MS, TeamCoordinator } from '../src/team.mjs';
import { SESSION_NAME_RE } from '../src/tmux.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';
import { CHAT, fakeTmux, OWNER, pane } from './helpers.mjs';

function makeHarness(t, { initialPanes = [], letstalkPollute = false, webCfg = null, retireGraceMs = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-retire-iso-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const projDir = path.join(dir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });

  const paneOptions = new Map(); // paneId -> { '@fmux_hub_session_id'?: string, '@fmux_session_id'?: string }
  for (const p of initialPanes) {
    paneOptions.set(p.paneId, {
      '@fmux_hub_session_id': p.hubLogicalId || '',
      '@fmux_session_id': p.legacyLogicalId || p.logicalId || '',
    });
  }

  let seq = 10;
  let letstalkWrites = 0;
  const tmux = fakeTmux(initialPanes.map((p) => ({ ...p, cwd: p.cwd || projDir })));
  tmux.SESSION_NAME_RE = SESSION_NAME_RE;
  tmux.setSessionIdentityCalls = [];

  tmux.listPanes = async () => tmux.panes.map((p) => {
    const opts = paneOptions.get(p.paneId) || {};
    if (letstalkPollute) {
      // Simulate letstalk-provider-tmux overwriting @fmux_session_id with a foreign UUID on every poll.
      opts['@fmux_session_id'] = `session:${randomUUID()}`;
      paneOptions.set(p.paneId, opts);
      letstalkWrites++;
    }
    const hubLogicalId = opts['@fmux_hub_session_id'] || null;
    const legacyLogicalId = opts['@fmux_session_id'] || null;
    return {
      ...p,
      hubLogicalId,
      legacyLogicalId,
      logicalId: hubLogicalId || legacyLogicalId || null,
    };
  });

  tmux.setSessionIdentity = async (paneId, logicalId) => {
    tmux.setSessionIdentityCalls.push({ paneId, logicalId });
    const opts = paneOptions.get(paneId) || {};
    // fmux writes ONLY to @fmux_hub_session_id, never touching @fmux_session_id.
    opts['@fmux_hub_session_id'] = logicalId;
    paneOptions.set(paneId, opts);
  };

  tmux.newSession = async (spec) => {
    tmux.created.push(spec);
    const paneId = `%${++seq}`;
    const opts = { '@fmux_hub_session_id': spec.logicalId || '', '@fmux_session_id': '' };
    paneOptions.set(paneId, opts);
    tmux.panes.push(pane({
      paneId,
      sessionName: spec.name,
      cwd: spec.cwd || projDir,
      clients: 0,
      command: 'claude',
    }));
  };

  tmux.killSession = async (name) => {
    tmux.killed.push(name);
    tmux.panes = tmux.panes.filter((p) => p.sessionName !== name);
  };

  const cfg = {
    stateDir,
    poll: { intervalMs: 2000 },
    tmux: { hide: [] },
    lifecycle: { enabled: false, idleMinutes: 60, restoreTimeoutMs: 1000 },
    agents: {
      claude: { flags: '-d', command: 'claude {flags} -n {name}', continue: 'claude {flags} -c', resume: 'claude {flags} -r {id}' },
      codex: { flags: '--yolo', command: 'codex {flags}', continue: 'codex {flags} resume --last', resume: 'codex {flags} resume {id}' },
      agy: { flags: '', command: 'agy', continue: 'agy -c', resume: 'agy -r {id}' },
      shell: { flags: '', command: '' },
    },
    owner: { openId: OWNER, chatId: CHAT },
    notify: { enabled: false, quietIfLocalActiveSec: 180, minWorkSec: 20 },
    ...(webCfg ? { web: webCfg } : {}),
  };

  const probe = {
    snapshot: () => ({ procs: new Map(), children: new Map() }),
    findAgent: () => ({ kind: 'agy', pid: 300 }),
    readClaudeMeta: () => null,
    locateTranscript: () => null,
  };

  const store = new Store(path.join(stateDir, 'state.json'));
  const registry = new ManagedRegistry({ cfg, store, tmux, probe });
  const feishu = createFakeFeishu();
  const projectStore = createProjectStore(stateDir);
  const router = new Router({ feishu, registry, store, cfg, tmux: registry.transport });
  router.projectStore = projectStore;

  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir,
    broadcast: () => {},
    ...(retireGraceMs !== null ? { retireGraceMs } : {}),
  });
  router.team = team;

  t.after(() => {
    team.destroy?.();
    clearTimeout(router.nudgeTimer);
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    projDir,
    tmux,
    paneOptions,
    registry,
    router,
    projectStore,
    team,
    getLetstalkWrites: () => letstalkWrites,
  };
}

test('T-13.1: @fmux_hub_session_id isolates fmux from external @fmux_session_id pollution and allows retireWorker + killSession', async (t) => {
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    letstalkPollute: true,
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  assert.ok(lead, 'lead session should be discovered');

  const proj = h.projectStore.add({ name: 'IsoProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  // Spawn a temporary worker while letstalk is aggressively mutating @fmux_session_id on every listPanes().
  const spawned = await h.team.spawnWorker(proj.id, {
    name: 'temp-worker-1',
    agent: 'agy',
    role: 'temp',
    prompt: 'do quick task',
    injectContext: false,
  });
  assert.ok(spawned.session, 'worker session should be created');
  assert.match(h.tmux.created.at(-1).logicalId || '', /^session:[0-9a-f-]{36}$/i, 'newSession must receive pre-assigned logicalId');

  const workerKey = spawned.session.key;
  const workerPaneId = spawned.session.paneId;
  const initialIdentity = sessionProjectIdentity(spawned.session);
  assert.equal(initialIdentity, workerKey);

  // Poll several times while letstalk keeps writing random foreign UUIDs to @fmux_session_id.
  for (let i = 0; i < 4; i++) {
    await h.registry.poll();
    const liveWorker = h.registry.sessions.get(workerKey);
    assert.ok(liveWorker, `worker should remain at key ${workerKey} on poll ${i + 1}`);
    assert.equal(liveWorker.key, workerKey);
    assert.equal(liveWorker.logicalId, workerKey, 'raw letstalk logicalId must not leak onto session.logicalId');
    assert.equal(sessionProjectIdentity(liveWorker), initialIdentity, 'sessionProjectIdentity must not drift');
    const opts = h.paneOptions.get(workerPaneId);
    assert.equal(opts['@fmux_hub_session_id'], workerKey);
    assert.notEqual(opts['@fmux_session_id'], workerKey, 'letstalk mutated @fmux_session_id to a foreign UUID');
  }
  assert.ok(h.getLetstalkWrites() >= 4, 'external letstalk pollution should have occurred');

  // Retire the worker: must succeed cleanly without "终端身份已改变".
  const retired = await h.team.retireWorker(proj.id, 'temp-worker-1', { reason: 'done', force: true });
  assert.equal(retired.ok, true);
  assert.equal(h.registry.sessions.has(workerKey), false, 'worker should be removed from managed registry');
  assert.ok(h.tmux.killed.includes('temp-worker-1'), 'tmux.killSession should have been called for worker');
});

test('T-13.2: killSession cleans up cleanly when target tmux pane already exited naturally, while still guarding foreign same-name pane', async (t) => {
  // Case A: Pane exits naturally BEFORE killSession (caught during pre-kill liveRegistry.poll()).
  const h1 = makeHarness(t, {
    initialPanes: [pane({ paneId: '%2', sessionName: 'exited-worker', clients: 0 })],
  });
  await h1.registry.poll();
  const s1 = h1.registry.list().find((s) => s.tmuxSession === 'exited-worker');
  assert.ok(s1);
  // Simulate natural exit in tmux before killSession runs.
  h1.tmux.panes = [];
  await assert.doesNotReject(
    () => h1.registry.transport.killSession('exited-worker', { key: s1.key }),
    'killSession must not throw when pane already exited before poll',
  );
  assert.equal(h1.registry.sessions.has(s1.key), false);
  assert.deepEqual(h1.tmux.killed, [], 'should not invoke tmux.killSession when tmux pane is already gone');

  // Case B: Pane disappears right between liveRegistry.poll() and tmux.listPanes().
  const h2 = makeHarness(t, {
    initialPanes: [pane({ paneId: '%3', sessionName: 'race-worker', clients: 0 })],
  });
  await h2.registry.poll();
  const s2 = h2.registry.list().find((s) => s.tmuxSession === 'race-worker');
  assert.ok(s2);
  let removedEvents = 0;
  h2.registry.on('removed', (rem) => { if (rem.key === s2.key) removedEvents++; });
  const origListPanes = h2.tmux.listPanes;
  let calls = 0;
  h2.tmux.listPanes = async () => {
    calls++;
    // First call is inside liveRegistry.poll() -> pane still present.
    // Second call is inside killSession -> pane has just exited naturally!
    if (calls >= 2) return [];
    return origListPanes();
  };
  await assert.doesNotReject(
    () => h2.registry.transport.killSession('race-worker', { key: s2.key }),
    'killSession must clean up stale in-memory state instead of throwing identity changed',
  );
  assert.equal(h2.registry.sessions.has(s2.key), false);
  assert.equal(h2.registry.rawKeys.has('%3'), false);
  assert.equal(removedEvents, 1);
  assert.deepEqual(h2.tmux.killed, []);

  // Case C: A different pane with a foreign @fmux_hub_session_id took the same sessionName -> still rejected!
  const h3 = makeHarness(t, {
    initialPanes: [pane({ paneId: '%4', sessionName: 'reused-name', clients: 0 })],
  });
  await h3.registry.poll();
  const s3 = h3.registry.list().find((s) => s.tmuxSession === 'reused-name');
  assert.ok(s3);
  h3.paneOptions.set('%4', {
    '@fmux_hub_session_id': `session:${randomUUID()}`,
    '@fmux_session_id': '',
  });
  await assert.rejects(
    () => h3.registry.transport.killSession('reused-name', { key: s3.key }),
    /终端身份已改变/,
  );
  assert.deepEqual(h3.tmux.killed, []);
});

test('T-13.3: control-api send from Lead/Agent does not trigger humanTakeover or cancel auto-retire, while human send still does', async (t) => {
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'SendProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const spawned = await h.team.spawnWorker(proj.id, {
    name: 'temp-worker-2',
    agent: 'agy',
    role: 'temp',
    prompt: 'initial work',
    injectContext: false,
  });
  const worker = spawned.session;
  const workerSid = sessionProjectIdentity(worker);
  const team = h.team.getTeam(proj.id);
  assert.ok(team.members[workerSid], 'worker should be registered in team.members');

  // Schedule auto-retire on the temporary worker (as happens when its task finishes).
  const timerKey = h.team.retireTimerKey(proj.id, workerSid);
  const timer = setTimeout(() => {}, 60000);
  t.after(() => clearTimeout(timer));
  h.team.retireTimers.set(timerKey, { timer, reason: 'done' });
  team.members[workerSid].retirePending = true;
  team.members[workerSid].humanTakeover = false;
  assert.equal(h.team.retireTimers.has(timerKey), true, 'auto-retire timer should be scheduled');

  // 1) Lead calls control-api `send` with `_callerPane` (resolves scope.callerSession = lead).
  await h.router.api.send({
    ref: 'temp-worker-2',
    text: 'Lead follow-up instruction',
    _callerPane: lead.paneId,
  });
  assert.equal(team.members[workerSid].humanTakeover, false, 'Agent/Lead send must NOT set humanTakeover=true');
  assert.equal(h.team.retireTimers.has(timerKey), true, 'Agent/Lead send must NOT cancel auto-retire timer');
  assert.equal(team.members[workerSid].retirePending, true, 'Agent/Lead send must NOT clear retirePending');

  // 2) Human (no _callerPane) calls control-api `send` -> must trigger humanTakeover=true and cancel auto-retire.
  await h.router.api.send({
    ref: 'temp-worker-2',
    text: 'Human taking over directly',
  });
  assert.equal(team.members[workerSid].humanTakeover, true, 'Human send must set humanTakeover=true');
  assert.equal(h.team.retireTimers.has(timerKey), false, 'Human send must cancel auto-retire timer');
  assert.equal(team.members[workerSid].retirePending, false, 'Human send must clear retirePending');
});

test('T-16: retireIdleWorkers retires idle temporary workers (including humanTakeover when includeTakeover=true) while strictly preserving working, open-task, supervisor, and human sessions', async (t) => {
  const h = makeHarness(t, {
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 }),
      pane({ paneId: '%2', sessionName: 'human-sess', clients: 0 }),
    ],
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const humanSess = h.registry.list().find((s) => s.tmuxSession === 'human-sess');
  assert.ok(lead && humanSess);

  const proj = h.projectStore.add({ name: 'RetireIdleProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.projectStore.assign(humanSess, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  // Spawn 4 temporary workers by supervisor (pass empty prompt for idle workers so no open task is created)
  const wIdle = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-idle',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const wTakeover = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-takeover',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const wWorking = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-working',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const wOpenTask = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-open-task',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;

  const team = h.team.getTeam(proj.id);
  const sidTakeover = sessionProjectIdentity(wTakeover);
  team.members[sidTakeover].humanTakeover = true;
  team.members[sidTakeover].humanTakeoverAt = Date.now();

  // Ensure idle workers are idle, and mark wWorking as busy (with active TUI screen so registry.poll() keeps it working)
  h.registry.sessions.get(wIdle.key).status = 'idle';
  h.registry.sessions.get(wTakeover.key).status = 'idle';
  h.tmux.screens.set(wWorking.paneId, '⠋ Thinking... (esc to cancel)');
  h.registry.sessions.get(wWorking.key).status = 'working';
  h.registry.sessions.get(wOpenTask.key).status = 'idle';
  // Give wOpenTask an open task
  h.team.addTask(proj.id, {
    title: 'Pending task',
    assignee: wOpenTask.key,
    status: 'in_progress',
  });

  // 1) includeTakeover=false: only tmp-idle should be retired.
  const r1 = await h.team.retireIdleWorkers(proj.id, { includeTakeover: false, actor: 'user' });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.retired, ['tmp-idle']);
  assert.ok(r1.skipped.some((s) => s.name === 'tmp-takeover' && s.reason === 'human_takeover'));
  assert.ok(r1.skipped.some((s) => s.name === 'tmp-working' && s.reason.startsWith('busy:')));
  assert.ok(r1.skipped.some((s) => s.name === 'tmp-open-task' && s.reason === 'has_open_tasks'));
  assert.equal(h.registry.sessions.has(wIdle.key), false);
  assert.equal(h.registry.sessions.has(wTakeover.key), true);
  assert.equal(h.registry.sessions.has(wWorking.key), true);
  assert.equal(h.registry.sessions.has(wOpenTask.key), true);
  assert.equal(h.registry.sessions.has(lead.key), true);
  assert.equal(h.registry.sessions.has(humanSess.key), true);

  // 2) includeTakeover=true: tmp-takeover should now be retired, while working/open-task/lead/human remain untouched.
  const r2 = await h.team.retireIdleWorkers(proj.id, { includeTakeover: true, actor: 'user' });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.retired, ['tmp-takeover']);
  assert.equal(h.registry.sessions.has(wTakeover.key), false);
  assert.equal(h.registry.sessions.has(wWorking.key), true, 'working worker must be preserved');
  assert.equal(h.registry.sessions.has(wOpenTask.key), true, 'worker with open task must be preserved');
  assert.equal(h.registry.sessions.has(lead.key), true, 'supervisor must be preserved');
  assert.equal(h.registry.sessions.has(humanSess.key), true, 'human-created session must be preserved');
  assert.equal(h.tmux.killed.includes('human-sess'), false);
  assert.equal(h.tmux.killed.includes('lead-main'), false);
});

test('T-17.1: sweepPendingRetires auto-releases expired idle humanTakeover temporary worker and triggers auto-retire', async (t) => {
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    webCfg: { teamTakeoverIdleExpireMs: 60_000, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'TakeoverExpireProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const worker = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-takeover-expired',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const workerSid = sessionProjectIdentity(worker);
  const team = h.team.getTeam(proj.id);

  const now = Date.now();
  team.members[workerSid].humanTakeover = true;
  team.members[workerSid].humanTakeoverAt = now - 120_000;
  const live = h.registry.sessions.get(worker.key);
  live.status = 'idle';
  live.activityAt = now - 120_000;

  h.team.sweepPendingRetires({ now });

  assert.equal(team.members[workerSid].humanTakeover, false, 'expired takeover should be released');
  assert.equal(team.members[workerSid].humanTakeoverAt, 0, 'humanTakeoverAt should be reset to 0');
  assert.ok(
    team.feed.some((f) => f.type === 'handback' && f.from === 'system' && f.to === 'tmp-takeover-expired'),
    'system handback feed entry should be recorded',
  );
  assert.equal(
    h.team.retireTimers.has(h.team.retireTimerKey(proj.id, workerSid)),
    true,
    'auto-retire timer should be scheduled immediately after takeover expiration',
  );

  // Wait for short graceMs timer (25ms) to fire and retire the worker.
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(team.members[workerSid].retired, true, 'worker should be retired after grace timer');
  assert.equal(h.registry.sessions.has(worker.key), false, 'worker should be removed from registry');
  assert.ok(h.tmux.killed.includes('tmp-takeover-expired'), 'tmux session should be killed');
});

test('T-17.2: sweepPendingRetires preserves humanTakeover temporary worker when not expired, tmux recently active, has open task, or busy', async (t) => {
  const expireMs = 60_000;
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    webCfg: { teamTakeoverIdleExpireMs: expireMs, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'TakeoverGuardProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const spawnTmp = async (name) => (await h.team.spawnWorker(proj.id, {
    name,
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;

  const wRecentTakeover = await spawnTmp('tmp-recent-tk');
  const wRecentTmux = await spawnTmp('tmp-recent-tmux');
  const wOpenTask = await spawnTmp('tmp-open-tk');
  const wWorking = await spawnTmp('tmp-working-tk');
  const wBackground = await spawnTmp('tmp-bg-tk');

  const team = h.team.getTeam(proj.id);
  const now = Date.now();
  const oldTs = now - expireMs - 30_000;

  // 1) humanTakeoverAt not expired yet
  const sid1 = sessionProjectIdentity(wRecentTakeover);
  team.members[sid1].humanTakeover = true;
  team.members[sid1].humanTakeoverAt = now - 10_000;
  h.registry.sessions.get(wRecentTakeover.key).status = 'idle';
  h.registry.sessions.get(wRecentTakeover.key).activityAt = oldTs;

  // 2) humanTakeoverAt expired, shell session with no transcript and recent tmux activityAt
  const sid2 = sessionProjectIdentity(wRecentTmux);
  team.members[sid2].humanTakeover = true;
  team.members[sid2].humanTakeoverAt = oldTs;
  const liveRecentTmux = h.registry.sessions.get(wRecentTmux.key);
  liveRecentTmux.kind = 'shell';
  liveRecentTmux.transcript = null;
  liveRecentTmux.status = 'idle';
  liveRecentTmux.activityAt = now - 5_000;

  // 3) expired & idle, but has an open task
  const sid3 = sessionProjectIdentity(wOpenTask);
  team.members[sid3].humanTakeover = true;
  team.members[sid3].humanTakeoverAt = oldTs;
  h.registry.sessions.get(wOpenTask.key).status = 'idle';
  h.registry.sessions.get(wOpenTask.key).activityAt = oldTs;
  h.team.addTask(proj.id, { title: 'Still active', assignee: wOpenTask.key, status: 'in_progress' });

  // 4) expired, but status === 'working'
  const sid4 = sessionProjectIdentity(wWorking);
  team.members[sid4].humanTakeover = true;
  team.members[sid4].humanTakeoverAt = oldTs;
  h.registry.sessions.get(wWorking.key).status = 'working';
  h.registry.sessions.get(wWorking.key).activityAt = oldTs;

  // 5) expired, but status === 'background'
  const sid5 = sessionProjectIdentity(wBackground);
  team.members[sid5].humanTakeover = true;
  team.members[sid5].humanTakeoverAt = oldTs;
  h.registry.sessions.get(wBackground.key).status = 'background';
  h.registry.sessions.get(wBackground.key).activityAt = oldTs;

  h.team.sweepPendingRetires({ now });

  for (const [label, sid, sess] of [
    ['recent takeover', sid1, wRecentTakeover],
    ['recent tmux activity', sid2, wRecentTmux],
    ['open task', sid3, wOpenTask],
    ['working', sid4, wWorking],
    ['background', sid5, wBackground],
  ]) {
    assert.equal(team.members[sid].humanTakeover, true, `${label}: humanTakeover must remain true`);
    assert.equal(team.members[sid].retired, false, `${label}: must not be retired`);
    assert.equal(
      h.team.retireTimers.has(h.team.retireTimerKey(proj.id, sid)),
      false,
      `${label}: must not schedule auto-retire`,
    );
    assert.equal(h.registry.sessions.has(sess.key), true, `${label}: session must remain live`);
  }
});

test('T-17.3: human-created session (spawnedBy: user) with humanTakeover=true idle >48h is NEVER released or retired', async (t) => {
  const h = makeHarness(t, {
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 }),
      pane({ paneId: '%2', sessionName: 'human-owned', clients: 0 }),
    ],
    webCfg: { teamTakeoverIdleExpireMs: 60_000, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const humanSess = h.registry.list().find((s) => s.tmuxSession === 'human-owned');
  const proj = h.projectStore.add({ name: 'HumanProtectProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.projectStore.assign(humanSess, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const team = h.team.getTeam(proj.id);
  const humanSid = sessionProjectIdentity(humanSess);
  const now = Date.now();
  const twoDaysAgo = now - 49 * 60 * 60 * 1000;
  team.members[humanSid] = {
    id: humanSid,
    name: 'human-owned',
    spawnedBy: 'user',
    retired: false,
    humanTakeover: true,
    humanTakeoverAt: twoDaysAgo,
    createdAt: twoDaysAgo,
    updatedAt: twoDaysAgo,
  };
  h.registry.sessions.get(humanSess.key).status = 'idle';
  h.registry.sessions.get(humanSess.key).activityAt = twoDaysAgo;

  h.team.sweepPendingRetires({ now });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(team.members[humanSid].humanTakeover, true, 'user session humanTakeover must never be auto-released');
  assert.equal(team.members[humanSid].retired, false, 'user session must never be retired');
  assert.equal(h.team.retireTimers.has(h.team.retireTimerKey(proj.id, humanSid)), false);
  assert.equal(h.registry.sessions.has(humanSess.key), true, 'user session must remain live');
  assert.equal(h.tmux.killed.includes('human-owned'), false, 'user session tmux must never be killed');
});

test('T-17.4: default auto-retire thresholds are 45s grace, 3min idle tmp, and 30min takeover idle expire', async (t) => {
  assert.equal(DEFAULT_RETIRE_GRACE_MS, 45000);
  assert.equal(DEFAULT_TAKEOVER_IDLE_EXPIRE_MS, 30 * 60 * 1000);

  const h = makeHarness(t);
  assert.equal(h.team.defaultRetireGraceMs, 45000);
  assert.equal(h.team.defaultIdleTmpRetireMs, 180000);
  assert.equal(h.team.defaultTakeoverIdleExpireMs, 30 * 60 * 1000);

  // Verify <=0 disables takeover auto-expire
  const hDisabled = makeHarness(t, { webCfg: { teamTakeoverIdleExpireMs: 0 } });
  assert.equal(hDisabled.team.defaultTakeoverIdleExpireMs, 0);
});

test('T-18A: agy worker with live.activityAt=now (TUI redraw) still releases humanTakeover and auto-retires when takeoverAt and transcript mtime are expired and clients=0', async (t) => {
  const expireMs = 60_000;
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    webCfg: { teamTakeoverIdleExpireMs: expireMs, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'T18AProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const worker = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-agy-redraw',
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const workerSid = sessionProjectIdentity(worker);
  const team = h.team.getTeam(proj.id);

  const now = Date.now();
  const oldTs = now - expireMs - 60_000;
  const transcriptPath = path.join(h.dir, 'agy-expired-transcript.jsonl');
  fs.writeFileSync(transcriptPath, '{"role":"assistant","text":"done"}\n');
  const oldSec = Math.floor(oldTs / 1000);
  fs.utimesSync(transcriptPath, oldSec, oldSec);

  team.members[workerSid].humanTakeover = true;
  team.members[workerSid].humanTakeoverAt = oldTs;
  const live = h.registry.sessions.get(worker.key);
  live.kind = 'agy';
  live.status = 'idle';
  live.clients = 0;
  live.sentAt = oldTs;
  live.transcript = transcriptPath;
  // Simulate agy TUI cursor/status bar redraw constantly refreshing tmux window_activity
  live.activityAt = now;

  h.team.sweepPendingRetires({ now });

  assert.equal(team.members[workerSid].humanTakeover, false, 'agy worker with TUI activityAt=now must release expired humanTakeover');
  assert.equal(team.members[workerSid].humanTakeoverAt, 0);
  assert.ok(
    team.feed.some((f) => f.type === 'handback' && f.from === 'system' && f.to === 'tmp-agy-redraw'),
    'system handback feed entry should be recorded',
  );
  assert.equal(
    h.team.retireTimers.has(h.team.retireTimerKey(proj.id, workerSid)),
    true,
    'auto-retire timer should be scheduled',
  );

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(team.members[workerSid].retired, true, 'worker should be retired after grace timer');
  assert.equal(h.registry.sessions.has(worker.key), false, 'worker should be removed from registry');
  assert.ok(h.tmux.killed.includes('tmp-agy-redraw'), 'tmux session should be killed');
});

test('T-18B: humanTakeover is strictly preserved when transcript mtime is recent, live.sentAt is recent, or live.clients > 0', async (t) => {
  const expireMs = 60_000;
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    webCfg: { teamTakeoverIdleExpireMs: expireMs, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'T18BProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const spawnTmp = async (name) => (await h.team.spawnWorker(proj.id, {
    name,
    agent: 'agy',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;

  const wRecentTranscript = await spawnTmp('tmp-recent-tr');
  const wRecentSent = await spawnTmp('tmp-recent-sent');
  const wAttachedClient = await spawnTmp('tmp-attached');

  const team = h.team.getTeam(proj.id);
  const now = Date.now();
  const oldTs = now - expireMs - 60_000;

  // 1) Recent transcript mtime
  const recentTrPath = path.join(h.dir, 'agy-recent-transcript.jsonl');
  fs.writeFileSync(recentTrPath, '{"role":"assistant","text":"fresh"}\n');
  const recentSec = Math.floor((now - 5_000) / 1000);
  fs.utimesSync(recentTrPath, recentSec, recentSec);
  const sid1 = sessionProjectIdentity(wRecentTranscript);
  team.members[sid1].humanTakeover = true;
  team.members[sid1].humanTakeoverAt = oldTs;
  const live1 = h.registry.sessions.get(wRecentTranscript.key);
  live1.kind = 'agy';
  live1.status = 'idle';
  live1.clients = 0;
  live1.sentAt = oldTs;
  live1.transcript = recentTrPath;
  live1.activityAt = oldTs;

  // 2) Recent live.sentAt
  const oldTrPath = path.join(h.dir, 'agy-old-transcript.jsonl');
  fs.writeFileSync(oldTrPath, '{"role":"assistant","text":"old"}\n');
  const oldSec = Math.floor(oldTs / 1000);
  fs.utimesSync(oldTrPath, oldSec, oldSec);
  const sid2 = sessionProjectIdentity(wRecentSent);
  team.members[sid2].humanTakeover = true;
  team.members[sid2].humanTakeoverAt = oldTs;
  const live2 = h.registry.sessions.get(wRecentSent.key);
  live2.kind = 'agy';
  live2.status = 'idle';
  live2.clients = 0;
  live2.sentAt = now - 5_000;
  live2.transcript = oldTrPath;
  live2.activityAt = oldTs;

  // 3) Human attached in tmux (live.clients > 0)
  const sid3 = sessionProjectIdentity(wAttachedClient);
  team.members[sid3].humanTakeover = true;
  team.members[sid3].humanTakeoverAt = oldTs;
  const live3 = h.registry.sessions.get(wAttachedClient.key);
  live3.kind = 'agy';
  live3.status = 'idle';
  live3.clients = 1;
  live3.sentAt = oldTs;
  live3.transcript = oldTrPath;
  live3.activityAt = oldTs;

  h.team.sweepPendingRetires({ now });

  for (const [label, sid, sess] of [
    ['recent transcript mtime', sid1, wRecentTranscript],
    ['recent sentAt', sid2, wRecentSent],
    ['attached tmux client', sid3, wAttachedClient],
  ]) {
    assert.equal(team.members[sid].humanTakeover, true, `${label}: humanTakeover must remain true`);
    assert.equal(team.members[sid].retired, false, `${label}: must not be retired`);
    assert.equal(
      h.team.retireTimers.has(h.team.retireTimerKey(proj.id, sid)),
      false,
      `${label}: must not schedule auto-retire`,
    );
    assert.equal(h.registry.sessions.has(sess.key), true, `${label}: session must remain live`);
  }
});

test('T-18C: shell temporary worker without transcript is protected when live.activityAt is recent', async (t) => {
  const expireMs = 60_000;
  const h = makeHarness(t, {
    initialPanes: [pane({ paneId: '%1', sessionName: 'lead-main', clients: 0 })],
    webCfg: { teamTakeoverIdleExpireMs: expireMs, teamRetireGraceMs: 25 },
  });

  await h.registry.poll();
  const lead = h.registry.list().find((s) => s.tmuxSession === 'lead-main');
  const proj = h.projectStore.add({ name: 'T18CProj', rootCwd: h.projDir });
  h.projectStore.assign(lead, proj.id);
  h.team.setSupervisor(proj.id, lead.key, { injectProtocol: false });

  const worker = (await h.team.spawnWorker(proj.id, {
    name: 'tmp-shell-active',
    agent: 'shell',
    role: 'temp',
    prompt: '',
    injectContext: false,
  })).session;
  const workerSid = sessionProjectIdentity(worker);
  const team = h.team.getTeam(proj.id);

  const now = Date.now();
  const oldTs = now - expireMs - 60_000;
  team.members[workerSid].humanTakeover = true;
  team.members[workerSid].humanTakeoverAt = oldTs;
  const live = h.registry.sessions.get(worker.key);
  live.kind = 'shell';
  live.status = 'idle';
  live.clients = 0;
  live.sentAt = oldTs;
  live.transcript = null;
  live.activityAt = now - 5_000;

  h.team.sweepPendingRetires({ now });

  assert.equal(team.members[workerSid].humanTakeover, true, 'shell worker with recent activityAt must remain protected');
  assert.equal(team.members[workerSid].retired, false);
  assert.equal(h.team.retireTimers.has(h.team.retireTimerKey(proj.id, workerSid)), false);
  assert.equal(h.registry.sessions.has(worker.key), true);
});
