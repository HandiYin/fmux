import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('SessionQueueManager prevents false eviction on non-user transcript growth, avoids duplicate paste while busy, recovers [Pasted text], and persists queued items across restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qhard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' })}\n`);

  const s = session({ key: '%1', name: 'agy-main', tmuxSession: 'agy-main', kind: 'agy', status: 'idle', transcript });
  const h = harness({ sessions: [s] });
  const delivered = [];
  const keysSent = [];
  let liveScreen = '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.tmux.capture = async () => liveScreen;
  h.router.tmux.sendKeys = async (key, keys) => { keysSent.push([key, keys]); };
  h.router.deliver = async (_sess, text) => { delivered.push(text); return true; };

  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60, stateDir: dir });
  t.after(() => qm.close());

  // 1) Non-user bytes (PLANNER_RESPONSE / SYSTEM_MESSAGE) grow transcript WITHOUT USER_INPUT ->
  //    MUST NOT falsely think the prompt was consumed! Must recover via retry / preserve!
  await qm.enqueueOrSend(s, '千万不要因为系统日志增长就把我这条消息吞掉');
  assert.equal(delivered.length, 1);
  // Append non-user PLANNER_RESPONSE bytes right after inject
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'old turn finished', status: 'DONE', tool_calls: [] })}\n`);
  s.status = 'idle';
  qm.onTurnEnd(s);
  await sleep(160);
  assert.equal(delivered.length, 2, 'must retry when only non-user bytes grew transcript');
  const qAfterNonUser = qm.serialize(s);
  assert.equal(qAfterNonUser.length, 1);
  assert.equal(qAfterNonUser[0].state, 'queued', 'must preserve unconfirmed message rather than swallowing it');
  await qm.applyAction(s, { action: 'clear', all: true });

  // 2) Collapsed `[Pasted text #1 +5 lines]` sitting unsubmitted in bottom `>` box ->
  //    MUST send ONLY Enter (no duplicate paste)!
  delivered.length = 0;
  keysSent.length = 0;
  s.status = 'idle';
  liveScreen = '────────\n> [Pasted text #1 +5 lines]\n────────\n? for shortcuts    Gemini 4 Neon · high';
  await qm.enqueueOrSend(s, '多行长粘贴测试内容第一行\n第二行\n第三行');
  assert.equal(delivered.length, 1);
  await sleep(95);
  assert.equal(delivered.length, 1, 'must NOT double-paste when collapsed [Pasted text] is in input box');
  assert.equal(keysSent.length, 1);
  assert.deepEqual(keysSent[0], ['%1', ['enter']]);
  await qm.applyAction(s, { action: 'clear', all: true });

  // 3) Prompt injected while TUI is visibly working (Braille spinner / esc to cancel) ->
  //    MUST NOT duplicate-paste while turn is still running!
  delivered.length = 0;
  s.status = 'working';
  liveScreen = '⣻  Running command...\n────────\n>\n────────\nesc to cancel    Gemini 4 Neon · xhigh';
  await qm.enqueueOrSend(s, '这条在运行中强制注入不应被重复粘贴四遍', { immediate: true });
  assert.equal(delivered.length, 1);
  await sleep(160);
  assert.equal(delivered.length, 1, 'must NEVER duplicate-paste while TUI is still working');
  // Once turn ends and USER_INPUT actually lands, queue reconciles cleanly to empty
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n这条在运行中强制注入不应被重复粘贴四遍\n</USER_REQUEST>' })}\n`);
  s.status = 'idle';
  qm.onTurnEnd(s);
  assert.deepEqual(qm.serialize(s), []);

  // 4) Queued items persist to `queues.json` across daemon restart!
  s.status = 'working';
  await qm.enqueueOrSend(s, '重启 fmux 后也绝对不能丢的排队消息');
  assert.equal(qm.serialize(s).length, 1);
  qm.close();

  const qmReloaded = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60, stateDir: dir });
  t.after(() => qmReloaded.close());
  const restored = qmReloaded.serialize(s);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].text, '重启 fmux 后也绝对不能丢的排队消息');
  assert.equal(restored[0].state, 'queued');
});

