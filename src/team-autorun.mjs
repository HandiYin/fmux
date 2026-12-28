import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runningTasks } from './agy-tasks.mjs';
import { oneLine } from './util.mjs';
import { isPassiveTeamWaitTask } from './web/handoff-coordinator.mjs';

const execFileAsync = promisify(execFile);

export const AUTORUN_STATES = new Set([
  'off',
  'running',
  'paused',
  'converged',
  'plateau',
  'deadline',
  'max_waves',
  'stuck',
  'hard_block',
  'stopped',
]);

export const DEFAULT_AUTORUN_HOURS = 8;
export const DEFAULT_AUTORUN_MAX_WAVES = 6;
export const DEFAULT_AUTORUN_IDLE_NUDGE_MS = 3 * 60 * 1000;
export const DEFAULT_AUTORUN_TRAINING_HEARTBEAT_MS = 25 * 60 * 1000;
export const DEFAULT_STALE_LEASE_MS = 30 * 60 * 1000;

const HARD_BLOCK_TAG_RE = /\[HARD_BLOCK\]|--hard-block\b/i;
const HARD_REDLINE_RE = /(?:删除(?:NAS)?原始数据|rm\s+-rf\s+\/|force\s*push|push\s+--force|合并(?:到)?主干|merge\s+pr\s+to\s+main|集群全挂|所有集群不可用|硬件故障|缺(?:少|失)外部凭证|missing\s+credential|token\s*失效|api\s*key\s*缺失|数据造假|伪造验收|fabricat(?:ed|ing)\s+metric|unauthorized\s+access)/i;
const COMMIT_PR_DESTRUCTIVE_RE = /(?:安全漏洞|密钥泄露|secret\s+leak|破坏性|数据丢失|丢失风险|业务数据|data\s+loss|force\s*push|breaking\s+security|越权|注入漏洞|\bP0\b)/i;

export function defaultAutorunState() {
  return {
    enabled: false,
    state: 'off',
    mode: 'engineering',
    goal: '',
    goalVersion: 1,
    metricName: '',
    metricDirection: 'min',
    targetValue: null,
    minDelta: 0.001,
    plateauPatience: 2,
    startedAt: 0,
    updatedAt: 0,
    deadlineAt: 0,
    maxWaves: DEFAULT_AUTORUN_MAX_WAVES,
    waveCount: 0,
    waves: [],
    noGainStreak: 0,
    bestVerifiedValue: null,
    nudgeCount: 0,
    maxConsecutiveNudges: 3,
    idleNudgeMs: DEFAULT_AUTORUN_IDLE_NUDGE_MS,
    trainingHeartbeatMs: DEFAULT_AUTORUN_TRAINING_HEARTBEAT_MS,
    lastTrainingHeartbeatAt: 0,
    lastProgressAt: 0,
    lastNudgeAt: 0,
    maxAutoHandoffs: 3,
    handoffCount: 0,
    allowCommit: true,
    allowPush: false,
    softCouncilPolicy: 'conservative_or_parallel',
    lastProgressSig: '',
    autonomousDecisions: [],
    stopReason: '',
    digestPath: '',
    stoppedAt: 0,
  };
}

export function normalizeAutorunState(raw) {
  const base = defaultAutorunState();
  if (!raw || typeof raw !== 'object') return base;
  const out = { ...base, ...raw };
  if (!AUTORUN_STATES.has(out.state)) out.state = 'off';
  out.enabled = out.state === 'running';
  out.mode = out.metricName ? 'metric' : (out.mode === 'metric' ? 'metric' : 'engineering');
  out.metricDirection = (out.metricDirection === 'max' || out.metricDirection === 'higher') ? 'max' : 'min';
  out.goalVersion = Number.isFinite(Number(out.goalVersion)) && Number(out.goalVersion) >= 1 ? Math.floor(Number(out.goalVersion)) : 1;
  if (!Array.isArray(out.waves)) out.waves = [];
  if (!Array.isArray(out.autonomousDecisions)) out.autonomousDecisions = [];
  return out;
}

