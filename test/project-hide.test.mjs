import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

test('Project hide/unhide API persists hiddenProjects, updates /api/state, and cleans up on delete', async () => {
  const s1 = session({ key: '%11', name: 'worker-a', kind: 'agy', status: 'working' });
  const h = harness({ sessions: [s1] });
  h.tmux.screens.set('%11', 'ready\n> ');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'proj-hide-token' };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer proj-hide-token' };
  const jsonHeaders = { ...auth, 'Content-Type': 'application/json' };

  try {
    // 1. Unauthenticated requests rejected.
    const unauth = await fetch(`${base}/api/projects/unhide`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2. Create two projects.
    const p1Res = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'Alpha', color: 'cyan', rootCwd: h.dir }),
    });
    assert.equal(p1Res.status, 201);
    const { project: p1 } = await p1Res.json();
    assert.ok(p1?.id);

    const p2Res = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'Beta', color: 'amber', rootCwd: h.dir }),
    });
    assert.equal(p2Res.status, 201);
    const { project: p2 } = await p2Res.json();
    assert.ok(p2?.id);

    // 3. Unknown project returns 404.
    const notFound = await fetch(`${base}/api/projects/00000000-0000-0000-0000-000000000000/hide`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ hidden: true }),
    });
    assert.equal(notFound.status, 404);

    // 4. Hide p1 (default hidden=true) -> verify /api/state, /api/projects, and router.store.
    const hideRes = await fetch(`${base}/api/projects/${p1.id}/hide`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(hideRes.status, 200);
    const hideJson = await hideRes.json();
    assert.equal(hideJson.ok, true);
    assert.equal(hideJson.id, p1.id);
    assert.equal(hideJson.hidden, true);
    assert.ok(hideJson.hiddenProjects.includes(p1.id));

    const state1 = await (await fetch(`${base}/api/state`, { headers: auth })).json();
    const stateP1 = state1.projects.find((p) => p.id === p1.id);
    const stateP2 = state1.projects.find((p) => p.id === p2.id);
    assert.equal(stateP1?.hidden, true);
    assert.equal(stateP2?.hidden, false);
    assert.deepEqual(h.router.store.get('hiddenProjects'), [p1.id]);

    const list1 = await (await fetch(`${base}/api/projects`, { headers: auth })).json();
    assert.equal(list1.projects.find((p) => p.id === p1.id)?.hidden, true);

    // 5. Unhide p1 via /api/projects/:id/hide { hidden: false }.
    const showRes = await fetch(`${base}/api/projects/${p1.id}/hide`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ hidden: false }),
    });
    assert.equal(showRes.status, 200);
    const showJson = await showRes.json();
    assert.equal(showJson.ok, true);
    assert.equal(showJson.hidden, false);
    assert.deepEqual(showJson.hiddenProjects, []);
    assert.deepEqual(h.router.store.get('hiddenProjects'), []);

    const state2 = await (await fetch(`${base}/api/state`, { headers: auth })).json();
    assert.equal(state2.projects.find((p) => p.id === p1.id)?.hidden, false);

    // 6. Hide both projects -> unhide single id -> unhide all.
    await fetch(`${base}/api/projects/${p1.id}/hide`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ hidden: true }),
    });
    await fetch(`${base}/api/projects/${p2.id}/hide`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ hidden: true }),
    });
    assert.equal(h.router.store.get('hiddenProjects').length, 2);

    const unhideOne = await (await fetch(`${base}/api/projects/unhide`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ id: p1.id }),
    })).json();
    assert.equal(unhideOne.ok, true);
    assert.deepEqual(unhideOne.hiddenProjects, [p2.id]);

    const unhideAll = await (await fetch(`${base}/api/projects/unhide`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({}),
    })).json();
    assert.equal(unhideAll.ok, true);
    assert.deepEqual(unhideAll.hiddenProjects, []);
    assert.deepEqual(h.router.store.get('hiddenProjects'), []);

    // 7. Hide p2 then DELETE /api/projects/:id -> orphan removed from hiddenProjects.
    await fetch(`${base}/api/projects/${p2.id}/hide`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ hidden: true }),
    });
    assert.deepEqual(h.router.store.get('hiddenProjects'), [p2.id]);

    const delRes = await fetch(`${base}/api/projects/${p2.id}`, {
      method: 'DELETE',
      headers: auth,
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(h.router.store.get('hiddenProjects'), []);
  } finally {
    await web.close();
  }
});

test('Frontend assets have valid syntax and wire project hide/unhide DOM & API hooks', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const projectsJs = fs.readFileSync(path.join(root, 'src/web/assets/projects.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src/web/assets/app.js'), 'utf8');
  const uiHtml = fs.readFileSync(path.join(root, 'src/web/ui.html'), 'utf8');
  const appCss = fs.readFileSync(path.join(root, 'src/web/assets/app.css'), 'utf8');

  // Syntax check via vm.Script (does not execute).
  assert.doesNotThrow(() => new vm.Script(projectsJs, { filename: 'projects.js' }));
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'app.js' }));

  // projects.js assertions: hide button in .proj-head, Project Hub hide button, filter hidden projects.
  assert.match(projectsJs, /proj-hide-btn/);
  assert.match(projectsJs, /projHubHideBtn/);
  assert.match(projectsJs, /hideProjectById/);
  assert.match(projectsJs, /allProjects\.filter\(\(p\)\s*=>\s*!p\.hidden\)/);

  // app.js assertions: project hide/unhide APIs, HIDDEN PROJECTS / HIDDEN UNITS sections, SHOW ALL.
  assert.match(appJs, /\/api\/projects\/\$\{encodeURIComponent\(projId\)\}\/hide/);
  assert.match(appJs, /\/api\/projects\/unhide/);
  assert.match(appJs, /HIDDEN PROJECTS/);
  assert.match(appJs, /HIDDEN UNITS/);
  assert.match(appJs, /个会话运行中/);
  assert.match(appJs, /async function hideProjectById/);
  assert.match(appJs, /async function unhideProjectById/);

  // ui.html assertions: Project Hub hide button, updated popover heading, no ?v= cache-busting on assets.
  assert.match(uiHtml, /id="projHubHideBtn"/);
  assert.match(uiHtml, /HIDDEN \/\/ 已隐藏（仍在运行）/);
  assert.doesNotMatch(uiHtml, /\/assets\/[^"]+\?v=/);

  // app.css assertions: styles for .proj-hide-btn and hidden popover project section.
  assert.match(appCss, /\.proj-hide-btn/);
  assert.match(appCss, /\.hidden-section-head/);
  assert.match(appCss, /\.hidden-proj-row/);
});
