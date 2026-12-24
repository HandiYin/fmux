import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot as procSnapshot } from './procs.mjs';
import { log, sh } from './util.mjs';

const uid = () => `gpu_${crypto.randomBytes(4).toString('hex')}`;

export const CLUSTER_META = {
  local: { id: 'local', label: '本机器', en: 'LOCAL MACHINE' },
  hetao: { id: 'hetao', label: '河套集群', en: 'HETAO SENSECORE' },
  huawei: { id: 'huawei', label: '华为集群', en: 'HUAWEI ASCEND 910C' },
  gongji: { id: 'gongji', label: '共绩集群', en: 'GONGJI CLUSTER' },
  volc: { id: 'volc', label: '火山集群', en: 'VOLCANO MLP' },
};

export const DEFAULT_GPU_TASK_PREFIX = 'handi';
export const DEFAULT_HETAO_STANDARD_QUOTA = 80;

export const DEFAULT_VOLC_QUEUES = [
  { id: 'q-20260723185157-pwvrx', name: 'A100', model: 'A100-80G', region: 'cn-beijing' },
];

const REMOVED_VOLC_QUEUE_IDS = new Set([
  'q-20260926181759-hj7bc',
]);

function isRemovedVolcA800({ queueId = '', queueName = '', model = '', flavor = '' } = {}) {
  if (REMOVED_VOLC_QUEUE_IDS.has(String(queueId || '').trim())) return true;
  return /a800/i.test(`${queueName || ''} ${model || ''} ${flavor || ''}`);
}

const KNOWN_VOLC_FLAVOR_GPUS = {
  'ml.hpcpni2.28xlarge': { gpus: 8, model: 'A100-80G' },
  'ml.hpcpni2.16xlarge': { gpus: 4, model: 'A100-80G' },
  'ml.hpcpni2.14xlarge': { gpus: 4, model: 'A100-80G' },
  'ml.hpcpni2.7xlarge': { gpus: 2, model: 'A100-80G' },
  'ml.hpcpni2.3xlarge': { gpus: 1, model: 'A100-80G' },
  'ml.pni2.28xlarge': { gpus: 8, model: 'A100-80G' },
  'ml.pni2.14xlarge': { gpus: 4, model: 'A100-80G' },
  'ml.pni2.7xlarge': { gpus: 2, model: 'A100-80G' },
  'ml.pni2.3xlarge': { gpus: 1, model: 'A100-80G' },
  'ml.hpcpni2l.28xlarge': { gpus: 8, model: 'A800-80G' },
  'ml.hpcpni2l.16xlarge': { gpus: 8, model: 'A800-80G' },
};

export function isHandiJobName(name, prefix = DEFAULT_GPU_TASK_PREFIX) {
  const cleanName = String(name || '').trim().toLowerCase();
  const cleanPrefix = String(prefix || DEFAULT_GPU_TASK_PREFIX).trim().toLowerCase();
  if (!cleanName || !cleanPrefix) return false;
  return cleanName.startsWith(cleanPrefix);
}

const GPU_QUEUED_STATUS_RE = /queue|queueing|queued|pending|staging|waiting|submitted|creating|scheduling|init|initializing/i;
const GPU_RUNNING_STATUS_RE = /running|busy|active|killing|scaling|recovering/i;

// Distinguish jobs that actually occupy GPUs from jobs merely waiting in queue.
// Empty/unknown status keeps the historical default of "running" only when absent.
export function isQueuedGpuStatus(status) {
  const s = String(status ?? '').trim();
  if (!s) return false;
  return GPU_QUEUED_STATUS_RE.test(s);
}

export function isRunningGpuStatus(status) {
  const s = String(status ?? '').trim();
  if (!s) return true;
  if (isQueuedGpuStatus(s)) return false;
  return GPU_RUNNING_STATUS_RE.test(s);
}

export function classifyGpuJobState(status) {
  if (isQueuedGpuStatus(status)) return 'queued';
  if (isRunningGpuStatus(status)) return 'running';
  return 'unknown';
}

const LIVE_NAME_REPEATED_HANDI_RE = /^(?:handi-)+/;
const LIVE_NAME_RANDOM_SUFFIX_RE = /-[0-9a-f]{6,10}$/;

function normalizeGpuLiveName(name) {
  const raw = String(name ?? '').trim().toLowerCase();
  if (!raw) return '';
  return raw.replace(LIVE_NAME_REPEATED_HANDI_RE, 'handi-');
}

function isClusterStrippedNameEqual(pmxName, clusterName) {
  const pjNorm = normalizeGpuLiveName(pmxName);
  const clusterNorm = normalizeGpuLiveName(clusterName);
  if (!pjNorm || !clusterNorm) return false;
  const clusterStripped = clusterNorm.replace(LIVE_NAME_RANDOM_SUFFIX_RE, '');
  return clusterNorm === pjNorm || clusterStripped === pjNorm;
}

function isNormalizedGpuNameMatch(taskName, liveName) {
  const taskNorm = normalizeGpuLiveName(taskName);
  const liveNorm = normalizeGpuLiveName(liveName);
  if (!taskNorm || !liveNorm) return { hit: false, liveBaseLen: 0 };
  const liveBase = liveNorm.replace(LIVE_NAME_RANDOM_SUFFIX_RE, '');
  let hit = liveNorm === taskNorm || liveBase === taskNorm;
  if (!hit && taskNorm.length >= 12) {
    hit = liveBase.startsWith(`${taskNorm}-`)
      || (liveBase.length >= 20 && taskNorm.startsWith(liveBase));
  }
  return { hit, liveBaseLen: liveBase.length };
}

function redactSecret(text, secret) {
  const s = String(text ?? '');
  const sec = String(secret ?? '');
  if (!s || sec.length < 8) return s;
  return s.split(sec).join('***');
}

// Primatix leases carry Primatix job IDs and task names, while the underlying
// Volcano/Gongji job lists expose cluster IDs and decorated names
// (`Handi-handi-<task prefix>-<hex suffix>`). Match exact IDs first, then fall
// back to normalized task-name matching so queued jobs and GPU counts line up.
export function matchLeaseToLiveJob(lease, liveJobs) {
  const jobs = Array.isArray(liveJobs) ? liveJobs.filter(Boolean) : [];
  if (!jobs.length) return null;
  const leaseJobId = String(lease?.jobId ?? '').trim();
  if (leaseJobId) {
    const exact = jobs.find((j) => {
      const liveId = String(j.jobId || j.taskId || '').trim();
      const primatixId = String(j.primatixJobId || '').trim();
      return (liveId && liveId === leaseJobId) || (primatixId && primatixId === leaseJobId);
    });
    if (exact) return exact;
  }
  const taskNorm = String(lease?.task ?? '').trim().toLowerCase();
  if (!taskNorm) return null;
  const candidates = [];
  for (const j of jobs) {
    const liveNorm = normalizeGpuLiveName(j.name);
    if (!liveNorm) continue;
    const liveBase = liveNorm.replace(LIVE_NAME_RANDOM_SUFFIX_RE, '');
    let hit = liveNorm === taskNorm || liveBase === taskNorm;
    if (!hit && taskNorm.length >= 12) {
      hit = liveBase.startsWith(`${taskNorm}-`)
        || (liveBase.length >= 20 && taskNorm.startsWith(liveBase));
    }
    if (hit) candidates.push({ job: j, liveBaseLen: liveBase.length });
  }
  if (!candidates.length) return null;
  let best = null;
  let bestLen = -1;
  let ties = 0;
  for (const c of candidates) {
    if (c.liveBaseLen > bestLen) {
      best = c;
      bestLen = c.liveBaseLen;
      ties = 1;
    } else if (c.liveBaseLen === bestLen) {
      ties += 1;
    }
  }
  return ties === 1 ? best.job : null;
}

export function normalizeCluster(cluster = '', host = '') {
  const raw = `${cluster || ''} ${host || ''}`.toLowerCase();
  if (/huawei|华为|ascend|910c|910b|snt9b|modelarts|huawei-eacv|pool-eacv|\bnpu\b/.test(raw)) return 'huawei';
  if (/hetao|河套|sensecore|\bsco\b|n6ls|5090-01g|p18-eacv|htpc/.test(raw)) return 'hetao';
  if (/gongji|共绩|suanli|tj1q/.test(raw)) return 'gongji';
  if (/volc|volcano|火山|mlp|vepfs|cn-beijing|cn-shanghai|hpcpni/.test(raw)) return 'volc';
  if (/local|本机|localhost/.test(raw)) return 'local';
  const c = String(cluster || '').trim().toLowerCase();
  if (c === 'hetao' || c === 'huawei' || c === 'gongji' || c === 'volc' || c === 'local') return c;
  return 'local';
}

export function parseNvidiaGpus(csv) {
  const gpus = [];
  for (const raw of String(csv || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 7) continue;
    gpus.push({
      index: Number(cols[0]),
      uuid: cols[1],
      name: cols[2],
      utilization: Number(cols[3]) || 0,
      memoryUsedMb: Number(cols[4]) || 0,
      memoryTotalMb: Number(cols[5]) || 0,
      temperatureC: Number(cols[6]) || 0,
      powerW: Number(cols[7]) || 0,
      powerLimitW: Number(cols[8]) || 0,
      processes: [],
    });
  }
  return gpus;
}

export function parseNvidiaApps(csv) {
  const apps = [];
  for (const raw of String(csv || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 4) continue;
    apps.push({
      gpuUuid: cols[0],
      pid: Number(cols[1]),
      processName: path.basename(cols[2] || ''),
      usedMemoryMb: Number(cols[3]) || 0,
    });
  }
  return apps;
}

export function parseScoAec2Usage(tableText = '') {
  for (const raw of String(tableText || '').split('\n')) {
    if (!/GPU_NUMBER/i.test(raw)) continue;
    const cols = raw.split('|').map((c) => c.trim()).filter(Boolean);
    // | GPU_NUMBER | RESERVED TOTAL | RESERVED USED | RESERVED IDLE | SPOT TOTAL | SPOT USED | SPOT IDLE |
    if (cols.length >= 7) {
      return {
        reservedTotal: Number(cols[1]) || 0,
        reservedUsed: Number(cols[2]) || 0,
        reservedIdle: Number(cols[3]) || 0,
        spotTotal: Number(cols[4]) || 0,
        spotUsed: Number(cols[5]) || 0,
        spotIdle: Number(cols[6]) || 0,
      };
    }
  }
  return null;
}

