import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { DEFAULT_LEADER_AGY_MODEL, DEFAULT_LEADER_EFFORT, DEFAULT_NON_LEAD_EFFORT, DEFAULT_WORKER_AGY_MODEL, detectSupervisorDriftSignal, hasAgyPromptDraft, isAgyAboveMedium, isAgyBelowXhigh, isBookkeepingOrDocWrite, resolveAgyMediumTarget, resolveAgyXhighTarget, TeamCoordinator } from '../src/team.mjs';
import { isCommitOrPrRequest, isSubstantiveProposition, parseVerdictFromText, shouldTriggerAutoCouncil } from '../src/team-council.mjs';
import { startWebServer } from '../src/web.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Project Team end-to-end: Supervisor spawn, Worktree workers, coalesced wakeups, human takeover, circuit breaker, pause, and handoff inheritance', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Syntax-check frontend assets
  for (const rel of ['src/web/assets/projects.js', 'src/web/assets/app.js']) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }));
  }

  // Create a real git repo for the Project so --worktree is exercised for real
  const repoDir = path.join(tmp, 'sim-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# sim-proj\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

  const h = harness({ sessions: [] });
  const createdCommands = [];
  let seqKey = 10;
  const origSendText = h.tmux.sendText;
  h.tmux.sendText = async (id, text, options = {}) => {
    await origSendText(id, text, options);
    const s = h.router.registry.sessions.get(id);
    if (s?.transcript && s.kind === 'claude') {
      fs.appendFileSync(s.transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    }
  };
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const kind = /^\s*codex\b/i.test(opts.command || '') ? 'codex' : /^\s*claude\b/i.test(opts.command || '') ? 'claude' : 'agy';
    const trFile = kind === 'claude' ? path.join(tmp, `tr-${opts.name}.jsonl`) : '';
    if (trFile) fs.writeFileSync(trFile, '');
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind,
      cwd: opts.cwd,
      status: 'idle',
      transcript: trFile,
      unitId: createdCommands.length,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.cfg.agents.agy = { flags: '', command: 'agy', continue: 'agy -c', resume: 'agy -r {id}' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'team-tok', quotaProbe: false, teamWakeupDebounceMs: 35, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer team-tok', 'Content-Type': 'application/json' };

  // 0) UI renders Team Hub, Dynamic Delivery Node Graph, Split Task Board & Workspace Header controls
  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer team-tok' } })).text();
  assert.match(html, /id="projTeamCard"/);
  assert.match(html, /id="projFlowCard"/);
  assert.match(html, /id="projFlowSvg"/);
  assert.match(html, /id="projFlowNodes"/);
  assert.match(html, /id="projTeamTasks"/);
  assert.match(html, /id="projTeamTasksDone"/);
  assert.match(html, /id="projTeamTaskDeliverTo"/);
  assert.match(html, /id="projTeamFeed"/);
  assert.match(html, /id="wsTeamBadge"/);
  assert.match(html, /id="wsTeamActionBtn"/);

  // 1) Create Project
  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'SimProj', rootCwd: repoDir }),
  })).json();
  assert.equal(pRes.ok, true);
  const pid = pRes.project.id;

  // 2) Spawn Supervisor with Team Protocol
  const leadRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ spawn: true, name: 'sim-lead', agent: 'claude', prompt: '统筹数据清洗与评测两个方向' }),
  })).json();
  assert.equal(leadRes.ok, true);
  assert.equal(leadRes.session.name, 'sim-lead');
  assert.equal(leadRes.session.team.isSupervisor, true);
  assert.match(createdCommands[0].command, /TEAM_SUPERVISOR_PROTOCOL/);
  assert.match(createdCommands[0].command, /DELEGATE-FIRST/);
  assert.match(createdCommands[0].command, /PARALLEL-FIRST/);
  assert.match(createdCommands[0].command, /共绩.*免审批|无预算限制/);
  assert.match(createdCommands[0].command, /禁止亲自下场干重活/);
  assert.match(createdCommands[0].command, /fmuxctl team assign/);

  const leadKey = leadRes.session.key;
  const boardFile = path.join(fs.realpathSync(repoDir), '.fmux', 'TEAM_BOARD.md');
  assert.equal(fs.existsSync(boardFile), true);
  assert.match(fs.readFileSync(boardFile, 'utf8'), /sim-lead/);

  // 3) Supervisor spawns Worker 1 (with real Git Worktree!) and Worker 2 via control API (`fmuxctl team spawn`)
  const w1Out = await h.router.api['team.spawn']({
    cwd: repoDir,
    name: 'sim-w1',
    agent: 'codex',
    role: '数据清洗',
    useWorktree: true,
    prompt: '清洗训练集异常帧',
  });
  assert.equal(w1Out.session.name, 'sim-w1');
  assert.ok(w1Out.worktree?.branch);
  assert.equal(w1Out.task.id, 'T-01');
  assert.equal(w1Out.task.status, 'in_progress');
  assert.match(createdCommands[1].command, /\[TEAM TASK T-01/);

  const w2Out = await h.router.api['team.spawn']({
    cwd: repoDir,
    name: 'sim-w2',
    agent: 'claude',
    role: '评测脚本',
  });
  assert.equal(w2Out.session.name, 'sim-w2');

  // 4) Supervisor assigns T-02 to Worker 2 via `fmuxctl team assign`
  const assignOut = await h.router.api['team.assign']({
    cwd: repoDir,
    workerRef: 'sim-w2',
    title: '写回归评测脚本',
    instruction: '实现 eval.py 并跑通 100 帧验证',
  });
  assert.equal(assignOut.ok, true);
  assert.equal(assignOut.task.id, 'T-02');
  const sentToW2 = h.tmux.sent.filter(([k]) => k === w2Out.session.key);
  assert.equal(sentToW2.length, 1);
  assert.match(sentToW2[0][1], /\[TEAM TASK T-02/);
  assert.match(sentToW2[0][1], /实现 eval\.py/);
  assert.match(sentToW2[0][1], /fmuxctl team report/);
  assert.doesNotMatch(sentToW2[0][1], /算力与效率策略/, 'standing policies belong in AGENTS.md, not repeated per task');

  // 4b) Worker sleeping on a background timer/command (`status === 'background'`) must NOT emit false TURN_END to Supervisor!
  const beforeBgSends = h.tmux.sent.filter(([k]) => k === leadKey).length;
  const w2Live = h.router.registry.sessions.get(w2Out.session.key);
  w2Live.status = 'background';
  h.router.registry.emit('turn_end', w2Live, { text: 'Waiting 4 minutes (task-249) for shard s00 to complete.' });
  await sleep(70);
  assert.equal(h.tmux.sent.filter(([k]) => k === leadKey).length, beforeBgSends, 'background-waiting worker turn_end must NOT wake Supervisor');
  assert.equal((await h.router.api['team.status']({ cwd: repoDir })).tasks.find((x) => x.id === 'T-02')?.status, 'in_progress');
  w2Live.status = 'idle';

  // 5) Event-driven wakeup with coalescing: W1 calls `team report`, W2 triggers `turn_end` within 35ms debounce!
  const beforeLeadSends = h.tmux.sent.filter(([k]) => k === leadKey).length;
  await h.router.api['team.report']({
    cwd: repoDir,
    workerRef: 'sim-w1',
    taskId: 'T-01',
    status: 'done',
    summary: '已清洗 1200 条轨迹，丢弃 14 条坏帧',
  });
  w2Live.lastText = 'eval.py 已完成，100 帧精度 98.4%';
  h.router.registry.emit('turn_end', w2Live, { text: w2Live.lastText });

  await sleep(90);
  const leadWakes = h.tmux.sent.filter(([k]) => k === leadKey).slice(beforeLeadSends);
  assert.equal(leadWakes.length, 1, 'burst of 2 worker completions should coalesce into 1 supervisor wakeup');
  assert.match(leadWakes[0][1], /2 条新动态/);
  assert.match(leadWakes[0][1], /sim-w1/);
  assert.match(leadWakes[0][1], /已清洗 1200 条轨迹/);
  assert.match(leadWakes[0][1], /sim-w2/);
  assert.match(leadWakes[0][1], /98\.4%/);
  assert.doesNotMatch(leadWakes[0][1], /请保持 Supervisor 职责/, 'standing Supervisor rules live in AGENTS.md, not repeated in every TEAM EVENT');

  // Check TEAM_BOARD.md automatically updated with both summaries
  const boardMd = fs.readFileSync(boardFile, 'utf8');
  assert.match(boardMd, /T-01/);
  assert.match(boardMd, /T-02/);
  assert.match(boardMd, /已清洗 1200 条轨迹/);

  // 6) Worker BLOCKED dialog wakes Supervisor with ⚠️ BLOCKED:
  // While sim-lead is still `working` on wakeup #1, queueMgr safely queues wakeup #2 (never interrupting mid-turn),
  // then auto-flushes it the moment sim-lead finishes its turn!
  const leadLive = h.router.registry.sessions.get(leadKey);
  const beforeBlockedSends = h.tmux.sent.filter(([k]) => k === leadKey).length;
  w2Live.status = 'blocked';
  w2Live.dialog = { question: 'Allow running pytest in /tmp?', options: ['Yes', 'No'] };
  h.router.registry.emit('blocked', w2Live);
  await sleep(80);
  // Queued while lead is busy, then flushed on lead turn_end:
  leadLive.status = 'idle';
  h.router.registry.emit('turn_end', leadLive, { text: '已审阅第一批结果' });
  await sleep(40);
  const blockedWakes = h.tmux.sent.filter(([k]) => k === leadKey).slice(beforeBlockedSends);
  assert.equal(blockedWakes.length, 1);
  assert.match(blockedWakes[0][1], /⚠️ BLOCKED/);
  assert.match(blockedWakes[0][1], /Allow running pytest/);
  w2Live.status = 'idle';
  w2Live.dialog = null;

  // 7) Human Takeover Protection: human sends direct message to sim-w1 -> locks humanTakeover -> blocks Supervisor auto-assign!
  const sendRes = await (await fetch(`${base}/api/session/${encodeURIComponent(w1Out.session.key)}/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: '先别删那 14 条坏帧，帮我另存成 bad.json' }),
  })).json();
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.humanTakeover, true);

  await assert.rejects(
    () => h.router.api['team.assign']({ cwd: repoDir, workerRef: 'sim-w1', instruction: '继续下一批清洗' }),
    /人类接管中/,
  );

  // Human clicks 交回主管 -> clears lock & notifies Supervisor -> Supervisor can assign again!
  leadLive.status = 'idle';
  h.router.registry.emit('turn_end', leadLive, { text: '已处理 blocked' });
  await sleep(20);
  const beforeHb = h.tmux.sent.filter(([k]) => k === leadKey).length;
  const hbRes = await (await fetch(`${base}/api/projects/${pid}/team/takeover`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionRef: w1Out.session.key, active: false, notifySupervisor: true }),
  })).json();
  assert.equal(hbRes.ok, true);
  await sleep(80);
  leadLive.status = 'idle';
  h.router.registry.emit('turn_end', leadLive, { text: 'ready' });
  await sleep(30);
  const hbWakes = h.tmux.sent.filter(([k]) => k === leadKey).slice(beforeHb);
  assert.equal(hbWakes.length, 1);
  assert.match(hbWakes[0][1], /HANDBACK/);

  const assignAfterHb = await h.router.api['team.assign']({
    cwd: repoDir,
    workerRef: 'sim-w1',
    title: '导出汇总统计',
    instruction: '生成 stats.json',
  });
  assert.equal(assignAfterHb.ok, true);

  // 8) Circuit Breaker (`maxAutoRounds: 2`) stops runaway rework & creates Escalation
  await fetch(`${base}/api/projects/${pid}/team/config`, {
    method: 'POST', headers, body: JSON.stringify({ maxAutoRounds: 2 }),
  });
  const t3 = assignAfterHb.task.id; // rounds = 1
  await h.router.api['team.assign']({ cwd: repoDir, workerRef: 'sim-w1', taskId: t3, instruction: '返工第 2 轮' }); // rounds = 2
  await assert.rejects(
    () => h.router.api['team.assign']({ cwd: repoDir, workerRef: 'sim-w1', taskId: t3, instruction: '返工第 3 轮应熔断' }),
    /防死循环熔断/,
  );

  // 9) Ask-user escalation & resolve
  const escOut = await h.router.api['team.ask_user']({ cwd: repoDir, taskId: t3, question: '请确认是否保留坏帧到 bad.json？' });
  assert.equal(escOut.ok, true);
  const teamSnap = await (await fetch(`${base}/api/projects/${pid}/team`, { headers })).json();
  assert.ok(teamSnap.team.escalations.some((e) => e.id === escOut.escalation.id));
  const resEsc = await (await fetch(`${base}/api/projects/${pid}/team/escalations/${escOut.escalation.id}/resolve`, {
    method: 'POST', headers,
  })).json();
  assert.equal(resEsc.ok, true);
  assert.equal(resEsc.team.escalations.some((e) => e.id === escOut.escalation.id), false);

  // 10) Emergency Pause switch blocks auto-dispatch and suppresses wakeups
  await h.router.api['team.config']({ cwd: repoDir, autoDispatch: false });
  await assert.rejects(
    () => h.router.api['team.assign']({ cwd: repoDir, workerRef: 'sim-w2', instruction: '暂停期间不应自动派发' }),
    /暂停自动调度/,
  );
  const beforePausedWake = h.tmux.sent.filter(([k]) => k === leadKey).length;
  await h.router.api['team.report']({ cwd: repoDir, workerRef: 'sim-w2', taskId: 'T-02', status: 'done', summary: '暂停中汇报' });
  await sleep(80);
  assert.equal(h.tmux.sent.filter(([k]) => k === leadKey).length, beforePausedWake);

  // 11) Long-session HANDOFF on Supervisor seamlessly promotes successor to Supervisor!
  const hoRes = await (await fetch(`${base}/api/session/${encodeURIComponent(leadKey)}/handoff`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'launch', brief: '主管交接测试', name: 'sim-lead-v2', agent: 'claude', projectId: pid }),
  })).json();
  assert.equal(hoRes.ok, true);
  assert.equal(hoRes.session.name, 'sim-lead-v2');
  assert.equal(hoRes.session.team.isSupervisor, true);

  // 12) Persistence across reload (`teams.json`)
  const reloadedProjects = createProjectStore(h.cfg.stateDir);
  const reloadedTeam = new TeamCoordinator({ router: h.router, projectStore: reloadedProjects, stateDir: h.cfg.stateDir });
  const reloadedSnap = reloadedTeam.snapshotProject(pid);
  assert.equal(reloadedSnap.supervisorName, 'sim-lead-v2');
  assert.equal(reloadedSnap.autoDispatch, false);
  assert.equal(reloadedSnap.tasks.length >= 3, true);
});

test('Ephemeral Lead-spawned workers auto-retire on done, auto-resume history on re-assign, and preserve user-created sessions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-life-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'life-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  // Pre-existing user-created session (spawnedBy='user' -> MUST always be preserved)
  const userSess = session({
    key: '%1',
    name: 'my-own-sess',
    tmuxSession: 'my-own-sess',
    kind: 'claude',
    cwd: repoDir,
    status: 'idle',
    conversationId: 'aaaa1111-2222-3333-4444-555566667777',
    transcript: path.join(tmp, 'aaaa1111-2222-3333-4444-555566667777.jsonl'),
  });
  fs.writeFileSync(userSess.transcript, '');

  const h = harness({ sessions: [userSess] });
  const createdCommands = [];
  let seqKey = 20;
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const kind = /^\s*codex\b/i.test(opts.command || '') ? 'codex' : /^\s*claude\b/i.test(opts.command || '') ? 'claude' : 'agy';
    const resumedMatch = opts.command.match(/-r\s+([0-9a-f-]{36})/i);
    const convId = resumedMatch ? resumedMatch[1] : `11111111-2222-3333-4444-${String(seqKey).padStart(12, '0')}`;
    const trFile = kind === 'agy'
      ? path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
      : path.join(tmp, `${convId}.jsonl`);
    fs.mkdirSync(path.dirname(trFile), { recursive: true });
    fs.writeFileSync(trFile, '');
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind,
      cwd: opts.cwd,
      status: 'idle',
      conversationId: convId,
      transcript: trFile,
      unitId: createdCommands.length + 1,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    h.tmux.killed.push(name);
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) {
        h.router.registry.sessions.delete(k);
      }
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'life-tok', quotaProbe: false, teamWakeupDebounceMs: 25, teamRetireGraceMs: 40, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer life-tok', 'Content-Type': 'application/json' };

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'LifeProj', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  // Spawn Supervisor
  const leadRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ spawn: true, name: 'life-lead', agent: 'agy', prompt: '并行执行' }),
  })).json();
  assert.equal(leadRes.ok, true);

  // 1) Assign a task to USER-CREATED session `my-own-sess`, finish it -> MUST NOT be auto-retired, explicit retire MUST fail!
  const userAssign = await h.router.api['team.assign']({
    cwd: repoDir, workerRef: 'my-own-sess', title: '用户会话任务', instruction: '完成验证',
  });
  assert.equal(userAssign.ok, true);
  await h.router.api['team.board.update']({ cwd: repoDir, taskId: userAssign.task.id, status: 'done', summary: '用户会话完工' });
  await sleep(100);
  assert.equal(h.router.registry.sessions.has('%1'), true, 'user-created session must stay alive after task completion');
  assert.equal(h.tmux.killed.includes('my-own-sess'), false);
  await assert.rejects(
    () => h.router.api['team.retire']({ cwd: repoDir, workerRef: 'my-own-sess' }),
    /由人类创建.*永久保留/,
  );

  // 2) Lead spawns a temporary worker (`tmp-qa`), completes T-02 with no follow-up -> auto-killed & saved to retiredMembers!
  const tmpSpawn = await h.router.api['team.spawn']({
    cwd: repoDir, name: 'tmp-qa', agent: 'agy', role: 'QA', prompt: '跑完回归单测',
  });
  assert.equal(tmpSpawn.session.name, 'tmp-qa');
  const savedConvId = tmpSpawn.session.conversationId;
  assert.ok(savedConvId);
  const tmpTaskId = tmpSpawn.task.id;

  await h.router.api['team.board.update']({ cwd: repoDir, taskId: tmpTaskId, status: 'done', summary: '回归单测全绿' });
  await sleep(110);

  assert.equal(h.tmux.killed.includes('tmp-qa'), true, 'Lead-spawned temp worker should be killed after done with no follow-up');
  assert.equal(h.router.registry.list().some((s) => s.name === 'tmp-qa'), false);
  const statusAfterRetire = await h.router.api['team.status']({ cwd: repoDir });
  assert.equal(statusAfterRetire.retiredMembers.length, 1);
  assert.equal(statusAfterRetire.retiredMembers[0].name, 'tmp-qa');
  assert.equal(statusAfterRetire.retiredMembers[0].conversationId, savedConvId);
  assert.equal(statusAfterRetire.retiredMembers[0].resumable, true);

  // 3) Later Lead needs `tmp-qa` again -> `team.assign` transparently RESUMES saved conversation history!
  const beforeCreates = createdCommands.length;
  const reAssign = await h.router.api['team.assign']({
    cwd: repoDir, workerRef: 'tmp-qa', title: '补充边界测试', instruction: '基于刚才的 QA 上下文补充边界用例',
  });
  assert.equal(reAssign.ok, true);
  assert.equal(reAssign.revived, true);
  assert.equal(reAssign.resumedHistory, true);
  assert.equal(createdCommands.length, beforeCreates + 1);
  assert.match(createdCommands.at(-1).command, new RegExp(`agy .* -r ${savedConvId}`));
  assert.match(createdCommands.at(-1).command, /补充边界用例/);
  assert.equal(h.router.registry.list().some((s) => s.name === 'tmp-qa'), true);
  const statusAfterRevive = await h.router.api['team.status']({ cwd: repoDir });
  assert.equal(statusAfterRevive.retiredMembers.length, 0);

  // 4) Explicit `team.retire` + `team.revive` round-trip works too
  const explicitRetire = await h.router.api['team.retire']({ cwd: repoDir, workerRef: 'tmp-qa', reason: '阶段性暂停' });
  assert.equal(explicitRetire.ok, true);
  assert.equal(explicitRetire.resumable, true);
  assert.equal(h.router.registry.list().some((s) => s.name === 'tmp-qa'), false);

  const explicitRevive = await h.router.api['team.revive']({ cwd: repoDir, workerRef: 'tmp-qa', prompt: '继续复核' });
  assert.equal(explicitRevive.ok, true);
  assert.equal(explicitRevive.resumedHistory, true);
  assert.equal(h.router.registry.list().some((s) => s.name === 'tmp-qa'), true);
});

test('All non-lead conversations default to medium effort (agy gemini-helium-medium / claude --effort medium) while Leads, Reviewers, and manual high/xhigh overrides remain protected', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-med-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'med-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  assert.equal(DEFAULT_LEADER_AGY_MODEL, 'gemini-4-neon-high');
  assert.equal(DEFAULT_LEADER_EFFORT, 'high');
  assert.equal(DEFAULT_WORKER_AGY_MODEL, 'gemini-helium-medium');
  assert.equal(DEFAULT_NON_LEAD_EFFORT, 'medium');
  assert.equal(isAgyAboveMedium({ kind: 'agy', model: 'Gemini 4 Neon · high', effort: 'high' }), true);
  assert.equal(isAgyAboveMedium({ kind: 'agy', model: 'Gemini 4 Neon · xhigh', effort: 'xhigh' }), true);
  assert.equal(isAgyAboveMedium({ kind: 'agy', model: 'Gemini 4 Neon · medium', effort: 'medium' }), false);
  assert.equal(isAgyAboveMedium({ kind: 'agy', model: 'Gemini 4 Neon · low', effort: 'low' }), false);
  assert.equal(isAgyBelowXhigh({ kind: 'agy', model: 'Gemini 4 Neon · high', effort: 'high' }), false);
  assert.equal(isAgyBelowXhigh({ kind: 'agy', model: 'Gemini 4 Neon · medium', effort: 'medium' }), true);
  assert.equal(isAgyBelowXhigh({ kind: 'agy', model: 'Gemini 4 Neon · xhigh', effort: 'xhigh' }), true);
  assert.equal(resolveAgyMediumTarget({ model: 'Gemini 4 Carbon · high' }).command, '/model gemini-4-carbon-medium');
  assert.equal(resolveAgyMediumTarget({ model: 'Gemini 4 Neon · xhigh' }).command, '/model gemini-4-neon-medium');
  assert.equal(resolveAgyMediumTarget({ model: 'gemini-helium-high' }).command, '/model gemini-helium-medium');
  assert.equal(resolveAgyMediumTarget({ model: 'gemini-helium-high' }).display, 'Gemini Helium · medium');
  assert.equal(resolveAgyMediumTarget({ model: 'Gemini Helium · high' }).command, '/model gemini-helium-medium');
  assert.equal(resolveAgyXhighTarget({ model: 'Gemini 4 Neon · xhigh' }).command, '/model gemini-4-neon-high');
  assert.equal(resolveAgyXhighTarget({ model: 'Gemini 4 Hydrogen · xhigh' }).command, '/model gemini-4-hydrogen-high');
  assert.equal(resolveAgyXhighTarget({ model: 'Gemini 4 Carbon · medium' }).command, '/model gemini-4-carbon-high');
  assert.equal(resolveAgyXhighTarget({ model: 'gemini-helium-high' }).command, '/model gemini-4-neon-high');
  assert.equal(resolveAgyXhighTarget({ model: 'Gemini Helium · medium' }).command, '/model gemini-4-neon-high');

  // Verify draft detection helper
  const emptyPromptScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Neon · xhigh',
  ].join('\n');
  const carbonHighScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Carbon · high',
  ].join('\n');
  const heliumHighScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini Helium · high',
  ].join('\n');
  const draftPromptScreen = [
    '────────────────────────────────────────',
    '> 正在输入草稿不要打断',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Neon · high',
  ].join('\n');
  assert.equal(hasAgyPromptDraft(emptyPromptScreen), false);
  assert.equal(hasAgyPromptDraft(draftPromptScreen), true);

  // Pre-existing idle high worker, working xhigh worker, draft-typing high worker, and standalone unassigned Carbon-high session
  const idleWorker = session({
    key: '%1',
    name: 'worker-idle',
    tmuxSession: 'worker-idle',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    model: 'Gemini 4 Neon · high',
    effort: 'high',
  });
  const busyWorker = session({
    key: '%2',
    name: 'worker-busy',
    tmuxSession: 'worker-busy',
    kind: 'agy',
    cwd: repoDir,
    status: 'working',
    model: 'Gemini 4 Neon · xhigh',
    effort: 'xhigh',
  });
  const draftWorker = session({
    key: '%3',
    name: 'worker-draft',
    tmuxSession: 'worker-draft',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    model: 'Gemini 4 Neon · high',
    effort: 'high',
  });
  const outsideSess = session({
    key: '%4',
    name: 'outside-agy',
    tmuxSession: 'outside-agy',
    kind: 'agy',
    cwd: tmp,
    status: 'idle',
    model: 'Gemini 4 Carbon · high',
    effort: 'high',
  });

  const h = harness({ sessions: [idleWorker, busyWorker, draftWorker, outsideSess] });
  const createdCommands = [];
  let seqKey = 30;
  h.router.tmux.capture = async (key) => {
    if (key === '%3') return draftPromptScreen;
    if (key === '%2') return 'esc to cancel           Gemini 4 Neon · xhigh';
    if (key === '%4') return carbonHighScreen;
    return emptyPromptScreen;
  };
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const isClaude = /^claude\b/.test(opts.command);
    const resumedMatch = opts.command.match(/-r\s+([0-9a-f-]{36})/i);
    const convId = resumedMatch ? resumedMatch[1] : `22222222-3333-4444-5555-${String(seqKey).padStart(12, '0')}`;
    const trFile = path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(trFile), { recursive: true });
    fs.writeFileSync(trFile, '');
    const isMed = /--model\s+'?gemini-helium-medium'?/.test(opts.command) || /--effort\s+'?medium'?/.test(opts.command);
    const isXhigh = /gemini-4-neon-xhigh|--effort\s+'?xhigh'?/.test(opts.command);
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: isClaude ? 'claude' : 'agy',
      cwd: opts.cwd,
      status: 'idle',
      conversationId: convId,
      transcript: trFile,
      model: isClaude ? '' : (isMed ? 'Gemini Helium · medium' : (isXhigh ? 'Gemini 4 Neon · xhigh' : 'Gemini 4 Neon · high')),
      effort: isMed ? 'medium' : (isClaude ? '' : (isXhigh ? 'xhigh' : 'high')),
      unitId: createdCommands.length + 10,
    });
    h.router.registry.sessions.set(next.key, next);
    // Simulate real registry emitting 'added' synchronously BEFORE router.api.new() returns!
    h.router.registry.emit('added', next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = {
    flags: '--dangerously-skip-permissions',
    command: 'agy {flags}',
    continue: 'agy {flags} -c',
    resume: 'agy {flags} -r {id}',
    promptFlag: '-i',
  };
  h.cfg.agents.claude = {
    flags: '--dangerously-skip-permissions',
    command: 'claude {flags}',
    continue: 'claude {flags} --continue',
    resume: 'claude {flags} --resume {id}',
  };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'neon-tok', quotaProbe: false, teamModelSyncDelayMs: -1, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer neon-tok', 'Content-Type': 'application/json' };

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'MedProj', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  const hasHeliumMedFlag = /--model\s+'?gemini-helium-medium'?/;
  const hasNeonHighFlag = /--model\s+'?gemini-4-neon-high'?/;
  const hasEffortMedFlag = /--effort\s+'?medium'?/;

  // 1) Spawn Supervisor (agy) -> explicitly launches with `--model gemini-4-neon-high` (never depends on ambient settings.json!)
  const leadRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ spawn: true, name: 'neon-lead', agent: 'agy', prompt: '规划并行任务' }),
  })).json();
  assert.equal(leadRes.ok, true);
  assert.match(createdCommands[0].command, hasNeonHighFlag, 'Supervisor MUST explicitly launch with gemini-4-neon-high');
  assert.doesNotMatch(createdCommands[0].command, hasHeliumMedFlag, 'Supervisor itself should NOT be forced to medium');

  // Allow non-blocking syncProjectWorkerModels to complete
  await sleep(40);
  // Pre-existing idle worker (`%1`, Neon high) MUST automatically switch to gemini-4-neon-medium (family preserved)!
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%1' && txt === '/model gemini-4-neon-medium'), true);
  assert.equal(idleWorker.effort, 'medium');
  // Working worker (`%2`), draft-typing worker (`%3`), and Supervisor MUST NOT be touched!
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%2' && txt.startsWith('/model ')), false);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%3' && txt.startsWith('/model ')), false);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === leadRes.session.key && txt.startsWith('/model ')), false);

  // 2) Full sync downgrades standalone unassigned non-lead session (`%4`, Carbon high) while preserving Carbon family!
  const syncedCount = await web.team.syncAllSupervisedWorkerModels();
  assert.equal(syncedCount, 1);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%4' && txt === '/model gemini-4-carbon-medium'), true);
  assert.equal(outsideSess.effort, 'medium');
  assert.equal(outsideSess.model, 'Gemini 4 Carbon · medium');
  // Supervisor STILL untouched!
  assert.equal(h.tmux.sent.some(([k, txt]) => k === leadRes.session.key && txt.startsWith('/model ')), false);

  // 3) Once busyWorker (`%2`) finishes its turn and becomes idle, it auto-switches to gemini-helium-medium!
  busyWorker.status = 'idle';
  h.router.tmux.capture = async (key) => (key === '%2' ? heliumHighScreen : (key === '%3' ? draftPromptScreen : emptyPromptScreen));
  h.router.registry.emit('turn_end', busyWorker, { text: 'done' });
  await sleep(40);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%2' && txt === '/model gemini-helium-medium'), true);
  assert.equal(busyWorker.model, 'Gemini Helium · medium');
  assert.equal(busyWorker.effort, 'medium');

  // 4) `team.spawn` agy & claude workers -> launched directly with medium effort
  const spawnedAgy = await h.router.api['team.spawn']({
    cwd: repoDir, name: 'med-w1', agent: 'agy', role: '实验', prompt: '跑实验',
  });
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);
  assert.equal(spawnedAgy.session.effort, 'medium');

  const spawnedClaude = await h.router.api['team.spawn']({
    cwd: repoDir, name: 'med-cl1', agent: 'claude', role: '分析', prompt: '分析代码',
  });
  assert.match(createdCommands.at(-1).command, hasEffortMedFlag);
  assert.equal(spawnedClaude.session.effort, 'medium');

  // 5) Retire + auto-revive via `team.assign` -> resumed with `--model gemini-helium-medium`
  await h.router.api['team.retire']({ cwd: repoDir, workerRef: 'med-w1', reason: 'done' });
  await h.router.api['team.assign']({ cwd: repoDir, workerRef: 'med-w1', instruction: '继续第二批' });
  assert.match(createdCommands.at(-1).command, /-r\s+[0-9a-f-]{36}/i);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  // 6) Project Hub & Global `POST /api/sessions` (INCLUDING standalone unassigned cwd & claude!) -> default medium
  const hubNew = await (await fetch(`${base}/api/projects/${pid}/session`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'hub-w', agent: 'agy', prompt: '测试' }),
  })).json();
  assert.equal(hubNew.ok, true);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  const standaloneAgy = await (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'solo-agy', agent: 'agy', cwd: tmp, prompt: '独立任务' }),
  })).json();
  assert.equal(standaloneAgy.name, 'solo-agy');
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  const standaloneClaude = await (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'solo-claude', agent: 'claude', cwd: tmp, prompt: '独立分析' }),
  })).json();
  assert.equal(standaloneClaude.name, 'solo-claude');
  assert.match(createdCommands.at(-1).command, hasEffortMedFlag);

  // 7) BTW fork (both from Lead AND from standalone session) -> launches with `--model gemini-helium-medium`
  const btwLeadRes = await (await fetch(`${base}/api/session/${encodeURIComponent(leadRes.session.key)}/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'fork', prompt: '顺便查个问题' }),
  })).json();
  assert.equal(btwLeadRes.ok, true);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  const btwSoloRes = await (await fetch(`${base}/api/session/${encodeURIComponent(outsideSess.key)}/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'fork', prompt: '独立会话分叉' }),
  })).json();
  assert.equal(btwSoloRes.ok, true);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  // 8) Handoff of worker OR standalone session -> `--model gemini-helium-medium`; handoff of Supervisor -> keeps default (NOT downgraded)
  const wHandoff = await (await fetch(`${base}/api/session/${encodeURIComponent(idleWorker.key)}/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'launch', brief: 'worker handoff', name: 'worker-v2', agent: 'agy', projectId: pid }),
  })).json();
  assert.equal(wHandoff.ok, true);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  const soloHandoff = await (await fetch(`${base}/api/session/${encodeURIComponent(outsideSess.key)}/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'launch', brief: 'solo handoff', name: 'outside-v2', agent: 'agy' }),
  })).json();
  assert.equal(soloHandoff.ok, true);
  assert.match(createdCommands.at(-1).command, hasHeliumMedFlag);

  const sHandoff = await (await fetch(`${base}/api/session/${encodeURIComponent(leadRes.session.key)}/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'launch', brief: 'lead handoff', name: 'neon-lead-v2', agent: 'agy', projectId: pid }),
  })).json();
  assert.equal(sHandoff.ok, true);
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag, 'Handed-off Supervisor MUST explicitly launch with gemini-4-neon-high');
  assert.doesNotMatch(createdCommands.at(-1).command, hasHeliumMedFlag);
  await sleep(40);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === sHandoff.session.key && txt.startsWith('/model ')), false, 'Handed-off Supervisor must not be downgraded during added race');

  // 9) Manual UI override to high or xhigh (`POST /api/session/:key/model`) is respected & persisted for BOTH team workers AND standalone sessions
  const manualWorkerRes = await (await fetch(`${base}/api/session/${encodeURIComponent(idleWorker.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-high' }),
  })).json();
  assert.equal(manualWorkerRes.ok, true);
  const manualSoloRes = await (await fetch(`${base}/api/session/${encodeURIComponent(outsideSess.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-xhigh' }),
  })).json();
  assert.equal(manualSoloRes.ok, true);

  const workerSendsBefore = h.tmux.sent.filter(([k]) => k === '%1').length;
  const soloSendsBefore = h.tmux.sent.filter(([k]) => k === '%4').length;
  h.router.registry.emit('status', idleWorker, 'working');
  h.router.registry.emit('turn_end', outsideSess, { text: 'finished' });
  await sleep(40);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, workerSendsBefore, 'manual high override on worker must not be reverted');
  assert.equal(h.tmux.sent.filter(([k]) => k === '%4').length, soloSendsBefore, 'manual xhigh override on standalone session must not be reverted');

  // Explicit high/xhigh passed at session creation time is also preserved against immediate auto-downgrade
  const explicitHighRes = await (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'solo-explicit-high', agent: 'agy', cwd: tmp, model: 'gemini-4-neon-xhigh', prompt: '重推理' }),
  })).json();
  await sleep(40);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === explicitHighRes.key && txt.startsWith('/model ')), false, 'explicit xhigh at creation time must not be immediately downgraded');

  // 10) Promoting an existing medium/xhigh session to Lead (`setSupervisor`) auto-aligns it to gemini-4-neon-high;
  //     manually lowering a Lead via /model is respected and persisted.
  const neonXhighScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Neon · xhigh',
  ].join('\n');
  idleWorker.model = 'Gemini 4 Neon · xhigh';
  idleWorker.effort = 'xhigh';
  idleWorker.status = 'idle';
  h.router.tmux.capture = async () => neonXhighScreen;
  web.team.modelDowngradeAt.delete(idleWorker.key);
  const promoRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: idleWorker.key, injectProtocol: false }),
  })).json();
  assert.equal(promoRes.ok, true);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%1' && txt === `/model ${DEFAULT_LEADER_AGY_MODEL}`), true, 'Promoting a non-high session to Lead must auto-align to gemini-4-neon-high');
  assert.equal(idleWorker.effort, 'high');

  // Manually lowering Lead to medium is respected across subsequent idle/turn_end checks
  const lowerLeadRes = await (await fetch(`${base}/api/session/${encodeURIComponent(idleWorker.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-medium' }),
  })).json();
  assert.equal(lowerLeadRes.ok, true);
  web.team.modelDowngradeAt.delete(idleWorker.key);
  const leadSendsBefore = h.tmux.sent.filter(([k]) => k === '%1').length;
  h.router.registry.emit('turn_end', idleWorker, { text: 'done' });
  await sleep(40);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, leadSendsBefore, 'manual lower override on Lead must not be fought');

  // Verify persistence across TeamCoordinator reload
  const reloaded = new TeamCoordinator({ router: h.router, projectStore: web.projects, stateDir: h.cfg.stateDir, modelSyncDelayMs: -1 });
  assert.equal(await reloaded.ensureWorkerAgyModelForSession(outsideSess), false, 'persisted manual override must survive restart');
  assert.equal(await reloaded.ensureSupervisorAgyModel(pid, idleWorker), false, 'persisted manual lower override on Lead must survive restart');

  // 11) Promoting the default Helium worker to Lead must align to Neon high, never Helium high.
  const heliumMedScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini Helium · medium',
  ].join('\n');
  h.router.tmux.capture = async () => heliumMedScreen;
  const heliumNewRes = await (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'helium-promote', agent: 'agy', cwd: repoDir, prompt: '待命' }),
  })).json();
  assert.equal(heliumNewRes.name, 'helium-promote');
  const heliumSess = h.router.registry.list().find((s) => s.name === 'helium-promote');
  assert.equal(heliumSess.model, 'Gemini Helium · medium');
  web.team.modelDowngradeAt.delete(heliumSess.key);
  const promoHeliumRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: heliumSess.key, injectProtocol: false }),
  })).json();
  assert.equal(promoHeliumRes.ok, true);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === heliumSess.key && txt === `/model ${DEFAULT_LEADER_AGY_MODEL}`), true, 'Promoting a Helium worker to Lead must align to gemini-4-neon-high');
  assert.equal(h.tmux.sent.some(([k, txt]) => k === heliumSess.key && txt === '/model gemini-helium-high'), false, 'Lead must never switch to gemini-helium-high');

  // 12) Helium-high alignment: promotion, stale-medium screen verification, and manualModelOverride protection.
  const readyScreens = new Map();
  h.router.tmux.capture = async (key) => readyScreens.get(key) || '';
  const addAgySession = (key, name, model, effort) => {
    const s = session({
      key, name, tmuxSession: name, kind: 'agy', cwd: repoDir, status: 'idle', model, effort,
    });
    h.router.registry.sessions.set(key, s);
    return s;
  };
  const promoteToLead = async (sessionRef) => {
    web.team.modelDowngradeAt.delete(sessionRef);
    return (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
      method: 'POST', headers, body: JSON.stringify({ sessionRef, injectProtocol: false }),
    })).json();
  };
  const modelSends = (key) => h.tmux.sent.filter(([k, txt]) => k === key && txt.startsWith('/model '));

  // (a) No manual override, cached Gemini Helium · high promoted to Lead -> /model gemini-4-neon-high.
  const highPromoSess = addAgySession('%901', 'helium-high-promote', 'Gemini Helium · high', 'high');
  readyScreens.set('%901', heliumHighScreen);
  const promoHighRes = await promoteToLead('%901');
  assert.equal(promoHighRes.ok, true);
  assert.deepEqual(modelSends('%901'), [['%901', `/model ${DEFAULT_LEADER_AGY_MODEL}`]], 'Helium · high Lead must align to Neon high');
  assert.equal(highPromoSess.model, 'Gemini 4 Neon · high');

  // (b1) Cached medium but screen actually shows Gemini Helium · high -> promotion must still align.
  const stalePromoSess = addAgySession('%902', 'helium-stale-promote', 'Gemini Helium · medium', 'medium');
  readyScreens.set('%902', heliumHighScreen);
  const promoStaleRes = await promoteToLead('%902');
  assert.equal(promoStaleRes.ok, true);
  assert.deepEqual(modelSends('%902'), [['%902', `/model ${DEFAULT_LEADER_AGY_MODEL}`]], 'stale-medium Helium-high Lead must align after screen verification');
  assert.equal(stalePromoSess.model, 'Gemini 4 Neon · high');

  // (b2) Lead cached as medium with actual screen Helium · high must align on project sync AND global sync.
  const staleSyncSess = addAgySession('%903', 'helium-stale-sync', 'Gemini Helium · medium', 'medium');
  readyScreens.set('%903', '');
  const promoStaleSyncRes = await promoteToLead('%903');
  assert.equal(promoStaleSyncRes.ok, true);
  await sleep(40);
  assert.equal(modelSends('%903').length, 0, 'unready screen must not trigger a model switch');
  readyScreens.set('%903', heliumHighScreen);
  web.team.modelDowngradeAt.delete('%903');
  await web.team.syncProjectWorkerModels(pid);
  assert.deepEqual(modelSends('%903'), [['%903', `/model ${DEFAULT_LEADER_AGY_MODEL}`]], 'project sync must align stale-medium Helium-high Lead');
  staleSyncSess.model = 'Gemini Helium · medium';
  staleSyncSess.effort = 'medium';
  web.team.modelDowngradeAt.delete('%903');
  await web.team.syncAllSupervisedWorkerModels();
  assert.equal(modelSends('%903').length, 2, 'global sync must align stale-medium Helium-high Lead again');
  assert.equal(modelSends('%903').at(-1)[1], `/model ${DEFAULT_LEADER_AGY_MODEL}`);

  // (c) Lead explicitly selects gemini-helium-high via POST /model -> real markManualModelOverride
  //     must persist protection so project/global sync do not switch it back to Neon high.
  const manualSess = addAgySession('%904', 'helium-manual-lead', 'Gemini Helium · high', 'high');
  readyScreens.set('%904', '');
  const promoManualRes = await promoteToLead('%904');
  assert.equal(promoManualRes.ok, true);
  await sleep(40);
  const manualMember = Object.values(web.team.getTeam(pid).members).find((m) => m.name === 'helium-manual-lead');
  assert.ok(manualMember, 'manual test lead member must exist');
  assert.equal(Boolean(manualMember.manualModelOverride), false, 'fresh Lead starts without manual override');
  const manualSelectRes = await (await fetch(`${base}/api/session/${encodeURIComponent(manualSess.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-helium-high' }),
  })).json();
  assert.equal(manualSelectRes.ok, true);
  assert.equal(manualMember.manualModelOverride, true, 'explicit Helium-high selection on Lead must set persisted member flag');
  assert.equal(web.team.manualModelOverrides.has(manualMember.id), true, 'manualModelOverrides set must contain Helium-high Lead');
  assert.ok(web.team.data.manualModelOverrides.includes(manualMember.id), 'manualModelOverrides must persist to coordinator data');
  readyScreens.set('%904', heliumHighScreen);
  web.team.modelDowngradeAt.delete('%904');
  const beforeManualSends = modelSends('%904').length;
  assert.equal(await web.team.ensureSupervisorAgyModel(pid, manualSess), false);
  await web.team.syncProjectWorkerModels(pid);
  await web.team.syncAllSupervisedWorkerModels();
  assert.equal(modelSends('%904').length, beforeManualSends, 'manually selected Helium-high Lead must not be switched by sync');
  // Selecting a non-Helium high model is the only case that clears the Lead protection.
  const neonSelectRes = await (await fetch(`${base}/api/session/${encodeURIComponent(manualSess.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-high' }),
  })).json();
  assert.equal(neonSelectRes.ok, true);
  assert.equal(manualMember.manualModelOverride, false, 'explicit Neon-high selection must clear Lead protection');
  assert.equal(web.team.manualModelOverrides.has(manualMember.id), false);
});

test('Project Board delivery graph derives cross-session handoffs, explicit deliverTo edges, and supervisor returns', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-graph-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'graph-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({ key: '%1', name: 'g-lead', tmuxSession: 'g-lead', kind: 'agy', cwd: repoDir, status: 'idle' });
  const wA = session({ key: '%2', name: 'worker-a', tmuxSession: 'worker-a', kind: 'agy', cwd: repoDir, status: 'working' });
  const wB = session({ key: '%3', name: 'worker-b', tmuxSession: 'worker-b', kind: 'agy', cwd: repoDir, status: 'idle' });
  const h = harness({ sessions: [lead, wA, wB] });
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'g-tok', quotaProbe: false, teamModelSyncDelayMs: -1, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer g-tok', 'Content-Type': 'application/json' };

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'GraphProj', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }),
  });

  // T-01 on worker-a (in_progress) feeds T-02 on worker-b via dependsOn -> handoff edge worker-a -> worker-b (state=active)
  const t1 = await (await fetch(`${base}/api/projects/${pid}/team/tasks`, {
    method: 'POST', headers, body: JSON.stringify({ title: '产出数据包', deliverable: 'DiffSim数据包', assignee: 'worker-a', status: 'in_progress' }),
  })).json();
  assert.equal(t1.ok, true);

  // T-02 on worker-b (todo) depends on T-01 and delivers explicitly to g-lead
  const t2 = await (await fetch(`${base}/api/projects/${pid}/team/tasks`, {
    method: 'POST', headers, body: JSON.stringify({ title: '合并成包验收', assignee: 'worker-b', dependsOn: ['T-01'], deliverTo: 'g-lead', status: 'todo' }),
  })).json();
  assert.equal(t2.ok, true);

  // T-03 on worker-b (done) with no explicit deliverTo -> implicit done edge worker-b -> g-lead
  const t3 = await (await fetch(`${base}/api/projects/${pid}/team/tasks`, {
    method: 'POST', headers, body: JSON.stringify({ title: '编写校验脚本', assignee: 'worker-b', status: 'done' }),
  })).json();
  assert.equal(t3.ok, true);

  const snap = t3.team;
  assert.ok(snap.graph);
  assert.equal(snap.graph.nodes.length, 3);
  const handoffEdge = snap.graph.edges.find((e) => e.taskId === 'T-01');
  assert.ok(handoffEdge, 'T-01 should have a handoff edge to worker-b');
  assert.equal(handoffEdge.fromName, 'worker-a');
  assert.equal(handoffEdge.toName, 'worker-b');
  assert.equal(handoffEdge.downstreamTaskId, 'T-02');
  assert.equal(handoffEdge.state, 'active');
  assert.equal(handoffEdge.open, true);
  assert.equal(handoffEdge.label, 'DiffSim数据包');

  const leadEdge = snap.graph.edges.find((e) => e.taskId === 'T-02');
  assert.ok(leadEdge);
  assert.equal(leadEdge.fromName, 'worker-b');
  assert.equal(leadEdge.toName, 'g-lead');
  assert.equal(leadEdge.state, 'pending');
  assert.equal(leadEdge.open, true);

  const doneEdge = snap.graph.edges.find((e) => e.taskId === 'T-03');
  assert.ok(doneEdge);
  assert.equal(doneEdge.toName, 'g-lead');
  assert.equal(doneEdge.state, 'done');
  assert.equal(doneEdge.open, false);

  const task2 = snap.tasks.find((x) => x.id === 'T-02');
  assert.equal(task2.depStates.length, 1);
  assert.equal(task2.depStates[0].id, 'T-01');
  assert.equal(task2.depStates[0].status, 'in_progress');
  assert.equal(task2.deliverTargets[0].name, 'g-lead');
});

test('Team 2.0 end-to-end: Dual-Leader Council (5-round cap, hard gate, verdict fallback), hard dependsOn auto-unblock, artifact injection, peer ask, ledger, and zero-token watchdog', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-v2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'v2-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({ key: '%1', name: 'v2-lead', tmuxSession: 'v2-lead', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const wA = session({ key: '%2', name: 'w-alpha', tmuxSession: 'w-alpha', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const wB = session({ key: '%3', name: 'w-beta', tmuxSession: 'w-beta', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const wC = session({ key: '%4', name: 'w-gamma', tmuxSession: 'w-gamma', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const h = harness({ sessions: [lead, wA, wB, wC] });
  const createdCommands = [];
  let seqKey = 50;
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const isCodex = /^\s*codex\b/.test(opts.command || '');
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: isCodex ? 'codex' : 'agy',
      cwd: opts.cwd,
      status: 'idle',
      model: isCodex
        ? 'gpt-6.3-astra'
        : (opts.command.includes('hydrogen-xhigh') ? 'Gemini 4 Hydrogen · xhigh' : 'Gemini 4 Carbon · high'),
      effort: isCodex ? 'high' : (opts.command.includes('hydrogen-xhigh') ? 'xhigh' : 'high'),
      unitId: createdCommands.length + 10,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    h.tmux.killed.push(name);
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = {
    enabled: true, host: '127.0.0.1', port: 0, token: 'v2-tok', quotaProbe: false,
    teamWakeupDebounceMs: 25, teamRetireGraceMs: 40, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1, queueVerifyMs: 5000,
  };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer v2-tok', 'Content-Type': 'application/json' };

  // Verify new Council & Ledger UI hooks exist
  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer v2-tok' } })).text();
  assert.match(html, /id="projTeamCouncilPane"/);
  assert.match(html, /id="projCouncilModelSel"/);
  assert.match(html, /id="projTeamLedgerPane"/);

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'V2Proj', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }),
  });

  // 1) Add Ledger fact & dead_end -> syncs .fmux/LEDGER.md
  const l1 = await h.router.api['team.ledger.add']({ cwd: repoDir, kind: 'fact', text: 'RealGT 共 34 物体', source: 'audit.md' });
  assert.equal(l1.ok, true);
  await h.router.api['team.ledger.add']({ cwd: repoDir, kind: 'dead_end', text: '直接微调单目 RGB 无法收敛', source: 'exp01' });
  const ledgerFile = path.join(fs.realpathSync(repoDir), '.fmux', 'LEDGER.md');
  assert.equal(fs.existsSync(ledgerFile), true);
  assert.match(fs.readFileSync(ledgerFile, 'utf8'), /RealGT 共 34 物体/);
  assert.match(fs.readFileSync(ledgerFile, 'utf8'), /直接微调单目 RGB 无法收敛/);

  // 2) Create T-01 and downstream dependent T-02
  await h.router.api['team.board.add']({ cwd: repoDir, title: '构建训练数据包', deliverable: 'npz数据包', assignee: 'w-alpha' });
  await h.router.api['team.board.add']({ cwd: repoDir, title: '打包回归验收', assignee: 'w-beta', dependsOn: ['T-01'] });

  // 3) Open Dual-Leader Council C-01 gating T-01 (default reviewer is Codex GPT-6.3-Astra · high)
  const c1 = await h.router.api['team.council.open']({
    cwd: repoDir, topic: '数据包结构与验证方案评审', brief: '生成 6 条样本 npz 并跑零依赖校验', taskIds: ['T-01'],
  });
  assert.equal(c1.ok, true);
  assert.equal(c1.council.id, 'C-01');
  assert.equal(c1.council.reviewerModel, 'codex:gpt-6.3-astra');
  assert.equal(c1.reviewers.length, 1, 'default codex reviewer must be single primary (no duplicate parallel codex)');
  assert.match(createdCommands.at(-1).command, /^\s*codex\b/);
  assert.match(createdCommands.at(-1).command, /--model\s+'?gpt-6\.3-astra'?/);
  assert.match(createdCommands.at(-1).command, /model_reasoning_effort="high"/);
  assert.match(createdCommands.at(-1).command, /DUAL_LEADER_REVIEWER_PROTOCOL/);
  assert.match(createdCommands.at(-1).command, /RealGT 共 34 物体/);

  // Active council marks BOTH Lead and Reviewer with `discussing` badge (non-participating workers stay null)
  const stDuring = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer v2-tok' } })).json();
  const leadSt = stDuring.sessions.find((x) => x.key === '%1');
  const revSt = stDuring.sessions.find((x) => x.key === c1.reviewer.key);
  const workerSt = stDuring.sessions.find((x) => x.key === '%2');
  assert.equal(leadSt?.team?.discussing?.id, 'C-01');
  assert.equal(leadSt?.team?.discussing?.role, 'lead');
  assert.equal(revSt?.team?.discussing?.id, 'C-01');
  assert.equal(revSt?.team?.discussing?.role, 'reviewer');
  assert.equal(workerSt?.team?.discussing ?? null, null);
  const graphLeadNode = c1.team.graph.nodes.find((n) => n.isSupervisor);
  assert.equal(graphLeadNode?.discussing?.id, 'C-01');

  // Hard Gate blocks assigning T-01 while C-01 is open!
  await assert.rejects(
    () => h.router.api['team.assign']({ cwd: repoDir, workerRef: 'w-alpha', taskId: 'T-01', instruction: '开始构建' }),
    /双 Leader 商议 C-01.*尚未通过/,
  );

  // Round 1: Reviewer requests REVISE -> routed to Lead
  const beforeLeadRevise = h.tmux.sent.filter(([k]) => k === '%1').length;
  const v1 = await h.router.api['team.council.verdict']({ cwd: repoDir, councilId: 'C-01', verdict: 'revise', summary: 'P0: 缺少坐标系单测校验' });
  assert.equal(v1.council.waitingOn, 'lead');
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, beforeLeadRevise + 1);
  assert.match(h.tmux.sent.filter(([k]) => k === '%1').at(-1)[1], /REVISE/);

  // Lead responds -> Round 2 delivered to Reviewer
  const revKey = c1.reviewer.key;
  const beforeRevR2 = h.tmux.sent.filter(([k]) => k === revKey).length;
  const r2 = await h.router.api['team.council.respond']({ cwd: repoDir, councilId: 'C-01', response: '已补充坐标系单测与误差阈值 <1e-3' });
  assert.equal(r2.council.round, 2);
  assert.equal(r2.council.waitingOn, 'reviewer');
  assert.equal(h.tmux.sent.filter(([k]) => k === revKey).length, beforeRevR2 + 1);

  // Round 2: Reviewer replies in plain text with `[VERDICT: APPROVE]` -> fallback parser approves, unlocks T-01, retires Reviewer!
  const revSess = h.router.registry.sessions.get(revKey);
  revSess.status = 'idle';
  h.router.registry.emit('turn_end', revSess, { text: '[VERDICT: APPROVE]\n坐标系单测已补齐，同意放行执行。' });
  await sleep(120);
  const snapAfterApprove = await h.router.api['team.status']({ cwd: repoDir });
  const c1After = snapAfterApprove.councils.find((c) => c.id === 'C-01');
  assert.equal(c1After.status, 'approved');
  assert.equal(h.tmux.killed.includes(c1.reviewer.name), true, 'ephemeral council reviewer should auto-retire after approval');
  const stAfter = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer v2-tok' } })).json();
  assert.equal(stAfter.sessions.find((x) => x.key === '%1')?.team?.discussing ?? null, null, 'discussing badge must clear once council closes');

  // 4) Hard dependency gate blocks T-02 while T-01 is not done!
  await assert.rejects(
    () => h.router.api['team.assign']({ cwd: repoDir, workerRef: 'w-beta', taskId: 'T-02', instruction: '提前打包' }),
    /未完成前置依赖.*T-01/,
  );

  // Assign T-01 (now unlocked!), complete with artifact + evidence -> auto-unblocks T-02 and injects artifact into T-02!
  const a1 = await h.router.api['team.assign']({ cwd: repoDir, workerRef: 'w-alpha', taskId: 'T-01', instruction: '生成数据包' });
  assert.equal(a1.ok, true);
  const rep1 = await h.router.api['team.report']({
    cwd: repoDir, workerRef: 'w-alpha', taskId: 'T-01', status: 'done',
    artifacts: ['/tmp/bench/pack.npz'], evidence: 'verify.py 6/6 PASS', summary: '6条样本全部达标',
  });
  assert.deepEqual(rep1.unblocked, ['T-02']);

  const a2 = await h.router.api['team.assign']({ cwd: repoDir, workerRef: 'w-beta', taskId: 'T-02', instruction: '打包验收' });
  assert.equal(a2.ok, true);
  const wBetaSends = h.tmux.sent.filter(([k]) => k === '%3');
  assert.match(wBetaSends.at(-1)[1], /上游前置交付物/);
  assert.match(wBetaSends.at(-1)[1], /\/tmp\/bench\/pack\.npz/);
  assert.match(wBetaSends.at(-1)[1], /verify\.py 6\/6 PASS/);

  // 5) Council max-round cap escalation (maxRounds=2) + Reviewer xhigh exemption + Human override approve
  const c2 = await h.router.api['team.council.open']({
    cwd: repoDir, topic: '多卡蒸馏超参争论', brief: '方案A', gateProject: true, model: 'gemini-4-hydrogen-xhigh', maxRounds: 2,
  });
  const rev2Sess = h.router.registry.sessions.get(c2.reviewer.key);
  const downgraded = await web.team.ensureWorkerAgyModel(pid, rev2Sess);
  assert.equal(downgraded, false, 'Council Reviewer with xhigh must NOT be auto-downgraded to medium');
  // Even if managed-registry rotates a Reviewer's logical session key after restart, matching by name/tmuxSession still protects it
  const rotatedRev = { ...rev2Sess, key: 'session:rotated-rev-id', logicalId: 'session:rotated-rev-id' };
  assert.equal(await web.team.ensureWorkerAgyModelForSession(rotatedRev), false, 'Reviewer with rotated logicalId must still be protected by name');

  await h.router.api['team.council.verdict']({ cwd: repoDir, councilId: 'C-02', verdict: 'revise', summary: '轮次1异议' });
  await h.router.api['team.council.respond']({ cwd: repoDir, councilId: 'C-02', response: '轮次2回应' });
  const vFinal = await h.router.api['team.council.verdict']({ cwd: repoDir, councilId: 'C-02', verdict: 'revise', summary: '轮次2仍未一致' });
  assert.equal(vFinal.council.status, 'escalated');
  assert.equal(vFinal.escalated, true);

  // Human approves C-02 via REST API
  const decRes = await (await fetch(`${base}/api/projects/${pid}/team/council/C-02/decide`, {
    method: 'POST', headers, body: JSON.stringify({ decision: 'approve', note: '按方案A先跑一版' }),
  })).json();
  assert.equal(decRes.ok, true);
  assert.equal(decRes.council.status, 'approved');

  // 6) Peer-to-peer mailbox (`team.ask`): safe queueing while busy/cooldown + immediate delivery to idle peer
  const peerQueued = await h.router.api['team.ask']({ cwd: repoDir, fromRef: 'w-alpha', toRef: 'w-beta', taskId: 'T-02', question: 'pack.npz 需要包含时间戳字段吗？' });
  assert.equal(peerQueued.ok, true);
  assert.equal(peerQueued.delivery.queued, true, 'peer ask must queue safely when target was just dispatched');

  const beforeGammaPeer = h.tmux.sent.filter(([k]) => k === '%4').length;
  const peerDirect = await h.router.api['team.ask']({ cwd: repoDir, fromRef: 'w-beta', toRef: 'w-gamma', taskId: 'T-02', question: 'pack.npz 的维度顺序是 (N, 7) 吗？' });
  assert.equal(peerDirect.ok, true);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%4').length, beforeGammaPeer + 1);
  assert.match(h.tmux.sent.filter(([k]) => k === '%4').at(-1)[1], /TEAM PEER QUESTION/);

  // 7) Deterministic zero-token Stall Watchdog detects stalled in_progress worker & deduplicates
  const t2Obj = web.team.getTeam(pid).tasks.find((x) => x.id === 'T-02');
  t2Obj.updatedAt = Date.now() - 400000;
  wB.status = 'idle';
  wB.statusSince = Date.now() - 400000;
  const wMember = web.team.getTeam(pid).members[Object.keys(web.team.getTeam(pid).members).find((k) => web.team.getTeam(pid).members[k].name === 'w-beta')];
  if (wMember) wMember.lastDispatchedAt = Date.now() - 400000;
  const alerts1 = await web.team.runWatchdog({ stallIdleMs: 60000 });
  assert.equal(alerts1.some((a) => a.kind === 'stall_worker' && a.taskId === 'T-02'), true);
  const alerts2 = await web.team.runWatchdog({ stallIdleMs: 60000 });
  assert.equal(alerts2.length, 0, 'Watchdog must cooldown-deduplicate repeated identical stall alerts');
});

test('Team 2.0 adversarial guards: verdict parser, state machine races, xhigh added-event race, dependsOn cycles, cross-project askPeer, watchdog isolation, rename & ledger cleanup', async (t) => {
  // 1) Adversarial parseVerdictFromText cases (quoted inline mention vs standalone line, Chinese headers)
  assert.equal(
    parseVerdictFromText('目前还不能给 `[VERDICT: APPROVE]`，请先补齐对照实验。\n\n[VERDICT: REVISE]'),
    'revise',
    'inline quoted [VERDICT: APPROVE] must never override standalone [VERDICT: REVISE]',
  );
  assert.equal(parseVerdictFromText('目前不能给 `[VERDICT: APPROVE]`，仍需审查。'), '');
  assert.equal(parseVerdictFromText('结论：通过'), 'approve');
  assert.equal(parseVerdictFromText('**裁决**：驳回修改\n缺少单测'), 'revise');
  assert.equal(parseVerdictFromText('结论: 升级人类，需拍板'), 'escalate');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-adv-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dirA = path.join(tmp, 'proj-a');
  const dirB = path.join(tmp, 'proj-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const leadA = session({ key: '%1', name: 'lead-a', tmuxSession: 'lead-a', kind: 'agy', cwd: dirA, status: 'idle', statusSince: Date.now() - 600000 });
  const wA = session({ key: '%2', name: 'wa-1', tmuxSession: 'wa-1', kind: 'agy', cwd: dirA, status: 'idle', statusSince: Date.now() - 600000 });
  const shA = session({ key: '%3', name: 'sh-a', tmuxSession: 'sh-a', kind: 'shell', cwd: dirA, status: 'shell', statusSince: Date.now() - 600000 });
  const leadB = session({ key: '%4', name: 'lead-b', tmuxSession: 'lead-b', kind: 'agy', cwd: dirB, status: 'idle', statusSince: Date.now() - 600000 });
  const wB = session({ key: '%5', name: 'wb-1', tmuxSession: 'wb-1', kind: 'agy', cwd: dirB, status: 'idle', statusSince: Date.now() - 600000 });

  const h = harness({ sessions: [leadA, wA, shA, leadB, wB] });
  let seqKey = 70;
  h.router.tmux.newSession = async (opts) => {
    const key = `%${++seqKey}`;
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: 'agy',
      cwd: opts.cwd,
      status: 'idle',
      model: 'Gemini 4 Hydrogen · xhigh',
      effort: 'xhigh',
      unitId: seqKey,
    });
    h.router.registry.sessions.set(next.key, next);
    // Simulate real registry emitting 'added' synchronously BEFORE router.api.new() returns!
    h.router.registry.emit('added', next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = {
    enabled: true, host: '127.0.0.1', port: 0, token: 'adv-tok', quotaProbe: false,
    teamWakeupDebounceMs: 20, teamRetireGraceMs: 40, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1, queueVerifyMs: 5000,
  };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer adv-tok', 'Content-Type': 'application/json' };

  const pA = (await (await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: '灵巧手', rootCwd: dirA }) })).json()).project.id;
  const pB = (await (await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: '手部融合', rootCwd: dirB }) })).json()).project.id;
  await fetch(`${base}/api/projects/${pA}/team/supervisor`, { method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }) });
  await fetch(`${base}/api/projects/${pB}/team/supervisor`, { method: 'POST', headers, body: JSON.stringify({ sessionRef: '%4', injectProtocol: false }) });

  // 2) openCouncil 'added' race with xhigh Reviewer MUST NOT downgrade Reviewer; Chinese project names must not collide
  const cA = await h.router.api['team.council.open']({ project: pA, topic: '方案A', brief: '详情', model: 'gemini-4-hydrogen-xhigh' });
  const cB = await h.router.api['team.council.open']({ project: pB, topic: '方案B', brief: '详情', model: 'gemini-4-hydrogen-xhigh' });
  await sleep(30);
  assert.notEqual(cA.reviewer.name, cB.reviewer.name, 'Chinese-named projects must generate distinct Reviewer session names');
  assert.equal(h.tmux.sent.some(([k, txt]) => k === cA.reviewer.key && /\/model gemini-4-.*-medium|\/effort medium/.test(txt)), false, 'xhigh Reviewer must never be downgraded during added-event race');

  // 3) Out-of-order respond & duplicate verdict & stale Round-1 turn_end guards
  await assert.rejects(
    () => h.router.api['team.council.respond']({ project: pA, councilId: 'C-01', response: '抢跑回应' }),
    /正在等待 Reviewer/,
  );
  await h.router.api['team.council.verdict']({ project: pA, councilId: 'C-01', verdict: 'revise', summary: 'R1 意见' });
  await assert.rejects(
    () => h.router.api['team.council.verdict']({ project: pA, councilId: 'C-01', verdict: 'approve', summary: '重复裁决' }),
    /等待主 Leader|重复提交/,
  );
  const r1Start = Date.now() - 5000;
  await h.router.api['team.council.respond']({ project: pA, councilId: 'C-01', response: 'R2 修订' });
  // Stale Round-1 turn_end arriving after Round-2 respond must NOT submit Round-2 verdict!
  h.router.registry.emit('turn_end', cA.reviewer, { text: '[VERDICT: APPROVE]\n旧轮输出', startedAt: r1Start });
  await sleep(40);
  const cAAfterStale = (await h.router.api['team.status']({ project: pA })).councils.find((x) => x.id === 'C-01');
  assert.equal(cAAfterStale.status, 'open', 'stale Round-1 turn_end must NOT approve Round-2');

  // Rename active Reviewer -> council reviewerName/reviewerId updates cleanly
  web.team.renameSession(cA.reviewer.name, 'rev-renamed');
  cA.reviewer.name = 'rev-renamed';
  cA.reviewer.tmuxSession = 'rev-renamed';
  const cARenamed = (await h.router.api['team.status']({ project: pA })).councils.find((x) => x.id === 'C-01');
  assert.equal(cARenamed.reviewerName, 'rev-renamed');

  // Approve C-01 via decide -> re-deciding must reject with 409
  await h.router.api['team.council.decide']({ project: pA, councilId: 'C-01', decision: 'approve', note: '通过' });
  await assert.rejects(
    () => h.router.api['team.council.decide']({ project: pA, councilId: 'C-01', decision: 'reject', note: '反悔' }),
    /终态|不可重复拍板/,
  );
  await h.router.api['team.council.decide']({ project: pB, councilId: 'C-01', decision: 'approve', note: '通过' });

  // 4) dependsOn self-dep / cycle rejection & deleteTask cleanup
  await h.router.api['team.board.add']({ project: pA, title: '任务1', assignee: 'wa-1' });
  await h.router.api['team.board.add']({ project: pA, title: '任务2', assignee: 'wa-1', dependsOn: ['T-01'] });
  await assert.rejects(
    () => h.router.api['team.board.update']({ project: pA, taskId: 'T-01', dependsOn: ['T-01'] }),
    /不能依赖自身/,
  );
  await assert.rejects(
    () => h.router.api['team.board.update']({ project: pA, taskId: 'T-01', dependsOn: ['T-02'] }),
    /存在循环/,
  );
  await h.router.api['team.board.delete']({ project: pA, taskId: 'T-01' });
  const t2AfterDel = (await h.router.api['team.status']({ project: pA })).tasks.find((x) => x.id === 'T-02');
  assert.deepEqual(t2AfterDel.dependsOn, [], 'deleting upstream task must remove dangling dependsOn reference');

  // 5) askPeer security: rejects shell target, cross-project target, and self-ask
  await assert.rejects(
    () => h.router.api['team.ask']({ project: pA, fromRef: 'wa-1', toRef: 'sh-a', question: 'echo pwn' }),
    /原生 Shell/,
  );
  await assert.rejects(
    () => h.router.api['team.ask']({ project: pA, fromRef: 'wa-1', toRef: 'wb-1', question: '跨项目探测' }),
    /不属于当前项目/,
  );
  await assert.rejects(
    () => h.router.api['team.ask']({ project: pA, fromRef: 'wa-1', toRef: 'wa-1', question: '自问' }),
    /不能向自己/,
  );

  // 6) Watchdog cross-project isolation + shell-Reviewer treated as offline (no bash injection)
  await h.router.api['team.board.add']({ project: pB, title: 'B任务1', assignee: 'wb-1' });
  const tA = web.team.getTeam(pA).tasks.find((x) => x.id === 'T-02');
  const tB = web.team.getTeam(pB).tasks.find((x) => x.id === 'T-01');
  tA.id = 'T-01'; // intentionally match IDs across projects A & B
  tA.status = 'in_progress'; tA.updatedAt = Date.now() - 400000;
  tB.status = 'in_progress'; tB.updatedAt = Date.now() - 400000;
  const cShell = await h.router.api['team.council.open']({ project: pB, topic: '壳退化测试', brief: 'test' });
  cShell.reviewer.kind = 'shell';
  cShell.reviewer.status = 'shell';
  web.team.getTeam(pB).councils.find((c) => c.id === cShell.council.id).updatedAt = Date.now() - 400000;
  const beforeShellSend = h.tmux.sent.filter(([k]) => k === cShell.reviewer.key).length;
  const wdAlerts = await web.team.runWatchdog({ stallIdleMs: 60000 });
  assert.equal(wdAlerts.filter((a) => a.kind === 'stall_worker' && a.taskId === 'T-01').length, 2, 'Watchdog must alert BOTH projects with T-01 independently');
  assert.equal(wdAlerts.some((a) => a.projectId === pB && a.kind === 'stall_council' && a.target === 'supervisor'), true, 'Shell-crashed Reviewer must alert Supervisor as offline');
  assert.equal(h.tmux.sent.filter(([k]) => k === cShell.reviewer.key).length, beforeShellSend, 'Watchdog must NEVER inject text into a shell-crashed Reviewer');

  // 7) Ledger removal cleans up .fmux/LEDGER.md when empty
  const addedLed = await h.router.api['team.ledger.add']({ project: pA, kind: 'fact', text: '临时事实' });
  const ledPath = path.join(fs.realpathSync(dirA), '.fmux', 'LEDGER.md');
  assert.equal(fs.existsSync(ledPath), true);
  await h.router.api['team.ledger.rm']({ project: pA, entryId: addedLed.entry.id });
  assert.equal(fs.existsSync(ledPath), false, 'removing last ledger entry must clean up stale .fmux/LEDGER.md');
});

test('Council button & Commit/PR auto-trigger lifecycle: normal chat stays unblocked, ◎ COUNCIL button runs Plan+Acceptance, and commit/PR messages auto-trigger Council', async (t) => {
  // 1) Trigger classifier precision (button, commit/PR, normal, false-positive exclusions)
  assert.equal(isCommitOrPrRequest('帮我 commit 这次修改'), true);
  assert.equal(isCommitOrPrRequest('把改动提交代码并提个 PR'), true);
  assert.equal(isCommitOrPrRequest('create a pull request for this branch'), true);
  assert.equal(isCommitOrPrRequest('合并pr到main'), true);
  assert.equal(isCommitOrPrRequest('修一下 PRTS 风格和 prompt 排版'), false, 'PRTS/prompt must NOT false-match PR');
  assert.equal(isCommitOrPrRequest('[no-council] commit 一下'), false);
  assert.equal(isSubstantiveProposition('好的'), false);
  assert.equal(isSubstantiveProposition('/status'), false);
  assert.equal(shouldTriggerAutoCouncil('帮我改一下渲染布局', { mode: 'commit_pr', explicitCouncil: false }).trigger, false);
  assert.equal(shouldTriggerAutoCouncil('帮我改一下渲染布局', { mode: 'commit_pr', explicitCouncil: true }).reason, 'button');
  assert.equal(shouldTriggerAutoCouncil('提交改动并开 PR', { mode: 'commit_pr', explicitCouncil: false }).reason, 'commit_pr');
  assert.equal(shouldTriggerAutoCouncil('帮我改一下渲染布局', { mode: 'all', explicitCouncil: false }).reason, 'auto');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-autocouncil-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'auto-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({ key: '%1', name: 'auto-lead', tmuxSession: 'auto-lead', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const worker = session({ key: '%2', name: 'auto-w1', tmuxSession: 'auto-w1', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 600000 });
  const h = harness({ sessions: [lead, worker] });
  const createdCommands = [];
  let seqKey = 90;
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const isCodex = /^\s*codex\b/.test(opts.command || '');
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: isCodex ? 'codex' : 'agy',
      cwd: opts.cwd,
      status: 'idle',
      model: isCodex ? 'gpt-6.3-astra' : 'Gemini 4 Carbon · high',
      effort: 'high',
      unitId: seqKey,
    });
    h.router.registry.sessions.set(next.key, next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = {
    enabled: true, host: '127.0.0.1', port: 0, token: 'auto-tok', quotaProbe: false,
    teamWakeupDebounceMs: 20, teamRetireGraceMs: 40, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1, queueVerifyMs: 5000,
  };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer auto-tok', 'Content-Type': 'application/json' };

  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer auto-tok' } })).text();
  assert.match(html, /id="councilSendBtn"/);
  assert.match(html, /id="projCouncilModeSel"/);

  const pid = (await (await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'AutoProj', rootCwd: repoDir }) })).json()).project.id;
  await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }),
  });

  // 2) Normal substantive prompt WITHOUT pressing ◎ COUNCIL stays completely unblocked!
  const normalRes = await (await fetch(`${base}/api/session/${encodeURIComponent('%1')}/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '把日志时间戳改成毫秒级并顺手测一下' }),
  })).json();
  assert.equal(normalRes.proposition, undefined, 'normal prompt without Council button must NOT trigger Council');
  assert.equal((await h.router.api['team.status']({ project: pid })).activeProposition, null);

  // 3) Pressing ◎ COUNCIL button (`council: true`) engages PLANNING gate & two-phase Council!
  const propText = '实现接触力引导奖励函数，并在 4 卡上跑对比消融给出量化指标';
  const sendRes = await (await fetch(`${base}/api/session/${encodeURIComponent('%1')}/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: propText, council: true, immediate: true }),
  })).json();
  assert.equal(sendRes.proposition?.id, 'P-01');
  assert.equal(sendRes.proposition?.triggerReason, 'button');
  assert.equal(sendRes.proposition?.stage, 'planning');
  assert.match(h.tmux.sent.filter(([k]) => k === '%1').at(-1)[1], /AUTO_COUNCIL_GATE/);

  // Hard Plan Gate blocks assigning/spawning worker before Plan Council passes!
  await assert.rejects(
    () => h.router.api['team.assign']({ project: pid, workerRef: 'auto-w1', title: '抢跑实现', instruction: '直接写代码' }),
    /命题 P-01 尚未完成实现方案双 Leader 评审/,
  );

  // 4) Lead finishes drafting implementation plan EVEN WHILE an unrelated BG-TASK (e.g. GPU monitor / team wait) is running!
  //    First verify a short "waiting on background task" stub does NOT prematurely open Council.
  lead.status = 'background';
  lead.footerTaskCount = 1;
  h.router.registry.emit('turn_end', lead, {
    text: '已启动后台监控脚本，等待后台任务完成后再汇报。',
    startedAt: Date.now() + 5,
  });
  await sleep(40);
  assert.equal((await h.router.api['team.status']({ project: pid })).councils.length, 0, 'short background-wait stub must not prematurely open Plan Council');

  //    Then a substantive plan reply MUST auto-open Phase 1 Plan Council despite status=background & footerTaskCount=1!
  h.router.registry.emit('turn_end', lead, {
    text: '实现方案：1. 在 reward.py 中新增 contact_force_term 权重 0.35；2. 4 卡并行跑 baseline vs contact_force 两个 seed；3. 验收指标为成功率 >= 85% 且单测全过。',
    startedAt: Date.now() + 10,
  });
  await sleep(80);
  lead.status = 'idle';
  lead.footerTaskCount = 0;
  const snapPlan = await h.router.api['team.status']({ project: pid });
  assert.equal(snapPlan.activeProposition.stage, 'plan_council');
  assert.equal(snapPlan.councils.length, 1);
  assert.equal(snapPlan.councils[0].phase, 'plan');
  assert.equal(snapPlan.councils[0].id, 'C-01');
  assert.match(createdCommands.at(-1).command, /phase="plan"/);

  // Both Lead and Plan Reviewer report DISCUSSING with phase='plan'
  const stPlan = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer auto-tok' } })).json();
  assert.equal(stPlan.sessions.find((x) => x.key === '%1')?.team?.discussing?.phase, 'plan');
  assert.equal(stPlan.sessions.find((x) => x.key === snapPlan.councils[0].reviewerKey)?.team?.discussing?.phase, 'plan');

  // 5) Plan Reviewer approves -> stage transitions to 'executing', hard gate unlocks, Lead dispatches T-01
  await h.router.api['team.council.verdict']({ project: pid, councilId: 'C-01', verdict: 'approve', summary: '实验设计与验收指标清晰，同意放行。' });
  const snapExec = await h.router.api['team.status']({ project: pid });
  assert.equal(snapExec.activeProposition.stage, 'executing');

  const assignRes = await h.router.api['team.assign']({ project: pid, workerRef: 'auto-w1', title: '实现接触力奖励并跑消融', instruction: '按审定方案实施' });
  assert.equal(assignRes.ok, true);
  assert.deepEqual((await h.router.api['team.status']({ project: pid })).activeProposition.taskIds, ['T-01']);

  // 6) Worker completes T-01 with artifact + evidence -> Phase 2 Acceptance Council opens AUTOMATICALLY!
  const repRes = await h.router.api['team.report']({
    project: pid, workerRef: 'auto-w1', taskId: 'T-01', status: 'done',
    artifacts: ['/tmp/s0/ablation_report.json'], evidence: 'success_rate=89.2% (baseline 78.4%), pytest 14/14 PASS', summary: '接触力引导奖励与 4 卡对比消融全部完成',
  });
  assert.equal(repRes.acceptanceCouncilOpened, true);
  const snapAccept = await h.router.api['team.status']({ project: pid });
  assert.equal(snapAccept.activeProposition.stage, 'accept_council');
  assert.equal(snapAccept.councils.length, 2);
  const acceptC = snapAccept.councils.find((c) => c.id === 'C-02');
  assert.equal(acceptC?.phase, 'accept');
  // Plan -> Acceptance reuses the live Plan Reviewer (delivered via tmux.sent rather than cold-spawning)
  const acceptDelivered = h.tmux.sent.find(([k, txt]) => k === acceptC.reviewerKey && /phase="accept"/.test(txt));
  assert.ok(acceptDelivered, 'Acceptance Council prompt must be delivered to reused Reviewer');
  assert.match(acceptDelivered[1], /ablation_report\.json/);
  assert.match(acceptDelivered[1], /89\.2%/);

  // While Acceptance Reviewer is auditing (waitingOn='reviewer'), dispatch is gated; once Reviewer returns REVISE (waitingOn='lead'), rework dispatch is ALLOWED!
  await assert.rejects(
    () => h.router.api['team.assign']({ project: pid, workerRef: 'auto-w1', title: '中途改文件', instruction: '改一下' }),
    /双 Leader 商议 C-02/,
  );
  await h.router.api['team.council.verdict']({ project: pid, councilId: 'C-02', verdict: 'revise', summary: 'P1: 补充种子2方差统计' });
  const reworkAssign = await h.router.api['team.assign']({ project: pid, workerRef: 'auto-w1', title: '补跑种子2方差', instruction: '补齐方差统计' });
  assert.equal(reworkAssign.ok, true, 'Acceptance Council REVISE must allow Lead to dispatch rework Workers');

  // Long-running rework tasks (e.g. 6-9h multi-GPU waves) must protect open Acceptance Council from stale-council expiration!
  assert.equal(web.team.sweepStaleCouncils({ now: Date.now() + 8 * 60 * 60 * 1000 }), 0, 'Acceptance Council waiting on active rework tasks must NOT be auto-expired');
  assert.equal((await h.router.api['team.status']({ project: pid })).councils.find((c) => c.id === 'C-02')?.status, 'open');

  // Lead responds R2 -> Acceptance Reviewer approves -> Proposition transitions to 'accepted' and DISCUSSING clears!
  await h.router.api['team.council.respond']({ project: pid, councilId: 'C-02', response: '已补齐 3-seed 方差统计 (89.2% ± 1.1%)' });
  await h.router.api['team.council.verdict']({ project: pid, councilId: 'C-02', verdict: 'approve', summary: '全部命题要求与验证证据均已核验达标，验收通过。' });
  const snapFinal = await h.router.api['team.status']({ project: pid });
  assert.equal(snapFinal.activeProposition.stage, 'accepted');
  const stFinal = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer auto-tok' } })).json();
  assert.equal(stFinal.sessions.find((x) => x.key === '%1')?.team?.discussing ?? null, null);

  // 7) Commit / PR message WITHOUT pressing ◎ COUNCIL button automatically triggers Council!
  await fetch(`${base}/api/session/${encodeURIComponent('%1')}/queue`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'clear', all: true }),
  });
  const prRes = await (await fetch(`${base}/api/session/${encodeURIComponent('%1')}/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '帮我把上面的改动 git commit 并提个 PR', immediate: true }),
  })).json();
  assert.equal(prRes.proposition?.id, 'P-02');
  assert.equal(prRes.proposition?.triggerReason, 'commit_pr');
  assert.equal(prRes.proposition?.stage, 'planning');
  assert.match(h.tmux.sent.filter(([k]) => k === '%1').at(-1)[1], /Commit \/ PR/);

  h.router.registry.emit('turn_end', lead, {
    text: '拟提交 reward.py 与 test_reward.py 共 2 个文件，单测 14/14 PASS，无脏文件，计划创建 feat/contact-reward PR。',
    startedAt: Date.now() + 20,
  });
  await sleep(80);
  const snapPr = await h.router.api['team.status']({ project: pid });
  assert.equal(snapPr.activeProposition.stage, 'plan_council');
  const cPr = snapPr.councils.find((c) => c.id === 'C-03');
  assert.match(cPr?.topic || '', /\[Commit\/PR 评审\]/);

  // 8) Out-of-band `team.wait` delivers worker events silently with ZERO tmux injection to Supervisor!
  await h.router.api['team.council.decide']({ project: pid, councilId: 'C-03', decision: 'approve', note: '通过' });
  const beforeOobLead = h.tmux.sent.filter(([k]) => k === '%1').length;
  const waitPromise = h.router.api['team.wait']({ project: pid, timeoutMs: 5000 });
  await h.router.api['team.report']({ project: pid, workerRef: 'auto-w1', taskId: 'T-01', status: 'review', summary: '带外静默通知测试' });
  const waitOut = await waitPromise;
  assert.equal(waitOut.ok, true);
  assert.equal(waitOut.outOfBand, true);
  assert.equal(waitOut.events.length, 1);
  assert.ok(waitOut.lastSeq >= 1);
  assert.ok(waitOut.snapshot?.board, 'team.wait must return compact board snapshot to save Lead turns');
  assert.match(waitOut.events[0].summary, /带外静默通知测试/);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, beforeOobLead, 'out-of-band team.wait must inject ZERO tmux text into Supervisor');

  // 9) `since` replay catches events missed between consecutive `team.wait` calls without losing them!
  const prevSeq = waitOut.lastSeq;
  await h.router.api['team.report']({ project: pid, workerRef: 'auto-w1', taskId: 'T-01', status: 'review', summary: '重连期间补发动态' });
  const replayOut = await h.router.api['team.wait']({ project: pid, timeoutMs: 2000, since: prevSeq });
  assert.equal(replayOut.ok, true);
  assert.ok(replayOut.events.some((e) => /重连期间补发动态/.test(e.summary)));
});

