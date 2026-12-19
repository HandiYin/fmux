import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Concierge } from '../src/concierge.mjs';
import { createCodexLocator } from '../src/codex-transcript.mjs';
import { createHighlighter } from '../src/highlight.mjs';
import { findDialog } from '../src/screen.mjs';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const localDay = (ts = Date.now()) => {
  const d = new Date(ts);
  return [
    String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};

test('codex rollout lookup checks today/yesterday shallowly and uses a negative cache to skip recursive scans', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-perf-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const oldId = '01a13b2b-467b-7281-ad15-e38412ba37b4';
  const newId = '01a1452e-752b-7a33-b2ad-bcaf44c44de0';
  const writeRollout = (id, day) => {
    const dir = path.join(home, 'sessions', ...day.split('-'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-${day}T00-00-00-${id}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/home/user' } })}\n`);
    return file;
  };
  const writeLock = (id) => {
    const dir = path.join(home, 'thread-writer-locks');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.lock`);
    fs.writeFileSync(file, '');
    return file;
  };
  const oldFile = writeRollout(oldId, '2020-01-01');
  let opened = [];
  const locate = createCodexLocator({
    home,
    hostname: 'host',
    files: async () => opened,
    cwdOf: async () => '/home/user',
  });

  const originalReaddirSync = fs.readdirSync;
  let recursiveCalls = 0;
  fs.readdirSync = function patchedReaddirSync(...args) {
    if (args[1] && typeof args[1] === 'object' && args[1].recursive) recursiveCalls++;
    return originalReaddirSync.apply(this, args);
  };
  try {
    opened = [writeLock(oldId)];
    assert.equal(await locate(1, {}), oldFile);
    assert.equal(recursiveCalls, 1, 'old rollout requires one full recursive scan');
    assert.equal(await locate(1, {}), oldFile);
    assert.equal(recursiveCalls, 1, 'cached rollout path avoids scanning');

    const newLock = writeLock(newId);
    opened = [newLock];
    assert.equal(await locate(1, {}), null);
    assert.equal(recursiveCalls, 1, 'shared 5s global index avoids extra recursive scan on miss');
    assert.equal(await locate(1, {}), null);
    assert.equal(recursiveCalls, 1, 'shared 5s global index suppresses repeated recursive scans within TTL');

    const newFile = writeRollout(newId, localDay());
    assert.equal(await locate(1, {}), newFile);
    assert.equal(recursiveCalls, 1, 'today directory shallow check finds the new rollout without extra recursive scan');
  } finally {
    fs.readdirSync = originalReaddirSync;
  }
});

test('T-70 P1-4: codex recent rollout lookup scans both today and yesterday and fails closed on duplicate matches', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-recent-dup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '01a1452e-752b-7a33-b2ad-bcaf44c44de0';
  const writeRollout = (day) => {
    const dir = path.join(home, 'sessions', ...day.split('-'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-${day}T00-00-00-${id}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/home/user' } })}\n`);
    return file;
  };
  const lockDir = path.join(home, 'thread-writer-locks');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, `${id}.lock`);
  fs.writeFileSync(lockFile, '');

  const today = localDay();
  const yesterday = localDay(Date.now() - 24 * 60 * 60 * 1000);
  assert.notEqual(today, yesterday);
  const todayFile = writeRollout(today);
  const yesterdayFile = writeRollout(yesterday);

  let opened = [lockFile];
  const locate = createCodexLocator({
    home,
    hostname: 'host',
    files: async () => opened,
    cwdOf: async () => '/home/user',
  });

  // One match in today AND one in yesterday: must NOT early-return the today hit; must fail closed.
  assert.equal(await locate(1, {}), null, 'duplicate rollout across today/yesterday must fail closed');
  assert.equal(await locate(1, {}), null, 'ambiguous recent lookup must stay fail-closed across polls');

  // Removing one duplicate leaves exactly one unique recent rollout, which may bind.
  fs.unlinkSync(todayFile);
  assert.equal(await locate(1, {}), yesterdayFile);
  opened = [];
});

