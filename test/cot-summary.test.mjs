import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  cleanThoughtSummary,
  createHighlighter,
  heuristicThoughtSummary,
  needsChineseRewrite,
  thoughtCacheKeyOf,
} from '../src/highlight.mjs';
import { adapters } from '../src/transcript.mjs';
import { startWebServer } from '../src/web.mjs';
import { generateHandoffBrief } from '../src/web/handoff.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('thoughtCacheKeyOf uses prefix:length:head:tail format with zero hashing', () => {
  const longText = 'A'.repeat(150) + 'MIDDLE_CONTENT' + 'Z'.repeat(100);
  const k1 = thoughtCacheKeyOf(longText, ['read_file', 'run_command']);
  assert.ok(k1.startsWith(`cot:v2:${longText.length}:${longText.slice(0, 120)}:${longText.slice(-80)}:read_file,run_command`));
  assert.doesNotMatch(k1, /[0-9a-f]{64}/);

  const kNoTools = thoughtCacheKeyOf(longText, []);
  assert.equal(kNoTools, `cot:v2:${longText.length}:${longText.slice(0, 120)}:${longText.slice(-80)}`);

  const kLive = thoughtCacheKeyOf(longText, ['read_file'], { live: true });
  assert.ok(kLive.startsWith(`cot:live:v2:${longText.length}:${longText.slice(0, 120)}:${longText.slice(-80)}:read_file`));
  assert.doesNotMatch(kLive, /[0-9a-f]{64}/);
});

test('cleanThoughtSummary filters hallucinated numbers while keeping numbers grounded in text or tools', () => {
  const raw = '排查发现 /api/highlight 在 60 秒冷却期内返回本地回退，并发上限是 4，端口 18790 正常。';
  const cleaned = cleanThoughtSummary({
    headline: '修复端口 18790 的冷却期问题',
    steps: [
      '1. 检查 60 秒冷却期逻辑并确认并发上限 4',
      '2. 将吞吐提升了 999% 并减少了 420ms 延迟', // hallucinated numbers 999 and 420
      '3. 调用 tool_v2 验证结果', // 2 is grounded via tools
    ],
  }, raw, ['tool_v2']);

  assert.equal(cleaned.headline, '修复端口 18790 的冷却期问题');
  assert.deepEqual(cleaned.steps, [
    '检查 60 秒冷却期逻辑并确认并发上限 4',
    '调用 tool_v2 验证结果',
  ]);

  // Hallucinated number in headline falls back to first valid step.
  const cleanedBadHead = cleanThoughtSummary({
    headline: '优化 888 个模块性能',
    steps: ['确认 18790 端口监听正常'],
  }, raw, []);
  assert.equal(cleanedBadHead.headline, '确认 18790 端口监听正常');
  assert.deepEqual(cleanedBadHead.steps, ['确认 18790 端口监听正常']);
});

