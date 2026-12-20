import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

test('Web server enforces token auth, serves UI, APIs, agy task logs, and SSE state updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-web-'));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  const taskLog = path.join(dir, 'task-9.log');
  fs.writeFileSync(taskLog, 'epoch 1\nepoch 2 done\n');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n检查状态\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', content: '一切正常。' }),
  ].join('\n') + '\n');

  const tasks = new Map([
    ['conv/task-9', { id: 'conv/task-9', shortId: 'task-9', kind: 'command', description: 'train.py', logFile: taskLog, status: 'running', startedAt: Date.now() - 4000, endedAt: null, summary: '' }],
  ]);
  const s = session({ kind: 'agy', status: 'background', model: 'gemini-4-neon-high', transcript, tasks });
  const h = harness({ sessions: [s] });
  h.tmux.screens.set('%1', 'agy ready\n> ');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'secret-token' };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer secret-token' };

  try {
    // Reject unauthenticated requests.
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 401);

    // Query token redirects and sets HttpOnly cookie.
    const redir = await fetch(`${base}/?token=secret-token`, { redirect: 'manual' });
    assert.equal(redir.status, 302);
    const cookie = redir.headers.get('set-cookie');
    assert.match(cookie, /fmux_token=secret-token/);

    // Cookie accesses HTML UI.
    const ui = await fetch(`${base}/`, { headers: { Cookie: cookie.split(';')[0] } });
    assert.equal(ui.status, 200);
    assert.match(await ui.text(), /fmux/i);

    // State API includes session model, runningTasks count, ops, and gpu snapshots.
    const state = await (await fetch(`${base}/api/state`, { headers: auth })).json();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].runningTasks, 1);
    assert.equal(state.sessions[0].model, 'gemini-4-neon-high');
    assert.ok(Array.isArray(state.ops.heartbeats));
    assert.ok(Array.isArray(state.ops.goals));
    assert.ok(Array.isArray(state.gpu.leases));

    // Turns API returns full untruncated agy turns, rev token, and skips payload when ?since=<rev> matches.
    const turns = await (await fetch(`${base}/api/session/%251/turns`, { headers: auth })).json();
    assert.equal(turns.turns.length, 1);
    assert.equal(turns.turns[0].prompt, '检查状态');
    assert.equal(turns.turns[0].texts[0], '一切正常。');
    assert.ok(turns.rev, 'turns response should include metadata rev');
    const unchanged = await (await fetch(`${base}/api/session/%251/turns?since=${encodeURIComponent(turns.rev)}`, { headers: auth })).json();
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.turns, undefined);

    // Tasks API returns running background tasks and live log tail.
    const taskRes = await (await fetch(`${base}/api/session/%251/tasks`, { headers: auth })).json();
    assert.equal(taskRes.tasks.length, 1);
    assert.equal(taskRes.selectedTaskId, 'conv/task-9');
    assert.match(taskRes.log, /epoch 2 done/);

    // Send & keys APIs forward to tmux.
    const sendRes = await fetch(`${base}/api/session/%251/send`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '继续执行' }),
    });
    assert.equal(sendRes.status, 200);
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '继续执行']);

    const keyRes = await fetch(`${base}/api/session/%251/keys`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['esc'] }),
    });
    assert.equal(keyRes.status, 200);
    assert.deepEqual(h.tmux.keys.at(-1), ['%1', ['esc']]);

    h.tmux.keys.length = 0;
    const stopRes = await (await fetch(`${base}/api/session/%251/stop`, { method: 'POST', headers: auth })).json();
    assert.equal(stopRes.ok, true);
    assert.deepEqual(stopRes.keys, ['esc']);
    assert.deepEqual(h.tmux.keys.at(-1), ['%1', ['esc']]);

    // Highlight API extracts result/problem/action/fact marks and TL;DR without hashing.
    const hl = await (await fetch(`${base}/api/highlight`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: '全部 119 个测试已通过，没有发现异常。发现一个报错风险：超时未关闭句柄。请确认下一步是否重启服务？' + '补充说明。'.repeat(60),
      }),
    })).json();
    assert.ok(hl.marks.some((m) => m.k === 'result'));
    assert.ok(hl.marks.some((m) => m.k === 'problem'));
    assert.ok(hl.marks.some((m) => m.k === 'action'));
    assert.ok(hl.tldr.length > 0);

    // Wallpaper upload, serve, and reset APIs work cleanly without hashing.
    assert.equal((await fetch(`${base}/api/wallpaper`, { headers: auth })).status, 404);
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const up = await (await fetch(`${base}/api/wallpaper`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl: png1x1 }),
    })).json();
    assert.equal(up.ok, true);
    assert.ok(up.updatedAt > 0);
    const wpGet = await fetch(`${base}/api/wallpaper`, { headers: auth });
    assert.equal(wpGet.status, 200);
    assert.equal(wpGet.headers.get('content-type'), 'image/png');
    const del = await (await fetch(`${base}/api/wallpaper`, { method: 'DELETE', headers: auth })).json();
    assert.equal(del.ok, true);
    assert.equal((await fetch(`${base}/api/wallpaper`, { headers: auth })).status, 404);

    // SSE pushes initial state immediately.
    const controller = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers: auth, signal: controller.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: state/);
    assert.match(firstChunk, /"runningTasks":1/);
    controller.abort();
  } finally {
    await web.close();
  }
});

test('DeepSeek API highlighter runs asynchronously, filters hallucinations, and caches on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-hl-'));
  const h = harness({ sessions: [session({ kind: 'dsh' })] });
  h.cfg.stateDir = dir;
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'tok' };
  h.cfg.highlight = { enabled: true, baseUrl: 'https://api.deepseek.test/v1', model: 'deepseek-flash', apiKey: 'test-key' };

  let calls = 0;
  const mockFetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    // Simulate deepseek-flash returning 404 once, falling back to deepseek-chat.
    if (body.model === 'deepseek-flash') {
      return new Response(JSON.stringify({ error: 'model not found' }), { status: 404 });
    }
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            tldr: '- 全部 128 个测试已通过\n- 请确认是否重启 fmux 服务',
            marks: [
              { q: '全部 128 个测试已通过', k: 'result' },
              { q: '不存在的幻觉句子', k: 'problem' },
              { q: '请确认是否重启 fmux 服务', k: 'action' },
            ],
          }),
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const web = await startWebServer({ router: h.router, cfg: h.cfg, fetchImpl: mockFetch });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
  const sampleText = '本次改造已完成，全部 128 个测试已通过，没有发现异常。接下来请确认是否重启 fmux 服务以生效？' + '详细背景说明。'.repeat(40);

  try {
    // First call triggers async DeepSeek fetch and returns pending.
    const first = await (await fetch(`${base}/api/highlight`, {
      method: 'POST', headers, body: JSON.stringify({ text: sampleText }),
    })).json();
    assert.equal(first.pending, true);

    // Wait briefly for mock fetch to finish and populate cache.
    let second;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 15));
      second = await (await fetch(`${base}/api/highlight`, {
        method: 'POST', headers, body: JSON.stringify({ text: sampleText }),
      })).json();
      if (!second.pending) break;
    }
    assert.equal(second.pending, undefined);
    assert.equal(second.source, 'deepseek:deepseek-chat');
    assert.equal(second.marks.length, 2); // hallucinated quote stripped by cleanMarks
    assert.ok(second.marks.some((m) => m.q === '全部 128 个测试已通过' && m.k === 'result'));
    assert.ok(second.marks.some((m) => m.q === '请确认是否重启 fmux 服务' && m.k === 'action'));
    assert.match(second.tldr, /128/);
    assert.equal(calls, 2); // 1 fallback 404 + 1 success, then cached
    assert.ok(fs.existsSync(path.join(dir, 'highlights.json')));

    // Verify strict conclusion-only cap and preservation of `~` ranges in cleanMarks
    const { cleanMarks } = await import('../src/highlight.mjs');
    const noisyText = '核心结论：双目精度达到 50%~77% 区间。风险：旧脚本会丢帧。建议先跑小批量验证。背景细节1：路径 /tmp/a。背景细节2：耗时 12ms。背景细节3：端口 18790。' + '常规步骤说明。'.repeat(60);
    const cleaned = cleanMarks([
      { q: '核心结论：双目精度达到 50%~77% 区间', k: 'result' },
      { q: '风险：旧脚本会丢帧', k: 'problem' },
      { q: '建议先跑小批量验证', k: 'action' },
      { q: '路径 /tmp/a', k: 'fact' },
      { q: '耗时 12ms', k: 'fact' },
      { q: '端口 18790', k: 'fact' },
    ], noisyText);
    assert.ok(cleaned.length <= 4, `expected <=4 conclusion-focused marks, got ${cleaned.length}`);
    assert.ok(cleaned.some((m) => m.q.includes('50%~77%') && m.k === 'result'));
    assert.ok(cleaned.some((m) => m.k === 'problem'));
  } finally {
    await web.close();
  }
});

