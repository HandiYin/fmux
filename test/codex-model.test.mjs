import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inferEffortFromModel } from '../src/agy.mjs';
import { formatCodexModelDisplay, listCodexModels, listCodexModelsLive, parseCodexArgs, parseCodexStatusBar, readCodexDefaults } from '../src/codex.mjs';
import { Registry } from '../src/registry.mjs';
import { adapters, lastExchange, lastTurns, Tail } from '../src/transcript.mjs';
import { startWebServer } from '../src/web.mjs';
import { fakeTmux, harness, pane, session } from './helpers.mjs';

test('parseCodexStatusBar parses real Codex TUI footers and rejects prose false positives', () => {
  const cases = [
    {
      screen: '› fix the bug\n────────────────────────────────────────\n  gpt-6.2-astra xhigh · ~',
      expect: { family: 'gpt-6.2-astra', effort: 'xhigh', display: 'gpt-6.2-astra · xhigh', fast: false },
    },
    {
      screen: '›\n  gpt-6.2-astra medium · 100% left · ~/fmux',
      expect: { family: 'gpt-6.2-astra', effort: 'medium', display: 'gpt-6.2-astra · medium', fast: false },
    },
    {
      screen: '›\n  gpt-6-luna high · fast · ~/repo',
      expect: { family: 'gpt-6-luna', effort: 'high', display: 'gpt-6-luna · high', fast: true },
    },
    {
      screen: '›\n  o3 · ~',
      expect: { family: 'o3', effort: '', display: 'o3', fast: false },
    },
    {
      screen: '›\n  gpt-5.6-luna ultra · 92% left · /home/ubuntu/fmux · main',
      expect: { family: 'gpt-5.6-luna', effort: 'ultra', display: 'gpt-5.6-luna · ultra', fast: false },
    },
    {
      screen: '›\n\x1b[2m  gpt-6.2-astra high · ~/fmux          ? for shortcuts\x1b[0m',
      expect: { family: 'gpt-6.2-astra', effort: 'high', display: 'gpt-6.2-astra · high', fast: false },
    },
    {
      screen: '›\n  gpt-6.3-astra persistent · 95% left · ~/fmux',
      expect: { family: 'gpt-6.3-astra', effort: 'persistent', display: 'gpt-6.3-astra · persistent', fast: false },
    },
    {
      screen: '›\n  gpt-6.3-astra · persistent · ~/fmux',
      expect: { family: 'gpt-6.3-astra', effort: 'persistent', display: 'gpt-6.3-astra · persistent', fast: false },
    },
  ];
  for (const tc of cases) {
    assert.deepEqual(parseCodexStatusBar(tc.screen), { ...tc.expect, backgroundCount: 0 });
  }

  // Counterexamples: prose, bullets, command output, non-path tilde, or plain words must return null.
  const rejects = [
    'We benchmarked gpt-6.2-astra xhigh in ~/fmux yesterday.',
    '  - gpt-6.2-astra xhigh · ~/fmux',
    'gpt-6.2-astra xhigh · notes about benchmark results',
    'o3 · ~100ms latency',
    'hello high · ~',
    'echo gpt-6.2-astra high · ~',
    // Buried more than 8 non-empty lines above the bottom.
    ['  gpt-6.2-astra xhigh · ~', ...Array.from({ length: 10 }, (_, i) => `output line ${i}`)].join('\n'),
  ];
  for (const screen of rejects) {
    assert.equal(parseCodexStatusBar(screen), null, `should reject: ${screen}`);
  }
});

test('readCodexDefaults parses top-level keys only and ignores sub-tables and comments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-cfg-'));
  fs.writeFileSync(path.join(dir, 'config.toml'), [
    '# top-level codex config',
    'model = "gpt-6.2-astra" # inline comment',
    'model_reasoning_effort = "xhigh"',
    '',
    '[projects."/home/ubuntu/fmux"]',
    'model = "wrong-project-model"',
    'model_reasoning_effort = "low"',
    '',
    '[mcp_servers.demo]',
    'model = "wrong-mcp-model"',
  ].join('\n'));

  assert.deepEqual(readCodexDefaults({ codexHome: dir }), {
    model: 'gpt-6.2-astra',
    effort: 'xhigh',
  });

  // Missing file returns empty defaults gracefully.
  assert.deepEqual(readCodexDefaults({ codexHome: path.join(dir, 'nonexistent') }), {
    model: '',
    effort: '',
  });
});

