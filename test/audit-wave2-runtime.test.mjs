import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createAgyAdapter } from '../src/agy.mjs';
import { applyTaskEvent, runningTasks } from '../src/agy-tasks.mjs';
import { finishedCard } from '../src/cards.mjs';
import { CodexBindingStore } from '../src/codex-bindings.mjs';
import { createCodexLocator } from '../src/codex-transcript.mjs';
import { readTailSliceWithMeta } from '../src/jsonl.mjs';
import { ManagedRegistry } from '../src/managed-registry.mjs';
import { Registry } from '../src/registry.mjs';
import { Tail, adapters, lastExchange, lastTurnsWithMeta } from '../src/transcript.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';

function makeTmpDir(prefix = 'fmux-wave2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeStore() {
  const data = new Map();
  return {
    get: (k) => data.get(k),
    set: (k, v) => { data.set(k, structuredClone(v)); },
    flush: () => {},
  };
}

function makeFakeTmux(pane, screenRef = { text: '' }) {
  return {
    listPanes: async () => [pane],
    lastClientActivity: async () => 0,
    capture: async () => screenRef.text,
    sendText: async () => {},
    sendKeys: async () => {},
    setSessionIdentity: async () => {},
    SESSION_NAME_RE: /^[A-Za-z0-9_.-]+$/,
  };
}

