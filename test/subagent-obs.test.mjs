import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { agyAdapter, createAgyAdapter, parseAgyStatusBar } from '../src/agy.mjs';
import { extractActiveSubagents, Registry } from '../src/registry.mjs';
import { fakeTmux, pane } from './helpers.mjs';

const CONV_ID = '46bb36cb-e450-4407-8515-42f82eea482d';
const SUB_1 = '2a0661e5-b362-45d0-8a80-f66ee184ff62';
const SUB_2 = '9c41f2d0-71ab-4f08-9e12-3456789abcde';

test('createAgyAdapter correlates invoke_subagent metadata (TypeName/Role/Model) with Created subagent events', () => {
  const adapt = createAgyAdapter();
  const lines = [
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-11T06:00:00Z',
      tool_calls: [
        {
          id: 'call-1',
          name: 'invoke_subagent',
          args: {
            TypeName: '"research"',
            Role: '"Codebase Explorer"',
            Model: '"pro"',
            Prompt: '"Scan src/agy.mjs and src/registry.mjs"',
          },
        },
        {
          id: 'call-2',
          name: 'default_api:invoke_subagent',
          args: {
            TypeName: '"self"',
            Role: '"Test Writer"',
            Model: '"inherit"',
            Prompt: '"Write unit tests"',
          },
        },
      ],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-11T06:00:01Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${SUB_1}",\n  "logAbsoluteUri": "file:///tmp/sub1.log"\n}`,
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-11T06:00:02Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${SUB_2}",\n  "logAbsoluteUri": "file:///tmp/sub2.log"\n}`,
    },
  ];

  const events = lines.flatMap(adapt);
  const sub1 = events.find((e) => e.type === 'task_start' && e.taskId === SUB_1);
  const sub2 = events.find((e) => e.type === 'task_start' && e.taskId === SUB_2);
  assert.ok(sub1);
  assert.equal(sub1.kind, 'subagent');
  assert.equal(sub1.subagentType, 'research');
  assert.equal(sub1.subagentRole, 'Codebase Explorer');
  assert.equal(sub1.subagentModel, 'pro');
  assert.equal(sub1.description, '[research] Codebase Explorer');
  assert.match(sub1.promptPreview, /Scan src\/agy\.mjs/);

  assert.ok(sub2);
  assert.equal(sub2.kind, 'subagent');
  assert.equal(sub2.subagentType, 'self');
  assert.equal(sub2.subagentRole, 'Test Writer');
  assert.equal(sub2.subagentModel, 'inherit');
  assert.equal(sub2.description, '[self] Test Writer');

  // Explicit manage_subagents kill emits task_end(killed).
  const killEvs = adapt({
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-11T06:01:00Z',
    tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: JSON.stringify([SUB_1]) } }],
  });
  const killed = killEvs.find((e) => e.type === 'task_end' && e.taskId === SUB_1);
  assert.ok(killed);
  assert.equal(killed.status, 'killed');
});

test('parseAgyStatusBar strictly parses real N task(s) and does not guess N subagent(s)', () => {
  const withTasks = parseAgyStatusBar('? for shortcuts                       Gemini 4 Neon · high · 2 task(s) · /tasks');
  assert.equal(withTasks.taskCount, 2);
  assert.equal(withTasks.state, 'ready');

  const noTasks = parseAgyStatusBar('? for shortcuts                       Gemini 4 Neon · high');
  assert.equal(noTasks.taskCount, 0);
});

test('Registry exposes activeSubagentCount and activeSubagents across live updates, completion, and tasks_reset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-sub-reg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(transcript, '');

  const tmux = fakeTmux([pane({ command: 'agy', title: 'agy' })]);
  const registry = new Registry({
    tmux,
    probe: {
      snapshot: () => ({ procs: new Map(), children: new Map() }),
      findAgent: () => ({ kind: 'agy', pid: 500 }),
      readClaudeMeta: () => null,
      locateTranscript: () => transcript,
    },
  });
  const append = (...rows) => fs.appendFileSync(transcript, rows.map((r) => JSON.stringify(r) + '\n').join(''));

  await registry.poll();
  const s = registry.resolve('work');
  assert.equal(s.activeSubagentCount, 0);
  assert.deepEqual(s.activeSubagents, []);

  // Launch 1 background command + 2 subagents.
  const t1 = '2026-12-11T06:10:00Z';
  const t2 = '2026-12-11T06:10:05Z';
  append(
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm test"' } },
        { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Codebase Explorer"', Model: '"pro"', Prompt: '"Check files"' } },
        { name: 'invoke_subagent', args: { TypeName: '"image-generator"', Role: '"Diagram Maker"', Model: '"flash"', Prompt: '"Draw diagram"' } },
      ],
    },
    {
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: t1,
      content: `Tool is running as a background task with task id: ${CONV_ID}/task-1\nTask Description: npm test`,
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: t1,
      content: `Created the following subagent:\n{"conversationId":"${SUB_1}","logAbsoluteUri":"file:///tmp/s1.log"}`,
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: t2,
      content: `Created the following subagent:\n{"conversationId":"${SUB_2}","logAbsoluteUri":"file:///tmp/s2.log"}`,
    },
  );
  await registry.poll();

  // Only subagents count toward activeSubagentCount (background command excluded).
  assert.equal(s.activeSubagentCount, 2);
  assert.equal(s.activeSubagents.length, 2);
  assert.deepEqual(s.activeSubagents[0], {
    id: SUB_1,
    typeName: 'research',
    role: 'Codebase Explorer',
    model: 'pro',
    startedAt: Date.parse(t1),
  });
  assert.deepEqual(s.activeSubagents[1], {
    id: SUB_2,
    typeName: 'image-generator',
    role: 'Diagram Maker',
    model: 'flash',
    startedAt: Date.parse(t2),
  });

  // First subagent finishes via SYSTEM_MESSAGE.
  append({
    type: 'SYSTEM_MESSAGE',
    created_at: '2026-12-11T06:11:00Z',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T06:11:00Z sender=${SUB_1} priority=HIGH content=Done exploring\n</SYSTEM_MESSAGE>`,
  });
  await registry.poll();
  assert.equal(s.activeSubagentCount, 1);
  assert.equal(s.activeSubagents[0].id, SUB_2);

  // Server restart tasks_reset clears all remaining active subagents to 0.
  append({
    type: 'SYSTEM_MESSAGE',
    created_at: '2026-12-11T06:12:00Z',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T06:12:00Z sender=system priority=HIGH content=All your subagents and background tasks have been stopped.\n</SYSTEM_MESSAGE>`,
  });
  await registry.poll();
  assert.equal(s.activeSubagentCount, 0);
  assert.deepEqual(s.activeSubagents, []);
  assert.deepEqual(extractActiveSubagents(s), []);
});

