import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { oneLine } from '../util.mjs';

const execFileAsync = promisify(execFile);

async function runGit(cwd, args, timeout = 3000) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout, maxBuffer: 512 * 1024 });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

async function collectGitSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const isGit = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (isGit !== 'true') return null;
  const [branch, headSha, headSubject, statusPorcelain, wtRaw] = await Promise.all([
    runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(cwd, ['rev-parse', '--short', 'HEAD']),
    runGit(cwd, ['log', '-1', '--format=%s']),
    runGit(cwd, ['status', '--porcelain']),
    runGit(cwd, ['worktree', 'list', '--porcelain']),
  ]);
  const statusLines = statusPorcelain ? statusPorcelain.split('\n').filter(Boolean) : [];
  const dirtyFiles = statusLines.slice(0, 30).map((l) => l.trim());
  const worktrees = [];
  for (const line of (wtRaw ? wtRaw.split('\n') : [])) {
    if (line.startsWith('worktree ')) worktrees.push(line.slice('worktree '.length).trim());
  }
  return {
    branch: branch || '',
    headSha: headSha || '',
    headSubject: oneLine(headSubject || '', 120),
    dirtyCount: statusLines.length,
    dirtyFiles,
    worktrees: worktrees.slice(0, 12),
  };
}

function collectTeamSnapshot(teamCoordinator, projectId) {
  if (!teamCoordinator || !projectId) {
    return {
      openTasks: [],
      recentlyDone: [],
      openCouncils: [],
      escalatedCouncils: [],
      openEscalations: [],
      autorunDecisions: [],
      ledgerExcerpt: '',
    };
  }
  const team = teamCoordinator.getTeam?.(projectId);
  if (!team) {
    return {
      openTasks: [],
      recentlyDone: [],
      openCouncils: [],
      escalatedCouncils: [],
      openEscalations: [],
      autorunDecisions: [],
      ledgerExcerpt: '',
    };
  }
  const tasks = Array.isArray(team.tasks) ? team.tasks : [];
  const openTasks = tasks
    .filter((t) => t && t.status !== 'done' && t.status !== 'cancelled')
    .slice(0, 20)
    .map((t) => ({
      id: t.id,
      status: t.status,
      title: oneLine(t.title || '', 100),
      assignee: t.assigneeName || t.assigneeId || '',
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
    }));
  const recentlyDone = tasks
    .filter((t) => t && t.status === 'done')
    .slice(-5)
    .map((t) => ({
      id: t.id,
      title: oneLine(t.title || '', 90),
      artifact: t.artifact || '',
      evidence: oneLine(t.evidence || '', 90),
    }));
  const councils = Array.isArray(team.councils) ? team.councils : [];
  const openCouncils = councils
    .filter((c) => c && c.status === 'open')
    .map((c) => ({ id: c.id, phase: c.phase, round: c.round, maxRounds: c.maxRounds, topic: oneLine(c.topic || '', 80) }));
  const escalatedCouncils = councils
    .filter((c) => c && c.status === 'escalated')
    .map((c) => ({ id: c.id, phase: c.phase, topic: oneLine(c.topic || '', 80) }));
  const openEscalations = (Array.isArray(team.escalations) ? team.escalations : [])
    .filter((e) => e && !e.resolved)
    .map((e) => ({ id: e.id, from: e.from || '', question: oneLine(e.question || '', 120) }));
  const autorunDecisions = (Array.isArray(team.autorun?.autonomousDecisions) ? team.autorun.autonomousDecisions : [])
    .slice(-8)
    .map((d) => ({ at: d.at || 0, kind: d.kind || '', summary: oneLine(d.summary || '', 140) }));

  const ledgerEntries = Array.isArray(team.ledger) ? team.ledger : [];
  const ledgerLines = ledgerEntries.slice(-20).map((e) => `- [${e.kind || 'fact'}] ${oneLine(e.text || '', 180)}`);
  const ledgerExcerpt = ledgerLines.join('\n').slice(0, 2500);

  return {
    openTasks,
    recentlyDone,
    openCouncils,
    escalatedCouncils,
    openEscalations,
    autorunDecisions,
    ledgerExcerpt,
  };
}

