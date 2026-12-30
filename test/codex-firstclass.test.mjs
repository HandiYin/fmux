import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCodexStatusBar } from '../src/codex.mjs';
import { Registry } from '../src/registry.mjs';
import { adapters, lastTurns, Tail } from '../src/transcript.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { fakeTmux, pane } from './helpers.mjs';

test('Codex 0.179.0 SubAgentActivity emits paired task_start/task_end using agent_thread_id', () => {
  const started = {
    timestamp: '2026-12-30T05:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        model: 'gpt-6.3-astra',
        reasoning_effort: 'high',
        id: 'call_abc123',
        kind: 'started',
        agent_thread_id: '01a2b3c4-d5e6-7890-abcd-ef1234567890',
        agent_path: '/root/supervisor_prompt',
      },
    },
  };
  const completed = {
    timestamp: '2026-12-30T05:01:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        id: 'subagent-completed-01a2b3c4-d5e6-7890-abcd-ef1234567890',
        kind: 'completed',
        agent_thread_id: '01a2b3c4-d5e6-7890-abcd-ef1234567890',
        agent_path: '/root/supervisor_prompt',
      },
    },
  };
  const failed = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        id: 'subagent-failed-1',
        kind: 'failed',
        agent_thread_id: 'thread-fail-1',
        agent_path: '/root/verifier',
      },
    },
  };
  const cancelled = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        id: 'subagent-cancel-1',
        kind: 'cancelled',
        agent_path: '/root/researcher',
      },
    },
  };

  const [evStart] = adapters.codex(started);
  assert.equal(evStart.type, 'task_start');
  assert.equal(evStart.id, '01a2b3c4-d5e6-7890-abcd-ef1234567890');
  assert.equal(evStart.taskId, '01a2b3c4-d5e6-7890-abcd-ef1234567890');
  assert.equal(evStart.kind, 'subagent');
  assert.match(evStart.label, /supervisor_prompt/);
  assert.match(evStart.label, /gpt-6\.3-astra/);
  assert.match(evStart.label, /high/);

  const [evDone] = adapters.codex(completed);
  assert.equal(evDone.type, 'task_end');
  assert.equal(evDone.id, evStart.id);
  assert.equal(evDone.taskId, evStart.taskId);
  assert.equal(evDone.status, 'done');
  assert.match(evDone.summary, /supervisor_prompt/);

  const [evFail] = adapters.codex(failed);
  assert.equal(evFail.type, 'task_end');
  assert.equal(evFail.id, 'thread-fail-1');
  assert.equal(evFail.status, 'error');

  const [evCancel] = adapters.codex(cancelled);
  assert.equal(evCancel.type, 'task_end');
  assert.equal(evCancel.id, 'subagent-cancel-1');
  assert.equal(evCancel.status, 'done');
});

test('Registry tracks Codex subagents as background tasks and clears back to idle on completion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-subagent-'));
  const rollout = path.join(dir, 'rollout-subagent.jsonl');
  fs.writeFileSync(rollout, '');

  const tmux = fakeTmux([pane({ paneId: '%1', sessionName: 'codex-sub' })]);
  tmux.screens.set('%1', '›\n  gpt-6.3-astra high · ~/fmux   ? for shortcuts');

  const taskUpdates = [];
  const reg = new Registry({
    tmux,
    minHoldMs: 0,
    probe: {
      snapshot: async () => ({ procs: new Map(), children: new Map() }),
      findAgent: async () => ({ kind: 'codex', pid: 9001 }),
      locateTranscript: async () => rollout,
      procArgs: async () => 'codex',
      readCodexDefaults: () => ({ model: 'gpt-6.3-astra', effort: 'high' }),
    },
  });
  reg.on('task_update', (_s, ev) => taskUpdates.push(ev));

  await reg.poll();
  let s = reg.resolve('%1');
  assert.equal(s.status, 'idle');

  // Append SubAgentActivity started
  fs.appendFileSync(rollout, `${JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        model: 'gpt-6.3-astra',
        reasoning_effort: 'high',
        id: 'call_sub_1',
        kind: 'started',
        agent_thread_id: '01a2-thread-1',
        agent_path: '/root/supervisor_prompt',
      },
    },
  })}\n`);

  await reg.poll();
  await reg.poll();
  s = reg.resolve('%1');
  assert.equal(s.activeSubagentCount, 1);
  assert.equal(s.activeSubagents[0].id, '01a2-thread-1');
  assert.equal(s.status, 'background');
  assert.match(s.note, /supervisor_prompt/);
  assert.ok(taskUpdates.some((e) => e.type === 'task_start' && e.taskId === '01a2-thread-1'));

  // Append SubAgentActivity completed
  fs.appendFileSync(rollout, `${JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'SubAgentActivity',
        id: 'subagent-completed-01a2-thread-1',
        kind: 'completed',
        agent_thread_id: '01a2-thread-1',
        agent_path: '/root/supervisor_prompt',
      },
    },
  })}\n`);

  await reg.poll();
  await reg.poll();
  s = reg.resolve('%1');
  assert.equal(s.activeSubagentCount, 0);
  assert.equal(s.status, 'idle');
  assert.ok(taskUpdates.some((e) => e.type === 'task_end' && e.taskId === '01a2-thread-1' && e.status === 'done'));
});