// Strict fail-closed escalation classifier shared by ALL Council escalation entry points.
export function classifyCouncilEscalation({
  council = null,
  summary = '',
  reviewerHardBlock = false,
  isCommitPr = false,
} = {}) {
  const clean = String(summary || '').trim();
  if (reviewerHardBlock) return { kind: 'hard_block', reason: 'explicit_hard_block_verdict' };
  if (HARD_BLOCK_TAG_RE.test(clean)) return { kind: 'hard_block', reason: 'explicit_hard_block_tag' };
  // Fail-closed on empty or unexplained escalation reasons!
  if (clean.length < 20) return { kind: 'hard_block', reason: 'empty_or_unexplained_escalation' };
  if (HARD_REDLINE_RE.test(clean)) return { kind: 'hard_block', reason: 'hard_safety_redline_matched' };
  const commitPrPhase = isCommitPr
    || council?.phase === 'commit_pr'
    || /commit|pr/i.test(String(council?.triggerSource || council?.triggerReason || ''));
  if (commitPrPhase && COMMIT_PR_DESTRUCTIVE_RE.test(clean)) {
    return { kind: 'hard_block', reason: 'commit_pr_destructive_or_security_p0' };
  }
  return { kind: 'soft_dispute', reason: 'reversible_design_or_hyperparam_dispute' };
}

export function getByDotPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, dotPath)) return obj[dotPath];
  const parts = String(dotPath).split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

// Validate that `evidencePath` exists, is a non-empty regular file, and resolves strictly inside `projectRoot`.
export function validateProjectEvidencePath(projectRoot, evidencePath) {
  const rootRaw = String(projectRoot || '').trim();
  const evRaw = String(evidencePath || '').trim();
  if (!rootRaw) throw Object.assign(new Error('项目根目录未配置，无法校验产物路径'), { status: 400 });
  if (!evRaw) throw Object.assign(new Error('必须提供项目内的验收/评测产物路径 (--evidence)'), { status: 400 });

  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(rootRaw));
  } catch {
    throw Object.assign(new Error(`项目根目录不存在: ${rootRaw}`), { status: 400 });
  }
  const candidate = path.isAbsolute(evRaw) ? path.resolve(evRaw) : path.resolve(rootReal, evRaw);
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    throw Object.assign(new Error(`产物文件不存在: ${evRaw}`), { status: 400 });
  }
  const rel = path.relative(rootReal, realFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error(`产物文件必须位于项目目录内 (${rootReal})，拒绝外部路径: ${evRaw}`), { status: 400 });
  }
  const st = fs.statSync(realFile);
  if (!st.isFile() || st.size <= 0) {
    throw Object.assign(new Error(`产物必须是非空普通文件: ${evRaw}`), { status: 400 });
  }
  return { realPath: realFile, relativePath: rel, size: st.size };
}

// Read persisted evaluator record identity (`evalRecordId`) & verified numeric metric from a JSON/JSONL artifact.
// Strictly ZERO content hashing / ZERO SHA256.
export function normalizeMetricDirection(dir = 'min') {
  const s = String(dir || 'min').trim().toLowerCase();
  return (s === 'max' || s === 'higher' || s === 'up') ? 'max' : 'min';
}

export function extractEvalRecordAndMetric(evidenceRealPath, metricName = '') {
  const raw = fs.readFileSync(evidenceRealPath, 'utf8').trim();
  if (!raw) throw Object.assign(new Error('评测产物文件内容为空'), { status: 400 });
  let obj = null;
  try {
    obj = JSON.parse(raw);
  } catch {
    // Try JSONL (last valid JSON object line)
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed;
          break;
        }
      } catch {
        // continue
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw Object.assign(new Error('指标模式评测产物必须是有效 JSON 或 JSONL 对象'), { status: 400 });
  }

  const jobId = String(
    obj.job_id ?? obj.jobId ?? obj.evaluator_job_id ?? obj.evaluatorJobId
    ?? obj.meta?.job_id ?? obj.meta?.jobId ?? '',
  ).trim();
  const evalId = String(
    obj.evalRecordId ?? obj.eval_record_id
    ?? obj.evaluation_id ?? obj.evaluationId ?? obj.eval_id ?? obj.evalId
    ?? obj.run_id ?? obj.runId ?? obj.meta?.evalRecordId ?? obj.meta?.evaluation_id ?? obj.meta?.eval_id ?? '',
  ).trim();
  const evalRecordId = (jobId && evalId && !evalId.includes(':')) ? `${jobId}:${evalId}` : (evalId || jobId);
  if (!evalRecordId) {
    throw Object.assign(
      new Error('指标模式评测产物缺少持久化记录身份字段（需含 evalRecordId / evaluation_id / eval_id / run_id 或 job_id）'),
      { status: 400 },
    );
  }

  let verifiedValue = null;
  if (metricName) {
    let val = getByDotPath(obj, metricName);
    if (val === undefined && obj.metrics && typeof obj.metrics === 'object') {
      val = getByDotPath(obj.metrics, metricName);
    }
    const num = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() !== '' ? Number(val) : NaN);
    if (!Number.isFinite(num)) {
      throw Object.assign(new Error(`评测产物中未找到有效数值指标字段 "${metricName}"`), { status: 400 });
    }
    verifiedValue = num;
  }
  return { ok: true, evalRecordId, verifiedValue, jobId, evalId };
}

