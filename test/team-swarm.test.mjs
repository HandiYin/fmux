import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startWebServer } from '../src/web.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { buildSupervisorProtocolPrompt, DEFAULT_CODEX_REVIEWER_EFFORT, DEFAULT_CODEX_REVIEWER_MODEL, DEFAULT_REVIEWER_MODEL, DEFAULT_WORKER_AGENT, hasAgyPromptDraft, REVIEWER_MODEL_CHOICES, TeamCoordinator } from '../src/team.mjs';
import { harness, session } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const HEADERS = { Authorization: 'Bearer swarm-tok', 'Content-Type': 'application/json' };

function claudeUserLine(text) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
}

function claudeToolLine(name, input, id = 'toolu') {
  return `${JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  })}\n`;
}

function claudeToolResultLine(toolUseId, content = '', isError = false) {
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }] },
  })}\n`;
}

function stallTranscript() {
  return [
    claudeUserLine('修复测试失败'),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't1'),
    claudeToolResultLine('t1', 'pytest failed exit code 1', true),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't2'),
    claudeToolResultLine('t2', 'pytest failed exit code 1', true),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't3'),
    claudeToolResultLine('t3', 'pytest failed exit code 1', true),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't4'),
    claudeToolResultLine('t4', 'pytest failed exit code 1', true),
  ].join('');
}

function healthyTranscript() {
  return [
    claudeUserLine('按计划改完三个文件'),
    claudeToolLine('Read', { file_path: '/tmp/alpha.txt' }, 'h1'),
    claudeToolLine('Read', { file_path: '/tmp/beta.txt' }, 'h2'),
    claudeToolLine('Read', { file_path: '/tmp/gamma.txt' }, 'h3'),
  ].join('');
}

async function setupSwarmTest(t, { sessions: sessionDefs = [] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-swarm-'));
  const projDir = path.join(tmp, 'proj');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const projectStore = createProjectStore(stateDir);
  const h = harness({ sessions: [] });
  h.cfg.agents.agy = { flags: '', command: 'agy', continue: 'agy -c', resume: 'agy -r {id}' };
  h.cfg.agents.claude = { flags: '-d', command: 'claude {flags} -n {name}', continue: 'claude {flags} -c', resume: 'claude {flags} -r {id}' };
  h.cfg.stateDir = stateDir;
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: 'swarm-tok',
    quotaProbe: false,
    teamWakeupDebounceMs: 20,
    queueVerifyMs: 5000,
  };
  h.cfg.highlight = { enabled: false };

  const sessions = {};
  for (const def of sessionDefs) {
    const transcript = path.join(tmp, `${def.name}.jsonl`);
    fs.writeFileSync(transcript, def.transcript || '');
    const s = session({
      key: def.key,
      name: def.name,
      tmuxSession: def.name,
      kind: def.kind || 'claude',
      cwd: projDir,
      transcript,
      status: def.status || 'idle',
      model: def.model || 'opus',
      effort: def.effort || 'high',
    });
    h.router.registry.sessions.set(s.key, s);
    h.tmux.screens.set(s.key, 'Claude Code session ready\n');
    sessions[def.name] = s;
  }

  const web = await startWebServer({ router: h.router, cfg: h.cfg, projectStore });
  t.after(async () => {
    await web.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${web.port}`;
  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ name: 'SwarmProj', rootCwd: projDir }),
  })).json();
  assert.equal(pRes.ok, true);
  const pid = pRes.project.id;
  for (const s of Object.values(sessions)) projectStore.assign(s, pid);
  return { tmp, projDir, stateDir, projectStore, h, web, base, headers: HEADERS, pid, sessions };
}

