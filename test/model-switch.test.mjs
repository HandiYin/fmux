import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildHandbackNote,
  detectTrajectoryStall,
  judgeModelHandoff,
  judgeModelReturn,
  ModelSwitchController,
  renderCompactTrajectory,
  resolveSwitchTarget,
  sanitizeTaskPrompt,
  STALL_CALLS,
  STALL_ERROR_COUNT,
  STALL_ERROR_WINDOW,
  STALL_FAIL_REPEATS,
  STALL_MINUTES,
  STALL_REPEAT_COUNT,
  STALL_REPEAT_WINDOW,
} from '../src/model-switch.mjs';
import { adapters, lastTurns } from '../src/transcript.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(HERE, '..', 'src', 'model-switch.mjs');

async function withoutDeepSeekKey(fn) {
  const prevHome = process.env.HOME;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-modelswitch-nokey-'));
  delete process.env.DEEPSEEK_API_KEY;
  process.env.HOME = tmpHome;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function mockFetchRouter(handler) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const record = { url, init, body, prompt: body?.messages?.[1]?.content || '' };
    requests.push(record);
    const reply = await handler(record, requests.length);
    if (reply instanceof Error) throw reply;
    if (reply && typeof reply === 'object' && 'ok' in reply) return reply;
    const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content } }] }),
    };
  };
  return { fetchImpl, requests };
}

function healthyTurns(count, prefix = 'step') {
  return [{
    prompt: '实现并验证一个小功能',
    texts: ['正在读取代码上下文'],
    thoughts: ['先确认现状'],
    tools: Array.from({ length: count }, (_, i) => ({
      name: 'read_file',
      summary: `src/${prefix}-${i}.mjs`,
    })),
  }];
}

function stalledTurns() {
  return [{
    prompt: '修复构建失败',
    tools: Array.from({ length: STALL_FAIL_REPEATS }, () => ({
      name: 'bash',
      summary: 'npm test -- --runInBand',
      failed: true,
    })),
  }];
}

test('stall threshold constants match the documented contract', () => {
  assert.equal(STALL_FAIL_REPEATS, 4);
  assert.equal(STALL_ERROR_WINDOW, 10);
  assert.equal(STALL_ERROR_COUNT, 6);
  assert.equal(STALL_REPEAT_WINDOW, 15);
  assert.equal(STALL_REPEAT_COUNT, 3);
  assert.equal(STALL_MINUTES, 10);
  assert.equal(STALL_CALLS, 20);
});

test('rule 1: repeated_failure fires on the same failing call repeated without success', () => {
  const result = detectTrajectoryStall(stalledTurns());
  assert.ok(result);
  assert.equal(result.signal, 'repeated_failure');
  assert.equal(result.severity, 'high');
  assert.equal(result.stats.maxFailureStreak, 4);
  assert.match(result.detail, /连续失败 4 次/);

  // Three failures followed by a successful progress action do not trigger.
  const recovered = [
    ...Array.from({ length: 3 }, () => ({ name: 'bash', summary: 'npm test', isError: true })),
    { name: 'write_file', summary: 'src/fix.mjs' },
  ];
  assert.equal(detectTrajectoryStall(recovered), null);
});

test('rule 2: invalid_actions fires when >= 6 of the last 10 calls fail', () => {
  const calls = [];
  for (let i = 0; i < 4; i += 1) {
    calls.push({ name: 'write_file', summary: `src/out-${i}.mjs` });
  }
  for (let i = 0; i < 6; i += 1) {
    calls.push({ name: 'bash', summary: `cmd-${i} exited with error ${100 + i}`, failed: true });
  }
  const result = detectTrajectoryStall(calls);
  assert.ok(result);
  assert.equal(result.signal, 'invalid_actions');
  assert.equal(result.severity, 'high');
  assert.equal(result.stats.recentFailureCount, 6);

  // Only 5 failures in the last-10 window is below threshold, even if an older call failed.
  const prefix = [{ name: 'bash', summary: 'old failure', failed: true }];
  const below = [];
  for (let i = 0; i < 5; i += 1) below.push({ name: 'write_file', summary: `src/w-${i}.mjs` });
  for (let i = 0; i < 5; i += 1) below.push({ name: 'bash', summary: `cmd-${i} exited with error ${200 + i}`, failed: true });
  assert.equal(detectTrajectoryStall([...prefix, ...below]), null);
});

test('rule 3: repeated_action fires on no-progress repeated calls in the last 15', () => {
  const calls = [];
  for (let i = 0; i < 12; i += 1) {
    calls.push({ name: 'read_file', summary: `src/u-${i}.mjs` });
  }
  calls.push({ name: 'read_file', summary: 'src/a.mjs' });
  calls.push({ name: 'read_file', summary: 'src/a.mjs' });
  calls.push({ name: 'read_file', summary: 'src/a.mjs' });
  const result = detectTrajectoryStall(calls);
  assert.ok(result);
  assert.equal(result.signal, 'repeated_action');
  assert.equal(result.severity, 'medium');
  assert.equal(result.stats.topRepeatCount, 3);
  assert.equal(result.stats.recentProgressCount, 0);

  // With a successful commit inside the window, repeated reads are not flagged.
  const withCommit = [...calls.slice(0, 14), { name: 'bash', summary: 'git commit -m "progress"' }];
  assert.equal(detectTrajectoryStall(withCommit), null);
});

test('rule 4: no_progress requires >10 minutes without progress AND >=20 calls', () => {
  const t0 = 1_800_000_000_000;
  const toolCalls = (count) => Array.from({ length: count }, (_, i) => ({
    name: 'read_file',
    summary: `src/f-${i}.mjs`,
    ts: t0 + i * 1000,
  }));

  // 20 unique calls, no file change/commit for 11 minutes -> fires.
  const hit = detectTrajectoryStall(toolCalls(STALL_CALLS), { now: t0 + 11 * 60_000 });
  assert.ok(hit);
  assert.equal(hit.signal, 'no_progress');
  assert.equal(hit.severity, 'medium');
  assert.equal(hit.stats.callsSinceProgress, STALL_CALLS);
  assert.ok(hit.stats.elapsedMs >= STALL_MINUTES * 60_000);

  // 19 calls is below the call threshold.
  const tooFew = detectTrajectoryStall(toolCalls(STALL_CALLS - 1), { now: t0 + 11 * 60_000 });
  assert.equal(tooFew, null);

  // 20 calls but only 5 minutes elapsed.
  const tooSoon = detectTrajectoryStall(toolCalls(STALL_CALLS), { now: t0 + 5 * 60_000 });
  assert.equal(tooSoon, null);

  // A recent file edit resets the timer; old calls before it do not count.
  const withEdit = [
    ...toolCalls(20),
    { name: 'edit_file', summary: 'src/f-0.mjs', ts: t0 + 10 * 60_000 },
    { name: 'read_file', summary: 'src/after.mjs', ts: t0 + 11 * 60_000 },
  ];
  assert.equal(detectTrajectoryStall(withEdit, { now: t0 + 12 * 60_000 }), null);
});

test('successful outputs mentioning "0 failed" / "fail 0" are not misclassified as failures', () => {
  const calls = [];
  for (let i = 0; i < 6; i += 1) {
    calls.push({ name: 'bash', summary: `npm test -- suite-${i}: 12 passed, 0 failed`, ts: 1 });
  }
  for (let i = 0; i < 4; i += 1) {
    calls.push({ name: 'bash', summary: `lint-${i}: fail 0`, ts: 1 });
  }
  assert.equal(detectTrajectoryStall(calls), null);

  const result = detectTrajectoryStall(calls.map((c) => ({ ...c, isError: true })));
  assert.ok(result);
  assert.equal(result.signal, 'invalid_actions');
});

test('normal progress trajectories do not trigger any stall signal', () => {
  const turns = [{
    prompt: '加一个开关',
    texts: ['已完成修改并验证'],
    tools: [
      { name: 'read_file', summary: 'src/a.mjs' },
      { name: 'write_file', summary: 'src/a.mjs' },
      { name: 'edit_file', summary: 'src/a.mjs' },
      { name: 'bash', summary: 'npm test: 10 passed, 0 failed' },
      { name: 'bash', summary: 'git commit -m "feat: add switch"' },
    ],
  }];
  assert.equal(detectTrajectoryStall(turns), null);
});

