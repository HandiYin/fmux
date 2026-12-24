import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { createDshLocator, dshAdapter } from '../src/dsh.mjs';
import { DEFAULT_VOLC_QUEUES, GpuRegistry, normalizeCluster, parseHetaoScoOutput, parseNvidiaApps, parseNvidiaGpus } from '../src/gpu.mjs';
import { cronMatches, OpsEngine } from '../src/ops.mjs';
import { classify } from '../src/procs/common.mjs';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

test('dsh process classification and default full-permission (yolo) agent templates', () => {
  assert.equal(classify('dsh-tui', 'dsh-tui'), 'dsh');
  assert.equal(classify('dsh-tui', '/home/ubuntu/.local/bin/dsh-tui --resume abc'), 'dsh');
  assert.equal(classify('node', 'node /opt/node_modules/@deepseek-ai/dsh/cli.js'), 'dsh');
  assert.equal(classify('dst', 'dst'), 'dsh');

  const cfg = loadConfig(path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`));
  assert.equal(cfg.agents.claude.flags, '--dangerously-skip-permissions');
  assert.equal(cfg.agents.codex.flags, '--yolo');
  assert.equal(cfg.agents.agy.flags, '--dangerously-skip-permissions');
  assert.equal(cfg.agents.dsh.command, 'dsh-tui');

  // dshAdapter parses model, real user messages (ignoring system reminders), assistant replies, tool calls, and turn_end.
  assert.deepEqual(dshAdapter({ type: 'request/context', data: { model: 'deepseek-flash' } }), [{ type: 'model', model: 'deepseek-flash' }]);
  assert.deepEqual(dshAdapter({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试' }] } }), [{ type: 'user', text: '测试' }]);
  assert.deepEqual(dshAdapter({ type: 'user/message', data: { source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'approval changed' }] } }), []);
  assert.deepEqual(dshAdapter({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: '收到 ✅' }] } } }), [{ type: 'thinking', text: 'hmm' }, { type: 'text', text: '收到 ✅' }]);
  assert.deepEqual(dshAdapter({ type: 'tool/call', data: { name: 'bash', arguments: '{"command":"ls"}' } }), [{ type: 'tool', name: 'bash', summary: 'ls' }]);
  assert.deepEqual(dshAdapter({ type: 'turn/end', data: {} }), [{ type: 'turn_end' }]);
});

test('createDshLocator resolves session.v4.jsonl.zstd via child host-entry session.lock fd', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-dsh-'));
  const sessDir = path.join(dir, '.dsh', 'sessions', '--home-u--', 'abc-123');
  fs.mkdirSync(sessDir, { recursive: true });
  const lockFile = path.join(sessDir, 'session.lock');
  const zstdFile = path.join(sessDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(lockFile, '');
  fs.writeFileSync(zstdFile, '');
  const locator = createDshLocator({
    home: dir,
    io: {
      snapshot: async () => ({ children: new Map([[100, [101]]]) }),
      openFiles: async (pid) => (pid === 101 ? [lockFile] : []),
      procCwd: async () => '/home/u',
      procStartMs: async () => Date.now(),
    },
  });
  assert.equal(await locator(100, { cwd: '/home/u' }), zstdFile);
});

test('cronMatches evaluates standard 5-field expressions accurately', () => {
  const d = new Date(2026, 10, 26, 14, 30); // Thu (4) Nov 26, 14:30
  assert.equal(cronMatches('*/15 * * * *', d), true);
  assert.equal(cronMatches('30 14 * * 4', d), true);
  assert.equal(cronMatches('0 9-17 * * 1-5', d), false);
  assert.equal(cronMatches('30 9-17 * * 1-5', d), true);
  assert.equal(cronMatches('invalid', d), false);
});

test('OpsEngine runs Heartbeat tasks and Long-Horizon Goal supervision with persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-ops-'));
  const worker = session({ key: '%1', name: 'trainer', kind: 'agy', status: 'working', lastText: 'epoch 4 loss 0.12' });
  const supervisor = session({ key: '%2', name: 'lead_sup', kind: 'dsh', status: 'idle' });
  const h = harness({ sessions: [worker, supervisor] });
  h.cfg.agents.dsh = { flags: '', command: 'dsh-tui', continue: 'dsh-tui -c', resume: 'dsh-tui --resume {id}', promptFlag: '--' };
  const ops = new OpsEngine({ router: h.router, stateDir: dir, tickMs: 60000 });

  // Heartbeat targeting an existing session delivers prompt into tmux.
  const hb = ops.addHeartbeat({
    name: 'Disk check',
    scheduleKind: 'interval',
    everyMinutes: 15,
    targetMode: 'session',
    targetRef: 'trainer',
    prompt: '检查磁盘剩余空间',
  });
  const res1 = await ops.runHeartbeat(hb.id, { manual: true });
  assert.equal(res1.ok, true);
  assert.equal(res1.session, 'trainer');
  assert.match(h.tmux.sent.at(-1)[1], /\[HEARTBEAT:Disk check\]/);

  // Heartbeat in spawn mode creates a new yolo tmux session.
  const hb2 = ops.addHeartbeat({
    name: 'Nightly eval',
    scheduleKind: 'cron',
    cron: '0 2 * * *',
    targetMode: 'spawn',
    agent: 'dsh',
    cwd: '/tmp',
    prompt: '跑一轮评测',
  });
  const res2 = await ops.runHeartbeat(hb2.id, { manual: true });
  assert.equal(res2.ok, true);
  assert.ok(h.tmux.created.length >= 1);
  assert.match(h.tmux.created.at(-1).command, /dsh-tui/);

  // Long-Horizon Goal dispatches structured supervision directive into supervisor conversation.
  const goal = ops.addGoal({
    title: '完成手部模型 SFT',
    objective: '将测试集 MPJPE 降到 8mm 以下',
    criteria: '验证集 MPJPE < 8mm 且导出 ONNX',
    workerRef: 'trainer',
    supervisorRef: 'lead_sup',
    checkEveryMinutes: 20,
    progress: 45,
  });
  const supRes = await ops.superviseGoal(goal.id, { manual: true });
  assert.equal(supRes.ok, true);
  assert.equal(supRes.supervisor, 'lead_sup');
  const [supKey, supMsg] = h.tmux.sent.at(-1);
  assert.equal(supKey, '%2');
  assert.match(supMsg, /长期目标监督检查 · 完成手部模型 SFT/);
  assert.match(supMsg, /epoch 4 loss 0\.12/);

  // Reloading from stateDir restores persisted heartbeats and goals.
  const opsReloaded = new OpsEngine({ router: h.router, stateDir: dir, tickMs: 60000 });
  assert.equal(opsReloaded.data.heartbeats.length, 2);
  assert.equal(opsReloaded.data.goals.length, 1);
  assert.equal(opsReloaded.data.goals[0].progress, 45);
});

test('GpuRegistry filters Gongji & Volcano A100 live jobs strictly to handi* prefix, removes A800 queue/jobs, and classifies leases over HTTP', async () => {
  assert.deepEqual(DEFAULT_VOLC_QUEUES.map((q) => q.id), ['q-20260723185157-pwvrx']);
  assert.equal(DEFAULT_VOLC_QUEUES.some((q) => /a800/i.test(`${q.name} ${q.model}`)), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-gpu-'));
  const gjEnv = path.join(dir, 'gongji.env');
  fs.writeFileSync(gjEnv, 'SUANLI_TOKEN=fake_tok\nSUANLI_BASE_URL=https://openapi.suanli.test\nGONGJI_TASK_PREFIX=handi-\n');
  const gpus = parseNvidiaGpus('0, GPU-abc, NVIDIA GeForce RTX 4090, 62, 18400, 49140, 67, 290.5, 450.0\n');
  assert.equal(gpus.length, 1);
  assert.equal(gpus[0].name, 'NVIDIA GeForce RTX 4090');
  assert.equal(gpus[0].memoryTotalMb, 49140);

  const apps = parseNvidiaApps('GPU-abc, 4242, /usr/bin/python3, 18200\n');
  assert.equal(apps.length, 1);
  assert.equal(apps[0].processName, 'python3');

  const polledVolcQueueIds = [];
  const h = harness({ sessions: [session({ key: '%1', name: 'train_hand', kind: 'agy' })] });
  const mockExec = async (cmd, args) => {
    if (cmd === 'nvidia-smi' && args[0].includes('query-gpu')) {
      return '0, GPU-abc, NVIDIA GeForce RTX 4090, 62, 18400, 49140, 67, 290.5, 450.0\n';
    }
    if (cmd === 'nvidia-smi') {
      return 'GPU-abc, 4242, /usr/bin/python3, 18200\n';
    }
    if (cmd === 'python3') {
      const qIdx = args.indexOf('--queue-id');
      if (qIdx >= 0 && args[qIdx + 1]) polledVolcQueueIds.push(args[qIdx + 1]);
    }
    if (cmd === 'python3' && args.includes('q-20260723185157-pwvrx')) {
      return JSON.stringify({
        region: 'cn-beijing',
        queue: { Id: 'q-20260723185157-pwvrx', Name: 'A100' },
        gpu: { total: 48, allocated: 40, available_by_quota: 8 },
        running_jobs: [
          { Id: 't-other-1', Name: 'yihan-pear-eval-a', Status: { State: 'Running' } },
          { Id: 't-handi-a100', Name: 'handi-sft-a100x8', Status: { State: 'Running' }, ResourceConfig: { TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2.28xlarge' }] } },
        ],
      });
    }
    if (cmd === 'python3' && args.includes('q-20260926181759-hj7bc')) {
      throw new Error('removed A800 queue must not be polled');
    }
    if (args[0] === 'ml_task') {
      return JSON.stringify([
        { JobId: 't-other-1', JobName: 'yihan-pear-eval-a', Status: 'Running', ResourceQueueId: 'q-20260723185157-pwvrx', TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2.28xlarge' }] },
        { JobId: 't-handi-a100', JobName: 'handi-sft-a100x8', Status: 'Running', Elapsed: 600, ResourceQueueId: 'q-20260723185157-pwvrx', TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2.28xlarge' }] },
        { JobId: 't-handi-a800', JobName: 'handi-body-a800x8', Status: 'Running', Elapsed: 120, ResourceQueueId: 'q-20260926181759-hj7bc', TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2l.28xlarge' }] },
        { JobId: 't-handi-a800-noqid', JobName: 'handi-eval-a800', Status: 'Running', Elapsed: 60, ResourceQueueId: '', TaskRoleSpecs: [{ RoleReplicas: 1, ResourceSpecId: 'ml.hpcpni2l.16xlarge' }] },
      ]);
    }
    return '';
  };
  const mockFetch = async () => new Response(JSON.stringify({
    code: '0000',
    data: {
      results: [
        { task_id: 3897077, task_name: 'handi-train-1card-5090', status: 'Pending', job_status: { status: 'Running' }, sub_type: 'Spot', create_time: '2026-11-26 18:52:00', billing_value: 0, forecast_value: 500000 },
        { task_id: 3893246, task_name: 'colleague-job', status: 'Running', job_status: { status: 'Running' }, sub_type: '按需', create_time: '2026-11-26 13:31:00', billing_value: 11750000, forecast_value: 0 },
      ],
    },
  }), { status: 200 });

  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: dir,
    gongjiHome: dir,
    gongjiEnvFile: gjEnv,
    volcMlpctlPath: '/mock/mlpctl.py',
    volcBinPath: '/mock/volc',
    primatixEnvPath: path.join(dir, 'no-primatix.env'),
    exec: mockExec,
    fetchImpl: mockFetch,
  });
  await gpu.poll({ forceGongji: true, forceVolc: true });
  assert.equal(gpu.localGpus.length, 1);
  assert.equal(gpu.localGpus[0].processes.length, 1);
  // Strictly filtered to handi* jobs only (colleague-job & yihan-pear-eval-a excluded!) and A800 queue/jobs dropped.
  assert.equal(gpu.gongjiJobs.length, 1);
  assert.equal(gpu.gongjiJobs[0].name, 'handi-train-1card-5090');
  assert.deepEqual(polledVolcQueueIds, ['q-20260723185157-pwvrx']);
  assert.equal(gpu.volcQueues.length, 1);
  assert.equal(gpu.volcQueues[0].id, 'q-20260723185157-pwvrx');
  assert.equal(gpu.volcQueues[0].name, 'A100');
  assert.equal(gpu.volcJobs.length, 1);
  assert.deepEqual(gpu.volcJobs.map((j) => j.name), ['handi-sft-a100x8']);

  h.cfg.web = { enabled: true, host: '127.0.0.1', port: 0, token: 'gpu-tok' };
  h.cfg.highlight = { enabled: false };
  const web = await startWebServer({ router: h.router, cfg: h.cfg, gpu });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: 'Bearer gpu-tok', 'Content-Type': 'application/json' };

  try {
    const volcReg = await (await fetch(`${base}/api/gpu/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cluster: 'volc', host: 'cn-beijing', jobId: 't-handi-extra', gpus: '8', session: 'train_hand', task: 'handi-sft-v3', model: 'A100-80G', memoryGb: 640 }),
    })).json();
    assert.ok(volcReg.id.startsWith('gpu_'));
    assert.equal(volcReg.cluster, 'volc');

    // Re-registering same (cluster, jobId) upserts idempotently instead of duplicating.
    const volcUpsert = await (await fetch(`${base}/api/gpu/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cluster: 'volc', host: 'cn-beijing', jobId: 't-handi-extra', gpus: '8', session: 'train_hand', task: 'handi-sft-v3-updated', model: 'A100-80G' }),
    })).json();
    assert.equal(volcUpsert.id, volcReg.id);
    assert.equal(volcUpsert.task, 'handi-sft-v3-updated');

    const gjReg = await (await fetch(`${base}/api/gpu/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cluster: 'gongji', host: 'tj1q', jobId: '3897077', gpus: '1', session: 'trainer', task: 'handi-train-1card-5090', model: 'RTX 5090' }),
    })).json();
    assert.equal(gjReg.cluster, 'gongji');

    const snap = await (await fetch(`${base}/api/gpu`, { headers })).json();
    assert.equal(snap.summary.localCount, 1);
    assert.equal(snap.summary.localBusy, 1);
    assert.equal(snap.summary.gongjiOwn, 1);
    assert.equal(snap.summary.gongjiTotal, 1);
    assert.equal(snap.summary.volcA100Total, 48);
    assert.equal(snap.summary.volcA100Free, 8);
    assert.equal('volcA800Total' in snap.summary, false);
    assert.equal('volcA800Free' in snap.summary, false);
    assert.equal('volcA800Alloc' in snap.summary, false);
    assert.equal(snap.volcQueues.length, 1);
    assert.equal(snap.volcJobs.length, 1);
    assert.equal(snap.summary.volcHandiJobs, 1);
    assert.equal(snap.summary.volcLeases, 1);
    assert.equal(snap.summary.volcGpus, 16);
    assert.equal(snap.clusters.gongji.leases.length, 1);
    assert.equal(snap.clusters.volc.leases.length, 1);

    const rel = await (await fetch(`${base}/api/gpu/release`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jobId: 't-handi-extra', cluster: 'volc' }),
    })).json();
    assert.equal(rel.released, 1);
    assert.equal(gpu.snapshot().summary.volcLeases, 0);
  } finally {
    await web.close();
  }
});

