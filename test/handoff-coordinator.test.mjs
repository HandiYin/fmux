import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { TeamCoordinator } from '../src/team.mjs';
import { BtwBranchManager } from '../src/web/btw.mjs';
import {
  computeSessionHealth,
  extractOldLeaderBrief,
  parseHandoffDirective,
} from '../src/web/handoff.mjs';
import { HandoffCoordinator } from '../src/web/handoff-coordinator.mjs';
import { createProjectStore, sessionProjectIdentity } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildCoordinatorEnv(t, { webCfg = {}, leadTurns = 70 } = {}) {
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
  });
  const h = harness({ sessions: [lead] });
  const spawned = [];
  const delivered = [];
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

  const coord = new HandoffCoordinator({
    router: h.router,
    projectStore,
    teamCoordinator,
    queueMgr,
    btwMgr,
    cfg: { ...h.cfg, highlight: { enabled: false } },
    webCfg,
    getCachedTurns: () => ({ turns: fakeTurns, omittedTurns: 0 }),
    getHiddenSet: () => new Set(hidden),
    saveHiddenSet: (s) => { hidden = new Set(s); },
    sessionHideId: (s) => s?.key || '',
    broadcast: () => {},
  });
  teamCoordinator.setHandoffGuard((s) => coord.isHandingOff(s));
  t.after(() => coord.close());

  return { tmp, repoDir, stateDir, lead, h, spawned, delivered, projectStore, project, teamCoordinator, coord, getHidden: () => hidden };
}

test('computeSessionHealth avoids false-positive high pressure from 12MB logs or omittedTurns alone', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-health-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const log14m = path.join(tmp, '14m.jsonl');
  const fd1 = fs.openSync(log14m, 'w');
  fs.ftruncateSync(fd1, 14 * 1024 * 1024);
  fs.closeSync(fd1);

  // 14MB log with only 10 turns -> warm, NOT high
  const h1 = computeSessionHealth({ transcript: log14m }, { turns: Array(10).fill({}), omittedTurns: 2 });
  assert.equal(h1.pressure, 'warm');

  // 65 turns -> high even on small file
  const h2 = computeSessionHealth({ transcript: log14m }, { turns: Array(65).fill({}), omittedTurns: 0 });
  assert.equal(h2.pressure, 'high');

  // 34MB log with 25+ turns -> high
  const log34m = path.join(tmp, '34m.jsonl');
  const fd2 = fs.openSync(log34m, 'w');
  fs.ftruncateSync(fd2, 34 * 1024 * 1024);
  fs.closeSync(fd2);
  const h3 = computeSessionHealth({ transcript: log34m }, { turns: Array(25).fill({}), omittedTurns: 0 });
  assert.equal(h3.pressure, 'high');
});

test('parseHandoffDirective & extractOldLeaderBrief parse ASK, ACK, and wrapped briefs cleanly', () => {
  assert.deepEqual(parseHandoffDirective('核对完毕，一切清楚。\n[HANDOFF_ACK]'), { type: 'ack', question: '' });
  assert.deepEqual(parseHandoffDirective('[HANDOFF_ASK]: ios开发的7个文件里哪些不能动？'), {
    type: 'ask',
    question: 'ios开发的7个文件里哪些不能动？',
  });
  assert.deepEqual(parseHandoffDirective('收到，我会继续推进。'), { type: 'implicit_ack', question: '' });

  const brief = extractOldLeaderBrief(
    '好的，下面是交接单：\n[HANDOFF_BRIEF_START]\n## 当前目标\n已完成 Batch A/B/C 全部修复并通过 257/257 回归测试，请继续推进 Batch D。\n[HANDOFF_BRIEF_END]\n完毕',
  );
  assert.match(brief, /已完成 Batch A\/B\/C/);
  assert.doesNotMatch(brief, /HANDOFF_BRIEF_START/);
});