// 1. P1 #07: Agent exit to shell / process switch drains old transcript before clearing tail.
test('P1 #07: exiting agent to shell drains final reply before clearing tail and preserves lastText', async () => {
  const dir = makeTmpDir();
  const transcript = path.join(dir, 'claude.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { content: 'start task' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'middle progress' }] } }),
  ].join('\n') + '\n');

  const pane = {
    paneId: '%1', sessionName: 's1', windowIndex: 0, paneIndex: 0,
    panePid: 100, sessionCreated: 1000, cwd: dir, command: 'claude',
    activityAt: 0, title: '', clients: 0, single: true, tty: 'pts/1',
  };
  let agent = { kind: 'claude', pid: 200 };
  const turnEnds = [];
  const reg = new Registry({
    tmux: makeFakeTmux(pane, { text: 'esc to cancel' }),
    probe: {
      snapshot: async () => ({ children: new Map(), procs: new Map() }),
      findAgent: async () => agent,
      readClaudeMeta: () => ({ sessionId: 'sess-1', status: 'busy' }),
      locateTranscript: async () => transcript,
    },
  });
  reg.on('turn_end', (s, turn) => turnEnds.push({ finalText: turn.finalText, texts: [...turn.texts], lastText: s.lastText }));

  await reg.poll();
  const s = reg.sessions.get('%1');
  assert.equal(s.status, 'working');

  // Final reply and turn_end land between polls, and agent exits immediately to shell.
  fs.appendFileSync(transcript, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'FINAL SENTENCE' }] } }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1200 }),
  ].join('\n') + '\n');
  agent = null;

  await reg.poll();
  assert.equal(turnEnds.length, 1, 'should emit turn_end exactly once');
  assert.equal(turnEnds[0].finalText, 'FINAL SENTENCE');
  assert.equal(s.lastText, 'FINAL SENTENCE');
  assert.equal(s.kind, 'shell');
  assert.equal(s.tail, null);
  assert.equal(s.transcript, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1 #07: replacing agent PID on same pane drains old turn before clearing for new instance', async () => {
  const dir = makeTmpDir();
  const fileA = path.join(dir, 'a.jsonl');
  const fileB = path.join(dir, 'b.jsonl');
  fs.writeFileSync(fileA, JSON.stringify({ type: 'user', message: { content: 'old q' } }) + '\n');
  fs.writeFileSync(fileB, '');

  const pane = {
    paneId: '%2', sessionName: 's2', windowIndex: 0, paneIndex: 0,
    panePid: 100, sessionCreated: 1000, cwd: dir, command: 'claude',
    activityAt: 0, title: '', clients: 0, single: true, tty: 'pts/2',
  };
  let agent = { kind: 'claude', pid: 201 };
  let activeFile = fileA;
  const turnEnds = [];
  const reg = new Registry({
    tmux: makeFakeTmux(pane, { text: '' }),
    probe: {
      snapshot: async () => ({ children: new Map(), procs: new Map() }),
      findAgent: async () => agent,
      readClaudeMeta: () => ({ sessionId: agent.pid === 201 ? 'a' : 'b', status: 'busy' }),
      locateTranscript: async () => activeFile,
    },
  });
  reg.on('turn_end', (_s, turn) => turnEnds.push(turn.finalText));

  await reg.poll();
  fs.appendFileSync(fileA, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OLD REPLY' }] } }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 500 }),
  ].join('\n') + '\n');
  agent = { kind: 'claude', pid: 202 };
  activeFile = fileB;

  await reg.poll();
  assert.deepEqual(turnEnds, ['OLD REPLY']);
  assert.equal(reg.sessions.get('%2').lastText, '', 'new agent instance must not inherit old lastText');
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2. P1 #08: Codex locator distinguishes title flicker, explicit lock switch, and ambiguous locks.
test('P1 #08: codex locator distinguishes title_unmatched, lock_pending, and ambiguous_lock', async () => {
  const dir = makeTmpDir();
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const lockDir = path.join(dir, 'thread-writer-locks');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockA = path.join(lockDir, `${idA}.lock`);
  const lockB = path.join(lockDir, `${idB}.lock`);

  let opened = [];
  const locator = createCodexLocator({
    home: dir,
    files: async () => opened,
    cwdOf: async () => dir,
  });

  // Title flicker (no lock, unknown title)
  opened = [];
  assert.equal((await locator.resolve(100, { title: '⠋ Working', cwd: dir })).reason, 'title_unmatched');

  // Explicit lock switch to B whose rollout is not yet on disk
  opened = [lockB];
  const pendingRes = await locator.resolve(100, { title: 'foo', cwd: dir });
  assert.equal(pendingRes.file, null);
  assert.equal(pendingRes.reason, 'lock_pending');
  assert.equal(pendingRes.lockId, idB);

  // Ambiguous multiple locks
  opened = [lockA, lockB];
  const ambRes = await locator.resolve(100, { title: 'foo', cwd: dir });
  assert.equal(ambRes.file, null);
  assert.equal(ambRes.reason, 'ambiguous_lock');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1 #08: registry holds A on title flicker, pauses A on lock_pending/ambiguous_lock, reads B from boundary once', async () => {
  const dir = makeTmpDir();
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const fileA = path.join(dir, `rollout-2026-12-28T00-00-00-${idA}.jsonl`);
  const fileB = path.join(dir, `rollout-2026-12-28T00-00-00-${idB}.jsonl`);
  let nowVal = 1_700_000_010_000;
  fs.writeFileSync(fileA, JSON.stringify({ type: 'session_meta', payload: { id: idA, cwd: dir } }) + '\n');
  fs.writeFileSync(fileB, [
    JSON.stringify({ type: 'session_meta', payload: { id: idB, cwd: dir }, timestamp: new Date(nowVal - 60000).toISOString() }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'old b prompt' }, timestamp: new Date(nowVal - 60000).toISOString() }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OLD B REPLY' }] }, timestamp: new Date(nowVal - 59000).toISOString() }),
  ].join('\n') + '\n');
  // Make fileB look older than session start so boundary seeking is exercised.
  const oldDate = new Date(nowVal - 60000);
  fs.utimesSync(fileB, oldDate, oldDate);

  let detail = { file: fileA, reason: 'matched', lockId: idA };
  const pane = {
    paneId: '%3', sessionName: 'cx', windowIndex: 0, paneIndex: 0,
    panePid: 100, sessionCreated: 1000, cwd: dir, command: 'codex',
    activityAt: 0, title: 'cx', clients: 0, single: true, tty: 'pts/3',
  };
  const emittedTexts = [];
  const reg = new Registry({
    tmux: makeFakeTmux(pane, { text: '' }),
    now: () => nowVal,
    probe: {
      snapshot: async () => ({ children: new Map(), procs: new Map() }),
      findAgent: async () => ({ kind: 'codex', pid: 300 }),
      locateTranscriptDetail: async () => detail,
    },
  });
  reg.on('output', (_s, evs) => {
    for (const ev of evs) if (ev.type === 'text') emittedTexts.push(ev.text);
  });

  await reg.poll();
  const s = reg.sessions.get('%3');
  assert.equal(s.transcript, fileA);

  // Title flicker keeps consuming A
  detail = { file: null, reason: 'title_unmatched', lockId: null };
  fs.appendFileSync(fileA, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FROM A FLICKER' }] } }) + '\n');
  await reg.poll();
  assert.equal(s.bindingPaused, false);
  assert.deepEqual(emittedTexts, ['FROM A FLICKER']);

  // Explicit lock switch to B (not ready yet) pauses consuming A
  detail = { file: null, reason: 'lock_pending', lockId: idB };
  fs.appendFileSync(fileA, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'MUST NOT CONSUME A' }] } }) + '\n');
  await reg.poll();
  assert.equal(s.bindingPaused, true);
  assert.equal(s.transcript, fileA, 'keep A as read-only history while paused');
  assert.deepEqual(emittedTexts, ['FROM A FLICKER']);

  // B becomes ready with a new reply at/after the pause boundary
  nowVal += 5000;
  fs.appendFileSync(fileB, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'new b prompt' }, timestamp: new Date(nowVal).toISOString() }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'NEW B REPLY' }] }, timestamp: new Date(nowVal).toISOString() }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' }, timestamp: new Date(nowVal).toISOString() }),
  ].join('\n') + '\n');
  detail = { file: fileB, reason: 'matched', lockId: idB };
  await reg.poll();
  assert.equal(s.transcript, fileB);
  assert.equal(s.bindingPaused, false);
  assert.deepEqual(emittedTexts, ['FROM A FLICKER', 'NEW B REPLY']);

  // Next poll must not duplicate NEW B REPLY
  await reg.poll();
  assert.deepEqual(emittedTexts, ['FROM A FLICKER', 'NEW B REPLY']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 3. P1 #09: Tail separates readOffset and deliveredOffset, handles split UTF-8 safely, and persists deliveredOffset.
test('P1 #09: Tail tracks deliveredOffset separately, avoids UTF-8 mojibake across chunks, and persists only complete lines', () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'codex-utf8.jsonl');
  const fullLine = JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好世界跨块中文测试' }] },
  }) + '\n';
  const raw = Buffer.from(fullLine, 'utf8');

  // Test restarting at every single byte boundary (including inside 3-byte Chinese UTF-8 characters).
  for (let split = 1; split < raw.length; split++) {
    fs.writeFileSync(file, raw.subarray(0, split));
    const tail = new Tail(file, adapters.codex, { fromStart: true });
    assert.deepEqual(tail.read(), []);
    assert.equal(tail.deliveredOffset, 0, `split=${split}: deliveredOffset must stay 0 before newline`);
    assert.equal(tail.offset, 0, `split=${split}: persisted offset must stay 0 before newline`);
    assert.equal(tail.readOffset, split, `split=${split}: readOffset should advance to bytesRead`);

    // Simulate CodexBindingStore save + restart restore
    const store = makeFakeStore();
    const bs = new CodexBindingStore(store);
    bs.remember({ kind: 'codex', key: '%1', agentPid: 10, tmuxSession: 's', cwd: dir, transcript: file, tail });
    assert.equal(store.get('transcripts')['%1'].offset, 0);

    // Write remaining bytes and read from BOTH continuous tail and restarted tail
    fs.appendFileSync(file, raw.subarray(split));
    const contEvs = tail.read();
    assert.equal(contEvs.length, 1);
    assert.equal(contEvs[0].text, '你好世界跨块中文测试');
    assert.equal(contEvs[0].text.includes('\uFFFD'), false);
    assert.equal(tail.deliveredOffset, raw.length);

    const bs2 = new CodexBindingStore(store);
    const restarted = { kind: 'codex', key: '%1', agentPid: 10, tmuxSession: 's', cwd: dir, name: 's', transcript: null };
    assert.equal(bs2.restore(restarted, 'codex'), true);
    const restEvs = restarted.tail.read();
    assert.equal(restEvs.length, 1);
    assert.equal(restEvs[0].text, '你好世界跨块中文测试');
    assert.equal(restEvs[0].text.includes('\uFFFD'), false);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// 4. P1 #12: ManagedRegistry passes explicit minHoldMs (1500ms) into liveRegistry.
test('P1 #12: ManagedRegistry enforces explicit 1500ms minHoldMs even without inner timer', async () => {
  const dir = makeTmpDir();
  let nowVal = 10_000;
  const screenRef = { text: 'esc to cancel' };
  const pane = {
    paneId: '%4', sessionName: 'm1', windowIndex: 0, paneIndex: 0,
    panePid: 100, sessionCreated: 1000, cwd: dir, command: 'codex',
    activityAt: 0, title: '', clients: 0, single: true, tty: 'pts/4',
  };
  const cfg = { poll: { intervalMs: 2000 }, tmux: {}, agents: {}, lifecycle: { enabled: false } };
  const reg = new ManagedRegistry({
    cfg,
    store: makeFakeStore(),
    tmux: makeFakeTmux(pane, screenRef),
    now: () => nowVal,
    probe: {
      snapshot: async () => ({ children: new Map(), procs: new Map() }),
      findAgent: async () => ({ kind: 'codex', pid: 400 }),
      locateTranscript: async () => null,
    },
  });

  await reg.pollOnce();
  const s = reg.liveRegistry.sessions.get('%4');
  assert.equal(s.status, 'working');

  // Drop to idle at t=10000
  screenRef.text = '';
  await reg.pollOnce();
  assert.equal(s.status, 'working');
  assert.equal(s.pending, 'idle');

  // At 250ms and 1499ms must still hold working
  nowVal = 10_250;
  await reg.pollOnce();
  assert.equal(s.status, 'working');

  nowVal = 11_499;
  await reg.pollOnce();
  assert.equal(s.status, 'working');

  // At 1500ms allowed to complete to idle
  nowVal = 11_500;
  await reg.pollOnce();
  assert.equal(s.status, 'idle');
  fs.rmSync(dir, { recursive: true, force: true });
});

// 5. P1 #13: AGY sidebar stripped before footer check; hasAgyActiveDb capped at finite TTL.
test('P1 #13: AGY sidebar esc to cancel does not override main READY footer, and lingering DB FD expires after 120s', async () => {
  const dir = makeTmpDir();
  let nowVal = 50_000;
  const screenRef = {
    text: [
      'Done.',
      '? for shortcuts                                         Gemini 4 Neon · high',
      '┃ esc to cancel                                         sidebar question',
    ].join('\n'),
  };
  const pane = {
    paneId: '%5', sessionName: 'agy1', windowIndex: 0, paneIndex: 0,
    panePid: 100, sessionCreated: 1000, cwd: dir, command: 'agy',
    activityAt: 0, title: '', clients: 0, single: true, tty: 'pts/5',
  };
  const reg = new Registry({
    tmux: makeFakeTmux(pane, screenRef),
    now: () => nowVal,
    minHoldMs: 0,
    probe: {
      snapshot: async () => ({ children: new Map(), procs: new Map() }),
      findAgent: async () => ({ kind: 'agy', pid: 500 }),
      locateTranscript: async () => null,
      hasAgyActiveDb: async () => true,
    },
  });

  await reg.poll();
  const s = reg.sessions.get('%5');
  assert.equal(s.status, 'idle', 'sidebar esc to cancel must not override main READY footer');

  // Unrecognized footer + open DB handle + in-flight turn without incremental activity must expire after 120s.
  screenRef.text = 'plain output with no footer';
  s.turn = { startedAt: nowVal, texts: [], tools: 1, inProgress: true, ended: false };
  s.lastActivityAt = nowVal;
  await reg.poll();
  assert.equal(s.status, 'working', 'within TTL should bridge via active DB');

  nowVal += 121_000;
  await reg.poll();
  assert.equal(s.pending, 'idle', 'after 120s without incremental activity DB bridge must stop holding working');
  await reg.poll();
  assert.equal(s.status, 'idle');
  fs.rmSync(dir, { recursive: true, force: true });
});

// 6. P1 #14: AGY kill marks stopping, failed kill restores running, progress messages stay running.
test('P1 #14: AGY kill transitions to stopping, restores running on error, and ignores progress messages as done', () => {
  const adapt = createAgyAdapter();
  const tasks = new Map();
  const taskId = '11111111-1111-4111-8111-111111111111/task-1';
  const subId = '22222222-2222-4222-8222-222222222222';

  // Start task + subagent
  for (const ev of adapt({
    type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-28T00:00:00Z',
    content: `Tool is running as a background task with task id: ${taskId}\nTask Description: long job`,
  })) applyTaskEvent(tasks, ev);
  for (const ev of adapt({
    type: 'GENERIC', status: 'DONE', created_at: '2026-12-28T00:00:01Z',
    content: `Created the following subagent:\n{"conversationId":"${subId}"}`,
  })) applyTaskEvent(tasks, ev);

  // Kill call -> stopping (still counts as runningTasks)
  for (const ev of adapt({
    type: 'PLANNER_RESPONSE', created_at: '2026-12-28T00:00:02Z',
    tool_calls: [{ id: 'call-k1', name: 'manage_task', args: { Action: 'kill', TaskId: taskId } }],
  })) applyTaskEvent(tasks, ev);
  assert.equal(tasks.get(taskId).status, 'stopping');
  assert.equal(runningTasks({ tasks }).some((t) => t.id === taskId), true);

  // Tool returns ERROR -> restores running
  for (const ev of adapt({
    type: 'GENERIC', status: 'ERROR', tool_call_id: 'call-k1', error: 'permission denied',
    created_at: '2026-12-28T00:00:03Z', content: 'failed',
  })) applyTaskEvent(tasks, ev);
  assert.equal(tasks.get(taskId).status, 'running');

  // Subagent sends progress message -> stays running
  for (const ev of adapt({
    type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T00:00:04Z',
    content: `[Message] sender=${subId} content=still running step 3/5`,
  })) applyTaskEvent(tasks, ev);
  assert.equal(tasks.get(subId).status, 'running');

  // Subagent sends completion message -> done
  for (const ev of adapt({
    type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T00:00:05Z',
    content: `[Message] sender=${subId} content=All checks finished successfully.`,
  })) applyTaskEvent(tasks, ev);
  assert.equal(tasks.get(subId).status, 'done');
});

// 7. P1 #24: Persisting injected items & reconciling on hydrate after restart.
test('P1 #24: SessionQueueManager persists unconfirmed injected items and pauses retry after restart', async () => {
  const stateDir = makeTmpDir();
  const transcript = path.join(stateDir, 't.jsonl');
  fs.writeFileSync(transcript, '');
  const session = { key: '%7', name: 'q1', kind: 'claude', status: 'idle', transcript, paneInstanceId: '%7:1:1' };
  const router = {
    registry: { sessions: new Map([[session.key, session]]), poll: async () => {}, commit: () => {} },
    tmux: { capture: async () => '', sendKeys: async () => {} },
    deliver: async () => true,
    cfg: { stateDir },
  };

  const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
  await qm1.enqueueOrSend(session, 'unconfirmed message', { immediate: true, humanOrigin: true, meta: { taskId: 'T-1' } });
  qm1.close();

  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'queues.json'), 'utf8'));
  const savedEntry = Object.values(saved.queues)[0];
  assert.equal(savedEntry.items.length, 1);
  assert.equal(savedEntry.items[0].state, 'injected');
  assert.equal(savedEntry.items[0].transcriptPath, transcript);
  assert.equal(savedEntry.items[0].meta.taskId, 'T-1');

  // Restart with transcript still missing the USER_INPUT -> visible & paused!
  const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
  const ser = qm2.serialize(session);
  assert.equal(ser.length, 1);
  assert.equal(ser[0].state, 'injected');
  assert.equal(qm2.queues.get(session.key).paused, true);

  // Restart when transcript DOES contain the USER_INPUT -> reconciled and cleared!
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'unconfirmed message' } }) + '\n');
  const qm3 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
  assert.equal(qm3.serialize(session).length, 0);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// 8. P1 #11: finishedCard does not fall back to stale session.lastText when current turn has no text.
