import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLUSTER_META,
  GpuRegistry,
  HUAWEI_DIES_PER_CARD,
  classifyGpuJobState,
  combineHuaweiSchedTelemetry,
  huaweiDiesToCards,
  isQueuedGpuStatus,
  isRunningGpuStatus,
  matchLeaseToLiveJob,
  normalizeCluster,
  parseHuaweiSchedCapacity,
  parseHuaweiSchedJobs,
  parseVolcCliJsonArray,
  parseVolcRoleSpecs,
  readPrimatixJobsConfig,
  readSchedClientConfig,
} from '../src/gpu.mjs';
import { buildHandoffSnapshot } from '../src/web/handoff-snapshot.mjs';
import { harness } from './helpers.mjs';

test('normalizeCluster classifies Huawei Ascend 910C keywords and hosts', () => {
  assert.equal(CLUSTER_META.huawei.id, 'huawei');
  assert.equal(CLUSTER_META.huawei.label, '华为集群');
  assert.equal(CLUSTER_META.huawei.en, 'HUAWEI ASCEND 910C');

  for (const kw of ['huawei', '华为', 'ascend', '910c', '910b', 'snt9b', 'modelarts', 'huawei-eacv', 'pool-eacv', 'npu']) {
    assert.equal(normalizeCluster(kw), 'huawei', `cluster=${kw}`);
  }
  assert.equal(normalizeCluster('', 'huawei-eacv:regular'), 'huawei');
  assert.equal(normalizeCluster('', 'pool-eacv-910c'), 'huawei');
  assert.equal(normalizeCluster('unknown', 'huawei-modelarts'), 'huawei');
  // Ensure existing clusters remain unaffected
  assert.equal(normalizeCluster('', 'p18-eacv'), 'hetao');
  assert.equal(normalizeCluster('gongji'), 'gongji');
  assert.equal(normalizeCluster('volc'), 'volc');
  assert.equal(normalizeCluster('local'), 'local');
});

test('readSchedClientConfig reads valid JSON, handles missing file, and never leaks token on parse error', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-sched-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const validPath = path.join(tmp, 'client.json');
  fs.writeFileSync(validPath, JSON.stringify({
    url: 'https://sched.primatix-internal.com/',
    token: 'secret-tok-12345',
  }));
  const okCfg = readSchedClientConfig(validPath);
  assert.equal(okCfg.exists, true);
  assert.equal(okCfg.url, 'https://sched.primatix-internal.com');
  assert.equal(okCfg.token, 'secret-tok-12345');
  assert.equal(okCfg.error, '');

  const missingCfg = readSchedClientConfig(path.join(tmp, 'missing.json'));
  assert.equal(missingCfg.exists, false);
  assert.equal(missingCfg.url, '');
  assert.equal(missingCfg.token, '');
  assert.equal(missingCfg.error, '');

  const badPath = path.join(tmp, 'bad.json');
  fs.writeFileSync(badPath, '{ "token": "super-secret-leak-check"');
  const badCfg = readSchedClientConfig(badPath);
  assert.equal(badCfg.exists, true);
  assert.equal(badCfg.token, '');
  assert.ok(badCfg.error.length > 0);
  assert.equal(badCfg.error.includes('super-secret-leak-check'), false);
});

test('parseHuaweiSchedCapacity retains only Huawei domains and computes free slots & frozen status', () => {
  const cap = {
    domains: [
      {
        domain_id: 'huawei-eacv:regular',
        backend_id: 'huawei-modelarts',
        workspace: 'huawei-eacv',
        billing_mode: 'regular',
        capacity_vector: { accel: 512 },
        effective_used_accel: 272,
        free_slots: 240,
        admission_frozen: false,
        freeze_reason: null,
        active_reservations: [],
      },
      {
        domain_id: 'p18-eacv:regular',
        backend_id: 'sensecore-sco',
        workspace: 'p18-eacv',
        billing_mode: 'regular',
        capacity_vector: { accel: 80 },
        effective_used_accel: 40,
        free_slots: 40,
        admission_frozen: false,
        freeze_reason: null,
        active_reservations: [],
      },
      {
        domain_id: 'custom-domain:spot',
        backend_id: 'huawei-modelarts-spot',
        workspace: 'huawei-spot',
        billing_mode: 'spot',
        capacity_vector: { accel: 64 },
        effective_used_accel: 64,
        free_slots: 0,
        admission_frozen: true,
        freeze_reason: 'maintenance',
        active_reservations: [{ id: 'r1' }],
      },
    ],
  };

  const pools = parseHuaweiSchedCapacity(cap);
  assert.equal(HUAWEI_DIES_PER_CARD, 2);
  assert.equal(huaweiDiesToCards(512), 256);
  assert.equal(huaweiDiesToCards(1), 0.5);
  assert.equal(pools.length, 2);
  assert.equal(pools[0].id, 'huawei-eacv:regular');
  assert.equal(pools[0].gpuTotal, 256);
  assert.equal(pools[0].gpuAllocated, 136);
  assert.equal(pools[0].gpuFree, 120);
  assert.equal(pools[0].freeWorkers8, 15);
  assert.equal(pools[0].admissionFrozen, false);
  assert.equal(pools[0].model, 'Ascend 910C');

  assert.equal(pools[1].id, 'custom-domain:spot');
  assert.equal(pools[1].gpuTotal, 32);
  assert.equal(pools[1].gpuAllocated, 32);
  assert.equal(pools[1].gpuFree, 0);
  assert.equal(pools[1].admissionFrozen, true);
  assert.equal(pools[1].freezeReason, 'maintenance');
  assert.equal(pools[1].activeReservations, 1);
});

test('parseHuaweiSchedJobs filters mixed domains on client, drops terminal states, flags handi*, and converts float timestamps', () => {
  const nowSec = 1765700000;
  const nowMs = nowSec * 1000;
  const jobsData = {
    jobs: [
      {
        job_id: 'hw-run-handi',
        name: 'handi-vla-910c-16npu',
        display_name: 'handi-vla-910c-16npu',
        domain_id: 'huawei-eacv:regular',
        pool_id: 'pool-eacv',
        accelerator_class: 'ascend-910c',
        accel_count: 16,
        billing_mode: 'regular',
        state: 'RUNNING',
        group_id: 'grp-1',
        owner_display_name: 'alice',
        created_at: nowSec - 900.4,
        started_at: nowSec - 600.2,
      },
      {
        job_id: 'hw-queued-handi',
        name: 'handi-eval-8npu',
        display_name: 'handi-eval-8npu',
        domain_id: 'huawei-eacv:regular',
        pool_id: 'pool-eacv',
        accelerator_class: 'ascend-910c',
        accel_count: 8,
        billing_mode: 'regular',
        state: 'QUEUED',
        created_at: nowSec - 120.5,
        started_at: null,
      },
      {
        job_id: 'hw-run-other',
        name: 'colleague-llm-pretrain',
        display_name: 'colleague-llm-pretrain',
        domain_id: 'huawei-eacv:regular',
        pool_id: 'pool-eacv',
        accelerator_class: 'ascend-910c',
        accel_count: 64,
        billing_mode: 'regular',
        state: 'RUNNING',
        created_at: nowSec - 3600,
        started_at: nowSec - 3500,
      },
      {
        job_id: 'hw-starting-other',
        name: 'colleague-sft-starting',
        display_name: 'colleague-sft-starting',
        domain_id: 'huawei-eacv:regular',
        pool_id: 'pool-eacv',
        accelerator_class: 'ascend-910c',
        accel_count: 32,
        billing_mode: 'regular',
        state: 'STARTING',
        created_at: nowSec - 60,
        started_at: null,
      },
      // Non-Huawei domain that server returns despite query params — must be filtered out!
      {
        job_id: 'hetao-leaked-job',
        name: 'handi-hetao-h100',
        display_name: 'handi-hetao-h100',
        domain_id: 'p18-eacv:regular',
        pool_id: 'computing-cluster-01e',
        accelerator_class: 'nvidia-h100',
        accel_count: 8,
        billing_mode: 'regular',
        state: 'RUNNING',
        created_at: nowSec - 300,
        started_at: nowSec - 250,
      },
      // Terminal states — must be excluded!
      {
        job_id: 'hw-done-1',
        name: 'handi-old-succeeded',
        domain_id: 'huawei-eacv:regular',
        accelerator_class: 'ascend-910c',
        accel_count: 8,
        state: 'SUCCEEDED',
        created_at: nowSec - 7200,
        started_at: nowSec - 7000,
      },
      {
        job_id: 'hw-failed-1',
        name: 'handi-old-failed',
        domain_id: 'huawei-eacv:regular',
        accelerator_class: 'ascend-910c',
        accel_count: 8,
        state: 'FAILED',
        created_at: nowSec - 5000,
        started_at: nowSec - 4900,
      },
      {
        job_id: 'hw-canceled-1',
        name: 'handi-old-canceled',
        domain_id: 'huawei-eacv:regular',
        accelerator_class: 'ascend-910c',
        accel_count: 8,
        state: 'CANCELLED',
        created_at: nowSec - 4000,
        started_at: null,
      },
    ],
  };

  const active = parseHuaweiSchedJobs(jobsData, { taskPrefix: 'handi', now: nowMs });
  assert.deepEqual(
    active.map((j) => j.jobId),
    ['hw-run-handi', 'hw-queued-handi', 'hw-run-other', 'hw-starting-other'],
  );

  const runHandi = active[0];
  assert.equal(runHandi.isHandi, true);
  assert.equal(runHandi.model, 'Ascend 910C');
  assert.equal(runHandi.gpuCount, 8); // 16 dies / 2
  assert.equal(runHandi.elapsedSec, 600);
  assert.ok(runHandi.createTime.length === 19);

  const queuedHandi = active[1];
  assert.equal(queuedHandi.isHandi, true);
  assert.equal(queuedHandi.gpuCount, 4); // 8 dies / 2
  assert.equal(queuedHandi.status, 'QUEUED');
  assert.equal(queuedHandi.elapsedSec, 120);

  const combined = combineHuaweiSchedTelemetry(
    {
      domains: [
        {
          domain_id: 'huawei-eacv:regular',
          backend_id: 'huawei-modelarts',
          workspace: 'huawei-eacv',
          billing_mode: 'regular',
          capacity_vector: { accel: 512 },
          effective_used_accel: 272,
          free_slots: 240,
          admission_frozen: false,
          freeze_reason: null,
          active_reservations: [],
        },
      ],
    },
    jobsData,
    { taskPrefix: 'handi', now: nowMs },
  );

  assert.equal(combined.pools.length, 1);
  assert.equal(combined.pools[0].activeAllJobs, 4);
  assert.equal(combined.pools[0].activeAllGpus, 60); // (16 + 8 + 64 + 32) / 2
  assert.equal(combined.pools[0].runningJobs, 2);
  assert.equal(combined.pools[0].queueingJobs, 2);
  assert.equal(combined.pools[0].queueingGpus, 20); // (8 + 32) / 2
  assert.equal(combined.pools[0].handiJobs, 1);
  assert.equal(combined.pools[0].handiQueueingJobs, 1);
  assert.equal(combined.pools[0].handiTotalJobs, 2);
  assert.equal(combined.pools[0].handiGpus, 8); // only running handi 16 dies / 2
  assert.equal(combined.pools[0].handiQueueingGpus, 4); // queued handi 8 dies / 2
  assert.deepEqual(combined.jobs.map((j) => j.jobId), ['hw-run-handi', 'hw-queued-handi']);
});