function collectGpuSnapshot(gpuRegistry, { projectId = '', teamCoordinator = null, sessionName = '' } = {}) {
  if (!gpuRegistry || typeof gpuRegistry.snapshot !== 'function') {
    return { activeLeases: [], liveJobs: [] };
  }
  const snap = gpuRegistry.snapshot();
  const team = projectId && teamCoordinator ? teamCoordinator.getTeam?.(projectId) : null;
  const memberNames = new Set(
    [
      sessionName,
      ...Object.values(team?.members || {}).map((m) => m?.name || ''),
    ].filter(Boolean).map((x) => x.toLowerCase()),
  );
  const leases = (snap.leases || []).filter((l) => {
    if (!l || l.expired || l.status === 'done' || l.status === 'stopped') return false;
    if (projectId && l.projectId && l.projectId === projectId) return true;
    if (l.session && memberNames.has(String(l.session).toLowerCase())) return true;
    return false;
  });
  const matchedJobIds = new Set(leases.map((l) => String(l.jobId || '')).filter(Boolean));
  const liveJobs = [];
  for (const j of snap.gongjiJobs || []) {
    if (matchedJobIds.has(String(j.taskId || ''))) {
      liveJobs.push({ cluster: 'gongji', jobId: String(j.taskId), name: j.name, status: j.status, gpus: j.gpuCount, model: j.model });
    }
  }
  for (const j of snap.hetaoJobs || []) {
    if (matchedJobIds.has(String(j.jobId || ''))) {
      liveJobs.push({ cluster: 'hetao', jobId: String(j.jobId), name: j.name, status: j.status, gpus: j.gpuCount, model: j.model });
    }
  }
  for (const j of snap.huaweiJobs || []) {
    if (matchedJobIds.has(String(j.jobId || ''))) {
      liveJobs.push({ cluster: 'huawei', jobId: String(j.jobId), name: j.name, status: j.status, gpus: j.gpuCount, model: j.model });
    }
  }
  for (const j of snap.volcJobs || []) {
    if (matchedJobIds.has(String(j.jobId || ''))) {
      liveJobs.push({ cluster: 'volc', jobId: String(j.jobId), name: j.name, status: j.status, gpus: j.gpuCount, model: j.model });
    }
  }
  return {
    activeLeases: leases.map((l) => ({
      id: l.id,
      cluster: l.cluster,
      jobId: l.jobId || '',
      gpus: l.gpus,
      model: l.model || '',
      session: l.session || '',
      task: oneLine(l.task || '', 100),
    })),
    liveJobs,
  };
}

