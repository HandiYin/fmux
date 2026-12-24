import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const KR_JS_PATH = path.join(ROOT, 'src/web/assets/key-results.js');
const UI_HTML_PATH = path.join(ROOT, 'src/web/ui.html');

function loadKrModule() {
  const src = fs.readFileSync(KR_JS_PATH, 'utf8');
  const ctx = {
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'key-results.js' });
  assert.ok(ctx.FMUX_KR, 'FMUX_KR must be mounted on globalThis');
  return ctx.FMUX_KR;
}

const KR = loadKrModule();
const plain = (v) => ({ ...v });

test('buildSourceTurn priority: event_id > byte_offset > abs_turn > none', () => {
  const st1 = KR.buildSourceTurn(
    { eventId: 'evt-42', byteOffset: 1024, absTurnIndex: 7, prompt: '  hello   world  ', texts: ['first reply line'] },
    { transcriptPath: '/tmp/a.jsonl', truncatedByBytes: false }
  );
  assert.equal(st1.anchorKind, 'event_id');
  assert.equal(st1.eventId, 'evt-42');
  assert.equal(st1.promptHead, 'hello world');
  assert.equal(st1.textHead, 'first reply line');
  assert.equal(st1.transcriptPath, '/tmp/a.jsonl');

  const st2 = KR.buildSourceTurn(
    { byteOffset: 2048, absTurnIndex: 7, prompt: 'p2', texts: ['t2'] },
    { transcriptPath: '/tmp/a.jsonl', truncatedByBytes: true }
  );
  assert.equal(st2.anchorKind, 'byte_offset');
  assert.equal(st2.byteOffset, 2048);

  const st3 = KR.buildSourceTurn(
    { absTurnIndex: 7, prompt: 'p3', texts: ['t3'] },
    { transcriptPath: '/tmp/a.jsonl', truncatedByBytes: false }
  );
  assert.equal(st3.anchorKind, 'abs_turn');
  assert.equal(st3.absTurnIndex, 7);

  // .zstd truncatedByBytes=true without eventId/byteOffset MUST be anchorKind: 'none'
  const st4 = KR.buildSourceTurn(
    { absTurnIndex: 7, prompt: 'zstd prompt', texts: ['zstd reply'] },
    { transcriptPath: '/tmp/session.jsonl.zstd', truncatedByBytes: true }
  );
  assert.equal(st4.anchorKind, 'none');

  // No anchor fields at all
  const st5 = KR.buildSourceTurn({ prompt: 'plain', texts: ['reply'] });
  assert.equal(st5.anchorKind, 'none');
});

test('resolveSourceTurnIndex handles window drift via event_id and abs_turn', () => {
  const anchor = KR.buildSourceTurn(
    { eventId: 'evt-10', absTurnIndex: 10, prompt: 'Run eval', texts: ['Report saved to out.md'] },
    { transcriptPath: '/tmp/t.jsonl', truncatedByBytes: false }
  );
  // Turn 10 drifted down to index 5 in the displayed window
  const windowTurns = Array.from({ length: 8 }, (_, idx) => ({
    eventId: idx === 5 ? 'evt-10' : `evt-${idx + 5}`,
    absTurnIndex: idx + 5,
    prompt: idx === 5 ? 'Run eval' : `Other ${idx}`,
    texts: [idx === 5 ? 'Report saved to out.md' : `Reply ${idx}`],
  }));

  const res = KR.resolveSourceTurnIndex(windowTurns, anchor, { transcriptPath: '/tmp/t.jsonl' });
  assert.deepEqual(plain(res), { found: true, index: 5 });

  // Duplicate eventId -> ambiguous
  const dup = [...windowTurns, { eventId: 'evt-10', prompt: 'dup', texts: ['dup'] }];
  assert.deepEqual(plain(KR.resolveSourceTurnIndex(dup, anchor, { transcriptPath: '/tmp/t.jsonl' })), { found: false, reason: 'ambiguous' });
});