test('resolveSwitchTarget generates downshift commands for every agent kind', () => {
  assert.deepEqual(
    resolveSwitchTarget('agy', 'gemini-4-neon-high', 'high', 'downshift'),
    {
      model: 'gemini-3.8-flash-medium',
      effort: 'medium',
      command: '/model gemini-3.8-flash-medium',
      commands: ['/model gemini-3.8-flash-medium'],
      label: 'Gemini 3.8 Flash · medium',
    },
  );
  assert.deepEqual(
    resolveSwitchTarget('agy', 'gemini-3.8-flash-medium', 'medium', 'downshift'),
    {
      model: 'gemini-3.8-flash-low',
      effort: 'low',
      command: '/effort low',
      commands: ['/effort low'],
      label: 'Flash · low',
    },
  );
  assert.equal(resolveSwitchTarget('agy', 'gemini-3.8-flash-low', 'low', 'downshift'), null);

  assert.deepEqual(
    resolveSwitchTarget('codex', 'GPT-6.3-ASTRA', 'high', 'downshift'),
    {
      model: 'gpt-6.3-astra',
      effort: 'low',
      command: '/model gpt-6.3-astra --reasoning=low',
      commands: ['/model gpt-6.3-astra --reasoning=low'],
      label: 'gpt-6.3-astra · low',
    },
  );
  assert.deepEqual(
    resolveSwitchTarget('codex', '', 'high', 'downshift'),
    {
      model: 'gpt-6.3-astra',
      effort: 'low',
      command: '/model gpt-6.3-astra --reasoning=low',
      commands: ['/model gpt-6.3-astra --reasoning=low'],
      label: 'gpt-6.3-astra · low',
    },
  );
  assert.equal(resolveSwitchTarget('codex', 'gpt-6.3-astra', 'low', 'downshift'), null);

  assert.deepEqual(
    resolveSwitchTarget('claude', 'claude-opus-5-5', 'high', 'downshift'),
    {
      model: 'sonnet',
      effort: 'medium',
      command: '/model sonnet',
      commands: ['/model sonnet', '/effort medium'],
      label: 'Claude Sonnet',
    },
  );
  assert.deepEqual(
    resolveSwitchTarget('claude', 'sonnet', 'high', 'downshift'),
    {
      model: 'sonnet',
      effort: 'low',
      command: '/effort low',
      commands: ['/effort low'],
      label: 'Sonnet · low',
    },
  );
  assert.equal(resolveSwitchTarget('claude', 'sonnet', 'low', 'downshift'), null);
  assert.equal(resolveSwitchTarget('claude', '', 'high', 'downshift'), null);

  assert.equal(resolveSwitchTarget('dsh', 'deepseek-flash', 'high', 'downshift'), null);
  assert.equal(resolveSwitchTarget('unknown', 'foo', 'high', 'downshift'), null);
});

test('resolveSwitchTarget generates upshift commands restoring originals or strong defaults', () => {
  assert.deepEqual(
    resolveSwitchTarget('agy', 'gemini-3.8-flash-medium', 'medium', 'upshift', {
      model: 'gemini-4-neon-high',
      effort: 'high',
    }),
    {
      model: 'gemini-4-neon-high',
      effort: 'high',
      command: '/model gemini-4-neon-high',
      commands: ['/model gemini-4-neon-high'],
      label: 'Gemini 4 Neon · high',
    },
  );
  const agyDefault = resolveSwitchTarget('agy', 'gemini-3.8-flash-medium', 'medium', 'upshift');
  assert.equal(agyDefault.command, '/model gemini-4-neon-high');
  assert.equal(agyDefault.effort, 'high');

  assert.deepEqual(
    resolveSwitchTarget('codex', 'gpt-6.3-astra', 'low', 'upshift', {
      model: 'GPT-6.3-Astra',
      effort: 'high',
    }),
    {
      model: 'gpt-6.3-astra',
      effort: 'high',
      command: '/model gpt-6.3-astra --reasoning=high',
      commands: ['/model gpt-6.3-astra --reasoning=high'],
      label: 'gpt-6.3-astra · high',
    },
  );
  const codexDefault = resolveSwitchTarget('codex', 'gpt-6.3-astra', 'low', 'upshift');
  assert.equal(codexDefault.command, '/model gpt-6.3-astra --reasoning=high');
  assert.equal(codexDefault.effort, 'high');

  assert.deepEqual(
    resolveSwitchTarget('claude', 'sonnet', 'low', 'upshift', { model: 'opus', effort: 'high' }),
    {
      model: 'opus',
      effort: 'high',
      command: '/model opus',
      commands: ['/model opus', '/effort high'],
      label: 'Claude Opus',
    },
  );
  const claudeDefault = resolveSwitchTarget('claude', 'sonnet', 'low', 'upshift');
  assert.equal(claudeDefault.model, 'opus');
  assert.equal(claudeDefault.command, '/model opus');
  assert.deepEqual(claudeDefault.commands, ['/model opus', '/effort high']);
});

test('resolveSwitchTarget normalizes UI display names to CLI slugs and emits split Claude commands', () => {
  const agyUp = resolveSwitchTarget('agy', 'gemini-3.8-flash-medium', 'medium', 'upshift', {
    model: 'Gemini 4 Neon · high',
    effort: 'high',
  });
  assert.equal(agyUp.model, 'gemini-4-neon-high');
  assert.equal(agyUp.command, '/model gemini-4-neon-high');
  assert.deepEqual(agyUp.commands, ['/model gemini-4-neon-high']);
  assert.ok(!agyUp.commands.some((c) => c.includes('·') || /\s[A-Z]/.test(c)));

  const agyDown = resolveSwitchTarget('agy', 'Gemini 4 Neon · high', 'high', 'downshift');
  assert.equal(agyDown.command, '/model gemini-3.8-flash-medium');
  assert.deepEqual(agyDown.commands, ['/model gemini-3.8-flash-medium']);

  const agyFlashDown = resolveSwitchTarget('agy', 'Gemini 3.8 Flash · medium', 'medium', 'downshift');
  assert.equal(agyFlashDown.command, '/effort low');
  assert.deepEqual(agyFlashDown.commands, ['/effort low']);

  const codexDown = resolveSwitchTarget('codex', 'GPT-6.3-Astra · high', 'high', 'downshift');
  assert.equal(codexDown.model, 'gpt-6.3-astra');
  assert.equal(codexDown.command, '/model gpt-6.3-astra --reasoning=low');

  const claudeDown = resolveSwitchTarget('claude', 'claude-opus-5-5', 'high', 'downshift');
  assert.deepEqual(claudeDown.commands, ['/model sonnet', '/effort medium']);
  const claudeUp = resolveSwitchTarget('claude', 'sonnet', 'low', 'upshift', {
    model: 'Claude Opus',
    effort: 'high',
  });
  assert.equal(claudeUp.model, 'opus');
  assert.deepEqual(claudeUp.commands, ['/model opus', '/effort high']);
});

test('renderCompactTrajectory includes prompt, recent text/tools, and strictly respects limits', () => {
  const turns = [{
    prompt: '实现一个功能：' + '目标'.repeat(50),
    texts: ['最近一次执行结果'],
    thoughts: ['思考摘要'],
    tools: Array.from({ length: 12 }, (_, i) => ({
      name: i === 11 ? 'bash' : 'read_file',
      summary: i === 11 ? 'npm test error' : `src/long-${i}-${'x'.repeat(40)}.mjs`,
      failed: i === 11,
    })),
  }];
  const compact = renderCompactTrajectory(turns, { maxSteps: 5, maxChars: 600 });
  assert.ok(compact.length <= 600);
  assert.match(compact, /任务目标/);
  assert.match(compact, /最近一次执行结果/);
  assert.match(compact, /\[FAILED\]/);
  assert.ok(!compact.includes('src/long-0-'));

  const tiny = renderCompactTrajectory(turns, { maxSteps: 40, maxChars: 80 });
  assert.ok(tiny.length <= 80);
});

test('judgeModelHandoff parses strict JSON and safely falls back on any failure', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '方案已确定，剩余仅为补测试与整理文档',
  }));
  const ok = await judgeModelHandoff({
    taskPrompt: '补全单元测试',
    turns: healthyTurns(5),
    currentModel: 'gemini-4-neon-high',
    kind: 'agy',
    apiKey: 'test-key',
    fetchImpl,
  });
  assert.equal(ok.handoff, true);
  assert.equal(ok.phase, 'routine_execution');
  assert.match(ok.reason, /方案已确定/);
  assert.match(ok.source, /deepseek/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, 'deepseek-flash');
  assert.match(requests[0].prompt, /低推理密度的常规执行阶段/);
  assert.match(requests[0].prompt, /补全单元测试/);

  // No key available: no fetch attempted, safe conservative fallback.
  const beforeNoKey = requests.length;
  const noKey = await withoutDeepSeekKey(() => judgeModelHandoff({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: '',
    fetchImpl,
  }));
  assert.equal(requests.length, beforeNoKey);
  assert.deepEqual(
    { handoff: noKey.handoff, phase: noKey.phase, source: noKey.source },
    { handoff: false, phase: 'fallback', source: 'fallback' },
  );

  // Network error fallback.
  const failing = mockFetchRouter(() => new Error('network down'));
  const netFail = await judgeModelHandoff({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: 'test-key',
    fetchImpl: failing.fetchImpl,
  });
  assert.equal(netFail.handoff, false);
  assert.equal(netFail.phase, 'fallback');
  assert.equal(netFail.source, 'fallback');
  assert.match(netFail.reason, /network down/);

  // Malformed non-JSON response fallback.
  const badJson = mockFetchRouter(() => 'not json at all');
  const parseFail = await judgeModelHandoff({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: 'test-key',
    fetchImpl: badJson.fetchImpl,
  });
  assert.equal(parseFail.handoff, false);
  assert.equal(parseFail.source, 'fallback');

  // HTTP 500 fallback.
  const httpFail = mockFetchRouter(() => ({ ok: false, status: 500, json: async () => ({}) }));
  const httpRes = await judgeModelHandoff({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: 'test-key',
    fetchImpl: httpFail.fetchImpl,
  });
  assert.equal(httpRes.handoff, false);
  assert.equal(httpRes.source, 'fallback');
});