export function parseScoAcpJobs(jsonText = '', { taskPrefix = DEFAULT_GPU_TASK_PREFIX, now = Date.now() } = {}) {
  const raw = String(jsonText || '').trim();
  if (!raw || /^No jobs found/i.test(raw)) return [];
  const start = raw.indexOf('[');
  if (start < 0) return [];
  let list;
  try {
    list = JSON.parse(raw.slice(start));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const j of list) {
    if (!j || typeof j !== 'object') continue;
    const displayName = String(j.display_name || j.name || '').trim();
    const jobId = String(j.name || j.id || '').trim();
    const pool = String(j.resource_pool?.name || j.resource_pool?.display_name || '').trim();
    const status = String(j.status?.phase || j.state || 'RUNNING').trim().toUpperCase();
    let gpuCount = 0;
    let rawSpec = '';
    for (const role of j.roles || []) {
      const specs = Array.isArray(role?.resource_spec) ? role.resource_spec : [];
      for (const sp of specs) {
        const perRep = Number(sp?.limits?.['nvidia.com/gpu'] || sp?.limits?.device || sp?.requests?.['nvidia.com/gpu'] || 0) || 0;
        const rep = Number(sp?.replicas || role?.total_replicas || 1) || 1;
        gpuCount += perRep * rep;
        if (!rawSpec) rawSpec = String(sp?.description || sp?.name || '').trim();
      }
    }
    const is5090 = /5090|n12lp/i.test(`${pool} ${rawSpec}`);
    const model = is5090 ? 'RTX 5090' : (/n6ls|h100|h800|01e/i.test(`${pool} ${rawSpec}`) ? 'H100-80G' : (rawSpec || 'GPU'));
    const createTime = String(j.create_time || '').trim();
    const createdMs = createTime ? Date.parse(createTime) : 0;
    const elapsedSec = createdMs > 0 ? Math.max(0, Math.floor((now - createdMs) / 1000)) : 0;
    const quotaType = String(j.scheduling?.quota_type || 'RESERVED').trim().toUpperCase() || 'RESERVED';
    const isStandard = quotaType !== 'SPOT';
    out.push({
      jobId,
      name: displayName,
      pool,
      poolKind: is5090 ? '5090' : 'h100',
      model,
      gpuCount,
      status,
      quotaType,
      isStandard,
      createTime,
      elapsedSec,
      isHandi: isHandiJobName(displayName, taskPrefix),
    });
  }
  return out;
}

export function parseHetaoScoOutput(stdout = '', {
  taskPrefix = DEFAULT_GPU_TASK_PREFIX,
  standardQuota = DEFAULT_HETAO_STANDARD_QUOTA,
  now = Date.now(),
} = {}) {
  const text = String(stdout || '');
  const getSection = (name) => {
    const re = new RegExp(`---${name}---\\n([\\s\\S]*?)(?=\\n---[A-Z0-9_]+---|$)`);
    const m = text.match(re);
    return m ? m[1].trim() : '';
  };
  const u01e = parseScoAec2Usage(getSection('USAGE_01E'));
  const u01e2 = parseScoAec2Usage(getSection('USAGE_01E_02'));
  const runningJobs = parseScoAcpJobs(getSection('JOBS_RUNNING'), { taskPrefix, now });
  const queueingJobs = parseScoAcpJobs(getSection('JOBS_QUEUEING'), { taskPrefix, now });

  const allActive = [...runningJobs, ...queueingJobs];
  const seen = new Set();
  const dedupActive = [];
  for (const j of allActive) {
    const k = j.jobId || j.name;
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    dedupActive.push(j);
  }

  // Workspace standard quota rule (p18-eacv):
  // All standard (RESERVED) jobs combined <= 80 GPUs; H100 and RTX 5090 each count as 1 GPU.
  const standardRunning = runningJobs.filter((j) => j.isStandard);
  const spotRunning = runningJobs.filter((j) => !j.isStandard);
  const standardQueueing = queueingJobs.filter((j) => j.isStandard);

  const h100Used = standardRunning.filter((j) => j.poolKind === 'h100').reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const g5090Used = standardRunning.filter((j) => j.poolKind === '5090').reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const standardUsed = h100Used + g5090Used;
  const quotaTotal = Math.max(1, Number(standardQuota) || DEFAULT_HETAO_STANDARD_QUOTA);
  const standardFree = Math.max(0, quotaTotal - standardUsed);
  const spotUsed = spotRunning.reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const queueingGpus = standardQueueing.reduce((sum, j) => sum + (j.gpuCount || 0), 0);

  const handiJobs = dedupActive.filter((j) => j.isHandi);
  const handiRunningJobs = runningJobs.filter((j) => j.isHandi);
  const handiQueueingJobs = queueingJobs.filter((j) => j.isHandi);
  const handiStandardGpus = standardRunning.filter((j) => j.isHandi).reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const handiQueueingGpus = handiQueueingJobs.reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const handiH100Gpus = standardRunning.filter((j) => j.isHandi && j.poolKind === 'h100').reduce((sum, j) => sum + (j.gpuCount || 0), 0);
  const handi5090Gpus = standardRunning.filter((j) => j.isHandi && j.poolKind === '5090').reduce((sum, j) => sum + (j.gpuCount || 0), 0);

  const physicalH100Total = (u01e?.reservedTotal || 0) + (u01e2?.reservedTotal || 0);
  const physicalH100Free = (u01e?.reservedIdle || 0) + (u01e2?.reservedIdle || 0);

  const pools = [
    {
      id: 'hetao-standard',
      name: 'H100 + 5090',
      model: '标准限额',
      kind: 'standard',
      gpuTotal: quotaTotal,
      gpuAllocated: standardUsed,
      gpuFree: standardFree,
      h100Used,
      g5090Used,
      spotUsed,
      queueingGpus,
      freeWorkers8: Math.floor(standardFree / 8),
      runningJobs: standardRunning.length,
      queueingJobs: standardQueueing.length,
      handiJobs: handiRunningJobs.length,
      handiQueueingJobs: handiQueueingJobs.length,
      handiTotalJobs: handiJobs.length,
      handiGpus: handiStandardGpus,
      handiQueueingGpus,
      handiH100Gpus,
      handi5090Gpus,
      physicalH100Total,
      physicalH100Free,
    },
  ];

  const hasData = Boolean(u01e || u01e2 || runningJobs.length || queueingJobs.length || /No jobs found|^\[/m.test(getSection('JOBS_RUNNING')));
  return {
    pools: hasData ? pools : [],
    jobs: handiJobs,
    error: hasData ? '' : 'SenseCore SCO 查询无返回',
  };
}

const HUAWEI_TERMINAL_STATES = new Set([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'EXPIRED',
  'COMPLETED',
  'KILLED',
  'STOPPED',
  'DONE',
  'ABORTED',
  'TERMINATED',
  'TIMED_OUT',
  'TIMEOUT',
]);

// Read ~/.config/sched/client.json safely without ever logging token values.
export function readSchedClientConfig(configPath = '') {
  const filePath = String(configPath || process.env.SCHED_CLIENT_CONFIG || path.join(os.homedir(), '.config', 'sched', 'client.json')).trim();
  const empty = { url: '', token: '', path: filePath, exists: false, error: '' };
  if (!filePath) return empty;
  try {
    if (!fs.existsSync(filePath)) return empty;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const url = String(parsed?.url || '').trim().replace(/\/+$/, '');
    const token = String(parsed?.token || '').trim();
    return { url, token, path: filePath, exists: true, error: '' };
  } catch {
    return { ...empty, exists: true, error: 'sched client.json 解析失败' };
  }
}

const MAX_VALID_TIMESTAMP_MS = 8.64e15;

function toTimestampMs(val) {
  if (val == null || val === '') return 0;
  let ms = 0;
  if (typeof val === 'number') {
    if (Number.isFinite(val) && val > 0) {
      ms = val < 1e12 ? Math.round(val * 1000) : Math.round(val);
    }
  } else {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      ms = num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    } else {
      const parsed = Date.parse(String(val));
      if (Number.isFinite(parsed) && parsed > 0) ms = parsed;
    }
  }
  return Number.isFinite(ms) && ms > 0 && ms < MAX_VALID_TIMESTAMP_MS ? ms : 0;
}

export const HUAWEI_DIES_PER_CARD = 2;

export function huaweiDiesToCards(dies) {
  const raw = Math.max(0, Number(dies) || 0);
  return Math.round((raw / HUAWEI_DIES_PER_CARD) * 10) / 10;
}

export function parseHuaweiSchedCapacity(data) {
  const domains = Array.isArray(data?.domains) ? data.domains : (Array.isArray(data) ? data : []);
  const pools = [];
  for (const d of domains) {
    if (!d || typeof d !== 'object') continue;
    const domainId = String(d.domain_id || '').trim();
    const backendId = String(d.backend_id || '').trim();
    if (!/^huawei/i.test(domainId) && !/huawei/i.test(backendId)) continue;
    const workspace = String(d.workspace || domainId.split(':')[0] || 'huawei-eacv').trim();
    const billingMode = String(d.billing_mode || 'regular').trim();
    // Huawei sched API reports Ascend 910C accelerator counts in dies (2 dies = 1 physical card).
    const gpuTotal = huaweiDiesToCards(d.capacity_vector?.accel ?? 0);
    const gpuAllocated = huaweiDiesToCards(d.effective_used_accel ?? 0);
    const gpuFree = d.free_slots != null
      ? huaweiDiesToCards(d.free_slots)
      : Math.max(0, Math.round((gpuTotal - gpuAllocated) * 10) / 10);
    pools.push({
      id: domainId || workspace || 'huawei-eacv',
      domainId: domainId || workspace,
      backendId,
      workspace,
      billingMode,
      name: billingMode && billingMode !== 'regular' ? `${workspace} (${billingMode})` : workspace,
      model: 'Ascend 910C',
      gpuTotal,
      gpuAllocated,
      gpuFree,
      freeWorkers8: Math.floor(gpuFree / 8),
      admissionFrozen: Boolean(d.admission_frozen),
      freezeReason: d.freeze_reason ? String(d.freeze_reason) : '',
      activeReservations: Array.isArray(d.active_reservations) ? d.active_reservations.length : 0,
      runningJobs: 0,
      queueingJobs: 0,
      queueingGpus: 0,
      activeAllJobs: 0,
      activeAllGpus: 0,
      handiJobs: 0,
      handiQueueingJobs: 0,
      handiTotalJobs: 0,
      handiGpus: 0,
      handiQueueingGpus: 0,
    });
  }
  return pools;
}

export function parseHuaweiSchedJobs(data, { taskPrefix = DEFAULT_GPU_TASK_PREFIX, now = Date.now() } = {}) {
  const list = Array.isArray(data?.jobs) ? data.jobs : (Array.isArray(data) ? data : []);
  const out = [];
  const seen = new Set();
  for (const j of list) {
    if (!j || typeof j !== 'object') continue;
    const domainId = String(j.domain_id || '').trim();
    const accelClass = String(j.accelerator_class || '').trim();
    // Server ignores domain_id query param and returns all domains (e.g. p18-eacv), so filter strictly on client.
    if (!/^huawei/i.test(domainId) && !/huawei|ascend|910c/i.test(accelClass)) continue;
    const status = String(j.state || j.status || '').trim().toUpperCase();
    if (!status || HUAWEI_TERMINAL_STATES.has(status)) continue;
    const jobId = String(j.job_id || j.id || '').trim();
    if (jobId && seen.has(jobId)) continue;
    if (jobId) seen.add(jobId);

    const name = String(j.name || j.display_name || jobId).trim();
    const displayName = String(j.display_name || j.name || jobId).trim();
    const gpuCount = huaweiDiesToCards(j.accel_count ?? j.gpu_count ?? 0);
    const model = /910c/i.test(accelClass)
      ? 'Ascend 910C'
      : (/910b/i.test(accelClass) ? 'Ascend 910B' : (accelClass || 'Ascend 910C'));
    const createdMs = toTimestampMs(j.created_at);
    const startedMs = toTimestampMs(j.started_at);
    const refMs = startedMs || createdMs;
    const elapsedSec = refMs > 0 ? Math.max(0, Math.floor((now - refMs) / 1000)) : 0;
    const createTime = createdMs > 0 ? new Date(createdMs).toISOString().slice(0, 19).replace('T', ' ') : '';
    const isHandi = isHandiJobName(j.name || j.display_name, taskPrefix) || isHandiJobName(j.display_name || j.name, taskPrefix);

    out.push({
      jobId,
      name,
      displayName,
      domainId,
      poolId: String(j.pool_id || '').trim(),
      acceleratorClass: accelClass,
      model,
      gpuCount,
      billingMode: String(j.billing_mode || '').trim(),
      status,
      groupId: String(j.group_id || '').trim(),
      owner: String(j.owner_display_name || '').trim(),
      createdAt: createdMs,
      startedAt: startedMs,
      createTime,
      elapsedSec,
      isHandi,
      own: isHandi,
    });
  }
  return out;
}