test('listCodexModels filters hidden models, avoids pinning stale config.toml defaults, and falls back when cache is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-models-'));
  // config.toml references a stale/retired model not present in models_cache.json
  fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "xhigh"\n');
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({
    models: [
      {
        slug: 'gpt-reserve',
        display_name: 'GPT-Reserve',
        visibility: 'hide',
        priority: 1,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra',
        visibility: 'list',
        priority: 2,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
          { effort: 'max' },
          { effort: 'ultra' },
          { effort: 'persistent' },
        ],
      },
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra Duplicate',
        visibility: 'list',
        priority: 99,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }],
      },
      {
        slug: 'gpt-5.6-luna',
        display_name: 'GPT-5.6-Luna',
        visibility: 'list',
        priority: 4,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }],
      },
      {
        slug: 'codex-auto-review',
        display_name: 'Codex Auto Review',
        hidden: true,
        priority: 5,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'medium' }],
      },
    ],
  }));

  // 1) Default call filters visibility='hide' & hidden=true, does NOT inject stale gpt-6.2-astra,
  //    and promotes the first visible model by priority to isDefault:true.
  const models = listCodexModels({ codexHome: dir, force: true });
  assert.deepEqual(models.map((m) => m.slug), ['gpt-6.3-astra', 'gpt-5.6-luna']);
  assert.equal(models[0].isDefault, true);
  assert.equal(models[0].defaultEffort, 'medium');
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.equal(models[1].isDefault, false);
  assert.deepEqual(models[1].efforts, ['low', 'high', 'ultra']);

  // 2) includeHidden=true returns hidden models after visible ones.
  const withHidden = listCodexModels({ codexHome: dir, force: true, includeHidden: true });
  assert.deepEqual(withHidden.map((m) => m.slug), ['gpt-6.3-astra', 'gpt-5.6-luna', 'gpt-reserve', 'codex-auto-review']);
  assert.equal(withHidden[2].visibility, 'hide');
  assert.equal(withHidden[3].visibility, 'hide');

  // 3) When config.toml defaults.model IS present in models_cache.json (even if hidden), keep and pin it.
  const matchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-match-'));
  fs.writeFileSync(path.join(matchDir, 'config.toml'), 'model = "gpt-5.6-luna"\nmodel_reasoning_effort = "ultra"\n');
  fs.writeFileSync(path.join(matchDir, 'models_cache.json'), fs.readFileSync(path.join(dir, 'models_cache.json')));
  const matched = listCodexModels({ codexHome: matchDir, force: true });
  assert.deepEqual(matched.map((m) => m.slug), ['gpt-5.6-luna', 'gpt-6.3-astra']);
  assert.equal(matched[0].isDefault, true);
  assert.equal(matched[0].defaultEffort, 'ultra');

  // 4) Graceful fallback when models_cache.json is missing: use config.toml defaults.model.
  const noCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-nocache-'));
  fs.writeFileSync(path.join(noCacheDir, 'config.toml'), 'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\n');
  const fallback = listCodexModels({ codexHome: noCacheDir, force: true });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].slug, 'gpt-6.2-astra');
  assert.equal(fallback[0].defaultEffort, 'high');
  assert.equal(fallback[0].isDefault, true);
});