test('resolveSourceTurnIndex critical regression: identical duplicate tail after turn 0 slides out MUST return found:false', () => {
  const dupPrompt = 'Generate the video preview';
  const dupReply = 'Done! See [demo.mp4](/tmp/demo.mp4)';

  // Original turn 0 had absTurnIndex 0, no eventId, no byteOffset
  const anchorAbs = KR.buildSourceTurn(
    { absTurnIndex: 0, prompt: dupPrompt, texts: [dupReply] },
    { transcriptPath: '/tmp/s.jsonl', truncatedByBytes: false }
  );
  assert.equal(anchorAbs.anchorKind, 'abs_turn');

  // 80-turn window after turn 0 slid out; last turn has IDENTICAL prompt/reply/link
  const shiftedWindow = Array.from({ length: 80 }, (_, idx) => ({
    absTurnIndex: idx + 20, // starts at 20, turn 0 is gone!
    prompt: idx === 79 ? dupPrompt : `Task ${idx + 20}`,
    texts: [idx === 79 ? dupReply : `Answer ${idx + 20}`],
  }));

  const r1 = KR.resolveSourceTurnIndex(shiftedWindow, anchorAbs, {
    transcriptPath: '/tmp/s.jsonl',
    truncatedByBytes: false,
  });
  assert.equal(r1.found, false);
  assert.equal(r1.reason, 'expired');

  // Same scenario with anchorKind: 'none' -> MUST NOT match duplicate tail by text/link!
  const anchorNone = KR.buildSourceTurn(
    { prompt: dupPrompt, texts: [dupReply] },
    { transcriptPath: '/tmp/s.jsonl.zstd', truncatedByBytes: true }
  );
  const r2 = KR.resolveSourceTurnIndex(shiftedWindow, anchorNone, {
    transcriptPath: '/tmp/s.jsonl.zstd',
    truncatedByBytes: true,
  });
  assert.equal(r2.found, false);
  assert.equal(r2.reason, 'no_anchor');

  // abs_turn with truncatedByBytes=true -> MUST return truncated
  const r3 = KR.resolveSourceTurnIndex(
    [{ absTurnIndex: 0, prompt: dupPrompt, texts: [dupReply] }],
    anchorAbs,
    { transcriptPath: '/tmp/s.jsonl', truncatedByBytes: true }
  );
  assert.deepEqual(plain(r3), { found: false, reason: 'truncated' });
});

test('resolveSourceTurnIndex rejects byte_offset when text mismatches or transcriptPath differs', () => {
  const anchor = KR.buildSourceTurn(
    { byteOffset: 4096, prompt: 'Original question', texts: ['Original answer'] },
    { transcriptPath: '/tmp/log1.jsonl' }
  );
  assert.equal(anchor.anchorKind, 'byte_offset');

  // Rewritten file: same byteOffset, different text
  const rewritten = [{ byteOffset: 4096, prompt: 'Completely different', texts: ['New answer'] }];
  assert.deepEqual(
    plain(KR.resolveSourceTurnIndex(rewritten, anchor, { transcriptPath: '/tmp/log1.jsonl' })),
    { found: false, reason: 'expired' }
  );

  // Different transcriptPath
  const sameContent = [{ byteOffset: 4096, prompt: 'Original question', texts: ['Original answer'] }];
  assert.deepEqual(
    plain(KR.resolveSourceTurnIndex(sameContent, anchor, { transcriptPath: '/tmp/log2.jsonl' })),
    { found: false, reason: 'expired' }
  );

  // Matching transcriptPath, byteOffset, and prefix
  assert.deepEqual(
    plain(KR.resolveSourceTurnIndex(sameContent, anchor, { transcriptPath: '/tmp/log1.jsonl' })),
    { found: true, index: 0 }
  );
});

