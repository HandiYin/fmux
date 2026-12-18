import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startWebServer } from '../src/web.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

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

function stallTranscript() {
  return [
    claudeUserLine('修复测试失败'),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't1'),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't2'),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't3'),
    claudeToolLine('Bash', { description: 'pytest failed exit code 1' }, 't4'),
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
  assert.equal(ev.verification.status, 'unverified');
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
  assert.equal(summary.swarmStats.evidenceUnverified, 1);
  assert.equal(summary.swarmStats.inboxTotal, 2);
  assert.equal(summary.swarmStats.msMode, 'one_way');
});

test('swarm HTTP end-to-end: swarm summary, evidence lifecycle, broadcast/inbox, modelswitch', async (t) => {
  const ctx = await setupSwarmTest(t, {
    sessions: [
      { key: '%11', name: 'swarm-w1', kind: 'claude', transcript: stallTranscript() },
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
    body: { action: 'eval', judgeEvery: 99 },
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
  ctrl.fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: '已完成：常规改动\n当前状态：测试失败\n未解决：测试未过\n未核验项：需复跑测试',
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

  assert.deepEqual(seenTurns, ['ms-worker']);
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
  for (const excluded of ['%30', '%31', '%32', '%33', '%34', '%35']) {
    assert.equal(state.sessions[excluded], undefined, `excluded session ${excluded} must not be tracked`);
  }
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

  // Step 1: actual tmux send emits each Claude command with delay.
  const sentBefore = ctx.h.tmux.sent.length;
  const stepOut = await coordinator.evaluateModelSwitch(ctx.pid, {
    turnsProvider: (s) => (s.name === 'ms-step' ? simpleTurns(2, 'step') : []),
    liveSessions: [ctx.sessions['ms-step']],
  });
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
