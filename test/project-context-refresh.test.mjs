import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startWebServer } from '../src/web.mjs';
import { collectProjectRefreshInputs, ProjectContextRefresher, truncateToUtf8Bytes } from '../src/web/project-context-refresh.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const VALID_CONTENT = [
  '# 项目共享记忆',
  '',
  '## 项目简介',
  '这是一个用于验证 PROJECT.md 自动刷新流程的演示项目，说明清楚项目目标与边界。',
  '',
  '## 当前阶段与最新进展',
  '已完成自动刷新模块开发，加入冷却防抖、并发互斥、备份与原子写入保护。',
  '',
  '## 关键文件与模块',
  '主要代码位于 src/web/project-context-refresh.mjs，测试位于 test/project-context-refresh.test.mjs。',
  '',
  '## 硬性约束与避坑',
  '刷新失败时绝不覆盖原有内容，输出需使用简体中文并避免未解释的内部代号。',
  '',
  '## 待办 / 下一步',
  '继续补充端到端验证，并观察真实项目中的刷新频率与内容质量。',
  '',
].join('\n');

function deepseekOk(content) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  };
}

function makeFixture(t, name = 'demo-proj') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ctx-refresh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, '.fmux'), { recursive: true });
  const store = createProjectStore(path.join(tmp, 'state'));
  const project = store.add({ name, rootCwd: root, description: '演示项目' });
  const fmuxDir = path.join(root, '.fmux');
  return {
    tmp,
    root,
    store,
    project,
    fmuxDir,
    projectMd: path.join(fmuxDir, 'PROJECT.md'),
    boardMd: path.join(fmuxDir, 'TEAM_BOARD.md'),
    ledgerMd: path.join(fmuxDir, 'LEDGER.md'),
    backupMd: path.join(fmuxDir, 'PROJECT.md.bak'),
  };
}

test('collectProjectRefreshInputs reads own files, truncates board/ledger tails, and ignores git errors', async (t) => {
  const f = makeFixture(t);
  const original = '# 旧项目记忆\n- 原有目标：保持稳定\n';
  fs.writeFileSync(f.projectMd, original);
  fs.writeFileSync(f.boardMd, `${'B'.repeat(7000)}BOARD_TAIL`);
  fs.writeFileSync(f.ledgerMd, `${'L'.repeat(5000)}LEDGER_TAIL`);

  let gitArgs = null;
  let gitCwd = null;
  const inputs = await collectProjectRefreshInputs(f.project, {
    execGit: async (cwd, args) => {
      gitCwd = cwd;
      gitArgs = args;
      return 'abc1234 完成自动刷新模块\ndef5678 补充测试\n';
    },
  });
  assert.equal(inputs.existingContext, original);
  assert.equal(inputs.teamBoard.length, 6000);
  assert.match(inputs.teamBoard, /BOARD_TAIL$/);
  assert.equal(inputs.ledger.length, 4000);
  assert.match(inputs.ledger, /LEDGER_TAIL$/);
  assert.equal(gitCwd, f.root);
  assert.deepEqual(gitArgs, ['log', '-n', '15', '--oneline']);
  assert.match(inputs.gitLog, /完成自动刷新模块/);

  const noGit = await collectProjectRefreshInputs(f.project, {
    execGit: async () => { throw new Error('not a git repo'); },
  });
  assert.equal(noGit.gitLog, '');
  assert.equal(truncateToUtf8Bytes('汉'.repeat(4000), 7800).length > 0, true);
  assert.ok(Buffer.byteLength(truncateToUtf8Bytes('汉'.repeat(4000), 7800), 'utf8') <= 7800);
});

