import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatCodexModelDisplay, listCodexModels, parseCodexArgs, parseCodexStatusBar, readCodexDefaults } from '../src/codex.mjs';
import { Registry } from '../src/registry.mjs';
import { adapters, lastExchange } from '../src/transcript.mjs';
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
  ];
  for (const tc of cases) {
    assert.deepEqual(parseCodexStatusBar(tc.screen), tc.expect);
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

test('listCodexModels merges config.toml default and models_cache.json with deduplication and ordering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-models-'));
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
        slug: 'gpt-6-luna',
        display_name: 'GPT-6-Luna',
        visibility: 'list',
        priority: 2,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
      },
      {
        slug: 'gpt-6-luna',
        display_name: 'GPT-6-Luna Duplicate',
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
    ],
  }));

  const models = listCodexModels({ codexHome: dir, force: true });
  assert.deepEqual(models.map((m) => m.slug), ['gpt-6.2-astra', 'gpt-6-luna', 'gpt-5.6-luna', 'gpt-reserve']);
  assert.equal(models[0].isDefault, true);
  assert.equal(models[0].defaultEffort, 'xhigh');
  assert.deepEqual(models[1].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(models[2].efforts, ['low', 'high', 'ultra']);
  assert.equal(models[3].visibility, 'hide');

  // Graceful fallback when models_cache.json is missing.
  const noCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-nocache-'));
  fs.writeFileSync(path.join(noCacheDir, 'config.toml'), 'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\n');
  const fallback = listCodexModels({ codexHome: noCacheDir, force: true });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].slug, 'gpt-6.2-astra');
  assert.equal(fallback[0].defaultEffort, 'high');
  assert.equal(fallback[0].isDefault, true);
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
    { type: 'turn_context', payload: { model: 'gpt-6.2-astra', effort: 'xhigh' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'all good' }] } },
  ];
  assert.deepEqual(adapters.codex(rows[0]), [{ type: 'model', model: 'gpt-6-luna', effort: '' }]);
  assert.deepEqual(adapters.codex(rows[2]), [{ type: 'model', model: 'gpt-6.2-astra', effort: 'xhigh' }]);

  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const last = lastExchange(file, adapters.codex);
  assert.equal(last.model, 'gpt-6.2-astra');
  assert.equal(last.effort, 'xhigh');
  assert.equal(last.text, 'all good');
  assert.equal(last.prompt, 'check model');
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
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/model gpt-6-luna'));
    assert.ok(h.tmux.sent.some(([, txt]) => txt === '/effort high'));
  } finally {
    await web.close();
  }
});
