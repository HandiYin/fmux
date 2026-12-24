import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { callControl, startControl } from '../src/control.mjs';
import { parseJsonLinesWithOffsets, readTailSliceWithMeta } from '../src/jsonl.mjs';
import { adapters, lastTurnsWithMeta } from '../src/transcript.mjs';
import { startWebServer } from '../src/web.mjs';
import { createKeyResultsStore, KeyResultError, keyResultSessionIdentity } from '../src/web/key-results.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const is403 = (re) => (err) => {
  assert.equal(err?.statusCode, 403, `expected 403, got ${err?.statusCode}: ${err?.message}`);
  if (re) assert.match(String(err.message || ''), re);
  return true;
};

function makeTmp(t, prefix = 'fmux-kr-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('KeyResults store: atomic persistence, reload recovery, dedup idempotency, composite counts, and project delete cleanup', (t) => {
  const tmp = makeTmp(t);
  const stateDir = path.join(tmp, 'state');
  const videoPath = path.join(tmp, 'demo.mp4');
  const docPath = path.join(tmp, 'report.md');
  fs.writeFileSync(videoPath, 'fake video');
  fs.writeFileSync(docPath, '# Report\n');

  let changes = 0;
  const store = createKeyResultsStore(stateDir, { onChange: () => { changes += 1; } });

  const r1 = store.add({
    projectId: 'proj-a',
    sessionId: 'logical:s1',
    sessionName: 'worker-1',
    scope: 'session',
    title: 'Demo Video',
    target: videoPath,
    note: 'v1',
    sourceTurn: {
      eventId: 'ev-123',
      byteOffset: 42,
      absTurnIndex: 3,
      transcriptPath: '/tmp/t.jsonl',
      promptHead: 'p'.repeat(200),
      textHead: 't'.repeat(200),
      extraIgnored: 'should-be-dropped',
    },
  });
  assert.equal(r1.created, true);
  assert.equal(r1.item.kind, 'video');
  assert.equal(r1.item.targetType, 'file');
  assert.equal(r1.item.sourceTurn.anchorKind, 'event_id');
  assert.equal(r1.item.sourceTurn.promptHead.length, 120);
  assert.equal(r1.item.sourceTurn.textHead.length, 120);
  assert.equal('extraIgnored' in r1.item.sourceTurn, false);

  // Dedup idempotency on same (projectId, sessionId, scope, normalizedTarget)
  const r2 = store.add({
    projectId: 'proj-a',
    sessionId: 'logical:s1',
    scope: 'session',
    title: 'Demo Video v2',
    target: videoPath,
    note: 'updated note',
    pinned: true,
  });
  assert.equal(r2.created, false);
  assert.equal(r2.item.id, r1.item.id);
  assert.equal(r2.item.title, 'Demo Video v2');
  assert.equal(r2.item.note, 'updated note');
  assert.equal(r2.item.pinned, true);

  // Project-scoped doc
  store.add({
    projectId: 'proj-a',
    sessionId: 'logical:s1',
    scope: 'project',
    title: 'Report',
    target: `${docPath}#L10-L20`,
  });

  // Standalone item
  store.add({
    projectId: '',
    sessionId: 'logical:solo',
    scope: 'session',
    title: 'Standalone Link',
    target: 'https://example.com/result',
  });

  assert.ok(changes >= 4);

  // Verify empty projectId never wildcards in scope='all'
  assert.deepEqual(store.list({ projectId: '', sessionId: '', scope: 'all' }), []);
  assert.equal(store.list({ projectId: '', sessionId: 'logical:solo', scope: 'all' }).length, 1);
  assert.equal(store.list({ projectId: 'proj-a', sessionId: '', scope: 'session' }).length, 0);

  // File exists with mode 0600 and survives reload
  const persistedFile = path.join(stateDir, 'key-results.json');
  assert.equal(fs.statSync(persistedFile).mode & 0o777, 0o600);
  const reloaded = createKeyResultsStore(stateDir);
  const snap = reloaded.countsSnapshot();
  assert.equal(snap.counts.byProject['proj-a'], 2);
  assert.equal(snap.counts.bySession['proj-a::logical:s1'], 2);
  assert.equal(snap.counts.bySession['::logical:solo'], 1);

  // Line anchor preserved
  const docItems = reloaded.list({ projectId: 'proj-a', scope: 'project' });
  assert.equal(docItems.length, 1);
  assert.equal(docItems[0].kind, 'doc');
  assert.match(docItems[0].target, /report\.md#L10-L20$/);

  // Delete project cleans only proj-a
  assert.equal(reloaded.deleteProject('proj-a'), 2);
  assert.equal(reloaded.list({ projectId: 'proj-a', scope: 'all' }).length, 0);
  assert.equal(reloaded.list({ projectId: '', sessionId: 'logical:solo', scope: 'all' }).length, 1);
});