test('GpuRegistry.pollHuawei + snapshot() end-to-end with mocked sched API and handoff snapshot integration', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-huawei-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const secretToken = 'hw_live_secret_token_999';
  const cfgPath = path.join(tmp, 'client.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    url: 'https://sched.primatix-internal.test',
    token: secretToken,
  }));

  const requestedUrls = [];
  const authHeaders = [];
  const nowSec = Math.floor(Date.now() / 1000);

  const mockFetch = async (url, init = {}) => {
    requestedUrls.push(String(url));
    authHeaders.push(init.headers?.Authorization || '');
    if (String(url).endsWith('/v1/capacity')) {
      return new Response(JSON.stringify({
        domains: [
          {
            domain_id: 'huawei-eacv:regular',
            backend_id: 'huawei-modelarts',
            workspace: 'huawei-eacv',
            billing_mode: 'regular',
            capacity_vector: { accel: 512 },
            effective_used_accel: 272,
            free_slots: 240,
            admission_frozen: false,
            freeze_reason: null,
            active_reservations: [],
          },
          {
            domain_id: 'p18-eacv:regular',
            backend_id: 'sensecore',
            workspace: 'p18-eacv',
            billing_mode: 'regular',
            capacity_vector: { accel: 80 },
            effective_used_accel: 16,
            free_slots: 64,
          },
        ],
      }), { status: 200 });
    }
    if (String(url).includes('/v1/jobs?limit=200')) {
      return new Response(JSON.stringify({
        jobs: [
          {
            job_id: 'hw-job-101',
            name: 'handi-train-910c',
            display_name: 'handi-train-910c',
            domain_id: 'huawei-eacv:regular',
            pool_id: 'pool-eacv',
            accelerator_class: 'ascend-910c',
            accel_count: 16,
            billing_mode: 'regular',
            state: 'RUNNING',
            created_at: nowSec - 300,
            started_at: nowSec - 200,
          },
          {
            job_id: 'hw-job-102',
            name: 'other-team-job',
            display_name: 'other-team-job',
            domain_id: 'huawei-eacv:regular',
            pool_id: 'pool-eacv',
            accelerator_class: 'ascend-910c',
            accel_count: 32,
            billing_mode: 'regular',
            state: 'PENDING',
            created_at: nowSec - 50,
            started_at: null,
          },
          {
            job_id: 'p18-job-999',
            name: 'handi-p18-should-ignore',
            domain_id: 'p18-eacv:regular',
            accelerator_class: 'nvidia-h100',
            accel_count: 8,
            state: 'RUNNING',
            created_at: nowSec - 100,
            started_at: nowSec - 90,
          },
        ],
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    gongjiEnabled: false,
    volcEnabled: false,
    huaweiEnabled: true,
    huaweiConfigPath: cfgPath,
    exec: async () => '',
    fetchImpl: mockFetch,
  });

  await gpu.pollHuawei({ force: true });
  assert.equal(requestedUrls.length, 2);
  assert.ok(requestedUrls.includes('https://sched.primatix-internal.test/v1/capacity'));
  assert.ok(requestedUrls.includes('https://sched.primatix-internal.test/v1/jobs?limit=200'));
  assert.deepEqual(authHeaders, [`Bearer ${secretToken}`, `Bearer ${secretToken}`]);

  // Register one linked lease (deduped) and one extra unlinked lease
  gpu.register({
    cluster: 'huawei',
    jobId: 'hw-job-101',
    gpus: '16',
    session: 'train_npu',
    projectId: 'proj-hw',
    task: 'handi-train-910c',
    model: 'Ascend 910C',
  });
  gpu.register({
    cluster: 'huawei',
    jobId: 'hw-manual-202',
    gpus: '8',
    session: 'train_npu',
    projectId: 'proj-hw',
    task: 'handi-eval-manual',
    model: 'Ascend 910C',
  });

  const snap = gpu.snapshot();
  assert.equal(snap.huaweiError, '');
  assert.ok(snap.huaweiPolledAt > 0);
  assert.equal(snap.huaweiPools.length, 1);
  assert.equal(snap.huaweiJobs.length, 1);
  assert.equal(snap.huaweiJobs[0].jobId, 'hw-job-101');
  assert.equal(snap.clusters.huawei.id, 'huawei');
  assert.equal(snap.clusters.huawei.pools.length, 1);
  assert.equal(snap.clusters.huawei.liveJobs.length, 1);
  assert.equal(snap.clusters.huawei.leases.length, 2);
  assert.equal(snap.clusters.huawei.activeGpus, 16); // 8 live cards (16 dies / 2, deduped) + 8 unlinked lease cards

  assert.equal(snap.summary.huaweiTotal, 256);
  assert.equal(snap.summary.huaweiUsed, 136);
  assert.equal(snap.summary.huaweiFree, 120);
  assert.equal(snap.summary.huaweiQueueingGpus, 16); // 32 dies / 2
  assert.equal(snap.summary.huaweiHandiJobs, 1);
  assert.equal(snap.summary.huaweiHandiGpus, 8); // 16 dies / 2
  assert.equal(snap.summary.huaweiLeases, 2);
  assert.equal(snap.summary.huaweiGpus, 16);

  // Verify handoff-snapshot picks up active huaweiJobs
  const hs = await buildHandoffSnapshot({
    session: { name: 'train_npu', cwd: '' },
    project: { id: 'proj-hw', name: 'hw-proj', rootCwd: '' },
    gpuRegistry: gpu,
    persist: false,
  });
  assert.equal(hs.snapshot.gpu.liveJobs.length, 1);
  assert.equal(hs.snapshot.gpu.liveJobs[0].cluster, 'huawei');
  assert.equal(hs.snapshot.gpu.liveJobs[0].jobId, 'hw-job-101');

  // Verify pollAll / refresh invokes pollHuawei and error sanitization never leaks token
  gpu.fetchImpl = async () => {
    throw new Error(`network failure with ${secretToken}`);
  };
  await gpu.refresh();
  const errSnap = gpu.snapshot();
  assert.ok(errSnap.huaweiError.length > 0);
  assert.equal(errSnap.huaweiError.includes(secretToken), false);
});

test('classifyGpuJobState separates queued vs running statuses and only defaults empty to running', () => {
  const queued = ['Queue', 'QUEUEING', 'queued', 'Pending', 'Staging', 'waiting', 'Submitted', 'creating', 'Scheduling', 'init', 'Initializing'];
  for (const s of queued) {
    assert.equal(classifyGpuJobState(s), 'queued', `queued: ${s}`);
    assert.equal(isQueuedGpuStatus(s), true, `isQueued: ${s}`);
    assert.equal(isRunningGpuStatus(s), false, `isRunning queued: ${s}`);
  }
  for (const s of ['Running', 'RUNNING', 'busy', 'Active', 'Killing']) {
    assert.equal(classifyGpuJobState(s), 'running', `running: ${s}`);
    assert.equal(isRunningGpuStatus(s), true, `isRunning: ${s}`);
    assert.equal(isQueuedGpuStatus(s), false, `isQueued running: ${s}`);
  }
  assert.equal(classifyGpuJobState(''), 'running');
  assert.equal(isRunningGpuStatus(''), true);
  assert.equal(classifyGpuJobState('Starting'), 'unknown');
  assert.equal(isRunningGpuStatus('Starting'), false);
});

test('volc A100 queue splits 1 running + 2 queued 8-GPU jobs and resolves lease effectiveStatus', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-volc-split-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mockExec = async (cmd, args = []) => {
    if (cmd === 'nvidia-smi') return '';
    if (cmd === 'python3') {
      return JSON.stringify({
        region: 'cn-beijing',
        queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
        gpu: { total: 48, allocated: 40, available_by_quota: 8 },
        running_jobs: [
          { Id: 't-run', Name: 'handi-a100-run', Status: { State: 'Running' }, ResourceConfig: { TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2.28xlarge' }] } },
        ],
      });
    }
    if (args[0] === 'ml_task') {
      const spec = [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2.28xlarge' }];
      return JSON.stringify([
        { JobId: 't-run', JobName: 'handi-a100-run', Status: 'Running', ResourceQueueId: 'q-20260723185157-pwvrx', TaskRoleSpecs: spec },
        { JobId: 't-queue-1', JobName: 'handi-a100-queue-1', Status: 'Queue', ResourceQueueId: 'q-20260723185157-pwvrx', TaskRoleSpecs: spec },
        { JobId: 't-queue-2', JobName: 'handi-a100-queue-2', Status: 'Queue', ResourceQueueId: 'q-20260723185157-pwvrx', TaskRoleSpecs: spec },
      ]);
    }
    return '';
  };

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    exec: mockExec,
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await gpu.pollVolc({ force: true });

  assert.equal(gpu.volcQueues.length, 1);
  const q = gpu.volcQueues[0];
  assert.equal(q.handiJobs, 1);
  assert.equal(q.handiGpus, 8);
  assert.equal(q.handiQueueingJobs, 2);
  assert.equal(q.handiQueueingGpus, 16);
  assert.equal(q.handiTotalJobs, 3);

  // All three jobs registered leases with the default status 'running'.
  for (const [jobId, task] of [['t-run', 'handi-a100-run'], ['t-queue-1', 'handi-a100-queue-1'], ['t-queue-2', 'handi-a100-queue-2']]) {
    gpu.register({ cluster: 'volc', jobId, gpus: '8', model: 'A100-80G', session: 'train_volc', task });
  }
  const snap = gpu.snapshot();
  const byJob = Object.fromEntries(snap.leases.map((l) => [l.jobId, l]));
  assert.equal(byJob['t-run'].effectiveStatus, 'running');
  assert.equal(byJob['t-run'].liveStatus, 'Running');
  assert.equal(byJob['t-queue-1'].effectiveStatus, 'queued');
  assert.equal(byJob['t-queue-1'].liveStatus, 'Queue');
  assert.equal(byJob['t-queue-2'].effectiveStatus, 'queued');

  assert.equal(snap.summary.volcGpus, 8);
  assert.equal(snap.summary.volcQueuedGpus, 16);
  assert.equal(snap.summary.registeredGpus, 8);
  assert.equal(snap.summary.queuedRegisteredGpus, 16);
  assert.equal(snap.summary.runningLeases, 1);
  assert.equal(snap.summary.queuedLeases, 2);
  assert.equal(snap.summary.activeLeases, 3);
  assert.equal(snap.summary.totalRunningGpus, 8);
  assert.equal(snap.summary.totalQueuedGpus, 16);
  assert.equal(snap.clusters.volc.activeGpus, 8);
  assert.equal(snap.clusters.volc.queuedGpus, 16);
  assert.equal(snap.clusters.volc.runningJobs, 1);
  assert.equal(snap.clusters.volc.queuedJobs, 2);
});

test('gongji, huawei and manual --status queued leases split running vs queued counts', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-gpu-split-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cfgPath = path.join(tmp, 'client.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ url: 'https://sched.split.test', token: 'tok-split' }));
  const gjEnv = path.join(tmp, 'gongji.env');
  fs.writeFileSync(gjEnv, 'SUANLI_TOKEN=fake_tok\nSUANLI_BASE_URL=https://suanli.split.test\nGONGJI_TASK_PREFIX=handi\n');
  const nowSec = Math.floor(Date.now() / 1000);

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/capacity')) {
      return new Response(JSON.stringify({
        domains: [{
          domain_id: 'huawei-eacv:regular',
          backend_id: 'huawei-modelarts',
          workspace: 'huawei-eacv',
          billing_mode: 'regular',
          capacity_vector: { accel: 512 },
          effective_used_accel: 272,
          free_slots: 240,
          admission_frozen: false,
          active_reservations: [],
        }],
      }), { status: 200 });
    }
    if (u.includes('/v1/jobs?limit=200')) {
      return new Response(JSON.stringify({
        jobs: [
          { job_id: 'hw-run', name: 'handi-hw-run', display_name: 'handi-hw-run', domain_id: 'huawei-eacv:regular', accelerator_class: 'ascend-910c', accel_count: 16, state: 'RUNNING', created_at: nowSec - 300, started_at: nowSec - 200 },
          { job_id: 'hw-queue', name: 'handi-hw-queue', display_name: 'handi-hw-queue', domain_id: 'huawei-eacv:regular', accelerator_class: 'ascend-910c', accel_count: 8, state: 'QUEUED', created_at: nowSec - 100, started_at: null },
          { job_id: 'hw-other', name: 'other-team-job', display_name: 'other-team-job', domain_id: 'huawei-eacv:regular', accelerator_class: 'ascend-910c', accel_count: 32, state: 'RUNNING', created_at: nowSec - 400, started_at: nowSec - 350 },
        ],
      }), { status: 200 });
    }
    if (u.includes('suanli.split.test')) {
      return new Response(JSON.stringify({
        code: '0000',
        data: {
          results: [
            { task_id: 5001, task_name: 'handi-gj-run', status: 'Running', job_status: { status: 'Running' }, sub_type: '按需', create_time: '2026-12-01 10:00:00', billing_value: 0, forecast_value: 100000, resources: [{ resource: { gpu_count: 2, device_name: 'RTX 5090' }, region_name: 'tj' }] },
            { task_id: 5002, task_name: 'handi-gj-queue', status: 'Pending', job_status: { status: 'Running' }, sub_type: '按需', create_time: '2026-12-01 10:05:00', billing_value: 0, forecast_value: 200000, resources: [{ resource: { gpu_count: 4, device_name: 'RTX 5090' }, region_name: 'tj' }] },
          ],
        },
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    volcEnabled: false,
    huaweiEnabled: true,
    huaweiConfigPath: cfgPath,
    gongjiEnabled: true,
    gongjiHome: tmp,
    gongjiEnvFile: gjEnv,
    exec: async () => '',
    fetchImpl: mockFetch,
  });
  await gpu.pollHuawei({ force: true });
  await gpu.pollGongji({ force: true });

  assert.equal(gpu.huaweiPools[0].handiGpus, 8);
  assert.equal(gpu.huaweiPools[0].handiQueueingGpus, 4);
  assert.equal(gpu.huaweiPools[0].handiJobs, 1);
  assert.equal(gpu.huaweiPools[0].handiQueueingJobs, 1);

  gpu.register({ cluster: 'huawei', jobId: 'hw-run', gpus: '8', model: 'Ascend 910C', session: 's', task: 'handi-hw-run' });
  gpu.register({ cluster: 'huawei', jobId: 'hw-queue', gpus: '4', model: 'Ascend 910C', session: 's', task: 'handi-hw-queue' });
  gpu.register({ cluster: 'huawei', jobId: 'hw-manual-q', gpus: '2', model: 'Ascend 910C', session: 's', task: 'manual queued', status: 'queued' });
  gpu.register({ cluster: 'huawei', jobId: 'hw-manual-r', gpus: '2', model: 'Ascend 910C', session: 's', task: 'manual running', status: 'running' });
  gpu.register({ cluster: 'gongji', jobId: '5001', gpus: '2', model: 'RTX 5090', session: 's', task: 'handi-gj-run' });
  gpu.register({ cluster: 'gongji', jobId: '5002', gpus: '4', model: 'RTX 5090', session: 's', task: 'handi-gj-queue' });
  gpu.register({ cluster: 'gongji', jobId: 'gj-manual-q', gpus: '3', model: 'RTX 5090', session: 's', task: 'manual queued', status: 'queued' });

  const snap = gpu.snapshot();
  const byJob = Object.fromEntries(snap.leases.map((l) => [`${l.cluster}:${l.jobId}`, l]));
  assert.equal(byJob['huawei:hw-run'].effectiveStatus, 'running');
  assert.equal(byJob['huawei:hw-queue'].effectiveStatus, 'queued');
  assert.equal(byJob['huawei:hw-queue'].liveStatus, 'QUEUED');
  assert.equal(byJob['huawei:hw-manual-q'].effectiveStatus, 'queued');
  assert.equal(byJob['huawei:hw-manual-r'].effectiveStatus, 'running');
  assert.equal(byJob['gongji:5001'].effectiveStatus, 'running');
  assert.equal(byJob['gongji:5002'].effectiveStatus, 'queued');
  assert.equal(byJob['gongji:5002'].liveStatus, 'Pending');
  assert.equal(byJob['gongji:gj-manual-q'].effectiveStatus, 'queued');

  assert.equal(snap.summary.huaweiGpus, 10); // live running 8 + manual running lease 2
  assert.equal(snap.summary.huaweiQueuedGpus, 6); // live queued 4 + manual queued lease 2
  assert.equal(snap.summary.huaweiHandiGpus, 8);
  assert.equal(snap.summary.gongjiGpus, 2); // live running 2
  assert.equal(snap.summary.gongjiQueuedGpus, 7); // live queued 4 + manual queued lease 3
  assert.equal(snap.summary.registeredGpus, 12); // 8 + 2 + 2
  assert.equal(snap.summary.queuedRegisteredGpus, 13); // 4 + 2 + 4 + 3
  assert.equal(snap.summary.runningLeases, 3);
  assert.equal(snap.summary.queuedLeases, 4);
  assert.equal(snap.summary.activeLeases, 7);
  assert.equal(snap.summary.totalRunningGpus, 12);
  assert.equal(snap.summary.totalQueuedGpus, 13);

  assert.equal(snap.clusters.huawei.activeGpus, 10);
  assert.equal(snap.clusters.huawei.queuedGpus, 6);
  assert.equal(snap.clusters.huawei.runningJobs, 2);
  assert.equal(snap.clusters.huawei.queuedJobs, 2);
  assert.equal(snap.clusters.gongji.activeGpus, 2);
  assert.equal(snap.clusters.gongji.queuedGpus, 7);
  assert.equal(snap.clusters.gongji.runningJobs, 1);
  assert.equal(snap.clusters.gongji.queuedJobs, 2);
});

test('matchLeaseToLiveJob links Primatix leases to Volcano/Gongji jobs by normalized task name without double counting', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-primatix-match-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const volcLive = {
    jobId: 't-20261218181741-hzw5t',
    name: 'Handi-handi-p33-s1-wide-refiner-df91c7db4dccefdbae64bb-9bceef26',
    own: true,
    queueId: 'q-20260723185157-pwvrx',
    queueName: 'A100',
    status: 'Queue',
    gpuCount: 8,
    model: 'A100-80G',
  };
  const volcLive2 = {
    jobId: 't-20261218181742-queue2',
    name: 'Handi-handi-p33-s2-hr384-deep-df91c7db4dccefdbae64bb-a1b2c3d4',
    own: true,
    queueId: 'q-20260723185157-pwvrx',
    queueName: 'A100',
    status: 'Queue',
    gpuCount: 8,
    model: 'A100-80G',
  };
  const volcLiveRun = {
    jobId: 't-20261218181743-run1',
    name: 'Handi-handi-p33-s1-wide-refiner-run-df91c7db4dccefdbae64bb-11223344',
    own: true,
    queueId: 'q-20260723185157-pwvrx',
    queueName: 'A100',
    status: 'Running',
    gpuCount: 8,
    model: 'A100-80G',
  };
  const gongjiLive = {
    taskId: '4223714',
    name: 'Handi-handi-p32-c39-v47-r2-85a88b-aa598f43',
    own: true,
    status: 'Running',
    gpuCount: 4,
    model: 'RTX 5090',
    costYuan: 1.23,
  };

  const leaseVolc = {
    cluster: 'volc',
    jobId: 'job_a6dbc2635089f44564f319408a14876e',
    task: 'handi-p33-s1-wide-refiner-df91c7db4dccefdbae64bba1',
    gpus: ['8'],
  };
  const leaseVolc2 = {
    cluster: 'volc',
    jobId: 'job_volc_queue2',
    task: 'handi-p33-s2-hr384-deep-df91c7db4dccefdbae64bbaa',
    gpus: ['8'],
  };
  const leaseVolcRun = {
    cluster: 'volc',
    jobId: 'job_volc_run1',
    task: 'handi-p33-s1-wide-refiner-run-df91c7db4dccefdbae64bbaa',
    gpus: ['8'],
  };
  const leaseGongji = {
    cluster: 'gongji',
    jobId: 'job_gongji_prim32',
    task: 'handi-p32-c39-v47-r2-85a88b',
    gpus: ['4'],
  };

  assert.equal(matchLeaseToLiveJob(leaseVolc, [volcLive]), volcLive);
  assert.equal(matchLeaseToLiveJob(leaseVolc2, [volcLive2]), volcLive2);
  assert.equal(matchLeaseToLiveJob(leaseGongji, [gongjiLive]), gongjiLive);
  // Short task names skip fuzzy prefix matching to avoid accidental links.
  assert.equal(matchLeaseToLiveJob({ task: 'handi-short' }, [volcLive]), null);
  // Ambiguous equal-length best candidates are rejected instead of guessed.
  const twinA = { jobId: 't-a', name: 'Handi-handi-abcdefghijklmnop-11111111', status: 'Queue' };
  const twinB = { jobId: 't-b', name: 'Handi-handi-abcdefghijklmnop-22222222', status: 'Queue' };
  assert.equal(matchLeaseToLiveJob({ task: 'handi-abcdefghijklmnop' }, [twinA, twinB]), null);

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: false,
    exec: async () => '',
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  gpu.volcJobs = [volcLive, volcLive2, volcLiveRun];
  gpu.gongjiJobs = [gongjiLive];
  gpu.register({ cluster: 'volc', jobId: leaseVolc.jobId, gpus: '8', task: leaseVolc.task, session: 'train_volc', model: 'A100-80G' });
  gpu.register({ cluster: 'volc', jobId: leaseVolc2.jobId, gpus: '8', task: leaseVolc2.task, session: 'train_volc', model: 'A100-80G' });
  gpu.register({ cluster: 'volc', jobId: leaseVolcRun.jobId, gpus: '8', task: leaseVolcRun.task, session: 'train_volc', model: 'A100-80G' });
  gpu.register({ cluster: 'gongji', jobId: leaseGongji.jobId, gpus: '4', task: leaseGongji.task, session: 'train_gj', model: 'RTX 5090' });

  const snap = gpu.snapshot();
  const volcByJob = Object.fromEntries(snap.leases.filter((l) => l.cluster === 'volc').map((l) => [l.jobId, l]));
  const matched = volcByJob[leaseVolc.jobId];
  assert.equal(matched.matchedJobId, 't-20261218181741-hzw5t');
  assert.equal(matched.effectiveStatus, 'queued');
  assert.equal(matched.liveStatus, 'Queue');
  assert.equal(volcByJob[leaseVolc2.jobId].matchedJobId, 't-20261218181742-queue2');
  assert.equal(volcByJob[leaseVolc2.jobId].effectiveStatus, 'queued');
  assert.equal(volcByJob[leaseVolcRun.jobId].matchedJobId, 't-20261218181743-run1');
  assert.equal(volcByJob[leaseVolcRun.jobId].effectiveStatus, 'running');

  const gongjiLease = snap.leases.find((l) => l.cluster === 'gongji');
  assert.equal(gongjiLease.matchedJobId, '4223714');
  assert.equal(gongjiLease.effectiveStatus, 'running');

  // Matched leases must never be counted again on top of their live jobs.
  assert.equal(snap.summary.volcGpus, 8); // 1 running live job; matched lease skipped
  assert.equal(snap.summary.volcQueuedGpus, 16); // 2 queued live jobs; matched leases skipped
  assert.equal(snap.summary.gongjiGpus, 4); // 1 running live job; matched lease skipped
  assert.equal(snap.summary.totalRunningGpus, 12); // 8 volc + 4 gongji
  assert.equal(snap.summary.totalQueuedGpus, 16);
  assert.equal(snap.summary.registeredGpus, 12); // 8 running volc lease + 4 running gongji lease
  assert.equal(snap.summary.queuedRegisteredGpus, 16);
  assert.equal(snap.clusters.volc.activeGpus, 8);
  assert.equal(snap.clusters.volc.queuedGpus, 16);
  assert.equal(snap.clusters.volc.extraLeaseRunningGpus, 0);
  assert.equal(snap.clusters.volc.extraLeaseQueuedGpus, 0);
  assert.equal(snap.clusters.gongji.activeGpus, 4);
  assert.equal(snap.clusters.gongji.queuedGpus, 0);
  assert.equal(snap.clusters.gongji.extraLeaseRunningGpus, 0);
  assert.equal(snap.clusters.gongji.extraLeaseQueuedGpus, 0);
});

test('parseVolcCliJsonArray handles upgrade banner, empty Chinese notice, and throws on corrupt output', () => {
  const banner = [
    'volc 当前版本:1.2.57,最新版本:1.2.58',
    '升级方法:',
    '1. pip install --upgrade volc-cli',
    '2. 重启终端',
  ].join('\n');

  const withBanner = `${banner}\n${JSON.stringify([{ JobId: 't-1', JobName: 'handi-job-1', Status: 'Queue' }])}\n`;
  const parsed = parseVolcCliJsonArray(withBanner);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].JobId, 't-1');

  const emptyNotice = `${banner}\n没有匹配条件的任务\n[]\n`;
  assert.deepEqual(parseVolcCliJsonArray(emptyNotice), []);

  assert.deepEqual(parseVolcCliJsonArray('[{"JobId":"t-direct"}]'), [{ JobId: 't-direct' }]);
  assert.throws(() => parseVolcCliJsonArray(`${banner}\n[{"JobId":"truncated`), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('error: network timeout'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray(''), /empty output/i);
});

test('parseVolcRoleSpecs supports mlpctl ResourceConfig.Roles and volc CLI TaskRoleSpecs flavors', () => {
  // mlpctl format: Replicas + Resource.InstanceTypeId
  assert.deepEqual(
    parseVolcRoleSpecs([{ Name: 'worker', Replicas: 1, Resource: { Type: 'Preset', InstanceTypeId: 'ml.pni2.3xlarge' } }]),
    { gpuCount: 1, model: 'A100-80G', flavor: 'ml.pni2.3xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([{ Name: 'worker', Replicas: 2, Resource: { Type: 'Preset', InstanceTypeId: 'ml.hpcpni2.16xlarge' } }]),
    { gpuCount: 8, model: 'A100-80G', flavor: 'ml.hpcpni2.16xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([{ Name: 'worker', Replicas: 1, Resource: { Type: 'Preset', InstanceTypeId: 'ml.hpcpni2.28xlarge' } }]),
    { gpuCount: 8, model: 'A100-80G', flavor: 'ml.hpcpni2.28xlarge' },
  );
  // volc CLI format: RoleReplicas + ResourceSpec.FlavorID
  assert.deepEqual(
    parseVolcRoleSpecs([{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.16xlarge' } }]),
    { gpuCount: 4, model: 'A100-80G', flavor: 'ml.hpcpni2.16xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.7xlarge' } }]),
    { gpuCount: 2, model: 'A100-80G', flavor: 'ml.hpcpni2.7xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.pni2.28xlarge' } }]),
    { gpuCount: 8, model: 'A100-80G', flavor: 'ml.pni2.28xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.pni2.7xlarge' } }]),
    { gpuCount: 2, model: 'A100-80G', flavor: 'ml.pni2.7xlarge' },
  );
  assert.deepEqual(
    parseVolcRoleSpecs([], 'A100-80G'),
    { gpuCount: 0, model: 'A100-80G', flavor: '' },
  );
});

