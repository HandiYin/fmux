import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lookupConversation } from '../src/history.mjs';
import { collectAncestorPids, findSessionByAncestorPid } from '../src/router/control-api.mjs';
import { TeamCoordinator } from '../src/team.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

function setupIsolation(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-p0-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dirA = path.join(tmp, 'projA');
  const dirB = path.join(tmp, 'projB');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const leadA = session({ key: '%1', name: 'lead-a', tmuxSession: 'lead-a', kind: 'agy', cwd: dirA, status: 'idle' });
  const workerB = session({ key: '%2', name: 'worker-b', tmuxSession: 'worker-b', kind: 'agy', cwd: dirB, status: 'idle' });
  const h = harness({ sessions: [leadA, workerB] });
  const stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(stateDir);
  const projA = projectStore.add({ name: 'ProjA', rootCwd: dirA });
  const projB = projectStore.add({ name: 'ProjB', rootCwd: dirB });
  const team = new TeamCoordinator({
    router: h.router,
    projectStore,
    stateDir,
    modelSyncDelayMs: -1,
    watchdogIntervalMs: -1,
  });
  h.router.projectStore = projectStore;
  h.router.team = team;
  t.after(() => team.close());
  return { tmp, dirA, dirB, leadA, workerB, h, projectStore, projA, projB, team };
}

const is403 = (pattern) => (err) => {
  assert.equal(err?.statusCode, 403, `expected statusCode 403, got ${err?.statusCode}: ${err?.message}`);
  if (pattern) assert.match(err.message, pattern);
  return true;
};

test('P0-B1 helper: ancestor PID walk uses ppid up to 16 hops, is cycle-safe, and matches panePid/agentPid', () => {
  const tree = new Map([[100, 90], [90, 80], [80, 70], [70, 0]]);
  const readPpid = (pid) => tree.get(pid) || 0;
  assert.deepEqual(collectAncestorPids(100, { readPpid }), [100, 90, 80, 70]);

  const sessions = [
    { key: '%1', panePid: 70, agentPid: 75 },
    { key: '%2', panePid: 50, agentPid: 90 },
  ];
  // Nearest ancestor wins (90 belongs to %2 even though 70 belongs to %1).
  assert.equal(findSessionByAncestorPid(100, sessions, { readPpid })?.key, '%2');
  assert.equal(findSessionByAncestorPid(100, [sessions[0]], { readPpid })?.key, '%1');

  // Max depth: at most 16 ppid hops (self + 16 ancestors = 17 PIDs).
  const longChain = new Map();
  for (let pid = 500; pid > 400; pid--) longChain.set(pid, pid - 1);
  const walked = collectAncestorPids(500, { readPpid: (pid) => longChain.get(pid) || 0 });
  assert.equal(walked.length, 17);
  assert.equal(walked.at(-1), 484);

  // Self-cycle and dead processes terminate cleanly.
  assert.deepEqual(collectAncestorPids(7, { readPpid: () => 7 }), [7]);
  assert.equal(findSessionByAncestorPid(999, sessions, { readPpid: () => 0 }), null);
});

test('P0-B1: unknown or forged _callerPane fails closed with 403 instead of host privileges', async (t) => {
  const s = setupIsolation(t);
  const meta = { _callerPid: process.pid, _callerCwd: s.tmp };
  for (const pane of ['%999', 'ghost-session', 'missing-lead']) {
    await assert.rejects(() => s.h.router.api.ls({ _callerPane: pane, ...meta }), is403(/严格项目隔离拦截/));
    await assert.rejects(() => s.h.router.api.peek({ ref: 'worker-b', _callerPane: pane, ...meta }), is403(/严格项目隔离拦截/));
    await assert.rejects(() => s.h.router.api.send({ ref: 'worker-b', text: '偷窥', _callerPane: pane, ...meta }), is403(/严格项目隔离拦截/));
    await assert.rejects(
      () => s.h.router.api['team.status']({ project: s.projB.id, _callerPane: pane, ...meta }),
      is403(/严格项目隔离拦截/),
    );
  }
  assert.equal(s.h.tmux.sent.length, 0, 'rejected forged caller must not deliver any message');
});