test('findDialog skips a Recap banner candidate without swallowing a real confirmation dialog on the same screen', () => {
  const recap = `
 Your 2026 Codex Recap
 Based on sessions saved on this device.

 ❯ 1. Watch now
   2. Don’t ask again for 2026

 esc dismiss · type to continue
`;
  const numbered = `
 Do you want to proceed?
 ❯ 1. Yes
   2. No
`;
  const menu = `
 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`;

  assert.equal(findDialog(recap), null);
  const realNumbered = findDialog(`${numbered}\n${recap}`, 100);
  assert.ok(realNumbered);
  assert.equal(realNumbered.numbered, true);
  assert.deepEqual(realNumbered.options.map((o) => o.key), ['1', '2']);
  assert.match(realNumbered.question, /Do you want to proceed\?/);

  const realMenu = findDialog(`${menu}\n${recap}`, 100);
  assert.ok(realMenu);
  assert.equal(realMenu.numbered, false);
  assert.deepEqual(realMenu.options.map((o) => o.label), ['No, exit', 'Yes, I trust this folder']);
});

test('Concierge handles stdin EPIPE, rejects writes to unwritable stdin, and caps its read buffer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-concierge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-pi.sh');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 10\n');
  fs.chmodSync(bin, 0o755);

  const concierge = new Concierge({
    bin,
    cwd: dir,
    sessionDir: path.join(dir, 'pi-sessions'),
    promptFile: path.join(dir, 'prompt.md'),
    env: process.env,
  });
  let ended = null;
  concierge.on('end', (value) => { ended = value; });
  concierge.ensure();
  const child = concierge.child;
  assert.ok(child, 'fake pi should spawn');
  t.after(() => {
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  });

  concierge.busy = true;
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(concierge.child, null);
  assert.equal(concierge.busy, false);
  assert.ok(ended?.error, 'EPIPE should end the busy turn instead of crashing the hub');
  assert.match(ended.error, /EPIPE|stdin/);

  const unwritable = new Concierge({
    bin,
    cwd: dir,
    sessionDir: path.join(dir, 'pi-sessions-2'),
    promptFile: '',
    env: process.env,
  });
  unwritable.child = { pid: 0, stdin: { writable: false } };
  assert.equal(unwritable.send({ type: 'prompt', message: 'hello' }), false);
  assert.equal(unwritable.child, null);

  const bounded = new Concierge({
    bin,
    cwd: dir,
    sessionDir: dir,
    promptFile: '',
    env: process.env,
  });
  bounded.onData('x'.repeat(1536 * 1024));
  assert.ok(bounded.buffer.length <= 512 * 1024);
});

test('highlight disables deepseek-flash thinking, sets a timeout signal, falls back to deepseek-chat on empty/invalid JSON, and extracts fenced/balanced JSON', async () => {
  const sampleText = '本次修复已验证全部通过，核心结论是超时保护与模型回退均已生效并完成测试，同时补充了新一轮回归验证。';
  const highlightCalls = [];
  const highlight = createHighlighter({
    stateDir: '',
    apiKey: 'sk-highlight-stability',
    model: 'deepseek-flash',
    fetchImpl: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      highlightCalls.push({ payload, signal: opts.signal });
      if (payload.model === 'deepseek-flash') {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '' } }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: '说明 {not valid json} 结果如下：{"marks":[{"q":"超时保护与模型回退均已生效","k":"result"}],"tldr":"- 已完成"}\n尾部 {ignore}',
            },
          }],
        }),
      };
    },
  });
  assert.equal(highlight.request(sampleText).pending, true);
  let highlightReady = null;
  for (let i = 0; i < 40; i++) {
    await sleep(10);
    const res = highlight.request(sampleText);
    if (!res.pending) { highlightReady = res; break; }
  }
  assert.ok(highlightReady, 'expected highlight fallback to become ready');
  assert.equal(highlightReady.source, 'deepseek:deepseek-chat');
  assert.deepEqual(highlightReady.marks.map((m) => m.q), ['超时保护与模型回退均已生效']);
  assert.deepEqual(highlightCalls.map((c) => c.payload.model), ['deepseek-flash', 'deepseek-chat']);
  assert.deepEqual(highlightCalls[0].payload.thinking, { type: 'disabled' });
  assert.equal('thinking' in highlightCalls[1].payload, false);
  for (const call of highlightCalls) {
    assert.ok(call.signal instanceof AbortSignal, 'fetch must receive an AbortSignal timeout');
    assert.equal(call.signal.aborted, false);
  }

  const thoughtText = '排查高亮模块时发现 deepseek-flash 返回空内容，因此改为关闭思考模式并在超时时自动回退到 deepseek-chat 模型以保证稳定性。';
  const thoughtCalls = [];
  const thought = createHighlighter({
    stateDir: '',
    apiKey: 'sk-thought-stability',
    model: 'deepseek-flash',
    fetchImpl: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      thoughtCalls.push({ payload, signal: opts.signal });
      if (payload.model === 'deepseek-flash') {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json at all' } }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: 'Here is the summary:\n```json\n{"headline":"关闭思考并回退模型以恢复思维链总结","steps":["deepseek-flash 返回空内容时回退到 deepseek-chat","为请求增加超时保护避免并发槽被永久占用"]}\n```\nDone.',
            },
          }],
        }),
      };
    },
  });
  assert.equal(thought.requestThought(thoughtText).pending, true);
  let thoughtReady = null;
  for (let i = 0; i < 40; i++) {
    await sleep(10);
    const res = thought.requestThought(thoughtText);
    if (!res.pending) { thoughtReady = res; break; }
  }
  assert.ok(thoughtReady, 'expected thought summary fallback to become ready');
  assert.equal(thoughtReady.source, 'deepseek:deepseek-chat');
  assert.equal(thoughtReady.headline, '关闭思考并回退模型以恢复思维链总结');
  assert.equal(thoughtReady.steps.length, 2);
  assert.deepEqual(thoughtCalls.map((c) => c.payload.model), ['deepseek-flash', 'deepseek-chat']);
  assert.deepEqual(thoughtCalls[0].payload.thinking, { type: 'disabled' });
  assert.equal('thinking' in thoughtCalls[1].payload, false);
  for (const call of thoughtCalls) {
    assert.ok(call.signal instanceof AbortSignal, 'thought fetch must receive an AbortSignal timeout');
  }
});