test('P1 #11: finishedCard never reuses stale session.lastText for empty or tool-only turns', () => {
  const card = finishedCard({
    session: { key: '%8', name: 'worker', kind: 'claude', lastText: 'STALE PREVIOUS ANSWER' },
    turn: { texts: [], tools: 2, startedAt: 1000, endedAt: 3000 },
    replied: '',
  });
  const dumped = JSON.stringify(card);
  assert.equal(dumped.includes('STALE PREVIOUS ANSWER'), false);
  assert.match(dumped, /工具调用/);
});

// 9. P1 #38: frontend looksLikeCommitOrPr clause-local negation matches spec.
test('P1 #38: frontend looksLikeCommitOrPr handles clause-local negation and mixed language', () => {
  const appJs = fs.readFileSync(path.join(process.cwd(), 'src/web/assets/app.js'), 'utf8');
  const start = appJs.indexOf('function looksLikeCommitOrPr(');
  assert.ok(start >= 0);
  const end = appJs.indexOf('\nfunction canUseCouncilButton(', start);
  assert.ok(end > start);
  const fn = vm.runInNewContext(`(${appJs.slice(start, end)})`);
  assert.equal(fn('先运行测试然后 commit'), true);
  assert.equal(fn('请先不要合并但要提交代码'), true);
  assert.equal(fn('不要创建 PR'), false);
  assert.equal(fn('git log'), false);
});