test('WebMUX UI supports full GFM Markdown tables, lists, links, and wallpaper crop box', async () => {
  const vm = await import('node:vm');
  const html = fs.readFileSync(path.resolve('src/web/ui.html'), 'utf8');
  assert.equal(html.includes('class="prts-rail"'), false, 'top NEURAL LINK micro-rail should be removed');
  assert.equal(html.includes('NEURAL LINK:'), false);

  // Verify wallpaper cropper & stop button UI controls are present in ui.html and modular markdown.js works standalone.
  for (const id of ['wpCropPane', 'wpCropFrame', 'wpCropBox', 'wpCropApply', 'wpRatioGroup', 'wpRecropBtn', 'stopBtn']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in ui.html`);
  }
  assert.ok(html.includes('href="/assets/app.css"'));
  assert.ok(html.includes('src="/assets/markdown.js"'));
  assert.ok(html.includes('src="/assets/wallpaper.js"'));
  assert.ok(html.includes('src="/assets/app.js"'));

  const markdownJs = fs.readFileSync(path.resolve('src/web/assets/markdown.js'), 'utf8');
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(markdownJs, ctx);

  const md = [
    '## 评估对比',
    '',
    '| 模型 | PSNR ↑ | 显存 (`A | B`) | 备注 |',
    '| :--- | :---: | ---: | :--- |',
    '| **v3-bf16** | `24.8 dB` | 35.8 GB | 含转义 \\| 管道与 $\\lambda=0.1$ |',
    '| ~~v2-fp16~~ | 23.1 dB | 38.2 GB | [报告](https://example.com/r) & [`ui.html`](https://example.com/ui) |',
    '',
    '> 第一行引用',
    '> 第二行引用含 `snake_case_var` 与 *斜体*',
    '',
    '- [x] 已完成表格渲染',
    '- [ ] 待验证壁纸裁剪',
    '  - 嵌套子项',
    '',
    '1. 步骤一',
    '2. 步骤二 [危险](javascript:alert(1))',
    '',
    '---',
    '```python',
    'print("streaming...")',
  ].join('\n');

  const out = ctx.renderMarkdown(md);
  assert.match(out, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(out, /<th style="text-align:center">PSNR ↑<\/th>/);
  assert.match(out, /<th style="text-align:right">显存 \(<code class="inline">A \| B<\/code>\)<\/th>/);
  assert.match(out, /<td style="text-align:left">含转义 \| 管道与 <span class="math-inline"/);
  assert.match(out, /<del>v2-fp16<\/del>/);
  assert.match(out, /<a class="md-link" href="https:\/\/example\.com\/ui"[^>]*><code class="inline">ui\.html<\/code><\/a>/);
  assert.match(out, /<blockquote><p>第一行引用<br>第二行引用含 <code class="inline">snake_case_var<\/code> 与 <em>斜体<\/em><\/p><\/blockquote>/);
  assert.match(out, /<li class="md-task"><span class="md-chk done">✓<\/span>已完成表格渲染<\/li>/);
  assert.match(out, /<li class="md-task"><span class="md-chk"><\/span>待验证壁纸裁剪<\/li>/);
  assert.match(out, /<ul><li>嵌套子项<\/li><\/ul>/);
  assert.match(out, /<ol><li>步骤一<\/li><li>步骤二 \[危险\]\(javascript:alert\(1\)\)<\/li><\/ol>/);
    assert.doesNotMatch(out, /href="javascript:/);
    assert.match(out, /<hr class="md-hr" \/>/);
    assert.match(out, /<div class="code-frame">.*print\(&quot;streaming\.\.\.&quot;\)/);
});

test('WebMUX preserves creation order with compact sequential unitIds and markStopped prevents thinking resurrection', async () => {
  const { Registry } = await import('../src/registry.mjs');
  const panes = [
    { sessionName: 'handibot', windowIndex: 0, windowName: 'bash', paneIndex: 0, paneId: '%0', panePid: 100, command: 'bash', cwd: '/tmp', title: '', tty: '/dev/pts/0', clients: 0, activityAt: 1000, inMode: false, single: true },
    { sessionName: 'work', windowIndex: 0, windowName: 'agy', paneIndex: 0, paneId: '%3', panePid: 101, command: 'agy', cwd: '/tmp', title: '', tty: '/dev/pts/1', clients: 0, activityAt: 2000, inMode: false, single: true },
  ];
  const tmux = {
    listPanes: async () => panes,
    lastClientActivity: async () => 0,
    capture: async () => '> ',
    sendKeys: async () => {},
  };
  const probe = {
    snapshot: async () => ({ procs: new Map(), children: new Map() }),
    findAgent: async (_snap, pid) => (pid === 101 || pid === 102 ? { kind: 'agy', pid } : null),
    readClaudeMeta: () => null,
    locateTranscript: async () => null,
  };
  const memStore = { data: {}, get(k) { return this.data[k]; }, set(k, v) { this.data[k] = v; } };
  const reg = new Registry({ tmux, probe, store: memStore });
  await reg.poll();

  // Initial stable IDs follow tmux pane creation order (%0 -> 1, %3 -> 2).
  assert.deepEqual(reg.listStable().map((s) => [s.name, s.unitId]), [['handibot', 1], ['work', 2]]);

  // Spawn a new session named 'aaa-task' (%5) alphabetically before 'handibot' and mark it working:
  // It MUST stay at the bottom as unitId 3 and NEVER float above handibot/work!
  panes.push({ sessionName: 'aaa-task', windowIndex: 0, windowName: 'agy', paneIndex: 0, paneId: '%5', panePid: 102, command: 'agy', cwd: '/tmp', title: '', tty: '/dev/pts/2', clients: 0, activityAt: 9999, inMode: false, single: true });
  await reg.poll();
  const s3 = reg.sessions.get('%5');
  s3.status = 'working';
  s3.turn = { startedAt: Date.now(), texts: [], tools: 1, thinking: true, lastTool: 'run_command' };
  s3.lastActivityAt = Date.now();
  assert.deepEqual(reg.listStable().map((s) => [s.name, s.unitId]), [['handibot', 1], ['work', 2], ['aaa-task', 3]]);

  // When middle session #2 ('work') closes, remaining sessions keep top-to-bottom order and compact forward (1..N).
  panes.splice(1, 1);
  await reg.poll();
  assert.deepEqual(reg.listStable().map((s) => [s.name, s.unitId]), [['handibot', 1], ['aaa-task', 2]]);

  // A subsequent new session appends cleanly as #3 without gaps.
  panes.push({ sessionName: 'beta-task', windowIndex: 0, windowName: 'agy', paneIndex: 0, paneId: '%7', panePid: 103, command: 'agy', cwd: '/tmp', title: '', tty: '/dev/pts/3', clients: 0, activityAt: 10000, inMode: false, single: true });
  await reg.poll();
  assert.deepEqual(reg.listStable().map((s) => [s.name, s.unitId]), [['handibot', 1], ['aaa-task', 2], ['beta-task', 3]]);

  // Stopping 'aaa-task' immediately clears working/turn state and subsequent polls stay idle.
  reg.markStopped(s3);
  assert.equal(s3.status, 'idle');
  assert.ok(s3.stoppedAt > 0);
  await reg.poll();
  assert.equal(s3.status, 'idle');
});

test('agy task tracking rejects foreign session task IDs and clears tasks on server restart notice', async () => {
  const { seedTasksFromTranscript, runningTasks } = await import('../src/agy-tasks.mjs');
  const { agyAdapter } = await import('../src/agy.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-agy-owner-'));
  const ownId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const otherId = 'eedc81c4-f159-43c2-baac-d737f63db57f';
  const logDir = path.join(dir, 'brain', ownId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const trFile = path.join(logDir, 'transcript_full.jsonl');

  fs.writeFileSync(trFile, [
    // Foreign task inspected via grep/cat in a GENERIC output MUST NOT attach to ownId!
    JSON.stringify({ type: 'GENERIC', status: 'DONE', content: `Task: ${otherId}/task-586\nStatus: RUNNING` }),
    // Own task started before restart:
    JSON.stringify({ type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${ownId}/task-10\nTask Description: train.py` }),
    // Server restart notice stops prior tasks:
    JSON.stringify({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] timestamp=2026-11-26T14:11:36Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.' }),
    // Own fresh task after restart stays running:
    JSON.stringify({ type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${ownId}/task-20\nTask Description: eval.py` }),
  ].join('\n') + '\n');

  const seeded = seedTasksFromTranscript(trFile, agyAdapter);
  assert.equal(seeded.tasks.has(`${otherId}/task-586`), false);
  assert.equal(seeded.tasks.get(`${ownId}/task-10`)?.status, 'killed');
  assert.deepEqual(runningTasks(seeded).map((t) => t.id), [`${ownId}/task-20`]);

  // Also verify Enter does NOT submit composer in app.js (TRANSMIT click required).
  const uiHtml = fs.readFileSync(path.resolve('src/web/ui.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('src/web/assets/app.js'), 'utf8');
  assert.doesNotMatch(appJs, /e\.key === 'Enter' && !e\.shiftKey/);
  assert.match(uiHtml, /id="modelBar"/);
  assert.match(uiHtml, /id="modelDialog"/);
});

test('agy model catalog, live footer parser, and WebMUX /model & /effort switching API work end-to-end', async () => {
  const { parseAgyFooter, parseAgyModelsOutput, DEFAULT_AGY_MODELS } = await import('../src/agy.mjs');

  assert.deepEqual(
    parseAgyFooter('>\n────\n? for shortcuts                                                    Gemini 4 Carbon · high'),
    { family: 'Gemini 4 Carbon', effort: 'high', display: 'Gemini 4 Carbon · high' },
  );
  assert.deepEqual(
    parseAgyFooter('esc to cancel                                                      Gemini 4 Neon · xhigh'),
    { family: 'Gemini 4 Neon', effort: 'xhigh', display: 'Gemini 4 Neon · xhigh' },
  );
  assert.deepEqual(
    parseAgyFooter('? for shortcuts                                                    Orchestrator (Neon)'),
    { family: 'Orchestrator (Neon)', effort: '', display: 'Orchestrator (Neon)' },
  );

  const parsed = parseAgyModelsOutput('\x1b[2K⠋ Fetching available models...\rgemini-4-neon-xhigh    Gemini 4 Neon (XHigh)\ngemini-pro-orchestrator   Orchestrator (Carbon)\n');
  assert.deepEqual(parsed, [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', family: 'Gemini 4 Neon', effort: 'xhigh' },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', family: 'Orchestrator (Carbon)', effort: '' },
  ]);
  const heliumParsed = parseAgyModelsOutput('gemini-helium-medium\tGemini Helium (Medium)\ngemini-helium-high\tGemini Helium (High)\n');
  assert.deepEqual(heliumParsed, [
    { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', family: 'Gemini Helium', effort: 'medium' },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)', family: 'Gemini Helium', effort: 'high' },
  ], 'single-tab agy models output must parse');
  const heliumFallbackIds = DEFAULT_AGY_MODELS.filter((m) => m.id.startsWith('gemini-helium-')).map((m) => m.id);
  assert.deepEqual(heliumFallbackIds, ['gemini-helium-xhigh', 'gemini-helium-high', 'gemini-helium-medium', 'gemini-helium-low']);

  const s = session({ kind: 'agy', status: 'idle', model: 'Gemini 4 Carbon · high' });
  const h = harness({ sessions: [s] });
  h.tmux.screens.set('%1', '>\n────\n? for shortcuts                                                    Gemini 4 Neon · xhigh');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'tok' };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

  try {
    const cat = await (await fetch(`${base}/api/models`, { headers })).json();
    assert.ok(Array.isArray(cat.agy) && cat.agy.length > 5);

    // Switching to an agy variant sends a single `/model <id>` command and refreshes live footer model/effort.
    const sw1 = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' }),
    })).json();
    assert.equal(sw1.ok, true);
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '/model gemini-4-neon-xhigh']);

    // Switching effort alone sends `/effort <level>`.
    const sw2 = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST', headers, body: JSON.stringify({ effort: 'medium' }),
    })).json();
    assert.equal(sw2.ok, true);
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '/effort medium']);

    // Rejects switching while session is actively working.
    s.status = 'working';
    const busyRes = await fetch(`${base}/api/session/%251/model`, {
      method: 'POST', headers, body: JSON.stringify({ effort: 'low' }),
    });
    assert.equal(busyRes.status, 409);

    // Rename both tmux session (including UTF-8 Chinese/English) and inner agy conversation (/rename),
    // while automatically updating registered GPU leases!
    s.status = 'idle';
    await fetch(`${base}/api/gpu/register`, {
      method: 'POST', headers, body: JSON.stringify({ cluster: 'local', gpus: '0', session: 'work', task: 'v3 train' }),
    });
    const rnRes = await (await fetch(`${base}/api/session/%251/rename`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tmuxName: 'vision-手部融合', sessionTitle: 'Hand Fusion v3 Reconstruction' }),
    })).json();
    assert.equal(rnRes.ok, true);
    assert.equal(rnRes.name, 'vision-手部融合');
    assert.equal(rnRes.title, 'Hand Fusion v3 Reconstruction');
    assert.deepEqual(h.tmux.renamed.at(-1), ['work', 'vision-手部融合']);
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '/rename Hand Fusion v3 Reconstruction']);

    const stAfter = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(stAfter.gpu.leases[0].session, 'vision-手部融合');
  } finally {
    await web.close();
  }
});

