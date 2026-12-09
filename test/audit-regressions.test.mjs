import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { classifyReplyAttention } from '../src/attention.mjs';
import { GpuRegistry } from '../src/gpu.mjs';
import { OpsEngine } from '../src/ops.mjs';
import { Registry } from '../src/registry.mjs';
import { findDialog } from '../src/screen.mjs';
import { isCommitOrPrRequest, isWaitingForBackgroundStub, parseVerdictFromText } from '../src/team-council.mjs';
import { evaluateTeamStalls } from '../src/team-ledger.mjs';
import { TeamCoordinator } from '../src/team.mjs';
import { isBlockedSecretPath, readFileMetaPayload, serveLocalFile } from '../src/web/files.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { harness, session } from './helpers.mjs';

test('Batch A Security: FIFO/non-regular file rejected with 400 (no deadlock), expanded secret blocklist, and Range clamp', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-audit-sec-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) Secret blocklist covers .p8, userconfig.json, /proc/*/task/*/environ, and NUL after file:// decode
  assert.equal(isBlockedSecretPath('/home/ubuntu/certs/AuthKey_ABC.p8'), true);
  assert.equal(isBlockedSecretPath('/home/ubuntu/.config/fmux/userconfig.json'), true);
  assert.equal(isBlockedSecretPath('/proc/self/task/1234/environ'), true);
  assert.throws(() => readFileMetaPayload('file:///tmp/safe%00.txt', { cwd: tmp }), /invalid/i);

  // 2) FIFO must be rejected synchronously with 400 and NEVER block openSync
  const fifoPath = path.join(tmp, 'pipe.log');
  execFileSync('mkfifo', [fifoPath]);
  assert.throws(() => readFileMetaPayload(fifoPath, { cwd: tmp }), (err) => err?.statusCode === 400);

  let status = 0;
  let body = '';
  const fakeRes = {
    writeHead(code) { status = code; },
    end(chunk = '') { body += String(chunk); },
    on() {},
  };
  serveLocalFile({ headers: {} }, fakeRes, fifoPath, { cwd: tmp });
  assert.equal(status, 400, 'serveLocalFile must reject FIFO with 400');

  // 3) RFC 9110 oversized Range end clamps to st.size - 1 instead of 416; empty range bytes=- returns 416
  const sample = path.join(tmp, 'data.txt');
  fs.writeFileSync(sample, '0123456789');
  let badRangeStatus = 0;
  serveLocalFile({ headers: { range: 'bytes=-' } }, {
    writeHead(code) { badRangeStatus = code; },
    end() {},
    on() {},
  }, sample, { cwd: tmp });
  assert.equal(badRangeStatus, 416);

  let okRangeStatus = 0;
  let okRangeHeaders = {};
  const chunks = [];
  serveLocalFile({ headers: { range: 'bytes=0-999999' } }, {
    writeHead(code, hdrs) { okRangeStatus = code; okRangeHeaders = hdrs; },
    end() {},
    write(c) { chunks.push(c); return true; },
    on() {},
    once() {},
    emit() {},
    removeListener() {},
  }, sample, { cwd: tmp });
  assert.equal(okRangeStatus, 206);
  assert.equal(okRangeHeaders['Content-Range'], 'bytes 0-9/10');
});

