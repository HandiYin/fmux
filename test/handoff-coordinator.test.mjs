import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agyAdapter } from '../src/agy.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { TeamCoordinator } from '../src/team.mjs';
import { adapters } from '../src/transcript.mjs';
import { BtwBranchManager } from '../src/web/btw.mjs';
import {
  computeSessionHealth,
  extractOldLeaderBrief,
  parseHandoffDirective,
  readTailContextUsage,
} from '../src/web/handoff.mjs';
import {
  HandoffCoordinator,
  isPassiveTeamWaitTask,
  isSupervisorPassivelyIdle,
} from '../src/web/handoff-coordinator.mjs';
import { buildHandoffSnapshot } from '../src/web/handoff-snapshot.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildCoordinatorEnv(t, { webCfg = {}, leadTurns = 70, leadContextUsage = null, leadProps = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ho-coord-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const leadTr = path.join(tmp, 'lead.jsonl');
  fs.writeFileSync(leadTr, '');

  const lead = session({
    key: '%1',
    name: 'proj-lead-v1',
    tmuxSession: 'proj-lead-v1',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    transcript: leadTr,
    model: 'Gemini 4 Neon · high',
    effort: 'high',
    ...leadProps,
  });
  if (leadContextUsage) lead.contextUsage = leadContextUsage;

  const h = harness({ sessions: [lead] });
  const spawned = [];
  const delivered = [];
  const killed = [];
  let seqKey = 20;

  h.router.tmux.newSession = async (opts) => {
    spawned.push({ name: opts.name, command: opts.command || '', cwd: opts.cwd });
    const key = `%${++seqKey}`;
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: 'agy',
      cwd: opts.cwd,
      status: 'idle',
      unitId: seqKey,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    killed.push({ name, key });
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.router.deliver = async (target, text) => {
    delivered.push({ key: target.key, name: target.name, text });
    return { delivered: true };
  };
  h.cfg.agents.agy = {
    flags: '--dangerously-skip-permissions',
    command: 'agy {flags}',
    continue: 'agy {flags} -c',
    resume: 'agy {flags} -r {id}',
    promptFlag: '-i',
  };

  const projectStore = createProjectStore(stateDir);
  const project = projectStore.add({ name: 'Demo', rootCwd: repoDir });
  projectStore.assign(lead, project.id);

  const teamCoordinator = new TeamCoordinator({
    router: h.router,
    projectStore,
    stateDir,
    modelSyncDelayMs: -1,
    watchdogIntervalMs: -1,
  });
  t.after(() => teamCoordinator.close());

  const queueMgr = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60_000, stateDir });
  t.after(() => queueMgr.close());

  const btwMgr = new BtwBranchManager({ router: h.router, stateDir, broadcast: () => {} });
  let hidden = new Set();
  const fakeTurns = Array.from({ length: leadTurns }, (_, i) => ({ prompt: `turn ${i}`, texts: [`reply ${i}`], tools: [] }));

  const makeCoord = (overrideWebCfg = webCfg) => {
    const coord = new HandoffCoordinator({
      router: h.router,
      projectStore,
      teamCoordinator,
      queueMgr,
      btwMgr,
      stateDir,
      cfg: { ...h.cfg, highlight: { enabled: false } },
      webCfg: overrideWebCfg,
      getCachedTurns: () => ({ turns: fakeTurns, omittedTurns: 0 }),
      getHiddenSet: () => new Set(hidden),
      saveHiddenSet: (s) => { hidden = new Set(s); },
      sessionHideId: (s) => s?.key || '',
      broadcast: () => {},
    });
    teamCoordinator.setHandoffGuard((s) => coord.isHandingOff(s), (pid) => coord.isProjectHandingOff(pid));
    t.after(() => coord.close());
    return coord;
  };

  const coord = makeCoord();
  return { tmp, repoDir, stateDir, lead, h, spawned, delivered, killed, projectStore, project, teamCoordinator, coord, makeCoord, getHidden: () => hidden };
}