test('refreshProjectContext generates <=8KB content, backs up old PROJECT.md, and atomically replaces it', async (t) => {
  const f = makeFixture(t);
  const original = '# 旧项目记忆\n- 原有目标：保持稳定\n';
  fs.writeFileSync(f.projectMd, original);
  fs.writeFileSync(f.boardMd, '# 任务板\n- T-1 已完成自动刷新实现\n');
  fs.writeFileSync(f.ledgerMd, '# 账本\n- 决定使用 DeepSeek Flash 生成项目总结\n');

  const requests = [];
  // Deliberately oversized (>7800 bytes) response to verify safe UTF-8 truncation.
  const huge = `${VALID_CONTENT}\n## 附录\n${'汉'.repeat(4000)}`;
  const refresher = new ProjectContextRefresher({
    projectStore: f.store,
    fetchImpl: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return deepseekOk(huge);
    },
    apiKey: 'test-key',
    baseUrl: 'http://deepseek.mock/v1',
    execGit: async () => 'abc1234 init\n',
    autoEnabled: true,
  });

  const out = await refresher.refreshProjectContext(f.project, { reason: 'manual' });
  assert.equal(out.ok, true);
  assert.equal(out.projectId, f.project.id);
  assert.equal(out.reason, 'manual');
  assert.ok(out.bytes > 80 && out.bytes <= 7800);
  assert.ok(Buffer.byteLength(out.content, 'utf8') <= 7800);
  assert.equal(out.updatedAt > 0, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://deepseek.mock/v1/chat/completions');
  assert.equal(requests[0].body.model, 'deepseek-flash');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer test-key');
  assert.ok(requests[0].init.signal, 'request must carry an abort timeout signal');
  const prompt = requests[0].body.messages.map((m) => m.content).join('\n');
  assert.match(prompt, /原有目标：保持稳定/);
  assert.match(prompt, /T-1 已完成自动刷新实现/);

  assert.equal(fs.readFileSync(f.projectMd, 'utf8'), out.content);
  assert.equal(fs.readFileSync(f.backupMd, 'utf8'), original);
  assert.equal(fs.existsSync(`${f.projectMd}.tmp`), false);
  assert.equal(f.store.readContext(f.project.id).content, out.content);
});

test('refreshProjectContext enforces 30-minute cooldown and force:true bypasses it', async (t) => {
  const f = makeFixture(t);
  fs.writeFileSync(f.projectMd, '# 初始内容\n');
  let now = 1_700_000_000_000;
  let calls = 0;
  const refresher = new ProjectContextRefresher({
    projectStore: f.store,
    fetchImpl: async () => deepseekOk(`${VALID_CONTENT}\n轮次 ${++calls}\n`),
    apiKey: 'test-key',
    baseUrl: 'http://deepseek.mock/v1',
    execGit: async () => '',
    now: () => now,
  });

  const first = await refresher.refreshProjectContext(f.project, { reason: 'manual' });
  assert.equal(first.ok, true);
  assert.equal(calls, 1);

  now += 5 * 60 * 1000;
  const second = await refresher.refreshProjectContext(f.project, { reason: 'manual' });
  assert.deepEqual({ ok: second.ok, skipped: second.skipped, reason: second.reason }, { ok: true, skipped: true, reason: 'cooldown' });
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(f.projectMd, 'utf8'), first.content);

  const forced = await refresher.refreshProjectContext(f.project, { reason: 'manual', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.skipped, undefined);
  assert.equal(calls, 2);
  assert.match(forced.content, /轮次 2/);
  assert.equal(fs.readFileSync(f.projectMd, 'utf8'), forced.content);

  now += 31 * 60 * 1000;
  const third = await refresher.refreshProjectContext(f.project, { reason: 'manual' });
  assert.equal(third.ok, true);
  assert.equal(third.skipped, undefined);
  assert.equal(calls, 3);
});

test('refreshProjectContext serializes concurrent refreshes for the same project', async (t) => {
  const f = makeFixture(t);
  fs.writeFileSync(f.projectMd, '# 初始内容\n');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const refresher = new ProjectContextRefresher({
    projectStore: f.store,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return deepseekOk(VALID_CONTENT);
    },
    apiKey: 'test-key',
    baseUrl: 'http://deepseek.mock/v1',
    execGit: async () => '',
  });

  const p1 = refresher.refreshProjectContext(f.project, { reason: 'manual', force: true });
  const p2 = refresher.refreshProjectContext(f.project, { reason: 'manual', force: true });
  assert.equal(p1, p2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1, r2);
  assert.equal(fs.readFileSync(f.projectMd, 'utf8'), r1.content);
});

test('DeepSeek failure, empty/short output, and error text never overwrite existing PROJECT.md', async (t) => {
  const f = makeFixture(t);
  const original = '# 原始 PROJECT.md\n- 不可被失败刷新覆盖\n';
  fs.writeFileSync(f.projectMd, original);

  const failures = [
    { name: 'network throw', fetchImpl: async () => { throw new Error('network down'); } },
    { name: 'http 500', fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) },
    { name: 'empty content', fetchImpl: async () => deepseekOk('') },
    { name: 'too short', fetchImpl: async () => deepseekOk('太短了，不应该覆盖。') },
    { name: 'error text', fetchImpl: async () => deepseekOk('Error: DeepSeek upstream failed because the API key is invalid or quota exceeded for this account.') },
    { name: 'invalid json', fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }) },
  ];
  for (const item of failures) {
    const refresher = new ProjectContextRefresher({
      projectStore: f.store,
      fetchImpl: item.fetchImpl,
      apiKey: 'test-key',
      baseUrl: 'http://deepseek.mock/v1',
      execGit: async () => '',
    });
    const out = await refresher.refreshProjectContext(f.project, { reason: 'manual', force: true });
    assert.equal(out.ok, false, `${item.name} should fail`);
    assert.equal(fs.readFileSync(f.projectMd, 'utf8'), original, `${item.name} must not overwrite PROJECT.md`);
    assert.equal(fs.existsSync(f.backupMd), false, `${item.name} must not create a backup on validation failure`);
  }
});