test('pollVolc passes --limit 200 and full statuses, handles upgrade banner, and falls back on unsupported status', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-volc-banner-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const banner = 'volc 当前版本:1.2.57,最新版本:1.2.58\n升级方法:\n1. pip install --upgrade volc-cli\n2. 重启\n';
  const calls = [];
  let failUnsupportedOnce = true;

  const mockExec = async (cmd, args = []) => {
    if (cmd === 'python3') {
      return JSON.stringify({
        region: 'cn-beijing',
        queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
        gpu: { total: 48, allocated: 16, available_by_quota: 32 },
        running_jobs: [
          {
            Id: 't-mlp-1',
            Name: 'handi-mlp-single',
            Status: { State: 'Running' },
            ResourceConfig: {
              Roles: [{ Name: 'worker', Replicas: 1, Resource: { Type: 'Preset', InstanceTypeId: 'ml.pni2.3xlarge' } }],
            },
          },
        ],
      });
    }
    if (args[0] === 'ml_task') {
      calls.push([...args]);
      if (failUnsupportedOnce && args.includes('Initialized,Waiting,Queue,Staging,Running,Scaling,Killing,Recovering')) {
        failUnsupportedOnce = false;
        throw new Error('invalid status value: Waiting');
      }
      return `${banner}${JSON.stringify([
        {
          JobId: 't-mlp-1',
          JobName: 'handi-mlp-single',
          Status: 'Running',
          ResourceQueueId: 'q-20260723185157-pwvrx',
          TaskRoleSpecs: [],
        },
        {
          JobId: 't-queue-4',
          JobName: 'handi-mlp-queued',
          Status: 'Waiting',
          ResourceQueueId: 'q-20260723185157-pwvrx',
          TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.16xlarge' } }],
        },
      ])}\n`;
    }
    return '';
  };

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(tmp, 'nonexistent.env'),
    exec: mockExec,
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });

  await gpu.pollVolc({ force: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    'ml_task', 'list',
    '--status', 'Initialized,Waiting,Queue,Staging,Running,Scaling,Killing,Recovering',
    '--limit', '200',
    '--output', 'json',
  ]);
  assert.deepEqual(calls[1], [
    'ml_task', 'list',
    '--status', 'Queue,Staging,Running,Killing',
    '--limit', '200',
    '--output', 'json',
  ]);

  assert.equal(gpu.volcJobs.length, 2);
  const runJob = gpu.volcJobs.find((j) => j.jobId === 't-mlp-1');
  const qJob = gpu.volcJobs.find((j) => j.jobId === 't-queue-4');
  assert.equal(runJob.gpuCount, 1); // preserved from mlpctl ResourceConfig.Roles
  assert.equal(runJob.model, 'A100-80G');
  assert.equal(qJob.gpuCount, 4); // ml.hpcpni2.16xlarge = 4 GPUs
  assert.equal(gpu.volcQueues[0].handiGpus, 1);
  assert.equal(gpu.volcQueues[0].handiQueueingGpus, 4);

  // Corrupt volc CLI output must record an error instead of silently succeeding.
  const gpuBad = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(tmp, 'nonexistent.env'),
    exec: async () => `${banner}[{"JobId":"truncated`,
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await gpuBad.pollVolc({ force: true });
  assert.match(gpuBad.volcError, /volc cli:/i);
});