test('Per-engine token usage adapters & ratio-based computeSessionHealth prevent double/under-counting and react to /compact', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-health-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) AGY: input_tokens (uncached delta) + cache_read_tokens
  const agyEvs = agyAdapter({
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-high',
    input_tokens: 10851,
    cache_read_tokens: 359692,
    output_tokens: 1630,
    content: 'ok',
    status: 'DONE',
  });
  const agyUsage = agyEvs.find((e) => e.type === 'usage');
  assert.equal(agyUsage.contextTokens, 370543);

  // 2) Claude: input_tokens + cache_creation_input_tokens + cache_read_input_tokens (200k window)
  const clEvs = adapters.claude({
    type: 'assistant',
    message: {
      model: 'claude-opus-5-5',
      usage: { input_tokens: 2, cache_creation_input_tokens: 20389, cache_read_input_tokens: 140000, output_tokens: 7 },
      content: [{ type: 'text', text: 'hi' }],
    },
  });
  const clUsage = clEvs.find((e) => e.type === 'usage');
  assert.equal(clUsage.contextTokens, 160391);
  const clHealth = computeSessionHealth({ kind: 'claude', model: 'claude-opus-5-5', contextUsage: { ...clUsage, updatedAt: Date.now() } });
  assert.equal(clHealth.effectiveWindow, 200_000);
  assert.equal(clHealth.pressure, 'critical', '160k / 200k = 80.2% must hit critical on 200k window');

  // 3) Codex: last_token_usage.input_tokens ALREADY includes cached_input_tokens (zero double-count!), uses native model_context_window
  const cxEvs = adapters.codex({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 137394, cached_input_tokens: 135936, output_tokens: 372 },
        model_context_window: 258400,
      },
    },
  });
  const cxUsage = cxEvs.find((e) => e.type === 'usage');
  assert.equal(cxUsage.contextTokens, 137394, 'Codex must NOT double-count cached_input_tokens');
  assert.equal(cxUsage.modelContextWindow, 258400);
  const cxHealth = computeSessionHealth({ kind: 'codex', contextUsage: { ...cxUsage, updatedAt: Date.now() } });
  assert.equal(cxHealth.effectiveWindow, 258400);
  assert.equal(cxHealth.pressure, 'warm', '137k / 258.4k = 53.2% -> warm');

  // 4) Tail fallback & post-compaction immediate drop back to ok
  const agyLog = path.join(tmp, 'agy-compact.jsonl');
  fs.writeFileSync(agyLog, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 10000, cache_read_tokens: 480000 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 45000 }), // compacted!
  ].join('\n') + '\n');
  const tailUsage = readTailContextUsage('agy', agyLog, 'gemini-4-neon-high');
  assert.equal(tailUsage.contextTokens, 50000, 'tail reader must pick latest post-compaction sample');
  const compactHealth = computeSessionHealth({ kind: 'agy', model: 'gemini-4-neon-high', transcript: agyLog });
  assert.equal(compactHealth.pressure, 'ok', 'post-compaction 50k/600k must immediately drop to ok');

  // 5) Unknown window fallback: 14MB + 10 turns -> warm (NOT high), 65 turns -> high, 90 turns -> critical
  const log14m = path.join(tmp, '14m.jsonl');
  const fd1 = fs.openSync(log14m, 'w');
  fs.ftruncateSync(fd1, 14 * 1024 * 1024);
  fs.closeSync(fd1);
  assert.equal(computeSessionHealth({ kind: 'dsh', transcript: log14m }, { turns: Array(10).fill({}), omittedTurns: 2 }).pressure, 'warm');
  assert.equal(computeSessionHealth({ kind: 'dsh', transcript: log14m }, { turns: Array(65).fill({}), omittedTurns: 0 }).pressure, 'high');
  assert.equal(computeSessionHealth({ kind: 'dsh', transcript: log14m }, { turns: Array(90).fill({}), omittedTurns: 0 }).pressure, 'critical');
});