test('agy session stays RUNNING without READY flip-flop across long thinking/tool steps until turn_end or STOP', async () => {
  const { Registry } = await import('../src/registry.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-no-flip-'));
  const trFile = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(trFile, '');
  const append = (row) => fs.appendFileSync(trFile, `${JSON.stringify(row)}\n`);

  let dbOpen = false;
  let screen = '? for shortcuts                                                    Gemini 4 Carbon · high';
  const tmux = {
    listPanes: async () => [{ sessionName: 'agy-1', windowIndex: 0, windowName: 'agy', paneIndex: 0, paneId: '%1', panePid: 200, command: 'agy', cwd: '/tmp', title: '', tty: '/dev/pts/1', clients: 0, activityAt: 1000, inMode: false, single: true }],
    lastClientActivity: async () => 0,
    capture: async () => screen,
    sendKeys: async () => {},
  };
  const reg = new Registry({
    tmux,
    probe: {
      snapshot: async () => ({ procs: new Map(), children: new Map() }),
      findAgent: async () => ({ kind: 'agy', pid: 201 }),
      readClaudeMeta: () => null,
      locateTranscript: async () => trFile,
      hasAgyActiveDb: async () => dbOpen,
    },
  });

  await reg.poll();
  const s = reg.sessions.get('%1');
  assert.equal(s.status, 'idle');

  // User submits a prompt and agy opens its conversation DB while thinking for 60s (even if screen briefly redraws without spinner!).
  dbOpen = true;
  append({ type: 'USER_INPUT', content: '<USER_REQUEST>\n深思考60秒并调工具\n</USER_REQUEST>' });
  await reg.poll();
  assert.equal(s.status, 'working');

  // Simulate 5 polls where screen has no spinner (e.g. redraw / tool execution / tall input box): must NOT drop to idle!
  for (let i = 0; i < 5; i++) {
    await reg.poll();
    assert.equal(s.status, 'working');
  }

  // Turn finishes: DB closes and final PLANNER_RESPONSE (no tools) arrives -> settles cleanly to idle after debounce.
  dbOpen = false;
  append({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '已完成分析。' });
  await reg.poll();
  await reg.poll();
  assert.equal(s.status, 'idle');
});