test('Adversarial review regressions: turn.texts trigger, paneId lookup, commit/PR false positives, deferred busy queue, offline reviewer recovery, and SESSION_NAME_RE', async (t) => {
  const { isCommitOrPrRequest } = await import('../src/team-council.mjs');
  const { SESSION_NAME_RE } = await import('../src/tmux.mjs');

  // 1) SESSION_NAME_RE rejects leading dashes (prevents `fmuxctl team spawn --help` creating `--help`!)
  assert.equal(SESSION_NAME_RE.test('--help'), false);
  assert.equal(SESSION_NAME_RE.test('-h'), false);
  assert.equal(SESSION_NAME_RE.test('s0-worker_1'), true);

  // 2) Commit/PR intent detection avoids ML/job/read-only/negated false positives while catching real commit/PR requests
  assert.equal(isCommitOrPrRequest('帮我提交一个共绩训练任务'), false);
  assert.equal(isCommitOrPrRequest('不要 commit，先跑完测试再说'), false);
  assert.equal(isCommitOrPrRequest('查一下最近 5 个 commit 的 diff'), false);
  assert.equal(isCommitOrPrRequest('帮我画一下 PR 曲线和 PR-AUC'), false);
  assert.equal(isCommitOrPrRequest('review commits c0a850f..623427b'), false);
  assert.equal(isCommitOrPrRequest('帮我把改动 git commit 并提个 PR'), true);
  assert.equal(isCommitOrPrRequest('请提交代码到 github'), true);
  assert.equal(isCommitOrPrRequest('create a PR for this fix'), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-review-reg-'));
  const repoDir = path.join(dir, 'reg-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const lead = session({
    key: 'session:lead-uuid-1', logicalId: 'session:lead-uuid-1', paneId: '%71',
    name: 'reg-lead', tmuxSession: 'reg-lead', kind: 'agy', status: 'idle', cwd: repoDir, lastText: '',
  });
  const worker = session({
    key: 'session:worker-uuid-2', logicalId: 'session:worker-uuid-2', paneId: '%72',
    name: 'reg-w1', tmuxSession: 'reg-w1', kind: 'agy', status: 'idle', cwd: repoDir, lastText: '',
  });
  const h = harness({ sessions: [lead, worker] });
  let nextPane = 73;
  h.router.tmux.newSession = async (opts) => {
    const num = nextPane++;
    const key = `session:rev-uuid-${num}`;
    const sess = session({ key, logicalId: key, paneId: `%${num}`, name: opts.name, tmuxSession: opts.name, kind: 'agy', status: 'idle', cwd: opts.cwd || repoDir, lastText: '' });
    h.router.registry.sessions.set(key, sess);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(dir, 'state');
  h.cfg.web = {
    enabled: true, host: '127.0.0.1', port: 0, token: 'reg-tok', quotaProbe: false,
    teamWakeupDebounceMs: 15, teamRetireGraceMs: 40, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1, queueVerifyMs: 5000,
  };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer reg-tok', 'Content-Type': 'application/json' };

  const createdProj = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'reg-proj', rootCwd: repoDir }),
  })).json();
  const pid = createdProj.project.id;
  await h.router.api['team.supervisor']({ project: pid, sessionRef: 'reg-lead', injectProtocol: false });

  // 3) ManagedRegistry paneId (`%72`) resolves real worker name (`reg-w1`, NOT `@%72`) in `team.report`!
  await h.router.api['team.assign']({ project: pid, workerRef: 'reg-w1', title: '测试 paneId 映射', instruction: '跑完汇报' });
  const rep = await h.router.api['team.report']({ project: pid, workerRef: '%72', status: 'review', summary: '已通过 paneId 汇报' });
  assert.equal(rep.ok, true);
  const stAfterRep = await h.router.api['team.status']({ project: pid });
  assert.equal(stAfterRep.feed.at(-1).from, 'reg-w1', 'TMUX_PANE (%72) must resolve to real worker name reg-w1');

  // 4) Sending ◎ COUNCIL message to a BUSY Lead queues cleanly without premature planning lock or XML leak!
  lead.status = 'working';
  const busySend = await (await fetch(`${base}/api/session/${encodeURIComponent(lead.key)}/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '重构推理引擎并补单测', council: true }),
  })).json();
  assert.equal(busySend.queued, true);
  assert.equal(busySend.item.text, '重构推理引擎并补单测', 'queued item text must remain clean without raw XML');
  assert.equal(busySend.item.council, true);
  assert.equal((await h.router.api['team.status']({ project: pid })).activeProposition, null, 'queued council item must NOT prematurely lock the active turn');
  // Cancelling queued item leaves zero orphaned lock:
  await fetch(`${base}/api/session/${encodeURIComponent(lead.key)}/queue`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'remove', id: busySend.item.id }),
  });
  assert.equal((await h.router.api['team.status']({ project: pid })).activeProposition, null);

  // 5) Realistic Registry `turn_end` with `{ texts: [...] }` (NO `.text`!) opens Plan Council AND captures Reviewer fallback verdict!
  lead.status = 'idle';
  await fetch(`${base}/api/session/${encodeURIComponent(lead.key)}/queue`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'clear', all: true }),
  });
  const liveSend = await (await fetch(`${base}/api/session/${encodeURIComponent(lead.key)}/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '重构推理引擎并补单测', council: true, immediate: true }),
  })).json();
  assert.equal(liveSend.proposition?.stage, 'planning');

  lead.status = 'idle';
  h.router.registry.emit('turn_end', lead, {
    texts: ['第一部分：拆解模块边界。', '第二部分：补齐 20 个单测并验证端到端性能。'],
    startedAt: Date.now() + 20,
  });
  await sleep(120);
  const stPlan = await h.router.api['team.status']({ project: pid });
  assert.equal(stPlan.activeProposition.stage, 'plan_council', 'turn.texts (without .text) must auto-open Phase 1 Plan Council');
  const revId = stPlan.councils[0].reviewerId;
  const revSess = h.router.registry.sessions.get(revId);
  assert.ok(revSess);

  // 6) Offline Reviewer recovery: if Reviewer crashes while waitingOn === 'reviewer', `respond` relaunches on SAME round (no 409!)
  h.router.registry.sessions.delete(revId);
  const relaunchRes = await h.router.api['team.council.respond']({ project: pid, councilId: 'C-01', response: '重新拉起复核' });
  assert.equal(relaunchRes.ok, true);
  assert.equal(relaunchRes.relaunchedReviewer, true);
  assert.equal(relaunchRes.council.round, 1, 'offline reviewer recovery must preserve the current round');

  // 7) Fallback Reviewer `[VERDICT: APPROVE]` via realistic `{ texts: [...] }` (no `.text`) approves the council!
  const newRev = h.router.registry.sessions.get(relaunchRes.council.reviewerId);
  h.router.registry.emit('turn_end', newRev, {
    texts: ['方案边界清晰，风险可控。\n[VERDICT: APPROVE]'],
    startedAt: Date.now() + 30,
  });
  await sleep(60);
  const stApproved = await h.router.api['team.status']({ project: pid });
  assert.equal(stApproved.activeProposition.stage, 'executing', 'Reviewer fallback verdict via turn.texts must approve Plan Council');
});

