import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyDialogAttention, classifyReplyAttention, detectSessionAttention } from '../src/attention.mjs';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

test('classifyDialogAttention distinguishes AUTH, ASKING, and PENDING terminal dialogs', () => {
  const auth1 = classifyDialogAttention({
    question: 'Allow running `rm -rf build/` in /home/ubuntu/s0?',
    options: [{ label: 'Yes' }, { label: "Yes, and don't ask again" }, { label: 'No' }],
  });
  assert.equal(auth1.kind, 'auth');
  assert.equal(auth1.label, 'AUTH');
  assert.equal(auth1.detailLabel, 'AUTH · 待授权');

  const ask1 = classifyDialogAttention({
    progress: 'Question 1/2',
    question: '请选择要采用的架构方案',
    multiSelect: false,
    options: [{ label: '方案 A' }, { label: '方案 B' }, { label: 'Other', writeIn: true }],
  });
  assert.equal(ask1.kind, 'ask');
  assert.equal(ask1.label, 'ASKING');
  assert.equal(ask1.detailLabel, 'ASKING · 待回复');

  const pend1 = classifyDialogAttention({
    question: 'Continue to next step?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  });
  assert.equal(pend1.kind, 'pending');
  assert.equal(pend1.label, 'PENDING');
  assert.equal(pend1.detailLabel, 'PENDING · 待确认');
});

test('classifyReplyAttention detects auth/intervene/pending/ask replies without false positives on finished reports', () => {
  // Positive detections
  const aAuth = classifyReplyAttention('目标页面触发了 Cloudflare 人机验证，请你在浏览器完成验证后告诉我继续。');
  assert.equal(aAuth?.kind, 'auth');
  assert.equal(aAuth?.label, 'AUTH');

  const aInt = classifyReplyAttention('生产库权限不足且涉及不可逆迁移，需要你亲自介入拍板后再继续。');
  assert.equal(aInt?.kind, 'intervene');
  assert.equal(aInt?.label, 'INTERVENE');

  const aPend = classifyReplyAttention('已准备好发布清单，请确认是否现在执行推送并重启线上服务？');
  assert.equal(aPend?.kind, 'pending');
  assert.equal(aPend?.label, 'PENDING');

  const aAsk = classifyReplyAttention('目前有两条路线可选：\n1. 方案 A（向后兼容）\n2. 方案 B（彻底重构）\n请问你更倾向于选方案 A 还是方案 B？');
  assert.equal(aAsk?.kind, 'ask');
  assert.equal(aAsk?.label, 'ASKING');

  const aEn = classifyReplyAttention('All tests pass. Should I proceed with deploying to production?');
  assert.equal(aEn?.kind, 'pending');

  // Anti-false-positive checks (must stay null / READY!)
  assert.equal(classifyReplyAttention('已完成所有修复并通过 242/242 单测，服务已重启生效。\n如有需要请随时告诉我。'), null);
  assert.equal(classifyReplyAttention('Done! All 15 checks passed.\nLet me know if you need anything else.'), null);
  assert.equal(classifyReplyAttention('已输出脚本代码：\n```js\n// Please confirm whether to allow?\nconsole.log("需要你授权");\n```\n测试已全部通过。'), null);
  assert.equal(classifyReplyAttention('已完成授权配置并写入 manifest.json，线上验证 200 OK。'), null);
});

test('detectSessionAttention prioritizes dialog > council_escalated > ask-user > queue > reply and suppresses auto-worker noise', () => {
  // Supervisor-spawned automated worker asking its supervisor in text should NOT spam human attention
  const subWorkerAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0, lastText: '请问是否继续下一批？' },
    teamBadge: { projectId: 'p1', isSupervisor: false, isReviewer: false, spawnedBy: 'supervisor', supervisorKey: '%1', humanTakeover: false },
  });
  assert.equal(subWorkerAttn, null);

  // User-created standalone session inside a supervised project (no active supervisor task) SHOULD surface ASKING!
  const userInProjAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0, lastText: '请问你要保留原分支还是新建分支？' },
    teamBadge: { projectId: 'p1', isSupervisor: false, isReviewer: false, spawnedBy: 'user', supervisorKey: '%1', humanTakeover: false, activeTaskId: '' },
  });
  assert.equal(userInProjAttn?.kind, 'ask');

  // Supervisor-spawned worker UNDER humanTakeover SHOULD surface ASKING to the human!
  const takeoverAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0, lastText: '请问你要保留原分支还是新建分支？' },
    teamBadge: { projectId: 'p1', isSupervisor: false, isReviewer: false, spawnedBy: 'supervisor', supervisorKey: '%1', humanTakeover: true },
  });
  assert.equal(takeoverAttn?.kind, 'ask');

  // Reviewer replying in text must not trigger human attention
  const revAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0, lastText: '请确认边界条件是否覆盖？' },
    teamBadge: { projectId: 'p1', isSupervisor: false, isReviewer: true, supervisorKey: '%1', humanTakeover: false },
  });
  assert.equal(revAttn, null);

  // Escalated Dual-Leader Council surfaces INTERVENE · 待拍板 on Supervisor
  const escCouncilAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0 },
    teamBadge: {
      projectId: 'p1',
      isSupervisor: true,
      escalatedCouncil: { id: 'C-01', phase: 'plan', topic: '核心重构方案', round: 5, maxRounds: 5 },
    },
  });
  assert.equal(escCouncilAttn?.kind, 'intervene');
  assert.equal(escCouncilAttn?.detailLabel, 'INTERVENE · 待拍板');
  assert.equal(escCouncilAttn?.source, 'council_escalated');

  // Paused queue with failed delivery surfaces PENDING · 队列待处理
  const qAttn = detectSessionAttention({
    session: { kind: 'agy', status: 'idle', runningTasks: 0 },
    pendingQueue: [{ id: 'q1', text: '继续', state: 'queued', failedNote: '未能确认送达，已保留在队列' }],
    queuePaused: true,
  });
  assert.equal(qAttn?.kind, 'pending');
  assert.equal(qAttn?.source, 'queue');
});