test('WebMUX candidate message queue lines up sent prompts, supports reorder/edit/flush/pause, and dequeues upon entering transcript', async () => {
  const vm = await import('node:vm');
  const html = fs.readFileSync(path.resolve('src/web/ui.html'), 'utf8');

  // Verify boot, tab glider, kill choreography, and candidate queue DOM + valid modular JS asset syntax.
  for (const id of ['prtsBoot', 'killDialog', 'killFxOverlay', 'queueTray', 'queueList', 'queueFlushBtn', 'queueResumeBtn']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in ui.html`);
  }
  for (const file of ['markdown.js', 'wallpaper.js', 'app.js']) {
    const src = fs.readFileSync(path.resolve('src/web/assets', file), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: file }), `${file} must be syntactically valid`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-queue-'));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n初始任务\n</USER_REQUEST>' }),
  ].join('\n') + '\n');

  const s = session({ kind: 'agy', status: 'working', model: 'Gemini 4 Carbon · high', transcript });
  const h = harness({ sessions: [s] });
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'tok' };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

  try {
    // 0. Modular static assets are served cleanly while traversal paths are rejected.
    const cssRes = await fetch(`${base}/assets/app.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    const appRes = await fetch(`${base}/assets/app.js`);
    assert.equal(appRes.status, 200);
    assert.match(appRes.headers.get('content-type') || '', /javascript/);
    const travRes = await fetch(`${base}/assets/../web.mjs`, { headers });
    assert.equal(travRes.status, 404);

    // 1. Sending 3 candidate messages while working queues them in FIFO order without touching tmux yet.
    const r1 = await (await fetch(`${base}/api/session/%251/send`, { method: 'POST', headers, body: JSON.stringify({ text: '候选一' }) })).json();
    const r2 = await (await fetch(`${base}/api/session/%251/send`, { method: 'POST', headers, body: JSON.stringify({ text: '候选二（写错了）' }) })).json();
    const r3 = await (await fetch(`${base}/api/session/%251/send`, { method: 'POST', headers, body: JSON.stringify({ text: '候选三' }) })).json();
    assert.equal(r1.queued, true);
    assert.equal(r3.pendingQueue.length, 3);
    assert.deepEqual(r3.pendingQueue.map((x) => [x.rank, x.text, x.state]), [
      [1, '候选一', 'queued'],
      [2, '候选二（写错了）', 'queued'],
      [3, '候选三', 'queued'],
    ]);
    assert.equal(h.tmux.sent.length, 0);

    // 2. Move '候选三' up and remove '候选二（写错了）' (retract/edit).
    const mv = await (await fetch(`${base}/api/session/%251/queue`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'move', id: r3.item.id, dir: 'up' }),
    })).json();
    assert.deepEqual(mv.pendingQueue.map((x) => x.text), ['候选一', '候选三', '候选二（写错了）']);

    const rm = await (await fetch(`${base}/api/session/%251/queue`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'remove', id: r2.item.id }),
    })).json();
    assert.equal(rm.removed.text, '候选二（写错了）');
    assert.deepEqual(rm.pendingQueue.map((x) => x.text), ['候选一', '候选三']);

    // 3. Emergency STOP pauses queued auto-dispatch so follow-ups don't fire accidentally; RESUME dispatches #1 when idle.
    await fetch(`${base}/api/session/%251/stop`, { method: 'POST', headers });
    s.status = 'idle';
    h.router.registry.emit('status', s, 'working');
    assert.equal(h.tmux.sent.length, 0); // paused by STOP!

    const resResume = await (await fetch(`${base}/api/session/%251/queue`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'resume' }),
    })).json();
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '候选一']);
    assert.deepEqual(resResume.pendingQueue.map((x) => [x.text, x.state]), [
      ['候选一', 'injected'],
      ['候选三', 'queued'],
    ]);

    // 4. Until '候选一' enters transcript, it remains visible as 'injected'; once written to transcript, /turns dequeues it!
    const beforeEnter = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.equal(beforeEnter.pendingQueue.length, 2);

    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n候选一\n</USER_REQUEST>' })}\n`);
    const afterEnter = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.deepEqual(afterEnter.pendingQueue.map((x) => [x.text, x.state]), [['候选三', 'queued']]);
    assert.equal(afterEnter.turns.at(-1).prompt, '候选一');

    // 5. Explicit flush ('INJECT ↗') injects '候选三' immediately even while working, and duplicate '继续' dequeues 1-by-1.
    await fetch(`${base}/api/session/%251/queue`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'flush', id: r3.item.id }),
    });
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '候选三']);

    const dup1 = await (await fetch(`${base}/api/session/%251/send`, { method: 'POST', headers, body: JSON.stringify({ text: '继续', immediate: true }) })).json();
    const dup2 = await (await fetch(`${base}/api/session/%251/send`, { method: 'POST', headers, body: JSON.stringify({ text: '继续', immediate: true }) })).json();
    assert.ok(dup1.injected && dup2.injected);

    fs.appendFileSync(transcript, [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n候选三\n</USER_REQUEST>\n<USER_REQUEST>\n继续\n</USER_REQUEST>' }),
    ].join('\n') + '\n');
    const midDup = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    // '候选三' and the FIRST '继续' entered transcript; the SECOND '继续' must remain in queue!
    assert.deepEqual(midDup.pendingQueue.map((x) => x.text), ['继续']);

    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' })}\n`);
    const endDup = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.deepEqual(endDup.pendingQueue, []);

    // 6. Resilient reconciliation: 1-char IME/paste difference (77 sent vs 76 recorded) and zero-width chars
    //    still dequeue cleanly, and slash commands / turn_end never remain stuck under the chat stream!
    s.status = 'idle';
    const sent77 = '为什么你洗完数据之后不能直接用 mimic 来做 而是要 DAGGER 你可以后台同时帮我跑一组 mimic 版本的吗？本机应该有很多 codebase\u200b';
    const sentRes = await (await fetch(`${base}/api/session/%251/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: sent77 }),
    })).json();
    assert.equal(sentRes.injected, true);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n为什么你洗完数据之后不能直接用 mimic 来做 而是要 DAGGER 你可以后台同时帮我跑一组 mimic 版本的吗？本机应该有很多 codebase\n</USER_REQUEST>',
    })}\n`);
    const afterFuzzy = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.deepEqual(afterFuzzy.pendingQueue, []);

    // Also test a 1-char dropped/altered prompt (no zero-width, actual character diff in middle)
    s.status = 'idle';
    const alteredSend = await (await fetch(`${base}/api/session/%251/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: '为什么你洗完数据之后不能直接用 mimic 来做 而是要 DAGGER 你可以后台同时帮我跑一组 mimic 版本的吗？本机应该有很多 codebase?' }),
    })).json();
    assert.equal(alteredSend.injected, true);
    fs.appendFileSync(transcript, `${JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n为什么你洗完数据之后不能直接用 mimic 来做 而是要 DAGGER 你可以后台同时帮我跑一组 mimic 版本的吗？本机应该有很多 codebase\n</USER_REQUEST>',
    })}\n`);
    const afterAltered = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.deepEqual(afterAltered.pendingQueue, []);

    // Slash command (writes no USER_INPUT line) clears immediately on turn_end after 800ms!
    s.status = 'idle';
    const slashRes = await (await fetch(`${base}/api/session/%251/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: '/compact' }),
    })).json();
    assert.equal(slashRes.injected, true);
    await new Promise((r) => setTimeout(r, 850));
    s.status = 'idle';
    h.router.registry.emit('turn_end', s, { startedAt: Date.now() - 1000, endedAt: Date.now(), texts: [], tools: 0 });
    const afterSlash = await (await fetch(`${base}/api/session/%251/turns`, { headers })).json();
    assert.deepEqual(afterSlash.pendingQueue, []);

    // 7. Weekly quota telemetry endpoint & default collapsed Async panel check.
    const { parseAgyQuotaPayload, QuotaMonitor } = await import('../src/web/quota.mjs');
    const parsedQ = parseAgyQuotaPayload({
      email: 'dev@example.com',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.7845, reset_time: '2026-12-03T07:03:38Z', reset_in_seconds: 253172 },
        'gemini-5h': { remaining_fraction: 0.956, reset_time: '2026-11-30T12:31:32Z', reset_in_seconds: 13646 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      },
    });
    assert.equal(parsedQ.geminiWeekly.remainingPct, 78.5);
    assert.equal(parsedQ.gemini5h.remainingPct, 95.6);
    assert.equal(parsedQ.thirdPartyWeekly.remainingPct, 100);
    assert.equal(parsedQ.thirdPartyWeekly.resetTime, '');

    const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-'));
    fs.writeFileSync(path.join(qDir, 'agy-quota.json'), JSON.stringify({
      email: 'dev@example.com',
      quota: { 'gemini-weekly': { remaining_fraction: 0.642, reset_time: '2026-12-05T00:00:00Z', reset_in_seconds: 1000 } },
    }));
    const qMon = new QuotaMonitor({ stateDir: qDir, autoProbe: false });
    assert.equal(qMon.snapshot().geminiWeekly.remainingPct, 64.2);
    qMon.close();
    fs.rmSync(qDir, { recursive: true, force: true });

    const appJsSrc = fs.readFileSync(path.resolve('src/web/assets/app.js'), 'utf8');
    const uiHtmlSrc = fs.readFileSync(path.resolve('src/web/ui.html'), 'utf8');
    assert.match(appJsSrc, /cornerCollapsed:\s*true/);
    assert.match(uiHtmlSrc, /id="cornerBg" class="corner-bg collapsed"/);
    assert.match(uiHtmlSrc, /id="quotaPill"/);
    assert.match(uiHtmlSrc, /id="fileModal"/);

    // 8. Local file preview, Range streaming, secret blocking, Tailscale/localhost opener & loopback proxy.
    const fDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-files-'));
    const mdFile = path.join(fDir, 'report.md');
    fs.writeFileSync(mdFile, '# Title\nLine two\nLine three\n');
    const binFile = path.join(fDir, 'demo.mp4');
    fs.writeFileSync(binFile, Buffer.from('0123456789abcdefghij'));

    const metaRes = await (await fetch(`${base}/api/file-meta?path=${encodeURIComponent(`file://${mdFile}#L2-L3`)}`, { headers })).json();
    assert.equal(metaRes.kind, 'markdown');
    assert.equal(metaRes.lineStart, 2);
    assert.equal(metaRes.lineEnd, 3);
    assert.match(metaRes.text, /Line two/);

    const dirRes = await (await fetch(`${base}/api/file-meta?path=${encodeURIComponent(fDir)}`, { headers })).json();
    assert.equal(dirRes.kind, 'dir');
    assert.ok(dirRes.entries.some((e) => e.name === 'report.md'));

    const rangeRes = await fetch(`${base}/api/file?path=${encodeURIComponent(binFile)}`, {
      headers: { ...headers, Range: 'bytes=4-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 4-9/20');
    assert.equal(await rangeRes.text(), '456789');

    const secretRes = await fetch(`${base}/api/file?path=${encodeURIComponent('/etc/shadow')}`, { headers });
    assert.equal(secretRes.status, 403);

    // Loopback proxy + Tailscale smart open-local routing:
    const http = await import('node:http');
    const targetSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>App</title></head><body><script src="/static/a.js"></script>OK:' + req.url + '</body></html>');
    });
    await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
    const targetPort = targetSrv.address().port;
    try {
      const proxied = await fetch(`${base}/proxy/${targetPort}/hello?x=1`, { headers });
      assert.equal(proxied.status, 200);
      const proxHtml = await proxied.text();
      assert.match(proxHtml, new RegExp(`<base href="/proxy/${targetPort}/">`));
      assert.match(proxHtml, new RegExp(`src="/proxy/${targetPort}/static/a\\.js"`));
      assert.match(proxHtml, /OK:\/hello\?x=1/);

      const { resolveOpenLocalTarget } = await import('../src/web/files.mjs');
      // Over Tailscale HTTP when port is bound publicly -> direct Tailscale IP:port!
      const tsDirect = await resolveOpenLocalTarget(
        { headers: { host: '100.64.0.6:18790' }, socket: {} },
        `http://127.0.0.1:${targetPort}/vis?a=1#top`,
        { selfPort: 18790, probeTcp: async () => true },
      );
      assert.equal(tsDirect.location, `http://100.64.0.6:${targetPort}/vis?a=1#top`);
      // Over Tailscale HTTP when port is loopback-only -> built-in /proxy/<port>/!
      const tsProxy = await resolveOpenLocalTarget(
        { headers: { host: '100.64.0.6:18790' }, socket: {} },
        `http://localhost:${targetPort}/vis`,
        { selfPort: 18790, probeTcp: async () => false },
      );
      assert.equal(tsProxy.location, `/proxy/${targetPort}/vis`);
      // Over HTTPS tunnel -> always /proxy/<port>/ to avoid mixed-content block!
      const httpsProxy = await resolveOpenLocalTarget(
        { headers: { host: 'fmux.example.com', 'x-forwarded-proto': 'https' }, socket: {} },
        `http://127.0.0.1:${targetPort}/tb`,
        { selfPort: 18790, probeTcp: async () => true },
      );
      assert.equal(httpsProxy.location, `/proxy/${targetPort}/tb`);
    } finally {
      await new Promise((r) => targetSrv.close(r));
      fs.rmSync(fDir, { recursive: true, force: true });
    }
  } finally {
    await web.close();
  }
});