test('parseHandoffDirective enforces handoverId-bound explicit ACK and buildHandoffSnapshot persists checkpoint without SHA256', async (t) => {
  assert.equal(parseHandoffDirective('核对完毕。\n[HANDOFF_ACK ho_123]', 'ho_123').type, 'ack');
  assert.equal(parseHandoffDirective('核对完毕。\n[HANDOFF_ACK]', 'ho_123').type, 'missing_ack', 'bare [HANDOFF_ACK] must be rejected when handoverId is bound');
  assert.equal(parseHandoffDirective('核对完毕。\n[HANDOFF_ACK ho_wrong]', 'ho_123').type, 'missing_ack', 'mismatched handoverId must be rejected');
  assert.deepEqual(parseHandoffDirective('[HANDOFF_ASK]: ios开发的7个文件里哪些不能动？', 'ho_123'), {
    type: 'ask',
    question: 'ios开发的7个文件里哪些不能动？',
  });
  assert.equal(parseHandoffDirective('收到，我会继续推进。', 'ho_123').type, 'missing_ack');

  const brief = extractOldLeaderBrief(
    '好的：\n[HANDOFF_BRIEF_START]\n## 当前目标\n已完成全部基础修复并通过回归测试，请继续推进下一阶段。\n[HANDOFF_BRIEF_END]\n完毕',
  );
  assert.match(brief, /已完成全部基础修复/);

  const env = buildCoordinatorEnv(t);
  await env.teamCoordinator.setSupervisor(env.project.id, env.lead.key, { injectProtocol: false });
  const snapRes = await buildHandoffSnapshot({
    session: env.lead,
    project: env.project,
    teamCoordinator: env.teamCoordinator,
    handoverId: 'ho_snap1',
    persist: true,
  });
  assert.ok(snapRes.checkpointPath && fs.existsSync(snapRes.checkpointPath), 'checkpoint JSON must be persisted under .fmux/');
  assert.match(snapRes.markdown, /机器权威现场快照/);
  assert.doesNotMatch(JSON.stringify(snapRes.snapshot), /sha256/i, 'zero SHA256 fields');
});