test('WebMUX /api/state and UI expose distinct attention status across dialogs, escalated councils, and idle questions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-attn-web-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'proj');
  fs.mkdirSync(repoDir, { recursive: true });

  const sAuth = session({
    key: '%1', name: 'auth-agent', tmuxSession: 'auth-agent', kind: 'agy', cwd: repoDir, status: 'blocked',
    dialog: { question: 'Allow running git push --force?', options: [{ label: 'Allow once' }, { label: 'Deny' }] },
  });
  const sAsk = session({
    key: '%2', name: 'ask-agent', tmuxSession: 'ask-agent', kind: 'agy', cwd: repoDir, status: 'idle',
    lastText: '已完成调研，请问你希望优先上线方案 A 还是方案 B？',
  });
  const sLead = session({
    key: '%3', name: 'team-lead', tmuxSession: 'team-lead', kind: 'agy', cwd: repoDir, status: 'idle',
    lastText: '已提交方案等待审批。',
  });
  const sDone = session({
    key: '%4', name: 'done-agent', tmuxSession: 'done-agent', kind: 'agy', cwd: repoDir, status: 'idle',
    lastText: '全部 12 项任务已完成并通过单测，如有需要请随时告诉我。',
  });

  const h = harness({ sessions: [sAuth, sAsk, sLead, sDone] });
  h.cfg.stateDir = path.join(tmp, 'state');
  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'attn-tok', quotaProbe: false, teamModelSyncDelayMs: -1, teamWatchdogIntervalMs: -1 };
  h.cfg.highlight = { enabled: false };

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer attn-tok', 'Content-Type': 'application/json' };

  const html = await (await fetch(`${base}/`, { headers: { Authorization: 'Bearer attn-tok' } })).text();
  assert.match(html, /id="navAttnCnt"/);
  assert.match(html, /id="statAttnCell"/);

  const pid = (await (await fetch(`${base}/api/projects`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'AttnProj', rootCwd: repoDir }),
  })).json()).project.id;
  await h.router.api['team.supervisor']({ project: pid, sessionRef: 'team-lead', injectProtocol: false });
  await h.router.api['team.ask_user']({ project: pid, from: 'team-lead', question: '是否允许切换到新架构并覆盖旧配置？' });

  const st = await (await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer attn-tok' } })).json();
  const byName = new Map(st.sessions.map((x) => [x.name, x]));
  assert.equal(byName.get('auth-agent')?.attention?.label, 'AUTH');
  assert.equal(byName.get('ask-agent')?.attention?.label, 'ASKING');
  assert.equal(byName.get('team-lead')?.attention?.label, 'INTERVENE');
  assert.equal(byName.get('team-lead')?.attention?.source, 'escalation');
  assert.equal(byName.get('done-agent')?.attention, null);

  // /api/state carries lightweight team summary (no bloated graph/tasks/councils)
  assert.equal(st.teams[pid]?.summaryOnly, true);
  assert.equal(st.teams[pid]?.pendingEscalationCount, 1);
  assert.equal(st.teams[pid]?.graph, undefined);

  // On-demand /api/projects/:id/team returns full detail with delivery graph attention metadata!
  const teamDetail = (await (await fetch(`${base}/api/projects/${pid}/team`, { headers: { Authorization: 'Bearer attn-tok' } })).json()).team;
  assert.equal(teamDetail?.summaryOnly, false);
  const leadNode = teamDetail?.graph?.nodes?.find((n) => n.name === 'team-lead');
  assert.equal(leadNode?.attention?.label, 'INTERVENE');

  // Legacy ?fullTeams=1 still returns full snapshot on demand
  const stFull = await (await fetch(`${base}/api/state?fullTeams=1`, { headers: { Authorization: 'Bearer attn-tok' } })).json();
  assert.equal(stFull.teams[pid]?.summaryOnly, false);
  assert.equal(stFull.teams[pid]?.graph?.nodes?.find((n) => n.name === 'team-lead')?.attention?.label, 'INTERVENE');
});