// 10. P2 #52: readTailSliceWithMeta does not drop first complete line when aligned to line start.
test('P2 #52: readTailSliceWithMeta keeps first complete line when start byte follows LF', () => {
  const dir = makeTmpDir();
  const file = path.join(dir, 'lines.jsonl');
  const line1 = '{"id":1}\n';
  const line2 = '{"id":2}\n';
  const line3 = '{"id":3}\n';
  fs.writeFileSync(file, line1 + line2 + line3);

  // Exact alignment to start of line2 (byte right before is '\n')
  const aligned = readTailSliceWithMeta(file, Buffer.byteLength(line2 + line3));
  assert.equal(aligned.text, line2 + line3);

  // Mid-line (start inside line1) drops partial line1
  const mid = readTailSliceWithMeta(file, Buffer.byteLength(line2 + line3) + 3);
  assert.equal(mid.text, line2 + line3);

  // On '\n' itself drops that leading '\n'
  const onLf = readTailSliceWithMeta(file, Buffer.byteLength(line2 + line3) + 1);
  assert.equal(onLf.text, line2 + line3);

  fs.rmSync(dir, { recursive: true, force: true });
});

// 11. P2 #53: Codex task_complete.last_agent_message fallback without duplication.
test('P2 #53: Codex reads task_complete.last_agent_message when assistant message is missing and avoids duplicates', () => {
  const dir = makeTmpDir();
  const onlyComplete = path.join(dir, 'only-complete.jsonl');
  fs.writeFileSync(onlyComplete, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'q1' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'FALLBACK REPLY' } }),
  ].join('\n') + '\n');

  const meta1 = lastTurnsWithMeta(onlyComplete, adapters.codex);
  assert.deepEqual(meta1.turns[0].texts, ['FALLBACK REPLY']);
  assert.equal(lastExchange(onlyComplete, adapters.codex).text, 'FALLBACK REPLY');

  const bothPresent = path.join(dir, 'both.jsonl');
  fs.writeFileSync(bothPresent, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'q2' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'NORMAL REPLY' }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'NORMAL REPLY' } }),
  ].join('\n') + '\n');

  const meta2 = lastTurnsWithMeta(bothPresent, adapters.codex);
  assert.deepEqual(meta2.turns[0].texts, ['NORMAL REPLY']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// 12. P2 #54: frontend clears stoppedKeys by latest turn anchor even when 80-turn window is full.
test('P2 #54: latestTurnMarker detects new turn when turns window is capped at 80', () => {
  const appJs = fs.readFileSync(path.join(process.cwd(), 'src/web/assets/app.js'), 'utf8');
  const start = appJs.indexOf('function latestTurnMarker(');
  assert.ok(start >= 0);
  const end = appJs.indexOf('\nfunction paintChat(', start);
  assert.ok(end > start);
  const latestTurnMarker = vm.runInNewContext(`(${appJs.slice(start, end)})`);

  const turnsA = Array.from({ length: 80 }, (_, i) => ({ eventId: `ev-${i}`, prompt: `p${i}` }));
  const turnsB = [...turnsA.slice(1), { eventId: 'ev-80', prompt: 'p80' }];
  const mA = latestTurnMarker(turnsA);
  const mB = latestTurnMarker(turnsB);
  assert.equal(mA.len, 80);
  assert.equal(mB.len, 80);
  assert.notEqual(mA.anchor, mB.anchor);
});

// 13. P1 #24 (C-13 R1): consumedSegs persisted across restarts so 1 receipt never confirms 2 identical injections.
test('P1 #24 (C-13 R1): single USER_INPUT never confirms second identical injection across restarts', async () => {
  const stateDir = makeTmpDir();
  const transcript = path.join(stateDir, 'dup.jsonl');
  fs.writeFileSync(transcript, '');
  const session = { key: '%17', name: 'qdup', kind: 'claude', status: 'idle', transcript, paneInstanceId: '%17:1:1' };
  const router = {
    registry: { sessions: new Map([[session.key, session]]), poll: async () => {}, commit: () => {} },
    tmux: { capture: async () => '', sendKeys: async () => {} },
    deliver: async () => true,
    cfg: { stateDir },
  };
  try {
    const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const q1 = qm1.get(session.key);
    // Inject two identical items with the exact same baseSize = 0
    q1.items.push(
      { id: 'dup-1', text: 'same prompt', state: 'injected', createdAt: 1000, injectedAt: 1000, baseSize: 0, transcriptPath: transcript },
      { id: 'dup-2', text: 'same prompt', state: 'injected', createdAt: 1001, injectedAt: 1001, baseSize: 0, transcriptPath: transcript },
    );
    // Only ONE USER_INPUT arrives
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'same prompt' } }) + '\n');
    assert.equal(qm1.reconcile(session), true);
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['dup-2']);
    qm1.close();

    // Restart #1 -> reconcile must NOT reuse the consumed receipt to drop dup-2
    const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    assert.equal(qm2.reconcile(session), false);
    assert.deepEqual(qm2.serialize(session).map((x) => x.id), ['dup-2']);
    qm2.close();

    // Restart #2 -> dup-2 must still survive
    const qm3 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    assert.equal(qm3.reconcile(session), false);
    assert.deepEqual(qm3.serialize(session).map((x) => x.id), ['dup-2']);

    // Append a SECOND independent USER_INPUT -> now reconcile clears dup-2
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'same prompt' } }) + '\n');
    assert.equal(qm3.reconcile(session), true);
    assert.equal(qm3.serialize(session).length, 0);
    qm3.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// 14. P1 #24 (C-13 R1): recoveredUnverified items stay paused and block Enter / deliver auto-retry after partial confirm.