test('Interactive handoff enforces explicit bound ACK, buffers deferred events, activates new Leader, and aborts safely on timeout / plain reply / setSupervisor failure / concurrent retry', async (t) => {
  const env = buildCoordinatorEnv(t, {
    webCfg: {
      autoHandoff: true,
      autoHandoffDelayMs: 10,
      autoHandoffInteractive: true,
      autoHandoffMaxQaRounds: 2,
      autoHandoffDraftTimeoutMs: 5000,
      autoHandoffQaTimeoutMs: 5000,
      autoHandoffKillOld: true,
    },
  });
  await env.teamCoordinator.setSupervisor(env.project.id, env.lead.key, { injectProtocol: false });
  const oldSupId = sessionProjectIdentity(env.lead);

  // Start interactive handoff directly via executeHandoffLaunch
  const launched = await env.coord.executeHandoffLaunch(env.lead, {
    brief: '请重点关注回归测试基线与未提交文件红线。',
    interactive: true,
    killOld: true,
  });
  assert.equal(launched.interactive, true);
  assert.ok(launched.handoverId);
  const hoId = launched.handoverId;
  const newLead = [...env.h.router.registry.sessions.values()].find((s) => s.name === 'proj-lead-v2');
  assert.ok(newLead);

  // Concurrent second handoff for the same project MUST be rejected with 409!
  await assert.rejects(
    () => env.coord.executeHandoffLaunch(env.lead, { brief: 'dup', interactive: true }),
    (err) => err.status === 409,
  );

  // Supervisor event arriving mid-handoff MUST be deferred (not delivered to old Leader!)
  const delBeforeEv = env.delivered.length;
  const deferRes = await env.teamCoordinator.deliverSupervisorNotice(env.project.id, env.lead, {
    kind: 'worker_done',
    workerName: 'w1',
    taskId: 'T-09',
    summary: 'Worker 1 finished training',
    fallbackText: 'Worker 1 finished',
  });
  assert.equal(deferRes.deferredForHandoff, true);
  assert.equal(env.delivered.length, delBeforeEv, 'deferred event must NOT pollute old Leader during Q&A');

  // Plain prose reply without bound `[HANDOFF_ACK <hoId>]` must NOT switch — sends 1 explicit reminder instead
  env.h.router.registry.emit('turn_end', newLead, { text: '收到，明白了，我马上开始干活。' });
  await sleep(30);
  assert.equal(env.teamCoordinator.getTeam(env.project.id).supervisorId, oldSupId, 'plain prose must NOT trigger switch');
  assert.match(env.delivered.at(-1).text, new RegExp(`\\[HANDOFF_ACK_REQUIRED ${hoId}\\]`));

  // Round 1 Q&A + explicit bound `[HANDOFF_ACK <hoId>]`
  env.h.router.registry.emit('turn_end', newLead, { text: '[HANDOFF_ASK] 回归测试基线是多少？' });
  await sleep(30);
  assert.equal(env.delivered.at(-1).key, env.lead.key);
  env.h.router.registry.emit('turn_end', env.lead, { text: '257/257 PASS。' });
  await sleep(30);
  assert.equal(env.delivered.at(-1).key, newLead.key);

  env.h.router.registry.emit('turn_end', newLead, { text: `全部清楚，正式接管。[HANDOFF_ACK ${hoId}]` });
  await sleep(40);
  assert.equal(env.teamCoordinator.getTeam(env.project.id).supervisorId, sessionProjectIdentity(newLead));
  assert.equal(env.h.router.registry.sessions.has(env.lead.key), false, 'old Leader tmux must be killed by default after verified switch');
  // Deferred event + activation message must both be delivered to new Leader!
  const newLeadMsgs = env.delivered.filter((m) => m.key === newLead.key).map((m) => m.text).join('\n');
  assert.match(newLeadMsgs, /HANDOFF REPLAYED EVENTS/);
  assert.match(newLeadMsgs, /Worker 1 finished training/);
  assert.match(newLeadMsgs, new RegExp(`\\[DISPATCH_ID: ho_act:${hoId}\\]`));

  // Timeout without explicit ACK MUST abort and preserve old Supervisor
  const envTo = buildCoordinatorEnv(t, {
    webCfg: { autoHandoffInteractive: true, autoHandoffQaTimeoutMs: 60, autoHandoffKillOld: true },
  });
  await envTo.teamCoordinator.setSupervisor(envTo.project.id, envTo.lead.key, { injectProtocol: false });
  const origSupTo = sessionProjectIdentity(envTo.lead);
  await envTo.coord.executeHandoffLaunch(envTo.lead, { brief: 'timeout test brief', interactive: true, killOld: true });
  await sleep(110);
  assert.equal(envTo.teamCoordinator.getTeam(envTo.project.id).supervisorId, origSupTo, 'timeout without ACK must keep old Supervisor');
  assert.equal(envTo.h.router.registry.sessions.has(envTo.lead.key), true, 'timeout must NEVER kill old Supervisor');
  assert.equal(envTo.coord.isProjectHandingOff(envTo.project.id), false);

  // setSupervisor failure MUST abort and NEVER release old Supervisor
  const envFail = buildCoordinatorEnv(t, {
    webCfg: { autoHandoffInteractive: true, autoHandoffQaTimeoutMs: 5000, autoHandoffKillOld: true },
  });
  await envFail.teamCoordinator.setSupervisor(envFail.project.id, envFail.lead.key, { injectProtocol: false });
  const origSupFail = sessionProjectIdentity(envFail.lead);
  const resFail = await envFail.coord.executeHandoffLaunch(envFail.lead, { brief: 'fail switch brief', interactive: true, killOld: true });
  const newFail = [...envFail.h.router.registry.sessions.values()].find((s) => s.name === 'proj-lead-v2');
  envFail.teamCoordinator.setSupervisor = async () => { throw new Error('disk full'); };
  envFail.h.router.registry.emit('turn_end', newFail, { text: `[HANDOFF_ACK ${resFail.handoverId}]` });
  await sleep(40);
  assert.equal(envFail.teamCoordinator.getTeam(envFail.project.id).supervisorId, origSupFail);
  assert.equal(envFail.h.router.registry.sessions.has(envFail.lead.key), true, 'setSupervisor error must NEVER release old Supervisor');
  assert.equal(envFail.coord.isProjectHandingOff(envFail.project.id), false);
});