test('swarm: reportProgress auto-admits evidence and broadcasts to teammate inbox without echo', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%11', name: 'swarm-w1', kind: 'claude' },
      { key: '%12', name: 'swarm-w2', kind: 'claude' },
    ],
  });

  const taskRes = await (await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/tasks`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({
      title: 'Wire swarm backend',
      description: 'wire evidence library and live inbox',
      assignee: 'swarm-w1',
      status: 'in_progress',
    }),
  })).json();
  assert.equal(taskRes.ok, true);
  const taskId = taskRes.task.id;

  const rep = await ctx.h.router.api['team.report']({
    project: ctx.pid,
    cwd: ctx.projDir,
    workerRef: 'swarm-w1',
    taskId,
    status: 'done',
    summary: '已接入证据库与实时广播',
    artifacts: ['/tmp/swarm-artifact.txt'],
    evidence: 'node --test test/team-swarm.test.mjs PASS',
  });
  assert.equal(rep.ok, true);

  const team = ctx.web.team.getTeam(ctx.pid);
  assert.ok(team);
  assert.equal(team.evidence.length, 1);
  const ev = team.evidence[0];
  assert.equal(ev.taskId, taskId);
  assert.equal(ev.owner, 'swarm-w1');
  assert.equal(ev.title, 'Wire swarm backend');
  assert.equal(ev.summary, '已接入证据库与实时广播');
  assert.deepEqual(ev.artifacts, ['/tmp/swarm-artifact.txt']);
  assert.equal(ev.evidenceText, 'node --test test/team-swarm.test.mjs PASS');
  assert.equal(ev.outcome, 'done');
  // T-70 P1-3 / P1 #41: reporting a task done through reportProgress auto-verifies its newly admitted evidence as auto_report.
  assert.equal(ev.verification.status, 'verified');
  assert.equal(ev.verification.verifiedBy, 'auto_report');
  assert.equal(ev.verification.verificationSource, 'auto_report');
  assert.equal(ev.verification.provenance, 'controller_authenticated_task_report');

  assert.equal(team.inbox.length, 1);
  const bcast = team.inbox[0];
  assert.equal(bcast.from, 'swarm-w1');
  assert.equal(bcast.kind, 'report');
  assert.equal(bcast.refId, ev.id);
  assert.match(bcast.text, /已接入证据库与实时广播/);

  const inboxW2 = ctx.web.team.collectWorkerInbox(ctx.pid, { workerName: 'swarm-w2', limit: 10, advanceCursor: true });
  assert.equal(inboxW2.items.length, 1);
  assert.equal(inboxW2.items[0].seq, bcast.seq);
  assert.equal(inboxW2.lastSeq, bcast.seq);
  assert.match(inboxW2.formattedText, /TEAM INBOX/);
  assert.match(inboxW2.formattedText, /swarm-w1/);
  assert.match(inboxW2.formattedText, /已接入证据库与实时广播/);

  const persisted = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'teams.json'), 'utf8'));
  assert.equal(persisted.teams[ctx.pid].inboxCursors['swarm-w2'], bcast.seq);

  const inboxW2Again = ctx.web.team.collectWorkerInbox(ctx.pid, { workerName: 'swarm-w2', limit: 10, advanceCursor: true });
  assert.equal(inboxW2Again.items.length, 0, 'cursor must advance after reading');

  const inboxW1 = ctx.web.team.collectWorkerInbox(ctx.pid, { workerName: 'swarm-w1', limit: 10, advanceCursor: false });
  assert.equal(inboxW1.items.length, 0, 'sender must not receive its own broadcast echo');

  const led = ctx.web.team.addLedgerEntry(ctx.pid, {
    kind: 'decision',
    text: '采用共享证据库与实时 inbox',
    actor: 'swarm-w1',
  });
  assert.equal(led.ok, true);
  const ledgerBcast = team.inbox[team.inbox.length - 1];
  assert.equal(ledgerBcast.kind, 'ledger');
  assert.equal(ledgerBcast.refId, led.entry.id);
  assert.match(ledgerBcast.text, /采用共享证据库与实时 inbox/);

  const summary = ctx.web.team.snapshotProjectSummary(ctx.pid);
  assert.equal(summary.summaryOnly, true);
  assert.equal(summary.swarm, undefined, 'summaryOnly must not embed full swarm payload');
  assert.ok(summary.swarmStats);
  assert.equal(summary.swarmStats.evidenceTotal, 1);
  assert.equal(summary.swarmStats.evidenceUnverified, 0, 'done report evidence was auto-verified');
  assert.equal(summary.swarmStats.inboxTotal, 2);
  assert.equal(summary.swarmStats.msMode, 'one_way');
});

test('swarm HTTP end-to-end: swarm summary, evidence lifecycle, broadcast/inbox, modelswitch', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%11', name: 'swarm-w1', kind: 'claude', status: 'working', transcript: stallTranscript() },
      { key: '%12', name: 'swarm-w2', kind: 'claude', transcript: healthyTranscript() },
    ],
  });
  const api = (pathname, init = {}) => fetch(`${ctx.base}${pathname}`, {
    method: init.method || 'GET',
    headers: ctx.headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const json = async (pathname, init = {}) => {
    const res = await api(pathname, init);
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  // 1) GET /team/swarm
  let { res, data } = await json(`/api/projects/${ctx.pid}/team/swarm`);
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.swarm.evidence.total, 0);
  assert.equal(data.swarm.inbox.total, 0);
  assert.equal(data.swarm.modelSwitch.enabled, false);
  assert.equal(data.swarm.modelSwitch.mode, 'one_way');
  assert.ok(Array.isArray(data.swarm.timeline));
  assert.ok(Array.isArray(data.swarm.worktrees));

  // Full snapshot carries swarm; summaryOnly carries compact swarmStats only
  const fullSnap = ctx.web.team.snapshotProject(ctx.pid);
  assert.ok(fullSnap.swarm);
  const summarySnap = ctx.web.team.snapshotProjectSummary(ctx.pid);
  assert.equal(summarySnap.swarm, undefined);
  assert.deepEqual(
    Object.keys(summarySnap.swarmStats).sort(),
    ['activeStallsCount', 'estimatedSavedCalls', 'evidenceTotal', 'evidenceUnverified', 'inboxTotal', 'msEnabled', 'msMode'].sort(),
  );

  // 2) Evidence: admit -> preview -> unfold -> cite -> verify
  const longSummary = 'Pixel diff pipeline ready '.repeat(20).trim();
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence`, {
    method: 'POST',
    body: {
      taskId: 'T-09',
      owner: 'swarm-w1',
      title: 'Pixel diff validation',
      summary: longSummary,
      artifacts: ['reports/pixel-diff.png'],
      evidenceText: 'full run log: 120 frames, max diff 0.002',
      outcome: 'done',
      worktree: '/tmp/wt-swarm',
      branch: 'feat/swarm-evidence',
      provenance: 'controller_authenticated_task_report',
    },
  }));
  assert.equal(res.status, 201);
  assert.equal(data.ok, true);
  const eid = data.entry?.id || data.id;
  assert.equal(eid, 'e-T-09-1');
  assert.equal(data.entry.verification.status, 'unverified');
  assert.equal(data.entry.verification.provenance, 'manual_api_submission', 'HTTP submissions cannot spoof controller provenance');
  assert.equal(data.entry.worktree, '/tmp/wt-swarm');
  assert.equal(data.entry.branch, 'feat/swarm-evidence');

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence?query=Pixel&actor=reviewer`));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0].id, eid);
  assert.equal(data.entries[0].previewTruncated, true);
  assert.equal(data.entries[0].evidenceText, undefined, 'preview must not leak full evidence text');
  assert.match(data.entries[0].unfoldHint, new RegExp(eid));

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence?id=${eid}&actor=reviewer&taskId=T-09`));
  assert.equal(res.status, 200);
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0].evidenceText, 'full run log: 120 frames, max diff 0.002');

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence`, {
    method: 'POST',
    body: { action: 'cite', actor: 'reviewer', taskId: 'T-09', ids: [eid] },
  }));
  assert.equal(res.status, 201);
  assert.deepEqual(data.citedIds, [eid]);

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence/${encodeURIComponent(eid)}/verify`, {
    method: 'POST',
    body: { verdict: 'verified', note: 'reproduced locally', verifiedBy: 'reviewer' },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.entry.id, eid);
  assert.equal(data.entry.verification.status, 'verified');
  assert.equal(data.entry.verification.verifiedBy, 'operator', 'verifier identity is bound by the server');
  assert.equal(data.entry.verification.verifyNote, 'reproduced locally');

  // Verify endpoint requires an explicit verdict and rejects spoofed identities.
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence/${encodeURIComponent(eid)}/verify`, {
    method: 'POST',
    body: { note: 'missing verdict', verifiedBy: 'attacker' },
  }));
  assert.equal(res.status, 400);
  assert.equal(data.ok, undefined);
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/evidence/${encodeURIComponent(eid)}/verify`, {
    method: 'POST',
    body: { verdict: 'maybe', verifiedBy: 'attacker' },
  }));
  assert.equal(res.status, 400);

  // 3) Broadcast and worker inbox
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    body: { from: 'swarm-w1', text: '接口已冻结，请基于新契约联调', kind: 'note' },
  }));
  assert.equal(res.status, 201);
  assert.equal(data.ok, true);
  assert.equal(data.item.from, 'swarm-w1');
  assert.match(data.item.text, /接口已冻结/);
  const bseq = data.item.seq;
  assert.ok(Array.isArray(data.pushedTo));

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/inbox?worker=swarm-w2&limit=10&advance=1`));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].seq, bseq);
  assert.match(data.formattedText, /TEAM INBOX/);
  assert.match(data.formattedText, /接口已冻结/);

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/inbox?worker=swarm-w2&limit=10&advance=1`));
  assert.equal(data.items.length, 0, 'inbox cursor should persist across calls');

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/inbox?worker=swarm-w1&limit=10&advance=1`));
  assert.equal(data.items.length, 0, 'worker should not see own broadcast echo');

  // 4) ModelSwitch: on -> off -> mode/judgeEvery -> check -> eval
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/modelswitch`, {
    method: 'POST',
    body: { enabled: true, mode: 'bidirectional', judgeEvery: 5 },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.modelSwitch.enabled, true);
  assert.equal(data.modelSwitch.mode, 'bidirectional');
  assert.equal(data.modelSwitch.judgeEvery, 5);
  {
    const swarmRes = await (await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/swarm`, { headers: ctx.headers })).json();
    assert.equal(swarmRes.ok, true);
    assert.equal(swarmRes.swarm.modelSwitch.judgeEvery, 5, 'judgeEvery must be present in swarm snapshot');
  }

  let persisted = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'teams.json'), 'utf8'));
  assert.equal(persisted.teams[ctx.pid].modelSwitchState.enabled, true);
  assert.equal(persisted.teams[ctx.pid].modelSwitchState.mode, 'bidirectional');
  assert.equal(persisted.teams[ctx.pid].modelSwitchState.judgeEvery, 5);

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/modelswitch`, {
    method: 'POST',
    body: { enabled: false },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.modelSwitch.enabled, false);
  assert.equal(data.modelSwitch.mode, 'bidirectional', 'mode must persist when only toggling enabled');

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/modelswitch`, {
    method: 'POST',
    body: { enabled: true, mode: 'one_way', judgeEvery: 2 },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.modelSwitch.enabled, true);
  assert.equal(data.modelSwitch.mode, 'one_way');
  assert.equal(data.modelSwitch.judgeEvery, 2);

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/modelswitch`, {
    method: 'POST',
    body: { action: 'check' },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.ok(Array.isArray(data.actions));
  const alert = data.actions.find((a) => a.action === 'stall_alert' && a.sessionName === 'swarm-w1');
  assert.ok(alert, 'stall transcript must raise a zero-cost stall_alert');
  assert.equal(alert.signal, 'repeated_failure');
  assert.ok(data.modelSwitch.activeStalls >= 1);
  assert.ok(ctx.web.team.getTeam(ctx.pid).swarmEvents.some((e) => e.kind === 'stall_alert'));

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/modelswitch`, {
    method: 'POST',
    body: { action: 'evaluate', judgeEvery: 99 },
  }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.actions.some((a) => a.action === 'stall_alert' && a.sessionName === 'swarm-w1'));
  assert.equal(data.modelSwitch.judgeEvery, 99);

  // 5) Full evaluate with injected judge + switchModel hook: downshift then stall-triggered upshift
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'bidirectional', judgeEvery: 1 });
  const ctrl = coordinator.getModelSwitchController(ctx.pid, coordinator.getTeam(ctx.pid));
  ctrl.fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({ handoff: true, phase: 'execution', reason: '方案已定，剩余为常规改动' }),
        },
      }],
    }),
  });
  const switchCalls = [];
  const down = await coordinator.evaluateModelSwitch(ctx.pid, {
    switchModel: async ({ session, target, command }) => {
      switchCalls.push({ sessionName: session.name, target, command });
      return { switched: true };
    },
  });
  const downAction = down.actions.find((a) => a.action === 'downshift' && a.sessionName === 'swarm-w2');
  assert.ok(downAction, 'healthy worker should be downshifted by judge');
  assert.equal(downAction.switched, true);
  assert.equal(downAction.target.model, 'sonnet');
  assert.equal(downAction.target.command, '/model sonnet');
  assert.ok(switchCalls.some((c) => c.sessionName === 'swarm-w2' && c.command === '/model sonnet'));
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%12'].switchedDown, true);
  assert.ok(coordinator.getTeam(ctx.pid).swarmEvents.some((e) => e.kind === 'model_switch'));

  fs.writeFileSync(ctx.sessions['swarm-w2'].transcript, stallTranscript());
  ctrl._session('%12').cooldownUntil = 0;
  ctrl.fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({ handback: true, phase: 'stall', reason: '测试持续失败，需切回强模型' }),
        },
      }],
    }),
  });
  const up = await coordinator.evaluateModelSwitch(ctx.pid, {
    switchModel: async ({ session, target, command }) => {
      switchCalls.push({ sessionName: session.name, target, command });
      return { switched: true };
    },
  });
  const upAction = up.actions.find((a) => a.action === 'upshift' && a.sessionName === 'swarm-w2');
  assert.ok(upAction, 'downshifted worker hitting a stall should upshift in bidirectional mode');
  assert.equal(upAction.switched, true);
  assert.equal(upAction.target.model, 'opus');
  assert.equal(upAction.target.command, '/model opus');
  assert.ok(switchCalls.some((c) => c.sessionName === 'swarm-w2' && c.command === '/model opus'));
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%12'].switchedDown, false);

  persisted = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'teams.json'), 'utf8'));
  assert.equal(persisted.teams[ctx.pid].evidence[0].verification.status, 'verified');
  assert.ok(persisted.teams[ctx.pid].swarmEvents.some((e) => e.kind === 'model_switch'));
  assert.ok(persisted.teams[ctx.pid].modelSwitchState.sessions['%12']);
});

function simpleTurns(count = 3, prompt = 'task') {
  return [{
    prompt,
    texts: ['done'],
    tools: Array.from({ length: count }, (_, i) => ({ name: 'read_file', summary: `src/f-${i}.mjs` })),
  }];
}

function handoffFetch(state = {}) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            handoff: true,
            phase: state.phase || 'routine_execution',
            reason: state.reason || '方案已定，剩余为常规改动',
          }),
        },
      }],
    }),
  });
}

test('broadcast isolation: strict project membership, supervisor/reviewer/takeover exclusion, exact target, and strict push boolean', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%20', name: 'bc-lead', kind: 'claude' },
      { key: '%21', name: 'bc-w1', kind: 'claude' },
      { key: '%22', name: 'bc-w2', kind: 'claude' },
      { key: '%23', name: 'bc-rev', kind: 'claude' },
      { key: '%24', name: 'bc-taken', kind: 'claude' },
      { key: '%25', name: 'bc-other', kind: 'claude' },
      { key: '%26', name: 'bc-left', kind: 'claude' },
    ],
  });
  const api = (pathname, init = {}) => fetch(`${ctx.base}${pathname}`, {
    method: init.method || 'GET',
    headers: ctx.headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const json = async (pathname, init = {}) => {
    const res = await api(pathname, init);
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  const p2Res = await (await fetch(`${ctx.base}/api/projects`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ name: 'OtherProj', rootCwd: ctx.projDir }),
  })).json();
  assert.equal(p2Res.ok, true);
  ctx.projectStore.assign(ctx.sessions['bc-other'], p2Res.project.id);
  ctx.projectStore.assign(ctx.sessions['bc-left'], null);

  // Create the team via the coordinator, then seed stale/incorrect member records.
  await json(`/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    body: { from: 'user', text: 'init team', kind: 'note' },
  });
  const team = ctx.web.team.getTeam(ctx.pid);
  assert.ok(team);
  team.supervisorId = 'bc-lead';
  Object.assign(team.members, {
    'bc-lead': { id: 'bc-lead', name: 'bc-lead', role: 'Supervisor', isSupervisor: false },
    'bc-w1': { id: 'bc-w1', name: 'bc-w1', role: 'Worker' },
    'bc-w2': { id: 'bc-w2', name: 'bc-w2', role: 'Worker' },
    'bc-rev': { id: 'bc-rev', name: 'bc-rev', role: 'Reviewer (c-01)', isReviewer: true },
    'bc-taken': { id: 'bc-taken', name: 'bc-taken', role: 'Worker', humanTakeover: true },
    'bc-other': { id: 'bc-other', name: 'bc-other', role: 'Worker' },
    'bc-left': { id: 'bc-left', name: 'bc-left', role: 'Worker' },
  });

  const pushed = await ctx.web.team.postBroadcast(ctx.pid, {
    from: 'bc-w1',
    text: 'status update',
    kind: 'note',
    push: true,
  });
  assert.deepEqual(pushed.pushedTo, ['bc-w2']);
  assert.ok(!ctx.h.tmux.sent.some(([k]) => k === '%20' || k === '%21' || k === '%23' || k === '%24' || k === '%25' || k === '%26'));

  // Exact case-insensitive target matches.
  const exact = await ctx.web.team.postBroadcast(ctx.pid, {
    from: 'user',
    text: 'target exact',
    target: 'BC-W2',
    push: true,
  });
  assert.deepEqual(exact.pushedTo, ['bc-w2']);
  assert.equal(exact.targetMissing, false);

  // Substring and cross-project targets never fall back to everyone.
  for (const target of ['w2', 'bc-other', 'bc-lead', 'bc-rev', 'bc-taken', 'bc-left', 'does-not-exist']) {
    const out = await ctx.web.team.postBroadcast(ctx.pid, {
      from: 'user',
      text: `missing target ${target}`,
      target,
      push: true,
    });
    assert.deepEqual(out.pushedTo, [], `target ${target} must not receive broadcast`);
    assert.equal(out.targetMissing, true, `target ${target} must report targetMissing`);
  }
  // A sender can never push a targeted broadcast back to itself.
  const selfTarget = await ctx.web.team.postBroadcast(ctx.pid, {
    from: 'bc-w1',
    text: 'self target',
    target: 'bc-w1',
    push: true,
  });
  assert.deepEqual(selfTarget.pushedTo, []);
  assert.equal(selfTarget.targetMissing, true);

  // HTTP route only treats literal boolean true as push.
  const beforeHttp = ctx.h.tmux.sent.length;
  let { res, data } = await json(`/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    body: { from: 'user', text: 'string false', target: 'bc-w2', push: 'false' },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(data.pushedTo, []);
  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    body: { from: 'user', text: 'string true', target: 'bc-w2', push: 'true' },
  }));
  assert.equal(res.status, 201);
  assert.deepEqual(data.pushedTo, []);
  assert.equal(ctx.h.tmux.sent.length, beforeHttp);

  ({ res, data } = await json(`/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    body: { from: 'user', text: 'boolean true', target: 'bc-w2', push: true },
  }));
  assert.equal(res.status, 201);
  assert.deepEqual(data.pushedTo, ['bc-w2']);
});