test('WebMUX UI removes Heartbeat & Goals tabs and renders 01 SESSIONS + 02 GPU with Volcano A100/A800 sections', async (t) => {
  const h = harness({ sessions: [session()] });
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'ui2-tok', quotaProbe: false };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());

  const html = await (await fetch(`http://127.0.0.1:${web.port}/`, {
    headers: { Authorization: 'Bearer ui2-tok' },
  })).text();
  assert.doesNotMatch(html, /data-mode="heartbeat"/);
  assert.doesNotMatch(html, /data-mode="goals"/);
  assert.doesNotMatch(html, /id="viewHeartbeat"/);
  assert.doesNotMatch(html, /id="viewGoals"/);
  assert.match(html, /data-mode="sessions"/);
  assert.match(html, /data-mode="gpu"/);
  assert.match(html, /id="gpuVolcQueues"/);
  assert.match(html, /id="gpuVolcLive"/);
});

test('P0 #02: queue enforces strict 1-to-1 matching, rejects 16-char prefix collisions, and serialize() is read-only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-q02-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');

  const s = session({ key: '%2', name: 'agy-q02', tmuxSession: 'agy-q02', kind: 'agy', status: 'idle', transcript });
  const h = harness({ sessions: [s] });
  const delivered = [];
  h.router.tmux.capture = async () => '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.deliver = async (_sess, text) => { delivered.push(text); return true; };

  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm.close());

  const prefix = 'SAME_PREFIX_1234567890_';
  await qm.enqueueOrSend(s, `${prefix}ALPHA_UNIQUE_END`, { immediate: true });
  await qm.enqueueOrSend(s, `${prefix}BETA_UNIQUE_END`, { immediate: true });
  assert.equal(qm.serialize(s).length, 2);

  // Only BETA enters transcript -> ALPHA must NOT be deleted by prefix collision or FIFO progression!
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>\n${prefix}BETA_UNIQUE_END\n</USER_REQUEST>` })}\n`);
  // serialize() MUST be strictly read-only (does not delete even BETA before reconcile)
  assert.equal(qm.serialize(s).length, 2);
  qm.reconcile(s);
  const left = qm.serialize(s);
  assert.equal(left.length, 1);
  assert.equal(left[0].text, `${prefix}ALPHA_UNIQUE_END`);

  // Unrelated user message must NOT evict ALPHA
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\ncompletely unrelated\n</USER_REQUEST>' })}\n`);
  qm.reconcile(s);
  assert.equal(qm.serialize(s).length, 1);

  // Identical duplicate items: 1 matching transcript segment confirms AT MOST 1 item
  await qm.applyAction(s, { action: 'clear', all: true });
  await qm.enqueueOrSend(s, 'DUPLICATE_EXACT_MESSAGE', { immediate: true });
  await qm.enqueueOrSend(s, 'DUPLICATE_EXACT_MESSAGE', { immediate: true });
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nDUPLICATE_EXACT_MESSAGE\n</USER_REQUEST>' })}\n`);
  qm.reconcile(s);
  assert.equal(qm.serialize(s).length, 1, 'single receipt must confirm at most one identical item');
});

test('P0 #03: withdrawn item during async capture is not delivered and auto enqueue never unpauses STOP', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-q03-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');

  const s = session({ key: '%3', name: 'agy-q03', tmuxSession: 'agy-q03', kind: 'agy', status: 'idle', transcript });
  const h = harness({ sessions: [s] });
  const delivered = [];
  let releaseCapture = null;
  h.router.tmux.capture = () => new Promise((resolve) => { releaseCapture = resolve; });
  h.router.deliver = async (_sess, text) => { delivered.push(text); return true; };

  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm.close());

  const sendPromise = qm.enqueueOrSend(s, 'WITHDRAW_ME_BEFORE_CAPTURE_RESOLVES');
  // Wait a microtask so inject enters tmux.capture
  await sleep(15);
  const itemId = qm.serialize(s)[0].id;
  await qm.applyAction(s, { action: 'remove', id: itemId });
  releaseCapture('────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high');
  await sendPromise;
  assert.equal(delivered.length, 0, 'withdrawn item must never be sent after async capture resolves');

  // Auto message after STOP pause must NOT clear paused flag or send old queued item
  s.status = 'working';
  await qm.enqueueOrSend(s, 'OLD_PAUSED_ITEM');
  qm.onSessionStopped(s.key);
  assert.equal(qm.isPaused(s), true);

  s.status = 'idle';
  await qm.enqueueOrSend(s, 'AUTO_NOTICE_AFTER_STOP', { humanOrigin: false });
  assert.equal(qm.isPaused(s), true, 'auto notice must not clear user STOP pause');
  assert.equal(delivered.length, 0, 'paused items must stay paused when auto notice arrives');
});