test('pollVolc merges Primatix Jobs API, deduplicates matched jobs, backfills missing mlp-bj jobs, and hides token', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-volc-primatix-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const secretToken = 'pmx_tok_do_not_leak_42';
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, [
    'PRIMATIX_JOBS_URL=https://portal.test.local/board/',
    `PRIMATIX_JOBS_TOKEN=${secretToken}`,
  ].join('\n'));

  const cfg = readPrimatixJobsConfig(envPath);
  assert.equal(cfg.url, 'https://portal.test.local/board');
  assert.equal(cfg.token, secretToken);
  assert.equal(readPrimatixJobsConfig(path.join(tmp, 'missing.env')).exists, false);

  const mockExec = async (cmd, args = []) => {
    if (cmd === 'python3') {
      return JSON.stringify({
        region: 'cn-beijing',
        queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
        gpu: { total: 48, allocated: 16, available_by_quota: 32 },
        running_jobs: [
          {
            Id: 't-volc-existing',
            Name: 'Handi-handi-p40-matched-job-a1b2c3d4',
            Status: { State: 'Running' },
            ResourceConfig: { Roles: [] }, // empty -> gpuCount 0, should be filled from Primatix
          },
        ],
      });
    }
    if (args[0] === 'ml_task') {
      return 'volc 当前版本:1.2.57\n没有匹配条件的任务\n[]\n';
    }
    return '';
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const mockFetch = async (url, init = {}) => {
    assert.equal(init.headers?.Authorization, `Bearer ${secretToken}`);
    const u = new URL(String(url));
    const st = u.searchParams.get('state');
    if (st === 'running') {
      return new Response(JSON.stringify({
        items: [
          {
            id: 'job_pmx_matched',
            name: 'handi-p40-matched-job',
            state: 'running',
            created_at: nowSec - 120,
            placement: { target_id: 'mlp-bj', offer_id: 'gpu-8' },
            resources: { accelerators: [{ count: 8, model: 'A100', memory_bytes_each: 85899345920 }] },
          },
          {
            id: 'job_pmx_other_cluster',
            name: 'handi-gongji-ignore',
            state: 'running',
            created_at: nowSec - 60,
            placement: { target_id: 'gongji-tj', offer_id: 'gpu-4' },
            resources: { accelerators: [{ count: 4, model: 'RTX 5090' }] },
          },
        ],
      }), { status: 200 });
    }
    if (st === 'queued') {
      return new Response(JSON.stringify({
        items: [
          {
            id: 'job_pmx_missed_q',
            name: 'handi-p40-missed-queue',
            state: 'queued',
            created_at: nowSec - 30,
            placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
            resources: { accelerators: [] }, // fallback to offer_id gpu-4
          },
        ],
      }), { status: 200 });
    }
    if (st === 'retrying') {
      return new Response('bad request', { status: 400 }); // single-state error must degrade quietly
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  };

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: mockExec,
    fetchImpl: mockFetch,
  });

  await gpu.pollVolc({ force: true });
  // Must have exactly 2 jobs: matched existing + missed queued (NOT double counted, NOT gongji).
  assert.equal(gpu.volcJobs.length, 2);
  const matched = gpu.volcJobs.find((j) => j.jobId === 't-volc-existing');
  const missed = gpu.volcJobs.find((j) => j.jobId === 'job_pmx_missed_q');
  assert.equal(matched.primatixJobId, 'job_pmx_matched');
  assert.equal(matched.gpuCount, 8); // backfilled from Primatix
  assert.equal(matched.model, 'A100-80G');
  assert.equal(missed.status, 'Queue');
  assert.equal(missed.gpuCount, 4); // parsed from offer_id gpu-4
  assert.equal(missed.queueId, 'q-20260723185157-pwvrx');

  // Register a lease with the Primatix jobId -> matchLeaseToLiveJob must hit exact primatixJobId.
  gpu.register({
    cluster: 'volc',
    jobId: 'job_pmx_matched',
    gpus: '8',
    task: 'completely-different-display-name',
    session: 'train_volc',
    model: 'A100-80G',
  });
  const snap = gpu.snapshot();
  const lease = snap.leases.find((l) => l.jobId === 'job_pmx_matched');
  assert.equal(lease.matchedJobId, 't-volc-existing');
  assert.equal(snap.summary.volcGpus, 8);
  assert.equal(snap.summary.volcQueuedGpus, 4);
  assert.equal(snap.summary.totalRunningGpus, 8);
  assert.equal(snap.summary.totalQueuedGpus, 4);
  assert.equal(JSON.stringify(snap).includes(secretToken), false);
});