test('judgeModelReturn parses JSON and conservatively returns handback on failure', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handback: true,
    phase: 'needs_architecture_decision',
    reason: '出现新的架构取舍，需要强模型拍板',
  }));
  const ok = await judgeModelReturn({
    taskPrompt: '重构模块',
    brief: '已完成基础拆分',
    turns: healthyTurns(6),
    currentModel: 'gemini-3.8-flash-medium',
    kind: 'agy',
    apiKey: 'test-key',
    fetchImpl,
  });
  assert.equal(ok.handback, true);
  assert.equal(ok.phase, 'needs_architecture_decision');
  assert.match(ok.source, /deepseek/);
  assert.match(requests[0].prompt, /模型回升裁判/);
  assert.match(requests[0].prompt, /已完成基础拆分/);

  const noKey = await withoutDeepSeekKey(() => judgeModelReturn({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: '',
    fetchImpl,
  }));
  assert.equal(noKey.handback, true);
  assert.equal(noKey.phase, 'fallback');
  assert.equal(noKey.source, 'fallback');

  const failing = mockFetchRouter(() => new Error('timeout'));
  const fail = await judgeModelReturn({
    taskPrompt: 'x',
    turns: healthyTurns(2),
    apiKey: 'test-key',
    fetchImpl: failing.fetchImpl,
  });
  assert.equal(fail.handback, true);
  assert.equal(fail.source, 'fallback');
});

test('buildHandbackNote enforces <=300 chars and provides a structured local fallback', async () => {
  const longSummary = `已完成：改造核心模块并补齐回归测试。${'细节说明'.repeat(80)}`;
  const { fetchImpl, requests } = mockFetchRouter(() => longSummary);
  const note = await buildHandbackNote({
    turns: healthyTurns(4),
    brief: '聚焦模型切换',
    apiKey: 'test-key',
    fetchImpl,
  });
  assert.equal(typeof note, 'string');
  assert.ok(note.length > 0 && note.length <= 300);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, 'deepseek-flash');
  assert.match(requests[0].prompt, /不超过300字/);

  // No key -> local structured fallback with all four sections.
  const fallback = await withoutDeepSeekKey(() => buildHandbackNote({
    turns: stalledTurns(),
    brief: '上下文简报',
    apiKey: '',
    fetchImpl,
  }));
  assert.equal(typeof fallback, 'string');
  assert.ok(fallback.length > 0 && fallback.length <= 300);
  for (const label of ['已完成：', '当前状态：', '未解决：', '未核验项：']) {
    assert.ok(fallback.includes(label), `fallback should include ${label}`);
  }
  assert.match(fallback, /npm test/);

  // Network failure also falls back locally.
  const failing = mockFetchRouter(() => new Error('offline'));
  const netFallback = await buildHandbackNote({
    turns: healthyTurns(2),
    apiKey: 'test-key',
    fetchImpl: failing.fetchImpl,
  });
  assert.ok(netFallback.length <= 300);
  assert.ok(netFallback.includes('未核验项：'));
});

test('ModelSwitchController default config is disabled while stall detection stays zero-cost', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({ handoff: true, phase: 'x', reason: 'y' }));
  const ctrl = new ModelSwitchController({ apiKey: 'test-key', fetchImpl });
  assert.deepEqual(ctrl.getConfig(), { enabled: false, mode: 'one_way', judgeEvery: 10 });

  // checkStall always runs with zero network cost, even when disabled.
  const stall = ctrl.checkStall('disabled-session', stalledTurns());
  assert.equal(stall.signal, 'repeated_failure');
  const stale = ctrl.checkStall('disabled-session', healthyTurns(3));
  assert.equal(stale, null);

  // evaluateSession reports stall_alert without invoking the judge when disabled.
  const alert = await ctrl.evaluateSession({
    sessionKey: 'disabled-session',
    kind: 'agy',
    model: 'gemini-4-neon-high',
    effort: 'high',
    turns: stalledTurns(),
  });
  assert.equal(alert.action, 'stall_alert');
  assert.equal(alert.signal, 'repeated_failure');
  assert.equal(alert.target, null);
  assert.equal(requests.length, 0);

  // Healthy disabled session does nothing.
  const idle = await ctrl.evaluateSession({
    sessionKey: 'healthy-session',
    kind: 'agy',
    model: 'gemini-4-neon-high',
    effort: 'high',
    turns: healthyTurns(20),
  });
  assert.equal(idle.action, 'none');
  assert.equal(idle.phase, 'disabled');
  assert.equal(requests.length, 0);
});

test('one_way Worker downshifts once and never auto-upshifts', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '方案已确定，可降档执行',
  }));
  const ctrl = new ModelSwitchController({ judgeEvery: 5, cooldownMs: 60_000, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 5 });
  assert.equal(ctrl.getConfig().mode, 'one_way');

  const t0 = 2_000_000_000_000;
  const down = await ctrl.evaluateSession({
    sessionKey: 'worker-a',
    kind: 'agy',
    model: 'gemini-4-neon-high',
    effort: 'high',
    role: 'worker',
    turns: healthyTurns(5),
    now: t0,
  });
  assert.equal(down.action, 'downshift');
  assert.equal(down.target.model, 'gemini-3.8-flash-medium');
  assert.equal(down.target.command, '/model gemini-3.8-flash-medium');
  assert.equal(down.signal, null);
  assert.equal(requests.length, 1);
  assert.match(requests[0].prompt, /模型交接裁判/);

  const session = ctrl.snapshot().sessions['worker-a'];
  assert.equal(session.switchedDown, true);
  assert.equal(session.originalModel, 'gemini-4-neon-high');
  assert.equal(session.originalEffort, 'high');
  assert.equal(session.currentTarget.model, 'gemini-3.8-flash-medium');
  assert.equal(session.switches.length, 1);
  assert.equal(session.switches[0].action, 'downshift');
  assert.ok(session.estimatedSavedCalls > 0);

  // Later steps on the downshifted session never trigger an automatic upshift in one_way mode.
  const later = await ctrl.evaluateSession({
    sessionKey: 'worker-a',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    role: 'worker',
    turns: healthyTurns(12),
    now: t0 + 120_000,
  });
  assert.equal(later.action, 'none');
  assert.equal(later.phase, 'one_way');
  assert.equal(requests.length, 1);
  assert.equal(ctrl.snapshot().sessions['worker-a'].switchedDown, true);
  assert.equal(ctrl.snapshot().sessions['worker-a'].switches.length, 1);
});

test('bidirectional session downshifts, then judge-triggered upshift attaches handbackNote', async () => {
  const { fetchImpl, requests } = mockFetchRouter((req) => {
    if (req.prompt.includes('模型回升裁判')) {
      return { handback: true, phase: 'quality_degraded', reason: '轻量模型输出退化，需交回强模型' };
    }
    if (req.prompt.includes('不超过300字')) {
      return '已完成：实现模型切换控制器。\n当前状态：基础测试已跑通。\n未解决：待补边界用例。\n未核验项：全量回归待复核。';
    }
    return { handoff: true, phase: 'routine_execution', reason: '剩余工作为常规补测试' };
  });
  const ctrl = new ModelSwitchController({ judgeEvery: 5, cooldownMs: 60_000, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'bidirectional' });
  const t0 = 2_100_000_000_000;

  const down = await ctrl.evaluateSession({
    sessionKey: 'bidir-1',
    kind: 'agy',
    model: 'gemini-4-neon-high',
    effort: 'high',
    turns: healthyTurns(5),
    now: t0,
  });
  assert.equal(down.action, 'downshift');
  assert.equal(down.phase, 'routine_execution');

  // Below judgeEvery step delta -> no judge call.
  const same = await ctrl.evaluateSession({
    sessionKey: 'bidir-1',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    turns: healthyTurns(5),
    now: t0 + 1000,
  });
  assert.equal(same.action, 'none');
  assert.equal(same.phase, 'below_threshold');
  assert.equal(requests.length, 1);

  // Enough new steps but still inside cooldown -> debounced, no judge call.
  const cooled = await ctrl.evaluateSession({
    sessionKey: 'bidir-1',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    turns: healthyTurns(10),
    now: t0 + 1000,
  });
  assert.equal(cooled.action, 'none');
  assert.equal(cooled.phase, 'cooldown');
  assert.equal(requests.length, 1);

  // After cooldown and enough new steps -> judgeModelReturn says handback, then handback note.
  const up = await ctrl.evaluateSession({
    sessionKey: 'bidir-1',
    kind: 'agy',
    model: 'gemini-3.8-flash-medium',
    effort: 'medium',
    turns: healthyTurns(15),
    now: t0 + 70_000,
  });
  assert.equal(up.action, 'upshift');
  assert.equal(up.target.model, 'gemini-4-neon-high');
  assert.equal(up.target.command, '/model gemini-4-neon-high');
  assert.equal(up.phase, 'quality_degraded');
  assert.match(up.reason, /输出退化/);
  assert.equal(typeof up.handbackNote, 'string');
  assert.ok(up.handbackNote.length > 0 && up.handbackNote.length <= 300);
  assert.match(up.handbackNote, /已完成/);
  assert.equal(requests.length, 3);
  assert.match(requests[1].prompt, /模型回升裁判/);
  assert.match(requests[2].prompt, /不超过300字/);

  const snap = ctrl.snapshot();
  const session = snap.sessions['bidir-1'];
  assert.equal(session.switchedDown, false);
  assert.equal(session.currentTarget, null);
  assert.deepEqual(session.switches.map((s) => s.action), ['downshift', 'upshift']);
  assert.equal(snap.totalDownshifts, 1);
  assert.equal(snap.totalUpshifts, 1);
  assert.ok(snap.estimatedSavedCalls > 0);
  assert.equal(snap.mode, 'bidirectional');
});