test('listCodexModelsLive probes on force or newer auth.json, skips probe on fresh cache, and falls back smoothly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-live-'));
  fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-retired"\nmodel_reasoning_effort = "xhigh"\n');
  const cachePath = path.join(dir, 'models_cache.json');
  const authPath = path.join(dir, 'auth.json');
  fs.writeFileSync(cachePath, JSON.stringify({
    models: [
      {
        slug: 'gpt-cached',
        display_name: 'GPT-Cached',
        visibility: 'list',
        priority: 1,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
    ],
  }));
  fs.writeFileSync(authPath, '{"tokens":{}}');

  // Make auth.json OLDER than models_cache.json: normal non-force call must NOT invoke probeFn.
  const tOld = new Date(Date.now() - 60_000);
  const tMid = new Date(Date.now() - 30_000);
  const tNew = new Date(Date.now() - 5_000);
  fs.utimesSync(authPath, tOld, tOld);
  fs.utimesSync(cachePath, tMid, tMid);

  let probeCalls = 0;
  const fakeLivePayload = [
    {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'persistent' },
      ],
    },
    {
      id: 'gpt-hidden-internal',
      model: 'gpt-hidden-internal',
      displayName: 'Hidden Internal',
      hidden: true,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
  ];

  const cachedRes = await listCodexModelsLive({
    codexHome: dir,
    force: false,
    probeFn: async () => {
      probeCalls += 1;
      return fakeLivePayload;
    },
  });
  assert.equal(probeCalls, 0);
  assert.deepEqual(cachedRes.map((m) => m.slug), ['gpt-cached']);

  // force=true must invoke probeFn, filter hidden models, and ignore stale config.toml default.
  const forcedRes = await listCodexModelsLive({
    codexHome: dir,
    force: true,
    probeFn: async () => {
      probeCalls += 1;
      return fakeLivePayload;
    },
  });
  assert.equal(probeCalls, 1);
  assert.deepEqual(forcedRes.map((m) => m.slug), ['gpt-6.3-astra']);
  assert.equal(forcedRes[0].isDefault, true);
  assert.equal(forcedRes[0].defaultEffort, 'medium');
  assert.deepEqual(forcedRes[0].efforts, ['low', 'medium', 'high', 'persistent']);

  // auth.json newer than models_cache.json must invoke probeFn even with force=false.
  fs.utimesSync(authPath, tNew, tNew);
  const authTriggered = await listCodexModelsLive({
    codexHome: dir,
    force: false,
    probeFn: async () => {
      probeCalls += 1;
      return fakeLivePayload;
    },
  });
  assert.equal(probeCalls, 2);
  assert.deepEqual(authTriggered.map((m) => m.slug), ['gpt-6.3-astra']);

  // When probeFn fails/throws, smoothly fall back to synchronous listCodexModels.
  const fallbackRes = await listCodexModelsLive({
    codexHome: dir,
    force: true,
    probeFn: async () => {
      probeCalls += 1;
      throw new Error('app-server unavailable');
    },
  });
  assert.equal(probeCalls, 3);
  assert.deepEqual(fallbackRes.map((m) => m.slug), ['gpt-cached']);
  assert.equal(fallbackRes[0].isDefault, true);
});

test('parseCodexArgs extracts --model and model_reasoning_effort from process cmdline', () => {
  assert.deepEqual(
    parseCodexArgs('codex --yolo --model gpt-6.2-astra -c model_reasoning_effort="high"'),
    { model: 'gpt-6.2-astra', effort: 'high' },
  );
  assert.deepEqual(
    parseCodexArgs("codex -m o3 -c 'model_reasoning_effort=xhigh'"),
    { model: 'o3', effort: 'xhigh' },
  );
});

test('adapters.codex and lastExchange parse turn_context and session_meta model/effort', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-rollout-'));
  const file = path.join(dir, 'rollout-test.jsonl');
  const rows = [
    { type: 'session_meta', payload: { id: 'abc', cwd: '/home/ubuntu/fmux', model: 'gpt-6-luna' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'check model' } },
    { type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'persistent' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'all good' }] } },
  ];
  assert.deepEqual(adapters.codex(rows[0]), [{ type: 'model', model: 'gpt-6-luna', effort: '' }]);
  assert.deepEqual(adapters.codex(rows[2]), [{ type: 'model', model: 'gpt-6.3-astra', effort: 'persistent' }]);
  assert.equal(inferEffortFromModel('gpt-6.3-astra · persistent'), 'persistent');

  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const last = lastExchange(file, adapters.codex);
  assert.equal(last.model, 'gpt-6.3-astra');
  assert.equal(last.effort, 'persistent');
  assert.equal(last.text, 'all good');
  assert.equal(last.prompt, 'check model');
});