test('GET /api/history supports per-agent filtering, pagination, search, and preserves legacy mode', async () => {
  const conversations = [
    { agent: 'agy', id: '11111111-1111-1111-1111-111111111111', title: 'Hand Fusion Pipeline', cwd: '/home/ubuntu/hand_fusion', updatedAt: 5000, lastPrompt: 'fix kalman', steps: 42 },
    { agent: 'agy', id: '22222222-2222-2222-2222-222222222222', title: 'WebMUX Cleanup', cwd: '/home/ubuntu/fmux', updatedAt: 4000, lastPrompt: 'deploy modal', steps: 18 },
    { agent: 'agy', id: '33333333-3333-3333-3333-333333333333', title: 'GPU Audit', cwd: '/home/ubuntu', updatedAt: 3000, lastPrompt: 'check 5090', steps: 9 },
    { agent: 'codex', id: '44444444-4444-4444-4444-444444444444', title: 'Codex Refactor', cwd: '/home/ubuntu/fmux', updatedAt: 4500, lastPrompt: '' },
    { agent: 'dsh', id: 'session-55555555-5555-5555-5555-555555555555', title: '火山引擎密钥排查', cwd: '/home/ubuntu', updatedAt: 3500, lastPrompt: '排查 AK/SK', steps: 3 },
  ];
  const h = harness({ sessions: [] });
  h.router.history = {
    recentConversations: () => conversations,
  };
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'hist-tok' };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer hist-tok' };
  try {
    // Legacy call without params
    const legacy = await (await fetch(`${base}/api/history`, { headers })).json();
    assert.equal(legacy.conversations.length, 5);

    // Per-agent + pagination
    const page1 = await (await fetch(`${base}/api/history?agent=agy&limit=2&offset=0`, { headers })).json();
    assert.equal(page1.agent, 'agy');
    assert.equal(page1.total, 3);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.conversations.length, 2);
    assert.equal(page1.conversations[0].title, 'Hand Fusion Pipeline');

    const page2 = await (await fetch(`${base}/api/history?agent=agy&limit=2&offset=2`, { headers })).json();
    assert.equal(page2.hasMore, false);
    assert.equal(page2.conversations.length, 1);
    assert.equal(page2.conversations[0].title, 'GPU Audit');

    // Search query across title / lastPrompt / cwd
    const searched = await (await fetch(`${base}/api/history?agent=agy&q=kalman`, { headers })).json();
    assert.equal(searched.total, 1);
    assert.equal(searched.conversations[0].id, '11111111-1111-1111-1111-111111111111');

    // DSH agent filter
    const dshRes = await (await fetch(`${base}/api/history?agent=dsh&limit=10`, { headers })).json();
    assert.equal(dshRes.total, 1);
    assert.equal(dshRes.conversations[0].agent, 'dsh');
  } finally {
    await web.close();
  }
});

