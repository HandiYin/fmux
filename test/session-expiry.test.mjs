import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFakeFeishu } from '../src/feishu.mjs';
import { ManagedRegistry } from '../src/managed-registry.mjs';
import { Router } from '../src/router.mjs';
import { Store } from '../src/store.mjs';
import { DEFAULT_STALE_TASK_RETIRE_MS, TeamCoordinator } from '../src/team.mjs';
import { SESSION_NAME_RE } from '../src/tmux.mjs';
import { startWebServer } from '../src/web.mjs';
import { createProjectStore, isWorktreeCleanAndMerged, removeCleanMergedWorktree, sessionProjectIdentity } from '../src/web/projects.mjs';
import { computeAutoHideCandidates, DEFAULT_AUTO_HIDE_IDLE_USER_MS } from '../src/web/session-hygiene.mjs';
import { CHAT, fakeTmux, OWNER, pane } from './helpers.mjs';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initTempGitRepo(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  git(['init'], rootDir);
  git(['config', 'user.email', 'test@example.com'], rootDir);
  git(['config', 'user.name', 'Test User'], rootDir);
  fs.writeFileSync(path.join(rootDir, 'README.md'), 'initial\n', 'utf8');
  git(['add', 'README.md'], rootDir);
  git(['commit', '-m', 'init'], rootDir);
}