test('Astra regression: strict 1-to-1 matching for two same-name 4-GPU Primatix jobs across 0/1/2 cluster records', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-astra-1to1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_astra_test_01\n');
  const nowSec = Math.floor(Date.now() / 1000);

  const runCase = async (clusterJobs) => {
    const h = harness({ sessions: [] });
    const gpu = new GpuRegistry({
      registry: h.router.registry,
      stateDir: tmp,
      hetaoEnabled: false,
      huaweiEnabled: false,
      gongjiEnabled: false,
      volcEnabled: true,
      volcMlpctlPath: '/mock/mlpctl.py',
      volcBinPath: '/mock/volc',
      primatixEnvPath: envPath,
      exec: async (cmd, args = []) => {
        if (cmd === 'python3') {
          return JSON.stringify({
            region: 'cn-beijing',
            queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
            gpu: { total: 48, allocated: 8, available_by_quota: 40 },
            running_jobs: clusterJobs,
          });
        }
        if (args[0] === 'ml_task') return '[]';
        return '';
      },
      fetchImpl: async (url) => {
        const st = new URL(String(url)).searchParams.get('state');
        if (st === 'running') {
          return new Response(JSON.stringify({
            items: [
              {
                id: 'job_same_1',
                name: 'Handi-Same-Name',
                state: 'running',
                created_at: nowSec - 10,
                placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
                resources: { accelerators: [{ count: 4, model: 'A100', memory_bytes_each: 85899345920 }] },
              },
              {
                id: 'job_same_2',
                name: 'handi-same-name',
                state: 'running',
                created_at: nowSec - 9,
                placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
                resources: { accelerators: [{ count: 4, model: 'A100', memory_bytes_each: 85899345920 }] },
              },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    await gpu.pollVolc({ force: true });
    return gpu;
  };

  // 0 cluster records -> 2 independent Primatix jobs = 8 GPUs
  const g0 = await runCase([]);
  assert.equal(g0.volcJobs.length, 2);
  assert.equal(g0.snapshot().summary.volcGpus, 8);

  // 1 cluster record -> 1 matched + 1 independent = 8 GPUs (never 4, never 12)
  const g1 = await runCase([
    {
      Id: 't-only-1',
      Name: 'Handi-handi-same-name-aabbccdd',
      Status: { State: 'Running' },
      ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
    },
  ]);
  assert.equal(g1.volcJobs.length, 2);
  assert.equal(g1.snapshot().summary.volcGpus, 8);
  const bound1 = g1.volcJobs.filter((j) => j.primatixJobId);
  assert.equal(bound1.length, 2);
  assert.equal(new Set(bound1.map((j) => j.primatixJobId)).size, 2);

  // 2 cluster records -> strict 1-to-1 binding = 8 GPUs
  const g2 = await runCase([
    {
      Id: 't-pair-1',
      Name: 'Handi-handi-same-name-11223344',
      Status: { State: 'Running' },
      ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
    },
    {
      Id: 't-pair-2',
      Name: 'Handi-handi-same-name-55667788',
      Status: { State: 'Running' },
      ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
    },
  ]);
  assert.equal(g2.volcJobs.length, 2);
  assert.equal(g2.snapshot().summary.volcGpus, 8);
  assert.deepEqual(
    g2.volcJobs.map((j) => j.primatixJobId).sort(),
    ['job_same_1', 'job_same_2'],
  );
});

test('Astra regression: strict top-level JSON array rejects object items:[] and truncated TaskRoleSpecs:[]', async (t) => {
  assert.throws(() => parseVolcCliJsonArray('{"error":"x","items":[]}'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('volc 当前版本:1.2.57\n[{"JobId":"t-1","TaskRoleSpecs":[]'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('[{"JobId":"t-1"}] trailing garbage'), /valid JSON array/i);
  assert.deepEqual(parseVolcCliJsonArray('volc 当前版本:1.2.57\n  [{"JobId":"t-ok"}]'), [{ JobId: 't-ok' }]);

  // volcBin error must be retained even when mlpctl succeeds.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-astra-err-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(tmp, 'none.env'),
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 0, available_by_quota: 48 },
          running_jobs: [],
        });
      }
      if (args[0] === 'ml_task') return '{"error":"x","items":[]}';
      return '';
    },
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await gpu.pollVolc({ force: true });
  assert.match(gpu.volcError, /volc cli:/i);
});

test('Astra regression: [{}] returns 0 GPUs and empty TaskRoleSpecs:[] falls back to valid ResourceConfig.Roles', async (t) => {
  assert.deepEqual(parseVolcRoleSpecs([{}], 'A100-80G'), { gpuCount: 0, model: 'A100-80G', flavor: '' });
  assert.deepEqual(parseVolcRoleSpecs([{ RoleReplicas: 2 }], 'A100-80G'), { gpuCount: 0, model: 'A100-80G', flavor: '' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-astra-roles-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(tmp, 'none.env'),
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 4, available_by_quota: 44 },
          running_jobs: [
            {
              Id: 't-roles-fallback',
              Name: 'handi-roles-fallback',
              Status: { State: 'Running' },
              ResourceConfig: {
                TaskRoleSpecs: [],
                Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }],
              },
            },
          ],
        });
      }
      if (args[0] === 'ml_task') {
        return JSON.stringify([
          {
            JobId: 't-roles-fallback',
            JobName: 'handi-roles-fallback',
            Status: 'Running',
            ResourceQueueId: 'q-20260723185157-pwvrx',
            TaskRoleSpecs: [{}], // must yield 0 and NOT overwrite known 4 GPUs with 8
          },
        ]);
      }
      return '';
    },
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  assert.equal(gpu.volcJobs[0].gpuCount, 4);
});