export function combineHuaweiSchedTelemetry(capData, jobsData, { taskPrefix = DEFAULT_GPU_TASK_PREFIX, now = Date.now() } = {}) {
  const pools = parseHuaweiSchedCapacity(capData);
  const activeJobs = parseHuaweiSchedJobs(jobsData, { taskPrefix, now });

  const poolByDomain = new Map(pools.map((p) => [p.domainId, p]));
  for (const j of activeJobs) {
    const pool = poolByDomain.get(j.domainId)
      || pools.find((p) => j.domainId && p.workspace && j.domainId.startsWith(p.workspace))
      || (pools.length === 1 ? pools[0] : null);
    if (!pool) continue;
    pool.activeAllJobs += 1;
    pool.activeAllGpus += j.gpuCount || 0;
    const running = isRunningGpuStatus(j.status);
    if (running) {
      pool.runningJobs += 1;
    } else {
      pool.queueingJobs += 1;
      pool.queueingGpus += j.gpuCount || 0;
    }
    if (j.isHandi) {
      pool.handiTotalJobs += 1;
      if (running) {
        pool.handiJobs += 1;
        pool.handiGpus += j.gpuCount || 0;
      } else {
        pool.handiQueueingJobs += 1;
        pool.handiQueueingGpus += j.gpuCount || 0;
      }
    }
  }

  const handiJobs = activeJobs.filter((j) => j.isHandi);
  return {
    pools,
    jobs: handiJobs,
    error: '',
  };
}

// Read ~/gongji/.env safely without ever logging token values.
function readGongjiEnv(envFile) {
  const out = {
    token: process.env.SUANLI_TOKEN || '',
    baseUrl: process.env.SUANLI_BASE_URL || 'https://openapi.suanli.cn',
    taskPrefix: process.env.GONGJI_TASK_PREFIX || '',
  };
  try {
    if (!envFile || !fs.existsSync(envFile)) return out;
    for (const raw of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      const k = line.slice(0, i).trim().replace(/^export\s+/, '');
      const v = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
      if (k === 'SUANLI_TOKEN' && !out.token) out.token = v;
      if (k === 'SUANLI_BASE_URL' && v) out.baseUrl = v;
      if (k === 'GONGJI_TASK_PREFIX' && v) out.taskPrefix = v;
    }
  } catch {
    // ignore missing or unreadable env file
  }
  return out;
}

function readSubmittedGongjiIds(gongjiHome) {
  const ids = new Set();
  try {
    const dir = path.join(gongjiHome, 'jobs', 'submitted');
    if (!fs.existsSync(dir)) return ids;
    for (const name of fs.readdirSync(dir)) {
      if (/^\d+\.json$/.test(name)) ids.add(name.slice(0, -5));
    }
  } catch {
    // ignore
  }
  return ids;
}

function inferGpuSpecFromName(name) {
  const s = String(name || '');
  const countM = s.match(/(\d+)\s*(?:card|gpu|x(?:5090|4090|a100|a800|h100))|(?:5090|4090|a100|a800|h100)x(\d+)/i);
  const count = Number(countM?.[1] || countM?.[2] || 1) || 1;
  const modelM = s.match(/(5090|4090D?|A100|A800|H100|H800|3090)/i);
  return { count, model: modelM ? modelM[1].toUpperCase() : '' };
}