test('AGY in-place relaunch rejects concurrent requests with 409 relaunch-in-progress and releases the lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-relaunch-mutex-'));
  const script = path.join(dir, 'agent.cjs');
  fs.writeFileSync(script, "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 400);\n");
  const shellProc = spawn('bash', ['-c', 'node "$0" & echo $!; wait', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let agentPid = 0;
  let web = null;
  try {
    agentPid = await new Promise((resolve, reject) => {
      let out = '';
      shellProc.stdout.setEncoding('utf8');
      shellProc.stdout.on('data', (chunk) => {
        out += chunk;
        const m = out.match(/^(\d+)/m);
        if (m && !agentPid) resolve(Number(m[1]));
      });
      shellProc.on('error', reject);
      shellProc.on('exit', (code) => {
        if (!agentPid) reject(new Error(`helper shell exited early: ${code}`));
      });
    });
    const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
    const s = session({
      key: '%1',
      name: 'agy-idle',
      kind: 'agy',
      status: 'idle',
      conversationId: convId,
      model: 'gemini-4-neon-high',
      agentPid,
    });
    const h = harness({ sessions: [s] });
    h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'relaunch-secret' };
    h.cfg.highlight = { enabled: false };
    web = await startWebServer({ router: h.router, cfg: h.cfg });
    const base = `http://127.0.0.1:${web.port}`;
    const headers = { Authorization: 'Bearer relaunch-secret', 'Content-Type': 'application/json' };
    const url = `${base}/api/session/%251/relaunch`;

    const first = fetch(url, { method: 'POST', headers, body: '{}' });
    await sleep(50);
    const second = fetch(url, { method: 'POST', headers, body: '{}' });
    const results = await Promise.all([first, second]);
    const bodies = await Promise.all(results.map((r) => r.json()));
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const conflict = bodies[results.findIndex((r) => r.status === 409)];
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'relaunch-in-progress');
    assert.equal(h.tmux.sent.length, 1, 'only one relaunch command may be sent');

    const after = await fetch(url, { method: 'POST', headers, body: '{}' });
    const afterBody = await after.json();
    assert.notEqual(afterBody.reason, 'relaunch-in-progress', 'lock must be released in finally');
  } finally {
    if (web) await web.close();
    if (agentPid) {
      try { process.kill(agentPid, 'SIGKILL'); } catch { /* already gone */ }
    }
    try { shellProc.kill('SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