test('P0-B1: empty _callerPane stays locked to the project found via /proc ancestor session (env -u bypass)', async (t) => {
  const s = setupIsolation(t);
  // The test process's parent (ppid) is an ancestor of _callerPid=process.pid, matching project A's pane.
  s.leadA.panePid = process.ppid;
  const meta = { _callerPane: '', _callerPid: process.pid, _callerCwd: s.tmp };

  const scoped = await s.h.router.api.ls(meta);
  assert.equal(scoped.some((x) => x.name === 'lead-a'), true, 'ancestor-scoped ls must include own project sessions');
  assert.equal(scoped.some((x) => x.name === 'worker-b'), false, 'ancestor-scoped ls must hide other project sessions');

  await assert.rejects(() => s.h.router.api.ls({ ...meta, all: true }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api.peek({ ref: 'worker-b', ...meta }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api.send({ ref: 'worker-b', text: '跨项目', ...meta }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api['team.status']({ ...meta, all: true }), is403(/严格项目隔离拦截/));
  await assert.rejects(
    () => s.h.router.api['team.status']({ project: s.projB.id, ...meta }),
    is403(/严格项目隔离拦截/),
  );
  assert.equal(s.h.tmux.sent.length, 0, 'scope-blocked send must not deliver anything');

  // Own project still works through the ancestor-derived scope.
  const ownTeam = await s.h.router.api['team.status']({ project: s.projA.id, ...meta });
  assert.ok(ownTeam, 'own project team status must remain accessible');
});

test('P0-B1: claimed _callerPane disagreeing with the ancestor session is rejected with 403', async (t) => {
  const s = setupIsolation(t);
  s.leadA.panePid = process.ppid;

  // Claiming project B's pane while the real process ancestor belongs to project A is forgery.
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: s.workerB.key, _callerPid: process.pid, _callerCwd: s.dirB }),
    is403(/不一致|伪造/),
  );
  await assert.rejects(
    () => s.h.router.api.peek({ ref: 'lead-a', _callerPane: s.workerB.key, _callerPid: process.pid }),
    is403(/不一致|伪造/),
  );

  // Matching claim + ancestor is accepted and remains scoped to project A.
  const scoped = await s.h.router.api.ls({ _callerPane: s.leadA.key, _callerPid: process.pid });
  assert.equal(scoped.some((x) => x.name === 'lead-a'), true);
  assert.equal(scoped.some((x) => x.name === 'worker-b'), false);
});

test('P0-B1: _callerCwd fallback binds callers inside a project root or its git worktree', async (t) => {
  const s = setupIsolation(t);
  const subA = path.join(s.dirA, 'nested', 'dir');
  fs.mkdirSync(subA, { recursive: true });

  // Project A git repo + linked worktree.
  execFileSync('git', ['init', '-q'], { cwd: s.dirA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: s.dirA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: s.dirA });
  fs.writeFileSync(path.join(s.dirA, 'a.txt'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: s.dirA });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: s.dirA });
  const wtA = path.join(s.tmp, 'projA-wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'p0-wt-test', wtA, 'HEAD'], { cwd: s.dirA });

  for (const cwd of [s.dirA, subA, wtA]) {
    const meta = { _callerPane: '', _callerPid: process.pid, _callerCwd: cwd };
    const scoped = await s.h.router.api.ls(meta);
    assert.equal(scoped.some((x) => x.name === 'lead-a'), true, `cwd fallback must include project A for ${cwd}`);
    assert.equal(scoped.some((x) => x.name === 'worker-b'), false, `cwd fallback must hide project B for ${cwd}`);
    await assert.rejects(() => s.h.router.api.ls({ ...meta, all: true }), is403(/严格项目隔离拦截/));
    await assert.rejects(() => s.h.router.api.peek({ ref: 'worker-b', ...meta }), is403(/严格项目隔离拦截/));
  }
});

test('P0-B1: host human with no pane, no matching ancestor, and non-project cwd still has host access', async (t) => {
  const s = setupIsolation(t);
  const hostMeta = { _callerPane: '', _callerPid: process.pid, _callerCwd: s.tmp };
  for (const params of [{}, hostMeta]) {
    const list = await s.h.router.api.ls(params);
    assert.equal(list.some((x) => x.name === 'lead-a'), true);
    assert.equal(list.some((x) => x.name === 'worker-b'), true);
    const allList = await s.h.router.api.ls({ ...params, all: true });
    assert.equal(allList.length, 2);
  }
  const peekB = await s.h.router.api.peek({ ref: 'worker-b', ...hostMeta });
  assert.equal(peekB.name, 'worker-b');
});