test('adapters.codex, lastExchange, lastTurns, and Tail preserve task_complete.error and event_msg error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-err-'));
  const file = path.join(dir, 'rollout-err.jsonl');

  const taskCompleteErr = {
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      last_agent_message: null,
      duration_ms: 1234,
      error: {
        message: 'Your access token could not be refreshed...',
        codex_error_info: 'unauthorized',
      },
    },
  };
  assert.deepEqual(adapters.codex(taskCompleteErr), [
    { type: 'text', text: '⚠️ Codex Error: Your access token could not be refreshed...' },
    { type: 'turn_end', durationMs: 1234 },
  ]);

  const eventErr = {
    type: 'event_msg',
    payload: {
      type: 'error',
      message: 'Rate limit exceeded',
    },
  };
  assert.deepEqual(adapters.codex(eventErr), [
    { type: 'text', text: '⚠️ Codex Error: Rate limit exceeded' },
  ]);

  const rows = [
    { type: 'event_msg', payload: { type: 'user_message', message: 'run check' } },
    eventErr,
    taskCompleteErr,
  ];
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const ex = lastExchange(file, adapters.codex);
  assert.equal(ex.prompt, 'run check');
  assert.equal(ex.text, '⚠️ Codex Error: Your access token could not be refreshed...');

  const turns = lastTurns(file, adapters.codex);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].done, true);
  assert.deepEqual(turns[0].texts, [
    '⚠️ Codex Error: Rate limit exceeded',
    '⚠️ Codex Error: Your access token could not be refreshed...',
  ]);

  const tail = new Tail(file, adapters.codex, { fromStart: true });
  const streamed = tail.read();
  assert.ok(streamed.some((ev) => ev.type === 'text' && ev.text.includes('Your access token could not be refreshed')));
  assert.ok(streamed.some((ev) => ev.type === 'turn_end' && ev.durationMs === 1234));
});