test('Codex tool calls carry call_id, smart exec summaries, accurate tool_result errors, and assistant phase', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-tools-'));
  const file = path.join(dir, 'rollout-tools.jsonl');

  const rows = [
    { type: 'event_msg', payload: { type: 'user_message', message: 'check status' } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Let me run checks.' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'call_ok',
        name: 'exec',
        input: 'await tools.exec_command({ cmd: "git status --short" })',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'call_ok',
        output: [{ type: 'text', text: JSON.stringify({ exit_code: 0, output: 'Error: harmless log word\nScript failed in fixture' }) }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'call_fail_json',
        name: 'exec',
        input: 'await eval(load("/tmp/check_suite.mjs"))()',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'call_fail_json',
        output: JSON.stringify({ exit_code: 1, output: 'boom' }),
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_fail_exit',
        name: 'shell',
        arguments: '{"command":["node","-v"]}',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_fail_exit',
        output: 'Process exited with code 2',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_ambig',
        name: 'search',
        arguments: '{"query":"error handling"}',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_ambig',
        output: 'Found 3 matches discussing error handling',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'Done.' }],
      },
    },
    { type: 'event_msg', payload: { type: 'task_complete', duration_ms: 500 } },
  ];

  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const tail = new Tail(file, adapters.codex, { fromStart: true });
  const evs = tail.read();

  // Phase preserved through Tail/adaptEntries while plain object shape stays compatible
  const textEvs = evs.filter((e) => e.type === 'text');
  assert.equal(textEvs[0].phase, 'commentary');
  assert.equal(textEvs[1].phase, 'final_answer');

  // Tool summaries & IDs
  const toolEvs = evs.filter((e) => e.type === 'tool');
  assert.equal(toolEvs[0].id, 'call_ok');
  assert.equal(toolEvs[0].summary, 'git status --short');
  assert.equal(toolEvs[1].id, 'call_fail_json');
  assert.equal(toolEvs[1].summary, 'eval check_suite.mjs');

  // Tool result accuracy: exit_code===0 MUST NOT be marked error even if text contains "Error:" / "Script failed"
  const resById = new Map(evs.filter((e) => e.type === 'tool_result').map((e) => [e.toolUseId, e.isError]));
  assert.equal(resById.get('call_ok'), false);
  assert.equal(resById.get('call_fail_json'), true);
  assert.equal(resById.get('call_fail_exit'), true);
  assert.equal(resById.get('call_ambig'), false);

  // Script failed & is_error direct checks
  assert.equal(adapters.codex({
    type: 'response_item',
    payload: { type: 'custom_tool_call_output', call_id: 'c_sf', output: 'Script failed: timeout' },
  })[0].isError, true);
  assert.equal(adapters.codex({
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: 'c_ie', is_error: true, output: 'ok' },
  })[0].isError, true);

  // lastTurns attaches isError to matching tool entry and keeps texts as string[]
  const turns = lastTurns(file, adapters.codex);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].texts, ['Let me run checks.', 'Done.']);
  assert.equal(turns[0].tools[0].isError, false);
  assert.equal(turns[0].tools[1].isError, true);
  assert.equal(turns[0].tools[2].isError, true);
  assert.equal(turns[0].tools[3].isError, false);
});