test('Astra regression: Primatix pagination, prefix filter, partial failure cache, running priority, bad timestamp, and snapshot redaction', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-astra-pmx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const secretToken = 'pmx_super_secret_echo_987';
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, `PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=${secretToken}\n`);

  let failRunning = false;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '',
    volcBinPath: '',
    primatixEnvPath: envPath,
    exec: async () => '',
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      const st = u.searchParams.get('state');
      const cur = u.searchParams.get('cursor') || '';
      if (st === 'running') {
        if (failRunning) return new Response('upstream error', { status: 502 });
        if (!cur) {
          return new Response(JSON.stringify({
            items: [
              {
                id: 'job_page_1',
                name: `handi-p1-${secretToken}`,
                state: 'running',
                created_at: 1e18, // absurd timestamp must not throw RangeError
                placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
                resources: { accelerators: [{ count: 4, model: 'A100' }] },
              },
              {
                id: 'job_other_prefix',
                name: 'colleague-not-handi',
                state: 'running',
                placement: { target_id: 'mlp-bj', offer_id: 'gpu-8' },
                resources: { accelerators: [{ count: 8, model: 'A100' }] },
              },
            ],
            next_cursor: 'cur_2',
          }), { status: 200 });
        }
        if (cur === 'cur_2') {
          return new Response(JSON.stringify({
            items: [
              {
                id: 'job_page_2',
                name: 'handi-p2',
                state: 'running',
                placement: { target_id: 'mlp-bj', offer_id: 'gpu-2' },
                resources: { accelerators: [{ count: 2, model: 'A100' }] },
              },
            ],
            next_cursor: null,
          }), { status: 200 });
        }
      }
      if (st === 'queued') {
        // Same ID as running job_page_1 -> must NOT downgrade running to queued
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_page_1',
              name: 'handi-p1',
              state: 'queued',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 2); // colleague-not-handi excluded, both pages included
  const p1 = gpu.volcJobs.find((j) => j.jobId === 'job_page_1');
  const p2 = gpu.volcJobs.find((j) => j.jobId === 'job_page_2');
  assert.equal(p1.status, 'Running'); // queued did NOT override running
  assert.equal(p1.createTime, ''); // 1e18 safely became ''
  assert.equal(p2.gpuCount, 2);
  assert.equal(JSON.stringify(gpu.snapshot()).includes(secretToken), false);

  // Now simulate running state failing while queued returns []: cached running jobs must be kept!
  failRunning = true;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 2);
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 'job_page_1')?.status, 'Running');
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 'job_page_2')?.gpuCount, 2);
});

test('Astra regression: Scaling and Recovering classify as running consistently', () => {
  for (const st of ['Scaling', 'SCALING', 'Recovering', 'RECOVERING']) {
    assert.equal(classifyGpuJobState(st), 'running', st);
    assert.equal(isRunningGpuStatus(st), true, st);
    assert.equal(isQueuedGpuStatus(st), false, st);
  }
});

test('Astra final polish: same-name Running + Queued prefers state-consistent 1-to-1 match', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-polish-state-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_polish_01\n');

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 4, available_by_quota: 44 },
          running_jobs: [
            {
              Id: 't-cli-run',
              Name: 'Handi-handi-dup-job-11223344',
              Status: { State: 'Running' },
              ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
            },
          ],
        });
      }
      if (args[0] === 'ml_task') return '[]';
      return '';
    },
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      if (st === 'queued') {
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_dup_q',
              name: 'handi-dup-job',
              state: 'queued',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      if (st === 'running') {
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_dup_r',
              name: 'handi-dup-job',
              state: 'running',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  const snap = gpu.snapshot();
  assert.equal(gpu.volcJobs.length, 2);
  assert.equal(snap.summary.volcGpus, 4);
  assert.equal(snap.summary.volcQueuedGpus, 4);
  const cliJob = gpu.volcJobs.find((j) => j.jobId === 't-cli-run');
  assert.equal(cliJob.primatixJobId, 'job_dup_r');
});

test('Astra final polish: cached Primatix running job dedups with newly appeared CLI job on 502', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-polish-dedup-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_polish_02\n');

  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 4, available_by_quota: 44 },
          running_jobs: round === 1 ? [] : [
            {
              Id: 't-cli-appeared',
              Name: 'Handi-handi-race-job-aabbccdd',
              Status: { State: 'Running' },
              ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
            },
          ],
        });
      }
      if (args[0] === 'ml_task') return '[]';
      return '';
    },
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      if (st === 'running') {
        if (round === 2) return new Response('bad gateway', { status: 502 });
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_race_pmx',
              name: 'handi-race-job',
              state: 'running',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  assert.equal(gpu.snapshot().summary.volcGpus, 4);

  // Round 2: running API returns 502, CLI now shows same job -> MUST dedup to 4 GPUs (not 8).
  round = 2;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  assert.equal(gpu.volcJobs[0].jobId, 't-cli-appeared');
  assert.equal(gpu.volcJobs[0].primatixJobId, 'job_race_pmx');
  assert.equal(gpu.snapshot().summary.volcGpus, 4);
});