test('createHighlighter().requestThought handles DeepSeek JSON, pending->ready, disk cache persistence, fallback & short text', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-cot-'));
  try {
    // 1) Short text (< 60 chars) returns immediate local summary without calling fetch.
    let fetchCalls = 0;
    const hlShort = createHighlighter({
      stateDir,
      apiKey: 'sk-test-key',
      fetchImpl: async () => {
        fetchCalls++;
        throw new Error('should not be called');
      },
    });
    const shortRes = hlShort.requestThought('先读一下 highlight.mjs 确认缓存键格式。');
    assert.equal(shortRes.source, 'local');
    assert.ok(shortRes.headline.length > 0);
    assert.equal(fetchCalls, 0);

    // 2) Normal DeepSeek flow: pending -> ready -> persisted to highlights.json -> hit after restart.
    const sampleThought = [
      '用户要求新增 DeepSeek 思维链总结功能，不能使用 SHA256 哈希。',
      '我先检查 src/highlight.mjs 的现有结构，发现缓存键采用 prefix:length:head:tail，且复用了 highlights.json 和 4 并发限制。',
      '因此决定新增 requestThought 方法，搭配 cleanThoughtSummary 防止数字幻觉，并在无 Key 或异常时回退到 heuristicThoughtSummary。',
    ].join('\n');

    let apiHits = 0;
    const mockFetch = async (_url, opts) => {
      apiHits++;
      const payload = JSON.parse(opts.body);
      assert.equal(payload.response_format?.type, 'json_object');
      await sleep(25);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                headline: '复用 highlight 缓存架构实现 CoT 总结',
                steps: [
                  '沿用零哈希前缀键并复用 highlights.json 与 4 并发限制',
                  '新增数字防幻觉守卫 cleanThoughtSummary',
                  '捏造数据 77777 应被过滤',
                  '异常或无 Key 时回退到本地启发式总结',
                ],
              }),
            },
          }],
        }),
      };
    };

    const hl = createHighlighter({ stateDir, apiKey: 'sk-test-key', model: 'deepseek-chat', fetchImpl: mockFetch });
    const first = hl.requestThought(sampleThought, { tools: ['read_file', 'edit_file'] });
    assert.equal(first.pending, true);
    assert.equal(apiHits, 1);

    // Second call while still running stays pending and does not duplicate fetch.
    const whileRunning = hl.requestThought(sampleThought, { tools: ['read_file', 'edit_file'] });
    assert.equal(whileRunning.pending, true);
    assert.equal(apiHits, 1);

    // Poll until ready.
    let ready = null;
    for (let i = 0; i < 20; i++) {
      await sleep(20);
      const r = hl.requestThought(sampleThought, { tools: ['read_file', 'edit_file'] });
      if (!r.pending) { ready = r; break; }
    }
    assert.ok(ready, 'expected thought summary to become ready');
    assert.equal(ready.source, 'deepseek:deepseek-chat');
    assert.equal(ready.headline, '复用 highlight 缓存架构实现 CoT 总结');
    assert.equal(ready.steps.length, 3);
    assert.ok(ready.steps.every((s) => !s.includes('77777')));

    // Verify disk persistence in highlights.json with zero-hash cot:v2 key.
    const cacheFile = path.join(stateDir, 'highlights.json');
    assert.ok(fs.existsSync(cacheFile), 'highlights.json should be persisted');
    const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const keys = Object.keys(persisted);
    assert.equal(keys.length, 1);
    assert.ok(keys[0].startsWith(`cot:v2:${sampleThought.length}:`));

    // Restart highlighter with failing fetchImpl -> must hit disk cache directly!
    const hlRestarted = createHighlighter({
      stateDir,
      apiKey: 'sk-test-key',
      fetchImpl: async () => { throw new Error('disk cache should avoid fetch'); },
    });
    const hit = hlRestarted.requestThought(sampleThought, { tools: ['read_file', 'edit_file'] });
    assert.equal(hit.pending, undefined);
    assert.equal(hit.source, 'deepseek:deepseek-chat');
    assert.equal(hit.headline, '复用 highlight 缓存架构实现 CoT 总结');

    // 3) Missing API key -> instant local heuristic fallback.
    const hlNoKey = createHighlighter({ stateDir: '', enabled: false, apiKey: '' });
    const localFallback = hlNoKey.requestThought(sampleThought, { tools: ['read_file'] });
    assert.equal(localFallback.source, 'local');
    assert.ok(localFallback.headline.length > 0);
    assert.ok(Array.isArray(localFallback.steps) && localFallback.steps.length >= 1);

    // 4) API failure -> enters 60s cooldown and returns local fallback without throwing.
    const hlErr = createHighlighter({
      stateDir: '',
      apiKey: 'sk-test-key',
      fetchImpl: async () => ({ ok: false, status: 500 }),
    });
    const p1 = hlErr.requestThought(sampleThought + ' 触发错误测试');
    assert.equal(p1.pending, true);
    await sleep(30);
    const afterErr = hlErr.requestThought(sampleThought + ' 触发错误测试');
    assert.equal(afterErr.source, 'local');
    assert.ok(afterErr.headline.length > 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('heuristicThoughtSummary produces concise headline and steps for local fallback', () => {
  const out = heuristicThoughtSummary(
    '首先排查前端渲染逻辑，发现 thought-box 没有展示总结卡片。接着设计前端 LRU 缓存避免重复请求。最后决定增加手动触发按钮支持历史轮次。',
    ['read_file', 'edit_file'],
  );
  assert.equal(out.source, 'local');
  assert.ok(out.headline.length > 0);
  assert.ok(out.steps.length >= 2 && out.steps.length <= 4);
});

test('adapters.codex and adapters.pi extract reasoning/thinking blocks accurately', () => {
  // Codex response_item reasoning with summary_text
  assert.deepEqual(
    adapters.codex({
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [
          { type: 'summary_text', text: 'Inspecting transcript adapter.' },
          { type: 'summary_text', text: 'Adding reasoning extraction.' },
        ],
        encrypted_content: 'gAAAAAB...',
      },
    }),
    [{ type: 'thinking', text: 'Inspecting transcript adapter.\nAdding reasoning extraction.' }],
  );

  // Codex response_item reasoning with content text fallback
  assert.deepEqual(
    adapters.codex({
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'Checking content field.' }],
      },
    }),
    [{ type: 'thinking', text: 'Checking content field.' }],
  );

  // Codex response_item reasoning with empty summary & only encrypted_content -> ignored
  assert.deepEqual(
    adapters.codex({
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [],
        encrypted_content: 'gAAAAAB_only_encrypted',
      },
    }),
    [],
  );

  // Codex event_msg agent_reasoning
  assert.deepEqual(
    adapters.codex({
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: '  Analyzing test failures  ' },
    }),
    [{ type: 'thinking', text: 'Analyzing test failures' }],
  );
  assert.deepEqual(
    adapters.codex({
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: '   ' },
    }),
    [],
  );

  // Pi assistant thinking block
  assert.deepEqual(
    adapters.pi({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '  Let us verify pi adapter  ' },
          { type: 'text', text: 'Done.' },
        ],
        stopReason: 'stop',
      },
    }),
    [
      { type: 'thinking', text: 'Let us verify pi adapter' },
      { type: 'text', text: 'Done.' },
      { type: 'turn_end' },
    ],
  );
});