test('Batch A Council parsers: background stub >220 chars, clause-level Commit/PR negation, and qualified Chinese verdict', () => {
  const longBgStub = '收到，已启动 3 路并行只读审计子 Agent（Backend/Security、Team/Isolation、Frontend SPA）在后台运行，目前正在后台等待三路结果回传与汇总，待全部返回后再统一交叉核实源码行号并输出完整修改方案。请稍候片刻，完成后我会第一时间同步结论。'.repeat(2);
  assert.ok(longBgStub.length > 220 && longBgStub.length < 600);
  assert.equal(isWaitingForBackgroundStub(longBgStub), true, 'long background-wait stub without proposal structure must be intercepted');

  const realPlan = '### 实施计划\n1. 修复 `files.mjs` FIFO 阻塞并补齐 `.p8` 黑名单。\n2. 修复 `team.mjs` 跨项目隔离与双审串行锁。\n3. 完成后汇报并同步三远端。';
  assert.equal(isWaitingForBackgroundStub(realPlan), false, 'structured proposal must NOT be treated as a background stub');

  assert.equal(isCommitOrPrRequest('不要提交临时文件，把本次修复 git commit 一下'), true);
  assert.equal(isCommitOrPrRequest('先别提 PR，帮我提交代码'), true);
  assert.equal(isCommitOrPrRequest('先不要 git commit 也别提 PR，只做检查'), false);

  assert.equal(parseVerdictFromText('结论：通过（前提是先修复 P0）'), '');
  assert.equal(parseVerdictFromText('结论：通过，但需修改锁逻辑'), '');
  assert.equal(parseVerdictFromText('结论：通过（全部核验无误）'), 'approve');
});