test('parseCodexStatusBar detects authoritative working/ready state and ignores prose/code blocks', () => {
  // Working via esc to interrupt
  const workingInterrupt = [
    '• Working (12s • esc to interrupt)',
    '› ',
    '  gpt-6.3-astra high · 88% left · ~/fmux',
  ].join('\n');
  const barWork1 = parseCodexStatusBar(workingInterrupt);
  assert.equal(barWork1.state, 'working');
  assert.equal(barWork1.family, 'gpt-6.3-astra');
  assert.equal(barWork1.effort, 'high');

  // Working via braille spinner near bottom
  const workingSpinner = [
    '⠋ Running tests...',
    '› ',
    '  gpt-6.3-astra medium · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexStatusBar(workingSpinner).state, 'working');

  // Working chrome even without model line
  assert.equal(parseCodexStatusBar('• Working (3s • esc to interrupt)\n›').state, 'working');

  // Ready with prompt + model footer
  const readyScreen = [
    'All tests passed.',
    '› ',
    '  gpt-6.3-astra high · 95% left · ~/fmux   ? for shortcuts',
  ].join('\n');
  const barReady = parseCodexStatusBar(readyScreen);
  assert.equal(barReady.state, 'ready');
  assert.equal(barReady.family, 'gpt-6.3-astra');

  // Ready with prompt + ← for agents (no model slug line)
  assert.equal(parseCodexStatusBar('Done.\n› \n  ← for agents · ? for shortcuts').state, 'ready');

  // Prose quote & fenced code block containing `esc to interrupt` MUST NOT trigger working
  const proseQuote = [
    '> press esc to interrupt if it hangs',
    '› ',
    '  gpt-6.3-astra high · ~/fmux   ? for shortcuts',
  ].join('\n');
  assert.equal(parseCodexStatusBar(proseQuote).state, 'ready');

  const fencedCode = [
    '```text',
    '• Working (5s • esc to interrupt)',
    '```',
    '› ',
    '  gpt-6.3-astra high · ~/fmux   ? for shortcuts',
  ].join('\n');
  assert.equal(parseCodexStatusBar(fencedCode).state, 'ready');
});

test('Registry and SessionQueueManager align Codex busy state with parseCodexStatusBar', async () => {
  const tmux = fakeTmux([pane({ paneId: '%1', sessionName: 'codex-state' })]);

  // 1) Scrollback mentions Working/spinner-like prose, but bottom bar is authoritative `ready`
  const readyDespiteProse = [
    'Example output: Working (1s • esc to interrupt)',
    'Here is the summary of what I found.',
    '› ',
    '  gpt-6.3-astra high · 90% left · ~/fmux   ? for shortcuts',
  ].join('\n');
  tmux.screens.set('%1', readyDespiteProse);

  const reg = new Registry({
    tmux,
    minHoldMs: 0,
    probe: {
      snapshot: async () => ({ procs: new Map(), children: new Map() }),
      findAgent: async () => ({ kind: 'codex', pid: 5555 }),
      locateTranscript: async () => null,
      procArgs: async () => 'codex',
      readCodexDefaults: () => ({ model: 'gpt-6.3-astra', effort: 'high' }),
    },
  });

  await reg.poll();
  assert.equal(reg.resolve('%1').status, 'idle');

  // Queue manager should dispatch immediately on ready Codex screen (not stuck as busy)
  const sent = [];
  const fakeRouter = {
    cfg: { stateDir: '' },
    registry: reg,
    tmux,
    deliver: async (_s, text) => {
      sent.push(text);
      return { ok: true };
    },
  };
  const qm = new SessionQueueManager({ router: fakeRouter, broadcast: () => {}, verifyDelayMs: 50 });
  const s = reg.resolve('%1');
  const enq1 = await qm.enqueueOrSend(s, 'ping ready');
  assert.equal(enq1.ok, true);
  assert.equal(enq1.injected, true);
  assert.equal(enq1.queued, false);
  assert.equal(sent.length, 1);

  // 2) Bottom bar is authoritative `working` -> Registry shows working and Queue holds item
  tmux.screens.set('%1', [
    '• Working (4s • esc to interrupt)',
    '› ',
    '  gpt-6.3-astra high · 89% left · ~/fmux',
  ].join('\n'));
  await reg.poll();
  assert.equal(reg.resolve('%1').status, 'working');

  const enq2 = await qm.enqueueOrSend(reg.resolve('%1'), 'wait while working');
  assert.equal(enq2.ok, true);
  assert.equal(enq2.queued, true);
  assert.equal(enq2.injected, false);
  await qm.maybeFlush(reg.resolve('%1'));
  assert.equal(sent.length, 1, 'should not flush while codex status bar reports working');
  qm.close();
});

test('T-153: parseCodexStatusBar tracks fence parity across >24-line preceding code blocks', () => {
  const longCodeBlock = [
    '````markdown',
    '```nested-example',
    ...Array.from({ length: 30 }, (_, i) => `code line ${i + 1}`),
    '```',
    '````',
    'Done summarizing the example.',
    '• Working (6s • esc to interrupt)',
    '› ',
    '  gpt-6.3-astra high · 90% left · ~/fmux',
  ].join('\n');
  const barWork = parseCodexStatusBar(longCodeBlock);
  assert.equal(barWork.state, 'working');
  assert.equal(barWork.family, 'gpt-6.3-astra');

  const longCodeBlockReady = [
    '```js',
    ...Array.from({ length: 32 }, (_, i) => `const x${i} = ${i};`),
    '```',
    '› ',
    '  gpt-6.3-astra high · 90% left · ~/fmux   ? for shortcuts',
  ].join('\n');
  const barReady = parseCodexStatusBar(longCodeBlockReady);
  assert.equal(barReady.state, 'ready');
});

test('T-153: detectCodexToolError does not false-positive on stdout containing "exit_code":1', () => {
  // Plain text stdout from a successful command mentioning `"exit_code": 1`
  const stdoutWithJsonSnippet = adapters.codex({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: 'call_stdout_snippet',
      output: 'Sample fixture log:\n{"exit_code": 1, "note": "not a real failure"}',
    },
  });
  assert.equal(stdoutWithJsonSnippet[0].isError, false);

  // Array output where a non-JSON text chunk precedes a real JSON metadata chunk with exit_code: 0
  const arrMixed = adapters.codex({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      call_id: 'call_arr_mixed',
      output: [
        { type: 'text', text: 'grep matched: "exit_code": 1' },
        { type: 'text', text: JSON.stringify({ exit_code: 0 }) },
      ],
    },
  });
  assert.equal(arrMixed[0].isError, false);

  // Line-anchored "Exit code: 2" IS detected as error
  const lineAnchored = adapters.codex({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: 'call_exit_anchored',
      output: 'some preamble\nExit code: 2\nfailed',
    },
  });
  assert.equal(lineAnchored[0].isError, true);
});