test('canJumpToSourceSession requires joint projectId + krSessionId match', () => {
  const sessions = [
    { key: 'tmux-1', name: 'worker-a', projectId: 'proj-1', krSessionId: 'sid-100' },
    { key: 'tmux-2', name: 'old-name', projectId: 'proj-2', krSessionId: 'sid-200' },
  ];

  // Exact match
  const ok = KR.canJumpToSourceSession(
    { projectId: 'proj-1', sessionId: 'sid-100', sessionName: 'renamed-earlier' },
    sessions
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.session.key, 'tmux-1');

  // Reassigned to another project -> reject!
  assert.deepEqual(
    plain(KR.canJumpToSourceSession({ projectId: 'proj-1', sessionId: 'sid-200', sessionName: 'old-name' }, sessions)),
    { ok: false, reason: 'moved_or_archived' }
  );

  // Mutable session name reused with different krSessionId -> reject!
  assert.deepEqual(
    plain(KR.canJumpToSourceSession({ projectId: 'proj-1', sessionId: 'sid-999', sessionName: 'worker-a' }, sessions)),
    { ok: false, reason: 'moved_or_archived' }
  );

  // Standalone session matching empty projectId
  const standalone = [{ key: 'tmux-3', name: 'solo', projectId: '', krSessionId: 'sid-300' }];
  assert.equal(KR.canJumpToSourceSession({ projectId: '', sessionId: 'sid-300' }, standalone).ok, true);
  assert.equal(KR.canJumpToSourceSession({ projectId: 'proj-1', sessionId: 'sid-300' }, standalone).ok, false);
});

test('isSafeTargetUrl blocks javascript:/data:/vbscript: and allows safe http(s) / local paths', () => {
  assert.equal(KR.isSafeTargetUrl('https://example.com/a', 'url'), true);
  assert.equal(KR.isSafeTargetUrl('http://example.com/a', 'url'), true);
  assert.equal(KR.isSafeTargetUrl('javascript:alert(1)', 'url'), false);
  assert.equal(KR.isSafeTargetUrl('JAVASCRIPT:alert(1)', ''), false);
  assert.equal(KR.isSafeTargetUrl('data:text/html,<script>alert(1)</script>', 'url'), false);
  assert.equal(KR.isSafeTargetUrl('data:image/png;base64,abc', 'file'), false);
  assert.equal(KR.isSafeTargetUrl('vbscript:msgbox(1)', ''), false);
  assert.equal(KR.isSafeTargetUrl('http://127.0.0.1:8080/report.html', 'local_url'), true);
  assert.equal(KR.isSafeTargetUrl('http://evil.com:8080/report.html', 'local_url'), false);
  assert.equal(KR.isSafeTargetUrl('/home/ubuntu/fmux/README.md', 'file'), true);
});

test('extractLinksFromTurnElement extracts and deduplicates files, images, local URLs, and external links', () => {
  const mkEl = (attrs = {}, text = '') => ({
    textContent: text,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
  });
  const turnEl = {
    querySelectorAll(sel) {
      if (sel === 'a[data-file-path]') {
        return [
          mkEl({ 'data-file-path': '/repo/demo.mp4', 'data-file-cwd': '/repo' }, 'demo.mp4'),
          mkEl({ 'data-file-path': '/repo/demo.mp4', 'data-file-cwd': '/repo' }, 'demo duplicate'),
        ];
      }
      if (sel === 'img.clickable-img') {
        return [
          mkEl({ 'data-file-path': '/repo/plot.png', alt: 'loss curve' }),
          mkEl({ src: 'javascript:alert(1)', alt: 'bad img' }),
        ];
      }
      if (sel === 'a[data-local-url]') {
        return [
          mkEl({ 'data-local-url': 'http://127.0.0.1:3000/vis' }, 'Local Vis'),
          mkEl({ 'data-local-url': 'http://attacker.com/vis' }, 'Bad Local'),
        ];
      }
      if (sel === 'a.md-link[href^="http"]') {
        return [
          mkEl({ href: 'https://arxiv.org/abs/2401.00001' }, 'Paper'),
          mkEl({ href: 'https://example.com/dup', 'data-file-path': '/repo/x' }, 'skip'),
        ];
      }
      return [];
    },
  };
  const items = KR.extractLinksFromTurnElement(turnEl, { cwd: '/repo' });
  assert.equal(items.length, 4);
  assert.equal(items[0].targetType, 'file');
  assert.equal(items[0].kind, 'video');
  assert.equal(items[1].targetType, 'file');
  assert.equal(items[1].kind, 'image');
  assert.equal(items[2].targetType, 'local_url');
  assert.equal(items[3].targetType, 'url');
});