test('KeyResults store: URL protocol allowlist and secret path blocking', (t) => {
  const tmp = makeTmp(t);
  const store = createKeyResultsStore('/nonexistent');

  for (const badUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'blob:https://example.com/1234',
    'file:///tmp/test\0.txt',
  ]) {
    assert.throws(
      () => store.add({ projectId: 'p1', sessionId: 's1', target: badUrl }),
      (err) => err instanceof KeyResultError && err.status === 400,
      `should reject ${badUrl}`,
    );
  }

  for (const badPath of [
    path.join(tmp, '.env'),
    path.join(tmp, '.env.local'),
    path.join(os.homedir(), '.ssh', 'id_rsa'),
    path.join(os.homedir(), '.config', 'fmux', 'config.json'),
    path.join(tmp, 'secret.pem'),
  ]) {
    assert.throws(
      () => store.add({ projectId: 'p1', sessionId: 's1', target: badPath }),
      (err) => err instanceof KeyResultError && err.status === 400,
      `should block secret path ${badPath}`,
    );
  }

  // Valid http/https URLs succeed
  const okUrl = store.add({ projectId: 'p1', sessionId: 's1', target: 'https://example.com/page?a=1' });
  assert.equal(okUrl.item.targetType, 'url');
  assert.equal(okUrl.item.kind, 'link');
});

