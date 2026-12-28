import { runningTasks } from './agy-tasks.mjs';
import { oneLine } from './util.mjs';

export const VALID_LEDGER_KINDS = new Set(['fact', 'unknown', 'decision', 'dead_end']);
export const DEFAULT_WATCHDOG_INTERVAL_MS = 60000;
export const DEFAULT_STALL_IDLE_MS = 5 * 60 * 1000;
export const WATCHDOG_ALERT_COOLDOWN_MS = 10 * 60 * 1000;

export function buildUpstreamArtifactsBlock(task, allTasks = [], { maxChars = 2400 } = {}) {
  const deps = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
  if (!deps.length) return '';
  const byId = allTasks instanceof Map
    ? allTasks
    : new Map(allTasks.map((t) => [String(t.id || '').toUpperCase(), t]));
  const indexLines = [];
  const detailLines = [];
  for (const depId of deps) {
    const dep = byId.get(String(depId || '').toUpperCase());
    if (!dep) continue;
    const who = dep.assigneeName ? ` (@${dep.assigneeName})` : '';
    const status = String(dep.status || '').toUpperCase();
    indexLines.push(`- **${dep.id}** [${status}]${who}: ${oneLine(dep.title || '', 80)} | 查询: \`fmuxctl team board list\``);
    detailLines.push(`- **${dep.id}** [${status}]${who}: ${dep.title}`);
    if (dep.deliverable && dep.deliverable !== dep.title) {
      detailLines.push(`  - 交付物: ${dep.deliverable}`);
    }
    if (Array.isArray(dep.artifacts) && dep.artifacts.length) {
      for (const art of dep.artifacts) {
        detailLines.push(`  - 产出路径/Artifact: ${String(art)}`);
      }
    }
    if (dep.evidence) {
      detailLines.push(`  - 验证证据: ${oneLine(dep.evidence, 220)}`);
    }
    if (dep.summary) {
      detailLines.push(`  - 交付摘要: ${oneLine(dep.summary, 320)}`);
    }
  }
  if (!indexLines.length) return '';
  const header = '### 上游前置交付物（自动直传 · 无需重复向主管打听）';
  const full = [header, ...detailLines].join('\n');
  if (full.length <= maxChars) return full;

  // P2 #57: Never cut mid-line/mid-path! Always show every upstream task ID + query entry first,
  // then pack complete detail lines whole, and clearly report the exact count of omitted lines.
  const indexHeader = [header, ...indexLines, '', '#### 完整交付详情（按整行裁剪，不截断路径）'];
  const kept = [...indexHeader];
  let currentLen = kept.join('\n').length;
  let omitted = 0;
  const reserveFooter = 64;
  for (const line of detailLines) {
    const extra = 1 + line.length;
    if (omitted === 0 && currentLen + extra + reserveFooter <= maxChars) {
      kept.push(line);
      currentLen += extra;
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    kept.push(`…（已省略 ${omitted} 行上游详情，请按任务号运行 \`fmuxctl team board list\` 查询完整路径）`);
  }
  return kept.join('\n');
}

export function renderLedgerSummary(ledger = [], { maxItems = 12 } = {}) {
  const items = Array.isArray(ledger) ? ledger : [];
  if (!items.length) return '';
  const labels = { fact: '已证实事实', decision: '关键决策', dead_end: '已否决路线/避坑', unknown: '待核查项' };
  const order = ['fact', 'decision', 'dead_end', 'unknown'];
  const lines = [];
  for (const kind of order) {
    const group = items.filter((x) => x.kind === kind).slice(-Math.max(2, Math.ceil(maxItems / 3)));
    if (!group.length) continue;
    lines.push(`- **${labels[kind]}**:`);
    for (const it of group) {
      lines.push(`  - ${oneLine(it.text, 180)}${it.source ? ` _(来源: ${it.source})_` : ''}`);
    }
  }
  return lines.join('\n');
}

export function renderProjectLedgerMarkdown({ project, ledger = [] } = {}) {
  const items = Array.isArray(ledger) ? ledger : [];
  const sections = [
    ['fact', 'Verified Facts（已证实事实）'],
    ['decision', 'Active Decisions（已拍板决策）'],
    ['dead_end', 'Dead Ends（已否决路线 · 勿重复踩坑）'],
    ['unknown', 'Open Unknowns（待核实问题）'],
  ];
  const lines = [
    `# PROJECT LEDGER — ${project?.name || 'Project'}`,
    '',
    `- **Updated**: ${new Date().toISOString()}`,
    '- **Purpose**: 结构化共享事实与避坑账本（供主 Leader、独立 Reviewer 与新拉起的 Worker 快速对齐，防止长上下文腐烂）。',
    '',
  ];
  for (const [kind, heading] of sections) {
    lines.push(`## ${heading}`);
    const list = items.filter((x) => x.kind === kind);
    if (!list.length) {
      lines.push('- *(暂无)*');
    } else {
      for (const it of list) {
        const ts = it.ts ? new Date(it.ts).toISOString().slice(0, 16).replace('T', ' ') : '';
        lines.push(`- [${it.id}] ${it.text}${it.source ? ` — _${it.source}_` : ''}${ts ? ` (${ts})` : ''}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Pure deterministic zero-token stall evaluation (Magentic-One Progress Ledger + Swarm Monitor).
export function evaluateTeamStalls({
  team,
  liveSessions = [],
  resolveIdentity,
  now = Date.now(),
  stallIdleMs = DEFAULT_STALL_IDLE_MS,
  offlineGraceMs = stallIdleMs,
}) {
  if (!team) return [];
  const hasOpenCouncils = Array.isArray(team.councils)
    && team.councils.some((c) => c && (c.status === 'open' || c.status === 'escalated'));
  if (!team.supervisorId && !hasOpenCouncils) return [];
  const autoDispatch = team.autoDispatch !== false;
  const bySid = new Map();
  const byName = new Map();
  for (const s of liveSessions) {
    const sid = resolveIdentity(s);
    if (sid) bySid.set(sid, s);
    if (s.name) byName.set(String(s.name).toLowerCase(), s);
  }
  const sup = team.supervisorId ? (bySid.get(team.supervisorId) || null) : null;

  const isSessionBusy = (s) => s && (
    s.status === 'working'
    || s.status === 'background'
    || s.status === 'blocked'
    || runningTasks(s).length > 0
    || (s.footerTaskCount || 0) > 0
    || (s.runningTasks || 0) > 0
  );
  const idleForMs = (s) => {
    if (!s || isSessionBusy(s)) return 0;
    const since = Number(s.statusSince || 0);
    return since > 0 ? Math.max(0, now - since) : stallIdleMs;
  };
  const taskById = new Map((team.tasks || []).map((t) => [String(t.id || '').toUpperCase(), t]));
  const alerts = [];

  // Pre-compute whether any assigned worker is actively busy (working/background/running tasks),
  // so we never falsely nag Lead about a council while rework workers are actively executing!
  let anyWorkerActivelyWorking = false;
  for (const t of team.tasks || []) {
    if (t.status !== 'in_progress') continue;
    const worker = (t.assigneeId && bySid.get(t.assigneeId)) || (t.assigneeName && byName.get(String(t.assigneeName).toLowerCase())) || null;
    if (worker && isSessionBusy(worker)) {
      anyWorkerActivelyWorking = true;
      break;
    }
  }

  // 1) Stalled open Council (monitored even when autoDispatch is paused for Lead recovery,
  //    but respects autoDispatch === false for Reviewer reminders and stays silent while rework workers are busy!)
  for (const c of team.councils || []) {
    if (c.status !== 'open') continue;
    const waitingOn = c.waitingOn || 'reviewer';
    if (!autoDispatch && waitingOn === 'reviewer') continue;
    if (waitingOn === 'lead' && anyWorkerActivelyWorking) continue;
    if (waitingOn === 'reviewer') {
      const slots = Array.isArray(c.reviewers) && c.reviewers.length
        ? c.reviewers.filter((r) => r && r.lastVerdictRound !== c.round)
        : [{ id: c.reviewerId, name: c.reviewerName }];
      for (const slot of slots) {
        const target = (slot.id && bySid.get(slot.id)) || (slot.name && byName.get(String(slot.name).toLowerCase())) || null;
        if (!target || target.kind === 'shell') {
          const leadTarget = (c.leadId && bySid.get(c.leadId)) || (c.leadName && byName.get(String(c.leadName).toLowerCase())) || sup;
          const useLeadDirect = Boolean(leadTarget && (!sup || leadTarget !== sup));
          if (!sup && !leadTarget) continue;
          alerts.push({
            sig: `council-offline:${c.id}:r${c.round}:${slot.name || slot.id || 'rev'}`,
            target: useLeadDirect ? 'lead' : 'supervisor',
            ...(useLeadDirect ? { session: leadTarget } : {}),
            kind: 'stall_council',
            councilId: c.id,
            summary: `商议 ${c.id}「${oneLine(c.topic, 50)}」(R${c.round}/${c.maxRounds}) 的 Reviewer (${slot.name || 'Reviewer'}) 已离线${target?.kind === 'shell' ? '（退回到 shell）' : ''}，请运行 \`fmuxctl team council respond ${c.id} "重新拉起复核"\` 重启 Reviewer，或使用 \`--escalate\` 升级人类。`,
          });
          continue;
        }
        const revSid = resolveIdentity(target);
        if (team.members?.[revSid]?.humanTakeover || team.members?.[slot.id]?.humanTakeover) continue;
        const waitSince = Math.max(Number(c.updatedAt || 0), Number(target.statusSince || 0));
        if (!isSessionBusy(target) && waitSince > 0 && now - waitSince >= stallIdleMs) {
          alerts.push({
            sig: `council-idle:${c.id}:r${c.round}:reviewer:${slot.name || revSid}`,
            target: 'reviewer',
            session: target,
            kind: 'stall_council',
            councilId: c.id,
            summary: `商议 ${c.id}「${oneLine(c.topic, 50)}」(Round ${c.round}/${c.maxRounds}) 正在等待你的裁决，请运行 \`fmuxctl team council verdict ${c.id} --verdict approve|revise|escalate "<依据>"\`。`,
          });
        }
      }
      continue;
    }
    const leadTarget = (c.leadId && bySid.get(c.leadId)) || (c.leadName && byName.get(String(c.leadName).toLowerCase())) || sup;
    if (!leadTarget) continue;
    const waitSince = Math.max(Number(c.updatedAt || 0), Number(leadTarget.statusSince || 0));
    if (!isSessionBusy(leadTarget) && waitSince > 0 && now - waitSince >= stallIdleMs) {
      alerts.push({
        sig: `council-idle:${c.id}:r${c.round}:lead`,
        target: 'lead',
        session: leadTarget,
        kind: 'stall_council',
        councilId: c.id,
        summary: `商议 ${c.id}「${oneLine(c.topic, 50)}」(Round ${c.round}/${c.maxRounds}) 正在等待主 Leader 回应 Reviewer 意见，请运行 \`fmuxctl team council respond ${c.id} "<回应>"\`。`,
      });
    }
  }

  // Remaining checks require an online Supervisor.
  if (!sup) return alerts;

  // 1b) Stalled planning proposition (Lead idle >= stallIdleMs without opening Plan Council)
  const prop = team.activeProposition;
  if (prop && prop.stage === 'planning' && !prop.planCouncilId) {
    const planSince = Math.max(Number(prop.startedAt || 0), Number(sup.statusSince || 0));
    if (!isSessionBusy(sup) && planSince > 0 && now - planSince >= stallIdleMs) {
      alerts.push({
        sig: `prop-planning-stall:${prop.id}:${prop.startedAt || 0}`,
        target: 'supervisor',
        kind: 'stall_council',
        summary: `命题 ${prop.id}「${oneLine(prop.prompt, 48)}」停留在 PLANNING 阶段已超时且尚未进入双 Leader 方案评审，请输出完整方案或运行 \`fmuxctl team council open --phase plan --gate-project "<议题>" --brief "<方案>"\` 解锁。`,
      });
    }
  }

  if (!autoDispatch) return alerts;

  // 2) Stalled in_progress task where assigned worker is idle > stallIdleMs OR offline > offlineGraceMs (P1 #40)
  for (const t of team.tasks || []) {
    if (t.status !== 'in_progress') continue;
    const worker = (t.assigneeId && bySid.get(t.assigneeId)) || (t.assigneeName && byName.get(String(t.assigneeName).toLowerCase())) || null;
    if (worker && isSessionBusy(worker)) {
      anyWorkerActivelyWorking = true;
      continue;
    }
    if (!worker) {
      const offlineSince = Number(t.assigneeOfflineSince || 0);
      if (offlineSince > 0 && now - offlineSince >= offlineGraceMs) {
        const mins = Math.max(1, Math.round((now - offlineSince) / 60000));
        const nameLabel = t.assigneeName || t.assigneeId || 'unknown';
        alerts.push({
          sig: `worker-offline:${t.id}:${t.rounds || 0}`,
          target: 'supervisor',
          kind: 'stall_worker_offline',
          taskId: t.id,
          workerName: nameLabel,
          summary: `任务 ${t.id}「${oneLine(t.title, 48)}」状态为 IN_PROGRESS，但执行者 @${nameLabel} 已失联约 ${mins} 分钟；请核实是否需重新派单或恢复会话。`,
        });
      }
      continue;
    }
    const member = team.members?.[t.assigneeId] || team.members?.[resolveIdentity(worker)];
    if (member?.humanTakeover) continue;
    const quietSince = Math.max(Number(t.updatedAt || 0), Number(member?.lastDispatchedAt || 0), Number(worker.statusSince || 0));
    if (quietSince > 0 && now - quietSince >= stallIdleMs) {
      const mins = Math.max(1, Math.round((now - quietSince) / 60000));
      alerts.push({
        sig: `worker-stall:${t.id}:${t.rounds || 0}`,
        target: 'supervisor',
        kind: 'stall_worker',
        taskId: t.id,
        workerName: worker.name,
        summary: `任务 ${t.id}「${oneLine(t.title, 48)}」状态为 IN_PROGRESS，但 @${worker.name} 已空闲约 ${mins} 分钟未汇报；请 \`fmuxctl team inspect ${worker.name}\` 核查是否已完工、报错或需重置。`,
      });
    }
  }

  // Alert Supervisor about review/unblocked backlog when Supervisor is idle >= threshold,
  // OR when Supervisor is waiting in `background` (`team wait`) with zero active workers remaining.
  const supWaitIdle = sup.status === 'background' && !anyWorkerActivelyWorking
    && Number(sup.statusSince || 0) > 0 && (now - Number(sup.statusSince || 0)) >= stallIdleMs;
  if (idleForMs(sup) >= stallIdleMs || supWaitIdle) {
    // 3) Unreviewed `review` tasks waiting while Supervisor sits idle
    for (const t of team.tasks || []) {
      if (t.status !== 'review') continue;
      if (now - Number(t.updatedAt || 0) < stallIdleMs) continue;
      alerts.push({
        sig: `review-stall:${t.id}:${t.updatedAt || 0}`,
        target: 'supervisor',
        kind: 'stall_review',
        taskId: t.id,
        workerName: t.assigneeName || '',
        summary: `任务 ${t.id}「${oneLine(t.title, 48)}」已提交待审 (REVIEW) 超过 ${Math.max(1, Math.round((now - (t.updatedAt || now)) / 60000))} 分钟，请验收后 \`team board done ${t.id}\` 或退回返工。`,
      });
    }

    // 4) Unblocked `todo` tasks whose dependsOn are all `done` (and not council-locked)
    const gatedTaskIds = new Set();
    let projectGated = false;
    for (const c of team.councils || []) {
      if ((c.status === 'open' || c.status === 'escalated') && c.hardGate !== false) {
        if (c.gateProject) projectGated = true;
        for (const tid of c.taskIds || []) gatedTaskIds.add(String(tid).toUpperCase());
      }
    }
    if (!projectGated) {
      for (const t of team.tasks || []) {
        if (t.status !== 'todo') continue;
        if (gatedTaskIds.has(String(t.id).toUpperCase())) continue;
        const deps = t.dependsOn || [];
        if (!deps.length) continue;
        const allDone = deps.every((d) => taskById.get(String(d).toUpperCase())?.status === 'done');
        if (!allDone) continue;
        const readySince = Number(t.unblockedAt || t.updatedAt || 0);
        if (readySince > 0 && now - readySince >= stallIdleMs) {
          alerts.push({
            sig: `unblocked-todo:${t.id}:${readySince}`,
            target: 'supervisor',
            kind: 'stall_unblocked',
            taskId: t.id,
            workerName: t.assigneeName || '',
            summary: `下游任务 ${t.id}「${oneLine(t.title, 48)}」的全部前置依赖 (${deps.join(',')}) 已完成，处于 READY 待派发状态，请立即 \`fmuxctl team assign\` 推进。`,
          });
        }
      }
    }
  }

  return alerts;
}
