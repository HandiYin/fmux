import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { parseAgyStatusBar } from '../src/agy.mjs';
import { parseCodexBackgroundCount, parseCodexStatusBar } from '../src/codex.mjs';
import { Registry } from '../src/registry.mjs';
import { fakeTmux, pane } from './helpers.mjs';

const APP_JS_PATH = path.resolve(process.cwd(), 'src/web/assets/app.js');

function loadAppTurnHelpers() {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  const start = src.indexOf('function classifyChatPrompt(');
  const end = src.indexOf('function looksLikeCommitOrPr(');
  assert.ok(start >= 0 && end > start, 'Expected classifyChatPrompt..buildTurnHtml in app.js');
  const snippet = src.slice(start, end);

  const ctx = {
    KIND_LABEL: { agy: 'AGY', codex: 'CODEX', claude: 'CLAUDE' },
    state: { expandedSysTurns: new Set() },
    esc: (v) => String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
    pad2: (n) => String(n).padStart(2, '0'),
    renderMarkdown: (txt) => `<p>${String(txt || '')}</p>`,
    isCotManualTurn: () => false,
    Boolean,
    String,
    Number,
    Set,
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  return ctx;
}

test('Bug 1: app.js does not fold [TEAM EVENT] / [WATCHDOG] whole turn when reply text exists', () => {
  const h = loadAppTurnHelpers();
  const s = { key: '%1', kind: 'agy', model: 'Gemini Neon · high', cwd: '/home/ubuntu/fmux', team: { isReviewer: false } };

  const teamEventWithReply = {
    prompt: '[TEAM EVENT]\n- T-100 worker finished cleanly',
    texts: ['所有修复已通过测试并提交，以下是完整汇报。'],
    thoughts: [],
    tools: [{ name: 'run_command', summary: 'git status' }],
    done: true,
  };
  const html1 = h.buildTurnHtml(s, teamEventWithReply, 0, true, false, null, null, 0);
  assert.doesNotMatch(html1, /class="sys-turn-fold/);
  assert.match(html1, /class="sys-prompt-pill/);
  assert.match(html1, /class="msg-bot-wrap"/);
  assert.match(html1, /所有修复已通过测试并提交/);
  assert.equal(h.resolveTurnFold(h.classifyChatPrompt(teamEventWithReply.prompt), teamEventWithReply).foldWholeTurn, false);
  assert.equal(h.resolveTurnFold(h.classifyChatPrompt(teamEventWithReply.prompt), teamEventWithReply).foldPromptOnly, true);

  const watchdogWithReply = {
    prompt: '[WATCHDOG]\n巡检发现 1 个已完成任务',
    texts: ['已确认任务产出有效，准备汇总结果。'],
    thoughts: [],
    tools: [],
    done: true,
  };
  const html2 = h.buildTurnHtml(s, watchdogWithReply, 1, true, false, null, null, 0);
  assert.doesNotMatch(html2, /class="sys-turn-fold/);
  assert.match(html2, /class="sys-prompt-pill/);
  assert.match(html2, /已确认任务产出有效/);
  assert.equal(h.resolveTurnFold(h.classifyChatPrompt(watchdogWithReply.prompt), watchdogWithReply).foldWholeTurn, false);

  const silentTeamEvent = {
    prompt: '[TEAM EVENT]\n- heartbeat ack',
    texts: ['   '],
    thoughts: [],
    tools: [],
    done: true,
  };
  const html3 = h.buildTurnHtml(s, silentTeamEvent, 2, true, false, null, null, 0);
  assert.match(html3, /class="sys-turn-fold/);
  assert.equal(h.resolveTurnFold(h.classifyChatPrompt(silentTeamEvent.prompt), silentTeamEvent).foldWholeTurn, true);

  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  assert.match(appSrc, /const lastSilent = lastTurn\s*\?\s*resolveTurnFold\(classifyChatPrompt\(lastTurn\.prompt/);
  assert.match(appSrc, /const isSysPromptOnly = info\.foldPromptOnly && \(\s*info\.kind === 'team_event'/);
});

test('Bug 2: parseAgyStatusBar parses task(s) and subagent(s) independently and strips model tail cleanly', () => {
  const onlySubagents = parseAgyStatusBar('? for shortcuts    Gemini Neon · high · 2 subagents · /agents');
  assert.deepEqual(onlySubagents, {
    family: 'Gemini Neon',
    effort: 'high',
    display: 'Gemini Neon · high',
    state: 'ready',
    taskCount: 0,
    subagentCount: 2,
  });

  const singleSubagent = parseAgyStatusBar('? for shortcuts    Gemini Neon · medium · 1 subagent · /agents');
  assert.equal(singleSubagent.family, 'Gemini Neon');
  assert.equal(singleSubagent.effort, 'medium');
  assert.equal(singleSubagent.taskCount, 0);
  assert.equal(singleSubagent.subagentCount, 1);

  const onlyTasks = parseAgyStatusBar('? for shortcuts                       Gemini 4 Neon · high · 2 task(s) · /tasks');
  assert.equal(onlyTasks.family, 'Gemini 4 Neon');
  assert.equal(onlyTasks.effort, 'high');
  assert.equal(onlyTasks.taskCount, 2);
  assert.equal(onlyTasks.subagentCount, 0);

  const bothA = parseAgyStatusBar('? for shortcuts   Gemini Neon · high · 1 task(s) · 2 subagents · /agents');
  assert.equal(bothA.family, 'Gemini Neon');
  assert.equal(bothA.effort, 'high');
  assert.equal(bothA.taskCount, 1);
  assert.equal(bothA.subagentCount, 2);

  const bothB = parseAgyStatusBar('? for shortcuts   Gemini Neon · xhigh · 3 subagents · /agents · 1 task(s) · /tasks');
  assert.equal(bothB.family, 'Gemini Neon');
  assert.equal(bothB.effort, 'xhigh');
  assert.equal(bothB.taskCount, 1);
  assert.equal(bothB.subagentCount, 3);
});

test('Bug 2: Registry does not prematurely reconcile running subagents while footer shows N subagents', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-agy-subbg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(transcript, '');

  let screen = '? for shortcuts    Gemini Neon · high · 2 subagents · /agents';
  const tmux = fakeTmux([pane({ command: 'agy', title: 'agy' })]);
  const origCapture = tmux.capture;
  tmux.capture = async (id) => (id ? screen : origCapture(id));

  const registry = new Registry({
    tmux,
    probe: {
      snapshot: () => ({ procs: new Map(), children: new Map() }),
      findAgent: () => ({ kind: 'agy', pid: 501 }),
      readClaudeMeta: () => null,
      locateTranscript: () => transcript,
    },
  });

  await registry.poll();
  const s = registry.resolve('work');
  assert.equal(s.status, 'background');
  assert.equal(s.footerTaskCount, 2);
  assert.equal(s.note, '后台子代理 2 个');

  // Seed a stale running subagent (>12s old) and a stale running non-subagent command task (>12s old).
  const staleAt = Date.now() - 20000;
  s.tasks.set('sub-1', { id: 'sub-1', kind: 'subagent', status: 'running', startedAt: staleAt, lastTickAt: staleAt, description: 'Worker A' });
  s.tasks.set('cmd-1', { id: 'cmd-1', kind: 'command', status: 'running', startedAt: staleAt, lastTickAt: staleAt, description: 'npm test' });

  await registry.poll();
  assert.equal(s.tasks.get('sub-1').status, 'running', 'subagent must NOT be reconciled while subagentCount === 2');
  assert.equal(s.tasks.get('cmd-1').status, 'done', 'non-subagent task should be reconciled when taskCount === 0');
  assert.equal(s.status, 'background');

  // Footer drops to 0 subagents & 0 tasks -> subagent reconciles to done and status returns to idle.
  screen = '? for shortcuts    Gemini Neon · high';
  await registry.poll();
  await registry.poll();
  assert.equal(s.tasks.get('sub-1').status, 'done');
  assert.equal(s.footerTaskCount, 0);
  assert.equal(s.status, 'idle');
});

test('Bug 3: parseCodexBackgroundCount detects real footer line and ignores prose mentions', () => {
  const activeScreen = [
    'All tests passed.',
    '› ',
    '  1 background terminal running · /ps to view · /stop to close',
    '  gpt-6.2-astra medium · 92% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexBackgroundCount(activeScreen), 1);
  const bar = parseCodexStatusBar(activeScreen);
  assert.equal(bar.family, 'gpt-6.2-astra');
  assert.equal(bar.backgroundCount, 1);

  const multiScreen = [
    '  2 background terminals running · /ps to view · /stop to close',
    '────────────────────────────────────────',
    '› ',
    '  gpt-6.2-astra high · 80% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexBackgroundCount(multiScreen), 2);

  const proseScreen = [
    'We should fix the bug where 1 background terminal running is shown in the footer.',
    'Let me update the parser.',
    '› ',
    '  gpt-6.2-astra medium · 90% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexBackgroundCount(proseScreen), 0);
  assert.equal(parseCodexStatusBar(proseScreen).backgroundCount, 0);
});

test('Bug 3: Registry switches Codex session to background (ASYNC) while terminal runs and back to idle when done', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-bg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(transcript, '');

  let screen = [
    'Waiting for command...',
    '› ',
    '  1 background terminal running · /ps to view · /stop to close',
    '  gpt-6.2-astra medium · 90% left · ~/fmux',
  ].join('\n');

  const tmux = fakeTmux([pane({ command: 'codex', title: 'codex' })]);
  const origCapture = tmux.capture;
  tmux.capture = async (id) => (id ? screen : origCapture(id));

  const registry = new Registry({
    tmux,
    probe: {
      snapshot: () => ({ procs: new Map(), children: new Map() }),
      findAgent: () => ({ kind: 'codex', pid: 601 }),
      readClaudeMeta: () => null,
      locateTranscript: () => transcript,
    },
  });

  await registry.poll();
  const s = registry.resolve('work');
  assert.equal(s.status, 'background');
  assert.equal(s.footerTaskCount, 1);
  assert.equal(s.note, '后台终端 1 个');

  // Background terminal exits -> returns to idle (READY).
  screen = [
    'Done.',
    '› ',
    '  gpt-6.2-astra medium · 89% left · ~/fmux',
  ].join('\n');
  await registry.poll();
  await registry.poll();
  assert.equal(s.footerTaskCount, null);
  assert.equal(s.status, 'idle');
});

test('P1 #17-#23: app.js turn folding, BTW cut at >=80 turns, full tSig, request gen, and SSE-disconnected polling', () => {
  const h = loadAppTurnHelpers();
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const s = { key: '%1', kind: 'agy', model: 'Gemini Neon · high', cwd: '/home/ubuntu/fmux', team: { isReviewer: false } };

  // #23: peer, non-reviewer council_sync, and unmatched protocol with reply text fold prompt only
  const cases = [
    { prompt: '[TEAM PEER QUESTION] check logs', texts: ['已核对日志，正常。'], thoughts: [], tools: [], done: true },
    { prompt: '[COUNCIL C-12] sync state', texts: ['同意当前方案。'], thoughts: [], tools: [], done: true },
    { prompt: '<TEAM_SUPERVISOR_PROTOCOL>rules</TEAM_SUPERVISOR_PROTOCOL>', texts: ['主管已就绪。'], thoughts: [], tools: [], done: true },
  ];
  for (const turn of cases) {
    const html = h.buildTurnHtml(s, turn, 0, true, false, null, null, 0);
    assert.doesNotMatch(html, /class="sys-turn-fold/);
    assert.match(html, /class="sys-prompt-pill/);
    assert.match(html, /class="msg-bot-wrap"/);
    assert.equal(h.resolveTurnFold(h.classifyChatPrompt(turn.prompt), turn).foldWholeTurn, false);
    const silent = { ...turn, texts: [] };
    assert.equal(h.resolveTurnFold(h.classifyChatPrompt(silent.prompt), silent).foldWholeTurn, true);
  }

  // #17, #18, #20, #21, #22 structural contracts
  assert.match(appSrc, /wsTargetRev\.set\(s\.key,\s*s\.transcriptRev\)/);
  assert.match(appSrc, /&&\s*state\.sseConnected\s*&&\s*cache\.turns/);
  assert.match(appSrc, /const turnsQuery = forceFetch\s*\?\s*'\?force=1'/);
  assert.match(appSrc, /function applyTurnsSnapshot\(cache, res, baseRev, reqGen, key\)/);
  assert.match(appSrc, /t\.thoughts \|\| \[\],\s*\(t\.tools \|\| \[\]\)\.map/);

  // #19: computeBtwInheritedCut handles parent 79/80/81/100 turns without swallowing new branch replies
  const cutStart = appSrc.indexOf('function computeBtwInheritedCut(');
  const cutEnd = appSrc.indexOf('function paintBtwTurns(');
  assert.ok(cutStart >= 0 && cutEnd > cutStart);
  const cutCtx = vm.createContext({ Array, Number, String, Math });
  vm.runInContext(appSrc.slice(cutStart, cutEnd), cutCtx);

  for (const parentTotal of [79, 80, 81, 100]) {
    const omitted = Math.max(0, parentTotal + 1 - 80);
    const visibleLen = parentTotal + 1 - omitted;
    const turns = Array.from({ length: visibleLen }, (_, i) => ({
      prompt: `T${omitted + i}`,
      eventId: `ev-${omitted + i}`,
      byteOffset: (omitted + i) * 100,
    }));
    const br = {
      btwBaseEventId: `ev-${parentTotal - 1}`,
      btwBaseAbsTurnCount: parentTotal,
      btwBaseTurnCount: Math.min(80, parentTotal),
    };
    const cut = cutCtx.computeBtwInheritedCut(br, turns, { omittedTurns: omitted, truncatedByBytes: false });
    assert.equal(visibleLen - cut, 1, `parent=${parentTotal} must expose the 1 new branch turn`);
  }
});

test('P1 #21 & verifyEvidence passthrough in web.mjs', () => {
  const webSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/web.mjs'), 'utf8');
  assert.match(webSrc, /fs\.statSync\(file,\s*\{\s*bigint:\s*true\s*\}\)/);
  assert.match(webSrc, /\$\{bindingGen\}:\$\{st\.dev\}:\$\{st\.ino\}:\$\{st\.size\}:\$\{st\.mtimeNs\}/);
  assert.match(webSrc, /expectedVersion:\s*body\.expectedVersion/);
  assert.match(webSrc, /err\?\.statusCode/);
});