test('Auto-handoff defaults to disabled (opt-in) and blocks while Supervisor has active tasks or unresolved escalations', async (t) => {
  // 1) Default (autoHandoff omitted) must NOT auto-handoff
  const envDefault = buildCoordinatorEnv(t, { webCfg: { autoHandoffDelayMs: 10 } });
  await envDefault.teamCoordinator.setSupervisor(envDefault.project.id, envDefault.lead.key, { injectProtocol: false });
  envDefault.coord.scheduleAutoHandoff(envDefault.lead);
  await sleep(60);
  assert.equal(envDefault.spawned.length, 0, 'autoHandoff must be disabled by default');

  // 2) Even when enabled, active in_progress task must block auto-handoff
  const envActive = buildCoordinatorEnv(t, { webCfg: { autoHandoff: true, autoHandoffDelayMs: 10, autoHandoffInteractive: false } });
  await envActive.teamCoordinator.setSupervisor(envActive.project.id, envActive.lead.key, { injectProtocol: false });
  const team = envActive.teamCoordinator.getTeam(envActive.project.id);
  team.tasks.push({ id: 'T-01', title: 'run train', status: 'in_progress' });
  envActive.coord.scheduleAutoHandoff(envActive.lead);
  await sleep(60);
  assert.equal(envActive.spawned.length, 0, 'autoHandoff must NOT interrupt Supervisor with in_progress tasks');
});

test('Interactive Leader-to-Leader handoff: old Leader self-drafts, runs 2 Q&A rounds, switches Supervisor and releases old Leader ONLY after [HANDOFF_ACK]', async (t) => {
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

  // Trigger auto-handoff -> Step 1 sends [HANDOFF_DRAFT_REQUEST] to old Leader
  env.coord.scheduleAutoHandoff(env.lead);
  await sleep(40);
  assert.equal(env.delivered.length, 1, 'old Leader must receive self-draft request first');
  assert.match(env.delivered[0].text, /\[HANDOFF_DRAFT_REQUEST\]/);
  assert.equal(env.spawned.length, 0, 'successor must wait for old Leader draft');

  // Old Leader replies with authoritative self-draft brief
  env.h.router.registry.emit('turn_end', env.lead, {
    text: '[HANDOFF_BRIEF_START]\n## 当前目标\n主线已完成 6 文件修复与 257 项回归测试，严禁触碰 ios开发 的 7 个未提交文件。\n[HANDOFF_BRIEF_END]',
  });
  await sleep(40);

  // Step 2: New Leader spawned, but old Leader is STILL ALIVE and Supervisor has NOT switched yet!
  assert.equal(env.spawned.length, 1);
  const newLead = [...env.h.router.registry.sessions.values()].find((s) => s.name === 'proj-lead-v2');
  assert.ok(newLead, 'new Leader proj-lead-v2 must be spawned');
  assert.ok(env.h.router.registry.sessions.has(env.lead.key), 'old Leader must remain alive during Q&A');
  assert.equal(env.coord.isHandingOff(env.lead.key), true, 'old Leader must be locked read-only during Q&A');
  assert.equal(env.teamCoordinator.getTeam(env.project.id).supervisorId, oldSupId, 'supervisorId must not switch before ACK');

  // Step 3 (Round 1): New Leader asks Q1 -> forwarded to old Leader -> old Leader answers -> sent back to new Leader
  env.h.router.registry.emit('turn_end', newLead, {
    text: '已核对 git status。\n[HANDOFF_ASK] 为什么 src/web.mjs 不能直接全量提交？',
  });
  await sleep(30);
  const q1Msg = env.delivered.at(-1);
  assert.equal(q1Msg.key, env.lead.key);
  assert.match(q1Msg.text, /\[HANDOFF_QA R1\/2\]/);
  assert.match(q1Msg.text, /src\/web\.mjs/);

  env.h.router.registry.emit('turn_end', env.lead, {
    text: '因为工作区里混有 ios开发 的 APNs 未提交代码，必须零触碰。',
  });
  await sleep(30);
  const a1Msg = env.delivered.at(-1);
  assert.equal(a1Msg.key, newLead.key);
  assert.match(a1Msg.text, /\[HANDOFF_QA_REPLY R1\/2\]/);
  assert.match(a1Msg.text, /APNs/);
  assert.ok(env.h.router.registry.sessions.has(env.lead.key), 'old Leader still alive after Round 1');

  // Step 3 (Round 2): New Leader asks Q2 -> old Leader answers -> system asks for final [HANDOFF_ACK]
  env.h.router.registry.emit('turn_end', newLead, {
    text: '[HANDOFF_ASK] 回归测试基线是多少？',
  });
  await sleep(30);
  assert.match(env.delivered.at(-1).text, /\[HANDOFF_QA R2\/2\]/);

  env.h.router.registry.emit('turn_end', env.lead, {
    text: '低并发 257/257 PASS，内存红线 60%。',
  });
  await sleep(30);
  const a2Msg = env.delivered.at(-1);
  assert.equal(a2Msg.key, newLead.key);
  assert.match(a2Msg.text, /\[HANDOFF_QA_REPLY R2\/2\]/);
  assert.match(a2Msg.text, /已达到最多 2 轮/);

  // Step 4: New Leader sends [HANDOFF_ACK] -> atomic Supervisor switch + release old Leader
  env.h.router.registry.emit('turn_end', newLead, {
    text: '全部确认无误，正式接管。[HANDOFF_ACK]',
  });
  await sleep(40);
  assert.equal(env.teamCoordinator.getTeam(env.project.id).supervisorId, sessionProjectIdentity(newLead), 'supervisorId must atomically switch to new Leader on ACK');
  assert.equal(env.h.router.registry.sessions.has(env.lead.key), false, 'old Leader must be released after ACK');
  assert.equal(env.coord.isHandingOff(env.lead.key), false);
  assert.equal(env.coord.isHandingOff(newLead.key), false);
  const ctx = env.projectStore.readContext(env.project.id).content;
  assert.match(ctx, /Handoff: `proj-lead-v1` → `proj-lead-v2`/);
});