test('listConversations & lookupConversation merge AGY metadata cache and parse DSH zstd sessions', async () => {
  const zlib = await import('node:zlib');
  const { listConversations, lookupConversation } = await import('../src/history.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-hist-'));
  const workDir = path.join(tmp, 'proj');
  const agyHome = path.join(tmp, 'agy-home');
  const dshHome = path.join(tmp, 'dsh-home');
  const prevAgy = process.env.AGY_HOME;
  const prevDsh = process.env.DSH_HOME;
  try {
    fs.mkdirSync(workDir, { recursive: true });
    // AGY fixture: metadata cache with rich Title + internal entry to skip + transcript
    const agyId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const internalId = 'bbbbbbbb-1111-2222-3333-444444444444';
    fs.mkdirSync(path.join(agyHome, 'cache'), { recursive: true });
    fs.mkdirSync(path.join(agyHome, 'brain', agyId, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(agyHome, 'brain', agyId, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n');
    fs.mkdirSync(path.join(agyHome, 'brain', internalId, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(agyHome, 'brain', internalId, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(path.join(agyHome, 'cache', 'conversation_metadata.json'), JSON.stringify({
      conversations: {
        [agyId]: {
          is_internal: false,
          last_modified_time: '2026-11-30T10:00:00Z',
          summary: {
            ID: agyId,
            Title: 'Official AGY Summary Title',
            Preview: '帮我检查一下训练曲线',
            NumSteps: 88,
            UpdatedAt: '2026-11-30T10:00:00Z',
            WorkspaceURIs: [`file://${workDir}`],
          },
        },
        [internalId]: {
          is_internal: true,
          summary: { ID: internalId, Title: 'Hidden Internal', NumSteps: 5, WorkspaceURIs: [`file://${workDir}`] },
        },
      },
    }));

    // DSH fixture: zstd-compressed session.v4.jsonl.zstd with session/title and user/message
    const dshId = 'session-cccccccc-1111-2222-3333-444444444444';
    const dshSessDir = path.join(dshHome, 'sessions', '--tmp-proj--', dshId);
    fs.mkdirSync(dshSessDir, { recursive: true });
    const dshJsonl = [
      JSON.stringify({ type: 'session', version: 4, id: dshId, cwd: workDir }),
      JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查显存泄漏问题' }] } }),
      JSON.stringify({ type: 'session/title', data: { title: '显存泄漏深度排查' } }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dshSessDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(dshJsonl)));

    process.env.AGY_HOME = agyHome;
    process.env.DSH_HOME = dshHome;

    const agyRes = listConversations({ agent: 'agy', limit: 20 });
    assert.equal(agyRes.total, 1);
    assert.equal(agyRes.conversations[0].id, agyId);
    assert.equal(agyRes.conversations[0].title, 'Official AGY Summary Title');
    assert.equal(agyRes.conversations[0].steps, 88);
    assert.equal(agyRes.conversations[0].cwd, workDir);

    const dshRes = listConversations({ agent: 'dsh', limit: 20 });
    assert.equal(dshRes.total, 1);
    assert.equal(dshRes.conversations[0].id, dshId);
    assert.equal(dshRes.conversations[0].title, '显存泄漏深度排查');
    assert.equal(dshRes.conversations[0].lastPrompt, '排查显存泄漏问题');
    assert.equal(dshRes.conversations[0].steps, 1);

    // Lookup by prefixed session- ID works
    const found = lookupConversation(dshId, { agent: 'dsh' });
    assert.equal(found.match?.id, dshId);
    assert.equal(found.match?.agent, 'dsh');
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_HOME; else process.env.AGY_HOME = prevAgy;
    if (prevDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDsh;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/session/:key/answer drives AGY ask_question single-select, write-in, multi-select, and ESC', async () => {
  const askScreen = [
    'Question 1/1: 选择运行模式？',
    '',
    '> 1. (Recommended) 快速评测',
    '  2. 全量训练',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · enter Select · esc Skip',
  ].join('\n');
  const s = session({ kind: 'agy', status: 'blocked', dialog: null });
  const h = harness({ sessions: [s] });
  h.tmux.screens.set('%1', askScreen);
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'ans-tok' };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer ans-tok', 'Content-Type': 'application/json' };
  try {
    // 1. Single-select option index 1 -> ['down', 'enter']
    const r1 = await (await fetch(`${base}/api/session/%251/answer`, {
      method: 'POST', headers, body: JSON.stringify({ index: 1, expectedLabel: '全量训练' }),
    })).json();
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.keys, ['down', 'enter']);
    assert.deepEqual(h.tmux.keys.at(-1), ['%1', ['down', 'enter']]);

    // 2. Write-in custom text -> navigates to Write-in... (index 2) + sends text
    const r2 = await (await fetch(`${base}/api/session/%251/answer`, {
      method: 'POST', headers, body: JSON.stringify({ index: 2, text: '先跑 5 个样本' }),
    })).json();
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.keys, ['down', 'down', 'enter']);
    assert.deepEqual(h.tmux.sent.at(-1), ['%1', '先跑 5 个样本']);

    // 3. Multi-select checkboxes
    h.tmux.screens.set('%1', [
      'Question 1/1: 选模块',
      '> 1. [x] A',
      '  2. [ ] B',
      '  3. [ ] C',
      '  ↑/↓ Navigate · space Toggle · enter Submit',
    ].join('\n'));
    const r3 = await (await fetch(`${base}/api/session/%251/answer`, {
      method: 'POST', headers, body: JSON.stringify({ indices: [0, 2] }),
    })).json();
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.keys, ['down', 'down', 'space', 'enter']);

    // 4. ESC skip
    const r4 = await (await fetch(`${base}/api/session/%251/answer`, {
      method: 'POST', headers, body: JSON.stringify({ key: 'esc' }),
    })).json();
    assert.equal(r4.ok, true);
    assert.deepEqual(r4.keys, ['esc']);
  } finally {
    await web.close();
  }
});

test('Voice API exposes status, cleans Markdown for TTS, and runs SenseVoice ASR + MeloTTS round-trip when models exist', async () => {
  const { cleanTextForTts, isWav16kMonoPcm16 } = await import('../src/web/voice.mjs');
  const cleaned = cleanTextForTts('### 总结\n\n已修复 [app.js](file:///a/b.js)。\n```js\nconsole.log(1);\n```\n详情见 https://example.com/x');
  assert.match(cleaned, /总结/);
  assert.match(cleaned, /app\.js/);
  assert.match(cleaned, /代码段已略过/);
  assert.ok(!cleaned.includes('console.log'));
  assert.equal(isWav16kMonoPcm16(Buffer.from('not wav')), false);

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-voice-state-'));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = tmpState;
  h.cfg.web = {
    enabled: true, host: '127.0.0.1', port: 0, token: 'voice-tok',
    voiceDir: path.join(os.homedir(), '.local', 'state', 'fmux', 'voice'),
  };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer voice-tok' };
  try {
    const st = await (await fetch(`${base}/api/voice/status`, { headers })).json();
    assert.equal(st.asr.engine, 'sensevoice-int8');
    assert.ok(['deepseek-tts', 'melo-tts-zh_en'].includes(st.tts.engine));
    assert.deepEqual(st.tts.voices, ['stella']);
    assert.equal(st.tts.defaultVoice, 'stella');

    // Static voice.js asset serves cleanly
    const assetRes = await fetch(`${base}/assets/voice.js`, { headers });
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /PRTSVoice/);

    if (st.tts.ready && st.asr.ready) {
      const ttsRes = await fetch(`${base}/api/voice/tts`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '系统运行正常，测试语音合成与识别。', speed: 1.05 }),
      });
      assert.equal(ttsRes.status, 200);
      assert.equal(ttsRes.headers.get('content-type'), 'audio/wav');
      const wavBuf = Buffer.from(await ttsRes.arrayBuffer());
      assert.ok(wavBuf.byteLength > 2000);
      assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');

      const asrRes = await fetch(`${base}/api/voice/asr?lang=zh`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'audio/wav' },
        body: wavBuf,
      });
      assert.equal(asrRes.status, 200);
      const asrData = await asrRes.json();
      assert.equal(asrData.ok, true);
      assert.equal(asrData.engine, 'sensevoice-int8');
      assert.ok(asrData.text.length >= 4);

      // Streaming raw PCM16 TTS (chat-demo readAloud.ts protocol)
      const pcmRes = await fetch(`${base}/api/voice/tts`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '第一句测试。第二句测试。', speed: 1.1, format: 'pcm', stream: true }),
      });
      assert.equal(pcmRes.status, 200);
      assert.equal(pcmRes.headers.get('x-voice-format'), 'pcm_s16le');
      const pcmBytes = (await pcmRes.arrayBuffer()).byteLength;
      assert.ok(pcmBytes > 4000);
    }

    // File / image attachment upload endpoint (zero SHA256)
    const upRes = await fetch(`${base}/api/upload?name=shot.png`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'image/png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    });
    assert.equal(upRes.status, 200);
    const upData = await upRes.json();
    assert.equal(upData.ok, true);
    assert.match(upData.path, /uploads\/.*shot\.png$/);
    assert.equal(fs.existsSync(upData.path), true);
    fs.rmSync(upData.path, { force: true });
  } finally {
    await web.close();
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Web server provisions local Root CA + SAN cert and serves dual HTTPS listener & /ca.crt', async () => {
  const https = await import('node:https');
  const tmpTls = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-tls-'));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = tmpTls;
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, httpsPort: 0, https: true, token: 'tls-tok' };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  try {
    assert.ok(web.httpsPort > 0);
    // Public /ca.crt download works without auth
    const caRes = await fetch(`http://127.0.0.1:${web.port}/ca.crt`);
    assert.equal(caRes.status, 200);
    const caPem = await caRes.text();
    assert.match(caPem, /BEGIN CERTIFICATE/);

    // HTTPS endpoint validates cleanly against the generated Root CA!
    const statusJson = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: '127.0.0.1',
        port: web.httpsPort,
        path: '/api/voice/status',
        method: 'GET',
        ca: caPem,
        headers: { Authorization: 'Bearer tls-tok' },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(statusJson.status, 200);
    assert.equal(statusJson.body.httpsPort, web.httpsPort);
  } finally {
    await web.close();
    fs.rmSync(tmpTls, { recursive: true, force: true });
  }
});