test('Crash recovery covers all 3 breakpoints: switching-before-setSupervisor rollback, post-switch forward completion, and releasing_old/replaying_events idempotency', async (t) => {
  // Breakpoint 1: handovers.json wrote stage=switching, crashed BEFORE setSupervisor (teams.json still has old Supervisor)
  // -> MUST abort back to old Supervisor, release lock, replay deferred events to old Supervisor, and allow immediate retry!
  const env1 = buildCoordinatorEnv(t, { webCfg: { autoHandoffInteractive: true, autoHandoffKillOld: true } });
  await env1.teamCoordinator.setSupervisor(env1.project.id, env1.lead.key, { injectProtocol: false });
  const oldSup1 = sessionProjectIdentity(env1.lead);
  env1.teamCoordinator.deferHandoffEvent(env1.project.id, { seq: 11, kind: 'worker_done', workerName: 'w1', taskId: 'T-11', summary: 'event before crash' });
  fs.writeFileSync(path.join(env1.stateDir, 'handovers.json'), JSON.stringify({
    records: [{
      id: 'ho_bp1',
      projectId: env1.project.id,
      expectedOldSupervisorId: oldSup1,
      newSupervisorId: 'session:new-never-committed',
      oldKey: env1.lead.key,
      oldName: env1.lead.name,
      newKey: '%99',
      newName: 'proj-lead-v2',
      isSupervisorHandoff: true,
      stage: 'switching',
      killOld: true,
    }],
  }));
  const coord1b = env1.makeCoord();
  const rec1 = await coord1b.recoverFromDisk();
  assert.equal(rec1[0].action, 'aborted_to_old');
  assert.equal(env1.teamCoordinator.getTeam(env1.project.id).supervisorId, oldSup1);
  assert.equal(coord1b.isProjectHandingOff(env1.project.id), false);
  assert.match(env1.delivered.at(-1).text, /event before crash/);
  // Can immediately start a fresh handoff afterwards
  const retryRes = await coord1b.executeHandoffLaunch(env1.lead, { brief: 'retry after recovery', interactive: true });
  assert.equal(retryRes.interactive, true);

  // Breakpoint 2: teams.json ALREADY switched to new Supervisor, crashed BEFORE handovers.json left `switching`
  // -> MUST NOT roll back; must forward-complete release old tmux, replay deferred events, and activate new Supervisor once!
  const env2 = buildCoordinatorEnv(t, { webCfg: { autoHandoffInteractive: true, autoHandoffKillOld: true } });
  await env2.teamCoordinator.setSupervisor(env2.project.id, env2.lead.key, { injectProtocol: false });
  const oldSup2 = sessionProjectIdentity(env2.lead);
  const newLead2 = session({ key: '%55', name: 'proj-lead-v2', tmuxSession: 'proj-lead-v2', kind: 'agy', cwd: env2.repoDir, status: 'idle' });
  env2.h.router.registry.sessions.set(newLead2.key, newLead2);
  env2.projectStore.assign(newLead2, env2.project.id);
  await env2.teamCoordinator.setSupervisor(env2.project.id, newLead2.key, { injectProtocol: false });
  const newSup2 = sessionProjectIdentity(newLead2);
  env2.teamCoordinator.deferHandoffEvent(env2.project.id, { seq: 21, kind: 'worker_done', workerName: 'w2', taskId: 'T-21', summary: 'post-switch deferred event' });
  fs.writeFileSync(path.join(env2.stateDir, 'handovers.json'), JSON.stringify({
    records: [{
      id: 'ho_bp2',
      projectId: env2.project.id,
      expectedOldSupervisorId: oldSup2,
      newSupervisorId: newSup2,
      oldKey: env2.lead.key,
      oldName: env2.lead.name,
      oldTmuxSession: env2.lead.tmuxSession,
      newKey: newLead2.key,
      newName: newLead2.name,
      isSupervisorHandoff: true,
      brief: 'bp2 brief',
      stage: 'switching',
      killOld: true,
      milestoneWritten: false,
      oldReleased: false,
      eventsReplayed: false,
      activationSent: false,
    }],
  }));
  const coord2b = env2.makeCoord();
  const rec2 = await coord2b.recoverFromDisk();
  assert.equal(rec2[0].action, 'completed_forward');
  assert.equal(env2.teamCoordinator.getTeam(env2.project.id).supervisorId, newSup2, 'must preserve new Supervisor');
  assert.equal(env2.h.router.registry.sessions.has(env2.lead.key), false, 'old tmux must be released during forward recovery');
  const new2Text = env2.delivered.filter((m) => m.key === newLead2.key).map((m) => m.text).join('\n');
  assert.match(new2Text, /post-switch deferred event/);
  assert.match(new2Text, /\[DISPATCH_ID: ho_act:ho_bp2\]/);

  // Breakpoint 3: Restart again after releasing_old/replaying_events -> activation & events must NOT fire twice!
  const actCountBefore = env2.delivered.filter((m) => m.text.includes('ho_act:ho_bp2')).length;
  assert.equal(actCountBefore, 1);
  // Simulate crash right before marking stage=done (activationSent=false, but deliveredDispatchIds already recorded)
  const rawHo = JSON.parse(fs.readFileSync(path.join(env2.stateDir, 'handovers.json'), 'utf8'));
  rawHo.records[0].stage = 'replaying_events';
  rawHo.records[0].activationSent = false;
  fs.writeFileSync(path.join(env2.stateDir, 'handovers.json'), JSON.stringify(rawHo));
  const coord2c = env2.makeCoord();
  await coord2c.recoverFromDisk();
  const actCountAfter = env2.delivered.filter((m) => m.text.includes('ho_act:ho_bp2')).length;
  assert.equal(actCountAfter, 1, 'activation must fire at most once across restarts via deliveredDispatchIds dedup');
});