test('P0-C1: new --resume cannot cross project boundaries by ID, title, or exactResume, while own-project resume works', async (t) => {
  const s = setupIsolation(t);
  const convA = {
    agent: 'claude',
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    title: 'ProjA 历史对话',
    cwd: s.dirA,
    updatedAt: Date.now() - 1000,
    lastPrompt: '',
  };
  const convB = {
    agent: 'claude',
    id: 'bbbbbbbb-2222-4222-8222-222222222222',
    title: 'ProjB 历史对话',
    cwd: s.dirB,
    updatedAt: Date.now() - 2000,
    lastPrompt: '',
  };
  s.h.router.history.lookupConversation = (ref, opts = {}) => lookupConversation(ref, { ...opts, list: [convA, convB] });
  s.h.router.history.recentConversations = () => [convA, convB];

  const callerMeta = { _callerPane: s.leadA.key };
  const createdBefore = s.h.tmux.created.length;
  const attachedBefore = s.h.store.get('attached') || null;

  const blockedCases = [
    { name: 'cross-id', resume: `claude:${convB.id}`, cwd: '' },
    { name: 'cross-id-cwd-a', resume: `claude:${convB.id}`, cwd: s.dirA },
    { name: 'cross-title', resume: convB.title, cwd: '' },
    { name: 'cross-exact', resume: `claude:${convB.id}`, exactResume: true, cwd: '' },
    { name: 'cross-fuzzy', resume: 'ProjB', cwd: '' },
  ];
  for (const bad of blockedCases) {
    await assert.rejects(
      () => s.h.router.api.new({ ...callerMeta, agent: 'claude', attach: true, ...bad }),
      is403(/严格项目隔离拦截/),
      JSON.stringify(bad),
    );
  }
  assert.equal(s.h.tmux.created.length, createdBefore, 'blocked cross-project resume must never create a tmux session');
  assert.deepEqual(s.h.store.get('attached') || null, attachedBefore, 'blocked cross-project resume must never attach/switch');
  assert.equal(s.h.router.registry.list().some((x) => x.tmuxSession === 'cross-id'), false);

  // Own-project resume by ID is allowed and lands in project A's directory.
  const own = await s.h.router.api.new({
    ...callerMeta,
    name: 'own-resume',
    agent: 'claude',
    resume: `claude:${convA.id}`,
    attach: false,
  });
  assert.equal(s.h.tmux.created.length, createdBefore + 1);
  assert.equal(s.h.tmux.created.at(-1).name, 'own-resume');
  assert.equal(s.h.tmux.created.at(-1).cwd, s.dirA);
  assert.match(s.h.tmux.created.at(-1).command, /-r aaaaaaaa-1111-4111-8111-111111111111/);
  assert.equal(s.h.router.registry.sessions.get(own.key)?.cwd, s.dirA);
  assert.equal(s.projectStore.resolveForSession(s.h.router.registry.sessions.get(own.key))?.projectId, s.projA.id);

  // Own-project resume by title is also allowed.
  await s.h.router.api.new({ ...callerMeta, name: 'own-title', agent: 'claude', resume: convA.title, attach: false });
  assert.equal(s.h.tmux.created.at(-1).name, 'own-title');
  assert.equal(s.h.tmux.created.at(-1).cwd, s.dirA);
});

test('P0-B1: stale _callerPane from shared daemon (e.g. codex app-server) binds to _callerCwd project scope, never host', async (t) => {
  const s = setupIsolation(t);
  // Stale pane (%27) with no tmux ancestor, running inside project A cwd:
  // allowed for project A operations, strictly blocked from project B and host ls --all.
  const staleInProjA = { _callerPane: '%27', _callerCwd: s.dirA };
  const lsA = await s.h.router.api.ls(staleInProjA);
  assert.deepEqual(lsA.map((x) => x.name), ['lead-a']);
  const stA = await s.h.router.api['team.status']({ ...staleInProjA, project: s.projA.id });
  assert.equal(stA.projectId, s.projA.id);
  await assert.rejects(() => s.h.router.api['team.status']({ ...staleInProjA, project: s.projB.id }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api.ls({ ...staleInProjA, all: true }), is403(/严格项目隔离拦截/));

  // Stale pane outside any registered project must still fail closed with 403.
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: '%27', _callerCwd: s.outsideDir }),
    is403(/严格项目隔离拦截/),
  );
});

