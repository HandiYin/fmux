import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProjectError, createProjectWorktree } from '../src/web/projects.mjs';

function tempDir(t, prefix = 'fmux-wt-create-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepoDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

function mockGit(handler) {
  const calls = [];
  const runGit = async (args, cwd, timeout) => {
    calls.push({ args: [...args], cwd, timeout });
    return handler(args, cwd, timeout, calls);
  };
  return { runGit, calls };
}

test('createProjectWorktree creates a worktree in a regular repo and passes the 45s timeout', async (t) => {
  const tmp = tempDir(t);
  const repo = makeRepoDir(path.join(tmp, 'repo'));
  const { runGit, calls } = mockGit(async (args, cwd) => {
    if (args[0] === 'rev-parse') return `${cwd}\n`;
    if (args[0] === 'worktree' && args[1] === 'add') return '';
    return '';
  });

  const result = await createProjectWorktree(repo, 'w1', { runGit });
  const expectedPath = path.join(tmp, '.fmux-worktrees', 'repo-w1');
  assert.equal(result.path, expectedPath);
  assert.equal(result.branch, 'fmux/w1');

  const addCall = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
  assert.ok(addCall, 'expected git worktree add call');
  assert.deepEqual(addCall.args, ['worktree', 'add', '-b', 'fmux/w1', expectedPath, 'HEAD']);
  assert.equal(addCall.cwd, repo);
  assert.equal(addCall.timeout, 45000);
  assert.equal(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'prune'), false);
});

test('createProjectWorktree auto-discovers the single child git repo under a shell workspace', async (t) => {
  const tmp = tempDir(t);
  const shell = path.join(tmp, 'workspace');
  const subRepo = makeRepoDir(path.join(shell, 'scalable-obj-tracking'));
  // Skipped/dot directories must not be treated as candidate repos.
  for (const ignored of ['data', 'node_modules', 'logs', '.hidden']) {
    makeRepoDir(path.join(shell, ignored));
  }
  const { runGit, calls } = mockGit(async (args, cwd) => {
    if (args[0] === 'rev-parse') {
      if (cwd === shell) {
        const err = new Error('not a git repository');
        err.stderr = 'fatal: not a git repository';
        throw err;
      }
      if (cwd === subRepo) return `${subRepo}\n`;
      throw new Error(`unexpected rev-parse cwd: ${cwd}`);
    }
    if (args[0] === 'worktree' && args[1] === 'add') return '';
    return '';
  });

  const result = await createProjectWorktree(shell, 'w-sub', { runGit });
  const addCall = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
  assert.ok(addCall);
  assert.equal(addCall.cwd, subRepo);
  assert.equal(addCall.timeout, 45000);
  assert.equal(result.path, path.join(shell, '.fmux-worktrees', 'scalable-obj-tracking-w-sub'));
  assert.equal(result.branch, 'fmux/w-sub');
});

test('createProjectWorktree returns a clear 400 listing child repos when multiple child git repos exist', async (t) => {
  const tmp = tempDir(t);
  const shell = path.join(tmp, 'workspace');
  makeRepoDir(path.join(shell, 'alpha-repo'));
  makeRepoDir(path.join(shell, 'beta-repo'));
  const { runGit, calls } = mockGit(async (args, cwd) => {
    if (args[0] === 'rev-parse' && cwd === shell) {
      const err = new Error('not a git repository');
      err.stderr = 'fatal: not a git repository';
      throw err;
    }
    if (args[0] === 'worktree' && args[1] === 'add') return '';
    return '';
  });

  await assert.rejects(
    () => createProjectWorktree(shell, 'w-multi', { runGit }),
    (err) => {
      assert.ok(err instanceof ProjectError);
      assert.equal(err.status, 400);
      assert.match(err.message, /alpha-repo/);
      assert.match(err.message, /beta-repo/);
      assert.match(err.message, /--cwd/);
      return true;
    },
  );
  assert.equal(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add'), false);
});

test('createProjectWorktree prunes stale metadata and retries with a unique branch on branch collision', async (t) => {
  const tmp = tempDir(t);
  const repo = makeRepoDir(path.join(tmp, 'repo'));
  let addAttempt = 0;
  const { runGit, calls } = mockGit(async (args) => {
    if (args[0] === 'rev-parse') return `${repo}\n`;
    if (args[0] === 'worktree' && args[1] === 'prune') return '';
    if (args[0] === 'worktree' && args[1] === 'list') return '';
    if (args[0] === 'worktree' && args[1] === 'add') {
      addAttempt += 1;
      if (addAttempt === 1) {
        // Simulate git leaving a half-created directory behind before failing on an existing branch.
        fs.mkdirSync(args[3], { recursive: true });
        const err = new Error('branch already exists');
        err.stderr = "fatal: a branch named 'fmux/w1' already exists";
        throw err;
      }
      return '';
    }
    return '';
  });

  const result = await createProjectWorktree(repo, 'w1', { runGit });
  assert.notEqual(result.branch, 'detached');
  assert.match(result.branch, /^fmux\/w1-[a-z0-9]+-[0-9a-f]{4}$/);
  assert.equal(result.path, path.join(tmp, '.fmux-worktrees', `repo-${result.branch.slice('fmux/'.length)}`));

  const addCalls = calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
  assert.equal(addCalls.length, 2);
  assert.deepEqual(addCalls[0].args.slice(0, 3), ['worktree', 'add', '-b']);
  assert.equal(addCalls[0].args[3], 'fmux/w1');
  assert.deepEqual(addCalls[1].args.slice(0, 3), ['worktree', 'add', '-b']);
  assert.notEqual(addCalls[1].args[3], addCalls[0].args[3]);
  assert.equal(addCalls[1].timeout, 45000);
  assert.equal(addCalls.some((c) => c.args.includes('--detach')), false);
  assert.ok(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'prune'), 'expected git worktree prune');
  // The half-created directory from the failed first attempt must be cleaned up.
  assert.equal(fs.existsSync(addCalls[0].args[4]), false);
});

test('createProjectWorktree falls back to detached HEAD only after the unique-branch retry also fails', async (t) => {
  const tmp = tempDir(t);
  const repo = makeRepoDir(path.join(tmp, 'repo'));
  let addAttempt = 0;
  const { runGit, calls } = mockGit(async (args) => {
    if (args[0] === 'rev-parse') return `${repo}\n`;
    if (args[0] === 'worktree' && args[1] === 'prune') return '';
    if (args[0] === 'worktree' && args[1] === 'list') return '';
    if (args[0] === 'worktree' && args[1] === 'add') {
      addAttempt += 1;
      if (addAttempt <= 2) {
        const err = new Error('worktree add failed');
        err.stderr = 'fatal: simulated failure';
        throw err;
      }
      return '';
    }
    return '';
  });

  const result = await createProjectWorktree(repo, 'w2', { runGit });
  assert.equal(result.branch, 'detached');
  const addCalls = calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
  assert.equal(addCalls.length, 3);
  assert.equal(addCalls[0].args.includes('--detach'), false);
  assert.equal(addCalls[1].args.includes('--detach'), false);
  assert.match(addCalls[1].args[3], /^fmux\/w2-[a-z0-9]+-[0-9a-f]{4}$/);
  assert.equal(addCalls[2].args.includes('--detach'), true);
  assert.equal(fs.existsSync(result.path), false); // mock git does not create the directory
});