test('P1 #24 (C-13 R1): recovered unverified injected item stays paused and never auto-sends Enter or retries', async () => {
  const stateDir = makeTmpDir();
  const transcript = path.join(stateDir, 'rec.jsonl');
  fs.writeFileSync(transcript, '');
  let sendKeysCalls = 0;
  let deliverCalls = 0;
  const session = { key: '%18', name: 'qrec', kind: 'claude', status: 'idle', transcript, paneInstanceId: '%18:1:1' };
  const router = {
    registry: { sessions: new Map([[session.key, session]]), poll: async () => {}, commit: () => {} },
    tmux: {
      capture: async () => '> msg-two\n',
      sendKeys: async () => { sendKeysCalls += 1; },
    },
    deliver: async () => { deliverCalls += 1; return true; },
    cfg: { stateDir },
  };
  try {
    const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const q1 = qm1.get(session.key);
    q1.items.push(
      { id: 'rec-1', text: 'msg-one', state: 'injected', createdAt: 1000, injectedAt: 1000, baseSize: 0, transcriptPath: transcript },
      { id: 'rec-2', text: 'msg-two', state: 'injected', createdAt: 1001, injectedAt: 1001, baseSize: 0, transcriptPath: transcript },
    );
    qm1.close();

    // Restart with both unconfirmed -> recoveredUnverified & paused
    const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 100, stateDir });
    assert.equal(qm2.isPaused(session), true);
    assert.equal(qm2.serialize(session).length, 2);

    // Confirm ONLY rec-1 with an independent USER_INPUT
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'msg-one' } }) + '\n');
    assert.equal(qm2.reconcile(session), true);
    const remaining = qm2.serialize(session);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'rec-2');
    assert.equal(remaining[0].recoveredUnverified, true);
    assert.equal(qm2.isPaused(session), true, 'isPaused must remain true while recoveredUnverified item exists');

    // Trigger idle onTurnEnd and explicit verifyOrRecover -> zero Enter / zero deliver retries
    qm2.onTurnEnd(session);
    await qm2.verifyOrRecover(session.key, 'rec-2', { phase: 'full' });
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(sendKeysCalls, 0, 'must never auto-send Enter for recoveredUnverified item');
    assert.equal(deliverCalls, 0, 'must never auto-retry deliver for recoveredUnverified item');
    assert.equal(qm2.isPaused(session), true);

    // Second independent USER_INPUT clears rec-2 and lifts pause
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'msg-two' } }) + '\n');
    assert.equal(qm2.reconcile(session), true);
    assert.equal(qm2.serialize(session).length, 0);
    assert.equal(qm2.isPaused(session), false);
    qm2.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// 15. P1 #24 (C-13 R2): >200 later confirmed receipts must NOT evict an earlier consumed key reachable by a pending injected item.