test('Token efficiency optimizations: empty-turn guard, taskId report fallback, watchdog rework silence & repeat cap, single-phase commit_pr, cold-cache fresh revive, and PROJECT.md head+tail slice & rolling milestones', async (t) => {
  const { buildProjectInjectPrompt, pruneHandoffMilestones } = await import('../src/web/projects.mjs');
  const { evaluateTeamStalls } = await import('../src/team-ledger.mjs');

  // 1) PROJECT.md preserves BOTH head (goals/map) and tail (latest milestones), omitting middle bloat
  const goalHead = `# Project Goal\nNORTH_STAR_GOAL_MARKER\n${'a'.repeat(1000)}`;
  const middleBloat = `${'m'.repeat(3000)}\nOLD_MIDDLE_BLOAT_MARKER\n${'n'.repeat(4500)}`;
  const freshTail = 'LATEST_MILESTONE_999';
  const injected = buildProjectInjectPrompt({ project: { name: 'P' }, contextText: `${goalHead}\n${middleBloat}\n${freshTail}`, userPrompt: 'go' });
  assert.ok(injected.includes('NORTH_STAR_GOAL_MARKER'), 'PROJECT.md injection must preserve top goals/map');
  assert.ok(injected.includes(freshTail), 'PROJECT.md injection must preserve latest tail milestones');
  assert.equal(injected.includes('OLD_MIDDLE_BLOAT_MARKER'), false, 'middle bloat must be omitted');
  assert.ok(injected.includes('建议控制在 8KB 以内'), 'oversized PROJECT.md (>8KB) should include gentle compression hint');

  // 1b) Rolling Handoff milestone window keeps latest N while preserving top sections untouched
  let rolling = '# P\n\n## Goal\nKeep me intact\n\n## Milestones\n';
  for (let i = 1; i <= 7; i++) {
    rolling += `\n### [2026-12-03 10:0${i}] Handoff: \`s-v${i}\` → \`s-v${i + 1}\`\n\nSummary ${i}\n`;
  }
  const pruned = pruneHandoffMilestones(rolling, 5);
  assert.ok(pruned.includes('Keep me intact'), 'top Goal section must stay untouched');
  assert.equal(pruned.includes('Summary 1'), false);
  assert.equal(pruned.includes('Summary 2'), false);
  assert.ok(pruned.includes('Summary 3') && pruned.includes('Summary 7'), 'latest 5 handoff milestones must be retained');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-token-opt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({ key: '%1', name: 'opt-lead', tmuxSession: 'opt-lead', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 900000 });
  const w1 = session({ key: '%2', name: 'opt-w1', tmuxSession: 'opt-w1', kind: 'agy', cwd: repoDir, status: 'idle', statusSince: Date.now() - 900000 });
  const h = harness({ sessions: [lead, w1] });
  let seq = 50;
  const spawnedCmds = [];
  h.router.tmux.newSession = async (opts) => {
    spawnedCmds.push(opts.command);
    const key = `%${++seq}`;
    const next = session({ key, name: opts.name, tmuxSession: opts.name, kind: 'agy', cwd: opts.cwd, status: 'idle', statusSince: Date.now() - 900000 });
    h.router.registry.sessions.set(key, next);
  };
  h.router.tmux.killSession = async (name, { key } = {}) => {
    for (const [k, s] of [...h.router.registry.sessions]) {
      if ((key && k === key) || s.tmuxSession === name) h.router.registry.sessions.delete(k);
    }
  };
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', continue: 'agy {flags} -c', resume: 'agy {flags} -r {id}', promptFlag: '-i' };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'opt-tok', quotaProbe: false, teamWakeupDebounceMs: 20, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer opt-tok', 'Content-Type': 'application/json' };
  const pid = (await (await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'OptProj', rootCwd: repoDir }) })).json()).project.id;
  await fetch(`${base}/api/projects/${pid}/team/supervisor`, { method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }) });

  // 2) Empty turn_end (no text, no tools) must NOT flip task to review or wake Lead
  await h.router.api['team.assign']({ project: pid, workerRef: 'opt-w1', title: '长任务', instruction: '开始执行' });
  const leadSendsBeforeEmpty = h.tmux.sent.filter(([k]) => k === '%1').length;
  w1.lastText = '';
  h.router.registry.emit('turn_end', w1, { texts: [], tools: [] });
  await sleep(40);
  const stAfterEmpty = await h.router.api['team.status']({ project: pid });
  assert.equal(stAfterEmpty.tasks[0].status, 'in_progress', 'empty turn_end must not prematurely flip task to review');
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, leadSendsBeforeEmpty, 'empty turn_end must not wake Lead');

  // 3) reportProgress without workerRef resolves worker via task.assigneeId and prevents duplicate turn_end wakeup
  const repRes = await h.router.api['team.report']({ project: pid, workerRef: '', taskId: 'T-01', status: 'in_progress', summary: '阶段进度汇报' });
  assert.equal(repRes.ok, true);
  const stAfterRep = await h.router.api['team.status']({ project: pid });
  assert.equal(stAfterRep.feed.at(-1).from, 'opt-w1', 'reportProgress without workerRef must resolve assignee name');
  await sleep(40);
  const leadSendsAfterReport = h.tmux.sent.filter(([k]) => k === '%1').length;
  h.router.registry.emit('turn_end', w1, { texts: ['阶段进度汇报'] });
  await sleep(40);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, leadSendsAfterReport, 'recent report via taskId fallback must suppress duplicate turn_end wakeup');

  // 4) Watchdog stays silent on waitingOn=lead while rework worker is busy, respects autoDispatch=false for reviewer, and caps repeats at 2
  const fakeTeam = {
    supervisorId: '%1',
    autoDispatch: true,
    members: { '%1': { name: 'opt-lead' }, '%2': { name: 'opt-w1' } },
    tasks: [{ id: 'T-01', status: 'in_progress', assigneeId: '%2', assigneeName: 'opt-w1', updatedAt: Date.now() - 900000 }],
    councils: [{ id: 'C-01', phase: 'accept', status: 'open', waitingOn: 'lead', round: 1, maxRounds: 5, topic: '验收', updatedAt: Date.now() - 900000 }],
  };
  const busyW1 = { ...w1, status: 'working' };
  const alertsWhileRework = evaluateTeamStalls({ team: fakeTeam, liveSessions: [lead, busyW1], resolveIdentity: (s) => s.key, now: Date.now(), stallIdleMs: 60000 });
  assert.equal(alertsWhileRework.length, 0, 'Watchdog must NOT nag Lead while rework worker is actively working');

  const pausedTeam = {
    supervisorId: '%1',
    autoDispatch: false,
    members: { '%1': { name: 'opt-lead' }, '%9': { name: 'rev-1', isReviewer: true } },
    tasks: [],
    councils: [{ id: 'C-02', phase: 'plan', status: 'open', waitingOn: 'reviewer', reviewerId: '%9', reviewerName: 'rev-1', round: 1, maxRounds: 5, topic: '评审', updatedAt: Date.now() - 900000 }],
  };
  const revIdle = session({ key: '%9', name: 'rev-1', kind: 'agy', status: 'idle', statusSince: Date.now() - 900000 });
  const alertsWhenPaused = evaluateTeamStalls({ team: pausedTeam, liveSessions: [lead, revIdle], resolveIdentity: (s) => s.key, now: Date.now(), stallIdleMs: 60000 });
  assert.equal(alertsWhenPaused.length, 0, 'Watchdog must NOT wake Reviewer when autoDispatch is paused');

  // Watchdog repeat cap (max 2 alerts per signature)
  const t0 = Date.now();
  const teamObj = web.team.getTeam(pid);
  teamObj.tasks[0].updatedAt = t0 - 900000;
  for (const m of Object.values(teamObj.members || {})) {
    if (m.lastDispatchedAt) m.lastDispatchedAt = t0 - 900000;
  }
  w1.status = 'idle';
  w1.statusSince = t0 - 900000;
  const e1 = await web.team.runWatchdog({ now: t0, stallIdleMs: 60000 });
  const e2 = await web.team.runWatchdog({ now: t0 + 11 * 60000, stallIdleMs: 60000 });
  const e3 = await web.team.runWatchdog({ now: t0 + 22 * 60000, stallIdleMs: 60000 });
  assert.equal(e1.length >= 1 && e2.length >= 1, true);
  assert.equal(e3.length, 0, 'Watchdog must stop repeating after MAX_WATCHDOG_REPEATS (2)');

  // 5) commit_pr proposition completes in 1 single phase (NO second cold-cache Acceptance Council!)
  teamObj.activeProposition = { id: 'P-99', prompt: 'git commit 提交', triggerReason: 'commit_pr', stage: 'executing', planCouncilId: 'C-01', acceptCouncilId: '', taskIds: ['T-01'], startedAt: t0 - 10000 };
  teamObj.tasks[0].status = 'done';
  const openedAccept = await web.team.maybeTriggerAcceptanceCouncil(pid, { supervisorSummary: '已完成提交并全部通过', fromSupervisorTurnEnd: true });
  assert.equal(openedAccept, false, 'commit_pr must NOT open a redundant Phase 2 Acceptance Council');
  assert.equal(teamObj.activeProposition.stage, 'accepted');

  // 6) Cold-cache revive skips `-r <uuid>` when retired >= 30m ago and transcript >= 500 KB
  const bigTr = path.join(tmp, 'big-transcript.jsonl');
  fs.writeFileSync(bigTr, 'x'.repeat(520 * 1024));
  teamObj.members['retired-big'] = {
    id: 'retired-big',
    name: 'old-heavy-worker',
    role: 'Worker',
    spawnedBy: 'supervisor',
    agent: 'agy',
    cwd: repoDir,
    conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    transcriptPath: bigTr,
    retired: true,
    retiredAt: Date.now() - 45 * 60 * 1000,
    lastSummary: '上次完成第一阶段',
  };
  const revOut = await web.team.reviveWorker(pid, 'old-heavy-worker', { prompt: '执行新任务', force: true });
  assert.equal(revOut.resumedHistory, false, 'stale >500KB transcript retired >=30m ago must start fresh instead of cold-cache replay');
  assert.doesNotMatch(spawnedCmds.at(-1), /-r\s+aaaaaaaa-/);

  // 7) ask-user escalations resolve paneId sender and auto-clear on human reply or subsequent Supervisor turn_end
  const esc1 = await h.router.api['team.ask_user']({ project: pid, from: '%1', question: '是否采用方案 A？' });
  assert.equal(esc1.escalation.from, 'opt-lead', 'paneId %1 must resolve to Lead name');
  assert.equal((await h.router.api['team.status']({ project: pid })).escalations.length, 1);
  web.team.onHumanMessage(lead, '同意方案 A，直接推进');
  assert.equal((await h.router.api['team.status']({ project: pid })).escalations.length, 0, 'human reply to Lead must auto-resolve non-council escalation');

  const esc2 = await h.router.api['team.ask_user']({ project: pid, from: 'opt-lead', question: '请确认终端操作' });
  assert.equal((await h.router.api['team.status']({ project: pid })).escalations.length, 1);
  web.team.onSupervisorTurnEnd(pid, teamObj, lead, { startedAt: esc2.escalation.ts + 5000, texts: ['已收到确认继续执行'] });
  assert.equal((await h.router.api['team.status']({ project: pid })).escalations.length, 0, 'subsequent Supervisor turn_end must auto-clear stale non-council escalation');
});