test('POST /api/highlight/thought enforces auth and transitions pending -> ready over real HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-cot-http-'));
  // Local mock DeepSeek HTTP server
  const dsServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                headline: '核对鉴权与接口入参限制',
                steps: ['限制 text 最大 24000 字符', '限制 tools 最多 20 条并调用 requestThought'],
              }),
            },
          }],
        }));
      }, 25);
    });
  });

  await new Promise((resolve) => dsServer.listen(0, '127.0.0.1', resolve));
  const dsPort = dsServer.address().port;

  const s = session({ kind: 'codex', status: 'idle' });
  const h = harness({ sessions: [s] });
  h.cfg.stateDir = dir;
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'cot-secret' };
  h.cfg.highlight = {
    enabled: true,
    baseUrl: `http://127.0.0.1:${dsPort}/v1`,
    model: 'deepseek-chat',
    apiKey: 'sk-http-test',
  };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer cot-secret', 'Content-Type': 'application/json' };

  try {
    const longThought = '检查 POST /api/highlight/thought 的鉴权、text 最大 24000 字符限制以及 tools 最多 20 条限制，确保前后端联调顺畅且无阻塞。';

    // Unauthenticated rejected
    const unauth = await fetch(`${base}/api/highlight/thought`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: longThought }),
    });
    assert.equal(unauth.status, 401);

    // Authenticated first call returns pending: true
    const r1 = await fetch(`${base}/api/highlight/thought`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: longThought, tools: ['read_file', 'edit_file'] }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.pending, true);

    // Poll until ready
    let j2 = null;
    for (let i = 0; i < 20; i++) {
      await sleep(25);
      const r = await fetch(`${base}/api/highlight/thought`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ text: longThought, tools: ['read_file', 'edit_file'] }),
      });
      const j = await r.json();
      if (!j.pending) { j2 = j; break; }
    }
    assert.ok(j2, 'expected HTTP /api/highlight/thought to finish');
    assert.equal(j2.source, 'deepseek:deepseek-chat');
    assert.equal(j2.headline, '核对鉴权与接口入参限制');
    assert.deepEqual(j2.steps, ['限制 text 最大 24000 字符', '限制 tools 最多 20 条并调用 requestThought']);

    // Short text returns local immediately
    const rShort = await fetch(`${base}/api/highlight/thought`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: '简短思考' }),
    });
    assert.equal(rShort.status, 200);
    const jShort = await rShort.json();
    assert.equal(jShort.source, 'local');
    assert.equal(jShort.headline, '简短思考');
  } finally {
    await web.close();
    await new Promise((resolve) => dsServer.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createHighlighter defaults to deepseek-flash when model is omitted', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ds-flash-'));
  try {
    const requestedModels = [];
    const fetchImpl = async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      requestedModels.push(payload.model);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                marks: [{ q: 'deepseek-flash', k: 'info' }],
                tldr: '默认使用 deepseek-flash 模型完成高亮。',
              }),
            },
          }],
        }),
      };
    };

    const hl = createHighlighter({ stateDir, apiKey: 'sk-default-flash', fetchImpl });
    const sampleText = '验证 createHighlighter 在未显式传入 model 时默认请求 deepseek-flash，并正确返回带模型名的 source 字段。';
    const first = hl.request(sampleText);
    assert.equal(first.pending, true);

    let ready = null;
    for (let i = 0; i < 20; i++) {
      await sleep(15);
      const r = hl.request(sampleText);
      if (!r.pending) { ready = r; break; }
    }
    assert.ok(ready, 'expected highlight result to become ready');
    assert.deepEqual(requestedModels, ['deepseek-flash']);
    assert.equal(ready.source, 'deepseek:deepseek-flash');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('generateHandoffBrief defaults to deepseek-flash without coercing to deepseek-chat and falls back on 404', async () => {
  const s = session({ name: 'demo-handoff', cwd: '/home/ubuntu/fmux', kind: 'agy', status: 'idle' });
  const turns = [
    { role: 'user', text: '把默认 DeepSeek 模型统一升级为 deepseek-flash' },
    { role: 'assistant', text: '已完成 highlight、handoff 和 models preset 的升级并通过测试。' },
  ];
  const briefBody = '## 当前目标与已完成进展\n已将 WebMUX 默认 DeepSeek 模型统一升级为 deepseek-flash，保留 400/404 回退到 deepseek-chat 的保护逻辑。';

  // 1) Default (omitted model) requests deepseek-flash directly
  const modelsDefault = [];
  const resDefault = await generateHandoffBrief(s, {
    turns,
    cfg: { highlight: { enabled: true, apiKey: 'sk-handoff-test' } },
    fetchImpl: async (_url, opts) => {
      modelsDefault.push(JSON.parse(opts.body).model);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: briefBody } }] }),
      };
    },
  });
  assert.deepEqual(modelsDefault, ['deepseek-flash']);
  assert.equal(resDefault.source, 'deepseek');
  assert.equal(resDefault.brief, briefBody);

  // 2) Explicit deepseek-flash is NOT coerced to deepseek-chat
  const modelsExplicit = [];
  const resExplicit = await generateHandoffBrief(s, {
    turns,
    cfg: { highlight: { enabled: true, apiKey: 'sk-handoff-test', model: 'deepseek-flash' } },
    fetchImpl: async (_url, opts) => {
      modelsExplicit.push(JSON.parse(opts.body).model);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: briefBody } }] }),
      };
    },
  });
  assert.deepEqual(modelsExplicit, ['deepseek-flash']);
  assert.equal(resExplicit.source, 'deepseek');

  // 3) 404 on deepseek-flash falls back to deepseek-chat
  const modelsFallback = [];
  const resFallback = await generateHandoffBrief(s, {
    turns,
    cfg: { highlight: { enabled: true, apiKey: 'sk-handoff-test' } },
    fetchImpl: async (_url, opts) => {
      const m = JSON.parse(opts.body).model;
      modelsFallback.push(m);
      if (m === 'deepseek-flash') return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: briefBody } }] }),
      };
    },
  });
  assert.deepEqual(modelsFallback, ['deepseek-flash', 'deepseek-chat']);
  assert.equal(resFallback.source, 'deepseek');
});

test('GET /api/models returns updated DeepSeek presets [deepseek-flash, deepseek-v4-pro]', async () => {
  const s = session({ kind: 'dsh', status: 'idle' });
  const h = harness({ sessions: [s] });
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'models-secret' };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  try {
    const res = await fetch(`${base}/api/models`, {
      headers: { Authorization: 'Bearer models-secret' },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.presets?.dsh, ['deepseek-flash', 'deepseek-v4-pro']);
  } finally {
    await web.close();
  }
});