test('bidirectional session upshifts immediately on stall signal with handbackNote', async () => {
  const { fetchImpl, requests } = mockFetchRouter((req) => {
    if (req.prompt.includes('不超过300字')) {
      return '已完成：原方案与实现。\n当前状态：重复失败卡住。\n未解决：测试未通过。\n未核验项：需强模型复核。';
    }
    return { handoff: true, phase: 'routine_execution', reason: '可降档' };
  });
  const ctrl = new ModelSwitchController({ judgeEvery: 5, cooldownMs: 600_000, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'bidirectional' });
  const t0 = 2_200_000_000_000;

  const down = await ctrl.evaluateSession({
    sessionKey: 'bidir-stall',
    kind: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'high',
    turns: healthyTurns(5),
    now: t0,
  });
  assert.equal(down.action, 'downshift');
  assert.equal(down.target.command, '/model gpt-6.3-astra --reasoning=low');

  // Cooldown is still active, but a stall signal bypasses it and ups the model back.
  const up = await ctrl.evaluateSession({
    sessionKey: 'bidir-stall',
    kind: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'low',
    turns: stalledTurns(),
    now: t0 + 1000,
  });
  assert.equal(up.action, 'upshift');
  assert.equal(up.phase, 'stall');
  assert.equal(up.signal, 'repeated_failure');
  assert.equal(up.target.model, 'gpt-6.3-astra');
  assert.equal(up.target.effort, 'high');
  assert.equal(up.target.command, '/model gpt-6.3-astra --reasoning=high');
  assert.equal(typeof up.handbackNote, 'string');
  assert.ok(up.handbackNote.length > 0 && up.handbackNote.length <= 300);
  assert.equal(requests.length, 2);
  assert.equal(ctrl.snapshot().sessions['bidir-stall'].switchedDown, false);
  assert.equal(ctrl.snapshot().activeStalls, 1);
});

test('serialize/restore preserves config, sessions, histories, and cooldown state', async () => {
  const { fetchImpl } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '可降档',
  }));
  const ctrl = new ModelSwitchController({ judgeEvery: 4, cooldownMs: 30_000, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'bidirectional', judgeEvery: 4 });
  const t0 = 2_300_000_000_000;
  await ctrl.evaluateSession({
    sessionKey: 'persist-1',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: healthyTurns(4),
    now: t0,
  });

  const state = ctrl.serialize();
  assert.equal(state.enabled, true);
  assert.equal(state.mode, 'bidirectional');
  assert.equal(state.judgeEvery, 4);
  assert.equal(state.sessions['persist-1'].switchedDown, true);

  const restored = new ModelSwitchController({
    state,
    judgeEvery: 99,
    cooldownMs: 1,
    apiKey: 'test-key',
    fetchImpl,
  });
  assert.deepEqual(restored.getConfig(), { enabled: true, mode: 'bidirectional', judgeEvery: 4 });
  assert.deepEqual(restored.snapshot(), ctrl.snapshot());

  // Restored cooldown still blocks an immediate judge attempt.
  const blocked = await restored.evaluateSession({
    sessionKey: 'persist-1',
    kind: 'claude',
    model: 'sonnet',
    effort: 'medium',
    turns: healthyTurns(8),
    now: t0 + 1000,
  });
  assert.equal(blocked.action, 'none');
  assert.equal(blocked.phase, 'cooldown');

  // Mutating the serialized snapshot does not leak back into the controller.
  state.sessions['persist-1'].switches.push({ action: 'downshift' });
  assert.equal(ctrl.snapshot().sessions['persist-1'].switches.length, 1);
});

test('renderCompactTrajectory and judges never leak raw thoughts or credentials and cap taskPrompt at 4000 chars', async () => {
  const secretPrompt = `请处理任务 ${'长'.repeat(4500)} Bearer abc.def.ghi sk-live-secret123456 pj_token_abcdef123`;
  const turns = [{
    prompt: secretPrompt,
    texts: ['最近执行结果 sk-anothersecret'],
    thoughts: ['RAW_THOUGHT_MUST_NOT_LEAK'],
    tools: [{ name: 'bash', summary: 'curl -H "Bearer tooltok123" example.com' }],
  }];
  const compact = renderCompactTrajectory(turns, { maxSteps: 10, maxChars: 16000 });
  assert.ok(!compact.includes('RAW_THOUGHT_MUST_NOT_LEAK'));
  assert.ok(!compact.includes('sk-live-secret123456'));
  assert.ok(!compact.includes('pj_token_abcdef123'));
  assert.ok(!compact.includes('abc.def.ghi'));
  assert.ok(compact.includes('[REDACTED]'));

  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine',
    reason: 'ok',
  }));
  await judgeModelHandoff({
    taskPrompt: secretPrompt,
    turns,
    currentModel: 'gemini-4-neon-high',
    kind: 'agy',
    apiKey: 'test-key',
    fetchImpl,
  });
  const prompt = requests[0].prompt;
  assert.ok(!prompt.includes('RAW_THOUGHT_MUST_NOT_LEAK'));
  assert.ok(!prompt.includes('sk-live-secret123456'));
  assert.ok(!prompt.includes('pj_token_abcdef123'));
  assert.ok(!prompt.includes('abc.def.ghi'));
  assert.ok(prompt.includes('[REDACTED]'));
  // The task section is strictly capped at 4000 chars.
  const taskSection = prompt.split('任务目标：\n')[1]?.split('\n\n近期轨迹：')[0] || '';
  assert.ok(taskSection.length <= 4000, `task prompt length ${taskSection.length}`);
});

test('evaluateSession dryCommit does not mutate switch state until commitSwitch is called', async () => {
  const { fetchImpl } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '方案已确定',
  }));
  const ctrl = new ModelSwitchController({ judgeEvery: 5, cooldownMs: 60_000, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 5 });
  const t0 = 2_400_000_000_000;
  const dry = await ctrl.evaluateSession({
    sessionKey: 'dry-1',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: healthyTurns(5),
    now: t0,
    dryCommit: true,
  });
  assert.equal(dry.action, 'downshift');
  assert.ok(dry.pendingCommit);
  let session = ctrl.snapshot().sessions['dry-1'];
  assert.equal(session.switchedDown, false);
  assert.equal(session.switches.length, 0);
  assert.equal(session.estimatedSavedCalls, 0);
  assert.equal(session.originalModel, '');

  assert.equal(ctrl.commitSwitch('dry-1', dry, { now: t0 }), true);
  session = ctrl.snapshot().sessions['dry-1'];
  assert.equal(session.switchedDown, true);
  assert.equal(session.switches.length, 1);
  assert.equal(session.originalModel, 'opus');
  assert.equal(session.originalEffort, 'high');
  assert.ok(session.estimatedSavedCalls > 0);
  assert.equal(session.currentTarget.model, 'sonnet');
  assert.deepEqual(session.currentTarget.commands, ['/model sonnet', '/effort medium']);

  // dryCommit upshift also waits for commitSwitch.
  ctrl.setConfig({ mode: 'bidirectional' });
  ctrl.fetchImpl = mockFetchRouter(() => ({
    handback: true,
    phase: 'needs_decision',
    reason: '需要强模型',
  })).fetchImpl;
  const upDry = await ctrl.evaluateSession({
    sessionKey: 'dry-1',
    kind: 'claude',
    model: 'sonnet',
    effort: 'medium',
    turns: healthyTurns(10),
    now: t0 + 120_000,
    dryCommit: true,
  });
  assert.equal(upDry.action, 'upshift');
  assert.equal(ctrl.snapshot().sessions['dry-1'].switchedDown, true, 'upshift is pending until committed');
  assert.equal(ctrl.commitSwitch('dry-1', upDry, { now: t0 + 120_000 }), true);
  assert.equal(ctrl.snapshot().sessions['dry-1'].switchedDown, false);
});

