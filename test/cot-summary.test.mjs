import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanThoughtSummary,
  createHighlighter,
  heuristicThoughtSummary,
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
  assert.ok(k1.startsWith(`cot:v1:${longText.length}:${longText.slice(0, 120)}:${longText.slice(-80)}:read_file,run_command`));
  assert.doesNotMatch(k1, /[0-9a-f]{64}/);

  const kNoTools = thoughtCacheKeyOf(longText, []);
  assert.equal(kNoTools, `cot:v1:${longText.length}:${longText.slice(0, 120)}:${longText.slice(-80)}`);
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

    // Verify disk persistence in highlights.json with zero-hash cot:v1 key.
    const cacheFile = path.join(stateDir, 'highlights.json');
    assert.ok(fs.existsSync(cacheFile), 'highlights.json should be persisted');
    const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const keys = Object.keys(persisted);
    assert.equal(keys.length, 1);
    assert.ok(keys[0].startsWith(`cot:v1:${sampleThought.length}:`));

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