test('requestThought live mode uses live prompt & max_tokens=320, stays in memory liveCache without disk write, and never pollutes highlights.json', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-cot-live-'));
  try {
    const sample = [
      '正在排查 SSE 流式重绘导致思考总结卡片闪烁的问题，准备引入 cotLiveState 按 turnId 追踪。',
      '接下来检查 paintChat 同步预绘逻辑，并确认 live 模式只写内存 liveCache 不落盘 highlights.json。',
    ].join('\n');

    // Verify live key prefix and zero hashing
    const liveKey = thoughtCacheKeyOf(sample, ['read_file'], { live: true });
    assert.ok(liveKey.startsWith(`cot:live:v2:${sample.length}:`));
    assert.doesNotMatch(liveKey, /[0-9a-f]{64}/);

    const calls = [];
    const fetchImpl = async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      calls.push({
        max_tokens: payload.max_tokens,
        userContent: payload.messages?.[1]?.content || '',
      });
      const isLivePrompt = payload.max_tokens === 320;
      await sleep(15);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify(
                isLivePrompt
                  ? {
                      headline: '正在排查 SSE 重绘闪烁并设计内存缓存',
                      steps: ['确认按 turnId 追踪 live 状态', '下一步验证 liveCache 不落盘'],
                    }
                  : {
                      headline: '完成思维链实时总结与定稿缓存隔离',
                      steps: ['通过 cotLiveState 消除 SSE 重绘闪烁', '回合结束后定稿并持久化到 highlights.json'],
                    },
              ),
            },
          }],
        }),
      };
    };

    const hl = createHighlighter({ stateDir, apiKey: 'sk-live-test', model: 'deepseek-flash', fetchImpl });
    const cacheFile = path.join(stateDir, 'highlights.json');

    // 1) live: true -> pending -> ready in memory liveCache, NEVER writes highlights.json
    const pLive = hl.requestThought(sample, { tools: ['read_file'], live: true });
    assert.equal(pLive.pending, true);
    let liveReady = null;
    for (let i = 0; i < 20; i++) {
      await sleep(15);
      const r = hl.requestThought(sample, { tools: ['read_file'], live: true });
      if (!r.pending) { liveReady = r; break; }
    }
    assert.ok(liveReady, 'expected live thought summary to become ready');
    assert.equal(liveReady.headline, '正在排查 SSE 重绘闪烁并设计内存缓存');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].max_tokens, 320);
    assert.match(calls[0].userContent, /当前思考仍在进行中/);
    assert.equal(fs.existsSync(cacheFile), false, 'live summary must NOT write highlights.json');

    // Second live: true call hits in-memory liveCache without invoking fetch again
    const liveHit = hl.requestThought(sample, { tools: ['read_file'], live: true });
    assert.equal(liveHit.pending, undefined);
    assert.equal(liveHit.headline, '正在排查 SSE 重绘闪烁并设计内存缓存');
    assert.equal(calls.length, 1);

    // 2) Subsequent live: false call generates final summary with max_tokens=450 and persists ONLY cot:v2 key to disk
    const pFinal = hl.requestThought(sample, { tools: ['read_file'], live: false });
    assert.equal(pFinal.pending, true);
    let finalReady = null;
    for (let i = 0; i < 20; i++) {
      await sleep(15);
      const r = hl.requestThought(sample, { tools: ['read_file'], live: false });
      if (!r.pending) { finalReady = r; break; }
    }
    assert.ok(finalReady, 'expected final thought summary to become ready');
    assert.equal(finalReady.headline, '完成思维链实时总结与定稿缓存隔离');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].max_tokens, 450);
    assert.doesNotMatch(calls[1].userContent, /当前思考仍在进行中/);

    assert.ok(fs.existsSync(cacheFile), 'final summary should persist highlights.json');
    const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const keys = Object.keys(persisted);
    assert.equal(keys.length, 1);
    assert.ok(keys[0].startsWith(`cot:v2:${sample.length}:`));
    assert.ok(keys.every((k) => !k.startsWith('cot:live:')));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('POST /api/highlight/thought forwards body.live=true to highlighter without persisting to disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-cot-live-http-'));
  const receivedPayloads = [];
  const dsServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      receivedPayloads.push(parsed);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                headline: '正在验证路由透传 live 参数',
                steps: ['检查 POST /api/highlight/thought 入参', '确认返回实时总结且不写盘'],
              }),
            },
          }],
        }));
      }, 20);
    });
  });

  await new Promise((resolve) => dsServer.listen(0, '127.0.0.1', resolve));
  const dsPort = dsServer.address().port;

  const s = session({ kind: 'codex', status: 'idle' });
  const h = harness({ sessions: [s] });
  h.cfg.stateDir = dir;
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'cot-live-secret' };
  h.cfg.highlight = {
    enabled: true,
    baseUrl: `http://127.0.0.1:${dsPort}/v1`,
    model: 'deepseek-flash',
    apiKey: 'sk-http-live-test',
  };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer cot-live-secret', 'Content-Type': 'application/json' };

  try {
    const liveThought = '正在验证 POST /api/highlight/thought 在传入 live: true 时能正确透传给 highlighter.requestThought，且走 max_tokens=320 与内存 liveCache。';
    const r1 = await fetch(`${base}/api/highlight/thought`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: liveThought, tools: ['read_file'], live: true }),
    });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).pending, true);

    let ready = null;
    for (let i = 0; i < 20; i++) {
      await sleep(20);
      const r = await fetch(`${base}/api/highlight/thought`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ text: liveThought, tools: ['read_file'], live: true }),
      });
      const j = await r.json();
      if (!j.pending) { ready = j; break; }
    }
    assert.ok(ready, 'expected live HTTP thought summary to finish');
    assert.equal(ready.headline, '正在验证路由透传 live 参数');
    assert.equal(receivedPayloads.length, 1);
    assert.equal(receivedPayloads[0].max_tokens, 320);
    assert.match(receivedPayloads[0].messages?.[1]?.content || '', /当前思考仍在进行中/);
    assert.equal(fs.existsSync(path.join(dir, 'highlights.json')), false);
  } finally {
    await web.close();
    await new Promise((resolve) => dsServer.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('src/web/assets/app.js includes live CoT turn tracking, throttling constants, sync pre-paint, and Chinese live labels', () => {
  const appJs = fs.readFileSync(new URL('../src/web/assets/app.js', import.meta.url), 'utf8');
  assert.match(appJs, /data-cot-turn="\$\{esc\(s\.key\)\}:\$\{absIdx\}"/);
  assert.match(appJs, /data-cot-blocks="\$\{t\.thoughts\.length\}"/);
  assert.match(appJs, /const COT_LIVE_MIN_LEN = 80;/);
  assert.match(appJs, /const COT_LIVE_COOLDOWN_MS = 15000;/);
  assert.match(appJs, /const COT_LIVE_MIN_DELTA = 800;/);
  assert.match(appJs, /cot: LS\.get\('fmux_hl_cot_v2', false\)/);
  assert.match(appJs, /LS\.set\('fmux_hl_cot_v2', state\.hl\.cot\)/);
  assert.match(appJs, /const cotManualTurns = new Set\(\);/);
  assert.match(appJs, /function markCotManualTurn\(turnId\)/);
  assert.match(appJs, /function isCotManualTurn\(turnId\)/);
  assert.match(appJs, /function triggerThoughtSummary\(box, \{ manual = true \} = \{\}\)/);
  assert.match(appJs, /if \(!force && rec\.lastReqAt > 0 && deltaLen < COT_LIVE_MIN_DELTA\) return;/);
  assert.match(appJs, /const cotManualPendingFinish = new Set\(\);/);
  assert.match(appJs, /function markCotManualPendingFinish\(turnId\)/);
  assert.match(appJs, /if \(!box\.dataset\.cotDone && turnId && cotManualPendingFinish\.delete\(turnId\)\)/);
  assert.match(appJs, /markCotManualPendingFinish\(box\.dataset\.cotTurn \|\| ''\)/);
  assert.match(appJs, /markCotManualTurn\(box\.dataset\.cotTurn \|\| ''\)/);
  assert.match(appJs, /const cotLiveState = new Map\(\);/);
  assert.match(appJs, /function findThoughtBoxByTurn\(turnId\)/);
  assert.match(appJs, /live:\s*true/);
  assert.match(appJs, /const liveRec = turnId \? cotLiveState\.get\(turnId\) : null;/);
  assert.match(appJs, /paintThoughtSummaryOnto\(tb,\s*liveRec\.data,\s*\{\s*live:\s*isLive/);
  assert.match(appJs, /✦ DEEPSEEK 实时思维链/);
  assert.match(appJs, /✦ 实时思维链速览/);
  assert.match(appJs, /updating \? '更新中' : '实时'/);
});

test('requestThought sends Simplified Chinese system/user prompts for both live=true and live=false', async () => {
  const captured = [];
  const englishThought = [
    'First, inspect src/highlight.mjs and check how thoughtCacheKeyOf builds cache keys without hashing.',
    'Next, verify port 18790 and concurrency limit 4 so streaming updates do not overload DeepSeek.',
  ].join('\n');

  const fetchImpl = async (_url, opts) => {
    const payload = JSON.parse(opts.body);
    captured.push({
      max_tokens: payload.max_tokens,
      system: payload.messages?.[0]?.content || '',
      user: payload.messages?.[1]?.content || '',
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              headline: '检查缓存键格式并确认端口 18790 并发上限 4',
              steps: ['核对 src/highlight.mjs 零哈希缓存键逻辑', '确认端口 18790 与并发上限 4'],
            }),
          },
        }],
      }),
    };
  };

  const hl = createHighlighter({ stateDir: '', apiKey: 'sk-zh-prompt', model: 'deepseek-flash', fetchImpl });

  hl.requestThought(englishThought, { tools: ['read_file'], live: true });
  for (let i = 0; i < 20; i++) {
    await sleep(10);
    if (!hl.requestThought(englishThought, { tools: ['read_file'], live: true }).pending) break;
  }

  hl.requestThought(englishThought, { tools: ['read_file'], live: false });
  for (let i = 0; i < 20; i++) {
    await sleep(10);
    if (!hl.requestThought(englishThought, { tools: ['read_file'], live: false }).pending) break;
  }

  assert.equal(captured.length, 2);
  for (const req of captured) {
    assert.match(req.system, /简体中文/);
    assert.match(req.system, /严禁输出英文整句/);
    assert.match(req.user, /简体中文/);
    assert.match(req.user, /已调用工具：read_file/);
    assert.match(req.user, /思维链原文：/);
    assert.doesNotMatch(req.user, /Match the primary language/);
    assert.doesNotMatch(req.user, /TOOLS USED:/);
    assert.doesNotMatch(req.user, /REASONING:/);
  }
  assert.match(captured[0].system, /当前思考仍在进行中/);
  assert.match(captured[0].user, /当前思考仍在进行中/);
  assert.doesNotMatch(captured[1].user, /当前思考仍在进行中/);
});