test('PASSIVE_IDLE treats agy Supervisor holding passive fmuxctl team wait (background + footerTaskCount=1) as eligible for autorun gap handoff', async (t) => {
  assert.equal(isPassiveTeamWaitTask({ description: 'fmuxctl team wait --project abc --timeout 600' }), true);
  assert.equal(isPassiveTeamWaitTask({ description: 'python train.py --epochs 100' }), false);

  const waitTaskMap = new Map([
    ['t-wait-1', { id: 't-wait-1', status: 'running', description: 'fmuxctl team wait --project demo --timeout 600' }],
  ]);
  const env = buildCoordinatorEnv(t, {
    webCfg: {
      autoHandoff: false,
      autoHandoffInteractive: true,
      autoHandoffDraftTimeoutMs: 60,
      autoHandoffQaTimeoutMs: 5000,
      autoHandoffKillOld: true,
    },
    leadProps: {
      status: 'background',
      footerTaskCount: 1,
      tasks: waitTaskMap,
    },
    leadContextUsage: {
      engine: 'agy',
      model: 'gemini-4-neon-high',
      contextTokens: 480_000, // 80% of 600k soft cap -> critical
      updatedAt: Date.now(),
    },
  });
  await env.teamCoordinator.setSupervisor(env.project.id, env.lead.key, { injectProtocol: false });
  const team = env.teamCoordinator.getTeam(env.project.id);
  assert.equal(isSupervisorPassivelyIdle(env.lead, { team, liveSessions: env.h.router.registry.list() }), true);

  const res = await env.coord.maybeAutoHandoff(env.lead, { fromAutorun: true });
  assert.ok(res && res.interactive, 'PASSIVE_IDLE Supervisor at critical token ratio must initiate autorun gap handoff');
});
