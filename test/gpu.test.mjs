import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLUSTER_META,
  GpuRegistry,
  HUAWEI_DIES_PER_CARD,
  combineHuaweiSchedTelemetry,
  huaweiDiesToCards,
  normalizeCluster,
  parseHuaweiSchedCapacity,
  parseHuaweiSchedJobs,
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
  assert.equal(combined.pools[0].handiJobs, 2);
  assert.equal(combined.pools[0].handiGpus, 12); // (16 + 8) / 2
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