test('model switch authorization excludes supervisor, reviewer, manual override, takeover, detached and non-idle sessions', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%30', name: 'ms-lead', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%31', name: 'ms-rev', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%32', name: 'ms-manual', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%33', name: 'ms-takeover', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%34', name: 'ms-busy', kind: 'claude', model: 'opus', effort: 'high', status: 'working' },
      { key: '%35', name: 'ms-left', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%36', name: 'ms-worker', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.supervisorId = 'ms-lead';
  team.members = {
    'ms-lead': { id: 'ms-lead', name: 'ms-lead', role: 'Supervisor' },
    'ms-rev': { id: 'ms-rev', name: 'ms-rev', role: 'Reviewer', isReviewer: true },
    'ms-manual': { id: 'ms-manual', name: 'ms-manual', role: 'Worker', manualModelOverride: true },
    'ms-takeover': { id: 'ms-takeover', name: 'ms-takeover', role: 'Worker', humanTakeover: true },
    'ms-busy': { id: 'ms-busy', name: 'ms-busy', role: 'Worker' },
    'ms-left': { id: 'ms-left', name: 'ms-left', role: 'Worker' },
    'ms-worker': { id: 'ms-worker', name: 'ms-worker', role: 'Worker' },
  };
  coordinator.manualModelOverrides.add('ms-manual');
  ctx.projectStore.assign(ctx.sessions['ms-left'], null);

  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  let fetchCalls = 0;
  ctrl.fetchImpl = async () => {
    fetchCalls += 1;
    return handoffFetch()();
  };
  const seenTurns = [];
  const switchCalls = [];
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => {
      seenTurns.push(s.name);
      return simpleTurns(2, `task ${s.name}`);
    },
    switchModel: async ({ session, target, command, commands }) => {
      switchCalls.push({ name: session.name, target, command, commands });
      return { switched: true };
    },
  });

  assert.deepEqual(seenTurns, ['ms-busy', 'ms-worker']);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(out.actions.map((a) => a.sessionName), ['ms-worker']);
  assert.equal(out.actions[0].action, 'downshift');
  assert.equal(out.actions[0].switched, true);
  assert.equal(out.actions[0].committed, true);
  assert.deepEqual(switchCalls.map((c) => c.name), ['ms-worker']);
  assert.deepEqual(switchCalls[0].commands, ['/model sonnet', '/effort medium']);
  assert.equal(switchCalls[0].command, '/model sonnet');
  const state = coordinator.getTeam(ctx.pid).modelSwitchState;
  assert.equal(state.sessions['%36'].switchedDown, true);
  for (const excluded of ['%30', '%31', '%32', '%33', '%35']) {
    assert.equal(state.sessions[excluded], undefined, `excluded session ${excluded} must not be tracked`);
  }
  // Working session only enters stall detection; it must never be model-switched.
  assert.equal(state.sessions['%34'].switchedDown, false);
  assert.equal(state.sessions['%34'].switches.length, 0);
  assert.equal(state.sessions['%34'].lastStall, null);
});

test('model switch race defenses: draft, capture failure, and busy race fail closed without committing or saving calls', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%40', name: 'ms-draft', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%41', name: 'ms-cap', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%42', name: 'ms-race', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-draft': { id: 'ms-draft', name: 'ms-draft', role: 'Worker' },
    'ms-cap': { id: 'ms-cap', name: 'ms-cap', role: 'Worker' },
    'ms-race': { id: 'ms-race', name: 'ms-race', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.fetchImpl = async () => handoffFetch()();

  // Draft in input box -> fail closed.
  ctx.h.tmux.screens.set('%40', '────────────────\n❯ unfinished user draft\n────────────────\n');
  // Capture throws -> fail closed.
  ctx.h.tmux.screens.set('%41', 'Claude Code session ready\n');
  const origCapture = ctx.h.tmux.capture;
  ctx.h.tmux.capture = async (id) => {
    if (id === '%41') throw new Error('tmux capture failed');
    return origCapture(id);
  };
  // Session turns busy while the async judge is running -> fail closed.
  ctx.h.tmux.screens.set('%42', 'Claude Code session ready\n');
  ctx.sessions['ms-race'].status = 'idle';
  ctrl.fetchImpl = async (url, init) => {
    if (String(init?.body || '').includes('ms-draft') || coordinator.__dummy === undefined) {
      // no-op: status flip happens only for ms-race below
    }
    return handoffFetch()();
  };
  let raceFlipped = false;
  const realFetch = ctrl.fetchImpl;
  ctrl.fetchImpl = async (url, init) => {
    const body = String(init?.body || '');
    if (!raceFlipped && body.includes('ms-race')) {
      raceFlipped = true;
      ctx.sessions['ms-race'].status = 'working';
    }
    return realFetch(url, init);
  };

  let hookCalls = 0;
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
    switchModel: async () => {
      hookCalls += 1;
      return { switched: true };
    },
  });
  assert.equal(hookCalls, 0);
  const byName = Object.fromEntries(out.actions.map((a) => [a.sessionName, a]));
  assert.equal(byName['ms-draft'].switched, false);
  assert.equal(byName['ms-draft'].skipReason, 'prompt_draft');
  assert.equal(byName['ms-cap'].switched, false);
  assert.equal(byName['ms-cap'].skipReason, 'capture_failed');
  assert.equal(byName['ms-race'].switched, false);
  assert.equal(byName['ms-race'].skipReason, 'not_idle');
  for (const a of out.actions) assert.equal(a.committed, false);
  const state = coordinator.getTeam(ctx.pid).modelSwitchState;
  for (const key of ['%40', '%41', '%42']) {
    assert.equal(state.sessions[key].switchedDown, false);
    assert.equal(state.sessions[key].switches.length, 0);
    assert.equal(state.sessions[key].estimatedSavedCalls, 0);
  }
});

test('model switch Claude two-step command sending and per-project concurrency lock', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%45', name: 'ms-step', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%46', name: 'ms-lock', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-step': { id: 'ms-step', name: 'ms-step', role: 'Worker' },
    'ms-lock': { id: 'ms-lock', name: 'ms-lock', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.fetchImpl = async () => handoffFetch()();

  // Step 1: actual tmux send emits each Claude command with delay; simulate CLI updating live status bar.
  const origSendText = ctx.h.tmux.sendText;
  ctx.h.tmux.sendText = async (key, text, opts) => {
    const res = await origSendText.call(ctx.h.tmux, key, text, opts);
    const live = ctx.sessions['ms-step'];
    if (key === '%45' && live) {
      if (text === '/model sonnet') live.model = 'sonnet';
      if (text === '/effort medium') live.effort = 'medium';
    }
    return res;
  };
  const sentBefore = ctx.h.tmux.sent.length;
  const stepOut = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => (s.name === 'ms-step' ? simpleTurns(2, 'step') : []),
    liveSessions: [ctx.sessions['ms-step']],
  });
  ctx.h.tmux.sendText = origSendText;
  const stepAction = stepOut.actions.find((a) => a.sessionName === 'ms-step');
  assert.ok(stepAction);
  assert.equal(stepAction.switched, true);
  assert.equal(stepAction.committed, true);
  assert.deepEqual(stepAction.target.commands, ['/model sonnet', '/effort medium']);
  const sent = ctx.h.tmux.sent.slice(sentBefore).filter(([k]) => k === '%45').map(([, text]) => text);
  assert.deepEqual(sent, ['/model sonnet', '/effort medium']);

  // Step 2: concurrent manual/watchdog evaluations are serialized and only send once.
  let fetchCalls = 0;
  let hookCalls = 0;
  ctrl.fetchImpl = async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 30));
    return handoffFetch()();
  };
  const lockTurns = [{
    prompt: 'lock task',
    tools: [{ name: 'read_file', summary: 'src/a.mjs' }],
  }];
  const hook = async () => {
    hookCalls += 1;
    return { switched: true };
  };
  const [a, b] = await Promise.all([
    coordinator.evaluateModelSwitch(ctx.pid, {
      turnsProvider: () => lockTurns,
      liveSessions: [ctx.sessions['ms-lock']],
      switchModel: hook,
    }),
    coordinator.evaluateModelSwitch(ctx.pid, {
      turnsProvider: () => lockTurns,
      liveSessions: [ctx.sessions['ms-lock']],
      switchModel: hook,
    }),
  ]);
  assert.equal(fetchCalls, 1, 'concurrent evaluation must not double-judge/send');
  assert.equal(hookCalls, 1, 'concurrent evaluation must not double-send');
  const downs = [...a.actions, ...b.actions].filter((x) => x.action === 'downshift');
  assert.equal(downs.length, 1);
  assert.equal(downs[0].switched, true);
});

test('model switch prunes offline/detached sessions, skips disabled empty scans, and saves only on real change', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%50', name: 'ms-prune', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 5 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'ms-prune': { id: 'ms-prune', name: 'ms-prune', role: 'Worker' } };
  ctx.sessions['ms-prune'].status = 'working';
  const stallTurns = [{
    prompt: 'stuck',
    tools: Array.from({ length: 4 }, () => ({ name: 'bash', summary: 'pytest', failed: true })),
  }];
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    turnsProvider: () => stallTurns,
  });
  assert.equal(out.actions[0].action, 'stall_alert');
  assert.ok(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%50'].lastStall);
  assert.equal(coordinator.getModelSwitchSnapshot(ctx.pid).activeStalls, 1);

  // Detached from the project -> snapshot prunes state and residual alerts.
  ctx.projectStore.assign(ctx.sessions['ms-prune'], null);
  const detachedSnap = coordinator.getModelSwitchSnapshot(ctx.pid);
  assert.equal(detachedSnap.sessions['%50'], undefined);
  assert.equal(detachedSnap.activeStalls, 0);

  // Re-assigned then offline -> snapshot prunes too.
  ctx.projectStore.assign(ctx.sessions['ms-prune'], ctx.pid);
  await coordinator.evaluateModelSwitch(ctx.pid, { checkStallsOnly: true, turnsProvider: () => stallTurns });
  assert.ok(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%50']);
  ctx.h.router.registry.sessions.delete('%50');
  const offlineSnap = coordinator.getModelSwitchSnapshot(ctx.pid);
  assert.equal(offlineSnap.sessions['%50'], undefined);
  assert.equal(offlineSnap.activeStalls, 0);

  // Re-add an idle worker with healthy below-threshold turns: repeated clean evaluations do not save.
  const clean = ctx.sessions['ms-prune'];
  clean.status = 'idle';
  ctx.h.router.registry.sessions.set('%50', clean);
  let saves = 0;
  const origSave = coordinator.save.bind(coordinator);
  coordinator.save = (...args) => {
    saves += 1;
    return origSave(...args);
  };
  await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: () => simpleTurns(2, 'clean'),
  });
  saves = 0;
  await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: () => simpleTurns(2, 'clean'),
  });
  await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: () => simpleTurns(2, 'clean'),
  });
  assert.equal(saves, 0, 'unchanged evaluations must not persist state');

  // Disabled with no live worker: skip scanning completely.
  coordinator.configureModelSwitch(ctx.pid, { enabled: false });
  ctx.h.router.registry.sessions.delete('%50');
  let scanCalls = 0;
  const skipOut = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: () => {
      scanCalls += 1;
      return stallTurns;
    },
  });
  assert.deepEqual(skipOut.actions, []);
  assert.equal(scanCalls, 0);
});

test('team transcript turns cache reuses mtimeMs+size and invalidates on change', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%60', name: 'ms-cache', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  const coordinator = ctx.web.team;
  const sess = ctx.sessions['ms-cache'];
  fs.writeFileSync(sess.transcript, healthyTranscript());
  const first = coordinator._swarmTurnsForSession(sess);
  const second = coordinator._swarmTurnsForSession(sess);
  assert.ok(first.length > 0);
  assert.strictEqual(second, first, 'unchanged transcript must reuse cached turns');
  fs.writeFileSync(sess.transcript, healthyTranscript() + claudeUserLine('下一轮额外任务'));
  const third = coordinator._swarmTurnsForSession(sess);
  assert.notStrictEqual(third, first);
  assert.ok(third.length >= first.length);
});