test('requestThought automatically rewrites pure-English DeepSeek output to Simplified Chinese with number hallucination guard and safe fallback', async () => {
  assert.equal(needsChineseRewrite({ headline: 'Investigating cache key format', steps: ['Check highlight.mjs'] }), true);
  assert.equal(needsChineseRewrite({ headline: '排查缓存键格式', steps: ['Check highlight.mjs'] }), false);
  assert.equal(needsChineseRewrite({ headline: 'ok', steps: [] }), false);

  const englishThought = [
    'We need to audit src/highlight.mjs because English chain-of-thought reasoning returned English summaries.',
    'Keep concurrency limit 4 and verify port 18790 remains responsive with tool_v2.',
  ].join('\n');

  // 1) First response is pure English -> triggers 1 rewrite call -> returns Chinese summary with hallucinated numbers filtered out.
  const calls = [];
  const hl = createHighlighter({
    stateDir: '',
    apiKey: 'sk-rewrite-test',
    model: 'deepseek-flash',
    fetchImpl: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      calls.push(payload);
      if (calls.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  headline: 'Auditing highlight.mjs English summary output',
                  steps: [
                    'Check concurrency limit 4 in src/highlight.mjs',
                    'Verify port 18790 with tool_v2',
                  ],
                }),
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                headline: '排查 highlight.mjs 英文总结输出问题',
                steps: [
                  '核对 src/highlight.mjs 中的并发上限 4',
                  '性能飙升 9999% 且延迟降低 888ms', // hallucinated numbers must be dropped by cleanThoughtSummary
                  '使用 tool_v2 验证端口 18790 响应正常',
                ],
              }),
            },
          }],
        }),
      };
    },
  });

  const p = hl.requestThought(englishThought, { tools: ['tool_v2'], live: false });
  assert.equal(p.pending, true);
  let ready = null;
  for (let i = 0; i < 20; i++) {
    await sleep(15);
    const r = hl.requestThought(englishThought, { tools: ['tool_v2'], live: false });
    if (!r.pending) { ready = r; break; }
  }
  assert.ok(ready, 'expected rewritten Chinese summary to become ready');
  assert.equal(calls.length, 2, 'should trigger exactly 1 Chinese rewrite request');
  assert.equal(calls[1].model, 'deepseek-flash');
  assert.equal(calls[1].temperature, 0.1);
  assert.equal(calls[1].max_tokens, 450);
  assert.equal(ready.headline, '排查 highlight.mjs 英文总结输出问题');
  assert.deepEqual(ready.steps, [
    '核对 src/highlight.mjs 中的并发上限 4',
    '使用 tool_v2 验证端口 18790 响应正常',
  ]);
  assert.equal(ready.source, 'deepseek:deepseek-flash');

  // 2) Rewrite failure falls back silently to original cleaned summary without throwing or entering error cooldown.
  let failCalls = 0;
  const hlFallback = createHighlighter({
    stateDir: '',
    apiKey: 'sk-rewrite-fail',
    model: 'deepseek-flash',
    fetchImpl: async () => {
      failCalls++;
      if (failCalls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  headline: 'Investigating streaming cache behavior',
                  steps: ['Checking concurrency limit 4 in src/highlight.mjs'],
                }),
              },
            }],
          }),
        };
      }
      throw new Error('rewrite network error');
    },
  });

  hlFallback.requestThought(englishThought + ' fallback case', { tools: ['tool_v2'], live: true });
  let fallbackReady = null;
  for (let i = 0; i < 20; i++) {
    await sleep(15);
    const r = hlFallback.requestThought(englishThought + ' fallback case', { tools: ['tool_v2'], live: true });
    if (!r.pending) { fallbackReady = r; break; }
  }
  assert.ok(fallbackReady, 'rewrite error should fall back gracefully');
  assert.equal(failCalls, 2);
  assert.equal(fallbackReady.source, 'deepseek:deepseek-flash');
  assert.equal(fallbackReady.headline, 'Investigating streaming cache behavior');
  assert.deepEqual(fallbackReady.steps, ['Checking concurrency limit 4 in src/highlight.mjs']);
});

function makeFakeClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : Boolean(force);
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    contains: (c) => set.has(c),
  };
}

function makeFakeEl(tag = 'div') {
  const children = [];
  return {
    tagName: String(tag).toUpperCase(),
    classList: makeFakeClassList(),
    style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } },
    dataset: {},
    children,
    checked: false,
    disabled: false,
    value: '',
    open: false,
    isConnected: true,
    innerHTML: '',
    textContent: '',
    title: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    offsetWidth: 100,
    offsetHeight: 20,
    offsetLeft: 0,
    offsetTop: 0,
    _listeners: {},
    addEventListener(type, fn) {
      if (!this._listeners) this._listeners = {};
      (this._listeners[type] ||= []).push(fn);
    },
    removeEventListener() {},
    appendChild(c) { children.push(c); return c; },
    prepend(c) { children.unshift(c); return c; },
    remove() {},
    focus() {},
    click() {},
    setAttribute() {},
    getAttribute() { return null; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 20, bottom: 20, right: 100 }; },
    showModal() {},
    close() {},
  };
}

function makeFakeThoughtBox(turnId, { active = false, raw = '排查问题并验证缓存逻辑，'.repeat(20) } = {}) {
  const el = makeFakeEl('details');
  el.classList.add('thought-box');
  el.dataset.cotTurn = turnId;
  el.dataset.cotActive = active ? '1' : '0';
  el.dataset.cotBlocks = '1';
  el.dataset.cotTools = 'read_file';
  const children = new Map();
  const child = (sel) => {
    if (!children.has(sel)) {
      const c = makeFakeEl('div');
      c.textContent = sel === '.thought-body' ? raw : '';
      children.set(sel, c);
    }
    return children.get(sel);
  };
  el.querySelector = (sel) => {
    if (sel === '.thought-body' || sel === '[data-cot-headline]' || sel === '[data-cot-card]' || sel === '[data-cot-trigger]') return child(sel);
    return null;
  };
  return el;
}