test('stall recovery clears lastStall, ignores superseded failures, and pruneOfflineSessions removes offline state', () => {
  const ctrl = new ModelSwitchController({ judgeEvery: 5 });
  ctrl.setConfig({ enabled: true, judgeEvery: 5 });
  assert.equal(ctrl.snapshot().judgeEvery, 5);

  const stall = ctrl.checkStall('s1', stalledTurns());
  assert.ok(stall);
  assert.ok(ctrl.snapshot().sessions.s1.lastStall);
  assert.equal(ctrl.snapshot().activeStalls, 1);
  // Same persistent stall does not refresh lastStall.at.
  const firstAt = ctrl.snapshot().sessions.s1.lastStall.at;
  ctrl.checkStall('s1', stalledTurns(), { now: 2_600_000_000_000 });
  assert.equal(ctrl.snapshot().sessions.s1.lastStall.at, firstAt);
  // Recovery clears the alert immediately.
  assert.equal(ctrl.checkStall('s1', healthyTurns(3)), null);
  assert.equal(ctrl.snapshot().sessions.s1.lastStall, null);
  assert.equal(ctrl.snapshot().activeStalls, 0);

  // Old failures superseded by same-command success or real progress no longer alert.
  const failures = Array.from({ length: 4 }, () => ({ name: 'bash', summary: 'npm test', failed: true }));
  assert.ok(detectTrajectoryStall(failures));
  assert.equal(detectTrajectoryStall([...failures, { name: 'bash', summary: 'npm test' }]), null);
  assert.equal(detectTrajectoryStall([...failures, { name: 'write_file', summary: 'src/fix.mjs' }]), null);
  const sixFailures = Array.from({ length: 6 }, (_, i) => ({ name: 'bash', summary: `cmd-${i}`, failed: true }));
  assert.equal(detectTrajectoryStall(sixFailures)?.signal, 'invalid_actions');
  assert.equal(detectTrajectoryStall([...sixFailures, { name: 'edit_file', summary: 'src/fix.mjs' }]), null);

  ctrl.checkStall('offline-session', stalledTurns());
  ctrl.checkStall('online-session', stalledTurns());
  const removed = ctrl.pruneOfflineSessions(['s1', 'online-session']);
  assert.deepEqual(removed, ['offline-session']);
  assert.equal(ctrl.snapshot().sessions['offline-session'], undefined);
  assert.ok(ctrl.snapshot().sessions['online-session']);
});

test('static guard: src/model-switch.mjs never uses content hashing', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/sha256/i.test(source), false, 'must not contain sha256');
  assert.equal(/createHash/i.test(source), false, 'must not contain createHash');
  assert.equal(/node:crypto|crypto\./.test(source), false, 'must not import or call crypto');
});

test('credential assignment redaction masks API_KEY/PASSWORD/TOKEN/ACCESS_KEY values', () => {
  const secret = 'API_KEY=supersecret123 PASSWORD: "hunter2pass" TOKEN=abcd1234 ACCESS_KEY=AKIA1234';
  const turns = [{
    prompt: `请执行任务 ${secret}`,
    texts: [`输出 ${secret}`],
    tools: [{ name: 'bash', summary: `env ${secret}`, output: secret }],
  }];
  const compact = renderCompactTrajectory(turns);
  for (const value of ['supersecret123', 'hunter2pass', 'abcd1234', 'AKIA1234']) {
    assert.ok(!compact.includes(value), `secret value ${value} must be redacted`);
  }
  assert.ok(compact.includes('<KEY>=[REDACTED]'));
});

test('step counting honors turn.toolCount, incremental turn growth, and missing-timestamp fallback', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '方案已定',
  }));
  const t0 = 2_500_000_000_000;
  const ctrl = new ModelSwitchController({ judgeEvery: 20, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 20 });
  const truncatedTurn = (declared) => [{
    prompt: 'truncated turn',
    tools: Array.from({ length: 5 }, (_, i) => ({ name: 'read_file', summary: `f-${i}` })),
    toolCount: declared,
  }];
  const first = await ctrl.evaluateSession({
    sessionKey: 'tc-1',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: truncatedTurn(19),
    now: t0,
  });
  assert.equal(first.action, 'none');
  assert.equal(first.phase, 'below_threshold');
  assert.equal(requests.length, 0);
  const second = await ctrl.evaluateSession({
    sessionKey: 'tc-1',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: truncatedTurn(22),
    now: t0 + 100,
  });
  assert.equal(second.action, 'downshift');
  assert.equal(requests.length, 1);
  assert.equal(ctrl.snapshot().sessions['tc-1'].stepTotal, 22);

  // Incremental delta across turn growth, even when turn.updatedAt changes or is absent.
  const { fetchImpl: fetchImpl2, requests: requests2 } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '可降档',
  }));
  const ctrl2 = new ModelSwitchController({ judgeEvery: 8, cooldownMs: 0, apiKey: 'test-key', fetchImpl: fetchImpl2 });
  ctrl2.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 8 });
  const growTurns = (n) => [{
    prompt: 'incremental growth',
    updatedAt: t0 + n * 1000,
    tools: Array.from({ length: n }, (_, i) => ({ name: 'read_file', summary: `g-${i}` })),
  }];
  const g1 = await ctrl2.evaluateSession({ sessionKey: 'grow-1', kind: 'claude', model: 'opus', effort: 'high', turns: growTurns(3), now: t0 });
  assert.equal(g1.phase, 'below_threshold');
  assert.equal(requests2.length, 0);
  const g2 = await ctrl2.evaluateSession({ sessionKey: 'grow-1', kind: 'claude', model: 'opus', effort: 'high', turns: growTurns(6), now: t0 + 1000 });
  assert.equal(g2.action, 'none');
  assert.equal(requests2.length, 0);
  const g3 = await ctrl2.evaluateSession({ sessionKey: 'grow-1', kind: 'claude', model: 'opus', effort: 'high', turns: growTurns(9), now: t0 + 2000 });
  assert.equal(g3.action, 'downshift');
  assert.equal(requests2.length, 1);
  assert.equal(ctrl2.snapshot().sessions['grow-1'].stepTotal, 9);

  // Missing ts everywhere still uses a monotonic evaluation clock so progression is not stuck.
  const ctrl3 = new ModelSwitchController({ judgeEvery: 10 });
  const noTsCalls = Array.from({ length: STALL_CALLS }, (_, i) => ({ name: 'read_file', summary: `no-ts-${i}` }));
  assert.equal(ctrl3.checkStall('ts-fallback', noTsCalls, { now: t0 }), null);
  const stalled = ctrl3.checkStall('ts-fallback', noTsCalls, { now: t0 + (STALL_MINUTES + 1) * 60_000 });
  assert.ok(stalled);
  assert.equal(stalled.signal, 'no_progress');
});

test('ModelSwitchController isolates per-pane-instance state when a pane key is reused', async () => {
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '可降档',
  }));
  const ctrl = new ModelSwitchController({ judgeEvery: 1, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 1 });
  const t0 = 2_600_000_000_000;
  const down = await ctrl.evaluateSession({
    sessionKey: '%70',
    paneInstanceId: 'pane-A',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: healthyTurns(1),
    now: t0,
  });
  assert.equal(down.action, 'downshift');
  assert.equal(ctrl.snapshot().sessions['%70'].switchedDown, true);
  assert.equal(ctrl.snapshot().sessions['%70'].originalModel, 'opus');

  // Same pane key reused by a brand-new pane instance: old state/stall must be discarded.
  const stalled = ctrl.checkStall('%70', stalledTurns(), { paneInstanceId: 'pane-B', now: t0 + 1000 });
  assert.ok(stalled);
  const fresh = ctrl.snapshot().sessions['%70'];
  assert.equal(fresh.paneInstanceId, 'pane-B');
  assert.equal(fresh.switchedDown, false);
  assert.equal(fresh.originalModel, '');
  assert.equal(fresh.originalEffort, '');
  assert.equal(fresh.currentTarget, null);
  assert.ok(fresh.lastStall, 'new pane keeps its own fresh stall state');

  const again = await ctrl.evaluateSession({
    sessionKey: '%70',
    paneInstanceId: 'pane-B',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: healthyTurns(1),
    now: t0 + 2000,
  });
  assert.equal(again.action, 'downshift', 'new pane must be judged from scratch, not inherit old cooldown/original model');
  assert.equal(requests.length, 2);
});