test('Registry hydrates running subagent metadata when attaching to an existing transcript', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-sub-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'transcript_full.jsonl');
  const rows = [
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"API Auditor"', Model: '"pro"' } }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-11T06:20:00Z',
      content: `Created the following subagent:\n{"conversationId":"${SUB_1}","logAbsoluteUri":"file:///tmp/s1.log"}`,
    },
  ];
  fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  // Backdate birthtime/mtime so Registry treats it as an existing transcript (fromStart = false).
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(transcript, oldTime, oldTime);

  const tmux = fakeTmux([pane({ command: 'agy', title: 'agy' })]);
  const registry = new Registry({
    tmux,
    probe: {
      snapshot: () => ({ procs: new Map(), children: new Map() }),
      findAgent: () => ({ kind: 'agy', pid: 600 }),
      readClaudeMeta: () => null,
      locateTranscript: () => transcript,
    },
  });

  await registry.poll();
  const s = registry.resolve('work');
  assert.equal(s.activeSubagentCount, 1);
  assert.equal(s.activeSubagents[0].typeName, 'research');
  assert.equal(s.activeSubagents[0].role, 'API Auditor');
  assert.equal(s.activeSubagents[0].model, 'pro');
});

test('app.js subagent and supervisorDrift badge helpers format and handle optional fields safely', () => {
  const src = fs.readFileSync(path.resolve('src/web/assets/app.js'), 'utf8');
  // Extract the pure helper functions from app.js and verify their behavior in a clean VM sandbox.
  const start = src.indexOf('function formatSubagentElapsed(');
  const end = src.indexOf('function patchRosterBadges(');
  assert.ok(start >= 0 && end > start, 'badge helper block must exist in app.js');

  const ctx = vm.createContext({ Date, Math, Number, Array, String });
  vm.runInContext(src.slice(start, end), ctx);

  const now = Date.parse('2026-12-11T06:32:15Z');
  const info = ctx.getSessionSubagentInfo({
    activeSubagentCount: 2,
    activeSubagents: [
      { id: SUB_1, typeName: 'research', role: 'Codebase Explorer', model: 'pro', startedAt: now - 75000 },
      { id: SUB_2, typeName: 'self', role: 'Patcher', model: 'inherit', startedAt: now - 12000 },
    ],
  });
  assert.equal(info.count, 2);
  const tip = ctx.formatSubagentTooltip(info.list, info.count, now);
  assert.match(tip, /运行中 Subagent \(2\)/);
  assert.match(tip, /\[research\] Codebase Explorer \(pro\) · 1m 15s/);
  assert.match(tip, /\[self\] Patcher \(inherit\) · 12s/);

  // Fallback to tasks array when activeSubagentCount is absent.
  const fallback = ctx.getSessionSubagentInfo({
    tasks: [
      { id: SUB_1, kind: 'subagent', status: 'running', description: '[research] Fallback', startedAt: now - 5000 },
      { id: 'cmd-1', kind: 'command', status: 'running', description: 'npm test', startedAt: now - 5000 },
    ],
  });
  assert.equal(fallback.count, 1);
  assert.equal(fallback.list.length, 1);

  // Supervisor drift tooltip handles null/inactive safely and renders reason + suggestion when active.
  assert.equal(ctx.formatSupervisorDriftTooltip(null), '');
  assert.equal(ctx.formatSupervisorDriftTooltip({ active: false, reason: 'none' }), '');
  const driftTip = ctx.formatSupervisorDriftTooltip({
    active: true,
    reason: '主管连续亲自修改 4 个业务文件',
    suggestion: '建议派发给临时 Worker 并行实现',
  });
  assert.match(driftTip, /主管行为偏离提醒/);
  assert.match(driftTip, /主管连续亲自修改 4 个业务文件/);
  assert.match(driftTip, /建议派发给临时 Worker 并行实现/);
});