test('T-66: authorized super-admin verified by real ancestor PID can cross project boundaries', async (t) => {
  const s = setupIsolation(t);
  s.leadA.panePid = process.ppid;
  const res = s.projectStore.setSuperadmin(s.leadA, true);
  assert.equal(res.ok, true);
  assert.equal(res.enabled, true);
  assert.equal(s.projectStore.isSuperadmin(s.leadA), true);
  assert.deepEqual(s.projectStore.listSuperadmins(), [res.id]);

  const meta = { _callerPane: s.leadA.key, _callerPid: process.pid, _callerCwd: s.dirA };
  const all = await s.h.router.api.ls({ ...meta, all: true });
  assert.deepEqual(all.map((x) => x.name).sort(), ['lead-a', 'worker-b']);

  const teamB = await s.h.router.api['team.status']({ ...meta, project: s.projB.id });
  assert.equal(teamB.projectId, s.projB.id);

  const peekB = await s.h.router.api.peek({ ref: 'worker-b', ...meta });
  assert.equal(peekB.name, 'worker-b');

  await s.h.router.api.send({ ref: 'worker-b', text: 'superadmin ping', ...meta });
  assert.equal(s.h.tmux.sent.at(-1)?.[0], s.workerB.key);
});

test('T-66: project B process forging a super-admin _callerPane is still rejected with 403', async (t) => {
  const s = setupIsolation(t);
  s.leadA.panePid = 99999999;
  s.workerB.panePid = process.ppid;
  s.projectStore.setSuperadmin(s.leadA, true);
  const meta = { _callerPane: s.leadA.key, _callerPid: process.pid, _callerCwd: s.dirB };
  await assert.rejects(() => s.h.router.api.ls({ ...meta, all: true }), is403(/不一致|伪造/));
  await assert.rejects(() => s.h.router.api.peek({ ref: s.leadA.key, ...meta }), is403(/不一致|伪造/));
  await assert.rejects(() => s.h.router.api['team.status']({ ...meta, project: s.projA.id }), is403(/不一致|伪造/));
  assert.equal(s.h.tmux.sent.length, 0, 'forged super-admin caller must not deliver any message');

  // Even without an ancestor match, a PID-bearing super-admin claim fails closed.
  s.workerB.panePid = 99999998;
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: s.leadA.key, _callerPid: process.pid, all: true }),
    is403(/未通过进程祖先校验/),
  );
});