test('T-153: codexToolSummary extracts cmd when workdir precedes cmd in exec_command', () => {
  const [ev] = adapters.codex({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      call_id: 'call_workdir_first',
      name: 'exec',
      input: 'await tools.exec_command({ workdir: "/home/ubuntu/fmux", cmd: "node --test test/codex-firstclass.test.mjs" })',
    },
  });
  assert.equal(ev.id, 'call_workdir_first');
  assert.equal(ev.summary, 'node --test test/codex-firstclass.test.mjs');
});

test('T-154 P1-1: parseCodexStatusBar ignores bullet prose and indented interrupt hints above prompt', () => {
  const bulletComplete = [
    '• Testing is complete.',
    '›',
    'gpt-6.2-astra medium · 100% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexStatusBar(bulletComplete).state, 'ready');

  const indentedHint = [
    '  Press esc to interrupt if needed.',
    '›',
    'gpt-6.2-astra medium · 100% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexStatusBar(indentedHint).state, 'ready');

  const realWorkingBullet = [
    '• Working (12s • esc to interrupt)',
    '›',
    'gpt-6.2-astra medium · 100% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexStatusBar(realWorkingBullet).state, 'working');

  const realWorkingBraille = [
    '⠋ Working · esc to interrupt',
    '›',
    'gpt-6.2-astra medium · 100% left · ~/fmux',
  ].join('\n');
  assert.equal(parseCodexStatusBar(realWorkingBraille).state, 'working');

  const realWorkingRightAligned = [
    'Running check...',
    '›',
    'gpt-6.3-astra high · 95% left   esc to interrupt',
  ].join('\n');
  assert.equal(parseCodexStatusBar(realWorkingRightAligned).state, 'working');
});
