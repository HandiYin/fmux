import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { parseCodexStatusBar } from '../src/codex.mjs';
import { adapters, lastTurnsWithMeta } from '../src/transcript.mjs';

const APP_JS_PATH = path.resolve(process.cwd(), 'src/web/assets/app.js');
const MD_JS_PATH = path.resolve(process.cwd(), 'src/web/assets/markdown.js');
const KR_JS_PATH = path.resolve(process.cwd(), 'src/web/assets/key-results.js');

function loadAppTurnHelpers() {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  const start = src.indexOf('function classifyChatPrompt(');
  const end = src.indexOf('function looksLikeCommitOrPr(');
  assert.ok(start >= 0 && end > start, 'Expected classifyChatPrompt..buildTurnHtml in app.js');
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
  vm.runInContext(src.slice(start, end), ctx);
  return ctx;
}

function loadMarkdownHelpers() {
  const src = fs.readFileSync(MD_JS_PATH, 'utf8');
  const windowObj = {};
  const ctx = {
    window: windowObj,
    document: { querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return windowObj.FMUX_MD;
}

function loadKeyResultsHelpers() {
  const src = fs.readFileSync(KR_JS_PATH, 'utf8');
  const ctx = {
    URL,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Set,
    Map,
    RegExp,
    JSON,
    Math,
    document: undefined,
    window: undefined,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx.FMUX_KR;
}

function writeTempJsonl(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-ux-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { dir, file };
}

test('transcript lastTurnsWithMeta preserves aligned textPhases and omits field when absent', () => {
  const { dir, file } = writeTempJsonl([
    { type: 'event_msg', payload: { type: 'user_message', message: 'Check status' } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'unphased intro' }] },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Checking files...' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'All checks passed.' }],
      },
    },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Second prompt' } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Plain reply.' }] },
    },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);

  try {
    const { turns } = lastTurnsWithMeta(file, adapters.codex);
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[0].texts, ['unphased intro', 'Checking files...', 'All checks passed.']);
    assert.deepEqual(turns[0].textPhases, ['', 'commentary', 'final_answer']);
    assert.equal(Object.prototype.hasOwnProperty.call(turns[1], 'textPhases'), false);
    assert.deepEqual(turns[1].texts, ['Plain reply.']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app.js splitTurnTexts and buildTurnHtml separate commentary from final_answer without blanking', () => {
  const h = loadAppTurnHelpers();
  const s = { key: '%9', kind: 'codex', model: 'gpt-6.3-astra · xhigh', cwd: '/home/ubuntu/fmux', team: { isReviewer: false } };

  const split = (turn, opts) => JSON.parse(JSON.stringify(h.splitTurnTexts(turn, opts)));

  // Commentary + final_answer
  const turnFinal = {
    prompt: 'Fix the UX bug',
    texts: ['Reading source files...', 'Running unit tests...', 'Fix complete and verified.'],
    textPhases: ['commentary', 'commentary', 'final_answer'],
    thoughts: [],
    tools: [],
    done: true,
  };
  assert.deepEqual(split(turnFinal), {
    commentaries: ['Reading source files...', 'Running unit tests...'],
    mainTexts: ['Fix complete and verified.'],
  });
  const htmlFinal = h.buildTurnHtml(s, turnFinal, 0, true, false, null, null, 0);
  assert.match(htmlFinal, /<details class="commentary-box" data-comkey="com:%9:0:Fix the UX bug">/);
  assert.match(htmlFinal, /▸ 过程播报 · 2 段/);
  assert.match(htmlFinal, /Running unit tests\.\.\./);
  assert.match(htmlFinal, /class="msg-bot-wrap" data-raw="Fix complete and verified\."/);
  assert.doesNotMatch(htmlFinal, /<details class="commentary-box"[^>]*\sopen(?:\s|>)/);

  // Expanding commentary box persists across re-renders via state.expandedSysTurns
  h.state.expandedSysTurns.add('com:%9:0:Fix the UX bug');
  const htmlFinalOpen = h.buildTurnHtml(s, turnFinal, 0, true, false, null, null, 0);
  assert.match(htmlFinalOpen, /<details class="commentary-box" data-comkey="com:%9:0:Fix the UX bug" open>/);
  h.state.expandedSysTurns.delete('com:%9:0:Fix the UX bug');

  // Only commentary (streaming or interrupted): last commentary stays in main bubble
  const turnOnlyCom = {
    prompt: 'Still working',
    texts: ['Step 1 done', 'Step 2 running'],
    textPhases: ['commentary', 'commentary'],
    thoughts: [],
    tools: [],
    done: false,
  };
  assert.deepEqual(split(turnOnlyCom, { isStreaming: true }), {
    commentaries: ['Step 1 done'],
    mainTexts: ['Step 2 running'],
  });
  const htmlOnlyCom = h.buildTurnHtml(s, turnOnlyCom, 0, true, true, null, null, 0);
  assert.match(htmlOnlyCom, /▸ 过程播报 · 1 段/);
  assert.match(htmlOnlyCom, /class="msg-bot-wrap" data-raw="Step 2 running"/);

  // Single commentary only: no empty commentary box, stays in main bubble
  const turnSingleCom = {
    prompt: 'Interrupted early',
    texts: ['Starting now'],
    textPhases: ['commentary'],
    thoughts: [],
    tools: [],
    done: false,
  };
  assert.deepEqual(split(turnSingleCom), {
    commentaries: [],
    mainTexts: ['Starting now'],
  });
  const htmlSingleCom = h.buildTurnHtml(s, turnSingleCom, 0, true, false, null, null, 0);
  assert.doesNotMatch(htmlSingleCom, /class="commentary-box"/);
  assert.match(htmlSingleCom, /class="msg-bot-wrap" data-raw="Starting now"/);

  // No textPhases (AGY / Claude / legacy): untouched
  const turnLegacy = {
    prompt: 'Legacy turn',
    texts: ['First paragraph', 'Second paragraph'],
    thoughts: [],
    tools: [],
    done: true,
  };
  assert.deepEqual(split(turnLegacy), {
    commentaries: [],
    mainTexts: ['First paragraph', 'Second paragraph'],
  });
  const htmlLegacy = h.buildTurnHtml(s, turnLegacy, 0, true, false, null, null, 0);
  assert.doesNotMatch(htmlLegacy, /class="commentary-box"/);
  assert.match(htmlLegacy, /data-raw="First paragraph\n\nSecond paragraph"/);
});