export function isMetricTargetMet(value, targetValue, direction = 'min') {
  if (!Number.isFinite(Number(value)) || targetValue === null || targetValue === undefined || !Number.isFinite(Number(targetValue))) {
    return false;
  }
  return normalizeMetricDirection(direction) === 'max' ? Number(value) >= Number(targetValue) : Number(value) <= Number(targetValue);
}

export function computeMetricImprovement(prevBest, currentValue, direction = 'min') {
  if (prevBest === null || prevBest === undefined || !Number.isFinite(Number(prevBest))) {
    return Infinity; // First verified wave is always a baseline gain
  }
  return normalizeMetricDirection(direction) === 'max'
    ? (Number(currentValue) - Number(prevBest))
    : (Number(prevBest) - Number(currentValue));
}

// Detect whether the project has active GPU training or non-wait substantive background compute.
// Automatically excludes stale remote leases whose jobId vanished from liveJobs and had no heartbeat >30min.
export function detectProjectTrainingStatus({
  projectId = '',
  team = null,
  liveSessions = [],
  gpuSnapshot = null,
  now = Date.now(),
  staleLeaseMs = DEFAULT_STALE_LEASE_MS,
} = {}) {
  const activeGpuJobIds = [];
  const activeLeases = [];
  const staleLeases = [];
  const memberNames = new Set(
    Object.values(team?.members || {})
      .filter((m) => m && !m.retired)
      .map((m) => String(m.name || '').toLowerCase())
      .filter(Boolean),
  );

  if (gpuSnapshot && typeof gpuSnapshot === 'object') {
    const liveGongji = new Set((gpuSnapshot.gongjiJobs || []).map((j) => String(j.taskId || '')).filter(Boolean));
    const liveVolc = new Set((gpuSnapshot.volcJobs || []).map((j) => String(j.jobId || '')).filter(Boolean));
    const liveHetao = new Set((gpuSnapshot.hetaoJobs || []).map((j) => String(j.jobId || '')).filter(Boolean));

    const gongjiPolledOk = Boolean(gpuSnapshot.gongjiPolledAt && !gpuSnapshot.gongjiError);
    const volcPolledOk = Boolean(gpuSnapshot.volcPolledAt && !gpuSnapshot.volcError);
    const hetaoPolledOk = Boolean(gpuSnapshot.hetaoPolledAt && !gpuSnapshot.hetaoError);

    for (const l of gpuSnapshot.leases || []) {
      if (!l || l.expired || l.status === 'done' || l.status === 'stopped') continue;
      const belongs = (projectId && l.projectId === projectId)
        || (l.session && memberNames.has(String(l.session).toLowerCase()));
      if (!belongs) continue;

      const jid = String(l.jobId || '').trim();
      const ageSinceUpdate = Math.max(0, now - Number(l.updatedAt || l.startedAt || 0));
      let isStale = false;
      if (jid && ageSinceUpdate > staleLeaseMs) {
        if (l.cluster === 'gongji' && gongjiPolledOk && !liveGongji.has(jid)) isStale = true;
        if (l.cluster === 'volc' && volcPolledOk && !liveVolc.has(jid)) isStale = true;
        if (l.cluster === 'hetao' && hetaoPolledOk && !liveHetao.has(jid)) isStale = true;
      }
      if (isStale) {
        staleLeases.push(l);
      } else {
        activeLeases.push(l);
        activeGpuJobIds.push(`${l.cluster}:${jid || l.id}`);
      }
    }
  }

  let hasSubstantiveBgTask = false;
  for (const s of liveSessions || []) {
    if (!s || s.dormant || s.kind === 'shell') continue;
    const isMember = memberNames.has(String(s.name || '').toLowerCase());
    if (!isMember) continue;
    const substantive = runningTasks(s).filter((t) => !isPassiveTeamWaitTask(t));
    if (substantive.length > 0) {
      hasSubstantiveBgTask = true;
      break;
    }
  }

  return {
    busyTraining: activeLeases.length > 0 || hasSubstantiveBgTask,
    activeGpuJobIds: [...new Set(activeGpuJobIds)].sort(),
    activeLeases,
    staleLeases,
    hasSubstantiveBgTask,
  };
}