test('GpuRegistry polls Hetao SenseCore H100 (01e+01e-02) & RTX 5090 (01g) via htpc and filters handi* jobs', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-hetao-sco-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(normalizeCluster('hetao'), 'hetao');
  assert.equal(normalizeCluster('', 'p18-eacv'), 'hetao');
  assert.equal(normalizeCluster('sensecore'), 'hetao');

  const scoOut = [
    '---USAGE_01E---',
    '| GPU_NUMBER | 200 | 71 | 124 | 200 | 124 | 3 |',
    '---USAGE_01E_02---',
    '| GPU_NUMBER | 232 | 133 | 91 | 232 | 90 | 1 |',
    '---JOBS_RUNNING---',
    JSON.stringify([
      {
        name: 'pt-h100-mine',
        display_name: 'handi-hees-sco-16xh100',
        status: { phase: 'RUNNING' },
        scheduling: { quota_type: 'RESERVED' },
        resource_pool: { name: 'computing-cluster-01e-02' },
        roles: [{ total_replicas: 2, resource_spec: [{ description: '8XN6lS-80GB', replicas: 2, limits: { 'nvidia.com/gpu': '8' } }] }],
      },
      {
        name: 'pt-5090-other',
        display_name: 'g2-other-5090-job',
        status: { phase: 'RUNNING' },
        scheduling: { quota_type: 'RESERVED' },
        resource_pool: { name: 'computing-cluster-5090-01g' },
        roles: [{ total_replicas: 1, resource_spec: [{ description: '4Xn12lp-32GB', replicas: 1, limits: { 'nvidia.com/gpu': '4' } }] }],
      },
      {
        name: 'pt-5090-mine',
        display_name: 'handi-sim-5090-eval',
        status: { phase: 'RUNNING' },
        scheduling: { quota_type: 'RESERVED' },
        resource_pool: { name: 'computing-cluster-5090-01g' },
        roles: [{ total_replicas: 1, resource_spec: [{ description: '4Xn12lp-32GB', replicas: 1, limits: { 'nvidia.com/gpu': '4' } }] }],
      },
      {
        name: 'pt-spot-other',
        display_name: 'other-spot-h100',
        status: { phase: 'RUNNING' },
        scheduling: { quota_type: 'SPOT' },
        resource_pool: { name: 'computing-cluster-01e' },
        roles: [{ total_replicas: 1, resource_spec: [{ description: '8XN6lS-80GB', replicas: 1, limits: { 'nvidia.com/gpu': '8' } }] }],
      },
    ]),
    '---JOBS_QUEUEING---',
    'No jobs found',
  ].join('\n');

  const parsed = parseHetaoScoOutput(scoOut);
  assert.equal(parsed.error, '');
  assert.equal(parsed.pools.length, 1);
  assert.equal(parsed.jobs.length, 2);

  const h = harness({ sessions: [] });
  const gpu = new GpuRegistry({
    registry: h.router.registry,
    stateDir: tmp,
    gongjiEnabled: false,
    volcEnabled: false,
    hetaoEnabled: true,
    hetaoHost: 'htpc',
    exec: async (cmd, args) => {
      if (cmd === 'ssh' && args.includes('htpc')) return scoOut;
      return '';
    },
  });
  await gpu.poll({ forceHetao: true });
  gpu.register({ cluster: 'hetao', jobId: 'pt-h100-mine', gpus: '16', session: 'proposal_reader', task: 'handi-hees-sco-16xh100', model: 'H100-80G' });

  const snap = gpu.snapshot();
  assert.equal(snap.summary.hetaoQuotaTotal, 80);
  assert.equal(snap.summary.hetaoH100Used, 16);
  assert.equal(snap.summary.hetao5090Used, 8);
  assert.equal(snap.summary.hetaoQuotaUsed, 24); // 16 H100 + 8 RTX 5090 (SPOT excluded from 80 standard quota)
  assert.equal(snap.summary.hetaoQuotaFree, 56);
  assert.equal(snap.summary.hetaoSpotUsed, 8);
  assert.equal(snap.summary.hetaoHandiJobs, 2);
  assert.equal(snap.summary.hetaoGpus, 20); // 16 H100 + 4 RTX 5090 (lease deduped by jobId)
  assert.equal(snap.clusters.hetao.leases.length, 1);
});