test('key-results.js buildSourceTurn prefers last non-commentary text over first commentary', () => {
  const kr = loadKeyResultsHelpers();
  assert.ok(kr?.buildSourceTurn, 'Expected FMUX_KR.buildSourceTurn');

  const src1 = kr.buildSourceTurn({
    prompt: 'Run eval',
    texts: ['Starting eval...', 'Final accuracy: 94.2%'],
    textPhases: ['commentary', 'final_answer'],
    eventId: 'ev-1',
  });
  assert.equal(src1.textHead, 'Final accuracy: 94.2%');

  const src2 = kr.buildSourceTurn({
    prompt: 'Interrupted',
    texts: ['Checking step 1', 'Checking step 2'],
    textPhases: ['commentary', 'commentary'],
    eventId: 'ev-2',
  });
  assert.equal(src2.textHead, 'Checking step 2');

  const src3 = kr.buildSourceTurn({
    prompt: 'Legacy',
    texts: ['Intro', 'Conclusion'],
    eventId: 'ev-3',
  });
  assert.equal(src3.textHead, 'Conclusion');
});

test('codex parseCodexStatusBar supports Codex 0.179.0 spaced display names and quota labels', () => {
  const cases = [
    {
      screen: '›\n  gpt-6.3 high · 100% left · ~/fmux',
      expect: { family: 'gpt-6.3', effort: 'high', display: 'gpt-6.3 · high', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-6.3 Astra xhigh · ~ · weekly 97% left',
      expect: { family: 'gpt-6.3-astra', effort: 'xhigh', display: 'gpt-6.3-astra · xhigh', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-6.3 Astra Mini high · 90% left · ~/repo',
      expect: { family: 'gpt-6.3-astra-mini', effort: 'high', display: 'gpt-6.3-astra-mini · high', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-6.2 Astra medium · 100% left · ~/fmux',
      expect: { family: 'gpt-6.2-astra', effort: 'medium', display: 'gpt-6.2-astra · medium', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-5.6 Luna ultra · ~/fmux · main',
      expect: { family: 'gpt-5.6-luna', effort: 'ultra', display: 'gpt-5.6-luna · ultra', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-6.3 Astra (high) · 5h 82% left · ~/fmux',
      expect: { family: 'gpt-6.3-astra', effort: 'high', display: 'gpt-6.3-astra · high', fast: false, backgroundCount: 0 },
    },
    {
      screen: '›\n  GPT-6.3 Codex xhigh · 12% used · ~/fmux',
      expect: { family: 'gpt-6.3-codex', effort: 'xhigh', display: 'gpt-6.3-codex · xhigh', fast: false, backgroundCount: 0 },
    },
  ];
  for (const tc of cases) {
    assert.deepEqual(parseCodexStatusBar(tc.screen), tc.expect, `failed for: ${tc.screen}`);
  }

  const rejects = [
    'We benchmarked GPT-6.3 Astra xhigh in ~/fmux yesterday.',
    '  - GPT-6.3 Astra xhigh · ~/fmux',
    'echo GPT-6.3 Astra high · ~',
    'GPT-6.3 Astra xhigh · notes about benchmark results',
  ];
  for (const screen of rejects) {
    assert.equal(parseCodexStatusBar(screen), null, `should reject: ${screen}`);
  }
});

test('markdown.js supports CommonMark angle-bracket local links and images with spaces', () => {
  const md = loadMarkdownHelpers();
  assert.ok(md?.renderMarkdown, 'Expected FMUX_MD.renderMarkdown');

  const linkHtml = md.renderMarkdown('[工具](</home/ubuntu/depthbench/synthetic/overlay/index.html>)');
  assert.match(linkHtml, /class="md-link md-file-link"/);
  assert.match(linkHtml, /data-file-path="\/home\/ubuntu\/depthbench\/synthetic\/overlay\/index\.html"/);
  assert.match(linkHtml, /href="\/api\/file\?path=%2Fhome%2Fubuntu%2Fdepthbench%2Fsynthetic%2Foverlay%2Findex\.html"/);

  const imgHtml = md.renderMarkdown('![图](</home/ubuntu/a b.png>)');
  assert.match(imgHtml, /class="md-img clickable-img"/);
  assert.match(imgHtml, /alt="图"/);
  assert.match(imgHtml, /data-file-path="\/home\/ubuntu\/a b\.png"/);
  assert.match(imgHtml, /src="\/api\/file\?path=%2Fhome%2Fubuntu%2Fa%20b\.png"/);

  const titledLink = md.renderMarkdown('[报告](</home/ubuntu/my dir/doc.md> "report")');
  assert.match(titledLink, /class="md-link md-file-link"/);
  assert.match(titledLink, /data-file-path="\/home\/ubuntu\/my dir\/doc\.md"/);
});
