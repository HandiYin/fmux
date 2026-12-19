import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { hasAgyActiveDb } from '../src/agy.mjs';
import { startWebServer } from '../src/web.mjs';
import { clearMentionsCache, findWorkspaceMentions } from '../src/web/mentions.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

test('Project store persists by session identity, auto-matches rootCwd & git worktrees, and supports explicit detach', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-proj-store-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'hand_fusion');
  const subDir = path.join(repoDir, 'pipelines', 'track');
  const wtDir = path.join(tmp, '.fmux-worktrees', 'hand_fusion-exp');
  fs.mkdirSync(subDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# hand_fusion\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'fmux/exp', wtDir, 'HEAD'], { cwd: repoDir });

  const stateDir = path.join(tmp, 'state');
  const store = createProjectStore(stateDir);
  const proj = store.add({ name: 'hand_fusion', rootCwd: repoDir, description: 'Bimanual tracking', color: 'cyan' });

  // Nested subdir and linked git worktree both auto-resolve to the same Project!
  const sSub = { key: '%1', tmuxSession: 's_sub', cwd: subDir };
  const sWt = { key: '%2', tmuxSession: 's_wt', cwd: wtDir };
  const sOther = { key: '%3', tmuxSession: 's_other', cwd: tmp };
  assert.deepEqual(store.resolveForSession(sSub), { projectId: proj.id, auto: true });
  assert.deepEqual(store.resolveForSession(sWt), { projectId: proj.id, auto: true });
  assert.deepEqual(store.resolveForSession(sOther), { projectId: null, auto: false });

  // Explicit assignment persists across store reload and tmux rename (NOT tied to volatile paneId %3)
  store.assign(sOther, proj.id);
  store.renameSession('s_other', 's_other_renamed');
  const reloaded = createProjectStore(stateDir);
  assert.deepEqual(reloaded.resolveForSession({ key: '%99', tmuxSession: 's_other_renamed', cwd: tmp }), { projectId: proj.id, auto: false });

  // Explicit detach from an auto-matched subdir sticks even after reload
  reloaded.assign(sSub, null);
  assert.deepEqual(reloaded.resolveForSession(sSub), { projectId: null, auto: false });

  // Shared PROJECT.md lives under <rootCwd>/.fmux/PROJECT.md
  const saved = reloaded.writeContext(proj.id, '# Hand Fusion\n- Rule 1\n');
  assert.equal(saved.path, path.join(fs.realpathSync(repoDir), '.fmux', 'PROJECT.md'));
  assert.equal(reloaded.readContext(proj.id).content, '# Hand Fusion\n- Rule 1\n');
});