test('swarm: reportProgress maps member worktree path to evidence.worktree and branch to evidence.branch', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%70', name: 'swarm-wt', kind: 'claude' }],
  });
  const taskRes = await (await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/tasks`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({
      title: 'Report worktree paths',
      description: 'verify evidence snapshot fields',
      assignee: 'swarm-wt',
      status: 'in_progress',
    }),
  })).json();
  assert.equal(taskRes.ok, true);
  const taskId = taskRes.task.id;

  await ctx.h.router.api['team.report']({
    project: ctx.pid,
    cwd: ctx.projDir,
    workerRef: 'swarm-wt',
    taskId,
    status: 'review',
    summary: 'first round',
    evidence: 'round 1',
  });
  const team = ctx.web.team.getTeam(ctx.pid);
  const member = team.members['swarm-wt'];
  assert.ok(member);
  member.worktree = 'wt/T-70';
  member.worktreePath = '/tmp/fmux-worktrees/T-70';
  member.branch = 'wt/T-70';

  await ctx.h.router.api['team.report']({
    project: ctx.pid,
    cwd: ctx.projDir,
    workerRef: 'swarm-wt',
    taskId,
    status: 'done',
    summary: 'second round done',
    evidence: 'round 2 PASS',
  });
  const latest = team.evidence[team.evidence.length - 1];
  assert.equal(latest.worktree, '/tmp/fmux-worktrees/T-70');
  assert.equal(latest.branch, 'wt/T-70');
  assert.equal(latest.verification.provenance, 'controller_authenticated_task_report');
});

test('broadcast target validation rejects missing/ambiguous online targets before writing inbox or swarmEvents', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%200', name: 'bt-w1', kind: 'claude' },
      { key: '%201', name: 'bt-w2', kind: 'claude' },
    ],
  });
  const coordinator = ctx.web.team;
  await coordinator.postBroadcast(ctx.pid, { from: 'user', text: 'init team', kind: 'note' });
  const team = coordinator.getTeam(ctx.pid);
  assert.ok(team);
  team.members = {
    'bt-w1': { id: 'bt-w1', name: 'bt-w1', role: 'Worker' },
    'bt-w2': { id: 'bt-w2', name: 'bt-w2', role: 'Worker' },
  };
  const beforeInbox = team.inbox.length;
  const beforeEvents = team.swarmEvents.length;

  const missing = await coordinator.postBroadcast(ctx.pid, {
    from: 'user',
    text: 'ghost target',
    target: 'nobody-online',
    push: true,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.targetMissing, true);
  assert.equal(typeof missing.error, 'string');
  assert.ok(missing.error.length > 0);
  assert.deepEqual(missing.pushedTo, []);
  assert.equal(team.inbox.length, beforeInbox, 'missing target must not be written into inbox');
  assert.equal(team.swarmEvents.length, beforeEvents, 'missing target must not append swarmEvents');

  const res = await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/broadcast`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ from: 'user', text: 'ghost http', target: 'nobody-online', push: true }),
  });
  const httpData = await res.json().catch(() => ({}));
  assert.equal(httpData.ok, false);
  assert.equal(httpData.targetMissing, true);
  assert.equal(team.inbox.length, beforeInbox);
  assert.equal(team.swarmEvents.length, beforeEvents);
  assert.equal(ctx.h.tmux.sent.length, 0);

  // Duplicate display names produce an ambiguous target and also must not write anything.
  ctx.sessions['bt-w1'].name = 'dup-target';
  ctx.sessions['bt-w2'].name = 'dup-target';
  const ambiguous = await coordinator.postBroadcast(ctx.pid, {
    from: 'user',
    text: 'dup target',
    target: 'dup-target',
    push: true,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.targetMissing, true);
  assert.match(ambiguous.error, /ambiguous/i);
  assert.deepEqual(ambiguous.pushedTo, []);
  assert.equal(team.inbox.length, beforeInbox);
  assert.equal(team.swarmEvents.length, beforeEvents);
});

test('queue delivery guard drops queued broadcasts on dequeue when project/pane/takeover changes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qguard-'));
  const h = harness({ sessions: [session({ key: '%90', name: 'qg-worker', tmuxSession: 'qg-worker', status: 'working' })] });
  h.cfg.stateDir = dir;
  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60_000, stateDir: dir });
  t.after(() => {
    qm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sess = h.router.registry.sessions.get('%90');
  let allowed = true;
  let reason = 'pane_changed';
  let checks = 0;
  const guard = {
    verify: () => {
      checks += 1;
      return allowed ? { ok: true } : { ok: false, reason };
    },
  };
  const queued = await qm.enqueueOrSend(sess, '[BROADCAST] queued payload', { deliveryGuard: guard });
  assert.equal(queued.queued, true);
  assert.equal(queued.injected, false);
  assert.equal(h.tmux.sent.length, 0);
  assert.ok(checks >= 1, 'guard must be checked on enqueue');

  // Session changes instance/takeover before flush -> queued item is dropped, never injected.
  allowed = false;
  reason = 'human_takeover';
  sess.status = 'idle';
  await qm.maybeFlush(sess);
  assert.equal(h.tmux.sent.filter(([key]) => key === '%90').length, 0);
  assert.equal(qm.get('%90').items.filter((x) => x.state === 'queued').length, 0);
  assert.equal(qm.get('%90').items.filter((x) => x.state === 'dropped').length, 0);

  // Immediate delivery path also refuses to enqueue/inject when the guard fails.
  const dropped = await qm.enqueueOrSend(sess, '[BROADCAST] immediate rejected', { immediate: true, deliveryGuard: guard });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.dropped, true);
  assert.equal(dropped.injected, false);
  assert.equal(dropped.reason, 'human_takeover');
  assert.equal(h.tmux.sent.filter(([key]) => key === '%90').length, 0);

  // Metadata-based guard fallback works against a TeamCoordinator-like owner.
  allowed = true;
  sess.status = 'working';
  sess.paneInstanceId = 'pane-A';
  h.router.team = {
    getTeam: () => ({ supervisorId: '', members: { 'qg-worker': { name: 'qg-worker', role: 'Worker' } } }),
    sessionBelongsToProject: () => true,
  };
  const guardMeta = { projectId: 'proj-x', sid: 'qg-worker', paneInstanceId: 'pane-A' };
  const queued2 = await qm.enqueueOrSend(sess, '[BROADCAST] meta payload', { deliveryGuard: guardMeta });
  assert.equal(queued2.queued, true);
  sess.paneInstanceId = 'pane-B';
  sess.status = 'idle';
  await qm.maybeFlush(sess);
  assert.equal(h.tmux.sent.filter(([key]) => key === '%90').length, 0);
});

test('broadcast push drops queued target that left the project before flush', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%91', name: 'qgb-w', kind: 'claude', status: 'working' }],
  });
  const coordinator = ctx.web.team;
  await coordinator.postBroadcast(ctx.pid, { from: 'user', text: 'init team', kind: 'note' });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'qgb-w': { id: 'qgb-w', name: 'qgb-w', role: 'Worker' } };
  const out = await coordinator.postBroadcast(ctx.pid, {
    from: 'user',
    text: 'queued guarded broadcast',
    target: 'qgb-w',
    push: true,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.pushedTo, ['qgb-w']);

  ctx.projectStore.assign(ctx.sessions['qgb-w'], null);
  ctx.sessions['qgb-w'].status = 'idle';
  ctx.h.router.registry.emit('status', ctx.sessions['qgb-w']);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ctx.h.tmux.sent.filter(([key]) => key === '%91').length, 0);
});

test('model switch blocks Codex prompt drafts (›) but ignores placeholder prompts', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%92', name: 'ms-codex', kind: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      { key: '%93', name: 'ms-codex-ok', kind: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-codex': { id: 'ms-codex', name: 'ms-codex', role: 'Worker' },
    'ms-codex-ok': { id: 'ms-codex-ok', name: 'ms-codex-ok', role: 'Worker' },
  };
  ctx.h.tmux.screens.set('%92', 'Codex v0.1\n────────\n› fix this failing test draft\n────────\n');
  ctx.h.tmux.screens.set('%93', 'Codex v0.1\n────────\n› Ask Codex to do anything\n────────\n');
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  let fetchCalls = 0;
  ctrl.fetchImpl = async () => {
    fetchCalls += 1;
    return handoffFetch()();
  };
  let hookCalls = 0;
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
    switchModel: async () => {
      hookCalls += 1;
      return { switched: true };
    },
  });
  const draftAction = out.actions.find((a) => a.sessionName === 'ms-codex');
  const okAction = out.actions.find((a) => a.sessionName === 'ms-codex-ok');
  assert.ok(draftAction);
  assert.equal(draftAction.skipReason, 'prompt_draft');
  assert.equal(draftAction.switched, false);
  assert.equal(draftAction.committed, false);
  assert.ok(okAction);
  assert.equal(okAction.action, 'downshift');
  assert.equal(okAction.switched, true);
  assert.equal(okAction.committed, true);
  assert.equal(fetchCalls, 1, 'draft session must not trigger external judge');
  assert.equal(hookCalls, 1);
  const state = coordinator.getTeam(ctx.pid).modelSwitchState;
  assert.equal(state.sessions['%92'].switchedDown, false);
  assert.equal(state.sessions['%93'].switchedDown, true);
});

test('model switch Claude multi-command aborts before second command on takeover or disable and calibrates live model', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%94', name: 'ms-c2', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%95', name: 'ms-c3', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-c2': { id: 'ms-c2', name: 'ms-c2', role: 'Worker' },
    'ms-c3': { id: 'ms-c3', name: 'ms-c3', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.fetchImpl = async () => handoffFetch()();

  const origSend = ctx.h.tmux.sendText;
  const sentTakeover = [];
  ctx.h.tmux.sendText = async (id, text, opts) => {
    if (id === '%94') {
      sentTakeover.push(text);
      await origSend(id, text, opts);
      if (sentTakeover.length === 1) {
        ctx.sessions['ms-c2'].model = 'sonnet';
        ctx.sessions['ms-c2'].status = 'working';
      }
      return;
    }
    return origSend(id, text, opts);
  };
  const outTakeover = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-c2']],
    turnsProvider: () => simpleTurns(2, 'c2'),
  });
  const takeoverAction = outTakeover.actions.find((a) => a.sessionName === 'ms-c2');
  assert.ok(takeoverAction);
  assert.equal(takeoverAction.switched, false);
  assert.equal(takeoverAction.skipReason, 'not_idle');
  assert.equal(takeoverAction.committed, false);
  assert.deepEqual(sentTakeover, ['/model sonnet'], 'second command must not be sent after takeover');
  assert.equal(ctx.sessions['ms-c2'].model, 'sonnet', 'model state is calibrated from live session');
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%94'].switchedDown, false);

  // Disable during first command -> second command aborts with disabled and does not commit.
  ctx.sessions['ms-c3'].status = 'idle';
  const sentDisabled = [];
  ctx.h.tmux.sendText = async (id, text, opts) => {
    if (id === '%95') {
      sentDisabled.push(text);
      await origSend(id, text, opts);
      if (sentDisabled.length === 1) {
        coordinator.configureModelSwitch(ctx.pid, { enabled: false });
        ctx.sessions['ms-c3'].model = 'sonnet';
      }
      return;
    }
    return origSend(id, text, opts);
  };
  const outDisabled = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-c3']],
    turnsProvider: () => simpleTurns(2, 'c3'),
  });
  const disabledAction = outDisabled.actions.find((a) => a.sessionName === 'ms-c3');
  assert.ok(disabledAction);
  assert.equal(disabledAction.switched, false);
  assert.equal(disabledAction.skipReason, 'disabled');
  assert.equal(disabledAction.committed, false);
  assert.deepEqual(sentDisabled, ['/model sonnet']);
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%95'].switchedDown, false);
});

test('model switch revalidates every candidate live before external judge', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%96', name: 'ms-r1', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%97', name: 'ms-r2', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-r1': { id: 'ms-r1', name: 'ms-r1', role: 'Worker' },
    'ms-r2': { id: 'ms-r2', name: 'ms-r2', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  let fetchCalls = 0;
  ctrl.fetchImpl = async (_url, init) => {
    fetchCalls += 1;
    const content = String(JSON.parse(init.body).messages?.[1]?.content || '');
    for (const name of ['ms-r1', 'ms-r2']) {
      if (!content.includes(name)) {
        const other = ctx.sessions[name];
        if (other) other.paneInstanceId = 'pane-moved-mid-batch';
      }
    }
    return handoffFetch()();
  };
  let hookCalls = 0;
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => simpleTurns(2, `batch ${s.name}`),
    switchModel: async () => {
      hookCalls += 1;
      return { switched: true };
    },
  });
  assert.equal(fetchCalls, 1, 'only the first live-verified candidate may call external judge');
  assert.equal(hookCalls, 1);
  assert.equal(out.actions.length, 1);
  assert.equal(out.actions[0].action, 'downshift');
  assert.equal(out.actions[0].switched, true);
  const trackedKeys = Object.keys(coordinator.getTeam(ctx.pid).modelSwitchState.sessions || {});
  assert.equal(trackedKeys.length, 1);
});