test('ui.html structural contract for Key Results dual entry points', () => {
  const html = fs.readFileSync(UI_HTML_PATH, 'utf8');

  // Script load order: key-results.js before projects.js and app.js
  const idxKrScript = html.indexOf('<script src="/assets/key-results.js"></script>');
  const idxProjScript = html.indexOf('<script src="/assets/projects.js"></script>');
  const idxAppScript = html.indexOf('<script src="/assets/app.js"></script>');
  assert.ok(idxKrScript > -1, 'key-results.js script tag missing');
  assert.ok(idxKrScript < idxProjScript, 'key-results.js must load before projects.js');
  assert.ok(idxKrScript < idxAppScript, 'key-results.js must load before app.js');

  // No new tab added to top-level mode-nav (remains 01 SESSIONS, 02 GPU, 03 PAPERS)
  const navMatch = html.match(/<nav class="mode-nav">([\s\S]*?)<\/nav>/);
  assert.ok(navMatch, 'mode-nav missing');
  const modeBtns = navMatch[1].match(/class="mode-btn/g) || [];
  assert.equal(modeBtns.length, 3, 'must NOT add a top-level mode-nav tab');

  // Project Hub: #projKrCard between .proj-hub-head and #projTeamCard
  const idxHubHead = html.indexOf('class="proj-hub-head"');
  const idxProjKr = html.indexOf('id="projKrCard"');
  const idxProjTeam = html.indexOf('id="projTeamCard"');
  assert.ok(idxHubHead > -1 && idxProjKr > idxHubHead && idxProjKr < idxProjTeam, '#projKrCard must be placed between .proj-hub-head and #projTeamCard');

  // Session Top: #krToggleBtn with #krBtnCnt in ws-actions, #wsmKr in wsMenuPopover
  const idxWsBar = html.indexOf('id="wsBar"');
  const idxKrToggle = html.indexOf('id="krToggleBtn"');
  const idxKrBtnCnt = html.indexOf('id="krBtnCnt"');
  const idxOutlineBtn = html.indexOf('id="outlineBtn"');
  assert.ok(idxWsBar > -1 && idxKrToggle > idxWsBar && idxKrToggle < idxOutlineBtn && idxKrBtnCnt > idxKrToggle);
  assert.ok(html.includes('id="wsmKr"'), '#wsmKr mobile menu mirror missing');

  // Session Strip: #krSessionStrip between #hlBar and .panel-wrap
  const idxHlBar = html.indexOf('id="hlBar"');
  const idxStrip = html.indexOf('id="krSessionStrip"');
  const idxPanelWrap = html.indexOf('class="panel-wrap"');
  assert.ok(idxHlBar > -1 && idxStrip > idxHlBar && idxStrip < idxPanelWrap, '#krSessionStrip must sit between #hlBar and .panel-wrap');

  // #fileModal save button next to #fmCopyBtn
  const idxFmCopy = html.indexOf('id="fmCopyBtn"');
  const idxFmSaveKr = html.indexOf('id="fmSaveKrBtn"');
  assert.ok(idxFmCopy > -1 && idxFmSaveKr > idxFmCopy, '#fmSaveKrBtn must be in #fileModal actions next to #fmCopyBtn');
});

test('P1-1: syncState clears stale items immediately on same-key projectId reassignment and drops out-of-order async responses', async () => {
  const kr = loadKrModule();
  const deferreds = [];
  let curSess = { key: 'tmux-1', projectId: 'proj-A', krSessionId: 'sid-1', name: 's1' };
  const st = {
    sessions: [curSess],
    projects: [],
    selectedProjectId: '',
    keyResultsVersion: 1,
    keyResultCounts: { byProject: {}, bySession: {} },
  };
  kr.init({
    api: (url) => new Promise((resolve, reject) => deferreds.push({ url, resolve, reject })),
    getState: () => st,
    getSelectedSession: () => curSess,
    getSessionCache: () => null,
  });

  // Open session bar -> triggers first fetch for proj-A
  kr.toggleSessionBar();
  assert.equal(deferreds.length, 1);
  assert.match(deferreds[0].url, /projectId=proj-A/);
  deferreds[0].resolve({ items: [{ id: 'kr-A', title: 'Old A' }], counts: { session: 1, project: 0, total: 1 } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(kr.getUiState().sessionItems.length, 1);
  assert.equal(kr.getUiState().sessionItems[0].id, 'kr-A');

  // Reassign SAME tmux key to proj-B (key unchanged!)
  curSess = { key: 'tmux-1', projectId: 'proj-B', krSessionId: 'sid-1', name: 's1' };
  st.sessions = [curSess];
  kr.syncState(st);

  // Immediately cleared before proj-B response arrives!
  assert.equal(kr.getUiState().sessionItems.length, 0);
  assert.equal(kr.getUiState().sessionCounts.total, 0);
  assert.equal(deferreds.length, 2);
  assert.match(deferreds[1].url, /projectId=proj-B/);

  // Simulate rapid switch to standalone (no projectId) before proj-B resolves
  curSess = { key: 'tmux-1', projectId: '', krSessionId: 'sid-1', name: 's1' };
  st.sessions = [curSess];
  kr.syncState(st);
  assert.equal(kr.getUiState().sessionScope, 'session');
  assert.equal(deferreds.length, 3);

  // Resolve newer standalone request FIRST
  deferreds[2].resolve({ items: [{ id: 'kr-solo', title: 'Solo' }], counts: { session: 1, project: 0, total: 1 } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(kr.getUiState().sessionItems[0]?.id, 'kr-solo');

  // Now stale proj-B response arrives LATE -> MUST be discarded!
  deferreds[1].resolve({ items: [{ id: 'kr-B-stale', title: 'Stale B' }], counts: { session: 9, project: 0, total: 9 } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(kr.getUiState().sessionItems.length, 1);
  assert.equal(kr.getUiState().sessionItems[0].id, 'kr-solo');
  assert.equal(kr.getUiState().sessionCounts.total, 1);
});

test('P1-1: fetchProjectItems discards stale out-of-order responses after switching projects', async () => {
  const kr = loadKrModule();
  const deferreds = [];
  const st = {
    sessions: [],
    projects: [],
    selectedProjectId: 'proj-1',
    keyResultsVersion: 1,
    keyResultCounts: { byProject: {}, bySession: {} },
  };
  kr.init({
    api: (url) => new Promise((resolve, reject) => deferreds.push({ url, resolve, reject })),
    getState: () => st,
    getSelectedSession: () => null,
    getSessionCache: () => null,
  });

  const p1 = kr.fetchProjectItems();
  assert.equal(deferreds.length, 1);
  assert.match(deferreds[0].url, /projectId=proj-1/);

  // Switch to proj-2 before proj-1 finishes
  st.selectedProjectId = 'proj-2';
  kr.syncState(st);
  assert.equal(kr.getUiState().projItems.length, 0);

  const p2 = kr.fetchProjectItems();
  assert.equal(deferreds.length, 2);
  assert.match(deferreds[1].url, /projectId=proj-2/);

  // proj-2 resolves first
  deferreds[1].resolve({ items: [{ id: 'kr-p2', title: 'Proj 2' }], counts: { session: 0, project: 1, total: 1 } });
  await p2;
  assert.equal(kr.getUiState().projItems[0]?.id, 'kr-p2');

  // proj-1 resolves late -> MUST be discarded!
  deferreds[0].resolve({ items: [{ id: 'kr-p1-stale', title: 'Stale Proj 1' }], counts: { session: 0, project: 5, total: 5 } });
  await p1;
  assert.equal(kr.getUiState().projItems.length, 1);
  assert.equal(kr.getUiState().projItems[0].id, 'kr-p2');
});

test('P1-2: Project Hub denies jump when anchor is none or expired (cached and uncached turns)', async () => {
  const kr = loadKrModule();
  const sess = { key: 'tmux-h1', projectId: 'proj-h', krSessionId: 'sid-h1', name: 'worker-h' };
  const caches = new Map();
  let jumpedCount = 0;
  const st = {
    sessions: [sess],
    projects: [],
    selectedProjectId: 'proj-h',
    keyResultsVersion: 1,
    keyResultCounts: { byProject: {}, bySession: {} },
  };
  kr.init({
    api: async (url) => {
      if (url === '/api/session/tmux-h1/turns') {
        return {
          transcriptPath: '/tmp/h1.jsonl',
          truncatedByBytes: false,
          omittedTurns: 50,
          turns: [{ eventId: 'evt-999', prompt: 'later', texts: ['later reply'] }],
        };
      }
      return { items: [], counts: { session: 0, project: 0, total: 0 } };
    },
    getState: () => st,
    getSelectedSession: () => null,
    getSessionCache: (k) => {
      if (!caches.has(k)) caches.set(k, {});
      return caches.get(k);
    },
    jumpToSessionTurn: async () => { jumpedCount++; },
  });

  // 1) anchorKind === 'none' -> MUST return canJump: false in Project Hub
  const noAnchorItem = {
    id: 'kr-no-anchor',
    projectId: 'proj-h',
    sessionId: 'sid-h1',
    sourceTurn: { anchorKind: 'none' },
  };
  assert.equal(kr.evaluateItemJump(noAnchorItem, { fromProject: true }).canJump, false);
  const resNo = await kr.jumpToItemSource(noAnchorItem, { fromProject: true });
  assert.equal(resNo.jumped, false);
  assert.equal(jumpedCount, 0);

  // 2) Uncached turns with event_id anchor -> click fetches turns, detects expired anchor, refuses jump & caches turns
  const expiredItem = {
    id: 'kr-expired',
    projectId: 'proj-h',
    sessionId: 'sid-h1',
    sourceTurn: { anchorKind: 'event_id', eventId: 'evt-001', transcriptPath: '/tmp/h1.jsonl' },
  };
  assert.equal(kr.evaluateItemJump(expiredItem, { fromProject: true }).needsFetchTurns, true);
  const resExp = await kr.jumpToItemSource(expiredItem, { fromProject: true });
  assert.equal(resExp.jumped, false);
  assert.equal(jumpedCount, 0);

  // 3) Now turns are cached -> evaluateItemJump MUST return canJump: false directly!
  assert.equal(kr.evaluateItemJump(expiredItem, { fromProject: true }).canJump, false);

  // 4) Valid event_id in cached turns -> allowed and jumps to exact index 0!
  const validItem = {
    id: 'kr-valid',
    projectId: 'proj-h',
    sessionId: 'sid-h1',
    sourceTurn: { anchorKind: 'event_id', eventId: 'evt-999', transcriptPath: '/tmp/h1.jsonl' },
  };
  const evalOk = kr.evaluateItemJump(validItem, { fromProject: true });
  assert.equal(evalOk.canJump, true);
  assert.equal(evalOk.turnIndex, 0);
  const resOk = await kr.jumpToItemSource(validItem, { fromProject: true });
  assert.equal(resOk.jumped, true);
  assert.equal(jumpedCount, 1);
});

test('P1-2 race guard: delayed Hub jump discards response on project switch, reassign, or instance replacement', async () => {
  const makeFixture = () => {
    const kr = loadKrModule();
    const sess = { key: 'tmux-r1', projectId: 'proj-1', krSessionId: 'sid-1', name: 'worker-r' };
    const caches = new Map();
    const jumps = [];
    const deferred = {};
    const st = {
      sessions: [sess],
      projects: [],
      selectedProjectId: 'proj-1',
      keyResultsVersion: 1,
      keyResultCounts: { byProject: {}, bySession: {} },
    };
    const item = {
      id: 'kr-race',
      projectId: 'proj-1',
      sessionId: 'sid-1',
      sourceTurn: { anchorKind: 'event_id', eventId: 'evt-7', transcriptPath: '/tmp/r1.jsonl' },
    };
    kr.init({
      api: (url) => {
        if (url === '/api/session/tmux-r1/turns') {
          return new Promise((resolve, reject) => {
            deferred.resolve = resolve;
            deferred.reject = reject;
          });
        }
        return Promise.resolve({ items: [], counts: { session: 0, project: 0, total: 0 } });
      },
      getState: () => st,
      getSelectedSession: () => null,
      getSessionCache: (k) => {
        if (!caches.has(k)) caches.set(k, {});
        return caches.get(k);
      },
      jumpToSessionTurn: async (s, idx) => { jumps.push({ key: s.key, idx }); },
    });
    kr.syncState(st);
    const turnsPayload = {
      transcriptPath: '/tmp/r1.jsonl',
      truncatedByBytes: false,
      turns: [{ eventId: 'evt-7', prompt: 'p', texts: ['r'] }],
    };
    return { kr, st, caches, jumps, deferred, item, turnsPayload };
  };

  // 1) Project Hub switched to another project while turns fetch is in flight
  {
    const f = makeFixture();
    const p = f.kr.jumpToItemSource(f.item, { fromProject: true });
    f.st.selectedProjectId = 'proj-2';
    f.kr.syncState(f.st);
    f.deferred.resolve(f.turnsPayload);
    const out = await p;
    assert.equal(out.jumped, false);
    assert.equal(out.stale, true);
    assert.equal(f.jumps.length, 0);
    assert.equal(f.caches.get('tmux-r1')?.turns, undefined);
  }

  // 2) Same-key session reassigned to another project while turns fetch is in flight
  {
    const f = makeFixture();
    const p = f.kr.jumpToItemSource(f.item, { fromProject: true });
    f.st.sessions = [{ key: 'tmux-r1', projectId: 'proj-other', krSessionId: 'sid-1', name: 'worker-r' }];
    f.deferred.resolve(f.turnsPayload);
    const out = await p;
    assert.equal(out.jumped, false);
    assert.equal(out.stale, true);
    assert.equal(f.jumps.length, 0);
    assert.equal(f.caches.get('tmux-r1')?.turns, undefined);
  }

  // 3) Same-key session replaced by new instance (new krSessionId) while turns fetch is in flight
  {
    const f = makeFixture();
    const p = f.kr.jumpToItemSource(f.item, { fromProject: true });
    f.st.sessions = [{ key: 'tmux-r1', projectId: 'proj-1', krSessionId: 'sid-NEW', name: 'worker-r' }];
    f.deferred.resolve(f.turnsPayload);
    const out = await p;
    assert.equal(out.jumped, false);
    assert.equal(out.stale, true);
    assert.equal(f.jumps.length, 0);
    assert.equal(f.caches.get('tmux-r1')?.turns, undefined);
  }

  // 4) Normal unchanged Hub delayed jump writes cache and hits exact turn index
  {
    const f = makeFixture();
    const p = f.kr.jumpToItemSource(f.item, { fromProject: true });
    f.deferred.resolve(f.turnsPayload);
    const out = await p;
    assert.equal(out.jumped, true);
    assert.equal(out.turnIndex, 0);
    assert.equal(f.jumps.length, 1);
    assert.equal(f.jumps[0].idx, 0);
    assert.ok(Array.isArray(f.caches.get('tmux-r1')?.turns));
  }
});