function makeHarness(t, { initialPanes = [], webCfg = null, retireGraceMs = 40, projDir = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-session-expiry-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const projectRoot = projDir || path.join(dir, 'proj');
  fs.mkdirSync(projectRoot, { recursive: true });

  const paneOptions = new Map();
  for (const p of initialPanes) {
    paneOptions.set(p.paneId, {
      '@fmux_hub_session_id': p.hubLogicalId || '',
      '@fmux_session_id': p.legacyLogicalId || p.logicalId || '',
    });
  }

  let seq = 10;
  const tmux = fakeTmux(initialPanes.map((p) => ({ ...p, cwd: p.cwd || projectRoot })));
  tmux.SESSION_NAME_RE = SESSION_NAME_RE;
  tmux.listPanes = async () => tmux.panes.map((p) => {
    const opts = paneOptions.get(p.paneId) || {};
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
    const opts = paneOptions.get(paneId) || {};
    opts['@fmux_hub_session_id'] = logicalId;
    paneOptions.set(paneId, opts);
  };
  tmux.newSession = async (spec) => {
    tmux.created.push(spec);
    const paneId = `%${++seq}`;
    paneOptions.set(paneId, { '@fmux_hub_session_id': spec.logicalId || '', '@fmux_session_id': '' });
    tmux.panes.push(pane({ paneId, sessionName: spec.name, cwd: spec.cwd || projectRoot, clients: 0, command: 'claude' }));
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
    web: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      ...(webCfg || {}),
    },
  };
  const probe = {
    snapshot: () => ({ procs: new Map(), children: new Map() }),
    findAgent: () => ({ kind: 'claude', pid: 300 }),
    readClaudeMeta: () => null,
    locateTranscript: () => null,
  };
  const store = new Store(path.join(stateDir, 'state.json'));
  const registry = new ManagedRegistry({ cfg, store, tmux, probe });
  const feishu = createFakeFeishu();
  const projectStore = createProjectStore(stateDir);
  const router = new Router({ feishu, registry, store, cfg, tmux: registry.transport });
  router.projectStore = projectStore;
  const project = projectStore.add({ name: 'handiplat', rootCwd: projectRoot });
  const team = new TeamCoordinator({
    router,
    projectStore,
    stateDir,
    retireGraceMs,
    deliverToSession: async () => ({ sent: true }),
  });

  t.after(() => {
    team.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, stateDir, projDir: projectRoot, tmux, store, registry, router, cfg, projectStore, project, team };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('stale blocked task auto-retires temp worker and keeps conversationId; fresh blocked task does not retire', async (t) => {
  const staleSid = `session:${randomUUID()}`;
  const freshSid = `session:${randomUUID()}`;
  const convId = randomUUID();
  const h = makeHarness(t, {
    retireGraceMs: 30,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'w-stale', logicalId: staleSid, hubLogicalId: staleSid, command: 'claude' }),
      pane({ paneId: '%2', sessionName: 'w-fresh', logicalId: freshSid, hubLogicalId: freshSid, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const now = Date.now();
  const staleAt = now - 35 * 60 * 1000;
  const freshAt = now - 5 * 60 * 1000;

  const { team } = h.team.ensureTeam(h.project.id);
  team.members[staleSid] = {
    id: staleSid,
    name: 'w-stale',
    agent: 'claude',
    spawnedBy: 'supervisor',
    conversationId: convId,
    createdAt: staleAt,
    updatedAt: staleAt,
    lastDispatchedAt: staleAt,
  };
  team.members[freshSid] = {
    id: freshSid,
    name: 'w-fresh',
    agent: 'claude',
    spawnedBy: 'supervisor',
    createdAt: staleAt,
    updatedAt: freshAt,
    lastDispatchedAt: freshAt,
  };
  team.tasks.push(
    { id: 'T-1', title: 'stale blocked', status: 'blocked', assigneeId: staleSid, assigneeName: 'w-stale', createdAt: staleAt, updatedAt: staleAt },
    { id: 'T-2', title: 'fresh blocked', status: 'blocked', assigneeId: freshSid, assigneeName: 'w-fresh', createdAt: freshAt, updatedAt: freshAt },
  );

  for (const s of h.registry.list()) {
    s.status = 'idle';
    s.statusSince = staleAt;
    s.sentAt = 0;
    s.runningTasks = 0;
    s.clients = 0;
  }

  assert.equal(DEFAULT_STALE_TASK_RETIRE_MS, 30 * 60 * 1000);
  h.team.sweepPendingRetires({ now });
  await wait(120);

  assert.ok(h.tmux.killed.includes('w-stale'), 'stale blocked worker should be auto-retired');
  assert.equal(team.members[staleSid].retired, true);
  assert.equal(team.members[staleSid].conversationId, convId);
  assert.ok(!h.tmux.killed.includes('w-fresh'), 'fresh blocked worker must not be retired');
  assert.equal(team.members[freshSid].retired, undefined);
});

test('stale task worker with recent transcript activity does not retire; new task in grace cancels retire', async (t) => {
  const activeTxSid = `session:${randomUUID()}`;
  const graceSid = `session:${randomUUID()}`;
  const h = makeHarness(t, {
    retireGraceMs: 120,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'w-tx', logicalId: activeTxSid, hubLogicalId: activeTxSid, command: 'claude' }),
      pane({ paneId: '%2', sessionName: 'w-grace', logicalId: graceSid, hubLogicalId: graceSid, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const now = Date.now();
  const staleAt = now - 35 * 60 * 1000;
  const txPath = path.join(h.dir, 'w-tx.jsonl');
  fs.writeFileSync(txPath, '{"type":"assistant"}\n', 'utf8');
  const twoMinAgo = new Date(now - 2 * 60 * 1000);
  fs.utimesSync(txPath, twoMinAgo, twoMinAgo);

  const { team } = h.team.ensureTeam(h.project.id);
  team.members[activeTxSid] = {
    id: activeTxSid,
    name: 'w-tx',
    agent: 'claude',
    spawnedBy: 'supervisor',
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  team.members[graceSid] = {
    id: graceSid,
    name: 'w-grace',
    agent: 'claude',
    spawnedBy: 'supervisor',
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  team.tasks.push(
    { id: 'T-1', title: 'stale but tx active', status: 'in_progress', assigneeId: activeTxSid, assigneeName: 'w-tx', createdAt: staleAt, updatedAt: staleAt },
    { id: 'T-2', title: 'stale grace', status: 'blocked', assigneeId: graceSid, assigneeName: 'w-grace', createdAt: staleAt, updatedAt: staleAt },
  );

  for (const s of h.registry.list()) {
    s.status = 'idle';
    s.statusSince = staleAt;
    s.sentAt = 0;
    s.runningTasks = 0;
    if (sessionProjectIdentity(s) === activeTxSid) s.transcript = txPath;
  }

  h.team.sweepPendingRetires({ now });
  // Simulate a brand-new task dispatched during grace window for w-grace.
  team.tasks.push({
    id: 'T-3',
    title: 'fresh task during grace',
    status: 'todo',
    assigneeId: graceSid,
    assigneeName: 'w-grace',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await wait(220);

  assert.ok(!h.tmux.killed.includes('w-tx'), 'worker with fresh transcript mtime must not retire');
  assert.ok(!h.tmux.killed.includes('w-grace'), 'worker that got a new task during grace must not retire');
});

test('human-created session with 72h blocked task is never retired by sweepPendingRetires', async (t) => {
  const humanSid = `session:${randomUUID()}`;
  const h = makeHarness(t, {
    retireGraceMs: 20,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'human-sess', logicalId: humanSid, hubLogicalId: humanSid, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const now = Date.now();
  const oldAt = now - 72 * 60 * 60 * 1000;
  const { team } = h.team.ensureTeam(h.project.id);
  team.members[humanSid] = {
    id: humanSid,
    name: 'human-sess',
    agent: 'claude',
    spawnedBy: 'user',
    createdAt: oldAt,
    updatedAt: oldAt,
  };
  team.tasks.push({
    id: 'T-1',
    title: 'ancient blocked',
    status: 'blocked',
    assigneeId: humanSid,
    assigneeName: 'human-sess',
    createdAt: oldAt,
    updatedAt: oldAt,
  });

  for (const s of h.registry.list()) {
    s.status = 'idle';
    s.statusSince = oldAt;
    s.sentAt = 0;
  }

  h.team.sweepPendingRetires({ now });
  await wait(100);

  assert.ok(!h.tmux.killed.includes('human-sess'));
  assert.equal(team.members[humanSid].retired, undefined);
});

test('isWorktreeCleanAndMerged and retireWorker only remove clean merged worktrees inside ~/.fmux-worktrees', async (t) => {
  const tmpRepoParent = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-wt-test-'));
  const repoDir = path.join(tmpRepoParent, 'repo');
  initTempGitRepo(repoDir);

  const realWtBase = path.join(os.homedir(), '.fmux-worktrees');
  fs.mkdirSync(realWtBase, { recursive: true });
  const tag = `t128-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const cleanWt = path.join(realWtBase, `${tag}-clean`);
  const dirtyWt = path.join(realWtBase, `${tag}-dirty`);
  const unmergedWt = path.join(realWtBase, `${tag}-unmerged`);
  const outsideWt = path.join(tmpRepoParent, `${tag}-outside`);

  git(['worktree', 'add', '-b', `fmux/${tag}-clean`, cleanWt, 'HEAD'], repoDir);
  git(['worktree', 'add', '-b', `fmux/${tag}-dirty`, dirtyWt, 'HEAD'], repoDir);
  fs.writeFileSync(path.join(dirtyWt, 'dirty.txt'), 'uncommitted\n', 'utf8');
  git(['worktree', 'add', '-b', `fmux/${tag}-unmerged`, unmergedWt, 'HEAD'], repoDir);
  fs.writeFileSync(path.join(unmergedWt, 'new.txt'), 'commit me\n', 'utf8');
  git(['add', 'new.txt'], unmergedWt);
  git(['commit', '-m', 'unmerged commit'], unmergedWt);
  git(['worktree', 'add', '-b', `fmux/${tag}-outside`, outsideWt, 'HEAD'], repoDir);

  t.after(() => {
    for (const p of [cleanWt, dirtyWt, unmergedWt, outsideWt]) {
      try { git(['worktree', 'remove', '--force', p], repoDir); } catch {}
      fs.rmSync(p, { recursive: true, force: true });
    }
    fs.rmSync(tmpRepoParent, { recursive: true, force: true });
  });

  // Direct predicate checks
  assert.equal((await isWorktreeCleanAndMerged(repoDir, cleanWt)).safe, true);
  assert.equal((await isWorktreeCleanAndMerged(repoDir, dirtyWt)).reason, 'dirty');
  assert.equal((await isWorktreeCleanAndMerged(repoDir, unmergedWt)).reason, 'unmerged');
  assert.equal((await isWorktreeCleanAndMerged(repoDir, outsideWt)).reason, 'outside_worktree_base');

  const sidClean = `session:${randomUUID()}`;
  const sidDirty = `session:${randomUUID()}`;
  const sidUnmerged = `session:${randomUUID()}`;
  const sidOutside = `session:${randomUUID()}`;
  const h = makeHarness(t, {
    projDir: repoDir,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'w-clean', logicalId: sidClean, hubLogicalId: sidClean, command: 'claude' }),
      pane({ paneId: '%2', sessionName: 'w-dirty', logicalId: sidDirty, hubLogicalId: sidDirty, command: 'claude' }),
      pane({ paneId: '%3', sessionName: 'w-unmerged', logicalId: sidUnmerged, hubLogicalId: sidUnmerged, command: 'claude' }),
      pane({ paneId: '%4', sessionName: 'w-outside', logicalId: sidOutside, hubLogicalId: sidOutside, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const { team } = h.team.ensureTeam(h.project.id);
  team.members[sidClean] = { id: sidClean, name: 'w-clean', agent: 'claude', spawnedBy: 'supervisor', worktree: `fmux/${tag}-clean`, worktreePath: cleanWt };
  team.members[sidDirty] = { id: sidDirty, name: 'w-dirty', agent: 'claude', spawnedBy: 'supervisor', worktree: `fmux/${tag}-dirty`, worktreePath: dirtyWt };
  team.members[sidUnmerged] = { id: sidUnmerged, name: 'w-unmerged', agent: 'claude', spawnedBy: 'supervisor', worktree: `fmux/${tag}-unmerged`, worktreePath: unmergedWt };
  team.members[sidOutside] = { id: sidOutside, name: 'w-outside', agent: 'claude', spawnedBy: 'supervisor', worktree: `fmux/${tag}-outside`, worktreePath: outsideWt };

  await h.team.retireWorker(h.project.id, sidClean, { reason: 'done' });
  await h.team.retireWorker(h.project.id, sidDirty, { reason: 'done' });
  await h.team.retireWorker(h.project.id, sidUnmerged, { reason: 'done' });
  await h.team.retireWorker(h.project.id, sidOutside, { reason: 'done' });

  assert.equal(fs.existsSync(cleanWt), false, 'clean merged worktree should be removed');
  assert.equal(team.members[sidClean].worktreePath, '');
  assert.equal(team.members[sidClean].worktree, '');

  assert.equal(fs.existsSync(dirtyWt), true, 'dirty worktree must be kept');
  assert.equal(team.members[sidDirty].worktreePath, dirtyWt);

  assert.equal(fs.existsSync(unmergedWt), true, 'unmerged worktree must be kept');
  assert.equal(team.members[sidUnmerged].worktreePath, unmergedWt);

  assert.equal(fs.existsSync(outsideWt), true, 'outside worktree must be kept');
  assert.equal(team.members[sidOutside].worktreePath, outsideWt);
});

test('computeAutoHideCandidates and startWebServer auto-hide only >48h idle ordinary human sessions', async (t) => {
  const now = Date.now();
  const h50 = now - 50 * 60 * 60 * 1000;
  const h1 = now - 1 * 60 * 60 * 1000;

  const sIdleOld = { key: 'session:11111111-1111-4111-8111-111111111111', name: 'old-human', tmuxSession: 'old-human', status: 'idle', sentAt: h50, clients: 0 };
  const sLead = { key: 'session:22222222-2222-4222-8222-222222222222', name: 'lead-sess', tmuxSession: 'lead-sess', status: 'idle', sentAt: h50, clients: 0 };
  const sDeputyZh = { key: 'session:33333333-3333-4333-8333-333333333333', name: 'hees副手', tmuxSession: 'hees副手', status: 'idle', sentAt: h50, clients: 0 };
  const sDeputyEn = { key: 'session:44444444-4444-4444-8444-444444444444', name: 'proj-deputy', tmuxSession: 'proj-deputy', status: 'idle', sentAt: h50, clients: 0 };
  const sSuper = { key: 'session:55555555-5555-4555-8555-555555555555', name: 'super-sess', tmuxSession: 'super-sess', status: 'idle', sentAt: h50, clients: 0 };
  const sUnhidden = { key: 'session:66666666-6666-4666-8666-666666666666', name: 'just-unhidden', tmuxSession: 'just-unhidden', status: 'idle', sentAt: h50, clients: 0 };
  const sTxFresh = { key: 'session:77777777-7777-4777-8777-777777777777', name: 'tx-fresh', tmuxSession: 'tx-fresh', status: 'idle', sentAt: h50, clients: 0 };
  const sBusy = { key: 'session:88888888-8888-4888-8888-888888888888', name: 'busy-human', tmuxSession: 'busy-human', status: 'working', sentAt: h50, clients: 0 };

  const h = makeHarness(t, {
    webCfg: {
      autoHideIdleUserSessionMs: DEFAULT_AUTO_HIDE_IDLE_USER_MS,
      autoHideStartupDelayMs: 30,
    },
    initialPanes: [
      pane({ paneId: '%1', sessionName: sIdleOld.name, logicalId: sIdleOld.key, hubLogicalId: sIdleOld.key, command: 'claude' }),
      pane({ paneId: '%2', sessionName: sLead.name, logicalId: sLead.key, hubLogicalId: sLead.key, command: 'claude' }),
      pane({ paneId: '%3', sessionName: sDeputyZh.name, logicalId: sDeputyZh.key, hubLogicalId: sDeputyZh.key, command: 'claude' }),
      pane({ paneId: '%4', sessionName: sDeputyEn.name, logicalId: sDeputyEn.key, hubLogicalId: sDeputyEn.key, command: 'claude' }),
      pane({ paneId: '%5', sessionName: sSuper.name, logicalId: sSuper.key, hubLogicalId: sSuper.key, command: 'claude' }),
      pane({ paneId: '%6', sessionName: sUnhidden.name, logicalId: sUnhidden.key, hubLogicalId: sUnhidden.key, command: 'claude' }),
      pane({ paneId: '%7', sessionName: sTxFresh.name, logicalId: sTxFresh.key, hubLogicalId: sTxFresh.key, command: 'claude' }),
      pane({ paneId: '%8', sessionName: sBusy.name, logicalId: sBusy.key, hubLogicalId: sBusy.key, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const txFreshPath = path.join(h.dir, 'tx-fresh.jsonl');
  fs.writeFileSync(txFreshPath, '{"ok":true}\n', 'utf8');
  const oneHourAgo = new Date(h1);
  fs.utimesSync(txFreshPath, oneHourAgo, oneHourAgo);

  const { team } = h.team.ensureTeam(h.project.id);
  team.supervisorId = sLead.key;
  team.members[sLead.key] = { id: sLead.key, name: sLead.name, role: 'lead', spawnedBy: 'user', updatedAt: h50 };
  team.members[sIdleOld.key] = { id: sIdleOld.key, name: sIdleOld.name, role: 'user', spawnedBy: 'user', updatedAt: h50 };
  h.projectStore.setSuperadmin(h.registry.sessions.get(sSuper.key), true);
  h.store.set('unhiddenAtSessions', { [sUnhidden.tmuxSession]: h1 });

  for (const s of h.registry.list()) {
    s.status = s.key === sBusy.key ? 'working' : 'idle';
    s.sentAt = h50;
    s.clients = 0;
    if (s.key === sTxFresh.key) s.transcript = txFreshPath;
  }

  // Unit check of pure candidate selector
  const cands = computeAutoHideCandidates({
    sessions: h.registry.list(),
    teams: h.team.data.teams,
    isSuperadmin: (s) => Boolean(h.projectStore.isSuperadmin(s)),
    hiddenSet: new Set(),
    unhiddenAtMap: h.store.get('unhiddenAtSessions'),
    now,
    idleMs: DEFAULT_AUTO_HIDE_IDLE_USER_MS,
  });
  assert.deepEqual(cands.map((c) => c.hideId), ['old-human']);

  // Integration check with startWebServer startup sweep (never kills tmux!)
  const srv = await startWebServer({
    router: h.router,
    cfg: h.cfg,
    team: h.team,
    projectStore: h.projectStore,
  });
  t.after(async () => {
    await srv.close();
  });

  await wait(160);
  const hidden = h.store.get('hiddenSessions') || [];
  assert.deepEqual(hidden, ['old-human']);
  assert.equal(h.tmux.killed.length, 0, 'auto-hide must never kill tmux sessions');
});

test('T-129: retired same-name temp worker does not block auto-hide; cross-project open council protects; retireWorker skips recently_active', async (t) => {
  const now = Date.now();
  const h50 = now - 50 * 60 * 60 * 1000;
  const staleAt = now - 35 * 60 * 1000;

  const humanSameNameSid = `session:${randomUUID()}`;
  const retiredTmpSid = `session:${randomUUID()}`;
  const councilSid = `session:${randomUUID()}`;
  const staleWorkerSid = `session:${randomUUID()}`;

  const h = makeHarness(t, {
    retireGraceMs: 30,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'reused-name', logicalId: humanSameNameSid, hubLogicalId: humanSameNameSid, command: 'claude' }),
      pane({ paneId: '%2', sessionName: 'cross-council', logicalId: councilSid, hubLogicalId: councilSid, command: 'claude' }),
      pane({ paneId: '%3', sessionName: 'w-reactivated', logicalId: staleWorkerSid, hubLogicalId: staleWorkerSid, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const { team } = h.team.ensureTeam(h.project.id);
  // Retired temp worker sharing the same display name as the new human session.
  team.members[retiredTmpSid] = {
    id: retiredTmpSid,
    name: 'reused-name',
    spawnedBy: 'supervisor',
    retired: true,
    updatedAt: h50,
  };
  // Stale worker whose task is >30m old, but human attaches or activity resumes during grace.
  team.members[staleWorkerSid] = {
    id: staleWorkerSid,
    name: 'w-reactivated',
    agent: 'claude',
    spawnedBy: 'supervisor',
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  team.tasks.push({
    id: 'T-9',
    title: 'stale blocked',
    status: 'blocked',
    assigneeId: staleWorkerSid,
    assigneeName: 'w-reactivated',
    createdAt: staleAt,
    updatedAt: staleAt,
  });

  // Cross-project open council referencing `cross-council` by name.
  const otherProjTeams = {
    ...h.team.data.teams,
    'other-proj': {
      supervisorId: 'session:other-lead',
      members: {},
      councils: [
        { status: 'open', reviewerId: councilSid, reviewerName: 'cross-council' },
      ],
    },
  };

  for (const s of h.registry.list()) {
    s.status = 'idle';
    s.sentAt = h50;
    s.statusSince = staleAt;
    s.clients = 0;
  }

  const cands = computeAutoHideCandidates({
    sessions: h.registry.list(),
    teams: otherProjTeams,
    hiddenSet: new Set(),
    now,
    idleMs: DEFAULT_AUTO_HIDE_IDLE_USER_MS,
  });
  assert.deepEqual(cands.map((c) => c.hideId), ['reused-name'], 'retired same-name temp worker must not hide human session; open council must protect');

  // If a human attaches (clients > 0) to a stale worker, sweepPendingRetires and retireWorker must skip.
  const liveWorker = h.registry.sessions.get(staleWorkerSid);
  liveWorker.clients = 1;
  liveWorker.sentAt = staleAt;
  h.team.sweepPendingRetires({ now });
  const skipClient = await h.team.retireWorker(h.project.id, staleWorkerSid, { auto: true, allowStaleTasks: true });
  assert.deepEqual({ ok: skipClient.ok, skipped: skipClient.skipped }, { ok: false, skipped: 'not_eligible' });

  // If clients drops to 0 but activity just resumed, retireWorker must still skip.
  liveWorker.clients = 0;
  liveWorker.sentAt = Date.now();
  const skipRecent = await h.team.retireWorker(h.project.id, staleWorkerSid, { auto: true, allowStaleTasks: true });
  assert.deepEqual({ ok: skipRecent.ok, skipped: skipRecent.skipped }, { ok: false, skipped: 'recently_active' });
  assert.ok(!h.tmux.killed.includes('w-reactivated'));
});

test('T-130 ①: removeCleanMergedWorktree rejects detached branch mismatch, stops on non-force remove failure, and deletes clean merged branch with -d', async (t) => {
  const tmpRepoParent = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t130-wt-'));
  const repoDir = path.join(tmpRepoParent, 'repo');
  initTempGitRepo(repoDir);
  const realWtBase = path.join(os.homedir(), '.fmux-worktrees');
  fs.mkdirSync(realWtBase, { recursive: true });
  const tag = `t130-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  const detachedBranch = `fmux/${tag}-detached`;
  const detachedWt = path.join(realWtBase, `${tag}-detached`);
  const raceBranch = `fmux/${tag}-race`;
  const raceWt = path.join(realWtBase, `${tag}-race`);
  const cleanBranch = `fmux/${tag}-clean`;
  const cleanWt = path.join(realWtBase, `${tag}-clean`);

  // Case A: worker committed unmerged work on registered branch then checked out merged detached HEAD
  git(['worktree', 'add', '-b', detachedBranch, detachedWt, 'HEAD'], repoDir);
  fs.writeFileSync(path.join(detachedWt, 'wip.txt'), 'unmerged\n', 'utf8');
  git(['add', 'wip.txt'], detachedWt);
  git(['commit', '-m', 'wip commit'], detachedWt);
  const baseHead = git(['rev-parse', 'HEAD'], repoDir);
  git(['checkout', '--detach', baseHead], detachedWt);

  // Case B: clean merged worktree where a file is written right before `git worktree remove`
  git(['worktree', 'add', '-b', raceBranch, raceWt, 'HEAD'], repoDir);

  // Case C: clean merged worktree matching expected branch
  git(['worktree', 'add', '-b', cleanBranch, cleanWt, 'HEAD'], repoDir);

  t.after(() => {
    for (const p of [detachedWt, raceWt, cleanWt]) {
      try { git(['worktree', 'remove', '--force', p], repoDir); } catch {}
      fs.rmSync(p, { recursive: true, force: true });
    }
    for (const b of [detachedBranch, raceBranch, cleanBranch]) {
      try { git(['branch', '-D', b], repoDir); } catch {}
    }
    fs.rmSync(tmpRepoParent, { recursive: true, force: true });
  });

  // Case A must fail with branch_mismatch and preserve both worktree and branch
  const resA = await removeCleanMergedWorktree(repoDir, detachedWt, detachedBranch);
  assert.deepEqual(resA, { removed: false, reason: 'branch_mismatch' });
  assert.equal(fs.existsSync(detachedWt), true);
  assert.equal(git(['rev-parse', '--verify', `refs/heads/${detachedBranch}`], repoDir).length > 0, true);

  // Case B: inject a file write right before `worktree remove` (must NOT use --force and must NOT delete branch)
  const raceFile = path.join(raceWt, 'just-written.txt');
  const { execFile } = await import('node:child_process');
  const realGit = (args, cwd, timeout = 5000) => new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve(String(stdout || ''));
    });
  });
  const resB = await removeCleanMergedWorktree(repoDir, raceWt, raceBranch, {
    gitRunner: async (args, cwd, timeout) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        assert.ok(!args.includes('--force'), 'removeCleanMergedWorktree must never pass --force');
        fs.writeFileSync(raceFile, 'keep me\n', 'utf8');
      }
      return realGit(args, cwd, timeout);
    },
  });
  assert.deepEqual(resB, { removed: false, reason: 'remove_failed' });
  assert.equal(fs.existsSync(raceFile), true, 'newly written file must be preserved');
  assert.equal(git(['rev-parse', '--verify', `refs/heads/${raceBranch}`], repoDir).length > 0, true, 'branch must be preserved');

  // Case C: clean merged worktree matching branch is removed and branch deleted via -d
  const resC = await removeCleanMergedWorktree(repoDir, cleanWt, cleanBranch);
  assert.deepEqual(resC, { removed: true, branchDeleted: true });
  assert.equal(fs.existsSync(cleanWt), false);
  let branchExists = true;
  try { git(['rev-parse', '--verify', `refs/heads/${cleanBranch}`], repoDir); } catch { branchExists = false; }
  assert.equal(branchExists, false, 'clean merged branch should be safely deleted with -d');
});

test('T-130 ②: stale/idle auto-retire requires explicit idle, zero clients, zero footerTaskCount, and empty pendingQueue', async (t) => {
  const sidQueue = `session:${randomUUID()}`;
  const sidFooter = `session:${randomUUID()}`;
  const sidStarting = `session:${randomUUID()}`;
  const sidEmpty = `session:${randomUUID()}`;
  const h = makeHarness(t, {
    retireGraceMs: 40,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'w-queue', logicalId: sidQueue, hubLogicalId: sidQueue, command: 'claude' }),
      pane({ paneId: '%2', sessionName: 'w-footer', logicalId: sidFooter, hubLogicalId: sidFooter, command: 'claude' }),
      pane({ paneId: '%3', sessionName: 'w-starting', logicalId: sidStarting, hubLogicalId: sidStarting, command: 'claude' }),
      pane({ paneId: '%4', sessionName: 'w-empty', logicalId: sidEmpty, hubLogicalId: sidEmpty, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const now = Date.now();
  const staleAt = now - 35 * 60 * 1000;
  const { team } = h.team.ensureTeam(h.project.id);
  for (const [sid, name] of [[sidQueue, 'w-queue'], [sidFooter, 'w-footer'], [sidStarting, 'w-starting'], [sidEmpty, 'w-empty']]) {
    team.members[sid] = { id: sid, name, agent: 'claude', spawnedBy: 'supervisor', createdAt: staleAt, updatedAt: staleAt };
    team.tasks.push({ id: `T-${name}`, title: 'stale', status: 'blocked', assigneeId: sid, assigneeName: name, createdAt: staleAt, updatedAt: staleAt });
  }

  for (const s of h.registry.list()) {
    s.status = 'idle';
    s.statusSince = staleAt;
    s.sentAt = 0;
    s.clients = 0;
    s.runningTasks = 0;
    s.footerTaskCount = 0;
  }
  h.registry.sessions.get(sidFooter).footerTaskCount = 1;
  h.registry.sessions.get(sidStarting).status = 'starting';
  h.registry.sessions.get(sidEmpty).status = '';

  const queued = new Set();
  h.team.setQueueChecker((s) => queued.has(sessionProjectIdentity(s)));

  h.team.sweepPendingRetires({ now });
  // Enqueue a pending message during grace window for w-queue.
  queued.add(sidQueue);
  await wait(120);

  assert.ok(!h.tmux.killed.includes('w-queue'), 'worker with pending queue must not be retired');
  assert.ok(!h.tmux.killed.includes('w-footer'), 'worker with footerTaskCount>0 must not be retired');
  assert.ok(!h.tmux.killed.includes('w-starting'), 'worker with status=starting must not be retired');
  assert.ok(!h.tmux.killed.includes('w-empty'), 'worker with empty status must not be retired');

  const skipQueue = await h.team.retireWorker(h.project.id, sidQueue, { auto: true, allowStaleTasks: true });
  assert.deepEqual({ ok: skipQueue.ok, skipped: skipQueue.skipped }, { ok: false, skipped: 'not_eligible' });
});

test('T-130 ③: transcriptless shell activityAt is never masked by older unhiddenAt; recent unhide grace still protects', () => {
  const now = Date.now();
  const h49 = now - 49 * 60 * 60 * 1000;
  const h60 = now - 60 * 60 * 60 * 1000;
  const h1 = now - 1 * 60 * 60 * 1000;
  const m1 = now - 60 * 1000;

  const sActiveShell = { key: 'session:a1', name: 'sh-active', tmuxSession: 'sh-active', kind: 'shell', status: 'idle', activityAt: m1, clients: 0 };
  const sIdleShell = { key: 'session:a2', name: 'sh-idle', tmuxSession: 'sh-idle', kind: 'shell', status: 'idle', activityAt: h49, clients: 0 };
  const sGraceShell = { key: 'session:a3', name: 'sh-grace', tmuxSession: 'sh-grace', kind: 'shell', status: 'idle', activityAt: h60, clients: 0 };

  const cands = computeAutoHideCandidates({
    sessions: [sActiveShell, sIdleShell, sGraceShell],
    teams: {},
    hiddenSet: new Set(),
    unhiddenAtMap: {
      'sh-active': h49,
      'sh-idle': h49,
      'sh-grace': h1,
    },
    now,
    idleMs: DEFAULT_AUTO_HIDE_IDLE_USER_MS,
  });
  assert.deepEqual(cands.map((c) => c.hideId), ['sh-idle']);
});

test('T-131 ①: stale auto-retire skips when live disappears before timer fires, keeping member unretired and worktree intact', async (t) => {
  const tmpRepoParent = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t131-wt-'));
  const repoDir = path.join(tmpRepoParent, 'repo');
  initTempGitRepo(repoDir);
  const realWtBase = path.join(os.homedir(), '.fmux-worktrees');
  fs.mkdirSync(realWtBase, { recursive: true });
  const tag = `t131-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const wtBranch = `fmux/${tag}-clean`;
  const wtPath = path.join(realWtBase, `${tag}-clean`);
  git(['worktree', 'add', '-b', wtBranch, wtPath, 'HEAD'], repoDir);

  t.after(() => {
    try { git(['worktree', 'remove', '--force', wtPath], repoDir); } catch {}
    fs.rmSync(wtPath, { recursive: true, force: true });
    try { git(['branch', '-D', wtBranch], repoDir); } catch {}
    fs.rmSync(tmpRepoParent, { recursive: true, force: true });
  });

  const sid = `session:${randomUUID()}`;
  const h = makeHarness(t, {
    projDir: repoDir,
    retireGraceMs: 60,
    initialPanes: [
      pane({ paneId: '%1', sessionName: 'w-vanish', logicalId: sid, hubLogicalId: sid, command: 'claude' }),
    ],
  });
  await h.registry.poll();

  const now = Date.now();
  const staleAt = now - 35 * 60 * 1000;
  const { team } = h.team.ensureTeam(h.project.id);
  team.members[sid] = {
    id: sid,
    name: 'w-vanish',
    agent: 'claude',
    spawnedBy: 'supervisor',
    retired: false,
    worktree: wtBranch,
    worktreePath: wtPath,
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  team.tasks.push({
    id: 'T-131-stale',
    title: 'stale blocked',
    status: 'blocked',
    assigneeId: sid,
    assigneeName: 'w-vanish',
    createdAt: staleAt,
    updatedAt: staleAt,
  });

  const live = h.registry.sessions.get(sid);
  live.status = 'idle';
  live.statusSince = staleAt;
  live.sentAt = 0;
  live.clients = 0;
  live.runningTasks = 0;
  live.footerTaskCount = 0;

  h.team.sweepPendingRetires({ now });
  // Session vanishes from registry before grace timer fires.
  h.registry.sessions.delete(sid);
  await wait(140);

  assert.equal(team.members[sid].retired, false, 'member must remain unretired when live vanished');
  assert.equal(fs.existsSync(wtPath), true, 'clean merged worktree must stay intact when live vanished');

  const directSkip = await h.team.retireWorker(h.project.id, sid, { auto: true, allowStaleTasks: true });
  assert.deepEqual({ ok: directSkip.ok, skipped: directSkip.skipped }, { ok: false, skipped: 'session_not_found' });

  // Restore live session: now stale auto-retire can succeed and remove the clean merged worktree.
  h.registry.sessions.set(sid, live);
  const doneRes = await h.team.retireWorker(h.project.id, sid, { auto: true, allowStaleTasks: true });
  assert.equal(doneRes.ok, true);
  assert.equal(team.members[sid].retired, true);
  assert.equal(fs.existsSync(wtPath), false);
});

test('T-131 ②: non-shell agent with no transcript/sentAt/member timestamps falls back to activityAt and sessionCreated', () => {
  const now = Date.now();
  const h60Sec = Math.floor((now - 60 * 60 * 60 * 1000) / 1000);
  const h50 = now - 50 * 60 * 60 * 1000;
  const m1 = now - 60 * 1000;

  const sActiveAgent = {
    key: 'session:b1',
    name: 'agent-active',
    tmuxSession: 'agent-active',
    kind: 'claude',
    status: 'idle',
    sessionCreated: h60Sec,
    activityAt: m1,
    clients: 0,
  };
  const sIdleAgent = {
    key: 'session:b2',
    name: 'agent-idle',
    tmuxSession: 'agent-idle',
    kind: 'claude',
    status: 'idle',
    sessionCreated: h60Sec,
    activityAt: h50,
    clients: 0,
  };

  const cands = computeAutoHideCandidates({
    sessions: [sActiveAgent, sIdleAgent],
    teams: {},
    hiddenSet: new Set(),
    now,
    idleMs: DEFAULT_AUTO_HIDE_IDLE_USER_MS,
  });
  assert.deepEqual(cands.map((c) => c.hideId), ['agent-idle']);
});