test('model switch resets coordinator state on paneInstanceId reuse (no stale switch/stall inheritance)', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%98', name: 'ms-pane', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  ctx.sessions['ms-pane'].paneInstanceId = 'pane-A';
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'ms-pane': { id: 'ms-pane', name: 'ms-pane', role: 'Worker' } };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.fetchImpl = async () => handoffFetch()();
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: () => simpleTurns(2, 'pane test'),
    switchModel: async () => ({ switched: true }),
  });
  assert.equal(out.actions[0].action, 'downshift');
  assert.equal(out.actions[0].committed, true);
  const downSnap = coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%98'];
  assert.equal(downSnap.switchedDown, true);
  assert.equal(downSnap.originalModel, 'opus');

  // Add a stall to pane A, then reuse the same pane key with a new pane instance.
  ctx.sessions['ms-pane'].status = 'working';
  const stallTurns = [{
    prompt: 'stall pane A',
    tools: Array.from({ length: 4 }, () => ({ name: 'bash', summary: 'npm test failed', failed: true })),
  }];
  await coordinator.evaluateModelSwitch(ctx.pid, { checkStallsOnly: true, turnsProvider: () => stallTurns });
  assert.ok(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%98'].lastStall);
  ctx.sessions['ms-pane'].paneInstanceId = 'pane-B';
  const freshSnap = coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%98'];
  assert.equal(freshSnap.paneInstanceId, 'pane-B');
  assert.equal(freshSnap.switchedDown, false);
  assert.equal(freshSnap.originalModel, '');
  assert.equal(freshSnap.originalEffort, '');
  assert.equal(freshSnap.lastStall, null);
});

test('duplicate stall alerts do not duplicate swarmEvents or repeatedly save state', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%99', name: 'ms-dup', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: false });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'ms-dup': { id: 'ms-dup', name: 'ms-dup', role: 'Worker' } };
  ctx.sessions['ms-dup'].status = 'working';
  const stallTurns = [{
    prompt: 'stuck',
    tools: Array.from({ length: 4 }, () => ({ name: 'bash', summary: 'pytest', failed: true })),
  }];
  const first = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    turnsProvider: () => stallTurns,
  });
  assert.equal(first.actions.filter((a) => a.action === 'stall_alert').length, 1);
  assert.equal(team.swarmEvents.filter((e) => e.kind === 'stall_alert').length, 1);

  let saves = 0;
  const origSave = coordinator.save.bind(coordinator);
  coordinator.save = (...args) => {
    saves += 1;
    return origSave(...args);
  };
  const second = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    turnsProvider: () => stallTurns,
  });
  const alerts = second.actions.filter((a) => a.action === 'stall_alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].duplicate, true);
  assert.equal(team.swarmEvents.filter((e) => e.kind === 'stall_alert').length, 1);
  assert.equal(saves, 0, 'duplicate stall alert must not call save()');
});

test('20-project snapshots group live sessions and call projectStore.snapshot once (no N×M storm)', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%210', name: 'sum-s1', kind: 'claude' },
      { key: '%211', name: 'sum-s2', kind: 'claude' },
    ],
  });
  const projectIds = [ctx.pid];
  for (let i = 0; i < 19; i += 1) {
    const dir = path.join(ctx.tmp, `proj-extra-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const res = await fetch(`${ctx.base}/api/projects`, {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify({ name: `SumProj${i}`, rootCwd: dir }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);
    projectIds.push(data.project.id);
  }
  assert.equal(projectIds.length, 20);
  ctx.projectStore.assign(ctx.sessions['sum-s2'], projectIds[1]);

  let snapCalls = 0;
  const origSnapshot = ctx.projectStore.snapshot.bind(ctx.projectStore);
  ctx.projectStore.snapshot = (...args) => {
    snapCalls += 1;
    return origSnapshot(...args);
  };
  const summaries = ctx.web.team.snapshotAllSummary();
  assert.equal(Object.keys(summaries).length, 20);
  assert.equal(snapCalls, 1, 'multi-project summary must not repeatedly snapshot projectStore');
  for (const pid of projectIds) {
    assert.ok(summaries[pid].swarmStats);
    assert.equal(typeof summaries[pid].swarmStats.evidenceTotal, 'number');
  }

  snapCalls = 0;
  const full = ctx.web.team.snapshotAll();
  assert.equal(Object.keys(full).length, 20);
  assert.equal(snapCalls, 1, 'full multi-project snapshot must not repeatedly snapshot projectStore');
});

test('modelswitch action whitelist returns 400 for unknown actions; check and check_stalls both detect stalls', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%212', name: 'ms-http', kind: 'claude', status: 'working', transcript: stallTranscript() }],
  });
  const post = async (body) => {
    const res = await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/modelswitch`, {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify(body),
    });
    return { res, data: await res.json().catch(() => ({})) };
  };
  let { res, data } = await post({ action: 'bogus-action' });
  assert.equal(res.status, 400);
  assert.equal(data.error, 'invalid action');
  ({ res, data } = await post({ action: 'eval' }));
  assert.equal(res.status, 400);
  assert.equal(data.error, 'invalid action');

  ({ res, data } = await post({ action: 'check_stalls' }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.actions.some((a) => a.action === 'stall_alert' && a.sessionName === 'ms-http'));

  ({ res, data } = await post({ action: 'check' }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.actions.some((a) => a.action === 'stall_alert' && a.sessionName === 'ms-http'));
});

test('detached sessions are excluded from activeWorkers in swarm summary', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%213', name: 'ms-act', kind: 'claude' }],
  });
  const coordinator = ctx.web.team;
  await coordinator.postBroadcast(ctx.pid, { from: 'user', text: 'init team', kind: 'note' });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'ms-act': { id: 'ms-act', name: 'ms-act', role: 'Worker' } };
  assert.equal(coordinator.getSwarmSummary(ctx.pid).roleStats.activeWorkers, 1);
  ctx.projectStore.assign(ctx.sessions['ms-act'], null);
  assert.equal(coordinator.getSwarmSummary(ctx.pid).roleStats.activeWorkers, 0);
  assert.equal(coordinator.snapshotProject(ctx.pid).swarm.roleStats.activeWorkers, 0);
});

test('fmuxctl team evidence --verify requires an explicit valid --verdict', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ctl-verdict-'));
  const env = { ...process.env, FMUX_CONFIG: path.join(tmp, 'config.json'), HOME: tmp };
  try {
    const missing = spawnSync(process.execPath, [path.join(HERE, '..', 'bin', 'fmuxctl.mjs'), 'team', 'evidence', '--verify', 'e-1'], {
      cwd: path.join(HERE, '..'),
      env,
      encoding: 'utf8',
    });
    assert.notEqual(missing.status, 0, 'missing --verdict must fail with non-zero exit');
    assert.match(missing.stderr, /--verdict/);
    const invalid = spawnSync(process.execPath, [path.join(HERE, '..', 'bin', 'fmuxctl.mjs'), 'team', 'evidence', '--verify', 'e-1', '--verdict', 'maybe'], {
      cwd: path.join(HERE, '..'),
      env,
      encoding: 'utf8',
    });
    assert.notEqual(invalid.status, 0, 'invalid --verdict must fail with non-zero exit');
    assert.match(invalid.stderr, /invalid --verdict/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('queue guarded delivery fails closed on missing registry session, rechecks before recovery Enter, and returns dropped on flush', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-qguard2-'));
  const transcript = path.join(dir, 'tr.jsonl');
  fs.writeFileSync(transcript, '');
  const h = harness({ sessions: [session({ key: '%120', name: 'qg2-worker', tmuxSession: 'qg2-worker', kind: 'claude', status: 'idle', transcript })] });
  h.cfg.stateDir = dir;
  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60_000, stateDir: dir });
  t.after(() => {
    qm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const delivered = [];
  h.router.deliver = async (s, text) => { delivered.push([s.key, text]); return true; };
  const sess = h.router.registry.sessions.get('%120');

  const guard = { verify: (live) => (live ? { ok: true } : { ok: false, reason: 'session_offline' }) };
  // 1) Guarded item whose registry key is missing must be rejected and dropped, never falling back to cached session.
  h.router.registry.sessions.delete('%120');
  const missing = await qm.enqueueOrSend(sess, '[BROADCAST] missing session', { immediate: true, deliveryGuard: guard });
  assert.equal(missing.ok, false);
  assert.equal(missing.dropped, true);
  assert.equal(missing.queued, false);
  assert.equal(missing.reason, 'session_offline');
  assert.equal(delivered.length, 0);

  h.router.registry.sessions.set('%120', sess);
  // 2) Guard failure during the immediate inject path returns dropped:true (never queued:true).
  let checks = 0;
  const flaky = {
    verify: () => {
      checks += 1;
      return checks === 1 ? { ok: true } : { ok: false, reason: 'human_takeover' };
    },
  };
  const dropped = await qm.enqueueOrSend(sess, '[BROADCAST] flaky guard', { immediate: true, deliveryGuard: flaky });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.dropped, true);
  assert.equal(dropped.queued, false);
  assert.equal(dropped.reason, 'human_takeover');
  assert.equal(delivered.length, 0);

  // 3) Recovery Enter path must re-fetch the live session and re-verify the guard before sendKeys.
  h.tmux.screens.set('%120', '────────\n> [Pasted text #1 +2 lines]\n────────\n');
  let allow = true;
  const recoverGuard = { verify: () => (allow ? { ok: true } : { ok: false, reason: 'pane_changed' }) };
  const enq = await qm.enqueueOrSend(sess, '多行粘贴恢复 Enter 守卫测试内容\n第二行', { deliveryGuard: recoverGuard });
  assert.equal(enq.injected, true);
  assert.equal(delivered.length, 1);
  const item = qm.get('%120').items.find((x) => x.state === 'injected');
  assert.ok(item);
  allow = false;
  await qm.verifyOrRecover('%120', item.id);
  assert.equal(h.tmux.keys.length, 0, 'must not send recovery Enter after guard failure');
  assert.equal(qm.get('%120').items.some((x) => x.id === item.id), false, 'guarded item must be dropped');

  // 4) Missing registry session during recovery also drops instead of pressing Enter.
  allow = true;
  sess.status = 'idle';
  const enq2 = await qm.enqueueOrSend(sess, '第二条恢复测试\n第二行', { deliveryGuard: recoverGuard });
  assert.equal(enq2.injected, true);
  const item2 = qm.get('%120').items.find((x) => x.state === 'injected');
  assert.ok(item2);
  h.router.registry.sessions.delete('%120');
  await qm.verifyOrRecover('%120', item2.id);
  assert.equal(h.tmux.keys.length, 0);
  assert.equal(qm.get('%120').items.some((x) => x.id === item2.id), false);
  h.router.registry.sessions.set('%120', sess);

  // 5) Explicit flush guard drop returns { ok:false, dropped:true, queued:false, reason } and sends nothing.
  sess.status = 'working';
  const queued = await qm.enqueueOrSend(sess, '[BROADCAST] queued flush', { deliveryGuard: recoverGuard });
  assert.equal(queued.queued, true);
  allow = false;
  sess.status = 'idle';
  const beforeDelivered = delivered.length;
  const flushRes = await qm.applyAction(sess, { action: 'flush' });
  assert.equal(flushRes.status, 200);
  assert.equal(flushRes.body.ok, false);
  assert.equal(flushRes.body.dropped, true);
  assert.equal(flushRes.body.queued, false);
  assert.equal(flushRes.body.reason, 'pane_changed');
  assert.equal(delivered.length, beforeDelivered);
});

test('broadcast push counts only non-dropped successful deliveries in pushedTo', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%121', name: 'bw-ok', kind: 'claude' },
      { key: '%122', name: 'bw-drop', kind: 'claude' },
      { key: '%123', name: 'bw-false', kind: 'claude' },
    ],
  });
  const coordinator = ctx.web.team;
  await coordinator.postBroadcast(ctx.pid, { from: 'user', text: 'init team', kind: 'note' });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'bw-ok': { id: 'bw-ok', name: 'bw-ok', role: 'Worker' },
    'bw-drop': { id: 'bw-drop', name: 'bw-drop', role: 'Worker' },
    'bw-false': { id: 'bw-false', name: 'bw-false', role: 'Worker' },
  };
  coordinator.deliver = async (sess) => {
    if (sess.name === 'bw-drop') return { ok: false, dropped: true, queued: false, reason: 'human_takeover' };
    if (sess.name === 'bw-false') return { ok: false, queued: false };
    return { ok: true, queued: true };
  };
  const out = await coordinator.postBroadcast(ctx.pid, { from: 'user', text: 'count checks', push: true });
  assert.equal(out.ok, true);
  assert.deepEqual(out.pushedTo, ['bw-ok']);
});