// Standalone / non-Lead session training detector (matches leases by session name + substantive non-wait tasks).
export function detectSessionTrainingStatus({
  session = null,
  gpuSnapshot = null,
  now = Date.now(),
  staleLeaseMs = DEFAULT_STALE_LEASE_MS,
} = {}) {
  const activeGpuJobIds = [];
  const activeLeases = [];
  const staleLeases = [];
  const sName = String(session?.name || '').trim().toLowerCase();

  if (sName && gpuSnapshot && typeof gpuSnapshot === 'object') {
    const liveGongji = new Set((gpuSnapshot.gongjiJobs || []).map((j) => String(j.taskId || '')).filter(Boolean));
    const liveVolc = new Set((gpuSnapshot.volcJobs || []).map((j) => String(j.jobId || '')).filter(Boolean));
    const liveHetao = new Set((gpuSnapshot.hetaoJobs || []).map((j) => String(j.jobId || '')).filter(Boolean));

    const gongjiPolledOk = Boolean(gpuSnapshot.gongjiPolledAt && !gpuSnapshot.gongjiError);
    const volcPolledOk = Boolean(gpuSnapshot.volcPolledAt && !gpuSnapshot.volcError);
    const hetaoPolledOk = Boolean(gpuSnapshot.hetaoPolledAt && !gpuSnapshot.hetaoError);

    for (const l of gpuSnapshot.leases || []) {
      if (!l || l.expired || l.status === 'done' || l.status === 'stopped') continue;
      if (String(l.session || '').trim().toLowerCase() !== sName) continue;
      const jid = String(l.jobId || '').trim();
      const ageSinceUpdate = Math.max(0, now - Number(l.updatedAt || l.startedAt || 0));
      let isStale = false;
      if (jid && ageSinceUpdate > staleLeaseMs) {
        if (l.cluster === 'gongji' && gongjiPolledOk && !liveGongji.has(jid)) isStale = true;
        if (l.cluster === 'volc' && volcPolledOk && !liveVolc.has(jid)) isStale = true;
        if (l.cluster === 'hetao' && hetaoPolledOk && !liveHetao.has(jid)) isStale = true;
      }
      if (isStale) {
        staleLeases.push(l);
      } else {
        activeLeases.push(l);
        activeGpuJobIds.push(`${l.cluster}:${jid || l.id}`);
      }
    }
  }

  const substantive = session ? runningTasks(session).filter((t) => !isPassiveTeamWaitTask(t)) : [];
  const hasSubstantiveBgTask = substantive.length > 0;
  return {
    busyTraining: activeLeases.length > 0 || hasSubstantiveBgTask,
    activeGpuJobIds: [...new Set(activeGpuJobIds)].sort(),
    activeLeases,
    staleLeases,
    hasSubstantiveBgTask,
  };
}

export async function readGitHeadSummary(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { headSha: '', dirtyCount: 0 };
  try {
    const [headRes, statusRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd, timeout: 2500 }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['status', '--porcelain'], { cwd, timeout: 2500 }).catch(() => ({ stdout: '' })),
    ]);
    const headSha = String(headRes.stdout || '').trim();
    const dirtyCount = String(statusRes.stdout || '').trim()
      ? String(statusRes.stdout).trim().split('\n').filter(Boolean).length
      : 0;
    return { headSha, dirtyCount };
  } catch {
    return { headSha: '', dirtyCount: 0 };
  }
}