function loadFakeApp() {
  const readAsset = (name) => fs.readFileSync(new URL(`../src/web/assets/${name}`, import.meta.url), 'utf8');
  const els = new Map();
  const byId = (id) => {
    if (!els.has(id)) els.set(id, makeFakeEl());
    return els.get(id);
  };
  const doc = {
    body: makeFakeEl('body'),
    documentElement: makeFakeEl('html'),
    getElementById: byId,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeFakeEl(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  const storage = new Map();
  const timers = [];
  let timerSeq = 0;
  const ctx = {
    console,
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    location: { reload() {} },
    alert() {},
    confirm() { return false; },
    prompt() { return null; },
    fetch: () => new Promise(() => {}),
    __timers: timers,
    setTimeout: (fn) => {
      const id = ++timerSeq;
      timers.push({ id, fn, cancelled: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cancelled = true;
    },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    EventSource: class {
      constructor() { this.readyState = 1; }
      addEventListener() {}
      close() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    matchMedia: () => ({ matches: true }),
    navigator: { clipboard: { writeText: async () => {} } },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    window: null,
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  ctx.initWallpaperControls = () => ({ applyWallpaper() {} });
  ctx.innerWidth = 1440;
  vm.createContext(ctx);
  vm.runInContext(readAsset('markdown.js'), ctx, { filename: 'markdown.js' });
  vm.runInContext(readAsset('app.js'), ctx, { filename: 'app.js' });
  ctx.__timers.length = 0;
  return { ctx, doc };
}

function clickThoughtTrigger(ctx, box) {
  const panel = ctx.document.getElementById('panel');
  const listeners = panel._listeners?.click || [];
  const btn = makeFakeEl('button');
  btn.closest = (sel) => (sel === '.thought-box' ? box : null);
  const target = {
    closest: (sel) => (sel === '.thought-sum-btn[data-cot-trigger]' ? btn : null),
  };
  for (const fn of listeners) fn({ target, preventDefault() {}, stopPropagation() {} });
}

async function drainFakeTimers(ctx, maxRounds = 30) {
  for (let i = 0; i < maxRounds; i++) {
    await sleep(0);
    const batch = ctx.__timers.splice(0);
    const active = batch.filter((t) => !t.cancelled);
    if (!active.length) continue;
    for (const t of active) t.fn();
  }
  await sleep(0);
}

test('app.js defaults CoT summaries off and makes zero /api/highlight/thought requests when disabled', () => {
  const { ctx, doc } = loadFakeApp();
  assert.equal(vm.runInContext('state.hl.cot', ctx), false);

  let thoughtRequests = 0;
  ctx.fetch = async (url) => {
    if (String(url).includes('/api/highlight/thought')) thoughtRequests++;
    return new Promise(() => {});
  };
  const boxes = [
    makeFakeThoughtBox('sess-a:0', { active: true }),
    makeFakeThoughtBox('sess-a:1', { active: false }),
  ];
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? boxes : []);
  vm.runInContext('applyAllThoughtSummaries()', ctx);
  assert.equal(thoughtRequests, 0);
});

test('manual CoT summary marks cotManualTurns and survives same-turn DOM redraw with cot-manual class', () => {
  const { ctx, doc } = loadFakeApp();
  const turnId = 'sess-b:3';
  let thoughtRequests = 0;
  ctx.fetch = async (url) => {
    if (String(url).includes('/api/highlight/thought')) thoughtRequests++;
    return new Promise(() => {});
  };

  // Manual trigger records turnId and marks the current box.
  const box = makeFakeThoughtBox(turnId);
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [box] : []);
  vm.runInContext('triggerThoughtSummary', ctx)(box, { manual: true });
  assert.equal(vm.runInContext(`isCotManualTurn(${JSON.stringify(turnId)})`, ctx), true);
  assert.equal(box.classList.contains('cot-manual'), true);
  assert.equal(thoughtRequests, 1);

  // Same-turn DOM node re-render keeps the cot-manual class on the .thought-box rendered HTML.
  const html = vm.runInContext('buildTurnHtml', ctx)(
    { key: 'sess-b', kind: 'dsh', model: 'deepseek-flash' },
    { thoughts: ['排查 SSE 重绘后手动总结可见性丢失的问题'], tools: [], texts: ['完成修复'], done: true },
    3, false, false, false, null, 0,
  );
  assert.match(html, /class="thought-box cot-manual"/);

  // Newly recreated DOM node for a previously manually summarized turn regains cot-manual via paintThoughtSummaryOnto.
  const redrawn = makeFakeThoughtBox(turnId);
  assert.equal(redrawn.classList.contains('cot-manual'), false);
  vm.runInContext('paintThoughtSummaryOnto', ctx)(redrawn, { headline: '保留手动总结', steps: ['重绘后仍可见'], source: 'local' });
  assert.equal(redrawn.classList.contains('cot-manual'), true);

  // CSS suppression under body.cot-off explicitly exempts .cot-manual boxes.
  const css = fs.readFileSync(new URL('../src/web/assets/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.cot-off \.thought-box:not\(\.cot-manual\) \.thought-summary-card \{ display: none !important; \}/);
});

test('applyAllThoughtSummaries completes manually triggered live CoT after turn ends with cot disabled', async () => {
  const { ctx, doc } = loadFakeApp();
  assert.equal(vm.runInContext('state.hl.cot', ctx), false);
  const turnId = 'sess-c:1';
  const raw = '排查默认关闭思维链时手动总结在轮次结束后丢失的问题，需要验证补发完成态总结与可见性保持。'.repeat(2);
  const requests = [];
  let releaseLivePending;
  const livePending = new Promise((resolve) => { releaseLivePending = resolve; });
  ctx.fetch = async (url, opts) => {
    if (!String(url).includes('/api/highlight/thought')) return new Promise(() => {});
    const payload = JSON.parse(opts.body);
    requests.push(payload);
    if (requests.length === 1) {
      await livePending;
      return {
        status: 200,
        ok: true,
        json: async () => ({ pending: true }),
      };
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({
        headline: '补发完成态思维链总结',
        steps: ['轮次结束后手动补齐最终总结', '保持 cot-manual 可见'],
        source: 'deepseek:deepseek-flash',
      }),
    };
  };

  // Active box: user clicks to summarize while cot defaults off -> live request returns pending.
  const activeBox = makeFakeThoughtBox(turnId, { active: true, raw });
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [activeBox] : []);
  clickThoughtTrigger(ctx, activeBox);
  assert.equal(vm.runInContext(`cotManualPendingFinish.has(${JSON.stringify(turnId)})`, ctx), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].live, true);
  releaseLivePending();
  await sleep(10);

  // Turn ends: DOM redraws a completed (inactive, not yet summarized) box for the same turn.
  const doneBox = makeFakeThoughtBox(turnId, { active: false, raw });
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [doneBox] : []);
  vm.runInContext('applyAllThoughtSummaries()', ctx);
  assert.equal(requests.length, 2, 'should issue final summary request despite cot=false');
  assert.equal(requests[1].live, undefined);
  await sleep(20);

  assert.equal(doneBox.dataset.cotDone, '1');
  assert.equal(doneBox.classList.contains('cot-manual'), true);
  const card = doneBox.querySelector('[data-cot-card]');
  assert.match(card.innerHTML, /补发完成态思维链总结/);
  assert.equal(card.style.display, '');

  // Re-running applyAllThoughtSummaries is idempotent once done and keeps the final card.
  vm.runInContext('applyAllThoughtSummaries()', ctx);
  await sleep(10);
  assert.equal(requests.length, 2);
  assert.match(doneBox.querySelector('[data-cot-headline]').textContent, /补发完成态思维链总结/);
});

test('live CoT refresh ignores new blocks with <800 new chars and triggers once >=800 chars are added', async () => {
  const { ctx, doc } = loadFakeApp();
  vm.runInContext('state.hl.cot = true; globalThis.__fakeNow = 1000000; Date.now = () => globalThis.__fakeNow;', ctx);
  const turnId = 'sess-d:2';
  const baseRaw = '排查实时思维链节流逻辑，验证新增思考块不能绕过八百字符增量门槛。'.repeat(4);
  const requests = [];
  ctx.fetch = async (url, opts) => {
    if (!String(url).includes('/api/highlight/thought')) return new Promise(() => {});
    const payload = JSON.parse(opts.body);
    requests.push(payload);
    return {
      status: 200,
      ok: true,
      json: async () => ({
        headline: `实时总结 ${requests.length}`,
        steps: ['确认节流门槛'],
        source: 'deepseek:deepseek-flash',
      }),
    };
  };

  const box = makeFakeThoughtBox(turnId, { active: true, raw: baseRaw });
  box.dataset.cotBlocks = '1';
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [box] : []);

  // First live request allowed because raw >= COT_LIVE_MIN_LEN.
  vm.runInContext('maybeTriggerLiveThoughtSummary', ctx)(box, { force: false });
  await sleep(10);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].live, true);

  // After cooldown, only +1 char with blocks +1 must NOT send another realtime request.
  vm.runInContext('globalThis.__fakeNow = 1020000;', ctx);
  box.querySelector('.thought-body').textContent = `${baseRaw}补`;
  box.dataset.cotBlocks = '2';
  vm.runInContext('maybeTriggerLiveThoughtSummary', ctx)(box, { force: false });
  await sleep(10);
  assert.equal(requests.length, 1, 'blocks increase alone must not bypass COT_LIVE_MIN_DELTA');

  // Adding >=800 new chars does trigger the next realtime request.
  box.querySelector('.thought-body').textContent = `${baseRaw}补${'增'.repeat(800)}`;
  box.dataset.cotBlocks = '3';
  vm.runInContext('maybeTriggerLiveThoughtSummary', ctx)(box, { force: false });
  await sleep(10);
  assert.equal(requests.length, 2, 'delta >= COT_LIVE_MIN_DELTA should trigger refresh');
  assert.equal(requests[1].live, true);
});