test('model switch revalidates fresh registry session and enabled flag after screen await before judge or command', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%150', name: 'ms-cap-a', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%151', name: 'ms-cap-b', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%152', name: 'ms-send-abort', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-cap-a': { id: 'ms-cap-a', name: 'ms-cap-a', role: 'Worker' },
    'ms-cap-b': { id: 'ms-cap-b', name: 'ms-cap-b', role: 'Worker' },
    'ms-send-abort': { id: 'ms-send-abort', name: 'ms-send-abort', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  const fetchByName = { 'ms-cap-a': 0, 'ms-cap-b': 0, 'ms-send-abort': 0 };
  const baseFetch = handoffFetch();
  ctrl.fetchImpl = async (url, init) => {
    const body = String(init?.body || '');
    for (const name of Object.keys(fetchByName)) {
      if (body.includes(name)) fetchByName[name] += 1;
    }
    return baseFetch(url, init);
  };
  const origCapture = ctx.h.tmux.capture;
  let sendAbortCaptures = 0;
  ctx.h.tmux.capture = async (id) => {
    const screen = await origCapture(id);
    if (id === '%150') ctx.sessions['ms-cap-a'].status = 'working';
    if (id === '%151') coordinator.configureModelSwitch(ctx.pid, { enabled: false });
    if (id === '%152') {
      sendAbortCaptures += 1;
      if (sendAbortCaptures === 3) ctx.sessions['ms-send-abort'].paneInstanceId = 'pane-moved-before-inject';
    }
    return screen;
  };

  // A) Busy during initial screen await -> no judge, no command.
  const outA = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-cap-a']],
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
  });
  assert.equal(fetchByName['ms-cap-a'], 0);
  assert.equal(outA.actions[0].switched, false);
  assert.equal(outA.actions[0].committed, false);
  assert.equal(outA.actions[0].skipReason, 'not_idle');
  assert.equal(ctx.h.tmux.sent.filter(([k]) => k === '%150').length, 0);

  // B) Disabled during screen await -> no judge, no command, no commit.
  const outB = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-cap-b']],
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
  });
  assert.equal(fetchByName['ms-cap-b'], 0);
  assert.equal(outB.actions[0].switched, false);
  assert.equal(outB.actions[0].committed, false);
  assert.equal(outB.actions[0].skipReason, 'disabled');
  assert.equal(ctx.h.tmux.sent.filter(([k]) => k === '%151').length, 0);

  // C) Pane changed during the last screen capture before command injection -> no command sent.
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const outC = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-send-abort']],
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
  });
  assert.equal(fetchByName['ms-send-abort'], 1, 'judge ran before the injection guard fired');
  assert.equal(outC.actions[0].switched, false);
  assert.equal(outC.actions[0].committed, false);
  assert.equal(outC.actions[0].skipReason, 'pane_changed');
  assert.equal(ctx.h.tmux.sent.filter(([k]) => k === '%152').length, 0);
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%152'].switchedDown, false);
});

test('model switch never commits after post-send change and Claude failure reads back live state via pollOnce', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%160', name: 'ms-post-codex', kind: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      { key: '%161', name: 'ms-poll', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-post-codex': { id: 'ms-post-codex', name: 'ms-post-codex', role: 'Worker' },
    'ms-poll': { id: 'ms-poll', name: 'ms-poll', role: 'Worker' },
  };
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.fetchImpl = handoffFetch();

  const origSendText = ctx.h.tmux.sendText;
  ctx.h.tmux.sendText = async (id, text, opts) => {
    await origSendText(id, text, opts);
    if (id === '%160') ctx.sessions['ms-post-codex'].status = 'working';
    if (id === '%161' && text.startsWith('/model')) ctx.sessions['ms-poll'].status = 'working';
  };
  let pollCalls = 0;
  let pollReadbackEnabled = false;
  ctx.h.router.registry.pollOnce = async () => {
    pollCalls += 1;
    if (pollReadbackEnabled) ctx.sessions['ms-poll'].model = 'sonnet';
  };

  // A) Final command sent, then session becomes busy during post-send await -> no commit.
  const outCodex = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-post-codex']],
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
  });
  const codexAction = outCodex.actions.find((a) => a.sessionName === 'ms-post-codex');
  assert.ok(codexAction);
  assert.equal(codexAction.switched, false);
  assert.equal(codexAction.committed, false);
  assert.equal(codexAction.skipReason, 'not_idle');
  const codexSent = ctx.h.tmux.sent.filter(([k]) => k === '%160').map(([, text]) => text);
  assert.deepEqual(codexSent, ['/model gpt-6.3-astra --reasoning=low']);
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%160'].switchedDown, false);

  // B) Claude mid-step failure refreshes real state via registry.pollOnce() before calibration.
  pollCalls = 0;
  pollReadbackEnabled = true;
  ctx.sessions['ms-poll'].model = 'opus';
  ctx.sessions['ms-poll'].effort = 'high';
  const outClaude = await coordinator.evaluateModelSwitch(ctx.pid, {
    liveSessions: [ctx.sessions['ms-poll']],
    turnsProvider: (s) => simpleTurns(2, `task ${s.name}`),
  });
  const claudeAction = outClaude.actions.find((a) => a.sessionName === 'ms-poll');
  assert.ok(claudeAction);
  assert.equal(claudeAction.switched, false);
  assert.equal(claudeAction.committed, false);
  assert.equal(claudeAction.skipReason, 'not_idle');
  assert.ok(pollCalls >= 1, 'failure calibration must call registry.pollOnce()');
  assert.equal(ctx.sessions['ms-poll'].model, 'sonnet', 'model calibrated from polled live state');
  const claudeSent = ctx.h.tmux.sent.filter(([k]) => k === '%161').map(([, text]) => text);
  assert.deepEqual(claudeSent, ['/model sonnet']);
});

test('prompt draft detection uses exact placeholder lines and still blocks real "Ask anything about" drafts', async (t) => {
  assert.equal(hasAgyPromptDraft('────────\n❯ Ask anything about foo\n────────\n'), true);
  assert.equal(hasAgyPromptDraft('────────\n❯ Ask anything\n────────\n'), false);
  assert.equal(hasAgyPromptDraft('────────\n❯ Type a message...\n────────\n'), false);
  assert.equal(hasAgyPromptDraft('────────\n❯ Ask Codex to do anything\n────────\n'), false);

  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%170', name: 'ms-draft-real', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%171', name: 'ms-draft-ph', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-draft-real': { id: 'ms-draft-real', name: 'ms-draft-real', role: 'Worker' },
    'ms-draft-ph': { id: 'ms-draft-ph', name: 'ms-draft-ph', role: 'Worker' },
  };
  ctx.h.tmux.screens.set('%170', '────────\n❯ Ask anything about foo\n────────\n');
  ctx.h.tmux.screens.set('%171', '────────\n❯ Ask anything\n────────\n');
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  let fetchCalls = 0;
  ctrl.fetchImpl = async () => { fetchCalls += 1; return handoffFetch()(); };
  let hookCalls = 0;
  const out = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => simpleTurns(2, `draft ${s.name}`),
    switchModel: async () => { hookCalls += 1; return { switched: true }; },
  });
  const draftAction = out.actions.find((a) => a.sessionName === 'ms-draft-real');
  const placeholderAction = out.actions.find((a) => a.sessionName === 'ms-draft-ph');
  assert.ok(draftAction);
  assert.equal(draftAction.skipReason, 'prompt_draft');
  assert.equal(draftAction.switched, false);
  assert.equal(draftAction.committed, false);
  assert.ok(placeholderAction);
  assert.equal(placeholderAction.switched, true);
  assert.equal(placeholderAction.committed, true);
  assert.equal(fetchCalls, 1);
  assert.equal(hookCalls, 1);
  assert.equal(coordinator.getTeam(ctx.pid).modelSwitchState.sessions['%170'].switchedDown, false);
});

test('no_progress stall across minutes does not duplicate swarmEvents or save state', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%180', name: 'ms-np', kind: 'claude', status: 'working', model: 'opus', effort: 'high' }],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: false });
  const team = coordinator.getTeam(ctx.pid);
  team.members = { 'ms-np': { id: 'ms-np', name: 'ms-np', role: 'Worker' } };
  const t0 = 2_900_000_000_000;
  const noProgressTurns = Array.from({ length: 20 }, (_, i) => ({
    name: 'read_file',
    summary: `src/np-${i}.mjs`,
    ts: t0,
  }));
  const first = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    now: t0 + 11 * 60_000,
    turnsProvider: () => noProgressTurns,
  });
  const firstAlert = first.actions.find((a) => a.action === 'stall_alert');
  assert.ok(firstAlert);
  assert.equal(firstAlert.signal, 'no_progress');
  assert.equal(team.swarmEvents.filter((e) => e.kind === 'stall_alert').length, 1);
  const lastStallBefore = JSON.stringify(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%180'].lastStall);

  let saves = 0;
  const origSave = coordinator.save.bind(coordinator);
  coordinator.save = (...args) => {
    saves += 1;
    return origSave(...args);
  };
  const second = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    now: t0 + 12 * 60_000,
    turnsProvider: () => noProgressTurns,
  });
  const secondAlert = second.actions.find((a) => a.action === 'stall_alert');
  assert.ok(secondAlert);
  assert.equal(secondAlert.duplicate, true);
  assert.equal(team.swarmEvents.filter((e) => e.kind === 'stall_alert').length, 1);
  assert.equal(saves, 0, 'same no_progress dedupeKey must not write state across minutes');
  const lastStallAfter = JSON.stringify(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%180'].lastStall);
  assert.equal(lastStallAfter, lastStallBefore);
});

test('manual model switch returns 409 when session instance changes while waiting for lock or between commands', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%190', name: 'ms-lock-wait', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%191', name: 'ms-lock-step', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  ctx.sessions['ms-lock-wait'].paneInstanceId = 'pane-wait-A';
  ctx.sessions['ms-lock-step'].paneInstanceId = 'pane-step-A';

  // A) Instance changes while request is waiting for the per-session switch lock -> 409, no command.
  const releaseFirst = await coordinator.acquireSessionSwitchLock('%190');
  let releaseFirstCalled = false;
  const releaseOnce = () => {
    if (releaseFirstCalled) return;
    releaseFirstCalled = true;
    releaseFirst();
  };
  const pending = fetch(`${ctx.base}/api/session/%25190/model`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ model: 'sonnet', effort: 'medium' }),
  });
  await new Promise((r) => setTimeout(r, 20));
  ctx.sessions['ms-lock-wait'].paneInstanceId = 'pane-wait-B';
  releaseOnce();
  const waitRes = await pending;
  const waitBody = await waitRes.json().catch(() => ({}));
  assert.equal(waitRes.status, 409);
  assert.equal(waitBody.error, 'session instance changed during model switch');
  assert.equal(ctx.h.tmux.sent.filter(([k]) => k === '%190').length, 0);

  // B) Instance changes between /model and /effort sends -> 409 and /effort is never sent.
  const origSendText = ctx.h.tmux.sendText;
  ctx.h.tmux.sendText = async (id, text, opts) => {
    await origSendText(id, text, opts);
    if (id === '%191' && text.startsWith('/model')) {
      ctx.sessions['ms-lock-step'].paneInstanceId = 'pane-step-B';
    }
  };
  const stepRes = await fetch(`${ctx.base}/api/session/%25191/model`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ model: 'sonnet', effort: 'medium' }),
  });
  const stepBody = await stepRes.json().catch(() => ({}));
  assert.equal(stepRes.status, 409);
  assert.equal(stepBody.error, 'session instance changed during model switch');
  const stepSent = ctx.h.tmux.sent.filter(([k]) => k === '%191').map(([, text]) => text);
  assert.deepEqual(stepSent, ['/model sonnet'], 'second command must not be sent after instance change');
});