test('turn step cursor is prompt-free in serialize/snapshot, counts 35 tools, and never double-counts 201 turns', async () => {
  // Legacy prompt-keyed count tables are stripped on restore/serialize/snapshot.
  const legacy = new ModelSwitchController({
    state: {
      enabled: true,
      sessions: {
        legacy: {
          stepTotal: 5,
          turnCounts: { 'p:TOPSECRET_LEGACY_PROMPT#0': 5 },
          turnToolCounts: { TOPSECRET_LEGACY_PROMPT: 5 },
        },
      },
    },
  });
  const legacySer = legacy.serialize();
  const legacySnap = legacy.snapshot();
  for (const blob of [JSON.stringify(legacySer), JSON.stringify(legacySnap)]) {
    assert.ok(!blob.includes('TOPSECRET_LEGACY_PROMPT'));
    assert.ok(!blob.includes('turnCounts'));
    assert.ok(!blob.includes('turnToolCounts'));
  }
  assert.equal(Object.prototype.hasOwnProperty.call(legacySer.sessions.legacy, 'turnCounts'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(legacySer.sessions.legacy, 'turnToolCounts'), false);

  const t0 = 2_700_000_000_000;
  const { fetchImpl, requests } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '常规执行',
  }));
  const ctrl = new ModelSwitchController({ judgeEvery: 30, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 30 });
  const secretTurns = [{
    prompt: 'TOP_SECRET_PROMPT_ABC 请处理这个任务',
    texts: ['TOP_SECRET_TEXT_BODY 中间输出'],
    tools: Array.from({ length: 35 }, (_, i) => ({ name: 'read_file', summary: `src/secret-${i}.mjs` })),
    toolCount: 35,
  }];
  const down = await ctrl.evaluateSession({
    sessionKey: 'secret-1',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: secretTurns,
    now: t0,
  });
  assert.equal(down.action, 'downshift');
  assert.equal(requests.length, 1, 'single 35-tool turn must cross judgeEvery=30');
  const snap = ctrl.snapshot();
  const ser = ctrl.serialize();
  assert.equal(snap.sessions['secret-1'].stepTotal, 35);
  assert.equal(ser.sessions['secret-1'].seenTurnCount, 1);
  assert.equal(ser.sessions['secret-1'].lastTurnIndex, 0);
  assert.equal(ser.sessions['secret-1'].lastTurnToolCount, 35);
  for (const blob of [JSON.stringify(ser), JSON.stringify(snap)]) {
    assert.ok(!blob.includes('TOP_SECRET_PROMPT_ABC'));
    assert.ok(!blob.includes('TOP_SECRET_TEXT_BODY'));
    assert.ok(!blob.includes('turnCounts'));
    assert.ok(!blob.includes('turnToolCounts'));
  }
  assert.equal(Object.prototype.hasOwnProperty.call(snap.sessions['secret-1'], 'seenTurnCount'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap.sessions['secret-1'], 'lastTurnToolCount'), false);

  // Growing a single turn from 20 -> 35 tools adds exactly +15.
  const { fetchImpl: fetchImplGrow, requests: requestsGrow } = mockFetchRouter(() => ({
    handoff: true,
    phase: 'routine_execution',
    reason: '可降档',
  }));
  const growCtrl = new ModelSwitchController({ judgeEvery: 30, cooldownMs: 0, apiKey: 'test-key', fetchImpl: fetchImplGrow });
  growCtrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 30 });
  const growTurn = (n) => [{
    prompt: 'grow one turn',
    tools: Array.from({ length: n }, (_, i) => ({ name: 'read_file', summary: `g-${i}` })),
    toolCount: n,
  }];
  const g20 = await growCtrl.evaluateSession({
    sessionKey: 'grow-30',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: growTurn(20),
    now: t0,
  });
  assert.equal(g20.phase, 'below_threshold');
  assert.equal(requestsGrow.length, 0);
  const g35 = await growCtrl.evaluateSession({
    sessionKey: 'grow-30',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: growTurn(35),
    now: t0 + 1000,
  });
  assert.equal(g35.action, 'downshift');
  assert.equal(requestsGrow.length, 1);
  assert.equal(growCtrl.snapshot().sessions['grow-30'].stepTotal, 35);

  // An unchanged 201-turn window checked repeatedly must stay at 201 (never re-accumulate).
  const { fetchImpl: fetchImplMany, requests: requestsMany } = mockFetchRouter(() => new Error('must not judge'));
  const manyCtrl = new ModelSwitchController({ judgeEvery: 100000, cooldownMs: 0, apiKey: 'test-key', fetchImpl: fetchImplMany });
  manyCtrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 100000 });
  const manyTurns = Array.from({ length: 201 }, (_, i) => ({
    prompt: `turn ${i}`,
    tools: [{ name: 'read_file', summary: `src/read-${i}.mjs` }],
    toolCount: 1,
  }));
  for (let round = 0; round < 4; round += 1) {
    const out = await manyCtrl.evaluateSession({
      sessionKey: 'many-201',
      kind: 'claude',
      model: 'opus',
      effort: 'high',
      turns: manyTurns,
      now: t0 + round * 1000,
    });
    assert.equal(out.action, 'none');
    assert.equal(out.phase, 'below_threshold');
    assert.equal(manyCtrl.snapshot().sessions['many-201'].stepTotal, 201);
  }
  assert.equal(requestsMany.length, 0);
});

test('credential redaction masks quoted secrets containing spaces as whole values', () => {
  const secret = `PASSWORD="my secret pass 123" API_KEY='sk live secret' TOKEN: "abc def" SECRET: 'has space' DB_PASSWORD="db secret pass"`;
  const turns = [{
    prompt: `请执行任务 ${secret}`,
    texts: [`输出 ${secret}`],
    tools: [{ name: 'bash', summary: `env ${secret}`, output: secret }],
  }];
  const compact = renderCompactTrajectory(turns);
  for (const value of ['my secret pass 123', 'sk live secret', 'abc def', 'has space', 'db secret pass']) {
    assert.ok(!compact.includes(value), `secret value ${value} must be fully redacted`);
  }
  assert.ok(compact.includes('<KEY>=[REDACTED]'));
});

test('no_progress stall carries a stable dedupeKey and does not refresh lastStall across minutes', () => {
  const t0 = 2_800_000_000_000;
  const calls = Array.from({ length: STALL_CALLS }, (_, i) => ({
    name: 'read_file',
    summary: `src/no-progress-${i}.mjs`,
    ts: t0,
  }));
  const first = detectTrajectoryStall(calls, { now: t0 + 11 * 60_000 });
  assert.ok(first);
  assert.equal(first.signal, 'no_progress');
  assert.equal(first.dedupeKey, `no_progress:${t0}`);
  const second = detectTrajectoryStall(calls, { now: t0 + 12 * 60_000 });
  assert.ok(second);
  assert.equal(second.dedupeKey, first.dedupeKey);
  assert.notEqual(second.detail, first.detail, 'detail changes with elapsed minutes');

  const ctrl = new ModelSwitchController({ judgeEvery: 10 });
  const s1 = ctrl.checkStall('np-1', calls, { now: t0 + 11 * 60_000 });
  assert.equal(s1.signal, 'no_progress');
  const snapshotBefore = JSON.stringify(ctrl.snapshot());
  const atBefore = ctrl.snapshot().sessions['np-1'].lastStall.at;
  assert.equal(ctrl.snapshot().sessions['np-1'].lastStall.dedupeKey, `no_progress:${t0}`);
  ctrl.checkStall('np-1', calls, { now: t0 + 12 * 60_000 });
  assert.equal(ctrl.snapshot().sessions['np-1'].lastStall.at, atBefore);
  assert.equal(JSON.stringify(ctrl.snapshot()), snapshotBefore, 'same dedupeKey must not rewrite lastStall state');
});

