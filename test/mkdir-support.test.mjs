import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalDir, ensureSafeUserDir } from '../src/web/files.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness } from './helpers.mjs';

function homeTemp(t, prefix = '.fmux-mkdir-test-') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), prefix)));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('createLocalDir creates inside home, is idempotent, and rejects invalid names/files/outside parents', (t) => {
  const home = homeTemp(t);
  const parent = path.join(home, 'parent');
  fs.mkdirSync(parent);

  const first = createLocalDir({ parentPath: parent, name: 'fresh', home });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.path, path.join(parent, 'fresh'));
  assert.equal(fs.statSync(first.path).isDirectory(), true);

  const again = createLocalDir({ parentPath: parent, name: 'fresh', home });
  assert.deepEqual(again, { ok: true, created: false, path: path.join(parent, 'fresh') });

  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'bad\x00name', 'bad\nname', 'x'.repeat(121)]) {
    assert.throws(() => createLocalDir({ parentPath: parent, name: bad, home }), (err) => err.statusCode === 400);
  }

  fs.writeFileSync(path.join(parent, 'occupied'), 'not a dir');
  assert.throws(() => createLocalDir({ parentPath: parent, name: 'occupied', home }), (err) => err.statusCode === 400);
  assert.throws(() => createLocalDir({ parentPath: path.join(home, 'missing'), name: 'child', home }), (err) => err.statusCode === 400);

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-mkdir-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.throws(() => createLocalDir({ parentPath: outside, name: 'nope', home }), (err) => err.statusCode === 400);
  assert.equal(fs.existsSync(path.join(outside, 'nope')), false);
});

test('ensureSafeUserDir creates nested dirs inside home and rejects broad/outside/symlink-escape paths', (t) => {
  const home = homeTemp(t);
  const nested = path.join(home, 'a', 'b', 'c');
  const created = ensureSafeUserDir(nested, { home });
  assert.equal(created, fs.realpathSync(nested));
  assert.equal(fs.statSync(nested).isDirectory(), true);

  for (const bad of ['', '.', 'relative/path', home, '~', '/', `${home}\0x`]) {
    assert.throws(() => ensureSafeUserDir(bad, { home }), (err) => err.statusCode === 400, JSON.stringify(bad));
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-mkdir-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.throws(() => ensureSafeUserDir(path.join(outside, 'child'), { home }), (err) => err.statusCode === 400);

  const link = path.join(home, 'escape');
  fs.symlinkSync(outside, link, 'dir');
  assert.throws(() => ensureSafeUserDir(path.join(link, 'child'), { home }), (err) => err.statusCode === 400);
  assert.equal(fs.existsSync(path.join(outside, 'child')), false);

  const file = path.join(home, 'plain-file');
  fs.writeFileSync(file, 'x');
  assert.throws(() => ensureSafeUserDir(file, { home }), (err) => err.statusCode === 400);
});

test('createProjectStore.add creates missing project dirs in home but rejects outside-home paths', (t) => {
  const home = homeTemp(t);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-mkdir-state-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = createProjectStore(stateDir);
  const rootCwd = path.join(home, 'new-project');
  const project = store.add({ name: 'AutoMkdirProject', rootCwd });
  assert.equal(project.rootCwd, fs.realpathSync(rootCwd));
  assert.equal(fs.statSync(rootCwd).isDirectory(), true);

  const outside = `/nonexistent/fmux-mkdir-test-${Date.now()}`;
  assert.throws(() => store.add({ name: 'OutsideProject', rootCwd: outside }), (err) => {
    return err.status === 400 && /项目目录不存在/.test(err.message);
  });
  assert.equal(fs.existsSync(outside), false);

  const fileRoot = path.join(home, 'not-a-dir');
  fs.writeFileSync(fileRoot, 'x');
  assert.throws(() => store.add({ name: 'FileProject', rootCwd: fileRoot }), (err) => err.status === 400);
});

test('createSession auto-creates dirs only when createDir is true, inside home', async (t) => {
  const home = homeTemp(t);
  const h = harness({ sessions: [] });

  const cwd = path.join(home, 'created', 'session-dir');
  await h.router.createSession({ name: 'mkdir-ok', agent: 'shell', cwd, createDir: true });
  assert.equal(fs.statSync(cwd).isDirectory(), true);
  assert.equal(h.tmux.created.at(-1).cwd, fs.realpathSync(cwd));

  const manual = path.join(home, 'manual-missing');
  await assert.rejects(
    () => h.router.createSession({ name: 'mkdir-off', agent: 'shell', cwd: manual, createDir: false }),
    /目录不存在/,
  );
  await assert.rejects(
    () => h.router.createSession({ name: 'mkdir-default', agent: 'shell', cwd: manual }),
    /目录不存在/,
  );
  assert.equal(fs.existsSync(manual), false);

  const outside = path.join(os.tmpdir(), `fmux-mkdir-session-out-${Date.now()}`);
  await assert.rejects(
    () => h.router.createSession({ name: 'mkdir-out', agent: 'shell', cwd: outside, createDir: true }),
    /目录不存在/,
  );
  assert.equal(fs.existsSync(outside), false);
});