test('team.load scrubs legacy turnCounts/turnToolCounts immediately before snapshot or save', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%195', name: 'ms-legacy-counts', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  const { team } = ctx.web.team.ensureTeam(ctx.pid);
  team.modelSwitchState = {
    enabled: true,
    mode: 'one_way',
    judgeEvery: 10,
    sessions: {
      '%195': {
        paneInstanceId: 'pane-A',
        stepTotal: 35,
        turnCounts: { 'p:LEGACY_PROMPT': 35 },
        turnToolCounts: { LEGACY_PROMPT: 35 },
        nested: { turnCounts: { x: 1 }, turnToolCounts: { y: 2 }, keep: 7 },
      },
    },
  };
  ctx.web.team.save();
  const teamsFile = path.join(ctx.stateDir, 'teams.json');
  const persistedBefore = fs.readFileSync(teamsFile, 'utf8');
  assert.ok(persistedBefore.includes('turnToolCounts'));

  const loaded = new TeamCoordinator({
    router: ctx.h.router,
    projectStore: ctx.projectStore,
    stateDir: ctx.stateDir,
  });
  const loadedTeam = loaded.getTeam(ctx.pid);
  const loadedSession = loadedTeam.modelSwitchState.sessions['%195'];
  assert.equal(Object.prototype.hasOwnProperty.call(loadedSession, 'turnCounts'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(loadedSession, 'turnToolCounts'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(loadedSession.nested, 'turnCounts'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(loadedSession.nested, 'turnToolCounts'), false);
  assert.equal(loadedSession.nested.keep, 7);
  const snapBlob = JSON.stringify(loaded.getModelSwitchSnapshot(ctx.pid));
  assert.ok(!snapBlob.includes('turnCounts'));
  assert.ok(!snapBlob.includes('turnToolCounts'));
  assert.ok(!snapBlob.includes('LEGACY_PROMPT'));

  loaded.save();
  const persistedAfter = fs.readFileSync(teamsFile, 'utf8');
  assert.ok(!persistedAfter.includes('turnCounts'));
  assert.ok(!persistedAfter.includes('turnToolCounts'));
  assert.ok(!persistedAfter.includes('LEGACY_PROMPT'));
});

test('manual model switch fixes identity before awaiting body and returns 409 if session swaps mid-body', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%196', name: 'ms-body', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  ctx.sessions['ms-body'].paneInstanceId = 'pane-body-A';
  const sessionsMap = ctx.h.router.registry.sessions;
  const origGet = sessionsMap.get.bind(sessionsMap);
  let lookupCount = 0;
  let markCaptured;
  const initialCaptured = new Promise((resolve) => { markCaptured = resolve; });
  sessionsMap.get = (k) => {
    const value = origGet(k);
    if (k === '%196') {
      lookupCount += 1;
      if (lookupCount >= 2) markCaptured();
    }
    return value;
  };
  const pending = new Promise((resolve, reject) => {
    const req = http.request(`${ctx.base}/api/session/%25196/model`, {
      method: 'POST',
      headers: ctx.headers,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.write('{"model":"sonnet","effort":"medium"');
    initialCaptured.then(() => {
      const old = origGet('%196');
      const replacement = session({
        key: '%196',
        name: 'ms-body',
        tmuxSession: 'ms-body',
        kind: 'claude',
        status: 'idle',
        cwd: old.cwd,
        transcript: old.transcript,
        model: 'opus',
        effort: 'high',
      });
      replacement.paneInstanceId = 'pane-body-B';
      sessionsMap.set('%196', replacement);
      ctx.sessions['ms-body'] = replacement;
      sessionsMap.get = origGet;
      req.end('}');
    });
  });
  const result = await pending;
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'session instance changed during model switch');
  assert.equal(ctx.h.tmux.sent.filter(([k]) => k === '%196').length, 0);
});

test('model switch canProceed revalidates live session before 404 fallback and before handback note', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%197', name: 'ms-cp-404', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%198', name: 'ms-cp-note', kind: 'claude', model: 'opus', effort: 'high' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'one_way', judgeEvery: 1 });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-cp-404': { id: 'ms-cp-404', name: 'ms-cp-404', role: 'Worker' },
    'ms-cp-note': { id: 'ms-cp-note', name: 'ms-cp-note', role: 'Worker' },
  };
  ctx.sessions['ms-cp-404'].paneInstanceId = 'pane-404-A';
  ctx.sessions['ms-cp-note'].paneInstanceId = 'pane-note-A';
  const ctrl = coordinator.getModelSwitchController(ctx.pid, team);
  ctrl.cooldownMs = 0;

  // 404 fallback: session is removed from the registry during the first fetch -> no backup-model retry.
  const fetch404Models = [];
  ctrl.fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    fetch404Models.push(body?.model || '');
    ctx.h.router.registry.sessions.delete('%197');
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const switchCalls404 = [];
  const out404 = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => (s.name === 'ms-cp-404' ? simpleTurns(2, '404 task') : []),
    switchModel: async ({ session, command }) => {
      switchCalls404.push({ name: session.name, command });
      return { switched: true };
    },
  });
  assert.deepEqual(fetch404Models, ['deepseek-flash'], 'backup model must not be called after session removal');
  assert.equal(switchCalls404.length, 0);
  assert.equal(out404.actions.some((a) => a.sessionName === 'ms-cp-404' && a.action === 'downshift'), false);

  // Bidirectional return: session removed during return-judge fetch -> handbackNote fetch is skipped.
  coordinator.configureModelSwitch(ctx.pid, { enabled: true, mode: 'bidirectional', judgeEvery: 1 });
  const fetchLog = [];
  ctrl.fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const system = body?.messages?.[0]?.content || '';
    let content;
    if (system.includes('模型回升裁判')) {
      fetchLog.push('return');
      ctx.h.router.registry.sessions.delete('%198');
      content = JSON.stringify({ handback: true, phase: 'quality_degraded', reason: '需回切强模型' });
    } else if (system.includes('交接摘要助手')) {
      fetchLog.push('note');
      content = '已完成：x\n当前状态：y\n未解决：z\n未核验项：w';
    } else {
      fetchLog.push('handoff');
      content = JSON.stringify({ handoff: true, phase: 'routine_execution', reason: '可降档' });
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  let noteTurnsCount = 2;
  const switchCalls = [];
  const downOut = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => (s.name === 'ms-cp-note' ? simpleTurns(noteTurnsCount, 'note task') : []),
    switchModel: async ({ session, command }) => {
      switchCalls.push({ name: session.name, command });
      return { switched: true };
    },
  });
  assert.ok(downOut.actions.some((a) => a.sessionName === 'ms-cp-note' && a.action === 'downshift' && a.committed));
  assert.deepEqual(fetchLog, ['handoff']);
  noteTurnsCount = 4;
  const retOut = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => (s.name === 'ms-cp-note' ? simpleTurns(noteTurnsCount, 'note task') : []),
    switchModel: async ({ session, command }) => {
      switchCalls.push({ name: session.name, command });
      return { switched: true };
    },
  });
  assert.deepEqual(fetchLog, ['handoff', 'return'], 'handback note must not be requested after eligibility loss');
  assert.equal(switchCalls.length, 1, 'aborted upshift must not inject /model');
  assert.equal(retOut.actions.some((a) => a.sessionName === 'ms-cp-note' && a.action === 'upshift'), false);
  assert.equal(ctrl.snapshot().sessions['%198'].switchedDown, true);
});


test('team.load sanitizes legacy lastStall and stall_alert swarmEvents before snapshot/save', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [{ key: '%199', name: 'ms-legacy-stall', kind: 'claude', model: 'opus', effort: 'high' }],
  });
  const { team } = ctx.web.team.ensureTeam(ctx.pid);
  const rawCommand = 'curl -d TOKEN=legacytok_123456 -d PASSWORD="abc\\';
  team.modelSwitchState = {
    enabled: true,
    mode: 'one_way',
    judgeEvery: 10,
    sessions: {
      '%199': {
        paneInstanceId: 'pane-A',
        stepTotal: 12,
        turnCounts: { 'p:LEGACY_STALL': 12 },
        lastStall: {
          signal: 'repeated_failure',
          detail: `${rawCommand} 连续失败 4 次`,
          dedupeKey: `repeated_failure:${rawCommand}`,
          severity: 'high',
          stats: { maxFailureStreak: 4, totalCalls: 5, leaked: { command: rawCommand } },
          at: 123456789,
          rawOutput: rawCommand,
        },
      },
    },
  };
  team.swarmEvents = [
    {
      kind: 'stall_alert',
      actor: 'ms-legacy-stall',
      summary: `轨迹卡死告警 [ms-legacy-stall] repeated_failure: ${rawCommand} 连续失败 4 次`,
      meta: {
        sessionKey: '%199',
        sessionName: 'ms-legacy-stall',
        signal: 'repeated_failure',
        severity: 'high',
        detail: `${rawCommand} 连续失败 4 次`,
        leaked: rawCommand,
      },
      ts: 123456790,
    },
    { kind: 'broadcast', actor: 'ms-legacy-stall', summary: 'ordinary broadcast', meta: { seq: 1 }, ts: 123456791 },
  ];
  ctx.web.team.save();
  const teamsFile = path.join(ctx.stateDir, 'teams.json');
  assert.ok(fs.readFileSync(teamsFile, 'utf8').includes('legacytok_123456'), 'fixture must start with legacy secret on disk');

  const loaded = new TeamCoordinator({
    router: ctx.h.router,
    projectStore: ctx.projectStore,
    stateDir: ctx.stateDir,
  });
  const loadedTeam = loaded.getTeam(ctx.pid);
  const loadedSession = loadedTeam.modelSwitchState.sessions['%199'];
  assert.equal(Object.prototype.hasOwnProperty.call(loadedSession, 'turnCounts'), false);
  assert.ok(loadedSession.lastStall);
  const stallBlob = JSON.stringify(loadedSession.lastStall);
  for (const leaked of ['legacytok_123456', 'PASSWORD', 'rawOutput', 'leaked', 'curl -d']) {
    assert.ok(!stallBlob.includes(leaked), `legacy lastStall leaked ${leaked}`);
  }
  const stallEvents = loadedTeam.swarmEvents.filter((e) => e.kind === 'stall_alert');
  assert.equal(stallEvents.length, 1);
  const eventBlob = JSON.stringify(stallEvents[0]);
  for (const leaked of ['legacytok_123456', 'PASSWORD', 'rawOutput', 'leaked', 'curl -d']) {
    assert.ok(!eventBlob.includes(leaked), `legacy stall_alert event leaked ${leaked}`);
  }
  assert.equal(loadedTeam.swarmEvents.filter((e) => e.kind === 'broadcast').length, 1);

  const swarmBlob = JSON.stringify(loaded.getSwarmSummary(ctx.pid));
  assert.ok(!swarmBlob.includes('legacytok_123456'));
  assert.ok(!swarmBlob.includes('PASSWORD'));
  const msBlob = JSON.stringify(loaded.getModelSwitchSnapshot(ctx.pid));
  assert.ok(!msBlob.includes('legacytok_123456'));
  assert.ok(!msBlob.includes('PASSWORD'));

  loaded.save();
  const persistedAfter = fs.readFileSync(teamsFile, 'utf8');
  for (const leaked of ['legacytok_123456', 'PASSWORD', 'curl -d']) {
    assert.ok(!persistedAfter.includes(leaked), `saved teams.json leaked ${leaked}`);
  }
});