test('lastTurns preserves true toolCount and timestamps for 35-tool turns while trimming display tools', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ttools-'));
  try {
    const file = path.join(dir, 't35.jsonl');
    const t0 = 1_700_000_000_000;
    const lines = [{
      type: 'user',
      timestamp: new Date(t0).toISOString(),
      message: { role: 'user', content: 'run 35 tools' },
    }];
    for (let i = 0; i < 35; i += 1) {
      lines.push({
        type: 'assistant',
        timestamp: new Date(t0 + 1000 + i * 100).toISOString(),
        message: {
          content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `/tmp/file-${i}.txt` } }],
        },
      });
    }
    fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const turns = lastTurns(file, adapters.claude);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].toolCount, 35);
    assert.equal(turns[0].tools.length, 20, 'display tools stay capped at 20');
    assert.ok(turns[0].tools.every((tool) => tool.ts), 'each retained tool preserves its timestamp');
    assert.ok(turns[0].ts);
    assert.ok(turns[0].updatedAt);

    const { fetchImpl, requests } = mockFetchRouter(() => ({
      handoff: true,
      phase: 'routine_execution',
      reason: '常规执行',
    }));
    const ctrl = new ModelSwitchController({ judgeEvery: 30, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
    ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 30 });
    const out = await ctrl.evaluateSession({
      sessionKey: 'tc-35',
      kind: 'claude',
      model: 'opus',
      effort: 'high',
      turns,
      now: t0 + 10_000,
    });
    assert.equal(out.action, 'downshift');
    assert.equal(requests.length, 1);
    assert.equal(ctrl.snapshot().sessions['tc-35'].stepTotal, 35);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canProceed gates 404 backup retries and handback-note fetch after eligibility loss', async () => {
  // (a) 404 fallback: canProceed flips false after first request -> no second backup-model fetch.
  let closed = false;
  const models = [];
  const fetchImpl404 = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    models.push(body?.model || '');
    closed = true;
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const res404 = await judgeModelHandoff({
    taskPrompt: 'fallback task',
    turns: healthyTurns(2),
    kind: 'claude',
    currentModel: 'opus',
    apiKey: 'test-key',
    fetchImpl: fetchImpl404,
    canProceed: () => !closed,
  });
  assert.equal(models.length, 1, 'backup model must not be fetched once canProceed is false');
  assert.equal(models[0], 'deepseek-flash');
  assert.equal(res404.handoff, false);
  assert.equal(res404.aborted, true);

  // (b) bidirectional return: judge says handback, then eligibility flips false before handbackNote.
  const seq = [];
  let blocked = false;
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const system = body?.messages?.[0]?.content || '';
    let content;
    if (system.includes('模型回升裁判')) {
      blocked = true;
      content = JSON.stringify({ handback: true, phase: 'quality_degraded', reason: '需回切强模型' });
      seq.push('return');
    } else if (system.includes('交接摘要助手')) {
      content = '已完成：x\n当前状态：y\n未解决：z\n未核验项：w';
      seq.push('note');
    } else {
      content = JSON.stringify({ handoff: true, phase: 'routine_execution', reason: '可降档' });
      seq.push('handoff');
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  const ctrl = new ModelSwitchController({ judgeEvery: 2, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'bidirectional', judgeEvery: 2 });
  const t0 = 2_900_000_000_000;
  const down = await ctrl.evaluateSession({
    sessionKey: 'cp-bidir',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: healthyTurns(2),
    now: t0,
    canProceed: () => !blocked,
  });
  assert.equal(down.action, 'downshift');
  assert.deepEqual(seq, ['handoff']);

  const ret = await ctrl.evaluateSession({
    sessionKey: 'cp-bidir',
    kind: 'claude',
    model: 'sonnet',
    effort: 'medium',
    turns: healthyTurns(4),
    now: t0 + 1000,
    canProceed: () => !blocked,
  });
  assert.equal(ret.action, 'none');
  assert.equal(ret.phase, 'aborted');
  assert.deepEqual(seq, ['handoff', 'return'], 'handbackNote fetch must be aborted after eligibility loss');
  assert.equal(ctrl.snapshot().sessions['cp-bidir'].switchedDown, true, 'aborted return must not commit upshift');
});

test('unclosed quoted secrets are fully redacted and stall alerts never store raw command text', () => {
  const truncated = `cmd PASSWORD="super secret value ${'long'.repeat(30)}`.slice(0, 90);
  assert.ok(truncated.includes('PASSWORD="'), 'fixture must contain an unclosed quote');
  const compact = renderCompactTrajectory([{
    prompt: `run ${truncated}`,
    texts: [`output ${truncated}`],
    tools: [{ name: 'bash', summary: truncated, output: truncated }],
  }]);
  assert.ok(!compact.includes('super secret value'));
  assert.ok(!compact.includes('secret'));
  assert.ok(compact.includes('<KEY>=[REDACTED]'));

  const secretCmd = 'curl -d PASSWORD="super secret value';
  const calls = Array.from({ length: STALL_FAIL_REPEATS }, () => ({
    name: 'bash',
    summary: secretCmd,
    output: 'PASSWORD="super secret value',
    failed: true,
  }));
  const stall = detectTrajectoryStall(calls);
  assert.ok(stall);
  assert.equal(stall.signal, 'repeated_failure');
  assert.equal(stall.detail, 'bash 连续失败 4 次');
  assert.equal(stall.dedupeKey, 'repeated_failure:bash');
  assert.ok(!JSON.stringify(stall).includes('super secret value'));
  assert.ok(!JSON.stringify(stall).includes('curl'));

  const ctrl = new ModelSwitchController({ judgeEvery: 10 });
  ctrl.checkStall('secret-cmd', calls, { now: 2_950_000_000_000 });
  const snapBlob = JSON.stringify(ctrl.snapshot());
  assert.ok(!snapBlob.includes('super secret value'));
  assert.ok(!snapBlob.includes('curl'));

  const repeated = [
    ...Array.from({ length: 12 }, (_, i) => ({ name: 'read_file', summary: `src/u-${i}.mjs` })),
    ...Array.from({ length: 3 }, () => ({ name: 'read_file', summary: secretCmd })),
  ];
  const repeatStall = detectTrajectoryStall(repeated);
  assert.ok(repeatStall);
  assert.equal(repeatStall.signal, 'repeated_action');
  assert.equal(repeatStall.dedupeKey, 'repeated_action:read_file');
  assert.ok(!JSON.stringify(repeatStall).includes('super secret value'));
});

test('step cursor reload baseline avoids 35->70 and fixed sliding windows count only new tail turns', async () => {
  const t0 = 3_000_000_000_000;
  const turnWithTools = (n, ts) => [{
    prompt: 'reload baseline',
    ts,
    tools: Array.from({ length: n }, (_, i) => ({ name: 'read_file', summary: `src/r-${i}.mjs` })),
  }];
  const { fetchImpl, requests } = mockFetchRouter(() => new Error('must not judge'));

  // Legacy state with 35 counted steps but no cursorBaselineSet: align baseline, never double to 70.
  const legacy = new ModelSwitchController({
    state: {
      enabled: true,
      mode: 'one_way',
      judgeEvery: 1000,
      sessions: { 'old-35': { stepTotal: 35, lastJudgedCalls: 30 } },
    },
    judgeEvery: 1000,
    cooldownMs: 0,
    apiKey: 'test-key',
    fetchImpl,
  });
  legacy.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 1000 });
  await legacy.evaluateSession({
    sessionKey: 'old-35',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: turnWithTools(35, t0),
    now: t0,
  });
  assert.equal(legacy.snapshot().sessions['old-35'].stepTotal, 35);
  const legacySer = legacy.serialize().sessions['old-35'];
  assert.equal(legacySer.cursorBaselineSet, true);
  assert.equal(legacySer.lastTurnTs, t0);
  assert.equal(legacySer.lastTurnCount, 1);

  // Reloading the newly persisted cursor does not double-count the same 35-step history.
  const restored = new ModelSwitchController({ state: legacy.serialize(), fetchImpl });
  await restored.evaluateSession({
    sessionKey: 'old-35',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: turnWithTools(35, t0),
    now: t0 + 1000,
  });
  assert.equal(restored.snapshot().sessions['old-35'].stepTotal, 35);

  // Fixed 21-turn sliding window: 10 newly appended tail turns add exactly 10 steps.
  const ctrl = new ModelSwitchController({ judgeEvery: 100000, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 100000 });
  const windowTurns = (start, count = 21) => Array.from({ length: count }, (_, i) => {
    const idx = start + i;
    return {
      prompt: `turn-${idx}`,
      ts: t0 + idx * 1000,
      toolCount: 1,
      tools: [{ name: 'read_file', summary: `src/w-${idx}.mjs` }],
    };
  });
  const evalSlide = (start, now) => ctrl.evaluateSession({
    sessionKey: 'slide-21',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns: windowTurns(start),
    now,
  });
  await evalSlide(0, t0 + 100_000);
  assert.equal(ctrl.snapshot().sessions['slide-21'].stepTotal, 21);
  await evalSlide(10, t0 + 101_000);
  assert.equal(ctrl.snapshot().sessions['slide-21'].stepTotal, 31);
  await evalSlide(10, t0 + 102_000);
  assert.equal(ctrl.snapshot().sessions['slide-21'].stepTotal, 31);
  await evalSlide(20, t0 + 103_000);
  assert.equal(ctrl.snapshot().sessions['slide-21'].stepTotal, 41);
  assert.equal(requests.length, 0);
});

test('no_progress only counts calls strictly after the last successful progress', () => {
  const t0 = 3_100_000_000_000;
  const preReads = Array.from({ length: 19 }, (_, i) => ({
    name: 'read_file',
    summary: `src/pre-${i}.mjs`,
    ts: t0 - 60_000,
  }));
  const edit = { name: 'Edit', summary: 'src/fix.mjs', ts: t0 };
  const truncatedTurn = {
    prompt: 'fix build',
    ts: t0 - 60_000,
    toolCount: 40,
    tools: [...preReads, edit],
  };
  // 40 calls total, 20 omitted all before the 40th successful Edit -> 0 calls after progress.
  assert.equal(
    detectTrajectoryStall([truncatedTurn], { now: t0 + 11 * 60_000 }),
    null,
    'omitted pre-progress calls must not trigger no_progress',
  );

  // 20 calls strictly after the successful Edit -> fires with callsSinceProgress=20.
  const after = Array.from({ length: 20 }, (_, i) => ({
    name: 'read_file',
    summary: `src/post-${i}.mjs`,
    ts: t0 + 1000 + i,
  }));
  const hit = detectTrajectoryStall([
    { prompt: 'fix build', ts: t0 - 60_000, toolCount: 40, tools: [edit] },
    { prompt: 'continue', ts: t0 + 1000, toolCount: 20, tools: after },
  ], { now: t0 + 11 * 60_000 });
  assert.ok(hit);
  assert.equal(hit.signal, 'no_progress');
  assert.equal(hit.stats.callsSinceProgress, 20);
});