test('T-66: revoking super-admin restores strict project isolation immediately', async (t) => {
  const s = setupIsolation(t);
  s.leadA.panePid = process.ppid;
  s.projectStore.setSuperadmin(s.leadA, true);
  const meta = { _callerPane: s.leadA.key, _callerPid: process.pid, _callerCwd: s.dirA };
  assert.equal((await s.h.router.api.ls({ ...meta, all: true })).length, 2);

  const off = s.projectStore.setSuperadmin(s.leadA, false);
  assert.equal(off.enabled, false);
  assert.equal(s.projectStore.isSuperadmin(s.leadA), false);
  assert.deepEqual(s.projectStore.listSuperadmins(), []);

  await assert.rejects(() => s.h.router.api.ls({ ...meta, all: true }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api['team.status']({ ...meta, project: s.projB.id }), is403(/严格项目隔离拦截/));
  await assert.rejects(() => s.h.router.api.peek({ ref: 'worker-b', ...meta }), is403(/严格项目隔离拦截/));
  const scoped = await s.h.router.api.ls(meta);
  assert.deepEqual(scoped.map((x) => x.name), ['lead-a']);
});

test('T-70 P0-1: superadmin identity uses stable session ID only; display/tmux renames cannot hijack', async (t) => {
  const s = setupIsolation(t);
  const res = s.projectStore.setSuperadmin(s.leadA, true);
  assert.equal(res.id, s.leadA.key, 'must persist the stable key, not the mutable display name');
  assert.equal(s.projectStore.isSuperadmin(s.leadA), true);

  // Another session (or any session with only a display name) adopting the same name/tmuxSession must never match.
  assert.equal(
    s.projectStore.isSuperadmin({ key: '%999', name: s.leadA.name, tmuxSession: s.leadA.tmuxSession }),
    false,
    'renamed impostor session must not inherit superadmin',
  );
  assert.equal(s.projectStore.isSuperadmin({ key: '%999', tmuxSession: s.leadA.name }), false);
  assert.equal(s.projectStore.isSuperadmin({ name: s.leadA.name, tmuxSession: s.leadA.tmuxSession }), false);
  assert.equal(s.projectStore.isSuperadmin(s.leadA.name), false);

  // Renaming the real superadmin session keeps the same stable identity and privileges.
  const renamed = { ...s.leadA, name: 'renamed-ops', tmuxSession: 'renamed-ops' };
  assert.equal(s.projectStore.isSuperadmin(renamed), true);

  // Stable logical/hub identity takes precedence over display names.
  const logical = {
    key: '%123',
    hubLogicalId: 'session:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    logicalId: 'agy:ignored',
    name: 'ops-logical',
    tmuxSession: 'ops-logical',
  };
  const logicalRes = s.projectStore.setSuperadmin(logical, true);
  assert.equal(logicalRes.id, logical.hubLogicalId);
  assert.equal(s.projectStore.isSuperadmin({ key: '%124', hubLogicalId: logical.hubLogicalId, name: 'impostor' }), true);

  assert.throws(
    () => s.projectStore.setSuperadmin({ name: 'display-only', tmuxSession: 'display-only' }, true),
    (err) => err?.status === 400,
  );
});

test('T-70 P0-2: superadmin claim without matching ancestor PID is never granted host scope', async (t) => {
  const s = setupIsolation(t);
  s.leadA.panePid = process.ppid;
  s.projectStore.setSuperadmin(s.leadA, true);

  // 1) Omitting _callerPid must NOT bypass the /proc ancestor gate, even with a valid superadmin pane.
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: s.leadA.key, all: true }),
    is403(/未通过进程祖先校验/),
  );
  await assert.rejects(
    () => s.h.router.api['team.status']({ _callerPane: s.leadA.key, project: s.projB.id }),
    is403(/未通过进程祖先校验/),
  );
  // Ordinary scoped read without all should also fail closed rather than silently escalate.
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: s.leadA.key }),
    is403(/未通过进程祖先校验/),
  );

  // 2) A real ancestor PID belonging to a non-superadmin session must not confer superadmin powers.
  s.leadA.panePid = 99999999;
  s.workerB.panePid = process.ppid;
  const workerMeta = { _callerPane: '', _callerPid: process.pid, _callerCwd: s.dirB };
  const scoped = await s.h.router.api.ls(workerMeta);
  assert.deepEqual(scoped.map((x) => x.name), ['worker-b'], 'ancestor non-superadmin stays scoped to its own project');
  await assert.rejects(
    () => s.h.router.api.ls({ ...workerMeta, all: true }),
    is403(/严格项目隔离拦截/),
  );
  await assert.rejects(
    () => s.h.router.api.peek({ ref: s.leadA.key, ...workerMeta }),
    is403(/严格项目隔离拦截/),
  );
  // Claiming the superadmin pane while ancestry resolves to project B is reported as forgery.
  await assert.rejects(
    () => s.h.router.api.ls({ _callerPane: s.leadA.key, _callerPid: process.pid, all: true }),
    is403(/不一致|伪造/),
  );
  assert.equal(s.h.tmux.sent.length, 0, 'rejected superadmin elevation must not deliver any message');

  // 3) Sanity: restoring the true ancestor for the superadmin pane grants host scope again.
  s.leadA.panePid = process.ppid;
  s.workerB.panePid = 99999998;
  const all = await s.h.router.api.ls({ _callerPane: s.leadA.key, _callerPid: process.pid, all: true });
  assert.deepEqual(all.map((x) => x.name).sort(), ['lead-a', 'worker-b']);
});