test('P1 #24 (C-13 R2): consumedByFile retains early receipt beyond 200 later messages until pending item is resolved', async () => {
  const stateDir = makeTmpDir();
  const transcript = path.join(stateDir, 'many.jsonl');
  fs.writeFileSync(transcript, '');
  const session = { key: '%19', name: 'qmany', kind: 'claude', status: 'idle', transcript, paneInstanceId: '%19:1:1' };
  const router = {
    registry: { sessions: new Map([[session.key, session]]), poll: async () => {}, commit: () => {} },
    tmux: { capture: async () => '', sendKeys: async () => {} },
    deliver: async () => true,
    cfg: { stateDir },
  };
  try {
    const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const q1 = qm1.get(session.key);
    // Two identical injections at baseSize = 0
    q1.items.push(
      { id: 'orig-1', text: 'same dup target', state: 'injected', createdAt: 1000, injectedAt: 1000, baseSize: 0, transcriptPath: transcript },
      { id: 'orig-2', text: 'same dup target', state: 'injected', createdAt: 1001, injectedAt: 1001, baseSize: 0, transcriptPath: transcript },
    );
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'same dup target' } }) + '\n');
    assert.equal(qm1.reconcile(session), true);
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['orig-2']);

    // Inject & confirm 210 short messages while orig-2 stays pending
    for (let i = 1; i <= 210; i++) {
      const base = fs.statSync(transcript).size;
      const msg = `m${i}`;
      q1.items.push({ id: `s-${i}`, text: msg, state: 'injected', createdAt: 2000 + i, injectedAt: 2000 + i, baseSize: base, transcriptPath: transcript });
      fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: msg } }) + '\n');
      assert.equal(qm1.reconcile(session), true);
    }
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['orig-2']);
    qm1.close();

    // Restart and reconcile -> orig-2 MUST still be retained (early receipt not evicted at 200!)
    const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    assert.equal(qm2.reconcile(session), false);
    assert.deepEqual(qm2.serialize(session).map((x) => x.id), ['orig-2']);

    // Append second independent matching USER_INPUT -> now orig-2 clears
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'same dup target' } }) + '\n');
    assert.equal(qm2.reconcile(session), true);
    assert.equal(qm2.serialize(session).length, 0);
    qm2.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// 16. P1 #24 (C-13 R2): A -> B -> A transcript rebind preserves A's consumed receipt bucket (in-memory & across restart).