test('WebMUX Project APIs, Project Quick Launch, Long-Session Handoff, and @ workspace mentions work end-to-end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-proj-web-'));
  t.after(() => {
    clearMentionsCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Verify projects.js asset syntax cleanly
  const projAsset = fs.readFileSync(path.resolve('src/web/assets/projects.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(projAsset, { filename: 'projects.js' }));

  const repoDir = path.join(tmp, 'demo-proj');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'pipeline.py'), 'print("ok")\n');
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n');
  fs.symlinkSync(os.tmpdir(), path.join(repoDir, 'ext_link'), 'dir');

  const trFile = path.join(tmp, 'transcript_full.jsonl');
  fs.writeFileSync(trFile, [
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n重构 tracking 管线并加速\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '已完成 src/pipeline.py 的第一步重构，剩余 GPU 批处理优化待做。' }),
  ].join('\n') + '\n');

  const s1 = session({ key: '%1', name: 'track_main', tmuxSession: 'track_main', kind: 'agy', cwd: repoDir, transcript: trFile, unitId: 1 });
  const otherDir = path.join(tmp, 'demo-proj-other');
  fs.mkdirSync(otherDir, { recursive: true });
  const mockConversations = [
    { agent: 'claude', id: '11111111-aaaa-bbbb-cccc-000000000001', title: '修复 tracking 延迟', cwd: repoDir, updatedAt: Date.now() - 1000, lastPrompt: 'profile tracker' },
    { agent: 'agy', id: '22222222-aaaa-bbbb-cccc-000000000002', title: '子目录 pipeline 调优', cwd: path.join(repoDir, 'src'), updatedAt: Date.now() - 2000, lastPrompt: 'optimize src/pipeline.py' },
    { agent: 'codex', id: '33333333-aaaa-bbbb-cccc-000000000003', title: '无关兄弟目录任务', cwd: otherDir, updatedAt: Date.now() - 500, lastPrompt: 'other repo work' },
  ];
  const h = harness({ sessions: [s1] });
  h.router.history = {
    recentConversations: () => mockConversations,
    lookupConversation: (ref, opts = {}) => {
      const id = String(ref || '').trim();
      const match = mockConversations.find((c) => c.id === id && (!opts.agent || c.agent === opts.agent)) || null;
      return { match, candidates: [] };
    },
  };
  const createdCommands = [];
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const next = session({
      key: `%${createdCommands.length + 20}`,
      name: opts.name,
      tmuxSession: opts.name,
      kind: 'agy',
      cwd: opts.cwd,
      status: 'idle',
      unitId: createdCommands.length + 1,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'proj-tok', quotaProbe: false };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer proj-tok', 'Content-Type': 'application/json' };

  // 1) UI serves projects.js and Project Hub / Handoff DOM
  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer proj-tok' } })).text();
  assert.match(html, /\/assets\/projects\.js/);
  assert.match(html, /id="projectHub"/);
  assert.match(html, /id="handoffDialog"/);
  assert.match(html, /id="mentionMenu"/);
  assert.match(html, /id="projModeHist"/);
  assert.match(html, /id="projHistSearch"/);
  assert.match(html, /id="projHistList"/);

  // 2) Create Project bound to repoDir -> s1 auto-matches it in /api/state
  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'DemoProj', rootCwd: repoDir, instructions: 'Always run pytest' }),
  })).json();
  assert.equal(pRes.ok, true);
  const pid = pRes.project.id;

  const st1 = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.equal(st1.projects.length, 1);
  assert.equal(st1.sessions.find((x) => x.key === '%1').projectId, pid);
  assert.equal(st1.sessions.find((x) => x.key === '%1').projectAuto, true);

  // 3) Save shared PROJECT.md & launch a new session from Project Hub with context injection
  await fetch(`${base}/api/projects/${pid}/context`, {
    method: 'PUT', headers, body: JSON.stringify({ content: '# DemoProj\n- Target: 30fps tracking' }),
  });
  const ctxRes = await (await fetch(`${base}/api/projects/${pid}/context`, { headers })).json();
  assert.match(ctxRes.content, /30fps tracking/);

  const launchRes = await (await fetch(`${base}/api/projects/${pid}/session`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'track_worker', agent: 'claude', prompt: '加一个 benchmark', injectContext: true }),
  })).json();
  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.session.projectId, pid);
  assert.match(createdCommands[0].command, /30fps tracking/);
  assert.match(createdCommands[0].command, /Always run pytest/);

  // 4) Long-Session Handoff: draft -> launch successor, write PROJECT.md milestone, and archive old session!
  const draft = await (await fetch(`${base}/api/session/%251/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'draft' }),
  })).json();
  assert.equal(draft.ok, true);
  assert.equal(draft.suggestedName, 'track_main-v2');
  assert.match(draft.brief, /src\/pipeline\.py/);

  const ho = await (await fetch(`${base}/api/session/%251/handoff`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'launch',
      brief: draft.brief,
      name: draft.suggestedName,
      agent: 'claude',
      projectId: pid,
      saveToProjectContext: true,
      archiveOld: true,
    }),
  })).json();
  assert.equal(ho.ok, true);
  assert.equal(ho.archivedOld, true);
  assert.equal(ho.session.name, 'track_main-v2');
  assert.equal(ho.session.projectId, pid);

  const st2 = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.equal(st2.sessions.find((x) => x.key === '%1').hidden, true);
  const ctxAfter = await (await fetch(`${base}/api/projects/${pid}/context`, { headers })).json();
  assert.match(ctxAfter.content, /Handoff: `track_main` → `track_main-v2`/);

  // 5) @ Workspace mentions search finds nested files while skipping hidden files and symlinks
  const mRes = await (await fetch(`${base}/api/session/%251/mentions?q=pipe`, { headers })).json();
  assert.equal(mRes.matches.length, 1);
  assert.equal(mRes.matches[0].path, 'src/pipeline.py');
  assert.deepEqual(await findWorkspaceMentions(repoDir, '.env'), []);
  assert.deepEqual(await findWorkspaceMentions(repoDir, 'ext_link'), []);

  // 6) Directory browser endpoint (`GET /api/dirs`) lists folders only, marks git repos, and respects hidden toggle
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.hidden_dir'), { recursive: true });
  const dirs1 = await (await fetch(`${base}/api/dirs?path=${encodeURIComponent(tmp)}`, { headers })).json();
  assert.equal(dirs1.current, fs.realpathSync(tmp));
  const demoEnt = dirs1.entries.find((e) => e.name === 'demo-proj');
  assert.ok(demoEnt && demoEnt.isGit === true);
  const subNoHidden = await (await fetch(`${base}/api/dirs?path=${encodeURIComponent(repoDir)}`, { headers })).json();
  assert.ok(subNoHidden.entries.some((e) => e.name === 'src'));
  assert.equal(subNoHidden.entries.some((e) => e.name.startsWith('.')), false);
  const subHidden = await (await fetch(`${base}/api/dirs?path=${encodeURIComponent(repoDir)}&hidden=1`, { headers })).json();
  assert.ok(subHidden.entries.some((e) => e.name === '.hidden_dir'));

  // 7) Folder-scoped conversation history search (`GET /api/history?cwd=...`) & Project Hub resume
  const histAll = await (await fetch(`${base}/api/history?cwd=${encodeURIComponent(repoDir)}`, { headers })).json();
  assert.equal(histAll.total, 2);
  assert.deepEqual(histAll.conversations.map((c) => c.id), [
    '11111111-aaaa-bbbb-cccc-000000000001',
    '22222222-aaaa-bbbb-cccc-000000000002',
  ]);
  const histQuery = await (await fetch(`${base}/api/history?cwd=${encodeURIComponent(repoDir)}&q=pipeline`, { headers })).json();
  assert.equal(histQuery.total, 1);
  assert.equal(histQuery.conversations[0].id, '22222222-aaaa-bbbb-cccc-000000000002');

  const resumeRes = await (await fetch(`${base}/api/projects/${pid}/session`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'track_resumed',
      agent: 'claude',
      cwd: repoDir,
      resume: 'claude:11111111-aaaa-bbbb-cccc-000000000001',
    }),
  })).json();
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.session.projectId, pid);
  const resumeCmd = createdCommands[createdCommands.length - 1].command;
  assert.match(resumeCmd, /11111111-aaaa-bbbb-cccc-000000000001/);
  assert.doesNotMatch(resumeCmd, /<PROJECT_CONTEXT>/);

  // 8) hasAgyActiveDb excludes native /btw child DB when primary presence lock is open
  const primary = '11111111-aaaa-bbbb-cccc-000000000001';
  const child = '22222222-aaaa-bbbb-cccc-000000000002';
  assert.equal(await hasAgyActiveDb(123, { files: async () => [`/agy/presence/${primary}.lock`, `/agy/conversations/${child}.db`] }), false);
  assert.equal(await hasAgyActiveDb(123, { files: async () => [`/agy/presence/${primary}.lock`, `/agy/conversations/${primary}.db`] }), true);
});

test('T-66: super-admin allowlist persists across reloads, deduplicates, and tolerates legacy files', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-superadmin-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'projects.json'), JSON.stringify({ projects: [], assignments: {} }));

  const legacy = createProjectStore(stateDir);
  assert.deepEqual(legacy.listSuperadmins(), []);

  const sup = { key: '%7', name: 'ops', tmuxSession: 'ops' };
  const on = legacy.setSuperadmin(sup, true);
  assert.equal(on.ok, true);
  assert.equal(on.id, '%7', 'must store stable session key, never the display/tmux name');
  assert.equal(on.enabled, true);
  assert.equal(legacy.setSuperadmin(sup, true).superadminSessions.length, 1, 'deduplicated');
  assert.throws(
    () => legacy.setSuperadmin({ name: 'ops', tmuxSession: 'ops' }, true),
    (err) => err?.status === 400,
    'display name alone is not a valid stable super-admin identity',
  );

  const durable = { key: 'session:11111111-2222-4333-8444-555555555555', name: 'durable-ops', tmuxSession: 'durable-ops' };
  legacy.setSuperadmin(durable, true);

  const reloaded = createProjectStore(stateDir);
  assert.deepEqual(reloaded.listSuperadmins(), ['%7', durable.key]);
  assert.equal(reloaded.isSuperadmin(sup), true);
  assert.equal(reloaded.isSuperadmin({ key: '%7', name: 'renamed-later', tmuxSession: 'renamed-later' }), true);
  assert.equal(reloaded.isSuperadmin({ tmuxSession: 'ops' }), false);
  assert.equal(reloaded.isSuperadmin({ key: '%99', name: 'ops', tmuxSession: 'ops' }), false, 'renamed ordinary session must not collude');
  assert.equal(reloaded.isSuperadmin('ops'), false);
  assert.equal(reloaded.isSuperadmin(durable), true);
  assert.equal(reloaded.isSuperadmin({ key: durable.key }), true);
  assert.equal(reloaded.isSuperadmin({ key: '%99', tmuxSession: 'other' }), false);

  reloaded.setSuperadmin(sup, false);
  reloaded.setSuperadmin(durable, false);
  assert.deepEqual(createProjectStore(stateDir).listSuperadmins(), []);
});
