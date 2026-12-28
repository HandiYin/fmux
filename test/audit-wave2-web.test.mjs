import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
  admitEvidence,
  buildSwarmSummary,
  bumpProjectEvidenceRev,
  EVIDENCE_BODY_BYTE_CAP,
  enforceEvidenceBodyBudget,
  ensureSwarmContainers,
  evidenceBodyByteLength,
  getEvidenceRevision,
  getProjectEvidenceRev,
  queryEvidence,
  resetProjectEvidenceRevs,
  totalEvidenceBodyBytes,
  verifyEvidence,
} from '../src/team-evidence.mjs';

function readSource(relPath) {
  return fs.readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
}

function makeTeam(extra = {}) {
  return {
    evidence: [],
    evidenceUse: [],
    inbox: [],
    inboxCursors: {},
    swarmEvents: [],
    members: {},
    tasks: [],
    ...extra,
  };
}

function extractDispatchSnippet() {
  const src = readSource('src/web/assets/projects.js');
  const start = src.indexOf('    const createBoardDispatchId = () => {');
  const end = src.indexOf('    const openWrap = $(\'projTeamTasks\');');
  assert.ok(start > 0 && end > start, 'Could not locate board dispatch block in projects.js');
  return src.slice(start, end);
}

function createDispatchHarness({ projId = 'proj-1', initialTeam, fetchImpl, promptImpl, confirmImpl, alertImpl }) {
  const snippet = extractDispatchSnippet();
  const btns = [];
  const btn = {
    dataset: { tid: 'T-1', tact: 'dispatch' },
    onclick: null,
  };
  btns.push(btn);

  const container = {
    querySelectorAll(sel) {
      if (sel === '[data-tact]') return btns;
      return [];
    },
  };

  const state = {
    teams: { [projId]: initialTeam },
  };
  let renderCount = 0;

  const sandbox = {
    projId,
    team: initialTeam,
    tasks: initialTeam.tasks,
    workers: [{ name: 'workerA' }],
    state,
    fetch: fetchImpl,
    prompt: promptImpl,
    confirm: confirmImpl,
    alert: alertImpl,
    location: { reload() {} },
    selectSessionKey() {},
    renderProjectHub() { renderCount += 1; },
    api: async () => { throw new Error('should not call generic api() for dispatch'); },
    encodeURIComponent,
    JSON,
    Array,
    Number,
    String,
    Math,
    Date,
    Error,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(`${snippet}\nthis.bindTaskListEvents = bindTaskListEvents;`, sandbox);
  sandbox.bindTaskListEvents(container);

  return {
    btn,
    state,
    getRenderCount: () => renderCount,
  };
}

test('P1 #26: task list signature includes description and dispatch reads latest task without overwriting with title', async () => {
  const projectsSrc = readSource('src/web/assets/projects.js');
  assert.match(projectsSrc, /const oSig = JSON\.stringify\(\[projId, selNode\?\.id \|\| '', openTasks\.map\(\(t\) => \[t\.id, t\.status, t\.title, t\.description,/);
  assert.match(projectsSrc, /const dSig = JSON\.stringify\(\[projId, selNode\?\.id \|\| '', doneTasks\.map\(\(t\) => \[t\.id, t\.status, t\.title, t\.description,/);

  const staleTeam = {
    members: [{ id: 'w1', name: 'workerA' }],
    tasks: [{ id: 'T-1', title: 'Task Title', description: 'OLD DESC', assigneeName: 'workerA', status: 'todo' }],
  };
  const postedPayloads = [];
  const promptCalls = [];

  const harness = createDispatchHarness({
    initialTeam: staleTeam,
    fetchImpl: async (url, opts = {}) => {
      if (url.endsWith('/team/assign') && opts.method === 'POST') {
        postedPayloads.push(JSON.parse(opts.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, team: harness.state.teams['proj-1'] }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    promptImpl: (msg, defVal) => {
      promptCalls.push({ msg, defVal });
      if (msg.includes('哪个 Worker')) return defVal;
      // First run: clear the prompt; second run: keep default unchanged; third run: modify
      if (promptCalls.filter((c) => c.msg.includes('补充执行要求')).length === 1) return '   ';
      if (promptCalls.filter((c) => c.msg.includes('补充执行要求')).length === 2) return defVal;
      return 'NEW EXPLICIT INSTRUCTION';
    },
    confirmImpl: () => { throw new Error('Should not prompt confirm on 200 OK'); },
    alertImpl: (msg) => { throw new Error(`Unexpected alert: ${msg}`); },
  });

  // Update task description in state AFTER binding click handler (simulating stale closure)
  harness.state.teams['proj-1'] = {
    members: [{ id: 'w1', name: 'workerA' }],
    tasks: [{ id: 'T-1', title: 'Task Title', description: 'LATEST DESC', assigneeName: 'workerA', status: 'todo' }],
  };

  // 1) Cleared prompt -> must prefill LATEST DESC and omit instruction (never send title)
  await harness.btn.onclick();
  assert.equal(promptCalls[1].defVal, 'LATEST DESC');
  assert.equal(postedPayloads.length, 1);
  assert.equal(postedPayloads[0].taskId, 'T-1');
  assert.equal(postedPayloads[0].workerRef, 'workerA');
  assert.equal('instruction' in postedPayloads[0], false);
  assert.match(postedPayloads[0].dispatchId, /^bd-/);

  // 2) Unmodified prompt -> must omit instruction
  await harness.btn.onclick();
  assert.equal(postedPayloads.length, 2);
  assert.equal('instruction' in postedPayloads[1], false);
  assert.notEqual(postedPayloads[1].dispatchId, postedPayloads[0].dispatchId);

  // 3) Explicitly modified prompt -> must send instruction
  await harness.btn.onclick();
  assert.equal(postedPayloads.length, 3);
  assert.equal(postedPayloads[2].instruction, 'NEW EXPLICIT INSTRUCTION');
});

test('P1 #26/#27: web.mjs forwards dispatchId and empty instruction for taskId dispatch', () => {
  const webSrc = readSource('src/web.mjs');
  const assignStart = webSrc.indexOf("if (sub === 'assign' && req.method === 'POST')");
  assert.ok(assignStart > 0, 'Could not find assign route in web.mjs');
  const block = webSrc.slice(assignStart, assignStart + 650);
  assert.match(block, /instruction:\s*taskId\s*&&\s*!rawInstruction\s*\?\s*''\s*:\s*rawInstruction/);
  assert.match(block, /dispatchId:\s*String\(body\.dispatchId\s*\|\|\s*''\)\.trim\(\)/);
});

test('P1 #27: unknown network error queries team state first and never blindly force-retries', async () => {
  const team = {
    members: [{ id: 'w1', name: 'workerA' }],
    tasks: [{ id: 'T-1', title: 'Task Title', description: 'DESC', assigneeName: 'workerA', status: 'todo' }],
    deliveredDispatchIds: [],
  };

  // Case A: Network drop after server actually accepted dispatchId -> query confirms, NO second POST
  const callsA = [];
  const alertsA = [];
  let confirmsA = 0;
  const harnessA = createDispatchHarness({
    initialTeam: team,
    fetchImpl: async (url, opts = {}) => {
      callsA.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/team/assign')) {
        throw new TypeError('Failed to fetch');
      }
      if (url.endsWith('/team')) {
        const sentDid = callsA[0].body.dispatchId;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            team: {
              ...team,
              tasks: [{ ...team.tasks[0], pendingDispatchId: sentDid }],
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    promptImpl: (msg, defVal) => defVal,
    confirmImpl: () => { confirmsA += 1; return true; },
    alertImpl: (msg) => alertsA.push(msg),
  });
  await harnessA.btn.onclick();
  assert.equal(callsA.filter((c) => c.url.endsWith('/team/assign')).length, 1);
  assert.equal(callsA.filter((c) => c.url.endsWith('/team')).length, 1);
  assert.equal(confirmsA, 0);
  assert.equal(alertsA.length, 1);
  assert.match(alertsA[0], /已.*确认/);

  // Case B: Unknown error and dispatchId not found -> retry uses SAME dispatchId and force: false
  const callsB = [];
  const confirmMsgsB = [];
  let assignAttempt = 0;
  const harnessB = createDispatchHarness({
    initialTeam: team,
    fetchImpl: async (url, opts = {}) => {
      callsB.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/team/assign')) {
        assignAttempt += 1;
        if (assignAttempt === 1) throw new TypeError('timeout');
        return { ok: true, status: 200, json: async () => ({ ok: true, team }) };
      }
      if (url.endsWith('/team')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, team }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    promptImpl: (msg, defVal) => defVal,
    confirmImpl: (msg) => { confirmMsgsB.push(msg); return true; },
    alertImpl: (msg) => { throw new Error(`Unexpected alert: ${msg}`); },
  });
  await harnessB.btn.onclick();
  const assignPostsB = callsB.filter((c) => c.url.endsWith('/team/assign'));
  assert.equal(assignPostsB.length, 2);
  assert.equal(assignPostsB[0].body.dispatchId, assignPostsB[1].body.dispatchId);
  assert.equal(assignPostsB[1].body.force, false);
  assert.match(confirmMsgsB[0], /幂等重试/);

  // Case C: Explicit HTTP 409 business conflict -> force confirmation uses SAME dispatchId and force: true
  const callsC = [];
  let attemptC = 0;
  const harnessC = createDispatchHarness({
    initialTeam: team,
    fetchImpl: async (url, opts = {}) => {
      callsC.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      attemptC += 1;
      if (attemptC === 1) {
        return { ok: false, status: 409, json: async () => ({ error: '暂停自动调度' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, team }) };
    },
    promptImpl: (msg, defVal) => defVal,
    confirmImpl: (msg) => msg.includes('强制覆盖'),
    alertImpl: (msg) => { throw new Error(`Unexpected alert: ${msg}`); },
  });
  await harnessC.btn.onclick();
  const assignPostsC = callsC.filter((c) => c.url.endsWith('/team/assign'));
  assert.equal(assignPostsC.length, 2);
  assert.equal(assignPostsC[0].body.dispatchId, assignPostsC[1].body.dispatchId);
  assert.equal(assignPostsC[0].body.force, false);
  assert.equal(assignPostsC[1].body.force, true);
});

test('P1 #34 UI: Project Hub council list always renders all open/escalated items even beyond 15 resolved records', () => {
  const src = readSource('src/web/assets/projects.js');
  const start = src.indexOf("    const councilWrap = $('projTeamCouncils');");
  const end = src.indexOf("          councilWrap.querySelectorAll('[data-cjump]')");
  assert.ok(start > 0 && end > start, 'Could not locate councilWrap rendering block');
  const snippet = src.slice(start, end);

  for (const totalResolved of [15, 39, 40]) {
    const resolved = Array.from({ length: totalResolved }, (_, i) => ({
      id: `C-RES-${i + 1}`,
      phase: 'plan',
      status: i % 2 === 0 ? 'approved' : 'rejected',
      round: 1,
      maxRounds: 5,
      topic: `Resolved topic ${i + 1}`,
      reviewerModel: 'codex:gpt-6.3-astra',
      turns: [],
    }));
    const unresolved = {
      id: 'C-OPEN-OLD',
      phase: 'accept',
      status: 'escalated',
      round: 5,
      maxRounds: 5,
      topic: 'Must remain visible and decidable',
      reviewerModel: 'codex:gpt-6.3-astra',
      taskIds: ['T-9'],
      turns: [],
    };
    const councilWrap = { dataset: {}, innerHTML: '' };
    const sandbox = {
      projId: 'proj-1',
      team: { activeProposition: null },
      councils: [...resolved, unresolved],
      resolveLiveRevKey: () => '',
      $: (id) => (id === 'projTeamCouncils' ? councilWrap : null),
      esc: (s) => String(s ?? ''),
      JSON,
      Math,
      String,
    };
    vm.createContext(sandbox);
    vm.runInContext(`${snippet}\n        }\n      }\n    }`, sandbox);

    assert.ok(councilWrap.innerHTML.includes('C-OPEN-OLD'), `Unresolved council hidden at total=${totalResolved + 1}`);
    assert.ok(councilWrap.innerHTML.includes('data-cid="C-OPEN-OLD"'), `Unresolved council missing decision buttons at total=${totalResolved + 1}`);
    assert.ok(councilWrap.innerHTML.includes('C-RES-1'), 'Most recent resolved item should be visible');
    assert.ok(councilWrap.innerHTML.includes('C-RES-15'), '15th resolved item should be visible');
    assert.equal(councilWrap.innerHTML.includes('C-RES-16'), false, 'Resolved history beyond 15 should be folded');
    if (totalResolved > 15) {
      assert.ok(councilWrap.innerHTML.includes(`其余 ${totalResolved - 15} 条历史记录已折叠`));
    }
  }
});

test('P1 #51: evidence body byte budget trims oldest bodies, preserves preview & metadata, and tracks per-project revs', () => {
  assert.equal(EVIDENCE_BODY_BYTE_CAP, 16 * 1024 * 1024);
  resetProjectEvidenceRevs();

  const team = makeTeam({ evidenceBodyByteCap: 600 });
  ensureSwarmContainers(team);
  assert.equal(getEvidenceRevision(team), 0);

  const e1 = admitEvidence(team, {
    taskId: 'T-1',
    owner: 'workerA',
    title: 'Old large evidence',
    summary: 'OLD SUMMARY ALPHA',
    evidenceText: 'A'.repeat(350),
    artifacts: ['out/a.txt'],
    projectId: 'proj-a',
    now: 1000,
  });
  const e2 = admitEvidence(team, {
    taskId: 'T-2',
    owner: 'workerB',
    title: 'New large evidence',
    summary: 'NEW SUMMARY BETA',
    evidenceText: 'B'.repeat(350),
    artifacts: ['out/b.txt'],
    projectId: 'proj-a',
    now: 2000,
  });

  assert.ok(totalEvidenceBodyBytes(team) <= 600, `Expected <= 600 body bytes, got ${totalEvidenceBodyBytes(team)}`);
  const stored1 = team.evidence.find((e) => e.id === e1.id);
  const stored2 = team.evidence.find((e) => e.id === e2.id);
  assert.equal(stored1.bodyTrimmed, true);
  assert.equal(stored1.summary, '');
  assert.equal(stored1.evidenceText, '');
  assert.ok(stored1.bodyOriginalBytes > 350);
  assert.equal(stored1.preview, 'OLD SUMMARY ALPHA');
  assert.deepEqual(stored1.artifacts, ['out/a.txt']);
  assert.equal(stored1.title, 'Old large evidence');
  assert.equal(stored2.bodyTrimmed, undefined);
  assert.ok(evidenceBodyByteLength(stored2) > 350);

  // Zero-hit query must return dirty: false and must NOT bump evidence revision
  const revBeforeZero = getEvidenceRevision(team);
  const zeroRes = queryEvidence(team, { query: 'definitely-no-match-xyz', actor: 'supervisor' });
  assert.equal(zeroRes.total, 0);
  assert.equal(zeroRes.dirty, false);
  assert.equal(getEvidenceRevision(team), revBeforeZero);

  // Unfolding trimmed entry keeps metadata and preserved preview
  const unfoldRes = queryEvidence(team, { id: e1.id, readOnly: true });
  assert.equal(unfoldRes.dirty, false);
  assert.equal(unfoldRes.entries[0].bodyTrimmed, true);
  assert.equal(unfoldRes.entries[0].preview, 'OLD SUMMARY ALPHA');
  assert.deepEqual(unfoldRes.entries[0].artifacts, ['out/a.txt']);

  // Preview list marks trimmed entry while preserving preview
  const listRes = queryEvidence(team, { query: 'Old large', readOnly: true });
  assert.equal(listRes.entries.length, 1);
  assert.equal(listRes.entries[0].bodyTrimmed, true);
  assert.equal(listRes.entries[0].preview, 'OLD SUMMARY ALPHA');

  // Direct enforceEvidenceBodyBudget no-ops when under cap
  const noopBudget = enforceEvidenceBodyBudget(team, { maxBytes: 1024 });
  assert.equal(noopBudget.changed, false);
  assert.equal(noopBudget.trimmedCount, 0);

  // Summary exposes byte budget stats
  const summary = buildSwarmSummary(team);
  assert.equal(summary.evidence.bodyByteCap, 600);
  assert.equal(summary.evidence.trimmedCount, 1);
  assert.ok(summary.evidence.bodyBytes <= 600);
  assert.equal(summary.evidence.rev, getEvidenceRevision(team));

  // Verify bumps team evidence rev
  const revBeforeVerify = getEvidenceRevision(team);
  verifyEvidence(team, { id: e2.id, verdict: 'verified', verifiedBy: 'supervisor' });
  assert.equal(getEvidenceRevision(team), revBeforeVerify + 1);

  // Per-project revision tracking is isolated
  assert.ok(getProjectEvidenceRev('proj-a') >= 2);
  assert.equal(getProjectEvidenceRev('proj-b'), 0);
  bumpProjectEvidenceRev('proj-b');
  assert.equal(getProjectEvidenceRev('proj-b'), 1);
  assert.ok(getProjectEvidenceRev('proj-a') >= 2);
});