export function renderHandoffSnapshotMarkdown(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const lines = ['## 机器权威现场快照（系统确定性采集，免人工复述）'];
  if (snapshot.checkpointPath) {
    lines.push(`- 快照文件：\`${snapshot.checkpointPath}\``);
  }
  if (snapshot.contextHealth) {
    const h = snapshot.contextHealth;
    const tokStr = h.contextTokens && h.effectiveWindow
      ? `${Math.round(h.contextTokens / 1000)}k/${Math.round(h.effectiveWindow / 1000)}k (${Math.round((h.ratio || 0) * 100)}%)`
      : `turns=${h.turnCount || 0}`;
    lines.push(`- 上下文健康度：\`${h.pressure || 'ok'}\` · ${tokStr}`);
  }
  if (snapshot.git) {
    const g = snapshot.git;
    lines.push(`- Git：分支 \`${g.branch}\` @ \`${g.headSha}\`（${g.headSubject}），未提交变更 \`${g.dirtyCount}\` 处`);
    if (g.dirtyFiles?.length) {
      lines.push(`  - 变更摘要：${g.dirtyFiles.slice(0, 12).map((f) => `\`${f}\``).join(', ')}${g.dirtyCount > 12 ? ` …(+${g.dirtyCount - 12})` : ''}`);
    }
  }
  const t = snapshot.tasks || {};
  if (t.openTasks?.length) {
    lines.push(`- 未完成任务 (${t.openTasks.length})：`);
    for (const item of t.openTasks.slice(0, 10)) {
      lines.push(`  - \`${item.id}\` [${item.status}] ${item.title}${item.assignee ? ` (@${item.assignee})` : ''}${item.dependsOn?.length ? ` depends=${item.dependsOn.join(',')}` : ''}`);
    }
  } else {
    lines.push('- 未完成任务：0');
  }
  if (t.recentlyDone?.length) {
    lines.push(`- 最近完成任务：${t.recentlyDone.map((x) => `\`${x.id}\`${x.artifact ? `(${x.artifact})` : ''}`).join('、')}`);
  }
  const gpu = snapshot.gpu || {};
  if (gpu.activeLeases?.length || gpu.liveJobs?.length) {
    lines.push(`- 本项目活跃 GPU 作业/租约：`);
    for (const l of gpu.activeLeases || []) {
      lines.push(`  - [${l.cluster}] ${l.jobId || l.id} · GPU:${(l.gpus || []).join(',')} ${l.model} (${l.session || '-'}): ${l.task}`);
    }
  } else {
    lines.push('- 本项目活跃 GPU 租约：0');
  }
  const c = snapshot.councilsAndEscalations || {};
  if (c.openCouncils?.length || c.escalatedCouncils?.length || c.openEscalations?.length) {
    lines.push(`- 活跃商议/升级：open=${c.openCouncils?.length || 0}, escalated=${c.escalatedCouncils?.length || 0}, openEscalations=${c.openEscalations?.length || 0}`);
  }
  if (snapshot.ledger) {
    lines.push(`- 共享备忘（LEDGER 近期条目）：\n${snapshot.ledger}`);
  }
  return lines.join('\n');
}

// Deterministically capture objective project/session state before handoff (strictly ZERO SHA256).
export async function buildHandoffSnapshot({
  session,
  project = null,
  teamCoordinator = null,
  gpuRegistry = null,
  health = null,
  handoverId = '',
  persist = true,
} = {}) {
  const cwd = project?.rootCwd || session?.cwd || '';
  const git = await collectGitSnapshot(cwd);
  const teamSnap = collectTeamSnapshot(teamCoordinator, project?.id || '');
  const gpu = collectGpuSnapshot(gpuRegistry, {
    projectId: project?.id || '',
    teamCoordinator,
    sessionName: session?.name || '',
  });
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;

  const snapshot = {
    schemaVersion: 1,
    handoverId: handoverId || '',
    capturedAt: now.toISOString(),
    sourceSession: session?.name || '',
    projectId: project?.id || '',
    projectName: project?.name || '',
    cwd,
    git,
    tasks: {
      openTasks: teamSnap.openTasks,
      recentlyDone: teamSnap.recentlyDone,
    },
    gpu,
    councilsAndEscalations: {
      openCouncils: teamSnap.openCouncils,
      escalatedCouncils: teamSnap.escalatedCouncils,
      openEscalations: teamSnap.openEscalations,
      autorunDecisions: teamSnap.autorunDecisions,
    },
    ledger: teamSnap.ledgerExcerpt,
    contextHealth: health ? {
      pressure: health.pressure,
      contextTokens: health.contextTokens ?? null,
      effectiveWindow: health.effectiveWindow ?? null,
      ratio: health.ratio ?? null,
      tokenSource: health.tokenSource || 'none',
      turnCount: health.turnCount || 0,
    } : null,
    checkpointPath: '',
  };

  let checkpointPath = '';
  if (persist && cwd && fs.existsSync(cwd)) {
    try {
      const dir = path.join(cwd, '.fmux');
      fs.mkdirSync(dir, { recursive: true });
      const suffix = handoverId ? `${stamp}-${handoverId.replace(/[^a-zA-Z0-9_-]/g, '')}` : stamp;
      checkpointPath = path.join(dir, `handoff-checkpoint-${suffix}.json`);
      snapshot.checkpointPath = checkpointPath;
      fs.writeFileSync(checkpointPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    } catch {
      checkpointPath = '';
    }
  }

  const markdown = renderHandoffSnapshotMarkdown(snapshot);
  return { checkpointPath, snapshot, markdown };
}