test('maybeTrigger fires on 5 cumulative done tasks, council_approved, handoff_completed, and swallows errors', async (t) => {
  const f = makeFixture(t);
  const calls = [];
  const refresher = new ProjectContextRefresher({
    projectStore: f.store,
    fetchImpl: async () => deepseekOk(VALID_CONTENT),
    apiKey: 'test-key',
    baseUrl: 'http://deepseek.mock/v1',
    execGit: async () => '',
  });
  refresher.refreshProjectContext = (project, opts) => {
    calls.push({ projectId: project.id, ...opts });
    return Promise.resolve({ ok: true, skipped: true, reason: 'cooldown' });
  };

  for (let i = 0; i < 4; i += 1) {
    assert.equal(refresher.maybeTrigger(f.project, { reason: 'task_done', doneTaskDelta: 1 }), false);
  }
  assert.equal(calls.length, 0);
  assert.equal(refresher.maybeTrigger(f.project, { reason: 'task_done', doneTaskDelta: 1 }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { projectId: f.project.id, reason: 'task_done', force: false });

  assert.equal(refresher.maybeTrigger(f.project, { reason: 'council_approved' }), true);
  assert.equal(refresher.maybeTrigger(f.project, { reason: 'handoff_completed' }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 3);
  assert.equal(calls[1].reason, 'council_approved');
  assert.equal(calls[2].reason, 'handoff_completed');

  refresher.refreshProjectContext = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => refresher.maybeTrigger(f.project, { reason: 'council_approved' }));
  refresher.refreshProjectContext = async () => { throw new Error('async boom'); };
  assert.doesNotThrow(() => refresher.maybeTrigger(f.project, { reason: 'handoff_completed' }));
  await new Promise((r) => setImmediate(r));
});

test('sweepStaleProjects refreshes at most 2 eligible stale projects, serially, and skips fresh/hidden ones', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ctx-sweep-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = createProjectStore(path.join(tmp, 'state'));
  const now = Date.now();
  const oldTime = new Date(now - 7 * 3600 * 1000);
  const freshTime = new Date(now - 1 * 3600 * 1000);
  const boardNewer = new Date(now - 10 * 60 * 1000);

  function addProject(name, setup) {
    const root = path.join(tmp, name);
    const fmux = path.join(root, '.fmux');
    fs.mkdirSync(fmux, { recursive: true });
    const project = store.add({ name, rootCwd: root });
    const paths = {
      projectMd: path.join(fmux, 'PROJECT.md'),
      boardMd: path.join(fmux, 'TEAM_BOARD.md'),
    };
    setup(paths);
    return project;
  }

  const stale1 = addProject('stale1', (p) => {
    fs.writeFileSync(p.projectMd, '# P1\n');
    fs.utimesSync(p.projectMd, oldTime, oldTime);
    fs.writeFileSync(p.boardMd, '# Board1\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  const stale2 = addProject('stale2', (p) => {
    fs.writeFileSync(p.projectMd, '# P2\n');
    fs.utimesSync(p.projectMd, oldTime, oldTime);
    fs.writeFileSync(p.boardMd, '# Board2\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  const stale3 = addProject('stale3', (p) => {
    fs.writeFileSync(p.projectMd, '# P3\n');
    fs.utimesSync(p.projectMd, oldTime, oldTime);
    fs.writeFileSync(p.boardMd, '# Board3\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  const fresh = addProject('fresh', (p) => {
    fs.writeFileSync(p.projectMd, '# Fresh\n');
    fs.utimesSync(p.projectMd, freshTime, freshTime);
    fs.writeFileSync(p.boardMd, '# BoardFresh\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  const boardOlder = addProject('boardOlder', (p) => {
    fs.writeFileSync(p.boardMd, '# Old Board\n');
    const veryOld = new Date(now - 8 * 3600 * 1000);
    fs.utimesSync(p.boardMd, veryOld, veryOld);
    fs.writeFileSync(p.projectMd, '# P4\n');
    fs.utimesSync(p.projectMd, oldTime, oldTime);
  });
  const missing = addProject('missing', (p) => {
    fs.writeFileSync(p.boardMd, '# Board missing project md\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  const hidden = addProject('hiddenProj', (p) => {
    fs.writeFileSync(p.projectMd, '# Hidden\n');
    fs.utimesSync(p.projectMd, oldTime, oldTime);
    fs.writeFileSync(p.boardMd, '# BoardHidden\n');
    fs.utimesSync(p.boardMd, boardNewer, boardNewer);
  });
  hidden.hidden = true;

  const triggered = [];
  let active = 0;
  let maxActive = 0;
  const refresher = new ProjectContextRefresher({
    projectStore: store,
    fetchImpl: async () => deepseekOk(VALID_CONTENT),
    apiKey: 'test-key',
    baseUrl: 'http://deepseek.mock/v1',
    execGit: async () => '',
  });
  refresher.refreshProjectContext = async (project, opts) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    triggered.push({ id: project.id, reason: opts.reason, force: opts.force });
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return { ok: true, skipped: false, projectId: project.id, bytes: 100, updatedAt: Date.now(), reason: opts.reason };
  };

  const projects = [stale1, stale2, stale3, fresh, boardOlder, missing, hidden];
  const out = await refresher.sweepStaleProjects(projects);
  assert.equal(maxActive, 1, 'sweep must refresh serially');
  assert.deepEqual(triggered.map((x) => x.id), [stale1.id, stale2.id]);
  assert.deepEqual(triggered.map((x) => x.reason), ['stale_sweep', 'stale_sweep']);
  assert.deepEqual(triggered.map((x) => x.force), [false, false]);
  assert.equal(out.checked, 6);
  assert.equal(out.eligible, 4); // stale1, stale2, stale3, missing
  assert.equal(out.refreshed, 2);

  const out2 = await refresher.sweepStaleProjects([fresh, boardOlder, hidden]);
  assert.equal(out2.eligible, 0);
  assert.equal(out2.refreshed, 0);

  const out3 = await refresher.sweepStaleProjects([missing], { maxPerSweep: 2 });
  assert.equal(out3.eligible, 1);
  assert.deepEqual(triggered.slice(-1)[0], { id: missing.id, reason: 'stale_sweep', force: false });
});

test('WebMux manual POST /api/projects/:id/context/refresh enforces same-origin and updates PROJECT.md', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ctx-web-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'demo-proj');
  fs.mkdirSync(path.join(repoDir, '.fmux'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.fmux', 'PROJECT.md'), '# 旧内容\n- 待刷新\n');

  const h = harness({ sessions: [session({ key: '%1', name: 'work', tmuxSession: 'work', kind: 'claude', cwd: repoDir })] });
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'ctx-tok', quotaProbe: false };
  h.cfg.highlight = { enabled: false, apiKey: 'test-key', baseUrl: 'http://deepseek.mock/v1' };

  const web = await startWebServer({
    router: h.router,
    cfg: h.cfg,
    fetchImpl: async () => deepseekOk(VALID_CONTENT),
  });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer ctx-tok', 'Content-Type': 'application/json' };

  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer ctx-tok' } })).text();
  assert.match(html, /id="projCtxRefreshBtn"/);
  const projAsset = await (await fetch(`${base}/assets/projects.js`, { headers: { Authorization: 'Bearer ctx-tok' } })).text();
  assert.match(projAsset, /context\/refresh/);

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'CtxWeb', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  // Cross-origin write is rejected by verifySameOriginWrite.
  const cross = await fetch(`${base}/api/projects/${pid}/context/refresh`, {
    method: 'POST',
    headers: { ...headers, Origin: 'http://evil.example' },
    body: '{}',
  });
  assert.equal(cross.status, 403);

  const res = await fetch(`${base}/api/projects/${pid}/context/refresh`, {
    method: 'POST', headers, body: '{}',
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.equal(out.content, VALID_CONTENT.trim());
  assert.equal(out.exists, true);
  assert.equal(out.bytes, Buffer.byteLength(out.content, 'utf8'));
  assert.equal(out.updatedAt > 0, true);
  assert.equal(out.path, path.join(repoDir, '.fmux', 'PROJECT.md'));
  assert.equal(fs.readFileSync(path.join(repoDir, '.fmux', 'PROJECT.md'), 'utf8'), out.content);
  assert.equal(fs.readFileSync(path.join(repoDir, '.fmux', 'PROJECT.md.bak'), 'utf8'), '# 旧内容\n- 待刷新\n');
});