test('Astra final polish: stopping 502 preserves Killing 4 GPUs and retrying failure does not revive queued', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-polish-rawstate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_polish_03\n');

  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '',
    volcBinPath: '',
    primatixEnvPath: envPath,
    exec: async () => '',
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      if (st === 'stopping') {
        if (round === 2) return new Response('bad gateway', { status: 502 });
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_stop_1',
              name: 'handi-stopping-job',
              state: 'stopping',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      if (st === 'queued' && round === 1) {
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_q_cleared',
              name: 'handi-queued-cleared',
              state: 'queued',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      if (st === 'retrying' && round === 2) {
        return new Response('bad gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 2);
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 'job_stop_1')?.status, 'Killing');

  round = 2;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  const kept = gpu.volcJobs.find((j) => j.jobId === 'job_stop_1');
  assert.equal(kept?.status, 'Killing');
  assert.equal(kept?.gpuCount, 4);
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 'job_q_cleared'), undefined);
});

test('Astra final polish: parseVolcCliJsonArray rejects truncated JSON with newline TaskRoleSpecs:\\n[]', () => {
  const truncated = 'volc 当前版本:1.2.57\n[{"JobId":"t-trunc","TaskRoleSpecs":\n[]';
  assert.throws(() => parseVolcCliJsonArray(truncated), /valid JSON array/i);
  const truncatedQuoted = 'volc 当前版本:1.2.57\n[{"JobId":"t-trunc","TaskRoleSpecs":\n[]';
  assert.throws(() => parseVolcCliJsonArray(truncatedQuoted), /valid JSON array/i);
  const truncatedLineKey = 'volc 当前版本:1.2.57\n"TaskRoleSpecs":\n[]';
  assert.throws(() => parseVolcCliJsonArray(truncatedLineKey), /valid JSON array/i);
  const truncatedBareKey = 'volc 当前版本:1.2.57\nTaskRoleSpecs:\n[]';
  assert.throws(() => parseVolcCliJsonArray(truncatedBareKey), /valid JSON array/i);
});

test('Astra T-112: global 3-pass dedup prevents queued-first display name from stealing CLI Running match', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t112-global-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t112_global\n');

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 4, available_by_quota: 44 },
          running_jobs: [
            {
              Id: 't-cli-exact-display',
              Name: 'handi-exact-shared-name',
              Status: { State: 'Running' },
              ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
            },
          ],
        });
      }
      if (args[0] === 'ml_task') return '[]';
      return '';
    },
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      // queued appears BEFORE running with exact same display name!
      if (st === 'queued') {
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_q_first',
              name: 'handi-exact-shared-name',
              state: 'queued',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      if (st === 'running') {
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_r_second',
              name: 'handi-exact-shared-name',
              state: 'running',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  const snap = gpu.snapshot();
  assert.equal(gpu.volcJobs.length, 2);
  assert.equal(snap.summary.volcGpus, 4);
  assert.equal(snap.summary.volcQueuedGpus, 4);
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 't-cli-exact-display')?.primatixJobId, 'job_r_second');
  assert.equal(gpu.volcJobs.find((j) => j.jobId === 'job_q_first')?.status, 'Queue');
});

test('Astra T-112: cached primatixTaskName dedups displayName != taskName on 502 recovery', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t112-taskname-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t112_task\n');

  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 4, available_by_quota: 44 },
          running_jobs: round === 1 ? [] : [
            {
              Id: 't-cli-by-exec-name',
              Name: 'Handi-exec-task-999',
              Status: { State: 'Running' },
              ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
            },
          ],
        });
      }
      if (args[0] === 'ml_task') return '[]';
      return '';
    },
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      if (st === 'running') {
        if (round === 2) return new Response('bad gateway', { status: 502 });
        return new Response(JSON.stringify({
          items: [
            {
              id: 'job_pmx_diff_name',
              name: 'handi-display-only',
              execution: { task_name: 'Handi-exec-task-999' },
              state: 'running',
              placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
              resources: { accelerators: [{ count: 4, model: 'A100' }] },
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  assert.equal(gpu.volcJobs[0].primatixTaskName, 'Handi-exec-task-999');

  round = 2;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.volcJobs.length, 1);
  assert.equal(gpu.volcJobs[0].jobId, 't-cli-by-exec-name');
  assert.equal(gpu.volcJobs[0].primatixJobId, 'job_pmx_diff_name');
  assert.equal(gpu.snapshot().summary.volcGpus, 4);
});

test('Astra T-112: parseVolcCliJsonArray accepts legacy upgrade banners while rejecting truncated JSON', () => {
  const legacyBanner1 = [
    'volc 当前版本:1.2.57,最新版本:1.2.58',
    '请运行以下命令升级:',
    'pip install --upgrade volc-cli',
    '--------------------------------',
    '[{"JobId":"t-legacy-1"}]',
  ].join('\n');
  assert.deepEqual(parseVolcCliJsonArray(legacyBanner1), [{ JobId: 't-legacy-1' }]);

  const legacyBanner2 = [
    'volc 当前版本:1.2.57,最新版本:1.2.58',
    '提示: 可升级',
    '运行 volc upgrade',
    '---',
    '[{"JobId":"t-legacy-2"}]',
  ].join('\n');
  assert.deepEqual(parseVolcCliJsonArray(legacyBanner2), [{ JobId: 't-legacy-2' }]);
});

test('Astra T-114: stripped exact name beats prefix fallback across all 4 permutations (always 8 GPUs)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t114-perm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t114_perm\n');

  const pmxA = {
    id: 'job_base',
    name: 'handi-train-base',
    state: 'running',
    placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
    resources: { accelerators: [{ count: 4, model: 'A100' }] },
  };
  const pmxB = {
    id: 'job_base_seed2',
    name: 'handi-train-base-seed2',
    state: 'running',
    placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
    resources: { accelerators: [{ count: 4, model: 'A100' }] },
  };
  const cliA = {
    Id: 't-base-1',
    Name: 'Handi-handi-train-base-11223344',
    Status: { State: 'Running' },
    ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
  };
  const cliB = {
    Id: 't-base-seed2',
    Name: 'Handi-handi-train-base-seed2-55667788',
    Status: { State: 'Running' },
    ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
  };

  const perms = [
    [[pmxA, pmxB], [cliA, cliB]],
    [[pmxA, pmxB], [cliB, cliA]],
    [[pmxB, pmxA], [cliA, cliB]],
    [[pmxB, pmxA], [cliB, cliA]],
  ];

  for (let i = 0; i < perms.length; i++) {
    const [pmxOrder, cliOrder] = perms[i];
    const h = harness({ sessions: [] });
    const gpu = new GpuRegistry({
      registry: h.router.registry,
      stateDir: tmp,
      hetaoEnabled: false,
      huaweiEnabled: false,
      gongjiEnabled: false,
      volcEnabled: true,
      volcMlpctlPath: '/mock/mlpctl.py',
      volcBinPath: '/mock/volc',
      primatixEnvPath: envPath,
      exec: async (cmd, args = []) => {
        if (cmd === 'python3') {
          return JSON.stringify({
            region: 'cn-beijing',
            queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
            gpu: { total: 48, allocated: 8, available_by_quota: 40 },
            running_jobs: cliOrder,
          });
        }
        if (args[0] === 'ml_task') return '[]';
        return '';
      },
      fetchImpl: async (url) => {
        const st = new URL(String(url)).searchParams.get('state');
        if (st === 'running') return new Response(JSON.stringify({ items: pmxOrder }), { status: 200 });
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    await gpu.pollVolc({ force: true });
    assert.equal(gpu.volcJobs.length, 2, `perm ${i}`);
    assert.equal(gpu.snapshot().summary.volcGpus, 8, `perm ${i}`);
    assert.equal(gpu.volcJobs.find((j) => j.jobId === 't-base-1')?.primatixJobId, 'job_base', `perm ${i}`);
    assert.equal(gpu.volcJobs.find((j) => j.jobId === 't-base-seed2')?.primatixJobId, 'job_base_seed2', `perm ${i}`);
  }
});

test('Astra T-114: strict banner allowlist rejects unknown text and preserves cached 8 GPUs on failure', async (t) => {
  assert.throws(() => parseVolcCliJsonArray('ERROR: unauthorized\n[]'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('null\n[]'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('unexpected warning line\n[]'), /valid JSON array/i);
  assert.throws(() => parseVolcCliJsonArray('{"meta":"ok"}\n[]'), /valid JSON array/i);
  assert.deepEqual(
    parseVolcCliJsonArray('volc 当前版本:1.2.57,最新版本:1.2.58\n升级方法:\n1.如当前版本>=1.0.29\n2.如果volc upgrade失败\n没有匹配条件的任务\n[]'),
    [],
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t114-allowlist-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(tmp, 'none.env'),
    exec: async () => {
      if (round === 1) {
        return JSON.stringify([
          {
            JobId: 't-cached-8',
            JobName: 'handi-cached-8',
            Status: 'Running',
            ResourceQueueId: 'q-20260723185157-pwvrx',
            TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.28xlarge' } }],
          },
        ]);
      }
      return 'ERROR: service unavailable\n[]';
    },
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });

  await gpu.pollVolc({ force: true });
  assert.equal(gpu.snapshot().summary.volcGpus, 8);
  assert.equal(gpu.volcError, '');

  round = 2;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.snapshot().summary.volcGpus, 8);
  assert.match(gpu.volcError, /volc cli:/i);
});

test('Astra T-116: preserve Primatix date suffix (-20261224) across 1 and 2 CLI jobs in all orders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t116-date-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t116_date\n');

  const pmxBase = {
    id: 'job_base_4',
    name: 'handi-train-base',
    state: 'running',
    placement: { target_id: 'mlp-bj', offer_id: 'gpu-4' },
    resources: { accelerators: [{ count: 4, model: 'A100' }] },
  };
  const pmxDate = {
    id: 'job_date_8',
    name: 'handi-train-base-20261224',
    state: 'running',
    placement: { target_id: 'mlp-bj', offer_id: 'gpu-8' },
    resources: { accelerators: [{ count: 8, model: 'A100' }] },
  };
  const cliBase = {
    Id: 't-base-4',
    Name: 'Handi-handi-train-base-11223344',
    Status: { State: 'Running' },
    ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.16xlarge' } }] },
  };
  const cliDate = {
    Id: 't-date-8',
    Name: 'Handi-handi-train-base-20261224-55667788',
    Status: { State: 'Running' },
    ResourceConfig: { Roles: [{ Name: 'worker', Replicas: 1, Resource: { InstanceTypeId: 'ml.hpcpni2.28xlarge' } }] },
  };

  const cases = [
    { label: '2cli-AB-AB', pmx: [pmxBase, pmxDate], cli: [cliBase, cliDate], expect: { 't-base-4': 'job_base_4', 't-date-8': 'job_date_8' } },
    { label: '2cli-AB-BA', pmx: [pmxBase, pmxDate], cli: [cliDate, cliBase], expect: { 't-base-4': 'job_base_4', 't-date-8': 'job_date_8' } },
    { label: '2cli-BA-AB', pmx: [pmxDate, pmxBase], cli: [cliBase, cliDate], expect: { 't-base-4': 'job_base_4', 't-date-8': 'job_date_8' } },
    { label: '2cli-BA-BA', pmx: [pmxDate, pmxBase], cli: [cliDate, cliBase], expect: { 't-base-4': 'job_base_4', 't-date-8': 'job_date_8' } },
    { label: '1cli-base-AB', pmx: [pmxBase, pmxDate], cli: [cliBase], expect: { 't-base-4': 'job_base_4', 'job_date_8': 'job_date_8' } },
    { label: '1cli-base-BA', pmx: [pmxDate, pmxBase], cli: [cliBase], expect: { 't-base-4': 'job_base_4', 'job_date_8': 'job_date_8' } },
    { label: '1cli-date-AB', pmx: [pmxBase, pmxDate], cli: [cliDate], expect: { 't-date-8': 'job_date_8', 'job_base_4': 'job_base_4' } },
    { label: '1cli-date-BA', pmx: [pmxDate, pmxBase], cli: [cliDate], expect: { 't-date-8': 'job_date_8', 'job_base_4': 'job_base_4' } },
  ];

  for (const c of cases) {
    const h = harness({ sessions: [] });
    const gpu = new GpuRegistry({
      registry: h.router.registry,
      stateDir: tmp,
      hetaoEnabled: false,
      huaweiEnabled: false,
      gongjiEnabled: false,
      volcEnabled: true,
      volcMlpctlPath: '/mock/mlpctl.py',
      volcBinPath: '/mock/volc',
      primatixEnvPath: envPath,
      exec: async (cmd, args = []) => {
        if (cmd === 'python3') {
          return JSON.stringify({
            region: 'cn-beijing',
            queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
            gpu: { total: 48, allocated: 12, available_by_quota: 36 },
            running_jobs: c.cli,
          });
        }
        if (args[0] === 'ml_task') return '[]';
        return '';
      },
      fetchImpl: async (url) => {
        const st = new URL(String(url)).searchParams.get('state');
        if (st === 'running') return new Response(JSON.stringify({ items: c.pmx }), { status: 200 });
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    await gpu.pollVolc({ force: true });
    assert.equal(gpu.volcJobs.length, 2, c.label);
    assert.equal(gpu.snapshot().summary.volcGpus, 12, c.label);
    for (const [jobId, pmxId] of Object.entries(c.expect)) {
      assert.equal(gpu.volcJobs.find((j) => j.jobId === jobId)?.primatixJobId, pmxId, `${c.label}:${jobId}`);
    }
  }
});

test('Astra T-116: retain volcBin-only cached Queue 8 GPUs on CLI failure even when mlpctl/Primatix return empty, then clear on []', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t116-clicache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t116_cli\n');

  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 0, available_by_quota: 48 },
          running_jobs: [],
        });
      }
      if (args[0] === 'ml_task') {
        if (round === 1) {
          return JSON.stringify([
            {
              JobId: 't-cli-q8',
              JobName: 'handi-cli-queued-8',
              Status: 'Queue',
              ResourceQueueId: 'q-20260723185157-pwvrx',
              TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.28xlarge' } }],
            },
          ]);
        }
        if (round === 2) throw new Error('network error');
        return '[]';
      }
      return '';
    },
    fetchImpl: async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
  });

  // Round 1: CLI returns Queue 8 GPUs
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.snapshot().summary.volcQueuedGpus, 8);
  assert.equal(gpu.volcError, '');

  // Round 2: CLI throws network error while mlpctl + Primatix return empty -> keep 8 GPUs + record error
  round = 2;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.snapshot().summary.volcQueuedGpus, 8);
  assert.match(gpu.volcError, /volc cli:/i);

  // Round 3: CLI succeeds returning [] -> clear to 0 GPUs and clear error
  round = 3;
  await gpu.pollVolc({ force: true });
  assert.equal(gpu.snapshot().summary.volcQueuedGpus, 0);
  assert.equal(gpu.volcError, '');
});