test('Batch A Isolation & Council state machine: anti-abduction, scoped control-api/worktree/GPU, no-Lead Watchdog & verdict, dual-reviewer rollback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-audit-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dirA = path.join(tmp, 'projA');
  const dirB = path.join(tmp, 'projB');
  const wtRoot = path.join(tmp, '.fmux-worktrees', 'projA-wt1');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dirA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dirA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dirA });
  fs.writeFileSync(path.join(dirA, 'a.txt'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: dirA });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dirA });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'fmux/wt1', wtRoot, 'HEAD'], { cwd: dirA });

  const leadA = session({ key: '%1', name: 'lead-a', tmuxSession: 'lead-a', kind: 'agy', cwd: dirA, status: 'idle' });
  const workerB = session({ key: '%2', name: 'worker-b', tmuxSession: 'worker-b', kind: 'agy', cwd: dirB, status: 'idle' });
  const ungrouped = session({ key: '%3', name: 'solo-user', tmuxSession: 'solo-user', kind: 'agy', cwd: tmp, status: 'idle' });
  const h = harness({ sessions: [leadA, workerB, ungrouped] });
  const projectStore = createProjectStore(path.join(tmp, 'state'));
  const projA = projectStore.add({ name: 'ProjA', rootCwd: dirA });
  const projB = projectStore.add({ name: 'ProjB', rootCwd: dirB });
  const team = new TeamCoordinator({ router: h.router, projectStore, stateDir: path.join(tmp, 'state'), modelSyncDelayMs: -1, watchdogIntervalMs: -1 });
  const gpu = new GpuRegistry({ stateDir: path.join(tmp, 'state'), pollIntervalMs: -1 });
  h.router.projectStore = projectStore;
  h.router.team = team;
  h.router.gpu = gpu;
  t.after(() => { team.close(); gpu.stop(); });

  await team.setSupervisor(projA.id, leadA.key, { injectProtocol: false });

  // P0-3: Cross-project session abduction blocked across setSupervisor / addTask / setMemberRole / setHumanTakeover
  await assert.rejects(() => team.setSupervisor(projA.id, workerB.key, { injectProtocol: false }), /严格项目隔离拦截|找不到/);
  assert.throws(() => team.setMemberRole(projA.id, workerB.key, 'QA'), /严格项目隔离拦截|找不到/);
  await assert.rejects(() => team.setHumanTakeover(projA.id, workerB.key, true), /严格项目隔离拦截|找不到/);
  assert.equal(projectStore.resolveForSession(workerB).projectId, projB.id, 'workerB must remain in ProjB');

  // P0-4 & R2: control-api ignores _crossProject inside project pane, blocks ungrouped peek, allows worktree `new` & scopes GPU leases
  await assert.rejects(() => h.router.api.ls({ _callerPane: leadA.key, all: true, _crossProject: true }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api.peek({ ref: 'solo-user', _callerPane: leadA.key }), /严格项目隔离拦截/);
  await assert.rejects(() => h.router.api.new({ name: 'bad-cwd', agent: 'agy', cwd: dirB, _callerPane: leadA.key }), /严格项目隔离拦截/);

  // Creating a worktree session from ProjA auto-assigns to ProjA so subsequent scoped peek succeeds (no 403 self-lock!)
  let createdWtKey = '';
  h.router.tmux.newSession = async (opts) => {
    createdWtKey = '%40';
    const next = session({ key: createdWtKey, name: opts.name, tmuxSession: opts.name, kind: 'agy', cwd: opts.cwd, status: 'idle' });
    h.router.registry.sessions.set(next.key, next);
    return next;
  };
  const wtSess = await h.router.api.new({ name: 'projA-wt-w', agent: 'claude', cwd: wtRoot, attach: false, _callerPane: leadA.key });
  assert.equal(projectStore.resolveForSession(h.router.registry.sessions.get(wtSess.key)).projectId, projA.id);
  const peekWt = await h.router.api.peek({ ref: 'projA-wt-w', _callerPane: leadA.key });
  assert.equal(peekWt.name, 'projA-wt-w');

  // GPU lease registered in ProjA cannot be released by ProjB
  const leaseA = await h.router.api['gpu.register']({ cluster: 'gongji', gpus: '1', jobId: 'handi-a-1', session: 'lead-a', task: 'train A', _callerPane: leadA.key });
  assert.equal(leaseA.projectId, projA.id);
  await assert.rejects(() => h.router.api['gpu.release']({ id: leaseA.id, _callerPane: workerB.key }), /严格项目隔离拦截/);
  const relOk = await h.router.api['gpu.release']({ id: leaseA.id, _callerPane: leadA.key });
  assert.equal(relOk.released, 1);

  // P0-5: syncSupervisorIdIfDrifted must NEVER hijack ProjB's supervisor via same-named Lead in ProjA
  const twinB = session({ key: '%50', name: 'lead-a', tmuxSession: 'lead-a-b', kind: 'agy', cwd: dirB, status: 'idle' });
  h.router.registry.sessions.set(twinB.key, twinB);
  const { team: teamB } = team.ensureTeam(projB.id);
  teamB.supervisorId = 'other-sup-id';
  assert.equal(team.syncSupervisorIdIfDrifted(projB.id, teamB, twinB, 'name:lead-a-b'), false);
  assert.equal(teamB.supervisorId, 'other-sup-id', 'ProjB supervisorId must NOT be hijacked by ProjA Lead name');

  // P0-6 & R3 Note 1: No-supervisor project open Council still monitored by evaluateTeamStalls & catches [VERDICT] in onWorkerTurnEnd
  const noSupDir = path.join(tmp, 'noSup');
  fs.mkdirSync(noSupDir, { recursive: true });
  const noSupProj = projectStore.add({ name: 'NoSup', rootCwd: noSupDir });
  const initiator = session({ key: '%60', name: 'init-dev', tmuxSession: 'init-dev', kind: 'agy', cwd: noSupDir, status: 'idle' });
  const revSess = session({ key: '%61', name: 'nosup-rev', tmuxSession: 'nosup-rev', kind: 'agy', cwd: noSupDir, status: 'idle', statusSince: Date.now() - 600_000 });
  h.router.registry.sessions.set(initiator.key, initiator);
  h.router.registry.sessions.set(revSess.key, revSess);
  const { team: noSupTeam } = team.ensureTeam(noSupProj.id);
  noSupTeam.councils.push({
    id: 'C-01', phase: 'general', status: 'open', round: 1, maxRounds: 5, waitingOn: 'reviewer',
    leadId: 'init-dev', leadName: 'init-dev', reviewerId: 'nosup-rev', reviewerName: 'nosup-rev',
    reviewers: [{ id: 'nosup-rev', name: 'nosup-rev', role: 'primary', lastVerdictRound: 0 }],
    topic: 'No-lead audit', brief: 'detail', taskIds: [], turns: [], createdAt: Date.now() - 600_000, updatedAt: Date.now() - 600_000, roundDispatchedAt: Date.now() - 600_000,
  });
  const stalls = evaluateTeamStalls({
    projectId: noSupProj.id, team: noSupTeam, liveSessions: [initiator, revSess],
    now: Date.now(), stallIdleMs: 60_000, resolveIdentity: (s) => s.tmuxSession || s.name,
  });
  assert.ok(stalls.some((a) => a.kind === 'stall_council' && a.councilId === 'C-01'), 'no-supervisor open council must still be monitored by evaluateTeamStalls');

  // Fallback [VERDICT: APPROVE] parsed in onWorkerTurnEnd even when !team.supervisorId!
  team.onWorkerTurnEnd(revSess, { text: '全部核验无阻塞。\n[VERDICT: APPROVE]' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(noSupTeam.councils[0].status, 'approved', 'no-supervisor Reviewer [VERDICT: APPROVE] must settle council');
});

test('Batch B Stability: markStopped suppresses fake turn_end, screen/attention false-positive guards, queue lock, and ops save resilience', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-audit-b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) Registry.markStopped emits NO synthetic turn_end
  let turnEnds = 0;
  const reg = new Registry({ tmux: { list: async () => [], capture: async () => '' }, procs: {} });
  reg.on('turn_end', () => { turnEnds += 1; });
  const s = session({ key: '%1', name: 'stop-me', tmuxSession: 'stop-me', kind: 'agy', cwd: tmp, status: 'working' });
  reg.sessions.set(s.key, s);
  reg.markStopped(s);
  assert.equal(turnEnds, 0, 'markStopped must not emit a synthetic empty turn_end');

  // 2) Screen & Attention false-positive guards
  const blockquoteChecklist = [
    '已完成核查：',
    '> 1. [x] 检查安全边界',
    '> 2. [ ] 待补充文档',
  ].join('\n');
  assert.equal(findDialog(blockquoteChecklist), null, 'markdown blockquote checklist must not be classified as a blocking dialog');
  assert.equal(classifyReplyAttention('不需要你确认，已完成所有修复。'), null, 'negated confirmation sentence must not trigger PENDING');
  assert.equal(classifyReplyAttention('不再等待你的反馈，已自动推进。'), null, 'negated waiting sentence must not trigger PENDING');

  // 3) QueueManager withInjectLock serializes concurrent flush & immediate send
  const h = harness({ sessions: [session({ key: '%9', name: 'q-ser', tmuxSession: 'q-ser', kind: 'agy', cwd: tmp, status: 'idle' })] });
  let inFlight = 0;
  let maxConcurrent = 0;
  h.router.deliver = async () => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight -= 1;
    return true;
  };
  const qm = new SessionQueueManager({ router: h.router, broadcast: () => {}, verifyDelayMs: 60_000, stateDir: tmp });
  t.after(() => qm.close());
  const qs = h.router.registry.sessions.get('%9');
  await Promise.all([
    qm.enqueueOrSend(qs, 'msg-1', { immediate: true, humanOrigin: true }),
    qm.enqueueOrSend(qs, 'msg-2', { immediate: true, humanOrigin: true }),
  ]);
  assert.equal(maxConcurrent, 1, 'withInjectLock must serialize concurrent tmux injections');

  // 4) OpsEngine save() catches disk write errors instead of throwing
  const ops = new OpsEngine({ router: h.router, stateDir: path.join(tmp, 'nonexistent-parent-dir-blocked') });
  ops.file = path.join(tmp, 'file-as-dir');
  fs.writeFileSync(ops.file, 'x');
  ops.file = path.join(ops.file, 'ops.json'); // invalid parent (file, not dir)
  assert.doesNotThrow(() => ops.save());
});