test('POST /api/session/:key/btw forks a real harness branch session (agy SQLite clone, claude --fork-session, codex fork) without touching parent', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { buildBranchLaunch } = await import('../src/web/btw.mjs');
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-btw-agy-'));
  const parentConvId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const convDir = path.join(tmpAgy, 'conversations');
  const logsDir = path.join(tmpAgy, 'brain', parentConvId, '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const parentDbPath = path.join(convDir, `${parentConvId}.db`);
  const db = new DatabaseSync(parentDbPath);
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run('11111111-1111-1111-1111-111111111111', parentConvId);
  db.prepare('INSERT INTO steps VALUES (0, 1), (1, 2)').run();
  db.close();
  const parentTranscript = path.join(logsDir, 'transcript_full.jsonl');
  fs.writeFileSync(parentTranscript, '');

  const parentSess = session({
    key: '%1', name: 'main_agent', tmuxSession: 'main_agent', kind: 'agy',
    cwd: '/tmp', transcript: parentTranscript, unitId: 1,
  });
  const h = harness({ sessions: [parentSess] });
  const launched = [];
  const delivered = [];
  let killedBranch = '';
  h.router.tmux.newSession = async (opts) => {
    launched.push(opts);
    const br = session({ key: `%${launched.length + 10}`, name: opts.name, tmuxSession: opts.name, kind: 'agy', cwd: opts.cwd, status: 'idle' });
    h.router.registry.sessions.set(br.key, br);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    killedBranch = name;
    if (key) h.router.registry.sessions.delete(key);
  };
  h.router.deliver = async (s, text) => { delivered.push({ key: s.key, text }); return true; };
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'btw-tok', agyHome: tmpAgy };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer btw-tok', 'Content-Type': 'application/json' };
  try {
    // 1) UI HTML exposes top header collapse controls and BTW branch split pane.
    const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer btw-tok' } })).text();
    assert.match(html, /id="headerToggleBtn"/);
    assert.match(html, /class="top-chrome"/);
    assert.match(html, /id="btwToggleBtn"/);
    assert.match(html, /id="wsSplit"/);
    assert.match(html, /id="btwPane"/);
    assert.match(html, /id="btwPromoteBtn"/);

    // 2) Sending a BTW question auto-forks an agy SQLite branch DB and launches `agy ... -r <branchUuid> -i '...'`.
    const send1 = await (await fetch(`${base}/api/session/${encodeURIComponent(parentSess.key)}/btw`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'send', text: '检查一下 retry 逻辑在哪' }),
    })).json();
    assert.equal(send1.ok, true);
    assert.equal(send1.forkedNow, true);
    assert.equal(send1.meta.forked, true);
    assert.ok(send1.meta.branchConvId && send1.meta.branchConvId !== parentConvId);
    assert.equal(launched.length, 1);
    assert.match(launched[0].command, new RegExp(`agy .* -r ${send1.meta.branchConvId} -i '检查一下 retry 逻辑在哪'`));
    assert.equal(delivered.length, 0, 'parent session must never be touched');

    // Verify cloned SQLite DB has copied steps and rewritten cascade_id without mutating parent DB.
    const clonedDb = new DatabaseSync(path.join(convDir, `${send1.meta.branchConvId}.db`), { readOnly: true });
    const metaRow = clonedDb.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').get();
    const stepCount = clonedDb.prepare('SELECT count(*) AS c FROM steps').get().c;
    clonedDb.close();
    assert.equal(metaRow.cascade_id, send1.meta.branchConvId);
    assert.notEqual(metaRow.trajectory_id, '11111111-1111-1111-1111-111111111111');
    assert.equal(stepCount, 2);

    // 3) Snapshot keeps branch visible as a regular session (unitId=2, isBtwBranch=true, btwParentName) and links parent.btwBranchKey.
    const snap1 = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer btw-tok' } })).json();
    const pSnap = snap1.sessions.find((x) => x.key === parentSess.key);
    const bSnap = snap1.sessions.find((x) => x.key === send1.branch.key);
    assert.equal(pSnap.btwBranchKey, send1.branch.key);
    assert.equal(pSnap.unitId, 1);
    assert.equal(bSnap.isBtwBranch, true);
    assert.equal(bSnap.btwParentName, 'main_agent');
    assert.equal(bSnap.unitId, 2);

    // 4) Follow-up BTW message delivers ONLY to the branch session, never the parent.
    const send2 = await (await fetch(`${base}/api/session/${encodeURIComponent(parentSess.key)}/btw`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'send', text: '再看下超时配置' }),
    })).json();
    assert.equal(send2.ok, true);
    assert.deepEqual(delivered, [{ key: send1.branch.key, text: '再看下超时配置' }]);

    // 5) Promote turns the branch into a visible top-level session; close/kill cleans up a fresh fork.
    const prom = await (await fetch(`${base}/api/session/${encodeURIComponent(parentSess.key)}/btw`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'promote' }),
    })).json();
    assert.equal(prom.ok, true);
    const snap2 = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer btw-tok' } })).json();
    assert.equal(snap2.sessions.find((x) => x.key === send1.branch.key).isBtwBranch, false);
    assert.equal(snap2.sessions.find((x) => x.key === send1.branch.key).unitId, 2);

    // Fork a fresh branch and close it — verifies throwaway agy branch DB is cleaned up without touching parent DB
    const reforked = await (await fetch(`${base}/api/session/${encodeURIComponent(parentSess.key)}/btw`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'fork' }),
    })).json();
    const reforkDbPath = path.join(convDir, `${reforked.meta.branchConvId}.db`);
    assert.equal(fs.existsSync(reforkDbPath), true);
    const closed = await (await fetch(`${base}/api/session/${encodeURIComponent(parentSess.key)}/btw`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'close' }),
    })).json();
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    assert.ok(killedBranch.startsWith('btw-'));
    assert.equal(fs.existsSync(reforkDbPath), false, 'killed throwaway branch DB should be cleaned up');
    assert.equal(fs.existsSync(parentDbPath), true, 'parent DB must remain intact');

    // 6) Verify native fork commands for claude and codex harnesses.
    const claudeLaunch = await buildBranchLaunch(
      { kind: 'claude', name: 'c1', conversationId: '11111111-aaaa-bbbb-cccc-000000000001' },
      h.cfg,
      { prompt: 'check api' },
    );
    assert.equal(claudeLaunch.forked, true);
    assert.match(claudeLaunch.command, /--resume 11111111-aaaa-bbbb-cccc-000000000001 --fork-session 'check api'/);

    const codexLaunch = await buildBranchLaunch(
      { kind: 'codex', name: 'x1', transcript: '/tmp/rollout-2026-12-01-22222222-aaaa-bbbb-cccc-000000000002.jsonl' },
      h.cfg,
      { prompt: 'inspect logs' },
    );
    assert.equal(codexLaunch.forked, true);
    assert.match(codexLaunch.command, /codex fork .* 22222222-aaaa-bbbb-cccc-000000000002 'inspect logs'/);
  } finally {
    await web.close();
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test('POST /api/session/:key/hide hides sessions without killing tmux, compacts visible unitIds, and supports unhide / unhide-all', async () => {
  const s1 = session({ key: '%1', name: 'alpha', tmuxSession: 'alpha', kind: 'agy', unitId: 1 });
  const s2 = session({ key: '%2', name: 'daemon', tmuxSession: 'daemon', kind: 'shell', unitId: 2 });
  const s3 = session({ key: '%3', name: 'beta', tmuxSession: 'beta', kind: 'codex', unitId: 3 });
  const h = harness({ sessions: [s1, s2, s3] });
  let killed = false;
  h.router.tmux.killSession = async () => { killed = true; };
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'hide-tok' };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer hide-tok', 'Content-Type': 'application/json' };
  try {
    // UI exposes hide controls and hidden tray
    const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer hide-tok' } })).text();
    assert.match(html, /id="hideBtn"/);
    assert.match(html, /id="hiddenBar"/);
    assert.match(html, /id="hiddenPopover"/);

    // Hide middle session 'daemon' without killing tmux
    const rHide = await (await fetch(`${base}/api/session/${encodeURIComponent(s2.key)}/hide`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hidden: true }),
    })).json();
    assert.equal(rHide.ok, true);
    assert.equal(rHide.hidden, true);
    assert.equal(killed, false);

    // Snapshot marks daemon hidden=true (unitId=0) and compacts visible sessions alpha=1, beta=2
    const st1 = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer hide-tok' } })).json();
    assert.deepEqual(
      st1.sessions.map((x) => [x.name, Boolean(x.hidden), x.unitId]),
      [['alpha', false, 1], ['daemon', true, 0], ['beta', false, 2]],
    );

    // Unhide restores all 3 visible sessions in order (1, 2, 3)
    const rShowAll = await (await fetch(`${base}/api/sessions/unhide`, { method: 'POST', headers })).json();
    assert.equal(rShowAll.ok, true);
    const st2 = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer hide-tok' } })).json();
    assert.deepEqual(
      st2.sessions.map((x) => [x.name, Boolean(x.hidden), x.unitId]),
      [['alpha', false, 1], ['daemon', false, 2], ['beta', false, 3]],
    );
  } finally {
    await web.close();
  }
});