test('C-11 #1: consumedSegs persists across multiple reconcile() calls and exact matching rejects substring "执行" in "不要执行"', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qc11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');

  const s = session({ key: '%4', name: 'agy-qc11', tmuxSession: 'agy-qc11', kind: 'agy', status: 'idle', transcript });
  const h = harness({ sessions: [s] });
  h.router.tmux.capture = async () => '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.deliver = async () => true;

  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm.close());

  // Two identical injections at the same baseSize with only 1 user segment:
  // two consecutive reconcile() calls must consume AT MOST 1 item.
  await qm.enqueueOrSend(s, 'REPEAT_SAME_OFFSET', { immediate: true });
  await qm.enqueueOrSend(s, 'REPEAT_SAME_OFFSET', { immediate: true });
  assert.equal(qm.serialize(s).length, 2);
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nREPEAT_SAME_OFFSET\n</USER_REQUEST>' })}\n`);
  assert.equal(qm.reconcile(s), true);
  assert.equal(qm.serialize(s).length, 1, 'first reconcile must confirm exactly 1 item');
  assert.equal(qm.reconcile(s), false);
  assert.equal(qm.serialize(s).length, 1, 'second reconcile must NOT re-consume the same segment');

  // Appending a 2nd matching user segment clears the 2nd item.
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nREPEAT_SAME_OFFSET\n</USER_REQUEST>' })}\n`);
  assert.equal(qm.reconcile(s), true);
  assert.equal(qm.serialize(s).length, 0, 'second user segment must confirm the 2nd item');

  // Short prompt "执行" MUST NOT match "不要执行".
  await qm.enqueueOrSend(s, '执行', { immediate: true });
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n不要执行\n</USER_REQUEST>' })}\n`);
  assert.equal(qm.reconcile(s), false);
  assert.equal(qm.serialize(s).length, 1, '"执行" must never falsely match "不要执行"');
});

test('C-11 R2 #1: >128-char prompts with identical 128-char prefix and 16-char suffix but different middle NEVER collide', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qr2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');

  const s = session({ key: '%5', name: 'agy-qr2', tmuxSession: 'agy-qr2', kind: 'agy', status: 'idle', transcript });
  const h = harness({ sessions: [s] });
  h.router.tmux.capture = async () => '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.deliver = async () => true;

  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm.close());

  const prefix128 = 'P'.repeat(128);
  const suffix16 = 'S'.repeat(16);
  const allowMsg = `${prefix128}允许部署${suffix16}`;
  const forbidMsg = `${prefix128}禁止部署${suffix16}`;
  await qm.enqueueOrSend(s, allowMsg, { immediate: true });
  await qm.enqueueOrSend(s, forbidMsg, { immediate: true });
  assert.equal(qm.serialize(s).length, 2);

  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>\n${forbidMsg}\n</USER_REQUEST>` })}\n`);
  assert.equal(qm.reconcile(s), true);
  const left = qm.serialize(s);
  assert.equal(left.length, 1, 'only exact matching forbidMsg should be confirmed');
  assert.equal(left[0].text, allowMsg, 'allowMsg with identical 128-prefix and 16-suffix MUST stay unconfirmed');
});

test('C-11 R2 #2: item.meta (taskId/dispatchId) persists across SessionQueueManager restart and triggers onItemInjected', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qmeta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');

  const s = session({ key: '%6', name: 'agy-qmeta', tmuxSession: 'agy-qmeta', kind: 'agy', status: 'working', transcript });
  const h = harness({ sessions: [s] });
  h.router.tmux.capture = async () => '────────\n>\n────────\n? for shortcuts    Gemini 4 Neon · high';
  h.router.deliver = async () => true;

  const qm1 = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  await qm1.enqueueOrSend(s, 'TASK_B_PAYLOAD', { meta: { taskId: 'T-02', dispatchId: 'd-02' } });
  assert.equal(qm1.serialize(s).length, 1);
  qm1.close();

  const injectedEvents = [];
  const qm2 = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 0, stateDir: dir });
  t.after(() => qm2.close());
  qm2.setOnItemInjected((sess, item) => injectedEvents.push({ key: sess.key, meta: item.meta }));
  s.status = 'idle';
  await qm2.maybeFlush(s);
  assert.equal(injectedEvents.length, 1, 'onItemInjected must fire after restart flush');
  assert.deepEqual(injectedEvents[0], { key: '%6', meta: { taskId: 'T-02', dispatchId: 'd-02' } });
});
