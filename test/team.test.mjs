import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { TeamCoordinator } from '../src/team.mjs';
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

  // 0) UI renders Team Hub & Workspace Header controls
  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer team-tok' } })).text();
  assert.match(html, /id="projTeamCard"/);
  assert.match(html, /id="projTeamTasks"/);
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