test('READY / ASYNC / RUNNING classification handles open agy DB after turn_end, footer taskCount, and reply text containing 执行中', async () => {
  const { parseAgyStatusBar } = await import('../src/agy.mjs');
  const { looksWorking } = await import('../src/screen.mjs');
  const { Registry } = await import('../src/registry.mjs');

  assert.deepEqual(
    parseAgyStatusBar('>\n────\n? for shortcuts                                 Gemini 4 Neon · high · 1 task(s) · /tasks'),
    { family: 'Gemini 4 Neon', effort: 'high', display: 'Gemini 4 Neon · high', state: 'ready', taskCount: 1 },
  );
  assert.deepEqual(
    parseAgyStatusBar('esc to cancel                                   Gemini 4 Neon · high'),
    { family: 'Gemini 4 Neon', effort: 'high', display: 'Gemini 4 Neon · high', state: 'working', taskCount: 0 },
  );
  // Finished reply body mentioning "执行中" must NOT falsely report looksWorking=true!
  assert.equal(
    looksWorking('任务目前仍在后台执行中，稍后汇报。\n\n────\n>\n────\n? for shortcuts    Gemini 4 Neon · high'),
    false,
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-state-split-'));
  const trFile = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(trFile, '');
  const append = (row) => fs.appendFileSync(trFile, `${JSON.stringify(row)}\n`);

  // Simulate S0 / btw-S0: DB FD remains open AFTER turn finishes, with 1 background task running!
  let screen = 'esc to cancel                                   Gemini 4 Neon · high · 1 task(s) · /tasks';
  const tmux = {
    listPanes: async () => [{ sessionName: 'S0', windowIndex: 0, windowName: 'agy', paneIndex: 0, paneId: '%3', panePid: 300, command: 'agy', cwd: '/tmp', title: '', tty: '/dev/pts/3', clients: 0, activityAt: 1000, inMode: false, single: true }],
    lastClientActivity: async () => 0,
    capture: async () => screen,
    sendKeys: async () => {},
  };
  const reg = new Registry({
    tmux,
    probe: {
      snapshot: async () => ({ procs: new Map(), children: new Map() }),
      findAgent: async () => ({ kind: 'agy', pid: 301 }),
      readClaudeMeta: () => null,
      locateTranscript: async () => trFile,
      hasAgyActiveDb: async () => true, // stays true even after turn finishes!
    },
  });

  try {
    await reg.poll();
    const s = reg.sessions.get('%3');
    assert.equal(s.status, 'working');

    // Turn finishes cleanly (PLANNER_RESPONSE DONE, 0 tools), footer switches to `? for shortcuts · 1 task(s) · /tasks`,
    // even while DB FD stays open AND reply text mentions "执行中": MUST become `background` (ASYNC), NOT stay `working`!
    append({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '三张卡全部在后台执行中。' });
    screen = '三张卡全部在后台执行中。\n────\n>\n────\n? for shortcuts    Gemini 4 Neon · high · 1 task(s) · /tasks';
    await reg.poll();
    await reg.poll();
    assert.equal(s.status, 'background');
    assert.equal(s.footerTaskCount, 1);

    // Seed a ghost stale task (>15s old), then footer switches to 0 tasks -> reconciles to `idle` (READY)!
    s.tasks.set('ghost/task-1', { id: 'ghost/task-1', shortId: 'task-1', kind: 'command', description: 'old', status: 'running', startedAt: Date.now() - 30000 });
    screen = '全部完成。\n────\n>\n────\n? for shortcuts    Gemini 4 Neon · high';
    await reg.poll();
    await reg.poll();
    assert.equal(s.status, 'idle');
    assert.equal(s.tasks.get('ghost/task-1').status, 'done');

    // Regression (live daemon minHoldMs=1500 + tools/thinking + open DB FD):
    // A multi-step turn with thinking + tools finishes with `turn_end` while TUI takes 1 poll to redraw `? for shortcuts`.
    // Previously `s.turn.tools > 0 || s.turn.thinking` + `s.lastActivityAt = 0` caused `hasAgyActiveDb` on Poll 2
    // to overwrite `idle` back to `working`, trapping finished sessions in RUNNING forever!
    reg.timer = {}; // simulate live daemon (`minHoldMs = 1500`)
    screen = 'esc to cancel                                   Gemini 4 Neon · xhigh';
    append({ type: 'USER_INPUT', content: '<USER_REQUEST>\n诊断项目问题\n</USER_REQUEST>' });
    append({ type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'inspecting repo', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.py' } }] });
    await reg.poll();
    assert.equal(s.status, 'working');
    assert.equal(s.turn.tools, 1);
    assert.equal(s.turn.thinking, true);

    // Final reply with `turn_end` arrives while TUI is still redrawing `esc to cancel` on Poll 1:
    append({ type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'done', content: '已完成诊断报告。' });
    await reg.poll();
    assert.equal(s.turn.ended, true);

    // Poll 2 & 3 (crossing live daemon minHoldMs=1500): footer switches to `? for shortcuts` while `.db` FD stays open
    // (`hasAgyActiveDb === true`)! MUST NOT get overridden back to `working`, and MUST commit `idle` (READY) cleanly!
    screen = '已完成诊断报告。\n────\n>\n────\n? for shortcuts    Gemini 4 Neon · xhigh';
    await reg.poll();
    assert.equal(s.pending, 'idle', 'first ready poll after turn_end should arm pending=idle (NOT be forced back to working)');
    s.pendingAt -= 2000;
    await reg.poll();
    assert.equal(s.status, 'idle', 'finished turn with tools/thinking must NOT be trapped in RUNNING by open agy DB FD');
    assert.equal(s.turn, null, 'completed turn should be finalized after reaching idle');
    reg.timer = null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionQueueManager guards freshly-appeared dialogs, recovers unsubmitted input, auto-retries dropped pastes, and preserves unconfirmed messages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-noswallow-'));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' })}\n`);

  const s = session({ kind: 'agy', status: 'background', transcript });
  const h = harness({ sessions: [s] });
  const delivered = [];
  const keysSent = [];
  let liveScreen = '────\n>\n────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.tmux.capture = async () => liveScreen;
  h.router.tmux.sendKeys = async (key, keys) => { keysSent.push([key, keys]); };
  h.router.deliver = async (sess, text) => { delivered.push(text); return true; };
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'ns-tok', queueVerifyMs: 80 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer ns-tok', 'Content-Type': 'application/json' };
  try {
    // 1) Live dialog guard: dialog appeared between polls -> refuses to paste into dialog, queues safely & marks blocked!
    liveScreen = [
      'Question 1/1: Deploy now?',
      '> 1. Yes (Recommended)',
      '  2. No',
      '↑/↓ Navigate · enter Select · esc Skip',
    ].join('\n');
    const dlgRes = await (await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: '别被弹窗吞掉' }),
    })).json();
    assert.equal(dlgRes.queued, true);
    assert.equal(dlgRes.injected, false);
    assert.equal(delivered.length, 0);
    assert.equal(s.status, 'blocked');
    await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/queue`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'clear', all: true }),
    });

    // 2) Text stuck in input box (`> ...`), Enter missed -> sends ONLY Enter (no duplicate paste)!
    s.status = 'idle';
    liveScreen = '────\n> 帮我检查一下重试逻辑\n────\n? for shortcuts    Gemini 4 Neon · high';
    const stuckRes = await (await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: '帮我检查一下重试逻辑' }),
    })).json();
    assert.equal(stuckRes.injected, true);
    assert.equal(delivered.length, 1);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(delivered.length, 1, 'must NOT double-paste when text is already in input box');
    assert.deepEqual(keysSent, [['%1', ['enter']]]);
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n帮我检查一下重试逻辑\n</USER_REQUEST>' })}\n`);
    const afterEnter = await (await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/turns`, { headers })).json();
    assert.deepEqual(afterEnter.pendingQueue, []);

    // 3) Paste completely dropped (empty `>`, transcript unchanged, fake turn_end fires) ->
    //    must NOT silently delete; auto-retries ONCE, and if still unconfirmed, preserves back in Candidate Queue!
    delivered.length = 0;
    s.status = 'background';
    liveScreen = '────\n>\n────\n? for shortcuts    Gemini 4 Neon · high · 1 task(s) · /tasks';
    await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/send`, {
      method: 'POST', headers, body: JSON.stringify({ text: '不要吞掉我这条60字长消息' }),
    });
    assert.equal(delivered.length, 1);
    // Wait for 1st verify -> auto-retry (delivered.length === 2), then 2nd verify -> preserved in queued + paused!
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(delivered.length, 2, 'must auto-retry dropped paste once');
    const preserved = await (await fetch(`${base}/api/session/${encodeURIComponent(s.key)}/turns`, { headers })).json();
    assert.equal(preserved.pendingQueue.length, 1);
    assert.equal(preserved.pendingQueue[0].state, 'queued');
    assert.equal(preserved.pendingQueue[0].text, '不要吞掉我这条60字长消息');
    assert.ok(preserved.pendingQueue[0].failedNote.length > 0);
    assert.equal(preserved.queuePaused, true);
  } finally {
    await web.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