test('credential redaction handles dangling backslash before missing closing quote', () => {
  for (const raw of [
    'PASSWORD="abc\\',
    'cmd PASSWORD="abc\\',
    "API_KEY='abc\\",
    'bash -c echo "x" && TOKEN="dangling\\',
  ]) {
    const out = sanitizeTaskPrompt(raw);
    assert.ok(!out.includes('abc'), `dangling quoted value must not leak: ${raw}`);
    assert.ok(out.includes('<KEY>=[REDACTED]'), `credential must be redacted as a whole: ${raw}`);
  }
  // Escaped quotes inside a closed quoted value still redact the whole value.
  const closed = sanitizeTaskPrompt('PASSWORD="a\\"b secret" TOKEN=tail');
  assert.ok(!closed.includes('secret'));
  assert.ok(!closed.includes('tail'));
  assert.ok(closed.includes('<KEY>=[REDACTED]'));
});

test('legacy lastStall with raw command/credential is whitelist-rebuilt on controller load', () => {
  const rawCommand = 'curl -H "Authorization: Bearer supersecrettoken123" -d PASSWORD="abc\\';
  const ctrl = new ModelSwitchController({
    state: {
      enabled: true,
      mode: 'one_way',
      judgeEvery: 10,
      sessions: {
        legacy: {
          paneInstanceId: 'pane-A',
          stepTotal: 9,
          lastStall: {
            signal: 'repeated_failure',
            detail: `${rawCommand} 连续失败 4 次`,
            dedupeKey: `repeated_failure:${rawCommand}`,
            severity: 'high',
            stats: { maxFailureStreak: 4, totalCalls: 5, command: rawCommand },
            at: 123456789,
            rawOutput: rawCommand,
          },
        },
      },
    },
  });
  const snap = ctrl.snapshot();
  const stall = snap.sessions.legacy.lastStall;
  assert.ok(stall);
  assert.equal(stall.signal, 'repeated_failure');
  assert.equal(stall.detail, 'tool 连续失败 4 次');
  assert.equal(stall.dedupeKey, 'repeated_failure:tool');
  assert.deepEqual(Object.keys(stall.stats).sort(), ['maxFailureStreak', 'totalCalls']);
  const blob = JSON.stringify(snap);
  for (const leaked of ['supersecrettoken123', 'PASSWORD', 'curl -H', 'Authorization']) {
    assert.ok(!blob.includes(leaked), `legacy secret/command must not survive load: ${leaked}`);
  }
  // Legacy state with no parseable count/whitelisted stats is cleared rather than guessing from raw text.
  const cleared = new ModelSwitchController({
    state: {
      sessions: {
        blank: {
          lastStall: { signal: 'repeated_failure', detail: rawCommand, dedupeKey: rawCommand, at: 1 },
        },
      },
    },
  });
  assert.equal(cleared.snapshot().sessions.blank.lastStall, null);
});

test('same-length single-turn window with newer tail timestamp counts full replacement turn (16 -> 32)', async () => {
  const t0 = 3_200_000_000_000;
  const { fetchImpl, requests } = mockFetchRouter(() => new Error('must not judge'));
  const ctrl = new ModelSwitchController({ judgeEvery: 1000, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
  ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 1000 });
  const oneTurn = (count, ts) => [{
    prompt: 'single turn',
    ts,
    toolCount: count,
    tools: Array.from({ length: count }, (_, i) => ({
      name: 'read_file',
      summary: `src/single-${ts}-${i}.mjs`,
      ts,
    })),
  }];
  const evalTurns = (turns, now) => ctrl.evaluateSession({
    sessionKey: 'single-replace',
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    turns,
    now,
  });
  await evalTurns(oneTurn(16, t0), t0 + 1000);
  assert.equal(ctrl.snapshot().sessions['single-replace'].stepTotal, 16);
  await evalTurns(oneTurn(16, t0 + 1000), t0 + 2000);
  assert.equal(ctrl.snapshot().sessions['single-replace'].stepTotal, 32);
  assert.equal(requests.length, 0);
});

test('agy created_at JSONL 2MiB sliding window credits 10 new turns (21 + 10 = 31) and triggers 30-step judge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-agy-created-'));
  try {
    const file = path.join(dir, 'transcript_full.jsonl');
    const t0 = 3_300_000_000_000;
    const agyTurnLines = (idx) => {
      const ts = t0 + idx * 1000;
      return [
        {
          type: 'USER_INPUT',
          content: `<USER_REQUEST>\nturn ${idx}\n</USER_REQUEST>`,
          created_at: new Date(ts).toISOString(),
        },
        {
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(ts + 100).toISOString(),
          content: 'ok',
          tool_calls: [{ name: 'read_file', args: { Path: `/tmp/file-${idx}.txt` } }],
        },
      ];
    };
    let initial = [];
    for (let i = 0; i < 21; i += 1) initial.push(...agyTurnLines(i));
    fs.writeFileSync(file, initial.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const turnsA = lastTurns(file, adapters.agy);
    assert.equal(turnsA.length, 21);
    assert.equal(turnsA[0].ts, new Date(t0).toISOString(), 'created_at must be carried as turn ts');

    const { fetchImpl, requests } = mockFetchRouter(() => ({
      handoff: false,
      phase: 'routine_execution',
      reason: '继续执行',
    }));
    const ctrl = new ModelSwitchController({ judgeEvery: 30, cooldownMs: 0, apiKey: 'test-key', fetchImpl });
    ctrl.setConfig({ enabled: true, mode: 'one_way', judgeEvery: 30 });
    const evalTurns = (turns, now) => ctrl.evaluateSession({
      sessionKey: 'agy-slide',
      kind: 'agy',
      model: 'gemini-4-neon-high',
      effort: 'high',
      turns,
      now,
    });
    await evalTurns(turnsA, t0 + 20 * 1000 + 500);
    assert.equal(ctrl.snapshot().sessions['agy-slide'].stepTotal, 21);
    assert.equal(requests.length, 0, '21 steps must stay below judgeEvery=30');

    // Push the 21 old turns beyond the 2MiB tail window, then append 10 new created_at turns.
    const filler = JSON.stringify({ type: 'NOOP', pad: 'x'.repeat(2 * 1024 * 1024) }) + '\n';
    const appended = [];
    for (let i = 21; i < 31; i += 1) appended.push(...agyTurnLines(i));
    fs.appendFileSync(file, filler + appended.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const turnsB = lastTurns(file, adapters.agy);
    assert.equal(turnsB.length, 10, '2MiB tail window must contain only the 10 appended turns');
    assert.equal(turnsB[0].ts, new Date(t0 + 21 * 1000).toISOString());

    await evalTurns(turnsB, t0 + 30 * 1000 + 500);
    assert.equal(ctrl.snapshot().sessions['agy-slide'].stepTotal, 31);
    assert.equal(requests.length, 1, '31 steps must cross judgeEvery=30 and invoke the judge once');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated_action ignores progress checklist / wait / schedule tools (with namespace prefixes)', () => {
  for (const toolName of ['update_steps', 'functions.update_steps', 'todo_write', 'mcp__tools__todo_write', 'todowrite', 'update_plan', 'task_boundary', 'manage_task', 'schedule', 'Wait']) {
    const turns = [{
      prompt: '更新进度清单',
      tools: Array.from({ length: 4 }, () => ({ name: toolName, summary: 'same args' })),
    }];
    assert.equal(detectTrajectoryStall(turns), null, `${toolName} must not trigger repeated_action`);
  }
  // Genuine repeated file reads still fire.
  const reads = [{
    prompt: 'loop',
    tools: Array.from({ length: 4 }, () => ({ name: 'read_file', summary: 'src/a.mjs' })),
  }];
  const stall = detectTrajectoryStall(reads);
  assert.ok(stall);
  assert.equal(stall.signal, 'repeated_action');
});

test('clearStall and clearInactiveStalls clear exact stall set and report changes', () => {
  const ctrl = new ModelSwitchController();
  ctrl.checkStall('s1', stalledTurns());
  ctrl.checkStall('s2', stalledTurns());
  ctrl.checkStall('s3', stalledTurns());
  assert.equal(ctrl.snapshot().activeStalls, 3);
  assert.equal(ctrl.clearStall('s1'), true);
  assert.equal(ctrl.clearStall('s1'), false);
  assert.equal(ctrl.clearStall('missing'), false);
  assert.equal(ctrl.snapshot().activeStalls, 2);

  assert.equal(ctrl.clearInactiveStalls(new Set(['s2'])), true);
  assert.equal(ctrl.snapshot().activeStalls, 1);
  assert.ok(ctrl.snapshot().sessions.s2.lastStall);
  assert.equal(ctrl.snapshot().sessions.s3.lastStall, null);
  assert.equal(ctrl.clearInactiveStalls(['s2']), false);

  // Repopulate and clear all sessions with empty sessionKey.
  ctrl.checkStall('s4', stalledTurns());
  assert.equal(ctrl.snapshot().activeStalls, 2);
  assert.equal(ctrl.clearStall(''), 2);
  assert.equal(ctrl.snapshot().activeStalls, 0);
  assert.equal(ctrl.clearStall(''), 0);
});