test('Interactive handoff supports immediate early [HANDOFF_ACK], draft timeout fallback, and rollback if successor dies before ACK', async (t) => {
  // 1) Draft timeout falls back cleanly to local brief, and immediate [HANDOFF_ACK] finalizes in 0 Q&A rounds
  const env1 = buildCoordinatorEnv(t, {
    webCfg: {
      autoHandoff: true,
      autoHandoffDelayMs: 10,
      autoHandoffInteractive: true,
      autoHandoffDraftTimeoutMs: 60,
      autoHandoffQaTimeoutMs: 5000,
      autoHandoffKillOld: false,
    },
  });
  await env1.teamCoordinator.setSupervisor(env1.project.id, env1.lead.key, { injectProtocol: false });
  env1.coord.scheduleAutoHandoff(env1.lead);
  await sleep(140); // draft times out at 60ms -> falls back to local brief -> spawns successor
  assert.equal(env1.spawned.length, 1, 'draft timeout must fall back to local brief and spawn successor');
  const newLead1 = [...env1.h.router.registry.sessions.values()].find((s) => s.name === 'proj-lead-v2');
  assert.ok(newLead1);
  env1.h.router.registry.emit('turn_end', newLead1, { text: '简报清晰，直接接管。[HANDOFF_ACK]' });
  await sleep(30);
  assert.equal(env1.teamCoordinator.getTeam(env1.project.id).supervisorId, sessionProjectIdentity(newLead1));
  assert.equal(env1.getHidden().has(env1.lead.key), true, 'with killOld=false, old Leader is archived instead of killed');

  // 2) If successor dies before ACK, abort and keep old Leader unlocked & active as Supervisor
  const env2 = buildCoordinatorEnv(t, {
    webCfg: {
      autoHandoff: true,
      autoHandoffDelayMs: 10,
      autoHandoffInteractive: true,
      autoHandoffDraftTimeoutMs: 60,
      autoHandoffQaTimeoutMs: 5000,
      autoHandoffKillOld: true,
    },
  });
  await env2.teamCoordinator.setSupervisor(env2.project.id, env2.lead.key, { injectProtocol: false });
  const origSupId = sessionProjectIdentity(env2.lead);
  env2.coord.scheduleAutoHandoff(env2.lead);
  await sleep(140);
  const newLead2 = [...env2.h.router.registry.sessions.values()].find((s) => s.name === 'proj-lead-v2');
  assert.ok(newLead2);
  env2.h.router.registry.sessions.delete(newLead2.key);
  env2.h.router.registry.emit('removed', newLead2);
  await sleep(30);
  assert.equal(env2.teamCoordinator.getTeam(env2.project.id).supervisorId, origSupId, 'old Leader must stay Supervisor when successor dies before ACK');
  assert.equal(env2.h.router.registry.sessions.has(env2.lead.key), true, 'old Leader must remain alive on rollback');
  assert.equal(env2.coord.isHandingOff(env2.lead.key), false, 'old Leader must be unlocked on rollback');
});
