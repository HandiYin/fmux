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
    },
  }));
  assert.equal(res.status, 201);
  assert.equal(data.ok, true);
  const eid = data.entry?.id || data.id;
  assert.equal(eid, 'e-T-09-1');
  assert.equal(data.entry.verification.status, 'unverified');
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
  assert.equal(data.entry.verification.verifiedBy, 'reviewer');
  assert.equal(data.entry.verification.verifyNote, 'reproduced locally');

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