// Objective external state fingerprint (strictly ZERO SHA256).
// LLM self-reported waves or ledger edits without verified external progress CANNOT reset nudgeCount.
export function computeObjectiveProgressSig({
  gitHeadSha = '',
  dirtyCount = 0,
  team = null,
  autorun = null,
  activeGpuJobIds = [],
} = {}) {
  const doneVerified = (Array.isArray(team?.tasks) ? team.tasks : [])
    .filter((t) => t && t.status === 'done' && (
      t.artifact
      || (Array.isArray(t.artifacts) && t.artifacts.some((a) => String(a || '').trim().length > 0))
      || t.evidence
    ))
    .map((t) => t.id)
    .sort()
    .join(',');
  const ar = autorun || team?.autorun;
  const verifiedWaves = (Array.isArray(ar?.waves) ? ar.waves : [])
    .map((w) => `${w.waveId}:${w.evalRecordId || w.evidenceRel || ''}:${w.verifiedValue ?? ''}`)
    .join(',');
  const gpuSig = [...activeGpuJobIds].sort().join(',');
  return `${gitHeadSha}|${dirtyCount}|${doneVerified}|${gpuSig}|${verifiedWaves}`;
}

export function buildSessionAutorunProtocol(autorun, session = null) {
  if (!autorun || autorun.state !== 'running') return '';
  const sessName = session?.name || '';
  const sessFlag = sessName ? ` --session ${sessName}` : '';
  const remainMin = autorun.deadlineAt ? Math.max(0, Math.round((autorun.deadlineAt - Date.now()) / 60000)) : 0;
  const metricLine = autorun.mode === 'metric'
    ? `- **数值收敛模式**：指标 \`${autorun.metricName}\`（方向 \`${autorun.metricDirection}\`，目标 \`${autorun.targetValue}\`，最小改善 \`${autorun.minDelta}\`，平台期耐心 \`${autorun.plateauPatience}\` 波）。每波必须产出工作目录内带持久化 \`evaluation_id\`/\`job_id\` 的 JSON 评测产物并上报 \`fmuxctl autorun wave${sessFlag} --wave-id <id> --evidence <path> "<结论>"\`。`
    : `- **工程推进模式**：每波产出验证产物（测试日志/报告）后可上报 \`fmuxctl autorun wave${sessFlag} --wave-id <id> --evidence <path> "<结论>"\`（无需伪造数值）。`;
  return [
    `<SESSION_AUTORUN_ACTIVE session="${sessName}" mode="${autorun.mode}" waves="${autorun.waveCount}/${autorun.maxWaves}" remain_min="${remainMin}">`,
    `**⚡ AUTORUN 无人值守自治模式已开启（独立会话：${sessName || '当前会话'}）**`,
    `- **设定目标**：${autorun.goal || '持续自主推进直至收敛或完成'}`,
    '1. **禁止向人类提开放式选择题**：用户正在休息或离开，默认不要停下来问「要不要做 / 选方案 A 还是 B」；遇到可逆工程或超参选择，直接选最稳健、可回滚的方案持续推进并用实际运行/测试数据验证。',
    '2. **算力与训练铁律**：涉及训练优先上共绩多卡并行（默认 4×5090 DDP 起步、GPU Util ≥85%）、遵循收敛早停 + 中间优质 ckpt 先行 + 动态调权，训练期并行写好下游评测/下一波代码。',
    '3. **安全硬红线**：严禁删除 NAS 原始数据、严禁 `git push --force` 或合并主干 PR、严禁给外部人员发飞书消息；仅遇不可恢复硬阻塞（集群全挂/缺外部凭证/硬件故障）才停机并在回复中标明 `[HARD_BLOCK]`。',
    metricLine,
    `4. **优雅收口**：达成目标后运行 \`fmuxctl autorun finish${sessFlag} --outcome converged --evidence <path> "<晨报摘要>"\` 自动收口生成晨报，并确保释放全部 GPU 租约。`,
    '</SESSION_AUTORUN_ACTIVE>',
  ].join('\n');
}