test('Astra T-118: cached CLI job is shallow-cloned and refreshed by fresh Primatix status transitions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t118-clone-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envPath = path.join(tmp, 'primatix.env');
  fs.writeFileSync(envPath, 'PRIMATIX_JOBS_URL=https://pmx.test\nPRIMATIX_JOBS_TOKEN=tok_t118_clone\n');

  let round = 1;
  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    hetaoEnabled: false,
    huaweiEnabled: false,
    gongjiEnabled: false,
    volcEnabled: true,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: envPath,
    exec: async (cmd, args = []) => {
      if (cmd === 'python3') {
        return JSON.stringify({
          region: 'cn-beijing',
          queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
          gpu: { total: 48, allocated: 0, available_by_quota: 48 },
          running_jobs: [],
        });
      }
      if (args[0] === 'ml_task') {
        if (round === 1) {
          return JSON.stringify([
            {
              JobId: 't-stale-8',
              JobName: 'handi-stale-refresh-8',
              Status: 'Queue',
              ResourceQueueId: 'q-20260723185157-pwvrx',
              TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpec: { FlavorID: 'ml.hpcpni2.28xlarge' } }],
            },
          ]);
        }
        throw new Error('volc cli timeout');
      }
      return '';
    },
    fetchImpl: async (url) => {
      const st = new URL(String(url)).searchParams.get('state');
      const pmxItem = {
        id: 'job_stale_8',
        name: 'handi-stale-refresh-8',
        placement: { target_id: 'mlp-bj', offer_id: 'gpu-8' },
        resources: { accelerators: [{ count: 8, model: 'A100' }] },
      };
      if (round === 1 && st === 'queued') {
        return new Response(JSON.stringify({ items: [{ ...pmxItem, state: 'queued' }] }), { status: 200 });
      }
      if (round === 2 && st === 'running') {
        return new Response(JSON.stringify({ items: [{ ...pmxItem, state: 'running' }] }), { status: 200 });
      }
      if (round === 3 && st === 'retrying') {
        return new Response(JSON.stringify({ items: [{ ...pmxItem, state: 'retrying' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    },
  });

  // Round 1: both CLI + Primatix report Queue 8 GPUs
  await gpu.pollVolc({ force: true });
  const snap1 = gpu.snapshot();
  const job1 = snap1.volcJobs[0];
  assert.equal(snap1.summary.volcGpus, 0);
  assert.equal(snap1.summary.volcQueuedGpus, 8);
  assert.equal(job1.status, 'Queue');
  assert.equal(job1.primatixRawState, 'queued');
  assert.equal('_staleCache' in job1, false);

  // Round 2: CLI fails, Primatix reports running -> Running 8 / Queue 0, round-1 snapshot untouched!
  round = 2;
  await gpu.pollVolc({ force: true });
  const snap2 = gpu.snapshot();
  const job2 = snap2.volcJobs[0];
  assert.equal(snap2.summary.volcGpus, 8);
  assert.equal(snap2.summary.volcQueuedGpus, 0);
  assert.equal(job2.status, 'Running');
  assert.equal(job2.primatixRawState, 'running');
  assert.equal('_staleCache' in job2, false);
  // Prior snapshot object must NOT be mutated!
  assert.equal(job1.status, 'Queue');
  assert.equal(job1.primatixRawState, 'queued');

  // Round 3: CLI fails, Primatix reports retrying -> Running 0 / Queue 8, round-2 snapshot untouched!
  round = 3;
  await gpu.pollVolc({ force: true });
  const snap3 = gpu.snapshot();
  const job3 = snap3.volcJobs[0];
  assert.equal(snap3.summary.volcGpus, 0);
  assert.equal(snap3.summary.volcQueuedGpus, 8);
  assert.equal(job3.status, 'Queue');
  assert.equal(job3.primatixRawState, 'retrying');
  assert.equal('_staleCache' in job3, false);
  assert.equal(job2.status, 'Running');
  assert.equal(job2.primatixRawState, 'running');
});
