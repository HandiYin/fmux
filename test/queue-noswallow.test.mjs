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