export function buildAutorunProtocol(autorun, project = null) {
  if (!autorun || autorun.state !== 'running') return '';
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  const remainMin = autorun.deadlineAt ? Math.max(0, Math.round((autorun.deadlineAt - Date.now()) / 60000)) : 0;
  const metricLine = autorun.mode === 'metric'
    ? `- **数值收敛模式**：指标 \`${autorun.metricName}\`（方向 \`${autorun.metricDirection}\`，目标 \`${autorun.targetValue}\`，最小改善 \`${autorun.minDelta}\`，平台期耐心 \`${autorun.plateauPatience}\` 波）。每波必须产出项目内带持久化 \`evaluation_id\`/\`job_id\` 的 JSON 评测产物并上报 \`fmuxctl team autorun wave${projFlag} --wave-id <id> --evidence <path> "<结论>"\`。`
    : `- **工程推进模式**：每波产出项目内验证产物（测试日志/报告）后上报 \`fmuxctl team autorun wave${projFlag} --wave-id <id> --evidence <path> "<结论>"\`（无需伪造数值）。`;
  return [
    `<AUTORUN_ACTIVE project="${project?.name || ''}" mode="${autorun.mode}" waves="${autorun.waveCount}/${autorun.maxWaves}" remain_min="${remainMin}">`,
    `**⚡ AUTORUN 无人值守自治模式已开启**（目标：${autorun.goal || '持续迭代直至收敛'}）`,
    '1. **禁止向人类提开放式选择题**：严禁调 `fmuxctl team ask-user` 询问路线 A/B；仅不可恢复硬阻塞（删数据风险/集群全挂/缺外部凭证）才允许加 `--hard-block` 停机告警。',
    '2. **自主拍板与数据裁决**：遇到可逆路线或超参分歧，优先同波次并行短训 + ASHA 早停用数据裁决；否则选更保守、可回滚方案并用 `fmuxctl team ledger add --kind decision "<决策与理由>"` 留痕。',
    '3. **算力与训练铁律**：多卡并行（默认 4×5090 DDP 起步）、开训 2–3 分钟实测 GPU Util ≥85% & VRAM 70–85%、训练期间并行推进下游评测/下一波代码、收敛早停 + 中间优质 ckpt 先行 + 动态调权。',
    '4. **安全硬红线**：禁止删除 NAS 原始数据、禁止 `git push --force` 或合并主干 PR、禁止给外部人员发飞书消息。',
    metricLine,
    `5. **优雅收口**：达标后调 \`fmuxctl team autorun finish${projFlag} --outcome converged --evidence <path> "<晨报摘要>"\` 并确保全部 GPU 租约已释放。`,
    '</AUTORUN_ACTIVE>',
  ].join('\n');
}

export function buildAutorunCouncilPolicy(autorun) {
  if (!autorun || autorun.state !== 'running') return '';
  return [
    '<AUTORUN_COUNCIL_POLICY>',
    '当前项目处于 **⚡ AUTORUN 夜间无人值守模式**：',
    '1. 只有触及不可逆硬红线（删除原始数据、force push / 合并主干 PR、集群/硬件全挂、缺失外部凭证、实验数据造假）时，才允许投 `escalate` 并在摘要开头显式标注 `[HARD_BLOCK]`。',
    '2. 普通方案/超参/工程权衡**禁止**随意 `escalate` 锁死睡眠中的人类；如存在可改进项请给具体 `revise` 条件，若经充分论证仍属可逆路线分歧，请说明最保守/并行短验证执行约束。',
    '3. 若本轮为独立验收商议（`phase=accept`），严禁放水伪造通过；未达标请给精确缺陷清单触发下一波返工。',
    '</AUTORUN_COUNCIL_POLICY>',
  ].join('\n');
}