test('Parallel Codex Astra + Gemini Carbon dual-reviewer Council, Plan->Accept Reviewer reuse, Auto-Handoff & Static ETag/304', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-astra-handoff-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const leadTr = path.join(tmp, 'lead-huge.jsonl');
  // Create a 66-turn agy transcript so computeSessionHealth() marks pressure === 'high' via real turn count
  const turnLines = [];
  for (let i = 0; i < 66; i++) {
    turnLines.push(JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\nstep ${i}\n</USER_REQUEST>` }));
    turnLines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: `done ${i}` }));
  }
  fs.writeFileSync(leadTr, turnLines.join('\n') + '\n');

  const lead = session({
    key: '%1',
    name: 'astra-lead',
    tmuxSession: 'astra-lead',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    transcript: leadTr,
    model: 'Gemini 4 Neon · xhigh',
    effort: 'xhigh',
  });
  const h = harness({ sessions: [lead] });
  const spawned = [];
  let seqKey = 40;
  h.router.tmux.newSession = async (opts) => {
    spawned.push({ name: opts.name, command: opts.command || '', cwd: opts.cwd });
    const key = `%${++seqKey}`;
    const isCodex = /\bcodex\b/.test(opts.command || '');
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: isCodex ? 'codex' : 'agy',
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
  h.cfg.agents.agy = {
    flags: '--dangerously-skip-permissions',
    command: 'agy {flags}',
    continue: 'agy {flags} -c',
    resume: 'agy {flags} -r {id}',
    promptFlag: '-i',
  };
  h.cfg.agents.codex = {
    flags: '--dangerously-bypass-approvals-and-sandbox',
    command: 'codex {flags}',
    continue: 'codex {flags} resume --last',
    resume: 'codex {flags} resume {id}',
    promptFlag: null,
  };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: 'astra-tok',
    quotaProbe: false,
    teamWakeupDebounceMs: 20,
    teamRetireGraceMs: 60000,
    teamModelSyncDelayMs: -1,
    teamWatchdogIntervalMs: -1,
    queueVerifyMs: 5000,
    codexReviewer: true,
    autoHandoff: true,
    autoHandoffDelayMs: 25,
    autoHandoffDeepSeek: false,
    autoHandoffInteractive: false,
  };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer astra-tok', 'Content-Type': 'application/json' };

  const pid = (await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'AstraProj', rootCwd: repoDir }),
  })).json()).project.id;
  await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }),
  });

  // 1) Explicit non-codex primary (gemini-4-carbon-high) stays backward-compatible:
  //    spawns BOTH Gemini Carbon (agy) AND Codex Astra (codex --model gpt-6.3-astra · high) in parallel!
  const cPlan = await h.router.api['team.council.open']({
    project: pid,
    topic: '双模型架构评审',
    brief: '核查新方案',
    phase: 'plan',
    propositionId: 'P-01',
    model: 'gemini-4-carbon-high',
  });
  assert.equal(cPlan.reviewers.length, 2, 'dual-reviewer council must launch both agy and codex reviewers');
  const agyRev = cPlan.reviewers.find((r) => r.agent === 'agy');
  const codexRev = cPlan.reviewers.find((r) => r.agent === 'codex');
  assert.ok(agyRev && codexRev, 'both agy and codex reviewers must be present');
  const codexSpawn = spawned.find((s) => s.name === codexRev.name);
  assert.match(codexSpawn.command, /--model 'gpt-6\.3-astra'/);
  assert.match(codexSpawn.command, /model_reasoning_effort="high"/);

  // 2) First reviewer approves -> waits for peer reviewer!
  const v1 = await h.router.api['team.council.verdict']({
    project: pid, councilId: 'C-01', verdict: 'approve', summary: 'Gemini Carbon OK', fromRef: agyRev.key,
  });
  assert.deepEqual(v1.waitingForPeers, [codexRev.name], 'council must wait for peer reviewer before settling');
  assert.equal(v1.council.status, 'open');

  // 3) Second reviewer (Codex Astra) requests revise -> settles round as revise and merges BOTH critiques to Lead
  const v2 = await h.router.api['team.council.verdict']({
    project: pid, councilId: 'C-01', verdict: 'revise', summary: 'Codex Astra: 需补边界校验', fromRef: codexRev.key,
  });
  assert.ok(!v2.waitingForPeers || v2.waitingForPeers.length === 0);
  assert.equal(v2.council.waitingOn, 'lead');
  assert.ok(h.tmux.sent.some(([k, txt]) => k === '%1' && txt.includes('Codex Astra: 需补边界校验')));

  // 4) Lead responds -> delivers Round 2 to BOTH reviewers
  const sentBefore = h.tmux.sent.length;
  await h.router.api['team.council.respond']({ project: pid, councilId: 'C-01', response: '已补齐边界校验' });
  const r2Msgs = h.tmux.sent.slice(sentBefore);
  assert.ok(r2Msgs.some(([k]) => k === agyRev.key), 'Round 2 must be delivered to agy reviewer');
  assert.ok(r2Msgs.some(([k]) => k === codexRev.key), 'Round 2 must be delivered to codex reviewer');

  // 5) Both reviewers approve -> Council approved!
  await h.router.api['team.council.verdict']({
    project: pid, councilId: 'C-01', verdict: 'approve', summary: 'Gemini R2 LGTM', fromRef: agyRev.key,
  });
  const vFinal = await h.router.api['team.council.verdict']({
    project: pid, councilId: 'C-01', verdict: 'approve', summary: 'Codex R2 LGTM', fromRef: codexRev.key,
  });
  assert.equal(vFinal.council.status, 'approved');

  // 6) Phase 2 Acceptance Council for same proposition P-01 REUSES the existing Plan Reviewers (no cold spawn!)
  const spawnCountBeforeAccept = spawned.length;
  const cAccept = await h.router.api['team.council.open']({
    project: pid,
    topic: '双模型架构评审（验收）',
    brief: '核查最终交付',
    phase: 'accept',
    propositionId: 'P-01',
    model: 'gemini-4-carbon-high',
  });
  assert.equal(cAccept.reusedReviewer, true, 'Acceptance Council must reuse Plan Reviewers');
  assert.equal(spawned.length, spawnCountBeforeAccept, 'reusing live Plan Reviewers must NOT cold-spawn new sessions');
  assert.equal(cAccept.reviewers.length, 2);
  // Settle Acceptance Council so lead is no longer in an active council (allowing Auto-Handoff)
  await h.router.api['team.council.decide']({ project: pid, councilId: cAccept.council.id, decision: 'approve', note: '验收通过' });

  // 7) Static asset ETag + 304 Not Modified
  const rAsset1 = await fetch(`${base}/assets/app.js`);
  assert.equal(rAsset1.status, 200);
  const etag = rAsset1.headers.get('etag');
  assert.ok(etag && etag.startsWith('W/"'), 'static asset must return weak metadata ETag');
  const rAsset2 = await fetch(`${base}/assets/app.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(rAsset2.status, 304, 'matching If-None-Match must return 304 Not Modified');

  // 8) Auto-Handoff safety guard: blocked while queue is non-empty, then triggers once idle & queue is clear, preserves Lead high model, archives old, and never loops
  const spawnCountBeforeHandoff = spawned.length;
  lead.status = 'idle';
  h.router.registry.emit('turn_end', lead, { text: '队列未清空前不应交接' });
  await sleep(80);
  assert.equal(spawned.length, spawnCountBeforeHandoff, 'auto-handoff must NOT interrupt while pending queue is non-empty');
  const qClr = await fetch(`${base}/api/session/%251/queue`, { method: 'POST', headers, body: JSON.stringify({ action: 'clear', all: true }) });
  assert.equal(qClr.status, 200);
  lead.status = 'idle';
  h.router.registry.emit('turn_end', lead, { text: '完成当前阶段' });
  await sleep(160);
  assert.equal(spawned.length, spawnCountBeforeHandoff + 1, 'idle high-pressure session must auto-handoff once');
  const successorSpawn = spawned.at(-1);
  assert.match(successorSpawn.name, /^astra-lead-v2$/);
  assert.match(successorSpawn.command, /gemini-4-neon-high/, 'Lead auto-handoff successor must launch with Lead default high model');
  const snapAfter = await (await fetch(`${base}/api/state`, { headers })).json();
  const oldLeadSnap = snapAfter.sessions.find((s) => s.key === '%1');
  assert.equal(oldLeadSnap, undefined, 'old session tmux must be killed after auto-handoff to prevent zombie tmux accumulation');
  // Emitting another turn_end on old session must NOT trigger a second handoff
  h.router.registry.emit('turn_end', lead, { text: '后续空转' });
  await sleep(80);
  assert.equal(spawned.length, spawnCountBeforeHandoff + 1, 'auto-handoff must never run twice for the same session');
});

test('STOP blocks queue_recover_enter, human messages jump ahead of automated queue items, and Lead wakes on worker PENDING', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-prio-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const leadTx = path.join(tmp, 'lead.jsonl');
  fs.writeFileSync(leadTx, '');
  const workerTx = path.join(tmp, 'worker.jsonl');
  fs.writeFileSync(workerTx, '');

  const lead = session({
    key: '%1',
    name: 's0-lead',
    tmuxSession: 's0-lead',
    kind: 'agy',
    status: 'working',
    cwd: repoDir,
    transcript: leadTx,
    lastText: '',
  });
  const worker = session({
    key: '%2',
    name: 'debug_node-v2',
    tmuxSession: 'debug_node-v2',
    kind: 'agy',
    status: 'idle',
    cwd: repoDir,
    transcript: workerTx,
    lastText: '请确认本轮优先推进哪一项：\n1. 修复 v3\n2. 跑 GPU',
  });

  const h = harness({ sessions: [lead, worker] });
  const keyLog = [];
  h.tmux.sendKeys = async (key, keys) => { keyLog.push([key, keys]); };
  h.tmux.capture = async (key) => {
    if (key === '%1') return '────────────────────────────────\n> 你下面debug node 的 pendingni 解决了吗\n────────────────────────────────\n';
    return 'idle\n> \n';
  };
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: 'prio-tok',
    quotaProbe: false,
    teamWakeupDebounceMs: 25,
    teamWatchdogIntervalMs: -1,
    teamModelSyncDelayMs: -1,
    queueVerifyMs: 40,
  };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer prio-tok', 'Content-Type': 'application/json' };

  // 1) Inject prompt while working, then click STOP -> verifyOrRecover must NOT send Enter!
  const rSend = await fetch(`${base}/api/session/%251/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '你下面debug node 的 pendingni 解决了吗', immediate: true }),
  });
  assert.equal(rSend.status, 200);
  const rStop = await fetch(`${base}/api/session/%251/stop`, { method: 'POST', headers });
  assert.equal(rStop.status, 200);
  await sleep(120);
  assert.equal(
    keyLog.some(([k, ks]) => k === '%1' && ks.includes('enter')),
    false,
    'STOP must cancel verifyOrRecover so Enter is never auto-sent after stop',
  );

  // 2) Human messages must jump ahead of automated queued messages
  lead.status = 'working';
  lead.stoppedAt = 0;
  const pid = (await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'S0', rootCwd: repoDir }),
  })).json()).project.id;
  await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ sessionRef: '%1', injectProtocol: false }),
  });
  // Queue an automated team event first, then a human message
  h.router.team.enqueueSupervisorEvent(pid, { kind: 'turn_end', workerName: 'debug_node-v2', summary: 'auto event' });
  await sleep(50);
  const rHuman = await fetch(`${base}/api/session/%251/send`, {
    method: 'POST', headers, body: JSON.stringify({ text: '优先回答我的问题' }),
  });
  const humanBody = await rHuman.json();
  const queuedTexts = (humanBody.pendingQueue || []).filter((x) => x.state === 'queued').map((x) => x.text);
  assert.equal(queuedTexts[0], '优先回答我的问题', 'human message must be placed ahead of automated queued messages');

  // 3) Worker finishing in PENDING (even without activeTask / member entry) wakes Supervisor with ⏳ PENDING
  const sentBefore = h.tmux.sent.length;
  lead.status = 'idle';
  await fetch(`${base}/api/session/%251/queue`, { method: 'POST', headers, body: JSON.stringify({ action: 'clear', all: true }) });
  h.router.registry.emit('turn_end', worker, { text: '请确认本轮优先推进哪一项：\n1. 修复 v3\n2. 跑 GPU' });
  await sleep(80);
  const pendingWake = h.tmux.sent.slice(sentBefore).find(([k, txt]) => k === '%1' && txt.includes('⏳ PENDING') && txt.includes('@debug_node-v2'));
  assert.ok(pendingWake, 'Supervisor must be woken with ⏳ PENDING when a worker ends a turn waiting for confirmation');

  // 4) sweepPendingRetires kills already-retired orphan tmux & auto-retires idle taskless [TMP] workers
  const killedNames = [];
  const origKill = h.router.tmux.killSession.bind(h.router.tmux);
  h.router.tmux.killSession = async (name, opts) => {
    killedNames.push(name);
    return origKill(name, opts);
  };
  const orphanRev = session({ key: '%91', paneInstanceId: '%91:1700000100:9101', name: 's0-rev-c-09', tmuxSession: 's0-rev-c-09', kind: 'shell', status: 'shell', cwd: repoDir });
  const idleTmp = session({ key: '%92', paneInstanceId: '%92:1700000100:9201', name: 'tmp-idle-w', tmuxSession: 'tmp-idle-w', kind: 'agy', status: 'idle', statusSince: Date.now() - 20 * 60 * 1000, cwd: repoDir });
  h.router.registry.sessions.set(orphanRev.key, orphanRev);
  h.router.registry.sessions.set(idleTmp.key, idleTmp);
  const teamRec = h.router.team.data.teams[pid];
  teamRec.members['stale-sid-rev'] = {
    id: 'stale-sid-rev',
    name: 's0-rev-c-09',
    spawnedBy: 'supervisor',
    spawnSessionKey: '%91',
    spawnPaneInstanceId: '%91:1700000100:9101',
    isReviewer: true,
    retired: true,
  };
  teamRec.members['name:tmp-idle-w'] = {
    id: 'name:tmp-idle-w',
    name: 'tmp-idle-w',
    spawnedBy: 'supervisor',
    spawnSessionKey: '%92',
    spawnPaneInstanceId: '%92:1700000100:9201',
    spawnTmuxSession: 'tmp-idle-w',
    cwd: repoDir,
    isReviewer: false,
    retired: false,
  };
  h.router.team.defaultRetireGraceMs = 15;
  h.router.team.defaultIdleTmpRetireMs = 60 * 1000;
  h.router.team.sweepPendingRetires({ now: Date.now() });
  await sleep(60);
  assert.ok(killedNames.includes('s0-rev-c-09'), 'already-retired orphan tmux must be killed by sweepPendingRetires');
  assert.ok(killedNames.includes('tmp-idle-w'), 'idle taskless [TMP] worker past idle threshold must be auto-retired');

  // 5) Stale open council with offline reviewer is auto-closed and stops painting Lead as DISCUSSING
  teamRec.councils.push({
    id: 'C-99',
    status: 'open',
    phase: 'accept',
    topic: 'stale zombie council',
    round: 1,
    maxRounds: 5,
    waitingOn: 'lead',
    reviewerId: 'session:dead-reviewer',
    reviewerName: 'dead-rev-c-99',
    createdAt: Date.now() - 5 * 60 * 60 * 1000,
    updatedAt: Date.now() - 5 * 60 * 60 * 1000,
    turns: [],
  });
  assert.equal(h.router.team.sessionBadge(lead)?.discussing, null, 'stale council with dead reviewer must not show DISCUSSING');
  const closedStale = h.router.team.sweepStaleCouncils({ now: Date.now() });
  assert.equal(closedStale, 1);
  assert.equal(teamRec.councils.find((c) => c.id === 'C-99')?.status, 'closed');

  // 6) 1-to-N parallel forks keep all sibling branches alive and deleting one never touches parent or siblings
  let forkSeq = 100;
  h.router.tmux.newSession = async (opts) => {
    const k = `%${++forkSeq}`;
    h.router.registry.sessions.set(k, session({ key: k, name: opts.name, tmuxSession: opts.name, kind: 'agy', cwd: opts.cwd, status: 'idle' }));
  };
  const f1 = await (await fetch(`${base}/api/session/%251/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'fork', name: 'branch-a' }),
  })).json();
  const f2 = await (await fetch(`${base}/api/session/%251/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'fork', name: 'branch-b' }),
  })).json();
  assert.equal(f1.ok, true);
  assert.equal(f2.ok, true);
  assert.notEqual(f1.branch.key, f2.branch.key);
  assert.ok(h.router.registry.sessions.has(f1.branch.key), 'first fork must stay alive when second fork is created');
  assert.ok(h.router.registry.sessions.has(f2.branch.key), 'second fork must be alive');
  // Killing first fork must NOT touch parent (%1) or sibling (f2)
  await fetch(`${base}/api/session/${encodeURIComponent(f1.branch.key)}/kill`, { method: 'POST', headers });
  assert.ok(h.router.registry.sessions.has('%1'), 'parent lead must stay alive when a fork is deleted');
  assert.ok(h.router.registry.sessions.has(f2.branch.key), 'sibling fork must stay alive when another fork is deleted');
  // Promoting directly from the forked branch key turns it into a normal independent session
  const promRes = await (await fetch(`${base}/api/session/${encodeURIComponent(f2.branch.key)}/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'promote' }),
  })).json();
  assert.equal(promRes.ok, true);
  assert.equal(h.router.team.router.registry.sessions.has(f2.branch.key), true);
  const stAfterProm = await (await fetch(`${base}/api/state`, { headers })).json();
  const promSnap = stAfterProm.sessions.find((x) => x.key === f2.branch.key);
  assert.equal(promSnap?.isBtwBranch, false, 'promoted fork must become a normal non-btw session');
  assert.equal(promSnap?.btwParentKey, '', 'promoted fork must clear btwParentKey');

  // 7) Dual-reviewer offline degradation guard: when peer reviewer (-cx) crashes/exits after primary approves,
  // sweepOfflineCouncilPeers automatically degrades & settles as approved instead of hanging forever!
  const livePrimaryRev = session({ key: '%201', name: 'rev-live-primary', tmuxSession: 'rev-live-primary', kind: 'agy', cwd: repoDir, status: 'idle' });
  const deadCxRev = session({ key: '%202', name: 'rev-dead-cx', tmuxSession: 'rev-dead-cx', kind: 'shell', cwd: repoDir, status: 'shell' });
  h.router.registry.sessions.set(livePrimaryRev.key, livePrimaryRev);
  h.router.registry.sessions.set(deadCxRev.key, deadCxRev);
  teamRec.councils.push({
    id: 'C-88',
    status: 'open',
    phase: 'general',
    topic: 'offline peer guard test',
    round: 1,
    maxRounds: 5,
    waitingOn: 'reviewer',
    reviewerId: livePrimaryRev.key,
    reviewerName: livePrimaryRev.name,
    taskIds: [],
    createdAt: Date.now() - 180_000,
    updatedAt: Date.now() - 180_000,
    turns: [],
    reviewers: [
      { id: livePrimaryRev.key, key: livePrimaryRev.key, name: livePrimaryRev.name, agent: 'agy', model: 'gemini-4-carbon-high', roundVerdict: 'approve', roundSummary: 'Primary LGTM', lastVerdictRound: 1 },
      { id: deadCxRev.key, key: deadCxRev.key, name: deadCxRev.name, agent: 'codex', model: 'gpt-6.2-astra', roundVerdict: '', roundSummary: '', lastVerdictRound: 0 },
    ],
  });
  const settled = await h.router.team.sweepOfflineCouncilPeers({ now: Date.now(), graceMs: 60_000 });
  assert.equal(settled, 1, 'offline peer guard must auto-settle council when pending peer exited to bare shell');
  const c88 = teamRec.councils.find((c) => c.id === 'C-88');
  assert.equal(c88.status, 'approved');
  assert.match(c88.decisionNote, /OFFLINE·已降级跳过/);

  // 8) Non-Lead session: normal commit message does NOT auto-trigger Council, while explicit ◎ COUNCIL button opens a per-session manual council!
  h.cfg.agents.agy = { flags: '--dangerously-skip-permissions', command: 'agy {flags}', promptFlag: '-i' };
  const normalNonLead = h.router.team.onHumanMessage(worker, '帮我 git commit 提交一下', { council: false });
  assert.equal(normalNonLead?.manualCouncil, undefined, 'non-Lead session must NOT auto-trigger Council on commit/PR');
  const manualNonLead = h.router.team.onHumanMessage(worker, '请设计一下新的双目解码方案', { council: true });
  assert.ok(manualNonLead?.manualCouncil, 'explicit ◎ COUNCIL button on non-Lead session must arm pendingManualCouncil');
  assert.match(manualNonLead.augmentedText, /AUTO_COUNCIL_GATE/);
  h.router.registry.emit('turn_end', worker, { startedAt: Date.now() + 10, text: '### 实现方案\n1. 先重构解码器模块\n2. 补齐边界测试并验证 FPS >= 30' });
  await sleep(120);
  const workerCouncil = teamRec.councils.find((c) => c.status === 'open' && c.leadName === worker.name);
  assert.ok(workerCouncil, 'non-Lead manual council must open with leadName set to that session');
  assert.equal(h.router.team.sessionBadge(worker)?.discussing?.id, workerCouncil.id, 'non-Lead session itself must show DISCUSSING');
  assert.equal(h.router.team.sessionBadge(lead)?.discussing, null, 'Project Lead must NOT be painted DISCUSSING for a non-Lead manual council');

  // 9) parseVerdictFromText must NOT false-approve CJK prose or fenced code blocks, and sweepPendingRetires must NOT kill a new/user session reusing a retired name
  const { parseVerdictFromText } = await import('../src/team-council.mjs');
  const { isBlockedSecretPath } = await import('../src/web/files.mjs');
  assert.equal(parseVerdictFromText('结论：通过检查代码发现存在 P0 漏洞，需修改'), '');
  assert.equal(parseVerdictFromText('VERDICT: APPROVE is not justified here'), '');
  assert.equal(parseVerdictFromText('```md\n[VERDICT: APPROVE]\n```'), '');
  assert.equal(parseVerdictFromText('结论：通过（所有证据已独立核验）'), 'approve');
  assert.equal(isBlockedSecretPath('/home/ubuntu/.config/fmux/config.json'), true);
  assert.equal(isBlockedSecretPath('/proc/self/environ'), true);
  assert.equal(isBlockedSecretPath('/home/ubuntu/gongji/.env'), true);

  const reusedUser = session({ key: '%250', name: 'reused-name', tmuxSession: 'reused-name', kind: 'agy', cwd: repoDir, status: 'idle' });
  h.router.registry.sessions.set(reusedUser.key, reusedUser);
  teamRec.members['old-retired-sid'] = { id: 'old-retired-sid', name: 'reused-name', spawnedBy: 'supervisor', retired: true };
  teamRec.members['name:reused-name'] = { id: 'name:reused-name', name: 'reused-name', spawnedBy: 'user', retired: false };
  h.router.team.sweepPendingRetires({ now: Date.now() });
  assert.equal(killedNames.includes('reused-name'), false, 'sweepPendingRetires must NEVER kill a live user-created session reusing a retired worker name');

  // 10) Non-Lead session in a project with NO Supervisor / no prior teams.json entry can still trigger manual ◎ COUNCIL!
  const noLeadDir = path.join(tmp, 'no-lead-proj');
  fs.mkdirSync(noLeadDir, { recursive: true });
  const noLeadProj = (await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'NoLeadProj', rootCwd: noLeadDir }),
  })).json()).project;
  assert.equal(h.router.team.data.teams[noLeadProj.id], undefined, 'brand-new project has no team record yet');
  const soloDev = session({ key: '%251', name: 'solo-dev', tmuxSession: 'solo-dev', kind: 'agy', cwd: noLeadDir, status: 'idle' });
  h.router.registry.sessions.set(soloDev.key, soloDev);
  const noLeadNormal = h.router.team.onHumanMessage(soloDev, '普通对话消息', { council: false });
  assert.equal(noLeadNormal, null, 'normal chat in a no-lead project must not create a team or trigger Council');
  const noLeadManual = h.router.team.onHumanMessage(soloDev, '审查整个项目并整理代码', { council: true });
  assert.ok(noLeadManual?.manualCouncil, 'explicit ◎ COUNCIL in a no-lead project must initialize team lazily and arm manual Council');
  assert.match(noLeadManual.augmentedText, /AUTO_COUNCIL_GATE/);
  h.router.registry.emit('turn_end', soloDev, { startedAt: Date.now() + 10, text: '### 审查方案\n1. 全面审计后端状态机与前端渲染竞态\n2. 拆分冗余代码并补全回归测试' });
  await sleep(120);
  const noLeadCouncil = h.router.team.data.teams[noLeadProj.id]?.councils?.find((c) => c.leadName === 'solo-dev');
  assert.ok(noLeadCouncil, 'manual Council in a no-lead project must auto-open Reviewer after turn_end');

  // 11) Strict Project Isolation: broad roots ($HOME / /) cannot auto-absorb sessions, and cross-project CLI/Team ops are hard-blocked (403)
  const { isBroadProjectRoot } = await import('../src/web/projects.mjs');
  assert.equal(isBroadProjectRoot(os.homedir()), true);
  assert.equal(isBroadProjectRoot('/'), true);
  assert.equal(isBroadProjectRoot(noLeadDir), false);
  const homeCreateRes = await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'BadHomeProj', rootCwd: os.homedir() }),
  });
  assert.equal(homeCreateRes.status, 400, 'creating a project rooted at $HOME must be rejected');

  // Caller inside S0 (`%1`) calling `ls` sees ONLY S0 sessions, NOT NoLeadProj's `solo-dev`, and `ls --all` is blocked (403) inside a project pane!
  const scopedLs = await h.router.api.ls({ _callerPane: lead.key });
  assert.equal(scopedLs.some((x) => x.name === 'solo-dev'), false, 'project-scoped ls must hide sessions from other projects');
  assert.equal(scopedLs.some((x) => x.key === lead.key), true, 'project-scoped ls must include own project sessions');
  await assert.rejects(() => h.router.api.ls({ _callerPane: lead.key, all: true }), /严格项目隔离拦截/);
  // Unscoped host terminal (no _callerPane) can still view all sessions
  const hostLs = await h.router.api.ls({});
  assert.equal(hostLs.some((x) => x.name === 'solo-dev'), true, 'unscoped host CLI must still allow admin overview');

  // Caller inside S0 (`%1`) attempting cross-project peek / send / team.status / team.inspect / team.assign -> blocked with 403!
  await assert.rejects(() => h.router.api.peek({ ref: 'solo-dev', _callerPane: lead.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api.send({ ref: 'solo-dev', text: '偷看', _callerPane: lead.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api['team.status']({ project: 'NoLeadProj', _callerPane: lead.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api['team.status']({ all: true, _callerPane: lead.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api['team.inspect']({ workerRef: 'solo-dev', _callerPane: lead.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api['team.assign']({ project: pid, workerRef: 'solo-dev', instruction: '跨项目派单', force: true, _callerPane: lead.key }), /严格项目隔离拦截/);
});

test('detectSupervisorDriftSignal exempts markdown docs and user config writes while still flagging real code edits', () => {
  // 1) 6 consecutive edits to markdown/rule docs & user config files -> writeCount === 0, signal === null
  const exemptTurn = {
    toolCalls: [
      { name: 'edit_file', summary: 'AGENTS.md' },
      { name: 'edit_file', summary: 'CLAUDE.md' },
      { name: 'write_file', summary: 'SKILL.md' },
      { name: 'replace_file_content', summary: 'docs/plan.md' },
      { name: 'write_file', summary: '~/.config/primatix-jobs/client.env' },
      { name: 'edit_file', summary: 'config.toml' },
    ],
  };
  const exemptRes = detectSupervisorDriftSignal({ turn: exemptTurn });
  assert.equal(exemptRes.writeCount, 0);
  assert.equal(exemptRes.signal, null);

  // Additional exempt paths: .mdx, .fmux/*, full /.config/ paths, bare client.env, bookkeeping files
  const extraExemptTurn = {
    toolCalls: [
      { name: 'edit_file', summary: 'docs/report.mdx' },
      { name: 'write_file', summary: '.fmux/state.json' },
      { name: 'edit_file', summary: '/home/ubuntu/repo/PROJECT.md' },
      { name: 'edit_file', summary: '/home/ubuntu/repo/LEDGER.md' },
      { name: 'edit_file', summary: '/home/ubuntu/repo/TEAM_BOARD.md' },
      { name: 'write_file', summary: '/home/ubuntu/.config/fmux/settings.json' },
      { name: 'edit_file', summary: 'client.env' },
    ],
  };
  const extraExemptRes = detectSupervisorDriftSignal({ turn: extraExemptTurn });
  assert.equal(extraExemptRes.writeCount, 0);
  assert.equal(extraExemptRes.signal, null);

  // 2) Real code edits still trigger write_tools supervisor drift signal
  const codeTurn = {
    toolCalls: [
      { name: 'edit_file', summary: 'src/app.js' },
      { name: 'edit_file', summary: 'src/gpu.mjs' },
      { name: 'write_file', summary: 'train.py' },
      { name: 'replace_file_content', summary: 'scripts/run.sh' },
    ],
  };
  const codeRes = detectSupervisorDriftSignal({ turn: codeTurn });
  assert.equal(codeRes.writeCount, 4);
  assert.equal(codeRes.signal?.kind, 'write_tools');

  // 3) Mixed turn: docs/config ignored, real code files counted accurately
  for (const nonExempt of [
    'src/app.js',
    'src/gpu.mjs',
    'train.py',
    'src/md.js',
    'src/plan.md.ts',
    'src/config.json',
    'src/my.config/index.js',
    'styles.css',
    'index.html',
    '',
  ]) {
    assert.equal(isBookkeepingOrDocWrite(nonExempt), false, `${nonExempt || '<empty>'} must NOT be exempted`);
  }
});

test('SSE summaryOnly merge preserves supervisorDrift & autorun and snapshotProjectSummary reflects drift clearance', (t) => {
  // 1) Verify app.js summaryOnly merge copies supervisorDrift & autorun and does not render ~DRIFT badges
  const appSrc = fs.readFileSync(path.resolve('src/web/assets/app.js'), 'utf8');
  const mergeMatch = appSrc.match(/if\s*\(incomingTeam\?\.summaryOnly\s*&&\s*prev\s*&&\s*!prev\.summaryOnly\)\s*\{[\s\S]*?nextTeams\[pid\]\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(mergeMatch, 'app.js must contain incomingTeam?.summaryOnly merge block');
  assert.match(mergeMatch[1], /supervisorDrift:\s*incomingTeam\.supervisorDrift\s*\?\?\s*null\b/);
  assert.match(mergeMatch[1], /autorun:\s*incomingTeam\.autorun\s*\?\?\s*prev\.autorun\b/);
  assert.doesNotMatch(appSrc, /~DRIFT|syncProjectHubDriftBadge|projTeamDriftBadge|formatSupervisorDriftTooltip/);

  // 2) Verify TeamCoordinator.snapshotProjectSummary for unconfigured team and cleared drift
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-drift-summary-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(h.cfg.stateDir);
  const proj = projectStore.add({ name: 'DriftTestProj', rootCwd: tmp });
  const coordinator = new TeamCoordinator({ router: h.router, projectStore, stateDir: h.cfg.stateDir, modelSyncDelayMs: -1 });
  t.after(() => coordinator.close?.());

  // Unconfigured project (!team branch) must include supervisorDrift: null and normalized autorun
  const unconfigured = coordinator.snapshotProjectSummary(proj.id);
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.summaryOnly, true);
  assert.equal(unconfigured.supervisorDrift, null);
  assert.equal(typeof unconfigured.autorun, 'object');
  assert.equal(unconfigured.autorun.enabled, false);

  // Configured team: active drift -> cleared drift must be accurately reflected in snapshotProjectSummary
  const { team } = coordinator.ensureTeam(proj.id);
  const now = Date.now();
  team.supervisorDrift = {
    active: true,
    kind: 'write_tools',
    detail: '4 file writes',
    detectedAt: now - 5000,
    cooldownUntil: now + 60000,
    pendingAdvice: true,
    clearedAt: 0,
    clearReason: '',
  };
  const activeSummary = coordinator.snapshotProjectSummary(proj.id);
  assert.equal(activeSummary.supervisorDrift?.active, true);
  assert.equal(activeSummary.supervisorDrift?.kind, 'write_tools');

  const cleared = coordinator.clearSupervisorDrift(proj.id, { reason: 'delegated', now });
  assert.equal(cleared, true);
  const clearedSummary = coordinator.snapshotProjectSummary(proj.id);
  assert.equal(clearedSummary.supervisorDrift?.active, false);
  assert.equal(clearedSummary.supervisorDrift?.clearReason, 'delegated');
  assert.equal(clearedSummary.supervisorDrift?.clearedAt, now);
});

test('spawnWorker redirects dsh to default agy (gemini-helium-medium) when force is not true', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-dsh-redirect-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(h.cfg.stateDir);
  const proj = projectStore.add({ name: 'DshRedirectProj', rootCwd: tmp });
  const coordinator = new TeamCoordinator({ router: h.router, projectStore, stateDir: h.cfg.stateDir, modelSyncDelayMs: -1 });
  t.after(() => coordinator.close?.());

  const captured = [];
  h.router.api = {
    new: async (opts) => {
      captured.push(opts);
      const created = session({
        key: '%101',
        name: opts.name,
        tmuxSession: opts.name,
        kind: opts.agent,
        cwd: opts.cwd,
        status: 'idle',
      });
      h.router.registry.sessions.set(created.key, created);
      return created;
    },
  };

  const res = await coordinator.spawnWorker(proj.id, {
    name: 'legacy-dsh-worker',
    agent: 'dsh',
    role: 'Worker',
    prompt: 'implement feature',
    injectContext: false,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].agent, 'agy');
  assert.equal(captured[0].model, 'gemini-helium-medium');
  assert.equal(captured[0].effort, 'medium');
  assert.equal(res.redirectedFrom, 'dsh');
  assert.equal(res.session.kind, 'agy');
});

test('spawnWorker allows dsh without redirection when force is true', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-dsh-force-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(h.cfg.stateDir);
  const proj = projectStore.add({ name: 'DshForceProj', rootCwd: tmp });
  const coordinator = new TeamCoordinator({ router: h.router, projectStore, stateDir: h.cfg.stateDir, modelSyncDelayMs: -1 });
  t.after(() => coordinator.close?.());

  const captured = [];
  h.router.api = {
    new: async (opts) => {
      captured.push(opts);
      const created = session({
        key: '%102',
        name: opts.name,
        tmuxSession: opts.name,
        kind: opts.agent,
        cwd: opts.cwd,
        status: 'idle',
      });
      h.router.registry.sessions.set(created.key, created);
      return created;
    },
  };

  const res = await coordinator.spawnWorker(proj.id, {
    name: 'explicit-dsh-worker',
    agent: 'dsh',
    role: 'Worker',
    prompt: 'implement feature',
    force: true,
    injectContext: false,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].agent, 'dsh');
  assert.equal(res.redirectedFrom, undefined);
  assert.equal(res.session.kind, 'dsh');
});

test('spawnWorker dsh redirect ignores dsh model/effort and rejects non-boolean truthy force', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-dsh-edge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  h.cfg.stateDir = path.join(tmp, 'state');
  const projectStore = createProjectStore(h.cfg.stateDir);
  const proj = projectStore.add({ name: 'DshEdgeProj', rootCwd: tmp });
  const coordinator = new TeamCoordinator({ router: h.router, projectStore, stateDir: h.cfg.stateDir, modelSyncDelayMs: -1 });
  t.after(() => coordinator.close?.());

  const captured = [];
  let seq = 200;
  h.router.api = {
    new: async (opts) => {
      captured.push(opts);
      const created = session({
        key: `%${++seq}`,
        name: opts.name,
        tmuxSession: opts.name,
        kind: opts.agent,
        cwd: opts.cwd,
        status: 'idle',
      });
      h.router.registry.sessions.set(created.key, created);
      return created;
    },
  };

  // (a) Caller-supplied dsh model/effort must be ignored when redirected
  const res1 = await coordinator.spawnWorker(proj.id, {
    name: 'dsh-with-model-effort',
    agent: 'dsh',
    model: 'deepseek-chat',
    effort: 'high',
    role: 'Worker',
    prompt: 'implement feature',
    injectContext: false,
  });
  assert.equal(captured[0].agent, 'agy');
  assert.equal(captured[0].model, 'gemini-helium-medium');
  assert.equal(captured[0].effort, 'medium');
  assert.equal(res1.redirectedFrom, 'dsh');
  assert.equal(res1.session.kind, 'agy');

  // (b) Non-boolean truthy force ('false') must NOT bypass redirect guard
  const res2 = await coordinator.spawnWorker(proj.id, {
    name: 'dsh-with-string-force-false',
    agent: 'dsh',
    force: 'false',
    role: 'Worker',
    prompt: 'implement feature',
    injectContext: false,
  });
  assert.equal(captured[1].agent, 'agy');
  assert.equal(captured[1].model, 'gemini-helium-medium');
  assert.equal(captured[1].effort, 'medium');
  assert.equal(res2.redirectedFrom, 'dsh');
  assert.equal(res2.session.kind, 'agy');
});