test('Batch C Frontend markdown.js: zero HTML attribute breakout, protocol-relative URL rejection, and quoted/backtick math', () => {
  const src = fs.readFileSync(new URL('../src/web/assets/markdown.js', import.meta.url), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const renderMarkdown = ctx.window.renderMarkdown || ctx.renderMarkdown;

  const imgOut = renderMarkdown('![`/tmp/a.txt`](https://x/1.png)');
  assert.doesNotMatch(imgOut, /data-file-path/, 'inline code inside image alt must NEVER inject data-file-path attribute');
  assert.doesNotMatch(imgOut, /<a\b/, 'inline code inside image alt must NEVER expand anchor tag into alt attribute');
  assert.doesNotMatch(imgOut, /\u0001IN_/, 'no leaked stash tokens');

  const protoRel = renderMarkdown('[evil](//evil.com/phish) ![evil](//evil.com/a.png)');
  assert.doesNotMatch(protoRel, /href="\/\/evil\.com/, 'protocol-relative URL //evil.com must be rejected');
  assert.doesNotMatch(protoRel, /src="\/\/evil\.com/, 'protocol-relative image //evil.com must be rejected');

  const quotedMath = renderMarkdown('> $$\n> x + 1\n> $$');
  assert.match(quotedMath, /<blockquote>[\s\S]*math-block/);
  assert.doesNotMatch(quotedMath, /BLOCK_\d+/);

  const btMath = renderMarkdown('$$`a` + b$$');
  assert.doesNotMatch(btMath, /CS_\d+/);
});

test('Team model sync never injects /model into a booting or unrendered agy pane', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-model-boot-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({
    key: '%11',
    name: 'proj-lead-v3',
    tmuxSession: 'proj-lead-v3',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    model: 'gemini-4-neon-medium',
    effort: 'medium',
  });
  const worker = session({
    key: '%12',
    name: 'proj-w1',
    tmuxSession: 'proj-w1',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    model: 'gemini-4-neon-xhigh',
    effort: 'xhigh',
  });
  const h = harness({ sessions: [lead, worker] });
  const projects = createProjectStore(path.join(tmp, 'state'));
  const proj = projects.add({ name: 'Proj', rootCwd: repoDir });
  projects.assign(lead, proj.id);
  projects.assign(worker, proj.id);
  const team = new TeamCoordinator({ router: h.router, projectStore: projects, stateDir: path.join(tmp, 'state'), modelSyncDelayMs: -1, watchdogIntervalMs: -1 });
  t.after(() => team.close());

  // Booting screen: shell echo of `agy -i '...'` with NO rendered `? for shortcuts` footer yet.
  h.router.tmux.capture = async () => "ubuntu@host:~/proj$ agy --dangerously-skip-permissions --model gemini-4-neon-high -i 'Handoff Brief'";
  await team.setSupervisor(proj.id, lead.key, { injectProtocol: false });
  assert.equal(h.tmux.sent.some(([k, txt]) => k === '%11' && txt.startsWith('/model ')), false, 'Lead booting screen must NOT receive premature /model');
  assert.equal(await team.ensureWorkerAgyModel(proj.id, worker), false, 'Worker booting screen must NOT receive premature /model');

  // Blank screen must also be skipped
  h.router.tmux.capture = async () => '';
  assert.equal(await team.ensureSupervisorAgyModel(proj.id, lead), false, 'Blank screen must NOT receive premature /model');
});

test('Team persists refreshed Supervisor conversationId to teams.json on turn_end and snapshot', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-team-convid-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'proj');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(repoDir, { recursive: true });

  const oldId = '48257b9e-27ee-456a-95e2-7c6057a7053c';
  const newId = 'db523f60-2963-44aa-81ac-5eeb2e780c3a';
  const lead = session({
    key: '%21',
    name: 'proj-lead-v3',
    tmuxSession: 'proj-lead-v3',
    kind: 'agy',
    cwd: repoDir,
    status: 'idle',
    transcript: `/tmp/.gemini/antigravity-cli/brain/${oldId}/.system_generated/logs/transcript_full.jsonl`,
  });
  const h = harness({ sessions: [lead] });
  const projects = createProjectStore(stateDir);
  const proj = projects.add({ name: 'Proj', rootCwd: repoDir });
  projects.assign(lead, proj.id);
  const team = new TeamCoordinator({ router: h.router, projectStore: projects, stateDir, modelSyncDelayMs: -1, watchdogIntervalMs: -1 });
  t.after(() => team.close());

  await team.setSupervisor(proj.id, lead.key, { injectProtocol: false });
  const teamsFile = path.join(stateDir, 'teams.json');
  const before = JSON.parse(fs.readFileSync(teamsFile, 'utf8'));
  const supId = before.teams[proj.id].supervisorId;
  assert.equal(before.teams[proj.id].members[supId].conversationId, oldId);

  // Switch Supervisor transcript to the new conversation UUID and emit turn_end
  lead.transcript = `/tmp/.gemini/antigravity-cli/brain/${newId}/.system_generated/logs/transcript_full.jsonl`;
  team.onWorkerTurnEnd(lead, { startedAt: Date.now(), prompt: 'handoff', text: 'ready' });
  const after = JSON.parse(fs.readFileSync(teamsFile, 'utf8'));
  assert.equal(after.teams[proj.id].members[supId].conversationId, newId, 'Supervisor conversationId must be persisted to teams.json on turn_end');
});