export function renderMorningDigestMarkdown({ project, team, autorun, gpuLeases = [], sessionName = '' }) {
  const now = new Date();
  const durMin = autorun.startedAt ? Math.max(1, Math.round(((autorun.stoppedAt || Date.now()) - autorun.startedAt) / 60000)) : 0;
  const titleTarget = sessionName ? `会话 ${sessionName}` : (project?.name || team?.projectId || '');
  const lines = [
    `# 晨间复盘简报（Morning Digest）— ${titleTarget}`,
    '',
    `- **生成时间**：${now.toISOString()}`,
    `- **最终状态**：\`${autorun.state}\`${autorun.stopReason ? `（${autorun.stopReason}）` : ''}`,
    `- **设定目标**：${autorun.goal || '(未填写)'}`,
    `- **运行统计**：时长 \`${durMin} min\` · 推进波次 \`${autorun.waveCount}/${autorun.maxWaves}\` · 自动交接 \`${autorun.handoffCount}/${autorun.maxAutoHandoffs}\``,
  ];
  if (autorun.mode === 'metric') {
    lines.push(`- **核心指标**：\`${autorun.metricName}\`（方向 \`${autorun.metricDirection}\`，目标 \`${autorun.targetValue}\`，最佳已核验值 \`${autorun.bestVerifiedValue ?? 'N/A'}\`）`);
  }

  lines.push('', '## 一、已核验推进波次（Waves）');
  if (autorun.waves?.length) {
    for (const w of autorun.waves) {
      const mStr = w.verifiedValue !== null && w.verifiedValue !== undefined ? ` · \`${autorun.metricName}=${w.verifiedValue}\`` : '';
      lines.push(`- **${w.waveId}**${mStr} · 记录 \`${w.evalRecordId || '-'}\` · 产物 \`${w.evidenceRel || w.evidencePath || '-'}\`：${oneLine(w.summary || '', 180)}`);
    }
  } else {
    lines.push('- （本期间未记录已核验波次）');
  }

  lines.push('', '## 二、夜间自主拍板与 Council 软分歧复核清单');
  if (autorun.autonomousDecisions?.length) {
    for (const d of autorun.autonomousDecisions) {
      lines.push(`- [${d.kind || 'decision'}] ${d.councilId ? `(${d.councilId}) ` : ''}${oneLine(d.summary || '', 260)}`);
    }
  } else {
    lines.push('- （无）');
  }

  const tasks = Array.isArray(team?.tasks) ? team.tasks : [];
  const recentDone = tasks.filter((t) => t && t.status === 'done' && (!autorun.startedAt || (t.updatedAt || 0) >= autorun.startedAt));
  const blocked = tasks.filter((t) => t && t.status === 'blocked');
  lines.push('', `## 三、任务进展（本期间完成 ${recentDone.length} · 当前阻塞 ${blocked.length}）`);
  for (const t of recentDone.slice(-12)) {
    lines.push(`- ✅ \`${t.id}\` ${oneLine(t.title || '', 100)}${t.artifact ? ` · 产物 \`${t.artifact}\`` : ''}`);
  }
  for (const t of blocked.slice(-8)) {
    lines.push(`- ⚠️ \`${t.id}\` ${oneLine(t.title || '', 100)} — ${oneLine(t.summary || '', 120)}`);
  }

  lines.push('', `## 四、遗留 GPU 租约核查（当前活跃 ${gpuLeases.length}）`);
  if (gpuLeases.length) {
    for (const l of gpuLeases) {
      lines.push(`- [${l.cluster}] \`${l.jobId || l.id}\` GPU:${(l.gpus || []).join(',')} ${l.model || ''} (${l.session || '-'}): ${oneLine(l.task || '', 100)}`);
    }
  } else {
    lines.push('- 全部 GPU 租约已清零。');
  }
  return lines.join('\n') + '\n';
}

export function writeMorningDigest({ project, team, autorun, gpuLeases = [], sessionName = '', digestRoot = '' }) {
  const md = renderMorningDigestMarkdown({ project, team, autorun, gpuLeases, sessionName });
  let digestPath = '';
  const root = digestRoot || project?.rootCwd || '';
  if (root && fs.existsSync(root)) {
    try {
      const dir = path.join(root, '.fmux');
      fs.mkdirSync(dir, { recursive: true });
      const slug = sessionName ? String(sessionName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) : '';
      const fname = slug ? `MORNING_DIGEST-${slug}.md` : 'MORNING_DIGEST.md';
      digestPath = path.join(dir, fname);
      fs.writeFileSync(digestPath, md, 'utf8');
    } catch {
      digestPath = '';
    }
  }
  return { digestPath, markdown: md };
}