test('P1 #24 (C-13 R2): A -> B -> A transcript rebind preserves consumed receipt for file A', async () => {
  const stateDir = makeTmpDir();
  const fileA = path.join(stateDir, 'a.jsonl');
  const fileB = path.join(stateDir, 'b.jsonl');
  fs.writeFileSync(fileA, '');
  fs.writeFileSync(fileB, '');
  const session = { key: '%20', name: 'qrebind', kind: 'claude', status: 'idle', transcript: fileA, paneInstanceId: '%20:1:1' };
  const router = {
    registry: { sessions: new Map([[session.key, session]]), poll: async () => {}, commit: () => {} },
    tmux: { capture: async () => '', sendKeys: async () => {} },
    deliver: async () => true,
    cfg: { stateDir },
  };
  try {
    const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const q1 = qm1.get(session.key);
    q1.items.push(
      { id: 'a-1', text: 'rebind dup', state: 'injected', createdAt: 1000, injectedAt: 1000, baseSize: 0, transcriptPath: fileA },
      { id: 'a-2', text: 'rebind dup', state: 'injected', createdAt: 1001, injectedAt: 1001, baseSize: 0, transcriptPath: fileA },
    );
    fs.writeFileSync(fileA, JSON.stringify({ type: 'user', message: { content: 'rebind dup' } }) + '\n');
    assert.equal(qm1.reconcile(session), true);
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['a-2']);

    // Switch session transcript A -> B and process a message on B
    session.transcript = fileB;
    q1.items.push({ id: 'b-1', text: 'other file msg', state: 'injected', createdAt: 1002, injectedAt: 1002, baseSize: 0, transcriptPath: fileB });
    fs.writeFileSync(fileB, JSON.stringify({ type: 'user', message: { content: 'other file msg' } }) + '\n');
    assert.equal(qm1.reconcile(session), true);
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['a-2']);

    // Switch back B -> A in-memory -> a-2 must remain
    session.transcript = fileA;
    assert.equal(qm1.reconcile(session), false);
    assert.deepEqual(qm1.serialize(session).map((x) => x.id), ['a-2']);
    qm1.close();

    // Restart with session bound back to A -> a-2 must STILL remain
    const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    assert.equal(qm2.reconcile(session), false);
    assert.deepEqual(qm2.serialize(session).map((x) => x.id), ['a-2']);

    // Append second independent matching receipt to A -> now clears a-2
    fs.appendFileSync(fileA, JSON.stringify({ type: 'user', message: { content: 'rebind dup' } }) + '\n');
    assert.equal(qm2.reconcile(session), true);
    assert.equal(qm2.serialize(session).length, 0);
    qm2.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// 17. P1 #24 (C-13 R3): save() must serialize restoredById.consumedByFile Map cleanly when another session saves.
test('P1 #24 (C-13 R3): offline session A keeps consumedByFile across restart when session B triggers save()', async () => {
  const stateDir = makeTmpDir();
  const fileA = path.join(stateDir, 'offline-a.jsonl');
  const fileB = path.join(stateDir, 'active-b.jsonl');
  fs.writeFileSync(fileA, '');
  fs.writeFileSync(fileB, '');
  const sessionA = { key: '%21', name: 'qa', kind: 'claude', status: 'idle', transcript: fileA, paneInstanceId: '%21:1:1' };
  const sessionB = { key: '%22', name: 'qb', kind: 'claude', status: 'idle', transcript: fileB, paneInstanceId: '%22:1:1' };
  const router = {
    registry: {
      sessions: new Map([[sessionA.key, sessionA], [sessionB.key, sessionB]]),
      poll: async () => {},
      commit: () => {},
    },
    tmux: { capture: async () => '', sendKeys: async () => {} },
    deliver: async () => true,
    cfg: { stateDir },
  };
  try {
    // Run #1: A has two identical injections + 1 matching USER_INPUT -> confirms #1, keeps #2 and persists consumedByFile.
    const qm1 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const qA = qm1.get(sessionA.key);
    qA.items.push(
      { id: 'off-1', text: 'offline dup', state: 'injected', createdAt: 1000, injectedAt: 1000, baseSize: 0, transcriptPath: fileA },
      { id: 'off-2', text: 'offline dup', state: 'injected', createdAt: 1001, injectedAt: 1001, baseSize: 0, transcriptPath: fileA },
    );
    fs.writeFileSync(fileA, JSON.stringify({ type: 'user', message: { content: 'offline dup' } }) + '\n');
    assert.equal(qm1.reconcile(sessionA), true);
    assert.deepEqual(qm1.serialize(sessionA).map((x) => x.id), ['off-2']);
    qm1.close();

    // Restart #1: Do NOT touch or hydrate session A (remains offline in restoredById). Operate session B to trigger save().
    const qm2 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    const qB = qm2.get(sessionB.key);
    qB.items.push({ id: 'b-msg', text: 'hello b', state: 'queued', createdAt: 1010 });
    qm2.save();
    qm2.close();

    // Restart #2: Now bring session A online and reconcile -> off-2 MUST remain, recoveredUnverified===true, isPaused===true!
    const qm3 = new SessionQueueManager({ router, broadcast: () => {}, verifyDelayMs: 0, stateDir });
    assert.equal(qm3.reconcile(sessionA), false);
    const serA = qm3.serialize(sessionA);
    assert.equal(serA.length, 1);
    assert.equal(serA[0].id, 'off-2');
    assert.equal(serA[0].recoveredUnverified, true);
    assert.equal(qm3.isPaused(sessionA), true);

    // Append second independent matching USER_INPUT -> clears off-2 and lifts pause
    fs.appendFileSync(fileA, JSON.stringify({ type: 'user', message: { content: 'offline dup' } }) + '\n');
    assert.equal(qm3.reconcile(sessionA), true);
    assert.equal(qm3.serialize(sessionA).length, 0);
    assert.equal(qm3.isPaused(sessionA), false);
    qm3.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