function findVolcBin(custom = '') {
  const candidates = [
    custom,
    process.env.VOLC_BIN,
    path.join(os.homedir(), '.local', 'bin', 'volc'),
    path.join(os.homedir(), '.volc', 'bin', 'volc'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

function findVolcMlpctl(custom = '') {
  const candidates = [
    custom,
    process.env.VOLC_MLPCTL,
    path.join(os.homedir(), '.codex', 'skills', 'volcengine-mlp-jobs', 'scripts', 'mlpctl.py'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

// Read ~/.config/primatix-jobs/client.env safely without ever logging token values.
export function readPrimatixJobsConfig(envPath = '') {
  const explicit = Boolean(String(envPath || '').trim());
  const filePath = String(
    envPath || process.env.PRIMATIX_JOBS_ENV_FILE || path.join(os.homedir(), '.config', 'primatix-jobs', 'client.env'),
  ).trim();
  const empty = { url: '', token: '', path: filePath, exists: false, error: '' };
  if (!filePath) return empty;
  try {
    if (!fs.existsSync(filePath)) return empty;
    const raw = fs.readFileSync(filePath, 'utf8');
    let url = '';
    let token = '';
    for (const lineRaw of raw.split('\n')) {
      const line = lineRaw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      const k = line.slice(0, i).trim().replace(/^export\s+/, '');
      const v = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
      if (k === 'PRIMATIX_JOBS_URL' && v) url = v.replace(/\/+$/, '');
      if (k === 'PRIMATIX_JOBS_TOKEN' && v) token = v;
    }
    if (!explicit) {
      if (!url && process.env.PRIMATIX_JOBS_URL) url = String(process.env.PRIMATIX_JOBS_URL).trim().replace(/\/+$/, '');
      if (!token && process.env.PRIMATIX_JOBS_TOKEN) token = String(process.env.PRIMATIX_JOBS_TOKEN).trim();
    }
    return { url, token, path: filePath, exists: true, error: '' };
  } catch {
    return { ...empty, exists: true, error: 'primatix-jobs client.env 读取失败' };
  }
}

const VOLC_TASK_LIST_STATUSES = 'Initialized,Waiting,Queue,Staging,Running,Scaling,Killing,Recovering';
const VOLC_TASK_LIST_FALLBACK_STATUSES = 'Queue,Staging,Running,Killing';
const PRIMATIX_ACTIVE_STATES = ['queued', 'running', 'pending', 'submitted', 'starting', 'retrying', 'stopping'];
const PRIMATIX_MAX_PAGES = 5;

function mapPrimatixStateToVolcStatus(state) {
  const s = String(state || '').trim().toLowerCase();
  if (s === 'running') return 'Running';
  if (s === 'stopping') return 'Killing';
  if (s === 'queued' || s === 'pending' || s === 'submitted' || s === 'starting' || s === 'retrying') return 'Queue';
  return 'Queue';
}

function primatixStatusPriority(status) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'running') return 3;
  if (s === 'killing') return 2;
  return 1;
}

function pickVolcRoleSpecs(...candidates) {
  for (const c of candidates) {
    if (Array.isArray(c) && c.length > 0) return c;
  }
  return [];
}

const VOLC_CLI_BANNER_ALLOWLIST_RE = [
  /^volc\s+当前版本:/,
  /^升级方法[:：]?$/,
  /^1\.\s*(?:如当前版本|pip\s+install\s+--upgrade\s+volc)/i,
  /^2\.\s*(?:如果\s*volc\s+upgrade|重启)/i,
  /^没有匹配条件的任务/,
  /^请运行以下命令升级[:：]?$/,
  /^pip\s+install\s+--upgrade\s+volc/i,
  /^提示[:：]\s*可升级/,
  /^运行\s+volc\s+upgrade/i,
  /^-{3,}$/,
];

function isAllowedVolcCliBannerLine(line) {
  const t = String(line || '').trim();
  if (!t) return true;
  if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) return false;
  if (/\b(?:error|fail|failed|timeout|exception|null)\b/i.test(t)) return false;
  return VOLC_CLI_BANNER_ALLOWLIST_RE.some((re) => re.test(t));
}

// Parse top-level JSON array output from `volc` CLI by stripping ONLY allowlisted
// upgrade/empty-notice banner lines before requiring a strict top-level JSON array through EOF.
export function parseVolcCliJsonArray(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('volc CLI returned empty output');
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to allowlisted leading-banner stripping
  }

  const lines = text.split(/\r?\n/);
  let startLine = 0;
  while (startLine < lines.length && isAllowedVolcCliBannerLine(lines[startLine])) {
    startLine += 1;
  }

  const body = lines.slice(startLine).join('\n').trim();
  if (!body.startsWith('[')) {
    throw new Error('volc CLI output does not contain a valid JSON array');
  }
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to throw
  }
  throw new Error('volc CLI output does not contain a valid JSON array');
}

export function parseVolcRoleSpecs(specs, fallbackModel = 'GPU') {
  if (!Array.isArray(specs) || !specs.length) return { gpuCount: 0, model: fallbackModel, flavor: '' };
  let total = 0;
  let model = fallbackModel;
  let flavor = '';
  for (const role of specs) {
    const replicas = Number(role?.RoleReplicas ?? role?.Replicas ?? 1) || 1;
    const fid = String(
      role?.ResourceSpec?.FlavorID
      || role?.ResourceSpecId
      || role?.Resource?.InstanceTypeId
      || role?.InstanceTypeId
      || role?.Flavor
      || '',
    ).trim();
    if (fid && !flavor) flavor = fid;
    const known = KNOWN_VOLC_FLAVOR_GPUS[fid];
    if (known) {
      total += replicas * known.gpus;
      model = known.model;
    } else if (fid) {
      const inf = inferGpuSpecFromName(fid);
      total += replicas * (inf.count || 0);
      if (inf.model) model = inf.model;
    }
  }
  return { gpuCount: total, model, flavor };
}

// Unified 5-cluster GPU telemetry & registration hub:
//   1. local  (本机器)   — live nvidia-smi + registered local leases
//   2. hetao  (河套集群) — live SenseCore SCO H100 (01e + 01e-02) & RTX 5090 (01g) via htpc + handi* jobs + leases
//   3. huawei (华为集群) — live sched API Huawei Ascend 910C capacity & active handi* jobs + leases
//   4. gongji (共绩集群) — live suanli.cn Open API jobs (filtered to handi* prefix) + registered leases
//   5. volc   (火山集群) — live Volcano MLP A100 queue quota + active handi* jobs + registered leases
export class GpuRegistry extends EventEmitter {
  constructor({
    registry,
    stateDir = '',
    pollMs = 5000,
    hetaoPollMs = 45000,
    huaweiPollMs = 30000,
    gongjiPollMs = 30000,
    volcPollMs = 45000,
    hetaoEnabled = true,
    hetaoHost = process.env.HETAO_SCO_SSH_HOST || 'htpc',
    hetaoWorkspace = process.env.HETAO_SCO_WORKSPACE || 'p18-eacv',
    hetaoStandardQuota = DEFAULT_HETAO_STANDARD_QUOTA,
    huaweiEnabled = true,
    huaweiConfigPath = process.env.SCHED_CLIENT_CONFIG || '',
    gongjiEnabled = true,
    volcEnabled = true,
    taskPrefix = DEFAULT_GPU_TASK_PREFIX,
    gongjiHome = process.env.GONGJI_HOME || path.join(os.homedir(), 'gongji'),
    gongjiEnvFile = process.env.SUANLI_ENV_FILE || '',
    volcQueues = DEFAULT_VOLC_QUEUES,
    volcMlpctlPath = '',
    volcBinPath = '',
    primatixEnvPath = '',
    exec = sh,
    fetchImpl = globalThis.fetch,
  } = {}) {
    super();
    this.registry = registry;
    this.file = stateDir ? path.join(stateDir, 'gpu-leases.json') : '';
    this.pollMs = pollMs;
    this.hetaoPollMs = hetaoPollMs;
    this.huaweiPollMs = huaweiPollMs;
    this.gongjiPollMs = gongjiPollMs;
    this.volcPollMs = volcPollMs;
    this.hetaoEnabled = hetaoEnabled;
    this.hetaoHost = String(hetaoHost || 'htpc').trim() || 'htpc';
    this.hetaoWorkspace = String(hetaoWorkspace || 'p18-eacv').trim() || 'p18-eacv';
    this.hetaoStandardQuota = Math.max(1, Number(hetaoStandardQuota) || DEFAULT_HETAO_STANDARD_QUOTA);
    this.huaweiEnabled = huaweiEnabled;
    this.huaweiConfigPath = String(huaweiConfigPath || '').trim();
    this.gongjiEnabled = gongjiEnabled;
    this.volcEnabled = volcEnabled;
    this.taskPrefix = String(taskPrefix || DEFAULT_GPU_TASK_PREFIX).trim() || DEFAULT_GPU_TASK_PREFIX;
    this.gongjiHome = gongjiHome;
    this.gongjiEnvFile = gongjiEnvFile || path.join(gongjiHome, '.env');
    const rawVolcQueues = Array.isArray(volcQueues) && volcQueues.length ? volcQueues : DEFAULT_VOLC_QUEUES;
    this.volcQueuesConfig = rawVolcQueues.filter(
      (q) => q && !isRemovedVolcA800({ queueId: q.id, queueName: q.name, model: q.model }),
    );
    this.volcMlpctlPath = volcMlpctlPath;
    this.volcBinPath = volcBinPath;
    this.primatixEnvPath = String(primatixEnvPath || '').trim();
    this.exec = exec;
    this.fetchImpl = fetchImpl;
    this.leases = [];
    this.localGpus = [];
    this.hetaoPools = [];
    this.hetaoJobs = [];
    this.huaweiPools = [];
    this.huaweiJobs = [];
    this.gongjiJobs = [];
    this.gongjiTotalRaw = 0;
    this.volcQueues = [];
    this.volcJobs = [];
    this.lastPolledAt = 0;
    this.hetaoPolledAt = 0;
    this.hetaoError = '';
    this.huaweiPolledAt = 0;
    this.huaweiError = '';
    this.gongjiPolledAt = 0;
    this.gongjiError = '';
    this.volcPolledAt = 0;
    this.volcError = '';
    this.hostName = os.hostname();
    this.timer = null;
    this._pollPromise = null;
    this._queuedPollPromise = null;
    this._pendingForce = { hetao: false, huawei: false, gongji: false, volc: false };
    this.load();
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(parsed.leases)) {
        this.leases = parsed.leases.map((l) => ({
          ...l,
          cluster: normalizeCluster(l.cluster, l.host),
          jobId: String(l.jobId || ''),
          projectId: String(l.projectId || ''),
        }));
      }
    } catch {
      // start clean
    }
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ leases: this.leases }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  start() {
    if (this.timer) return;
    this.poll({ forceGongji: true }).catch(() => {});
    this.timer = setInterval(() => this.poll().catch(() => {}), this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  // Map a running GPU compute PID up its parent chain to the owning tmux session, if any.
  findOwningSession(pid, snap) {
    if (!snap || !this.registry) return '';
    const byPid = new Map();
    for (const s of this.registry.sessions.values()) {
      if (s.agentPid) byPid.set(s.agentPid, s.name);
    }
    let cur = pid;
    for (let depth = 0; depth < 12 && cur > 1; depth++) {
      if (byPid.has(cur)) return byPid.get(cur);
      const entry = snap.procs.get(cur);
      if (!entry || entry.ppid === cur) break;
      cur = entry.ppid;
    }
    return '';
  }

  // Poll active (Pending / Running) jobs from Gongji Open API, filtered strictly to `handi*` tasks.
  async pollGongji({ force = false } = {}) {
    if (!this.gongjiEnabled || !this.fetchImpl) return this.gongjiJobs;
    const now = Date.now();
    if (!force && this.gongjiPolledAt && now - this.gongjiPolledAt < this.gongjiPollMs) {
      return this.gongjiJobs;
    }
    const env = readGongjiEnv(this.gongjiEnvFile);
    if (!env.token) {
      this.gongjiError = '';
      return this.gongjiJobs;
    }
    this.gongjiPolledAt = now;
    try {
      const url = `${env.baseUrl.replace(/\/+$/, '')}/api/task/job/search?page=1&page_size=50&status=Pending,Running`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { token: env.token, timestamp: String(now), version: '1.0.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`Gongji HTTP ${res.status}`);
      const payload = await res.json();
      if (payload.code !== '0000') throw new Error(`Gongji code=${payload.code} ${payload.message || ''}`);
      const prefix = env.taskPrefix || this.taskPrefix || DEFAULT_GPU_TASK_PREFIX;
      const items = payload.data?.results || [];
      this.gongjiTotalRaw = items.length;
      this.gongjiJobs = items
        .filter((t) => isHandiJobName(t.task_name, prefix))
        .map((t) => {
          const taskId = String(t.task_id ?? '');
          const name = String(t.task_name || '');
          const res0 = (t.resources || [])[0] || {};
          const spec = res0.resource || {};
          const inferred = inferGpuSpecFromName(name);
          return {
            taskId,
            name,
            own: true,
            status: String(t.status || ''),
            jobStatus: String(t.job_status?.status || ''),
            subType: String(t.sub_type || '按需'),
            createTime: String(t.create_time || '').slice(0, 19),
            costYuan: Number((((t.billing_value || 0) + (t.forecast_value || 0)) / 1e6).toFixed(2)),
            gpuCount: Number(spec.gpu_count || t.gpu_count || inferred.count || 1),
            model: String(spec.device_name || t.gpu_name || inferred.model || 'GPU'),
            region: String(res0.region_name || spec.region || ''),
          };
        });
      this.gongjiError = '';
      this.emitIfChanged();
    } catch (err) {
      this.gongjiError = err.message;
      log('warn', 'gpu.gongji.poll', { message: err.message });
    }
    return this.gongjiJobs;
  }

  // Poll Volcano MLP A100 live queue quota and active `handi*` jobs.
  async pollVolc({ force = false } = {}) {
    if (!this.volcEnabled || !this.exec) return { queues: this.volcQueues, jobs: this.volcJobs };
    const now = Date.now();
    if (!force && this.volcPolledAt && now - this.volcPolledAt < this.volcPollMs) {
      return { queues: this.volcQueues, jobs: this.volcJobs };
    }
    const mlpctl = this.volcMlpctlPath || findVolcMlpctl();
    const volcBin = this.volcBinPath || findVolcBin();
    const primatixCfg = this.fetchImpl ? readPrimatixJobsConfig(this.primatixEnvPath) : { url: '', token: '', error: '' };
    const primatixConfigured = Boolean(primatixCfg.url && primatixCfg.token && this.fetchImpl);
    if (!mlpctl && !volcBin && !primatixConfigured) {
      this.volcError = '';
      return { queues: this.volcQueues, jobs: this.volcJobs };
    }
    this.volcPolledAt = now;
    const prefix = this.taskPrefix || DEFAULT_GPU_TASK_PREFIX;
    const activeQueues = (this.volcQueuesConfig || []).filter(
      (q) => q && !isRemovedVolcA800({ queueId: q.id, queueName: q.name, model: q.model }),
    );
    const defaultVolcQueue = activeQueues[0] || DEFAULT_VOLC_QUEUES[0];
    const queueById = new Map(activeQueues.map((q) => [q.id, q]));
    const cachedById = new Map(
      (this.volcQueues || [])
        .filter((q) => q && queueById.has(q.id) && !isRemovedVolcA800({ queueId: q.id, queueName: q.name, model: q.model }))
        .map((q) => [q.id, q]),
    );
    const jobsById = new Map();
    const queueSnaps = [];
    const succeededQueueIds = new Set();
    const failedQueueIds = new Set();
    const errors = [];

    if (mlpctl) {
      const results = await Promise.all(activeQueues.map(async (q) => {
        try {
          const raw = await this.exec('python3', [mlpctl, 'status', '--queue-id', q.id, '--json'], { timeout: 15000 });
          const data = JSON.parse(raw);
          const qObj = data.queue || {};
          const qName = String(qObj.Name || q.name);
          if (isRemovedVolcA800({ queueId: q.id, queueName: qName, model: q.model })) return null;
          const gpu = data.gpu || {};
          const total = Number(gpu.total ?? 0) || 0;
          const allocated = Number(gpu.allocated ?? 0) || 0;
          const free = gpu.available_by_quota != null ? Math.max(0, Number(gpu.available_by_quota) || 0) : Math.max(0, total - allocated);
          const running = Array.isArray(data.running_jobs) ? data.running_jobs : [];
          for (const j of running) {
            const jid = String(j.Id || j.ID || j.JobId || j.JobID || '');
            const jname = String(j.Name || j.TaskName || j.JobName || '');
            if (!jid || !isHandiJobName(jname, prefix)) continue;
            const roleSpecs = pickVolcRoleSpecs(
              j.ResourceConfig?.TaskRoleSpecs,
              j.ResourceConfig?.Roles,
              j.TaskRoleSpecs,
              j.Roles,
            );
            const specInfo = parseVolcRoleSpecs(roleSpecs, q.model || q.name);
            if (isRemovedVolcA800({ queueId: q.id, queueName: qName, model: specInfo.model, flavor: specInfo.flavor })) continue;
            jobsById.set(jid, {
              jobId: jid,
              name: jname,
              own: true,
              queueId: q.id,
              queueName: qName,
              region: String(data.region || q.region || 'cn-beijing'),
              status: String(j.Status?.State || j.State || 'Running'),
              gpuCount: specInfo.gpuCount,
              model: specInfo.model,
              flavor: specInfo.flavor,
              createTime: String(j.CreateTime || j.CreatedAt || '').slice(0, 19).replace('T', ' '),
              elapsedSec: 0,
            });
          }
          succeededQueueIds.add(q.id);
          return {
            id: q.id,
            name: qName,
            model: q.model || q.name,
            region: String(data.region || q.region || 'cn-beijing'),
            gpuTotal: total,
            gpuAllocated: allocated,
            gpuFree: free,
            freeWorkers8: Math.floor(free / 8),
            totalRunningJobs: running.length,
            handiJobs: 0,
            handiQueueingJobs: 0,
            handiTotalJobs: 0,
            handiGpus: 0,
            handiQueueingGpus: 0,
          };
        } catch (err) {
          errors.push(`${q.name}: ${err.message}`);
          failedQueueIds.add(q.id);
          return null;
        }
      }));
      for (let i = 0; i < activeQueues.length; i++) {
        const r = results[i];
        if (r) {
          queueSnaps.push(r);
        } else {
          const cached = cachedById.get(activeQueues[i].id);
          if (cached) queueSnaps.push({ ...cached });
        }
      }
    }

    let volcBinOk = false;
    if (volcBin) {
      try {
        let raw;
        try {
          raw = await this.exec(
            volcBin,
            ['ml_task', 'list', '--status', VOLC_TASK_LIST_STATUSES, '--limit', '200', '--output', 'json'],
            { timeout: 15000 },
          );
        } catch (primaryErr) {
          const msg = String(primaryErr?.message || '');
          if (/flag|arg|param|option|status|invalid|unknown|unsupported|illegal|参数|不支持|非法|状态|waiting|scaling|recovering|initialized/i.test(msg)) {
            raw = await this.exec(
              volcBin,
              ['ml_task', 'list', '--status', VOLC_TASK_LIST_FALLBACK_STATUSES, '--limit', '200', '--output', 'json'],
              { timeout: 15000 },
            );
          } else {
            throw primaryErr;
          }
        }
        const list = parseVolcCliJsonArray(raw);
        volcBinOk = true;
        for (const j of list) {
          const jid = String(j.JobId || j.Id || '');
          const jname = String(j.JobName || j.Name || '');
          if (!jid || !isHandiJobName(jname, prefix)) continue;
          const qid = String(j.ResourceQueueId || '').trim();
          const qMeta = queueById.get(qid);
          const roleSpecs = pickVolcRoleSpecs(
            j.TaskRoleSpecs,
            j.ResourceConfig?.TaskRoleSpecs,
            j.ResourceConfig?.Roles,
            j.Roles,
          );
          const specInfo = parseVolcRoleSpecs(roleSpecs, qMeta?.model || 'GPU');
          if (isRemovedVolcA800({
            queueId: qid,
            queueName: qMeta?.name || j.ResourceQueueName || '',
            model: specInfo.model,
            flavor: specInfo.flavor,
          })) continue;
          if (qid && activeQueues.length && !qMeta) continue;
          const prev = jobsById.get(jid);
          const mergedGpuCount = specInfo.gpuCount > 0 ? specInfo.gpuCount : (prev?.gpuCount || 0);
          const mergedModel = specInfo.model && specInfo.model !== 'GPU' ? specInfo.model : (prev?.model || specInfo.model);
          jobsById.set(jid, {
            ...prev,
            jobId: jid,
            name: jname,
            own: true,
            _source: prev?._source || (prev ? 'mlpctl' : 'volc_cli'),
            queueId: qid || prev?.queueId || '',
            queueName: qMeta?.name || prev?.queueName || (mergedModel.includes('A100') ? 'A100' : qid || 'MLP'),
            region: qMeta?.region || prev?.region || 'cn-beijing',
            status: String(j.Status || 'Running'),
            gpuCount: mergedGpuCount,
            model: mergedModel,
            flavor: specInfo.flavor || prev?.flavor || '',
            createTime: String(j.Start || j.CreateTime || '').slice(0, 19).replace('T', ' ') || prev?.createTime || '',
            elapsedSec: Number(j.Elapsed || 0) || prev?.elapsedSec || 0,
          });
        }
      } catch (err) {
        errors.push(`volc cli: ${err.message}`);
      }
    }

    // Retain volcBin-only cached jobs when volcBin failed this round (even if mlpctl/Primatix
    // returned empty), BEFORE Primatix 1-to-1 dedup so they participate in deduplication.
    if (volcBin && !volcBinOk) {
      for (const cached of this.volcJobs || []) {
        if (cached._source !== 'volc_cli') continue;
        if (jobsById.has(cached.jobId) || isRemovedVolcA800(cached)) continue;
        jobsById.set(cached.jobId, { ...cached, _staleCache: true });
      }
    }

    let primatixOk = false;
    const failedPrimatixRawStates = new Set();
    if (primatixConfigured) {
      const redact = (v) => redactSecret(v, primatixCfg.token);
      const primatixById = new Map();
      const primatixResults = await Promise.all(PRIMATIX_ACTIVE_STATES.map(async (st) => {
        const collected = [];
        const seenCursors = new Set();
        let cursor = '';
        try {
          for (let page = 0; page < PRIMATIX_MAX_PAGES; page++) {
            const cursorQs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
            const url = `${primatixCfg.url}/v1/jobs?project_id=user-jobs&state=${encodeURIComponent(st)}&limit=100${cursorQs}`;
            const res = await this.fetchImpl(url, {
              method: 'GET',
              headers: { Authorization: `Bearer ${primatixCfg.token}` },
              signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) return { ok: false, state: st, items: [] };
            const payload = await res.json();
            const items = Array.isArray(payload?.items)
              ? payload.items
              : (Array.isArray(payload?.jobs) ? payload.jobs : (Array.isArray(payload) ? payload : []));
            collected.push(...items);
            const nextCursor = String(payload?.next_cursor || '').trim();
            if (!nextCursor || seenCursors.has(nextCursor) || items.length === 0) break;
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }
          return { ok: true, state: st, items: collected };
        } catch {
          return { ok: false, state: st, items: [] };
        }
      }));

      for (const r of primatixResults) {
        if (!r.ok) {
          failedPrimatixRawStates.add(String(r.state || '').trim().toLowerCase());
          continue;
        }
        primatixOk = true;
        for (const item of r.items) {
          if (!item || typeof item !== 'object') continue;
          if (String(item.placement?.target_id || '').trim() !== 'mlp-bj') continue;
          const pid = redact(String(item.id || '').trim());
          if (!pid) continue;
          const rawName = redact(String(item.name || pid).trim());
          const execTaskName = redact(String(item.execution?.task_name || item.executions?.[0]?.task_name || '').trim());
          if (!isHandiJobName(rawName, prefix) && !isHandiJobName(execTaskName, prefix)) continue;

          const accels = Array.isArray(item.resources?.accelerators) ? item.resources.accelerators : [];
          let gpuCount = accels.reduce((sum, a) => sum + (Number(a?.count) || 0), 0);
          const offerId = redact(String(item.placement?.offer_id || '').trim());
          if (!(gpuCount > 0) && offerId) {
            const m = offerId.match(/gpu[-_]?(\d+)/i);
            if (m) gpuCount = Number(m[1]) || 0;
          }
          const acc0 = accels[0] || {};
          const rawModel = redact(String(acc0.model || '').trim());
          const memBytes = Number(acc0.memory_bytes_each || 0) || 0;
          let model = rawModel || 'A100-80G';
          if (/^a100$/i.test(model) && (memBytes >= 75e9 || memBytes === 0)) model = 'A100-80G';
          const createdMs = toTimestampMs(item.created_at);
          const createTime = createdMs > 0 ? new Date(createdMs).toISOString().slice(0, 19).replace('T', ' ') : '';
          const rawState = String(item.state || r.state || '').trim().toLowerCase();
          const mappedStatus = mapPrimatixStateToVolcStatus(rawState);

          const existingPmx = primatixById.get(pid);
          if (existingPmx) {
            if (primatixStatusPriority(mappedStatus) > primatixStatusPriority(existingPmx.status)) {
              existingPmx.status = mappedStatus;
              existingPmx.primatixRawState = rawState;
            }
            if (!(existingPmx.gpuCount > 0) && gpuCount > 0) existingPmx.gpuCount = gpuCount;
            if (!existingPmx.execTaskName && execTaskName) existingPmx.execTaskName = execTaskName;
            if (!existingPmx.createTime && createTime) existingPmx.createTime = createTime;
            if (!existingPmx.offerId && offerId) existingPmx.offerId = offerId;
          } else {
            primatixById.set(pid, {
              primatixJobId: pid,
              primatixRawState: rawState,
              name: rawName,
              execTaskName,
              status: mappedStatus,
              gpuCount,
              model,
              offerId,
              createTime,
            });
          }
        }
      }

      // Restore cached Primatix-only records strictly by failed raw state BEFORE
      // running 1-to-1 deduplication against this round's cluster jobsById.
      if (failedPrimatixRawStates.size > 0) {
        for (const cached of this.volcJobs || []) {
          if (cached.source !== 'primatix') continue;
          const cachedRaw = String(cached.primatixRawState || '').trim().toLowerCase();
          if (!cachedRaw || !failedPrimatixRawStates.has(cachedRaw)) continue;
          const pid = String(cached.primatixJobId || cached.jobId || '').trim();
          if (!pid) continue;
          const existingPmx = primatixById.get(pid);
          if (existingPmx) {
            if (primatixStatusPriority(cached.status) > primatixStatusPriority(existingPmx.status)) {
              existingPmx.status = cached.status;
              existingPmx.primatixRawState = cachedRaw;
            }
            if (!(existingPmx.gpuCount > 0) && Number(cached.gpuCount) > 0) existingPmx.gpuCount = Number(cached.gpuCount);
          } else {
            primatixById.set(pid, {
              _staleCache: true,
              primatixJobId: pid,
              primatixRawState: cachedRaw,
              name: String(cached.name || pid),
              execTaskName: String(cached.primatixTaskName || cached.execTaskName || ''),
              status: String(cached.status || mapPrimatixStateToVolcStatus(cachedRaw)),
              gpuCount: Number(cached.gpuCount) || 0,
              model: String(cached.model || 'A100-80G'),
              offerId: String(cached.flavor || ''),
              createTime: String(cached.createTime || ''),
            });
          }
        }
      }

      if (primatixById.size) {
        const pmxList = [...primatixById.values()];
        const clusterJobs = [...jobsById.values()].filter((j) => j.source !== 'primatix');
        const matchedClusterIds = new Set();
        const matchedPmxIds = new Set();

        const bindClusterJob = (clusterJob, pj) => {
          matchedClusterIds.add(clusterJob.jobId);
          matchedPmxIds.add(pj.primatixJobId);
          clusterJob.primatixJobId = pj.primatixJobId;
          clusterJob.primatixRawState = pj.primatixRawState;
          if (pj.execTaskName) clusterJob.primatixTaskName = pj.execTaskName;
          if (clusterJob._staleCache && !pj._staleCache && pj.status) {
            clusterJob.status = pj.status;
          }
          if (!(Number(clusterJob.gpuCount) > 0) && pj.gpuCount > 0) clusterJob.gpuCount = pj.gpuCount;
          if ((!clusterJob.model || clusterJob.model === 'GPU') && pj.model) clusterJob.model = pj.model;
        };

        // Global Pass 1: exact ID (jobId/primatixJobId) or exact execution.task_name (case-insensitive).
        for (const pj of pmxList) {
          const execLower = pj.execTaskName.toLowerCase();
          const exact = clusterJobs.find((j) => {
            if (matchedClusterIds.has(j.jobId)) return false;
            if (j.jobId === pj.primatixJobId || (j.primatixJobId && j.primatixJobId === pj.primatixJobId)) return true;
            if (!execLower) return false;
            return String(j.name || '').trim().toLowerCase() === execLower;
          });
          if (exact) bindClusterJob(exact, pj);
        }

        // Global Pass 2a-1: same state class + exact normalized name (no suffix stripped).
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          const pjClass = classifyGpuJobState(pj.status);
          const exactNorm = clusterJobs.find((j) => {
            if (matchedClusterIds.has(j.jobId)) return false;
            if (classifyGpuJobState(j.status) !== pjClass) return false;
            const cNorm = normalizeGpuLiveName(j.name);
            return cNorm && (cNorm === normalizeGpuLiveName(pj.name)
              || (pj.execTaskName && cNorm === normalizeGpuLiveName(pj.execTaskName)));
          });
          if (exactNorm) bindClusterJob(exactNorm, pj);
        }

        // Global Pass 2a-2: same state class + cluster-side suffix stripped exact equality.
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          const pjClass = classifyGpuJobState(pj.status);
          const exactStripped = clusterJobs.find((j) => {
            if (matchedClusterIds.has(j.jobId)) return false;
            if (classifyGpuJobState(j.status) !== pjClass) return false;
            return isClusterStrippedNameEqual(pj.name, j.name)
              || (pj.execTaskName && isClusterStrippedNameEqual(pj.execTaskName, j.name));
          });
          if (exactStripped) bindClusterJob(exactStripped, pj);
        }

        // Global Pass 2b: same state class + prefix match fallback.
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          const pjClass = classifyGpuJobState(pj.status);
          let bestJob = null;
          let bestLen = -1;
          for (const j of clusterJobs) {
            if (matchedClusterIds.has(j.jobId)) continue;
            if (classifyGpuJobState(j.status) !== pjClass) continue;
            const m1 = isNormalizedGpuNameMatch(pj.name, j.name);
            const m2 = pj.execTaskName ? isNormalizedGpuNameMatch(pj.execTaskName, j.name) : { hit: false, liveBaseLen: 0 };
            const len = Math.max(m1.hit ? m1.liveBaseLen : -1, m2.hit ? m2.liveBaseLen : -1);
            if (len > bestLen) {
              bestLen = len;
              bestJob = j;
            }
          }
          if (bestJob) bindClusterJob(bestJob, pj);
        }

        // Global Pass 3a-1: cross-state + exact normalized name (no suffix stripped).
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          const exactNorm = clusterJobs.find((j) => {
            if (matchedClusterIds.has(j.jobId)) return false;
            const cNorm = normalizeGpuLiveName(j.name);
            return cNorm && (cNorm === normalizeGpuLiveName(pj.name)
              || (pj.execTaskName && cNorm === normalizeGpuLiveName(pj.execTaskName)));
          });
          if (exactNorm) bindClusterJob(exactNorm, pj);
        }

        // Global Pass 3a-2: cross-state + cluster-side suffix stripped exact equality.
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          const exactStripped = clusterJobs.find((j) => {
            if (matchedClusterIds.has(j.jobId)) return false;
            return isClusterStrippedNameEqual(pj.name, j.name)
              || (pj.execTaskName && isClusterStrippedNameEqual(pj.execTaskName, j.name));
          });
          if (exactStripped) bindClusterJob(exactStripped, pj);
        }

        // Global Pass 3b: cross-state + prefix match fallback.
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          let bestJob = null;
          let bestLen = -1;
          for (const j of clusterJobs) {
            if (matchedClusterIds.has(j.jobId)) continue;
            const m1 = isNormalizedGpuNameMatch(pj.name, j.name);
            const m2 = pj.execTaskName ? isNormalizedGpuNameMatch(pj.execTaskName, j.name) : { hit: false, liveBaseLen: 0 };
            const len = Math.max(m1.hit ? m1.liveBaseLen : -1, m2.hit ? m2.liveBaseLen : -1);
            if (len > bestLen) {
              bestLen = len;
              bestJob = j;
            }
          }
          if (bestJob) bindClusterJob(bestJob, pj);
        }

        // Insert unmatched Primatix jobs independently so totals are never lost.
        for (const pj of pmxList) {
          if (matchedPmxIds.has(pj.primatixJobId)) continue;
          jobsById.set(pj.primatixJobId, {
            jobId: pj.primatixJobId,
            primatixJobId: pj.primatixJobId,
            primatixTaskName: pj.execTaskName,
            primatixRawState: pj.primatixRawState,
            name: pj.name,
            own: true,
            source: 'primatix',
            queueId: defaultVolcQueue?.id || 'q-20260723185157-pwvrx',
            queueName: defaultVolcQueue?.name || 'A100',
            region: defaultVolcQueue?.region || 'cn-beijing',
            status: pj.status,
            gpuCount: pj.gpuCount,
            model: pj.model,
            flavor: pj.offerId,
            createTime: pj.createTime,
            elapsedSec: 0,
          });
        }
      }
    }

    if (failedQueueIds.size > 0 && !volcBinOk && !primatixOk) {
      for (const j of this.volcJobs || []) {
        if (failedQueueIds.has(j.queueId) && !jobsById.has(j.jobId) && !isRemovedVolcA800(j)) {
          jobsById.set(j.jobId, { ...j, _staleCache: true });
        }
      }
    }

    const volcJobs = [...jobsById.values()].map((j) => {
      if (!('_staleCache' in j)) return j;
      const { _staleCache, ...clean } = j;
      return clean;
    });
    for (const q of queueSnaps) {
      const qJobs = volcJobs.filter((j) => j.queueId === q.id || j.queueName.toUpperCase() === q.name.toUpperCase());
      const runningJobs = qJobs.filter((j) => classifyGpuJobState(j.status) === 'running');
      const queueingJobs = qJobs.filter((j) => classifyGpuJobState(j.status) !== 'running');
      q.handiJobs = runningJobs.length;
      q.handiGpus = runningJobs.reduce((sum, j) => sum + (j.gpuCount || 0), 0);
      q.handiQueueingJobs = queueingJobs.length;
      q.handiQueueingGpus = queueingJobs.reduce((sum, j) => sum + (j.gpuCount || 0), 0);
      q.handiTotalJobs = qJobs.length;
    }

    const sanitizeVolcErr = (msg) => redactSecret(msg, primatixCfg.token);

    if (succeededQueueIds.size || volcBinOk || primatixOk || !errors.length) {
      this.volcQueues = queueSnaps;
      this.volcJobs = volcJobs;
      this.volcError = errors.length ? sanitizeVolcErr(errors.join('; ')) : '';
      if (errors.length) log('warn', 'gpu.volc.poll', { message: this.volcError });
      this.emitIfChanged();
    } else if (errors.length) {
      this.volcError = sanitizeVolcErr(errors.join('; '));
      log('warn', 'gpu.volc.poll', { message: this.volcError });
      this.emitIfChanged();
    }
    return { queues: this.volcQueues, jobs: this.volcJobs };
  }

  async pollHetao({ force = false } = {}) {
    if (!this.hetaoEnabled || !this.exec || !this.hetaoHost) return { pools: this.hetaoPools, jobs: this.hetaoJobs };
    const now = Date.now();
    if (!force && this.hetaoPolledAt && now - this.hetaoPolledAt < this.hetaoPollMs) {
      return { pools: this.hetaoPools, jobs: this.hetaoJobs };
    }
    this.hetaoPolledAt = now;
    const ws = this.hetaoWorkspace.replace(/[^a-zA-Z0-9._-]/g, '');
    const slimPy = 'import sys,json\nraw=sys.stdin.read()\ni=raw.find("[")\nif i<0: print("[]"); sys.exit(0)\ndata=json.loads(raw[i:])\nout=[]\nfor j in (data if isinstance(data,list) else []):\n  out.append({"name":j.get("name"),"display_name":j.get("display_name"),"status":j.get("status"),"state":j.get("state"),"scheduling":j.get("scheduling"),"create_time":j.get("create_time"),"resource_pool":j.get("resource_pool"),"roles":[{"total_replicas":r.get("total_replicas"),"resource_spec":[{"name":s.get("name"),"description":s.get("description"),"replicas":s.get("replicas"),"limits":s.get("limits"),"requests":s.get("requests")} for s in (r.get("resource_spec") or [])]} for r in (j.get("roles") or [])]})\nprint(json.dumps(out))';
    const remoteScript = [
      'SCO="$HOME/.sco/bin/sco"',
      'echo "---USAGE_01E---"',
      '"$SCO" aec2 clusters usage --name computing-cluster-01e 2>/dev/null || true',
      'echo "---USAGE_01E_02---"',
      '"$SCO" aec2 clusters usage --name computing-cluster-01e-02 2>/dev/null || true',
      'echo "---JOBS_RUNNING---"',
      `"$SCO" acp jobs list --workspace-name ${ws} --state RUNNING --page-size 200 --format json 2>/dev/null | python3 -c '${slimPy}' || echo "[]"`,
      'echo "---JOBS_QUEUEING---"',
      `"$SCO" acp jobs list --workspace-name ${ws} --state QUEUEING --page-size 100 --format json 2>/dev/null | python3 -c '${slimPy}' || echo "[]"`,
    ].join('\n');
    try {
      const stdout = await this.exec('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-o', 'StrictHostKeyChecking=yes',
        this.hetaoHost,
        remoteScript,
      ], { timeout: 12000 });
      const parsed = parseHetaoScoOutput(stdout, {
        taskPrefix: this.taskPrefix,
        standardQuota: this.hetaoStandardQuota,
        now,
      });
      if (parsed.pools.length) {
        this.hetaoPools = parsed.pools;
        this.hetaoJobs = parsed.jobs;
        this.hetaoError = parsed.error;
      } else {
        this.hetaoError = parsed.error || 'SenseCore SCO 查询失败';
      }
      this.emitIfChanged();
    } catch (err) {
      this.hetaoError = err.message ? `HTPC/SCO 不可达 (${err.message.split('\n')[0].slice(0, 60)})` : 'HTPC/SCO 不可达';
      this.emitIfChanged();
    }
    return { pools: this.hetaoPools, jobs: this.hetaoJobs };
  }

  // Poll Huawei Ascend 910C capacity & active jobs from sched API (token is never logged).
  async pollHuawei({ force = false } = {}) {
    if (!this.huaweiEnabled || !this.fetchImpl) return { pools: this.huaweiPools, jobs: this.huaweiJobs };
    const now = Date.now();
    if (!force && this.huaweiPolledAt && now - this.huaweiPolledAt < this.huaweiPollMs) {
      return { pools: this.huaweiPools, jobs: this.huaweiJobs };
    }
    const cfg = readSchedClientConfig(this.huaweiConfigPath);
    if (!cfg.url || !cfg.token) {
      this.huaweiError = cfg.error || '';
      if (cfg.error) this.emitIfChanged();
      return { pools: this.huaweiPools, jobs: this.huaweiJobs };
    }
    this.huaweiPolledAt = now;
    try {
      const headers = { Authorization: `Bearer ${cfg.token}` };
      const [capRes, jobsRes] = await Promise.all([
        this.fetchImpl(`${cfg.url}/v1/capacity`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(15000),
        }),
        this.fetchImpl(`${cfg.url}/v1/jobs?limit=200`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(15000),
        }),
      ]);
      if (!capRes.ok) throw new Error(`sched /v1/capacity HTTP ${capRes.status}`);
      if (!jobsRes.ok) throw new Error(`sched /v1/jobs HTTP ${jobsRes.status}`);
      const [capData, jobsData] = await Promise.all([capRes.json(), jobsRes.json()]);
      const parsed = combineHuaweiSchedTelemetry(capData, jobsData, {
        taskPrefix: this.taskPrefix,
        now,
      });
      this.huaweiPools = parsed.pools;
      this.huaweiJobs = parsed.jobs;
      this.huaweiError = parsed.error || '';
      this.emitIfChanged();
    } catch (err) {
      const rawMsg = String(err?.message || 'sched 查询失败').split('\n')[0].slice(0, 80);
      const safeMsg = cfg.token ? rawMsg.split(cfg.token).join('***') : rawMsg;
      this.huaweiError = safeMsg;
      log('warn', 'gpu.huawei.poll', { message: safeMsg });
      this.emitIfChanged();
    }
    return { pools: this.huaweiPools, jobs: this.huaweiJobs };
  }

  emitIfChanged() {
    const sig = JSON.stringify([
      this.localGpus.map((g) => [g.index, g.utilization, g.memoryUsedMb, g.temperatureC, g.processes?.length || 0]),
      this.hetaoPools.map((p) => [p.id, p.gpuAllocated, p.gpuFree, p.gpuTotal, p.runningJobs, p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus]),
      this.hetaoJobs.map((j) => [j.jobId, j.status, j.gpuCount]),
      this.huaweiPools.map((p) => [p.id, p.gpuAllocated, p.gpuFree, p.gpuTotal, p.runningJobs, p.queueingGpus, p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus, p.admissionFrozen]),
      this.huaweiJobs.map((j) => [j.jobId, j.status, j.gpuCount]),
      this.gongjiJobs.map((j) => [j.taskId, j.status, j.jobStatus, j.costYuan]),
      this.volcJobs.map((j) => [j.jobId, j.status, j.gpuCount]),
      this.volcQueues.map((q) => [q.id, q.gpuAllocated, q.gpuFree, q.gpuTotal, q.handiJobs, q.handiGpus, q.handiQueueingJobs, q.handiQueueingGpus]),
      this.hetaoError,
      this.huaweiError,
      this.gongjiError,
      this.volcError,
    ]);
    if (sig === this._lastPollSig) return false;
    this._lastPollSig = sig;
    this.emit('changed');
    return true;
  }

  _runPoll({ forceHetao = false, forceHuawei = false, forceGongji = false, forceVolc = false } = {}) {
    const p = (async () => {
      try {
        const gpuCsv = await this.exec('nvidia-smi', [
          '--query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit',
          '--format=csv,noheader,nounits',
        ], { timeout: 3000 });
        const gpus = parseNvidiaGpus(gpuCsv);
        const appCsv = await this.exec('nvidia-smi', [
          '--query-compute-apps=gpu_uuid,pid,process_name,used_memory',
          '--format=csv,noheader,nounits',
        ], { timeout: 3000 }).catch(() => '');
        const apps = parseNvidiaApps(appCsv);
        const snap = apps.length ? await procSnapshot().catch(() => null) : null;
        const byUuid = new Map(gpus.map((g) => [g.uuid, g]));
        for (const app of apps) {
          const gpu = byUuid.get(app.gpuUuid);
          if (gpu) gpu.processes.push({ ...app, session: this.findOwningSession(app.pid, snap) });
        }
        this.localGpus = gpus;
        this.lastPolledAt = Date.now();
        this.emitIfChanged();
      } catch {
        this.localGpus = [];
        this.lastPolledAt = Date.now();
      }
      await Promise.all([
        this.pollHetao({ force: forceHetao || forceGongji }),
        this.pollHuawei({ force: forceHuawei || forceGongji }),
        this.pollGongji({ force: forceGongji }),
        this.pollVolc({ force: forceVolc || forceGongji }),
      ]);
      return this.localGpus;
    })();
    this._pollPromise = p;
    p.finally(() => {
      if (this._pollPromise === p) this._pollPromise = null;
    });
    return p;
  }

  poll({ forceHetao = false, forceHuawei = false, forceGongji = false, forceVolc = false } = {}) {
    if (this._pollPromise) {
      if (!forceHetao && !forceHuawei && !forceGongji && !forceVolc) return this._pollPromise;
      if (forceHetao || forceGongji) this._pendingForce.hetao = true;
      if (forceHuawei || forceGongji) this._pendingForce.huawei = true;
      if (forceGongji) this._pendingForce.gongji = true;
      if (forceVolc || forceGongji) this._pendingForce.volc = true;
      if (!this._queuedPollPromise) {
        this._queuedPollPromise = this._pollPromise
          .catch(() => {})
          .then(() => {
            const nextForceHetao = this._pendingForce.hetao;
            const nextForceHuawei = this._pendingForce.huawei;
            const nextForceGongji = this._pendingForce.gongji;
            const nextForceVolc = this._pendingForce.volc;
            this._pendingForce.hetao = false;
            this._pendingForce.huawei = false;
            this._pendingForce.gongji = false;
            this._pendingForce.volc = false;
            this._queuedPollPromise = null;
            return this._runPoll({
              forceHetao: nextForceHetao,
              forceHuawei: nextForceHuawei,
              forceGongji: nextForceGongji,
              forceVolc: nextForceVolc,
            });
          });
      }
      return this._queuedPollPromise;
    }
    return this._runPoll({ forceHetao, forceHuawei, forceGongji, forceVolc });
  }

  pollAll() {
    return this.poll({ forceHetao: true, forceHuawei: true, forceGongji: true, forceVolc: true });
  }

  refresh() {
    return this.pollAll();
  }

  register({
    cluster = '',
    host = '',
    gpus = ['0'],
    session = '',
    task = '',
    model = '',
    jobId = '',
    note = '',
    projectId = '',
    memoryGb = null,
    utilization = null,
    status = 'running',
    ttlMinutes = 240,
  } = {}) {
    const normCluster = normalizeCluster(cluster, host);
    const defaultHost = normCluster === 'gongji'
      ? 'gongji'
      : normCluster === 'volc'
        ? 'volc-mlp'
        : normCluster === 'hetao'
          ? this.hetaoWorkspace
          : normCluster === 'huawei'
            ? 'huawei-eacv'
            : 'local';
    const gpuList = Array.isArray(gpus)
      ? gpus.map((g) => String(g).trim()).filter(Boolean)
      : String(gpus || '0').split(',').map((g) => g.trim()).filter(Boolean);
    if (!gpuList.length) throw new Error('at least one GPU index/id is required');
    const now = Date.now();
    const ttl = Math.max(0, Number(ttlMinutes) || 0);
    const normJobId = String(jobId || '').trim();
    const normProjectId = String(projectId || '').trim();

    // Idempotent upsert when re-registering the same (cluster, jobId).
    const existing = normJobId
      ? this.leases.find((l) => l.cluster === normCluster && l.jobId === normJobId)
      : null;

    if (existing) {
      existing.host = String(host || existing.host || defaultHost).trim();
      existing.gpus = gpuList;
      if (session) existing.session = String(session).trim();
      if (task) existing.task = String(task).trim();
      if (model) existing.model = String(model).trim();
      if (note) existing.note = String(note).trim();
      if (normProjectId) existing.projectId = normProjectId;
      if (memoryGb !== null && memoryGb !== '') existing.memoryGb = Number(memoryGb);
      if (utilization !== null && utilization !== '') existing.utilization = Number(utilization);
      existing.status = String(status || 'running');
      existing.updatedAt = now;
      existing.expiresAt = ttl > 0 ? now + ttl * 60000 : null;
      this.save();
      this.emit('changed');
      return existing;
    }

    const lease = {
      id: uid(),
      cluster: normCluster,
      host: String(host || defaultHost).trim(),
      gpus: gpuList,
      jobId: normJobId,
      projectId: normProjectId,
      session: String(session || '').trim(),
      task: String(task || '').trim() || 'GPU job',
      model: String(model || '').trim(),
      note: String(note || '').trim(),
      memoryGb: memoryGb !== null && memoryGb !== '' ? Number(memoryGb) : null,
      utilization: utilization !== null && utilization !== '' ? Number(utilization) : null,
      status: String(status || 'running'),
      startedAt: now,
      updatedAt: now,
      expiresAt: ttl > 0 ? now + ttl * 60000 : null,
    };
    this.leases.unshift(lease);
    this.save();
    this.emit('changed');
    log('info', 'gpu.register', { id: lease.id, cluster: lease.cluster, host: lease.host, gpus: lease.gpus, jobId: lease.jobId, session: lease.session });
    return lease;
  }

  heartbeat(id, { status, note, utilization, memoryGb, ttlMinutes } = {}) {
    const lease = this.leases.find((l) => l.id === id || (l.jobId && l.jobId === id));
    if (!lease) throw new Error(`gpu lease not found: ${id}`);
    const now = Date.now();
    if (status) lease.status = String(status);
    if (note !== undefined) lease.note = String(note);
    if (utilization !== undefined && utilization !== null) lease.utilization = Number(utilization);
    if (memoryGb !== undefined && memoryGb !== null) lease.memoryGb = Number(memoryGb);
    if (ttlMinutes !== undefined) lease.expiresAt = Number(ttlMinutes) > 0 ? now + Number(ttlMinutes) * 60000 : null;
    lease.updatedAt = now;
    this.save();
    this.emit('changed');
    return lease;
  }

  release({ id, session, jobId, cluster } = {}) {
    const before = this.leases.length;
    if (id) this.leases = this.leases.filter((l) => l.id !== id);
    else if (jobId) this.leases = this.leases.filter((l) => !(l.jobId === String(jobId) && (!cluster || l.cluster === normalizeCluster(cluster))));
    else if (session) this.leases = this.leases.filter((l) => !(l.session === session && (!cluster || l.cluster === normalizeCluster(cluster))));
    else throw new Error('specify lease id, jobId, or session');
    const removed = before - this.leases.length;
    if (removed) {
      this.save();
      this.emit('changed');
    }
    return { released: removed };
  }

  renameSessionRef(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return;
    let touched = false;
    for (const l of this.leases) {
      if (l.session === oldName) { l.session = newName; touched = true; }
    }
    if (touched) {
      this.save();
      this.emit('changed');
    }
  }

  snapshot() {
    const now = Date.now();
    const liveJobsByCluster = {
      hetao: this.hetaoJobs,
      huawei: this.huaweiJobs,
      gongji: this.gongjiJobs,
      volc: this.volcJobs,
    };

    const leases = this.leases.map((l) => {
      const cluster = normalizeCluster(l.cluster, l.host);
      const liveJob = cluster !== 'local' ? matchLeaseToLiveJob(l, liveJobsByCluster[cluster]) : null;
      const matchedJobId = liveJob ? String(liveJob.jobId || liveJob.taskId || '') : '';
      const liveStatus = liveJob ? String(liveJob.status ?? '') : '';
      const sourceStatus = liveJob ? liveStatus : String(l.status ?? '');
      const effectiveStatus = classifyGpuJobState(sourceStatus) === 'queued' ? 'queued' : 'running';
      const out = {
        ...l,
        cluster,
        jobId: String(l.jobId || ''),
        matchedJobId,
        expired: Boolean(l.expiresAt && l.expiresAt <= now),
        effectiveStatus,
      };
      if (liveJob) out.liveStatus = liveStatus;
      return out;
    });
    const active = (list) => list.filter((l) => !l.expired && l.status !== 'done' && l.status !== 'stopped');
    const gpuUnits = (l) => {
      const gpus = Array.isArray(l.gpus) ? l.gpus : [];
      if (gpus.length === 1 && /^x?\d+$/.test(gpus[0]) && l.cluster !== 'local' && Number(gpus[0].replace(/^x/, '')) > 0) {
        return Number(gpus[0].replace(/^x/, ''));
      }
      return gpus.length;
    };

    const localLeases = leases.filter((l) => l.cluster === 'local');
    const hetaoLeases = leases.filter((l) => l.cluster === 'hetao');
    const huaweiLeases = leases.filter((l) => l.cluster === 'huawei');
    const gongjiLeases = leases.filter((l) => l.cluster === 'gongji');
    const volcLeases = leases.filter((l) => l.cluster === 'volc');

    // Split every cluster into actually-running GPU cards vs queued cards. Linked leases
    // are deduplicated against live jobs; unlinked active leases fall back to their own status.
    const clusterMetrics = (liveJobs, idKey, leaseList, { countFallback = 0 } = {}) => {
      let activeGpus = 0;
      let queuedGpus = 0;
      let runningJobs = 0;
      let queuedJobs = 0;
      for (const j of liveJobs || []) {
        const cnt = Number(j?.gpuCount) || countFallback;
        if (classifyGpuJobState(j?.status) === 'running') {
          activeGpus += cnt;
          runningJobs += 1;
        } else {
          queuedGpus += cnt;
          queuedJobs += 1;
        }
      }
      let extraLeaseRunningGpus = 0;
      let extraLeaseQueuedGpus = 0;
      const activeLeaseList = active(leaseList);
      for (const l of activeLeaseList) {
        // Any lease linked to a live job is already counted by the live-job loop,
        // whether matched by exact cluster ID or by normalized task name.
        if (l.matchedJobId) continue;
        const cnt = gpuUnits(l);
        if (l.effectiveStatus === 'queued') {
          queuedGpus += cnt;
          extraLeaseQueuedGpus += cnt;
          queuedJobs += 1;
        } else {
          activeGpus += cnt;
          extraLeaseRunningGpus += cnt;
          runningJobs += 1;
        }
      }
      return {
        activeGpus,
        queuedGpus,
        runningJobs,
        queuedJobs,
        activeLeases: activeLeaseList.length,
        extraLeaseRunningGpus,
        extraLeaseQueuedGpus,
      };
    };

    const activeLeases = active(leases);
    const localBusy = this.localGpus.filter((g) => g.utilization >= 10 || g.processes.length > 0).length;
    const stdPool = this.hetaoPools.find((p) => p.kind === 'standard') || null;

    const hetaoMetrics = clusterMetrics(this.hetaoJobs, 'jobId', hetaoLeases);
    const huaweiMetrics = clusterMetrics(this.huaweiJobs, 'jobId', huaweiLeases);
    const gongjiMetrics = clusterMetrics(this.gongjiJobs, 'taskId', gongjiLeases, { countFallback: 1 });
    const volcMetrics = clusterMetrics(this.volcJobs, 'jobId', volcLeases);
    const localLeaseMetrics = clusterMetrics([], 'jobId', localLeases);

    const huaweiHandiGpus = this.huaweiJobs.reduce(
      (sum, j) => (classifyGpuJobState(j.status) === 'running' ? sum + (j.gpuCount || 0) : sum),
      0,
    );
    const huaweiTotal = this.huaweiPools.reduce((sum, p) => sum + (p.gpuTotal || 0), 0);
    const huaweiUsed = this.huaweiPools.reduce((sum, p) => sum + (p.gpuAllocated || 0), 0);
    const huaweiFree = this.huaweiPools.reduce((sum, p) => sum + (p.gpuFree || 0), 0);
    const huaweiQueueingGpus = this.huaweiPools.reduce((sum, p) => sum + (p.queueingGpus || 0), 0);

    const gongjiOwnJobs = this.gongjiJobs.filter((j) => j.own);
    const a100Queue = this.volcQueues.find((q) => /a100/i.test(q.name)) || null;

    const runningLeases = activeLeases.filter((l) => l.effectiveStatus !== 'queued');
    const queuedLeases = activeLeases.filter((l) => l.effectiveStatus === 'queued');
    const registeredGpus = runningLeases.reduce((sum, l) => sum + gpuUnits(l), 0);
    const queuedRegisteredGpus = queuedLeases.reduce((sum, l) => sum + gpuUnits(l), 0);

    const totalRunningGpus = localBusy
      + hetaoMetrics.activeGpus
      + huaweiMetrics.activeGpus
      + gongjiMetrics.activeGpus
      + volcMetrics.activeGpus;
    const totalQueuedGpus = localLeaseMetrics.queuedGpus
      + hetaoMetrics.queuedGpus
      + huaweiMetrics.queuedGpus
      + gongjiMetrics.queuedGpus
      + volcMetrics.queuedGpus;

    return {
      hostName: this.hostName,
      hetaoWorkspace: this.hetaoWorkspace,
      taskPrefix: this.taskPrefix,
      lastPolledAt: this.lastPolledAt,
      hetaoPolledAt: this.hetaoPolledAt,
      hetaoError: this.hetaoError,
      huaweiPolledAt: this.huaweiPolledAt,
      huaweiError: this.huaweiError,
      gongjiPolledAt: this.gongjiPolledAt,
      gongjiError: this.gongjiError,
      volcPolledAt: this.volcPolledAt,
      volcError: this.volcError,
      localGpus: this.localGpus,
      hetaoPools: this.hetaoPools,
      hetaoJobs: this.hetaoJobs,
      huaweiPools: this.huaweiPools,
      huaweiJobs: this.huaweiJobs,
      gongjiJobs: this.gongjiJobs,
      volcQueues: this.volcQueues,
      volcJobs: this.volcJobs,
      leases,
      clusters: {
        local: {
          ...CLUSTER_META.local,
          localGpus: this.localGpus,
          leases: localLeases,
          totalGpus: this.localGpus.length,
          busyGpus: localBusy,
          activeGpus: localBusy,
          queuedGpus: localLeaseMetrics.queuedGpus,
          runningJobs: localLeaseMetrics.runningJobs,
          queuedJobs: localLeaseMetrics.queuedJobs,
          extraLeaseRunningGpus: localLeaseMetrics.extraLeaseRunningGpus,
          extraLeaseQueuedGpus: localLeaseMetrics.extraLeaseQueuedGpus,
        },
        hetao: {
          ...CLUSTER_META.hetao,
          workspace: this.hetaoWorkspace,
          pools: this.hetaoPools,
          liveJobs: this.hetaoJobs,
          leases: hetaoLeases,
          activeGpus: hetaoMetrics.activeGpus,
          queuedGpus: hetaoMetrics.queuedGpus,
          runningJobs: hetaoMetrics.runningJobs,
          queuedJobs: hetaoMetrics.queuedJobs,
          extraLeaseRunningGpus: hetaoMetrics.extraLeaseRunningGpus,
          extraLeaseQueuedGpus: hetaoMetrics.extraLeaseQueuedGpus,
          error: this.hetaoError,
        },
        huawei: {
          ...CLUSTER_META.huawei,
          pools: this.huaweiPools,
          liveJobs: this.huaweiJobs,
          leases: huaweiLeases,
          activeGpus: huaweiMetrics.activeGpus,
          queuedGpus: huaweiMetrics.queuedGpus,
          runningJobs: huaweiMetrics.runningJobs,
          queuedJobs: huaweiMetrics.queuedJobs,
          extraLeaseRunningGpus: huaweiMetrics.extraLeaseRunningGpus,
          extraLeaseQueuedGpus: huaweiMetrics.extraLeaseQueuedGpus,
          error: this.huaweiError,
        },
        gongji: {
          ...CLUSTER_META.gongji,
          liveJobs: this.gongjiJobs,
          ownJobs: gongjiOwnJobs.length,
          totalRaw: this.gongjiTotalRaw,
          leases: gongjiLeases,
          activeGpus: gongjiMetrics.activeGpus,
          queuedGpus: gongjiMetrics.queuedGpus,
          runningJobs: gongjiMetrics.runningJobs,
          queuedJobs: gongjiMetrics.queuedJobs,
          extraLeaseRunningGpus: gongjiMetrics.extraLeaseRunningGpus,
          extraLeaseQueuedGpus: gongjiMetrics.extraLeaseQueuedGpus,
        },
        volc: {
          ...CLUSTER_META.volc,
          queues: this.volcQueues,
          liveJobs: this.volcJobs,
          leases: volcLeases,
          activeGpus: volcMetrics.activeGpus,
          queuedGpus: volcMetrics.queuedGpus,
          runningJobs: volcMetrics.runningJobs,
          queuedJobs: volcMetrics.queuedJobs,
          extraLeaseRunningGpus: volcMetrics.extraLeaseRunningGpus,
          extraLeaseQueuedGpus: volcMetrics.extraLeaseQueuedGpus,
        },
      },
      summary: {
        localCount: this.localGpus.length,
        localBusy,
        hetaoQuotaTotal: stdPool?.gpuTotal ?? this.hetaoStandardQuota,
        hetaoQuotaUsed: stdPool?.gpuAllocated ?? 0,
        hetaoQuotaFree: stdPool?.gpuFree ?? this.hetaoStandardQuota,
        hetaoH100Used: stdPool?.h100Used ?? 0,
        hetao5090Used: stdPool?.g5090Used ?? 0,
        hetaoSpotUsed: stdPool?.spotUsed ?? 0,
        hetaoHandiJobs: this.hetaoJobs.length,
        hetaoLeases: active(hetaoLeases).length,
        hetaoGpus: hetaoMetrics.activeGpus,
        hetaoQueuedGpus: hetaoMetrics.queuedGpus,
        huaweiTotal,
        huaweiUsed,
        huaweiFree,
        huaweiQueueingGpus,
        huaweiHandiJobs: this.huaweiJobs.length,
        huaweiHandiGpus,
        huaweiLeases: active(huaweiLeases).length,
        huaweiGpus: huaweiMetrics.activeGpus,
        huaweiQueuedGpus: huaweiMetrics.queuedGpus,
        gongjiOwn: gongjiOwnJobs.length,
        gongjiTotal: this.gongjiJobs.length,
        gongjiGpus: gongjiMetrics.activeGpus,
        gongjiQueuedGpus: gongjiMetrics.queuedGpus,
        volcHandiJobs: this.volcJobs.length,
        volcLeases: active(volcLeases).length,
        volcGpus: volcMetrics.activeGpus,
        volcQueuedGpus: volcMetrics.queuedGpus,
        volcA100Total: a100Queue?.gpuTotal ?? 0,
        volcA100Free: a100Queue?.gpuFree ?? 0,
        volcA100Alloc: a100Queue?.gpuAllocated ?? 0,
        activeLeases: activeLeases.length,
        runningLeases: runningLeases.length,
        queuedLeases: queuedLeases.length,
        registeredGpus,
        queuedRegisteredGpus,
        totalRunningGpus,
        totalQueuedGpus,
      },
    };
  }
}
