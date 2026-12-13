import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPaperLibrary } from '../src/web/papers.mjs';
import { buildPaperJobCommand, createPaperJobManager } from '../src/web/paper-jobs.mjs';
import { startWebServer } from '../src/web.mjs';
import { harness } from './helpers.mjs';

function makeMockChild(pid = 0) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    return true;
  };
  return child;
}

function makeTempPapersDir(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-paper-jobs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const papersDir = path.join(tmp, 'papers');
  fs.mkdirSync(papersDir, { recursive: true });
  return { tmp, papersDir };
}

test('buildPaperJobCommand constructs non-interactive CLI commands for agy, claude, codex, dsh', () => {
  const agy = buildPaperJobCommand({ agent: 'agy', prompt: 'hello' });
  assert.equal(agy.cmd, 'agy');
  assert.deepEqual(agy.args, ['--dangerously-skip-permissions', '--model', 'gemini-4-neon-medium', '--output-format', 'text', '-p=hello']);

  const agyDashPrompt = buildPaperJobCommand({ agent: 'agy', prompt: '--focus on ablations' });
  assert.equal(agyDashPrompt.cmd, 'agy');
  assert.deepEqual(agyDashPrompt.args, ['--dangerously-skip-permissions', '--model', 'gemini-4-neon-medium', '--output-format', 'text', '-p=--focus on ablations']);

  const claude = buildPaperJobCommand({ agent: 'claude', prompt: 'hello' });
  assert.equal(claude.cmd, 'claude');
  assert.deepEqual(claude.args, ['-p', '--dangerously-skip-permissions', '--effort', 'medium', 'hello']);

  const codex = buildPaperJobCommand({ agent: 'codex', prompt: 'hello' });
  assert.equal(codex.cmd, 'codex');
  assert.deepEqual(codex.args, ['exec', '--yolo', '--skip-git-repo-check', 'hello']);

  const dsh = buildPaperJobCommand({ agent: 'dsh', prompt: 'hello' });
  assert.equal(dsh.cmd, 'agy');
  assert.deepEqual(dsh.args, ['--dangerously-skip-permissions', '--model', 'gemini-4-neon-medium', '--output-format', 'text', '-p=hello']);
});