test('completed-card manual CoT click retries once, then repeated applyAll redraws make zero new requests', async () => {
  const { ctx, doc } = loadFakeApp();
  assert.equal(vm.runInContext('state.hl.cot', ctx), false);
  const turnId = 'sess-e:4';
  const raw = '验证完成态卡片手动点击仅发起一轮有限补取，耗尽后多次重绘不再增长请求数。'.repeat(2);
  let requests = 0;
  ctx.fetch = async (url) => {
    if (String(url).includes('/api/highlight/thought')) requests++;
    return {
      status: 200,
      ok: true,
      json: async () => ({ pending: true }),
    };
  };

  // Completed (inactive) card: manual click must NOT mark cotManualPendingFinish.
  const doneBox = makeFakeThoughtBox(turnId, { active: false, raw });
  doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [doneBox] : []);
  clickThoughtTrigger(ctx, doneBox);
  assert.equal(vm.runInContext(`cotManualPendingFinish.has(${JSON.stringify(turnId)})`, ctx), false);
  assert.equal(doneBox.classList.contains('cot-manual'), true);

  // Initial request + 8 retries = 9 total, then retries are exhausted.
  await drainFakeTimers(ctx);
  assert.equal(requests, 9);
  assert.equal(doneBox.dataset.cotDone, undefined);

  // Three simulated SSE redraws with fresh completed DOM nodes must add zero requests.
  const totals = [];
  for (let i = 0; i < 3; i++) {
    const redrawn = makeFakeThoughtBox(turnId, { active: false, raw });
    doc.querySelectorAll = (sel) => (sel === '.thought-box' || sel === '.thought-box[data-cot-turn]' ? [redrawn] : []);
    vm.runInContext('applyAllThoughtSummaries()', ctx);
    await drainFakeTimers(ctx);
    totals.push(requests);
  }
  assert.deepEqual(totals, [9, 9, 9]);
});