test('Registry resolves codex model from defaults/args fallback, turn_context, and live TUI footer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-reg-'));
  const rollout = path.join(dir, 'rollout-1.jsonl');
  fs.writeFileSync(rollout, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'medium' } })}\n`);

  const tmux = fakeTmux([pane({ paneId: '%1', sessionName: 'codex-test' })]);
  tmux.screens.set('%1', 'Codex booting...');

  let boundFile = null;
  const reg = new Registry({
    tmux,
    probe: {
      snapshot: async () => ({ procs: new Map(), children: new Map() }),
      findAgent: async () => ({ kind: 'codex', pid: 4242 }),
      locateTranscript: async () => boundFile,
      procArgs: async () => 'codex --yolo',
      readCodexDefaults: () => ({ model: 'gpt-6.2-astra', effort: 'xhigh' }),
    },
  });

  // 1) Before footer or rollout exists, defaults seed model/modelFamily/effort.
  await reg.poll();
  let s = reg.resolve('%1');
  assert.equal(s.modelFamily, 'gpt-6.2-astra');
  assert.equal(s.effort, 'xhigh');
  assert.equal(s.model, formatCodexModelDisplay('gpt-6.2-astra', 'xhigh'));

  // 2) Once rollout turn_context is read, live transcript value updates model/effort.
  boundFile = rollout;
  await reg.poll();
  s = reg.resolve('%1');
  assert.equal(s.modelFamily, 'gpt-6-luna');
  assert.equal(s.effort, 'medium');
  assert.equal(s.model, 'gpt-6-luna · medium');

  // 3) Live TUI footer overrides with authoritative real-time model & effort.
  tmux.screens.set('%1', '› ready\n  gpt-6.2-astra high · 98% left · ~/fmux');
  await reg.poll();
  s = reg.resolve('%1');
  assert.equal(s.modelFamily, 'gpt-6.2-astra');
  assert.equal(s.effort, 'high');
  assert.equal(s.model, 'gpt-6.2-astra · high');
});

test('Web /api/models exposes codex catalog and /api/session/:key/model updates codex modelFamily & effort', async () => {
  const s = session({ kind: 'codex', status: 'idle', model: 'gpt-6.2-astra · xhigh', modelFamily: 'gpt-6.2-astra', effort: 'xhigh' });
  const h = harness({ sessions: [s] });
  h.tmux.screens.set('%1', '›\n  gpt-6-luna high · fast · ~/fmux');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'tok' };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

  try {
    const cat = await (await fetch(`${base}/api/models?refresh=1`, { headers })).json();
    assert.ok(Array.isArray(cat.codex) && cat.codex.length >= 1);
    assert.ok(Array.isArray(cat.presets?.codex) && cat.presets.codex.length >= 1);
    assert.equal(cat.presets.codex[0], cat.codex[0].slug);

    const sw = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gpt-6-luna', effort: 'high' }),
    })).json();
    assert.equal(sw.ok, true);
    assert.equal(sw.modelFamily, 'gpt-6-luna');
    assert.equal(sw.effort, 'high');
    assert.equal(sw.model, 'gpt-6-luna · high');
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/model gpt-6-luna --reasoning=high'));
    assert.equal(h.tmux.sent.some(([, txt]) => txt.startsWith('/effort')), false, 'must NEVER send /effort to codex');

    // Also verify `persistent` reasoning effort passes end-to-end through POST /api/session/:key/model.
    h.tmux.screens.set('%1', '›\n  gpt-6.3-astra persistent · 96% left · ~/fmux');
    const swPersist = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gpt-6.3-astra', effort: 'persistent' }),
    })).json();
    assert.equal(swPersist.ok, true);
    assert.equal(swPersist.modelFamily, 'gpt-6.3-astra');
    assert.equal(swPersist.effort, 'persistent');
    assert.equal(swPersist.model, 'gpt-6.3-astra · persistent');
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/model gpt-6.3-astra --reasoning=persistent'));
    assert.equal(h.tmux.sent.some(([, txt]) => txt.startsWith('/effort')), false, 'must NEVER send /effort to codex');

    // Switching effort only must auto-fill current modelFamily into atomic `/model <fam> --reasoning=<effort>`.
    h.tmux.screens.set('%1', '›\n  gpt-6.3-astra medium · 96% left · ~/fmux');
    const swEffortOnly = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ effort: 'medium' }),
    })).json();
    assert.equal(swEffortOnly.ok, true);
    assert.equal(swEffortOnly.modelFamily, 'gpt-6.3-astra');
    assert.equal(swEffortOnly.effort, 'medium');
    assert.equal(swEffortOnly.model, 'gpt-6.3-astra · medium');
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/model gpt-6.3-astra --reasoning=medium'));
    assert.equal(h.tmux.sent.some(([, txt]) => txt.startsWith('/effort')), false, 'must NEVER send /effort to codex');

    // Uppercase modelFamily must be normalized to lowercase slug when switching effort only.
    s.modelFamily = 'GPT-6.2-Astra';
    s.model = 'GPT-6.2-Astra · high';
    h.tmux.screens.set('%1', '›\n  gpt-6.2-astra medium · 96% left · ~/fmux');
    const swUpper = await (await fetch(`${base}/api/session/%251/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ effort: 'medium' }),
    })).json();
    assert.equal(swUpper.ok, true);
    assert.equal(swUpper.modelFamily, 'gpt-6.2-astra');
    assert.equal(swUpper.effort, 'medium');
    assert.equal(swUpper.model, 'gpt-6.2-astra · medium');
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/model gpt-6.2-astra --reasoning=medium'));
    assert.equal(h.tmux.sent.some(([, txt]) => txt.startsWith('/effort')), false, 'must NEVER send /effort to codex');

    // Effort-only when current model is unknown must return 400 without sending tmux commands.
    s.model = '';
    s.modelFamily = '';
    const sentBefore = h.tmux.sent.length;
    const swNoModelRes = await fetch(`${base}/api/session/%251/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ effort: 'high' }),
    });
    assert.equal(swNoModelRes.status, 400);
    const swNoModel = await swNoModelRes.json();
    assert.match(swNoModel.error || '', /确定当前模型/);
    assert.equal(h.tmux.sent.length, sentBefore);
  } finally {
    await web.close();
  }
});