test('paperJobManager: non-zero exit attaches log tail error summary (Error: priority, 160-char cap, empty fallback)', (t) => {
  const { papersDir } = makeTempPapersDir(t);
  const paperLib = createPaperLibrary({ papersDir });

  const spawned = [];
  const mgr = createPaperJobManager({
    paperLib,
    maxConcurrent: 3,
    readMemPct: () => 30,
    spawnFn: (cmd, args, opts) => {
      const child = makeMockChild(0);
      spawned.push({ cmd, args, opts, child });
      return child;
    },
  });
  t.after(() => mgr.close());

  // 1) Prioritizes Error: line over earlier non-error output and skips [paper-job] / blank lines
  const jErr = mgr.enqueue({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' });
  spawned[0].child.stdout.emit('data', '\nStarting paper reader...\n');
  spawned[0].child.stderr.emit('data', 'Error: invalid CLI flag ordering\nMore details here\n');
  spawned[0].child.emit('close', 2, null);
  const errJob = mgr.snapshot().jobs.find((x) => x.id === jErr.id);
  assert.equal(errJob.status, 'failed');
  assert.equal(errJob.exitCode, 2);
  assert.equal(errJob.error, '退出码 2 · Error: invalid CLI flag ordering');

  // 2) Falls back to first non-empty line when no Error:/error: line exists, truncated to 160 chars
  const jLong = mgr.enqueue({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' });
  const longLine = 'X'.repeat(220);
  spawned[1].child.stderr.emit('data', `\n  ${longLine}  \nsecond line\n`);
  spawned[1].child.emit('close', 1, null);
  const longJob = mgr.snapshot().jobs.find((x) => x.id === jLong.id);
  assert.equal(longJob.status, 'failed');
  assert.equal(longJob.error, `退出码 1 · ${'X'.repeat(160)}`);

  // 3) Keeps plain exit code message when log has only [paper-job] lines / empty output
  const jEmpty = mgr.enqueue({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' });
  spawned[2].child.emit('close', 2, null);
  const emptyJob = mgr.snapshot().jobs.find((x) => x.id === jEmpty.id);
  assert.equal(emptyJob.status, 'failed');
  assert.equal(emptyJob.error, '退出码 2');
});

test('paperJobManager: concurrency cap 2, bounded log reading, auto-drain queue, resultPaperId, cancel, retry, dismiss, restart recovery, and _jobs ignored by listPapers', async (t) => {
  const { papersDir } = makeTempPapersDir(t);
  const paperLib = createPaperLibrary({ papersDir });

  const spawned = [];
  const spawnFn = (cmd, args, opts) => {
    const child = makeMockChild(0); // pid=0 so kill() is called on mock without touching real OS pids
    spawned.push({ cmd, args, opts, child });
    return child;
  };

  let changeCount = 0;
  const mgr = createPaperJobManager({
    paperLib,
    maxConcurrent: 2,
    onChange: () => { changeCount += 1; },
    spawnFn,
    readMemPct: () => 35,
  });
  t.after(() => mgr.close());

  // Enqueue 3 jobs -> 2 running, 1 queued
  const j1 = mgr.enqueue({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' });
  const j2 = mgr.enqueue({ sourceType: 'url', source: 'https://openreview.net/forum?id=AbCdEf1234', mode: 'briefing', agent: 'claude' });
  const j3 = mgr.enqueue({ sourceType: 'url', source: 'https://example.com/paper.pdf', mode: 'briefing', agent: 'codex' });

  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].cmd, 'agy');
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[1].cmd, 'claude');
  assert.ok(changeCount >= 3);

  let snap = mgr.snapshot();
  assert.equal(snap.activeCount, 2);
  assert.equal(snap.queuedCount, 1);
  assert.equal(snap.jobs.find((x) => x.id === j1.id).status, 'running');
  assert.equal(snap.jobs.find((x) => x.id === j2.id).status, 'running');
  assert.equal(snap.jobs.find((x) => x.id === j3.id).status, 'queued');

  // Verify _jobs directory exists and is completely ignored by paperLib.listPapers()
  assert.ok(fs.existsSync(path.join(papersDir, '_jobs', 'jobs.json')));
  assert.deepEqual(paperLib.listPapers().papers, []);

  // Stream large stdout/stderr to j1 and verify bounded tailBytes log reading
  const bigLine = 'A'.repeat(2048) + '\n';
  spawned[0].child.stdout.emit('data', bigLine + 'MID_LINE\n');
  spawned[0].child.stderr.emit('data', 'TAIL_MARKER_12345\n');
  const fullLog = mgr.readLog(j1.id);
  assert.equal(fullLog.truncated, false);
  assert.ok(fullLog.log.includes('TAIL_MARKER_12345'));

  const tailLog = mgr.readLog(j1.id, { tailBytes: 1024 });
  assert.equal(tailLog.truncated, true);
  assert.ok(tailLog.log.length <= 1024);
  assert.ok(tailLog.log.includes('TAIL_MARKER_12345'));

  // Simulate j1 producing a paper folder and exiting with code 0
  const outPaperDir = path.join(papersDir, '2510.25889_test');
  fs.mkdirSync(outPaperDir, { recursive: true });
  fs.writeFileSync(path.join(outPaperDir, 'README.md'), '# Test Paper 2510.25889\n\n> **Takeaway**: Works.\n');
  spawned[0].child.emit('close', 0, null);

  // j1 done with resultPaperId detected; j3 automatically dequeued and started!
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].cmd, 'codex');
  snap = mgr.snapshot();
  const j1Done = snap.jobs.find((x) => x.id === j1.id);
  assert.equal(j1Done.status, 'done');
  assert.equal(j1Done.exitCode, 0);
  assert.equal(j1Done.resultPaperId, '2510.25889_test');
  assert.equal(snap.activeCount, 2);
  assert.equal(snap.queuedCount, 0);

  // paperLib.listPapers() sees the new paper and still ignores _jobs
  assert.deepEqual(paperLib.listPapers().papers.map((p) => p.id), ['2510.25889_test']);

  // Cancel j2 (running) -> sends SIGTERM and marks cancelled
  const j2Cancelled = mgr.cancel(j2.id);
  assert.equal(j2Cancelled.status, 'cancelled');
  assert.ok(spawned[1].child.signals.includes('SIGTERM'));
  spawned[1].child.emit('close', null, 'SIGTERM');

  // Retry j2 -> re-enqueued and spawned immediately (slot free)
  const j2Retried = mgr.retry(j2.id);
  assert.equal(j2Retried.status, 'running');
  assert.equal(spawned.length, 4);

  // Dismiss running job -> 409; dismiss completed j1 -> succeeds
  assert.throws(() => mgr.dismiss(j2.id), (err) => err.status === 409);
  mgr.dismiss(j1.id);
  assert.equal(mgr.snapshot().jobs.some((x) => x.id === j1.id), false);

  // Simulate service restart: new manager loads jobs.json and marks previously running jobs as failed
  const mgr2 = createPaperJobManager({
    paperLib,
    maxConcurrent: 2,
    spawnFn,
    readMemPct: () => 35,
  });
  t.after(() => mgr2.close());
  const snap2 = mgr2.snapshot();
  const j2AfterRestart = snap2.jobs.find((x) => x.id === j2.id);
  assert.equal(j2AfterRestart.status, 'failed');
  assert.match(j2AfterRestart.error, /重启/);
});

test('paperJobManager: RAM > 60% guard defers spawning until memory drops below threshold', async (t) => {
  const { papersDir } = makeTempPapersDir(t);
  const paperLib = createPaperLibrary({ papersDir });

  let memPct = 72.5;
  const spawned = [];
  const mgr = createPaperJobManager({
    paperLib,
    maxConcurrent: 2,
    pollIntervalMs: 250,
    readMemPct: () => memPct,
    spawnFn: (cmd, args, opts) => {
      const child = makeMockChild(0);
      spawned.push({ cmd, args, opts, child });
      return child;
    },
  });
  t.after(() => mgr.close());

  const job = mgr.enqueue({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' });
  assert.equal(job.status, 'queued');
  assert.equal(spawned.length, 0);
  assert.equal(mgr.snapshot().memPaused, true);
  assert.equal(mgr.snapshot().queuedCount, 1);

  // Drop RAM below 60% and wait for retry timer
  memPct = 42.0;
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(spawned.length, 1);
  assert.equal(mgr.snapshot().memPaused, false);
  assert.equal(mgr.snapshot().activeCount, 1);
});

test('HTTP integration: POST /api/papers/read creates headless job (no tmux), exposes jobs/log/cancel/retry/delete routes & snapshot.paperJobs', async (t) => {
  const { tmp, papersDir } = makeTempPapersDir(t);
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  // Existing paper for followup test
  const p1 = path.join(papersDir, '2611.18562_pear');
  fs.mkdirSync(p1, { recursive: true });
  fs.writeFileSync(path.join(p1, 'README.md'), '# PEAR\n\n> **Takeaway**: Fast.\n');

  const h = harness({ sessions: [] });
  const tmuxNewCalls = [];
  h.router.api.new = async (opts) => {
    tmuxNewCalls.push(opts);
    return { key: `%${50 + tmuxNewCalls.length}`, name: opts.name, kind: opts.agent, cwd: opts.cwd };
  };
  h.cfg.stateDir = stateDir;
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: 'pj-tok',
    quotaProbe: false,
    papersDir,
  };
  h.cfg.highlight = { enabled: false };

  const spawned = [];
  const web = await startWebServer({
    router: h.router,
    cfg: h.cfg,
    paperJobReadMemPct: () => 30,
    paperJobSpawnFn: (cmd, args, opts) => {
      const child = makeMockChild(0);
      spawned.push({ cmd, args, opts, child });
      return child;
    },
  });
  t.after(() => web.close());

  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer pj-tok', 'Content-Type': 'application/json' };

  // 1) POST /api/papers/read -> enqueues headless job, does NOT call router.api.new
  const readRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'arxiv', source: '2510.25889', mode: 'briefing', agent: 'agy' }),
  });
  assert.equal(readRes.status, 200);
  const readData = await readRes.json();
  assert.equal(readData.ok, true);
  assert.equal(readData.mode, 'briefing');
  assert.ok(readData.job?.id);
  assert.equal(readData.session, undefined);
  assert.equal(tmuxNewCalls.length, 0, 'POST /api/papers/read must NOT create a foreground tmux session');
  assert.equal(spawned.length, 1);

  // 2) GET /api/state includes paperJobs snapshot
  const stateRes = await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer pj-tok' } });
  assert.equal(stateRes.status, 200);
  const stateData = await stateRes.json();
  assert.equal(stateData.paperJobs.activeCount, 1);
  assert.equal(stateData.paperJobs.jobs[0].id, readData.job.id);

  // 3) GET /api/papers/jobs
  const jobsRes = await fetch(`${base}/api/papers/jobs`, { headers: { Authorization: 'Bearer pj-tok' } });
  assert.equal(jobsRes.status, 200);
  const jobsData = await jobsRes.json();
  assert.equal(jobsData.ok, true);
  assert.equal(jobsData.jobs.length, 1);

  // 4) GET /api/papers/jobs/:id/log
  spawned[0].child.stdout.emit('data', 'READING_PROGRESS_STEP_1\n');
  const logRes = await fetch(`${base}/api/papers/jobs/${encodeURIComponent(readData.job.id)}/log`, {
    headers: { Authorization: 'Bearer pj-tok' },
  });
  assert.equal(logRes.status, 200);
  const logData = await logRes.json();
  assert.equal(logData.ok, true);
  assert.ok(logData.log.includes('READING_PROGRESS_STEP_1'));

  // 5) POST /api/papers/jobs/:id/cancel
  const cancelRes = await fetch(`${base}/api/papers/jobs/${encodeURIComponent(readData.job.id)}/cancel`, {
    method: 'POST',
    headers: auth,
  });
  assert.equal(cancelRes.status, 200);
  const cancelData = await cancelRes.json();
  assert.equal(cancelData.job.status, 'cancelled');
  spawned[0].child.emit('close', null, 'SIGTERM');

  // 6) POST /api/papers/jobs/:id/retry
  const retryRes = await fetch(`${base}/api/papers/jobs/${encodeURIComponent(readData.job.id)}/retry`, {
    method: 'POST',
    headers: auth,
  });
  assert.equal(retryRes.status, 200);
  const retryData = await retryRes.json();
  assert.equal(retryData.job.status, 'running');
  assert.equal(spawned.length, 2);
  spawned[1].child.emit('close', 0, null);

  // 7) DELETE /api/papers/jobs/:id
  const delRes = await fetch(`${base}/api/papers/jobs/${encodeURIComponent(readData.job.id)}`, {
    method: 'DELETE',
    headers: auth,
  });
  assert.equal(delRes.status, 200);
  const afterDel = await (await fetch(`${base}/api/papers/jobs`, { headers: { Authorization: 'Bearer pj-tok' } })).json();
  assert.equal(afterDel.jobs.length, 0);

  // 8) POST /api/papers/:id/followup still creates an interactive tmux session
  const followRes = await fetch(`${base}/api/papers/2611.18562_pear/followup`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ doc: 'briefing', question: 'Explain method', agent: 'codex' }),
  });
  assert.equal(followRes.status, 200);
  assert.equal(tmuxNewCalls.length, 1);
});