test('Manual Council tolerates agy second-level timestamp truncation (turnStartedAt up to 2s before mc.startedAt)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-mc-ts-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'proj');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(repoDir, { recursive: true });

  const lead = session({ key: '%31', name: 'proj-lead', tmuxSession: 'proj-lead', kind: 'agy', cwd: repoDir, status: 'idle' });
  const worker = session({ key: '%32', name: 'single-obj', tmuxSession: 'single-obj', kind: 'agy', cwd: repoDir, status: 'idle' });
  const h = harness({ sessions: [lead, worker] });
  const projects = createProjectStore(stateDir);
  const proj = projects.add({ name: 'Proj', rootCwd: repoDir });
  projects.assign(lead, proj.id);
  projects.assign(worker, proj.id);
  const team = new TeamCoordinator({ router: h.router, projectStore: projects, stateDir, modelSyncDelayMs: -1, watchdogIntervalMs: -1 });
  t.after(() => team.close());

  await team.setSupervisor(proj.id, lead.key, { injectProtocol: false });
  const tObj = team.getTeam(proj.id);
  const wSid = team.resolveTeamForSession(worker)?.sid;
  assert.ok(wSid);
  tObj.members[wSid] = tObj.members[wSid] || { id: wSid, name: 'single-obj', role: 'single-obj', agent: 'agy', cwd: repoDir };
  const startedAt = 1796823895142; // millisecond Date.now()
  tObj.members[wSid].pendingManualCouncil = { id: 'mc_trunc', prompt: '重新思考一下', startedAt };

  let openedArgs = null;
  team.openCouncil = async (projectId, opts) => { openedArgs = { projectId, opts }; return { ok: true }; };

  // agy transcript created_at truncates to whole seconds -> 142ms earlier than mc.startedAt
  await team.onWorkerTurnEnd(worker, {
    startedAt: 1796823895000,
    prompt: '重新思考一下',
    text: '## 根因分析与重设计方案\n1. 修复软袋负样本过滤缺陷。\n2. 接入 NAS 真实 3D 包裹资产。\n请 Reviewer 评审以上方案。',
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(openedArgs, 'Manual Council must still open when agy second-level created_at is <2s earlier than mc.startedAt');
  assert.equal(openedArgs.projectId, proj.id);
  assert.equal(openedArgs.opts.leadName, 'single-obj');
});