test('default triad: agy Gemini Helium default worker, Codex GPT-6.3-Astra high single default reviewer, protocol prompt, fallback & dual-reviewer compatibility', async (t) => {
  assert.equal(DEFAULT_WORKER_AGENT, 'agy');
  assert.equal(DEFAULT_REVIEWER_MODEL, 'codex:gpt-6.3-astra');
  assert.equal(DEFAULT_CODEX_REVIEWER_MODEL, 'gpt-6.3-astra');
  assert.equal(DEFAULT_CODEX_REVIEWER_EFFORT, 'high');
  assert.equal(REVIEWER_MODEL_CHOICES[0].id, 'codex:gpt-6.3-astra');
  assert.match(REVIEWER_MODEL_CHOICES[0].label, /gpt-6\.3-astra.*high.*默认验收裁判/);

  const ctx = await setupSwarmTest(t);
  ctx.h.cfg.agents.dsh = { flags: '', command: 'dsh-tui', continue: 'dsh-tui -c', resume: 'dsh-tui --resume {id}', promptFlag: '--' };
  ctx.h.cfg.agents.codex = {
    flags: '--dangerously-bypass-approvals-and-sandbox',
    command: 'codex {flags}',
    continue: 'codex {flags} resume --last',
    resume: 'codex {flags} resume {id}',
    promptFlag: null,
  };
  const created = [];
  let seq = 300;
  ctx.h.router.tmux.newSession = async (opts) => {
    created.push({ name: opts.name, command: opts.command || '', cwd: opts.cwd });
    const key = `%${++seq}`;
    const kind = /^\s*codex\b/.test(opts.command || '')
      ? 'codex'
      : /^\s*dsh-tui\b/.test(opts.command || '')
        ? 'dsh'
        : /^\s*claude\b/.test(opts.command || '')
          ? 'claude'
          : 'agy';
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind,
      cwd: opts.cwd,
      status: 'idle',
      unitId: seq,
    });
    ctx.h.router.registry.sessions.set(key, next);
  };

  // (a) spawnWorker without explicit agent launches agy Gemini Helium medium; explicit --agent codex override still works.
  const agyDefaultSpawn = await ctx.web.team.spawnWorker(ctx.pid, {
    name: 'triad-agy-default',
    role: '常规实现',
    cwd: ctx.projDir,
    injectContext: false,
  });
  assert.equal(agyDefaultSpawn.session.kind, 'agy');
  assert.match(created.at(-1).command, /^\s*agy\b/);
  assert.match(created.at(-1).command, /--model\s+'?gemini-helium-medium'?/);
  const agyMember = Object.values(ctx.web.team.getTeam(ctx.pid).members).find((m) => m.name === 'triad-agy-default');
  assert.equal(agyMember?.agent, 'agy');

  // Direct control API (fmuxctl path) also defaults to DEFAULT_WORKER_AGENT when agent is omitted.
  const apiDefaultSpawn = await ctx.h.router.api['team.spawn']({
    cwd: ctx.projDir,
    name: 'triad-api-default',
    role: '常规实现',
    injectContext: false,
  });
  assert.equal(apiDefaultSpawn.session.kind, 'agy');
  assert.match(created.at(-1).command, /^\s*agy\b/);
  assert.match(created.at(-1).command, /--model\s+'?gemini-helium-medium'?/);

  const explicitCodex = await ctx.web.team.spawnWorker(ctx.pid, {
    name: 'triad-explicit-codex',
    agent: 'codex',
    role: '高难算法',
    cwd: ctx.projDir,
    injectContext: false,
  });
  assert.equal(explicitCodex.session.kind, 'codex');
  assert.match(created.at(-1).command, /^\s*codex\b/);

  // Web endpoint also defaults to agy when agent is omitted.
  const webSpawnRes = await (await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/spawn`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ name: 'triad-web-agy', cwd: ctx.projDir, injectContext: false }),
  })).json();
  assert.equal(webSpawnRes.ok, true);
  assert.equal(webSpawnRes.session.kind, 'agy');
  assert.match(created.at(-1).command, /^\s*agy\b/);
  assert.match(created.at(-1).command, /--model\s+'?gemini-helium-medium'?/);

  // (b) openCouncil with default model runs a SINGLE Codex GPT-6.3-Astra · high primary reviewer.
  const teamRec = ctx.web.team.getTeam(ctx.pid);
  teamRec.codexReviewerEnabled = true;
  teamRec.reviewerModel = DEFAULT_REVIEWER_MODEL;
  const beforeDefault = created.length;
  const defaultCouncil = await ctx.web.team.openCouncil(ctx.pid, {
    topic: '默认验收裁判',
    brief: '请独立审查默认验收链路。',
  });
  const defaultSpawns = created.slice(beforeDefault);
  assert.equal(defaultCouncil.reviewers.length, 1, 'default codex primary must NOT spawn a duplicate parallel codex reviewer');
  assert.equal(defaultCouncil.council.reviewerModel, 'codex:gpt-6.3-astra');
  const defaultRev = defaultCouncil.reviewers[0];
  assert.equal(defaultRev.agent, 'codex');
  assert.equal(defaultRev.model, 'gpt-6.3-astra');
  assert.equal(defaultSpawns.length, 1);
  assert.match(defaultSpawns[0].command, /^\s*codex\b/);
  assert.match(defaultSpawns[0].command, /--model\s+'?gpt-6\.3-astra'?/);
  assert.match(defaultSpawns[0].command, /model_reasoning_effort="high"/);

  // Graceful fallback when codex command is not configured: agy + gemini-4-carbon-high, still single reviewer.
  const savedCodex = ctx.h.cfg.agents.codex;
  delete ctx.h.cfg.agents.codex;
  const beforeFallback = created.length;
  const fallbackCouncil = await ctx.web.team.openCouncil(ctx.pid, {
    topic: '无 codex 环境回退',
    brief: '验证优雅回退到 AGY Carbon-high。',
  });
  const fallbackSpawns = created.slice(beforeFallback);
  assert.equal(fallbackCouncil.reviewers.length, 1);
  assert.equal(fallbackCouncil.reviewers[0].agent, 'agy');
  assert.equal(fallbackCouncil.reviewers[0].model, 'gemini-4-carbon-high');
  assert.equal(fallbackSpawns.length, 1);
  assert.match(fallbackSpawns[0].command, /^\s*agy\b/);
  assert.match(fallbackSpawns[0].command, /--model\s+'?gemini-4-carbon-high'?/);
  ctx.h.cfg.agents.codex = savedCodex;

  // (d) Explicit non-codex primary (gemini-4-carbon-high) keeps legacy dual-reviewer (AGY + Codex Astra high).
  const beforeDual = created.length;
  const dualCouncil = await ctx.web.team.openCouncil(ctx.pid, {
    topic: '显式双审兼容',
    brief: '显式指定 Carbon-high 主审时保留双审。',
    model: 'gemini-4-carbon-high',
  });
  const dualSpawns = created.slice(beforeDual);
  assert.equal(dualCouncil.reviewers.length, 2, 'explicit gemini-4-carbon-high must remain compatible with dual reviewers');
  const agyRev = dualCouncil.reviewers.find((r) => r.agent === 'agy');
  const codexRev = dualCouncil.reviewers.find((r) => r.agent === 'codex');
  assert.ok(agyRev && codexRev);
  assert.equal(agyRev.model, 'gemini-4-carbon-high');
  assert.equal(codexRev.model, 'gpt-6.3-astra');
  assert.equal(dualSpawns.length, 2);
  const codexCmd = dualSpawns.find((x) => /^\s*codex\b/.test(x.command));
  const agyCmd = dualSpawns.find((x) => /^\s*agy\b/.test(x.command));
  assert.ok(codexCmd && agyCmd);
  assert.match(codexCmd.command, /model_reasoning_effort="high"/);
  assert.match(agyCmd.command, /--model\s+'?gemini-4-carbon-high'?/);

  // (c) Supervisor protocol prompt spells out the default triad: Neon lead, Gemini Helium default worker, Codex Astra reviewer.
  const proto = buildSupervisorProtocolPrompt({
    project: { id: ctx.pid, name: 'SwarmProj', rootCwd: ctx.projDir },
    team: { tasks: [], reviewerModel: DEFAULT_REVIEWER_MODEL },
    members: [],
  });
  assert.match(proto, /gemini-4-neon-high/);
  assert.match(proto, /Neon.*指挥拆解与合入/);
  assert.match(proto, /Gemini Helium · medium/);
  assert.match(proto, /gemini-helium-medium/);
  assert.match(proto, /`fmuxctl team spawn` 不传 `--agent` 时默认即 `agy`/);
  assert.match(proto, /Codex GPT-6\.3-Astra · high/);
  assert.match(proto, /codex:gpt-6\.3-astra/);

  // Frontend default worker button uses agy and retired worktrees fold into <details>; fmuxctl spawn help matches.
  const projectsAsset = fs.readFileSync(path.resolve('src/web/assets/projects.js'), 'utf8');
  assert.match(projectsAsset, /agent: 'agy'/);
  assert.match(projectsAsset, /<details class="swarm-retired-fold"><summary>历史已回收 Worktree \(/);
  const ctlAsset = fs.readFileSync(path.resolve('bin/fmuxctl.mjs'), 'utf8');
  assert.match(ctlAsset, /take\(args, '--agent'\) \|\| 'agy'/);
});

test('stall alerts only fire for working sessions and auto-clear on idle/background transitions', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%220', name: 'ms-idle', kind: 'claude', model: 'opus', effort: 'high' },
      { key: '%221', name: 'ms-bg', kind: 'claude', model: 'opus', effort: 'high', status: 'background' },
      { key: '%222', name: 'ms-working', kind: 'claude', model: 'opus', effort: 'high', status: 'working' },
    ],
  });
  const coordinator = ctx.web.team;
  coordinator.configureModelSwitch(ctx.pid, { enabled: false });
  const team = coordinator.getTeam(ctx.pid);
  team.members = {
    'ms-idle': { id: 'ms-idle', name: 'ms-idle', role: 'Worker' },
    'ms-bg': { id: 'ms-bg', name: 'ms-bg', role: 'Worker' },
    'ms-working': { id: 'ms-working', name: 'ms-working', role: 'Worker' },
  };
  const stallTurns = [{
    prompt: 'stuck',
    tools: Array.from({ length: 4 }, () => ({ name: 'bash', summary: 'pytest', failed: true })),
  }];

  const first = await coordinator.evaluateModelSwitch(ctx.pid, {
    checkStallsOnly: true,
    turnsProvider: () => stallTurns,
  });
  const alerts = first.actions.filter((a) => a.action === 'stall_alert');
  assert.deepEqual(alerts.map((a) => a.sessionName), ['ms-working']);
  assert.equal(first.modelSwitch.activeStalls, 1);
  assert.equal(first.modelSwitch.sessions['%220']?.lastStall || null, null);
  assert.equal(first.modelSwitch.sessions['%221']?.lastStall || null, null);

  // Working -> idle: old stall alert must disappear on next check and snapshot.
  ctx.sessions['ms-working'].status = 'idle';
  const cleared = await coordinator.evaluateModelSwitch(ctx.pid, { checkStallsOnly: true, turnsProvider: () => stallTurns });
  assert.equal(cleared.actions.filter((a) => a.action === 'stall_alert').length, 0);
  const snapAfterIdle = coordinator.getModelSwitchSnapshot(ctx.pid);
  assert.equal(snapAfterIdle.activeStalls, 0);
  assert.equal(snapAfterIdle.sessions['%222'].lastStall, null);

  // Working again -> alert; then background -> auto-clear.
  ctx.sessions['ms-working'].status = 'working';
  const again = await coordinator.evaluateModelSwitch(ctx.pid, { checkStallsOnly: true, turnsProvider: () => stallTurns });
  assert.equal(again.actions.filter((a) => a.action === 'stall_alert').length, 1);
  assert.equal(coordinator.getModelSwitchSnapshot(ctx.pid).activeStalls, 1);
  ctx.sessions['ms-working'].status = 'background';
  const snapAfterBg = coordinator.getSwarmSummary(ctx.pid);
  assert.equal(snapAfterBg.modelSwitch.activeStalls, 0);
  assert.equal(coordinator.getModelSwitchSnapshot(ctx.pid).sessions['%222'].lastStall, null);
});

test('HTTP modelswitch clear_stalls clears all or one stall, records stall_cleared event, and persists', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%230', name: 'ms-clear-a', kind: 'claude', status: 'working', transcript: stallTranscript() },
      { key: '%231', name: 'ms-clear-b', kind: 'claude', status: 'working', transcript: stallTranscript() },
    ],
  });
  const post = async (body) => {
    const res = await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/modelswitch`, {
      method: 'POST',
      headers: ctx.headers,
      body: JSON.stringify(body),
    });
    return { res, data: await res.json().catch(() => ({})) };
  };
  let { res, data } = await post({ action: 'check_stalls' });
  assert.equal(res.status, 200);
  assert.equal(data.modelSwitch.activeStalls, 2);

  ({ res, data } = await post({ action: 'clear_stalls', sessionKey: '%230' }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.cleared, true);
  assert.equal(data.modelSwitch.activeStalls, 1);
  assert.equal(data.modelSwitch.sessions['%230'].lastStall, null);
  assert.ok(data.modelSwitch.sessions['%231'].lastStall);

  const team = ctx.web.team.getTeam(ctx.pid);
  assert.ok(team.swarmEvents.some((e) => e.kind === 'stall_cleared'));

  ({ res, data } = await post({ action: 'clear_stalls' }));
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.cleared, 1);
  assert.equal(data.modelSwitch.activeStalls, 0);
  for (const sess of Object.values(data.modelSwitch.sessions)) {
    assert.equal(sess.lastStall, null);
  }

  const persisted = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, 'teams.json'), 'utf8'));
  assert.ok(persisted.teams[ctx.pid].swarmEvents.some((e) => e.kind === 'stall_cleared'));
  assert.ok(Object.values(persisted.teams[ctx.pid].modelSwitchState.sessions).every((s) => !s.lastStall));

  const swarm = await (await fetch(`${ctx.base}/api/projects/${ctx.pid}/team/swarm`, { headers: ctx.headers })).json();
  assert.equal(swarm.swarm.modelSwitch.activeStalls, 0);
});
