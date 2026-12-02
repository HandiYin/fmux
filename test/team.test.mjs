import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { DEFAULT_WORKER_AGY_MODEL, hasAgyPromptDraft, TeamCoordinator } from '../src/team.mjs';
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
  assert.match(sentToW2[0][1], /gongji.*无预算上限|共绩/);

  // 5) Event-driven wakeup with coalescing: W1 calls `team report`, W2 triggers `turn_end` within 35ms debounce!
  const beforeLeadSends = h.tmux.sent.filter(([k]) => k === leadKey).length;
  await h.router.api['team.report']({
    cwd: repoDir,
    workerRef: 'sim-w1',
    taskId: 'T-01',
    status: 'done',
    summary: '已清洗 1200 条轨迹，丢弃 14 条坏帧',
  });
  const w2Live = h.router.registry.sessions.get(w2Out.session.key);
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

test('Supervised agy subordinate sessions default to gemini-4-neon-high (never xhigh) on launch, revive, fork, handoff, and idle auto-downgrade', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-neon-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'neon-proj');
  fs.mkdirSync(repoDir, { recursive: true });

  // Verify draft detection helper
  const emptyPromptScreen = [
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Neon · xhigh',
  ].join('\n');
  const draftPromptScreen = [
    '────────────────────────────────────────',
    '> 正在输入草稿不要打断',
    '────────────────────────────────────────',
    '? for shortcuts         Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.equal(hasAgyPromptDraft(emptyPromptScreen), false);
  assert.equal(hasAgyPromptDraft(draftPromptScreen), true);

  // Pre-existing idle xhigh worker, working xhigh worker, and draft-typing xhigh worker
  const idleWorker = session({
    key: '%1',
    name: 'worker-idle',
    tmuxSession: 'worker-idle',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    model: 'Gemini 4 Neon · xhigh',
    effort: 'xhigh',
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
    model: 'Gemini 4 Neon · xhigh',
    effort: 'xhigh',
  });
  const outsideSess = session({
    key: '%4',
    name: 'outside-agy',
    tmuxSession: 'outside-agy',
    kind: 'agy',
    cwd: tmp,
    status: 'idle',
    model: 'Gemini 4 Neon · xhigh',
    effort: 'xhigh',
  });

  const h = harness({ sessions: [idleWorker, busyWorker, draftWorker, outsideSess] });
  const createdCommands = [];
  let seqKey = 30;
  h.router.tmux.capture = async (key) => {
    if (key === '%3') return draftPromptScreen;
    if (key === '%2') return 'esc to cancel           Gemini 4 Neon · xhigh';
    return emptyPromptScreen;
  };
  h.router.tmux.newSession = async (opts) => {
    createdCommands.push(opts);
    const key = `%${++seqKey}`;
    const resumedMatch = opts.command.match(/-r\s+([0-9a-f-]{36})/i);
    const convId = resumedMatch ? resumedMatch[1] : `22222222-3333-4444-5555-${String(seqKey).padStart(12, '0')}`;
    const trFile = path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(trFile), { recursive: true });
    fs.writeFileSync(trFile, '');
    const isHigh = opts.command.includes(DEFAULT_WORKER_AGY_MODEL);
    const next = session({
      key,
      name: opts.name,
      tmuxSession: opts.name,
      kind: 'agy',
      cwd: opts.cwd,
      status: 'idle',
      conversationId: convId,
      transcript: trFile,
      model: isHigh ? 'Gemini 4 Neon · high' : 'Gemini 4 Neon · xhigh',
      effort: isHigh ? 'high' : 'xhigh',
      unitId: createdCommands.length + 10,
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
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'neon-tok', quotaProbe: false, teamModelSyncDelayMs: -1, queueVerifyMs: 5000 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer neon-tok', 'Content-Type': 'application/json' };

  const pRes = await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'NeonProj', rootCwd: repoDir }),
  })).json();
  const pid = pRes.project.id;

  const hasNeonHighFlag = /--model\s+'?gemini-4-neon-high'?/;
  // 1) Spawn Supervisor (agy) -> keeps default model (NO --model gemini-4-neon-high forced on Lead!)
  const leadRes = await (await fetch(`${base}/api/projects/${pid}/team/supervisor`, {
    method: 'POST', headers, body: JSON.stringify({ spawn: true, name: 'neon-lead', agent: 'agy', prompt: '规划并行任务' }),
  })).json();
  assert.equal(leadRes.ok, true);
  assert.doesNotMatch(createdCommands[0].command, hasNeonHighFlag, 'Supervisor itself should NOT be forced off xhigh');

  // Allow non-blocking syncProjectWorkerModels to complete
  await sleep(40);
  // Pre-existing idle worker (`%1`) MUST automatically switch to gemini-4-neon-high!
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%1' && txt === `/model ${DEFAULT_WORKER_AGY_MODEL}`), true);
  assert.equal(idleWorker.effort, 'high');
  // Working worker (`%2`), draft-typing worker (`%3`), outside session (`%4`), and Supervisor MUST NOT be touched!
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%2' && txt.startsWith('/model ')), false);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%3' && txt.startsWith('/model ')), false);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%4' && txt.startsWith('/model ')), false);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === leadRes.session.key && txt.startsWith('/model ')), false);

  // 2) Once busyWorker (`%2`) finishes its turn and becomes idle, it auto-switches to gemini-4-neon-high!
  busyWorker.status = 'idle';
  h.router.tmux.capture = async (key) => (key === '%3' ? draftPromptScreen : emptyPromptScreen);
  h.router.registry.emit('turn_end', busyWorker, { text: 'done' });
  await sleep(40);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%2' && txt === `/model ${DEFAULT_WORKER_AGY_MODEL}`), true);
  assert.equal(busyWorker.effort, 'high');

  // 3) `team.spawn` agy worker -> launched directly with `--model gemini-4-neon-high`
  const spawned = await h.router.api['team.spawn']({
    cwd: repoDir, name: 'neon-w1', agent: 'agy', role: '实验', prompt: '跑实验',
  });
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);
  assert.equal(spawned.session.effort, 'high');

  // 4) Retire + auto-revive via `team.assign` -> resumed with `--model gemini-4-neon-high`
  await h.router.api['team.retire']({ cwd: repoDir, workerRef: 'neon-w1', reason: 'done' });
  await h.router.api['team.assign']({ cwd: repoDir, workerRef: 'neon-w1', instruction: '继续第二批' });
  assert.match(createdCommands.at(-1).command, /-r\s+[0-9a-f-]{36}/i);
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);

  // 5) Project Hub `POST /api/projects/:id/session` & `POST /api/sessions` (with project cwd) -> auto `--model gemini-4-neon-high`
  const hubNew = await (await fetch(`${base}/api/projects/${pid}/session`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'hub-w', agent: 'agy', prompt: '测试' }),
  })).json();
  assert.equal(hubNew.ok, true);
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);

  const globalNew = await (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'cwd-w', agent: 'agy', cwd: repoDir, prompt: '测试' }),
  })).json();
  assert.equal(globalNew.name, 'cwd-w');
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);

  // 6) BTW fork under supervised project -> launches with `--model gemini-4-neon-high`
  const btwRes = await (await fetch(`${base}/api/session/${encodeURIComponent(leadRes.session.key)}/btw`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'fork', prompt: '顺便查个问题' }),
  })).json();
  assert.equal(btwRes.ok, true);
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);

  // 7) Handoff of a worker -> `--model gemini-4-neon-high`; handoff of Supervisor -> keeps default (NOT downgraded)
  const wHandoff = await (await fetch(`${base}/api/session/${encodeURIComponent(idleWorker.key)}/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'launch', brief: 'worker handoff', name: 'worker-v2', agent: 'agy', projectId: pid }),
  })).json();
  assert.equal(wHandoff.ok, true);
  assert.match(createdCommands.at(-1).command, hasNeonHighFlag);

  const sHandoff = await (await fetch(`${base}/api/session/${encodeURIComponent(leadRes.session.key)}/handoff`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'launch', brief: 'lead handoff', name: 'neon-lead-v2', agent: 'agy', projectId: pid }),
  })).json();
  assert.equal(sHandoff.ok, true);
  assert.doesNotMatch(createdCommands.at(-1).command, hasNeonHighFlag);

  // 8) Moving an outside xhigh session into the supervised project automatically switches it to gemini-4-neon-high
  const moveRes = await (await fetch(`${base}/api/session/${encodeURIComponent(outsideSess.key)}/project`, {
    method: 'PUT', headers, body: JSON.stringify({ projectId: pid }),
  })).json();
  assert.equal(moveRes.ok, true);
  await sleep(40);
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%4' && txt === `/model ${DEFAULT_WORKER_AGY_MODEL}`), true);

  // 9) Manual UI override to xhigh (`POST /api/session/:key/model`) is respected by subsequent status events
  const manualRes = await (await fetch(`${base}/api/session/${encodeURIComponent(idleWorker.key)}/model`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-neon-xhigh' }),
  })).json();
  assert.equal(manualRes.ok, true);
  const sendsAfterManual = h.tmux.sent.filter(([k]) => k === '%1').length;
  h.router.registry.emit('status', idleWorker, 'working');
  await sleep(40);
  assert.equal(h.tmux.sent.filter(([k]) => k === '%1').length, sendsAfterManual, 'manual xhigh override should not be fought');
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