test('KeyResults CLI isolation matrix: 2 standalone sessions + 1 project session + superadmin/host', async (t) => {
  const tmp = makeTmp(t);
  const dirP1 = path.join(tmp, 'proj1');
  const dirS1 = path.join(tmp, 'solo1');
  const dirS2 = path.join(tmp, 'solo2');
  fs.mkdirSync(dirP1, { recursive: true });
  fs.mkdirSync(dirS1, { recursive: true });
  fs.mkdirSync(dirS2, { recursive: true });

  const s1 = session({ key: '%1', paneId: '%1', name: 'solo-1', tmuxSession: 'solo-1', kind: 'agy', cwd: dirS1, transcript: '', panePid: 1001, sessionCreated: 100 });
  const s2 = session({ key: '%2', paneId: '%2', name: 'solo-2', tmuxSession: 'solo-2', kind: 'agy', cwd: dirS2, transcript: '', panePid: 1002, sessionCreated: 100 });
  const s3 = session({ key: '%3', paneId: '%3', name: 'proj-s3', tmuxSession: 'proj-s3', kind: 'agy', cwd: dirP1, transcript: '', panePid: 1003, sessionCreated: 100 });
  const superSess = session({ key: '%4', paneId: '%4', name: 'admin-s', tmuxSession: 'admin-s', kind: 'agy', cwd: tmp, transcript: '', panePid: process.pid, sessionCreated: 100 });

  const h = harness({ sessions: [s1, s2, s3, superSess] });
  const stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(stateDir);
  const p1 = projectStore.add({ name: 'P1', rootCwd: dirP1 });
  projectStore.setSuperadmin(superSess, true, { callerPid: process.pid });
  const krStore = createKeyResultsStore(stateDir);

  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;

  const ppidMap = new Map([
    [2001, 1001], // s1 child -> s1.panePid
    [2002, 1002], // s2 child -> s2.panePid
    [2003, 1003], // s3 child -> s3.panePid
    [3000, 1],    // real host CLI process -> init
    [4000, 1],    // unrelated live process -> init
    [process.pid, 1],
  ]);
  h.router._krReadPpid = (pid) => ppidMap.get(Number(pid)) || 0;

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const ctxFor = (pid, cwd, inTmux = false) => ({ peer: { pid, uid, gid: uid, cwd, inTmux } });

  const asS1 = { _callerPane: '%1', _callerPid: 2001, _callerCwd: dirS1 };
  const asS2 = { _callerPane: '%2', _callerPid: 2002, _callerCwd: dirS2 };
  const asS3 = { _callerPane: '%3', _callerPid: 2003, _callerCwd: dirP1 };
  const asSuperVerified = { _callerPane: '%4', _callerPid: process.pid, _callerCwd: tmp };
  const asSuperUnverified = { _callerPane: '%4', _callerCwd: tmp };
  const asHost = { _callerPid: 3000, _callerCwd: tmp, _crossProject: true };

  const cS1 = ctxFor(2001, dirS1, true);
  const cS2 = ctxFor(2002, dirS2, true);
  const cS3 = ctxFor(2003, dirP1, true);
  const cSuper = ctxFor(process.pid, tmp, true);
  const cHost = ctxFor(3000, tmp, false);

  // Each creates its own KR
  const k1 = await h.router.api['kr.add']({ ...asS1, target: 'https://example.com/s1', title: 'S1' }, cS1);
  const k2 = await h.router.api['kr.add']({ ...asS2, target: 'https://example.com/s2', title: 'S2' }, cS2);
  const k3 = await h.router.api['kr.add']({ ...asS3, target: 'https://example.com/p1', title: 'P1', scope: 'project' }, cS3);

  // S1 can list only its own
  const s1List = await h.router.api['kr.list'](asS1, cS1);
  assert.deepEqual(s1List.items.map((x) => x.id), [k1.item.id]);

  // S1 cannot query P1, cannot query S2, cannot add to P1 or scope=project, cannot update/rm S2 or P1
  await assert.rejects(() => h.router.api['kr.list']({ ...asS1, project: p1.id }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.list']({ ...asS1, session: 'solo-2' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.list']({ ...asS1, scope: 'project' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.add']({ ...asS1, project: p1.id, target: 'https://example.com/x' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.add']({ ...asS1, scope: 'project', target: 'https://example.com/x' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.update']({ ...asS1, id: k2.item.id, title: 'hack' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.rm']({ ...asS1, id: k2.item.id }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.update']({ ...asS1, id: k3.item.id, title: 'hack' }, cS1), is403());
  await assert.rejects(() => h.router.api['kr.rm']({ ...asS1, id: k3.item.id }, cS1), is403());

  // S3 (project P1) cannot read/write S1 or S2
  await assert.rejects(() => h.router.api['kr.list']({ ...asS3, session: 'solo-1' }, cS3), is403());
  await assert.rejects(() => h.router.api['kr.update']({ ...asS3, id: k1.item.id, title: 'hack' }, cS3), is403());
  await assert.rejects(() => h.router.api['kr.rm']({ ...asS3, id: k2.item.id }, cS3), is403());

  // Forged pane & unverified superadmin fail closed 403
  await assert.rejects(() => h.router.api['kr.list']({ _callerPane: '%999', _callerPid: 4000, _callerCwd: tmp }, ctxFor(4000, tmp, true)), is403());
  await assert.rejects(() => h.router.api['kr.list'](asSuperUnverified), is403());

  // C-09 P0 regression: missing ctx.peer -> ALL 403
  for (const badAuth of [
    {},
    { _callerCwd: tmp },
    { _callerPid: 0, _callerCwd: tmp },
    { _callerPid: 99999, _callerCwd: tmp },
    { _callerPid: 3000 },
    { _callerPid: 3000, _callerCwd: tmp, _crossProject: true },
  ]) {
    await assert.rejects(() => h.router.api['kr.list'](badAuth), is403());
    await assert.rejects(() => h.router.api['kr.add']({ ...badAuth, target: 'https://example.com/nope' }), is403());
    await assert.rejects(() => h.router.api['kr.update']({ ...badAuth, id: k1.item.id, title: 'nope' }), is403());
    await assert.rejects(() => h.router.api['kr.rm']({ ...badAuth, id: k1.item.id }), is403());
  }

  // C-09 P0 regression: self-reported _callerPane / _callerPid mismatch against peer.pid -> ALL 403
  for (const spoof of [
    { params: { _callerPane: '%1', _callerCwd: dirS1 }, ctx: ctxFor(4000, dirS1, true) },
    { params: { _callerPane: '%1', _callerPid: 2001, _callerCwd: dirS1 }, ctx: ctxFor(4000, dirS1, true) },
    { params: { _callerPane: '%3', _callerCwd: dirP1 }, ctx: ctxFor(4000, dirP1, true) },
    { params: { _callerPane: '%1', _callerPid: 2002, _callerCwd: dirS1 }, ctx: ctxFor(2001, dirS1, true) },
    { params: { _callerPid: 3000, _callerCwd: dirP1, _crossProject: true }, ctx: ctxFor(3000, tmp, false) },
  ]) {
    await assert.rejects(() => h.router.api['kr.list'](spoof.params, spoof.ctx), is403());
    await assert.rejects(() => h.router.api['kr.add']({ ...spoof.params, target: 'https://example.com/spoof' }, spoof.ctx), is403());
    await assert.rejects(() => h.router.api['kr.update']({ ...spoof.params, id: k1.item.id, title: 'spoof' }, spoof.ctx), is403());
    await assert.rejects(() => h.router.api['kr.rm']({ ...spoof.params, id: k1.item.id }, spoof.ctx), is403());
  }

  const verifiedHostPids = new Set([3000]);
  h.router.authorizeKrHost = (peer) => verifiedHostPids.has(peer?.pid);

  // Verified superadmin & explicit host CLI (peer.inTmux === false && _crossProject === true && authorizeKrHost) can see all
  const superList = await h.router.api['kr.list'](asSuperVerified, cSuper);
  assert.equal(superList.items.length, 3);
  const hostList = await h.router.api['kr.list'](asHost, cHost);
  assert.equal(hostList.items.length, 3);
});

test('KeyResults real Unix socket SO_PEERCRED: ancestry completeness, server host auth (token & hook), and cross-project gate', async (t) => {
  const tmp = makeTmp(t);
  const stateDir = path.join(tmp, 'state');
  const sockPath = path.join(tmp, 'control.sock');
  const hostSockPath = path.join(tmp, 'control-host.sock');
  const projDir = path.join(tmp, 'proj-seed');
  fs.mkdirSync(projDir, { recursive: true });

  const projectStore = createProjectStore(stateDir);
  const krStore = createKeyResultsStore(stateDir);
  const seededProj = projectStore.add({ name: 'SeedProj', rootCwd: projDir });
  const seededProjKr = krStore.add({
    projectId: seededProj.id,
    sessionId: 'logical:seed-p',
    scope: 'project',
    target: 'https://example.com/seed-proj',
    title: 'Seed Project KR',
  });
  const seededSoloKr = krStore.add({
    projectId: '',
    sessionId: 'logical:seed-solo',
    scope: 'session',
    target: 'https://example.com/seed-solo',
    title: 'Seed Solo KR',
  });

  const h = harness({ sessions: [] });
  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;

  const HOST_TOKEN = 'super-secret-host-admin-token-2026';
  h.router.krHostAdminToken = HOST_TOKEN;

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  let injectedInTmux = false;
  let customPpidFn = () => 1;
  h.router._krReadPpid = (pid) => customPpidFn(pid);

  const server = startControl({
    socket: sockPath,
    methods: h.router.api,
  });
  const hostServer = startControl({
    socket: hostSockPath,
    methods: h.router.api,
    readPeerCred: () => ({ pid: process.pid, uid, gid: uid, cwd: tmp, inTmux: injectedInTmux }),
  });
  t.after(() => {
    try { server.close(); } catch {}
    try { hostServer.close(); } catch {}
  });
  await new Promise((r) => setTimeout(r, 30));

  const assertSeededIntact = () => {
    const all = krStore.listAll();
    assert.equal(all.length, 2);
    assert.equal(krStore.get(seededProjKr.item.id)?.title, 'Seed Project KR');
    assert.equal(krStore.get(seededSoloKr.item.id)?.title, 'Seed Solo KR');
  };

  // 1) Spoofing another live PID (process.ppid) over REAL Unix socket SO_PEERCRED -> ALL 403
  const fakePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
  await assert.rejects(() => callControl(sockPath, 'kr.list', { _callerPid: fakePid, _crossProject: true, _hostAdminToken: HOST_TOKEN }), /PID 不一致|严格项目隔离/);
  await assert.rejects(() => callControl(sockPath, 'kr.add', { _callerPid: fakePid, _crossProject: true, _hostAdminToken: HOST_TOKEN, project: seededProj.id, scope: 'project', target: 'https://example.com/nope' }), /严格项目隔离/);
  await assert.rejects(() => callControl(sockPath, 'kr.rm', { _callerPid: fakePid, _crossProject: true, _hostAdminToken: HOST_TOKEN, id: seededProjKr.item.id }), /严格项目隔离/);
  assertSeededIntact();

  // 2) Test A: Truncated (>64 hops), cyclic, and unreadable ancestry chains MUST fail closed even with _crossProject + valid token!
  const ancestryCases = [
    ['truncated', (pid) => (pid === process.pid ? 50000 : (pid >= 50000 && pid < 50100 ? pid + 1 : 1))],
    ['cyclic', (pid) => (pid === process.pid ? 60001 : (pid === 60001 ? 60002 : 60001))],
    ['unreadable', () => 0],
    ['throwing', () => { throw new Error('EACCES'); }],
  ];
  for (const [label, fn] of ancestryCases) {
    customPpidFn = fn;
    const reqBase = { _callerPid: process.pid, _callerCwd: tmp, _crossProject: true, _hostAdminToken: HOST_TOKEN };
    await assert.rejects(() => callControl(hostSockPath, 'kr.list', reqBase), /祖先链|严格项目隔离/, `${label} list must 403`);
    await assert.rejects(() => callControl(hostSockPath, 'kr.add', { ...reqBase, project: seededProj.id, scope: 'project', target: `https://example.com/${label}` }), /祖先链|严格项目隔离/, `${label} add must 403`);
    await assert.rejects(() => callControl(hostSockPath, 'kr.update', { ...reqBase, id: seededProjKr.item.id, title: 'hack' }), /祖先链|严格项目隔离/, `${label} update must 403`);
    await assert.rejects(() => callControl(hostSockPath, 'kr.rm', { ...reqBase, id: seededSoloKr.item.id }), /祖先链|严格项目隔离/, `${label} rm must 403`);
    assertSeededIntact();
  }

  // Restore clean complete ancestry (pid -> 1)
  customPpidFn = () => 1;

  // 3) Test B: Complete ancestry + inTmux=false + non-project cwd + _crossProject=true, WITHOUT valid server host auth -> ALL 403
  for (const badToken of [undefined, '', 'short', 'wrong-token-of-sufficient-length-9999']) {
    const reqBase = {
      _callerPid: process.pid,
      _callerCwd: tmp,
      _crossProject: true,
      ...(badToken !== undefined ? { _hostAdminToken: badToken } : {}),
    };
    await assert.rejects(() => callControl(hostSockPath, 'kr.list', reqBase), /宿主授权|严格项目隔离/);
    await assert.rejects(() => callControl(hostSockPath, 'kr.add', { ...reqBase, project: seededProj.id, scope: 'project', target: 'https://example.com/unauth' }), /宿主授权|严格项目隔离/);
    await assert.rejects(() => callControl(hostSockPath, 'kr.update', { ...reqBase, id: seededProjKr.item.id, title: 'hack' }), /宿主授权|严格项目隔离/);
    await assert.rejects(() => callControl(hostSockPath, 'kr.rm', { ...reqBase, id: seededSoloKr.item.id }), /宿主授权|严格项目隔离/);
    assertSeededIntact();
  }

  // 4) Valid token WITHOUT explicit _crossProject intent -> STILL 403!
  await assert.rejects(
    () => callControl(hostSockPath, 'kr.list', { _callerPid: process.pid, _callerCwd: tmp, _hostAdminToken: HOST_TOKEN }),
    /--cross-project|严格项目隔离/
  );

  // 5) Session process (inTmux: true) WITH _crossProject AND valid token -> STILL 403!
  injectedInTmux = true;
  await assert.rejects(
    () => callControl(hostSockPath, 'kr.list', { _callerPid: process.pid, _callerCwd: tmp, _crossProject: true, _hostAdminToken: HOST_TOKEN }),
    /非会话进程|严格项目隔离/
  );

  // 6) Test C (token): Legitimate non-tmux host + _crossProject + valid krHostAdminToken -> full CRUD works!
  injectedInTmux = false;
  const hostAuthToken = { _callerPid: process.pid, _callerCwd: tmp, _crossProject: true, _hostAdminToken: HOST_TOKEN };
  const added = await callControl(hostSockPath, 'kr.add', {
    ...hostAuthToken,
    project: seededProj.id,
    scope: 'project',
    target: 'https://example.com/host-ok',
    title: 'Host Allowed',
  });
  assert.equal(added.created, true);
  const listed = await callControl(hostSockPath, 'kr.list', hostAuthToken);
  assert.equal(listed.items.length, 3);
  const updated = await callControl(hostSockPath, 'kr.update', { ...hostAuthToken, id: added.item.id, title: 'Host Updated' });
  assert.equal(updated.item.title, 'Host Updated');
  const removed = await callControl(hostSockPath, 'kr.rm', { ...hostAuthToken, id: added.item.id });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, added.item.id);
  assertSeededIntact();

  // 7) Test C (hook): Server authorizeKrHost hook grants host mode even without token (full CRUD)
  h.router.krHostAdminToken = '';
  h.router.authorizeKrHost = (peer) => peer?.pid === process.pid && peer?.inTmux === false;
  const hookAuth = { _callerPid: process.pid, _callerCwd: tmp, _crossProject: true };
  const hookAdded = await callControl(hostSockPath, 'kr.add', {
    ...hookAuth,
    project: seededProj.id,
    scope: 'project',
    target: 'https://example.com/hook-ok',
    title: 'Hook Allowed',
  });
  assert.equal(hookAdded.created, true);
  const hookList = await callControl(hostSockPath, 'kr.list', hookAuth);
  assert.equal(hookList.items.length, 3);
  const hookUpdated = await callControl(hostSockPath, 'kr.update', {
    ...hookAuth,
    id: hookAdded.item.id,
    title: 'Hook Updated',
    pinned: true,
  });
  assert.equal(hookUpdated.item.title, 'Hook Updated');
  assert.equal(hookUpdated.item.pinned, true);
  const hookRemoved = await callControl(hostSockPath, 'kr.rm', {
    ...hookAuth,
    id: hookAdded.item.id,
  });
  assert.equal(hookRemoved.ok, true);
  assert.equal(hookRemoved.removed, hookAdded.item.id);
  assertSeededIntact();
});

test('KeyResults real Linux non-root host end-to-end (no readPeerCred stub, no _krReadPpid stub)', {
  skip: process.platform !== 'linux' || (typeof process.getuid === 'function' && process.getuid() === 0),
}, async (t) => {
  const tmp = makeTmp(t, 'fmux-kr-realhost-');
  const stateDir = path.join(tmp, 'state');
  const projDir = path.join(tmp, 'proj-p1');
  const outsideDir = path.join(tmp, 'outside-host');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const realSockPath = path.join(tmp, 'real-control.sock');
  const projectStore = createProjectStore(stateDir);
  const krStore = createKeyResultsStore(stateDir);
  const projP1 = projectStore.add({ name: 'RealHostP1', rootCwd: projDir });
  const initProjKr = krStore.add({
    projectId: projP1.id,
    sessionId: 'logical:real-p1',
    scope: 'project',
    target: 'https://example.com/init-p1',
    title: 'Init P1 KR',
  });
  const initSoloKr = krStore.add({
    projectId: '',
    sessionId: 'logical:real-solo',
    scope: 'session',
    target: 'https://example.com/init-solo',
    title: 'Init Solo KR',
  });

  const h = harness({ sessions: [] });
  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;
  const REAL_TOKEN = 'real-linux-host-token-9876543210';
  h.router.krHostAdminToken = REAL_TOKEN;
  // Deliberately NO router.authorizeKrHost and NO router._krReadPpid!
  delete h.router._krReadPpid;

  // Deliberately NO readPeerCred stub: real SO_PEERCRED + /proc/<pid>/cwd + /proc/<pid>/environ
  const server = startControl({ socket: realSockPath, methods: h.router.api });
  t.after(() => { try { server.close(); } catch {} });
  await new Promise((r) => setTimeout(r, 30));

  const controlUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/control.mjs')).href;
  const childScript = `
    import assert from 'node:assert/strict';
    import { callControl } from ${JSON.stringify(controlUrl)};

    const sock = process.env.TEST_SOCK;
    const projId = process.env.TEST_PROJ_ID;
    const initProjKrId = process.env.TEST_INIT_PROJ_KR;
    const initSoloKrId = process.env.TEST_INIT_SOLO_KR;
    const validToken = process.env.TEST_VALID_TOKEN;
    const hostMsgRe = /宿主跨项目访问 Key Results 需同时满足/;

    const base = { _callerPid: process.pid, _callerCwd: process.cwd(), _crossProject: true };

    // (a) Missing token & wrong token MUST hit real SO_PEERCRED + real /proc ancestry -> exact host auth error
    for (const extra of [{}, { _hostAdminToken: 'wrong-real-linux-host-token-0000' }]) {
      const req = { ...base, ...extra };
      await assert.rejects(() => callControl(sock, 'kr.list', req), hostMsgRe);
      await assert.rejects(() => callControl(sock, 'kr.add', { ...req, project: projId, scope: 'project', target: 'https://example.com/bad' }), hostMsgRe);
      await assert.rejects(() => callControl(sock, 'kr.update', { ...req, id: initProjKrId, title: 'hack' }), hostMsgRe);
      await assert.rejects(() => callControl(sock, 'kr.rm', { ...req, id: initSoloKrId }), hostMsgRe);
    }

    // (b) Valid token over the exact same real path -> full CRUD works
    const auth = { ...base, _hostAdminToken: validToken };
    const added = await callControl(sock, 'kr.add', {
      ...auth,
      project: projId,
      scope: 'project',
      target: 'https://example.com/real-host-item',
      title: 'Real Host Item',
    });
    assert.equal(added.created, true);

    const listed = await callControl(sock, 'kr.list', auth);
    assert.equal(listed.items.length, 3);
    assert.ok(listed.items.some((x) => x.id === initProjKrId));
    assert.ok(listed.items.some((x) => x.id === initSoloKrId));
    assert.ok(listed.items.some((x) => x.id === added.item.id));

    const updated = await callControl(sock, 'kr.update', {
      ...auth,
      id: added.item.id,
      title: 'Real Host Item Updated',
      pinned: true,
    });
    assert.equal(updated.item.title, 'Real Host Item Updated');
    assert.equal(updated.item.pinned, true);

    const removed = await callControl(sock, 'kr.rm', { ...auth, id: added.item.id });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, added.item.id);
    console.log('REAL_HOST_OK');
  `;

  const cleanEnv = { ...process.env };
  delete cleanEnv.TMUX_PANE;
  delete cleanEnv.FMUX_SESSION;
  delete cleanEnv.FMUX_HOST_ADMIN_TOKEN;
  cleanEnv.TEST_SOCK = realSockPath;
  cleanEnv.TEST_PROJ_ID = projP1.id;
  cleanEnv.TEST_INIT_PROJ_KR = initProjKr.item.id;
  cleanEnv.TEST_INIT_SOLO_KR = initSoloKr.item.id;
  cleanEnv.TEST_VALID_TOKEN = REAL_TOKEN;

  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: outsideDir,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

  assert.equal(res.code, 0, `real host child failed (code=${res.code})\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /REAL_HOST_OK/);

  // Parent confirms store returned to exact initial 2 records with unchanged titles
  const finalItems = krStore.listAll();
  assert.equal(finalItems.length, 2);
  assert.equal(krStore.get(initProjKr.item.id)?.title, 'Init P1 KR');
  assert.equal(krStore.get(initSoloKr.item.id)?.title, 'Init Solo KR');
});

test('KeyResults stable instance identity prevents paneId/key reuse across standalone restarts', async (t) => {
  const tmp = makeTmp(t);
  const stateDir = path.join(tmp, 'state');
  const krStore = createKeyResultsStore(stateDir);
  const projectStore = createProjectStore(stateDir);

  // Live session with no durable key/logicalId/transcript/pid -> runtime WeakMap token
  const orig = session({ key: '%10', paneId: '%10', name: 'temp-solo', tmuxSession: 'temp-solo', kind: 'agy', cwd: tmp, transcript: '', status: 'idle', statusSince: 1000, panePid: 0 });
  const idA = keyResultSessionIdentity(orig, { allowRuntime: true });
  assert.match(idA, /^runtime:/);

  // Status transitions on the SAME object preserve identity
  orig.status = 'running';
  orig.statusSince = 2000;
  assert.equal(keyResultSessionIdentity(orig, { allowRuntime: true }), idA);
  orig.status = 'idle';
  orig.statusSince = 3000;
  assert.equal(keyResultSessionIdentity(orig, { allowRuntime: true }), idA);

  const h = harness({ sessions: [orig] });
  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;
  orig.agentPid = 5001;
  const origPpidMap = new Map([[6001, 5001], [5001, 1]]);
  h.router._krReadPpid = (pid) => origPpidMap.get(Number(pid)) || 0;

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const peer6001 = { peer: { pid: 6001, uid, gid: uid, cwd: tmp, inTmux: true } };
  const peer6002 = { peer: { pid: 6002, uid, gid: uid, cwd: tmp, inTmux: true } };

  const added = await h.router.api['kr.add']({ _callerPane: '%10', _callerPid: 6001, target: 'https://example.com/old', title: 'Old' }, peer6001);
  const listBefore = await h.router.api['kr.list']({ _callerPane: '%10', _callerPid: 6001 }, peer6001);
  assert.equal(listBefore.items.length, 1);

  // New session object reuses exact same paneId & key, without statusSince
  const replacement = session({ key: '%10', paneId: '%10', name: 'temp-solo', tmuxSession: 'temp-solo', kind: 'agy', cwd: tmp, transcript: '', status: 'idle', panePid: 0 });
  delete replacement.statusSince;
  const idB = keyResultSessionIdentity(replacement, { allowRuntime: true });
  assert.match(idB, /^runtime:/);
  assert.notEqual(idB, idA);

  // Replace in registry with a new verified child/agent PID
  replacement.agentPid = 5002;
  origPpidMap.set(5002, 1);
  origPpidMap.set(6002, 5002);
  h.router.registry.sessions.set('%10', replacement);
  const listAfter = await h.router.api['kr.list']({ _callerPane: '%10', _callerPid: 6002 }, peer6002);
  assert.equal(listAfter.items.length, 0);
  await assert.rejects(() => h.router.api['kr.update']({ _callerPane: '%10', _callerPid: 6002, id: added.item.id, title: 'hijack' }, peer6002), is403());
  await assert.rejects(() => h.router.api['kr.rm']({ _callerPane: '%10', _callerPid: 6002, id: added.item.id }, peer6002), is403());
});

test('KeyResults reassign/detach/rename/old-name reuse never cross-contaminates projects or sessions', () => {
  const store = createKeyResultsStore('/nonexistent');
  const sA = 'logical:sess-a';
  const sANew = 'logical:sess-a-renamed';
  const sOther = 'logical:sess-reuse';

  // Records in Project A
  store.add({ projectId: 'proj-a', sessionId: sA, sessionName: 'alpha', scope: 'session', target: 'https://example.com/a1' });
  // Records in Project B (same logical id after reassign)
  store.add({ projectId: 'proj-b', sessionId: sA, sessionName: 'alpha', scope: 'session', target: 'https://example.com/b1' });
  // Detached standalone records
  store.add({ projectId: '', sessionId: sA, sessionName: 'alpha', scope: 'session', target: 'https://example.com/solo1' });

  // Counts stay segregated by composite key `${projectId}::${sessionId}`
  const snap = store.countsSnapshot();
  assert.equal(snap.counts.bySession[`proj-a::${sA}`], 1);
  assert.equal(snap.counts.bySession[`proj-b::${sA}`], 1);
  assert.equal(snap.counts.bySession[`::${sA}`], 1);

  // Rename within proj-b only updates proj-b records
  assert.equal(store.renameSession(sA, sANew, { projectId: 'proj-b', sessionName: 'alpha-v2' }), 1);
  assert.equal(store.list({ projectId: 'proj-a', sessionId: sA, scope: 'session' }).length, 1);
  assert.equal(store.list({ projectId: 'proj-a', sessionId: sANew, scope: 'session' }).length, 0);
  assert.equal(store.list({ projectId: 'proj-b', sessionId: sANew, scope: 'session' }).length, 1);
  assert.equal(store.list({ projectId: '', sessionId: sA, scope: 'session' }).length, 1);

  // New session reusing old display name cannot see old records
  assert.equal(store.list({ projectId: 'proj-a', sessionId: sOther, scope: 'session' }).length, 0);
});

test('Exact UTF-8 byte offsets across truncated multi-byte JSONL and .zstd decompressed truncation', (t) => {
  const tmp = makeTmp(t);
  const file = path.join(tmp, 'chinese.jsonl');
  const line0 = JSON.stringify({ type: 'user', message: { content: '第一轮中文内容测试，包含多字节字符' } }) + '\n';
  const line1 = JSON.stringify({ type: 'user', message: { content: '重复同文链接 https://example.com/dup' } }) + '\n';
  const line2 = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '完全相同的回复' }] } }) + '\n';
  const line3 = JSON.stringify({ type: 'user', message: { content: '重复同文链接 https://example.com/dup' } }) + '\n';
  const line4 = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '完全相同的回复' }] } }) + '\n';
  const allBuf = Buffer.from(line0 + line1 + line2 + line3 + line4, 'utf8');
  fs.writeFileSync(file, allBuf);

  const expectedOffset1 = Buffer.byteLength(line0, 'utf8');
  const expectedOffset3 = Buffer.byteLength(line0 + line1 + line2, 'utf8');

  // Slice so that line0 is cut in the middle (partial leading line with multi-byte chars)
  const maxBytes = allBuf.length - 10;
  const meta = readTailSliceWithMeta(file, maxBytes);
  assert.equal(meta.truncatedByBytes, true);
  assert.equal(meta.baseByteOffset, expectedOffset1);
  const parsedLines = parseJsonLinesWithOffsets(meta.bodyBuf, meta.baseByteOffset);
  assert.equal(parsedLines[0].byteOffset, expectedOffset1);
  assert.equal(parsedLines[2].byteOffset, expectedOffset3);

  const res = lastTurnsWithMeta(file, adapters.claude, maxBytes);
  assert.equal(res.truncatedByBytes, true);
  assert.equal(res.turns.length, 2);
  // Both turns have identical text, no timestamp, no eventId, yet distinct exact byteOffsets!
  assert.equal(res.turns[0].eventId, null);
  assert.equal(res.turns[0].byteOffset, expectedOffset1);
  assert.equal(res.turns[1].byteOffset, expectedOffset3);
  assert.notEqual(res.turns[0].byteOffset, res.turns[1].byteOffset);

  // .zstd truncation check: compares decompressed full.length > maxBytes (not compressed file size)
  const hasZstd = (() => {
    try { execFileSync('zstd', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
  })();
  if (hasZstd) {
    const zstdFile = path.join(tmp, 'big.jsonl.zstd');
    const bigLine = JSON.stringify({ type: 'user', message: { content: 'A'.repeat(4000) } }) + '\n';
    const rawZ = path.join(tmp, 'big.jsonl');
    fs.writeFileSync(rawZ, bigLine);
    execFileSync('zstd', ['-q', '-f', rawZ, '-o', zstdFile]);
    const compressedSize = fs.statSync(zstdFile).size;
    assert.ok(compressedSize < 1000, 'compressed size should be much smaller than raw text');
    // maxBytes larger than compressed size, smaller than decompressed size -> MUST be truncatedByBytes=true
    const zRes = lastTurnsWithMeta(zstdFile, adapters.claude, 1000);
    assert.equal(zRes.truncatedByBytes, true);
    // maxBytes larger than decompressed size -> MUST be truncatedByBytes=false
    const zResFull = lastTurnsWithMeta(zstdFile, adapters.claude, 10000);
    assert.equal(zResFull.truncatedByBytes, false);
    assert.equal(zResFull.turns[0].byteOffset, null);
  }
});

test('KeyResults HTTP API, CSRF same-origin enforcement, /api/state counts, and /api/session/:key/turns anchors', async (t) => {
  const tmp = makeTmp(t);
  const stateDir = path.join(tmp, 'state');
  const trFile = path.join(tmp, 'sess.jsonl');
  fs.writeFileSync(trFile, [
    JSON.stringify({ type: 'user', uuid: 'u-1', message: { content: '你好' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a-1', message: { content: [{ type: 'text', text: '世界' }] } }),
  ].join('\n') + '\n');

  const s1 = session({ key: '%1', paneId: '%1', name: 'web-s1', tmuxSession: 'web-s1', kind: 'claude', cwd: tmp, transcript: trFile });
  const h = harness({ sessions: [s1] });
  const projectStore = createProjectStore(stateDir);
  const proj = projectStore.add({ name: 'WebProj', rootCwd: tmp });
  const krStore = createKeyResultsStore(stateDir);
  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;

  const web = await startWebServer({
    router: h.router,
    cfg: { stateDir, web: { host: '127.0.0.1', port: 0, token: '' }, agents: {} },
    projectStore,
    keyResultsStore: krStore,
  });
  const base = `http://127.0.0.1:${web.port}`;
  try {
    // Cross-origin write rejected by CSRF check
    const crossRes = await fetch(`${base}/api/key-results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ target: 'https://example.com/bad' }),
    });
    assert.equal(crossRes.status, 403);

    // Same-origin POST with sessionKey auto-resolves session identity, name, projectId, cwd
    const postRes = await fetch(`${base}/api/key-results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Fmux-Request': '1' },
      body: JSON.stringify({ sessionKey: '%1', target: 'https://example.com/ok', title: 'OK Link' }),
    });
    const posted = await postRes.json();
    assert.equal(postRes.status, 201, `expected 201, got ${postRes.status}: ${JSON.stringify(posted)}`);
    assert.equal(posted.created, true);
    assert.equal(posted.item.projectId, proj.id);
    assert.equal(posted.item.sessionName, 'web-s1');

    // GET /api/state exposes krSessionId, keyResultsVersion, keyResultCounts
    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.ok(state.keyResultsVersion > 1);
    assert.equal(state.keyResultCounts.byProject[proj.id], 1);
    const liveS1 = state.sessions.find((s) => s.key === '%1');
    assert.ok(liveS1.krSessionId);
    assert.equal(state.keyResultCounts.bySession[`${proj.id}::${liveS1.krSessionId}`], 1);

    // GET /api/session/:key/turns exposes transcriptPath, omittedTurns, truncatedByBytes, eventId, byteOffset, absTurnIndex
    const turnsRes = await fetch(`${base}/api/session/${encodeURIComponent('%1')}/turns`);
    assert.equal(turnsRes.status, 200);
    const turnsData = await turnsRes.json();
    assert.equal(turnsData.transcriptPath, trFile);
    assert.equal(turnsData.truncatedByBytes, false);
    assert.equal(turnsData.omittedTurns, 0);
    assert.equal(turnsData.turns.length, 1);
    assert.equal(turnsData.turns[0].eventId, 'u-1');
    assert.equal(turnsData.turns[0].byteOffset, 0);
    assert.equal(turnsData.turns[0].absTurnIndex, 0);

    // PATCH & DELETE
    const patchRes = await fetch(`${base}/api/key-results/${posted.item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Fmux-Request': '1' },
      body: JSON.stringify({ pinned: true, title: 'Pinned OK' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.item.pinned, true);
    assert.equal(patched.item.title, 'Pinned OK');

    const delRes = await fetch(`${base}/api/key-results/${posted.item.id}`, {
      method: 'DELETE',
      headers: { Origin: base, 'X-Fmux-Request': '1' },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await web.close();
  }
});
