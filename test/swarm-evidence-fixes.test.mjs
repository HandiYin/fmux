import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
  admitEvidence,
  buildSwarmSummary,
  citeEvidence,
  ensureSwarmContainers,
  queryEvidence,
  verifyEvidence,
} from '../src/team-evidence.mjs';
import { autoVerifyEvidenceForTasks } from '../src/team-evidence.mjs';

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

function loadProjectsSource() {
  return fs.readFileSync(new URL('../src/web/assets/projects.js', import.meta.url), 'utf8');
}

function extractProjectsHelpers() {
  const src = loadProjectsSource();
  const start = src.indexOf('  function readVerifyVersion(obj)');
  const end = src.indexOf('  const swarmBroadcastDraft = new Map();');
  assert.ok(start > 0 && end > start, 'Could not locate verification helpers in projects.js');
  const snippet = src.slice(start, end);
  const sandbox = {
    swarmEvidenceCache: new Map(),
    swarmLatestVerification: new Map(),
    SWARM_LATEST_VERIFICATION_MAX: 200,
    Math,
    Number,
    String,
    Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${snippet}\nthis.__exports = { readVerifyVersion, withVerifyVersion, pickNewerVerification, mergeEvidenceEntry, rememberSwarmVerification, reconcileSwarmVerification };`,
    sandbox,
  );
  return {
    helpers: sandbox.__exports,
    swarmEvidenceCache: sandbox.swarmEvidenceCache,
    swarmLatestVerification: sandbox.swarmLatestVerification,
  };
}

function createFakeElement(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {},
    className: '',
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    isConnected: true,
    children: [],
    classList: {
      toggle() {},
      add() {},
      remove() {},
      contains() { return false; },
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    appendChild() {},
    insertBefore() {},
    remove() {},
  };
}

test('P1 #41: autoVerifyEvidenceForTasks respects evidenceIds, verificationSource, blocked outcome, and manual provenance', () => {
  const team = makeTeam();
  const now = 1700001000000;

  const doneAuto = admitEvidence(team, {
    taskId: 'T-10',
    owner: 'workerA',
    title: 'Done report',
    outcome: 'done',
    provenance: 'controller_authenticated_task_report',
    now: now + 1,
  });
  const blockedEntry = admitEvidence(team, {
    taskId: 'T-10',
    owner: 'workerA',
    title: 'Blocked report',
    outcome: 'blocked',
    provenance: 'controller_authenticated_task_report',
    now: now + 2,
  });
  const manualEntry = admitEvidence(team, {
    taskId: 'T-10',
    owner: 'user',
    title: 'Manual note',
    outcome: 'done',
    provenance: 'manual_api_submission',
    now: now + 3,
  });
  const extraDone = admitEvidence(team, {
    taskId: 'T-10',
    owner: 'workerA',
    title: 'Second done report',
    outcome: 'done',
    provenance: 'controller_authenticated_task_report',
    now: now + 4,
  });

  // Empty evidenceIds must verify nothing.
  const emptyRes = autoVerifyEvidenceForTasks(team, ['T-10'], {
    evidenceIds: [],
    now: now + 5,
  });
  assert.deepEqual(emptyRes, { ok: true, verifiedIds: [], count: 0 });

  // auto_report with explicit evidenceIds only verifies matching eligible entry.
  const autoRes = autoVerifyEvidenceForTasks(team, ['T-10'], {
    verifiedBy: 'supervisor',
    evidenceIds: [doneAuto.id, blockedEntry.id, manualEntry.id],
    verificationSource: 'auto_report',
    note: 'auto report accept',
    now: now + 10,
  });
  assert.deepEqual(autoRes.verifiedIds, [doneAuto.id]);
  assert.equal(autoRes.count, 1);

  const byId = Object.fromEntries(team.evidence.map((e) => [e.id, e]));
  assert.equal(byId[doneAuto.id].verification.status, 'verified');
  assert.equal(byId[doneAuto.id].verification.verificationSource, 'auto_report');
  assert.equal(byId[doneAuto.id].verifyVersion, 1);

  // Blocked and manual_api_submission entries MUST remain unverified under auto_report.
  assert.equal(byId[blockedEntry.id].verification.status, 'unverified');
  assert.equal(byId[blockedEntry.id].verifyVersion, 0);
  assert.equal(byId[manualEntry.id].verification.status, 'unverified');
  assert.equal(byId[manualEntry.id].verifyVersion, 0);
  // extraDone was not in evidenceIds so it must remain unverified.
  assert.equal(byId[extraDone.id].verification.status, 'unverified');
  assert.equal(byId[extraDone.id].verifyVersion, 0);

  // council_accept with Set evidenceIds records verificationSource='council_accept'.
  const councilRes = autoVerifyEvidenceForTasks(team, ['T-10'], {
    verifiedBy: 'council',
    evidenceIds: new Set([extraDone.id]),
    verificationSource: 'council_accept',
    note: 'independent review passed',
    now: now + 20,
  });
  assert.deepEqual(councilRes.verifiedIds, [extraDone.id]);
  assert.equal(byId[extraDone.id].verification.status, 'verified');
  assert.equal(byId[extraDone.id].verification.verificationSource, 'council_accept');
  assert.equal(byId[extraDone.id].verifyVersion, 1);

  // manual verifyEvidence records verificationSource='manual' and increments verifyVersion.
  const manualVerified = verifyEvidence(team, {
    id: manualEntry.id,
    verifiedBy: 'operator',
    verdict: 'verified',
    note: 'checked manually',
    now: now + 30,
  });
  assert.equal(manualVerified.verification.verificationSource, 'manual');
  assert.equal(manualVerified.verifyVersion, 1);
});

test('P1 #41: projects.js distinguishes auto_report ("自动采纳"), council_accept ("验收采纳"), and manual ("主管亲验")', () => {
  const src = loadProjectsSource();
  assert.ok(src.includes("isAutoReport ? '自动采纳'"));
  assert.ok(src.includes("isCouncilAccept ? '验收采纳' : '主管亲验'"));
  assert.ok(src.includes('来源: 自动采纳（非主管亲验）'));
  assert.ok(src.includes('来源: 独立验收采纳'));
  assert.ok(src.includes('核验人: 主管亲验'));
});

test('P1 #42: evidenceUnfolded and evidenceCiteCounts survive 512+ rolling previews and carry taskId in unfold hint', () => {
  const team = makeTeam();
  const now = 1700002000000;

  const ids = [];
  for (let i = 0; i < 16; i += 1) {
    ids.push(admitEvidence(team, {
      taskId: 'T-42',
      owner: 'workerA',
      title: `Evidence ${i}`,
      summary: `Summary for ${i}`,
      now: now + i,
    }).id);
  }

  // Preview returns unfoldTaskId and unfoldCommand carrying taskId.
  const preview = queryEvidence(team, {
    actor: 'reviewer',
    taskId: 'T-42',
    query: 'Evidence',
    limit: 16,
    now: now + 50,
  });
  assert.equal(preview.dirty, true);
  assert.equal(preview.entries[0].unfoldTaskId, 'T-42');
  assert.match(preview.entries[0].unfoldCommand, /--task T-42/);

  // Unfold and cite the first entry.
  const targetId = ids[0];
  const unfold = queryEvidence(team, {
    actor: 'supervisor',
    taskId: 'T-42',
    id: targetId,
    now: now + 60,
  });
  assert.equal(unfold.dirty, true);
  assert.deepEqual(team.evidenceUnfolded.supervisor['T-42'], [targetId]);

  citeEvidence(team, {
    actor: 'supervisor',
    taskId: 'T-42',
    ids: [targetId],
    now: now + 70,
  });
  assert.equal(team.evidenceCiteCounts[targetId], 1);
  assert.equal(buildSwarmSummary(team).evidence.citations, 1);

  // Roll the 500-entry evidenceUse buffer with 32 * 16 = 512 previews from another actor.
  for (let i = 0; i < 32; i += 1) {
    const res = queryEvidence(team, {
      actor: 'otherActor',
      taskId: 'T-99',
      query: 'Evidence',
      limit: 16,
      now: now + 100 + i,
    });
    assert.equal(res.entries.length, 16);
    assert.equal(res.dirty, true);
  }
  assert.equal(team.evidenceUse.length, 500);
  assert.ok(!team.evidenceUse.some((u) => u.action === 'unfold' && u.evidenceId === targetId));
  assert.ok(!team.evidenceUse.some((u) => u.action === 'cited' && u.evidenceId === targetId));

  // Old unfolded entry MUST still be citable without re-unfolding, and citation count MUST NOT regress.
  citeEvidence(team, {
    actor: 'supervisor',
    taskId: 'T-42',
    ids: [targetId],
    now: now + 500,
  });
  assert.equal(team.evidenceCiteCounts[targetId], 2);
  assert.equal(buildSwarmSummary(team).evidence.citations, 2);

  // Backward-compatible initialization from legacy state (only evidenceUse, no new maps).
  const legacy = {
    evidence: [{ id: targetId, taskId: 'T-42', owner: 'w', title: 'legacy', verification: { status: 'unverified' } }],
    evidenceUse: [
      { actor: 'lead', taskId: 'T-42', evidenceId: targetId, action: 'unfold', ts: now },
      { actor: 'lead', taskId: 'T-42', evidenceId: targetId, action: 'cited', ts: now + 1 },
      { actor: 'lead', taskId: 'T-42', evidenceId: targetId, action: 'cited', ts: now + 2 },
    ],
    inbox: [],
    inboxCursors: {},
    swarmEvents: [],
  };
  ensureSwarmContainers(legacy);
  assert.deepEqual(legacy.evidenceUnfolded.lead['T-42'], [targetId]);
  assert.equal(legacy.evidenceCiteCounts[targetId], 2);
  assert.equal(legacy.evidence[0].verifyVersion, 0);
});

test('P1 #43 & #44: verifyVersion monotonic, 409 conflict without mutation, and failed validation leaves entry untouched', () => {
  const team = makeTeam();
  const now = 1700003000000;
  const entry = admitEvidence(team, {
    taskId: 'T-43',
    owner: 'workerA',
    title: 'Versioned evidence',
    provenance: 'controller_authenticated_task_report',
    now,
  });
  assert.equal(entry.verifyVersion, 0);

  // Invalid expectedVersion fails before mutating anything.
  assert.throws(
    () => verifyEvidence(team, {
      id: entry.id,
      verdict: 'verified',
      expectedVersion: -1,
      now: now + 1,
    }),
    (err) => err.statusCode === 400,
  );
  assert.equal(team.evidence[0].verification.status, 'unverified');
  assert.equal(team.evidence[0].verifyVersion, 0);
  const eventsAfterBad = team.swarmEvents.length;

  // First verify succeeds: v0 -> v1.
  const v1 = verifyEvidence(team, {
    id: entry.id,
    verifiedBy: 'op1',
    verdict: 'verified',
    note: 'looks good',
    expectedVersion: 0,
    now: now + 10,
  });
  assert.equal(v1.verifyVersion, 1);
  assert.equal(v1.verification.status, 'verified');
  assert.equal(v1.verification.verificationSource, 'manual');

  // Stale expectedVersion=0 throws 409 with latest entry and performs zero mutation.
  const eventsBeforeConflict = team.swarmEvents.length;
  assert.throws(
    () => verifyEvidence(team, {
      id: entry.id,
      verifiedBy: 'op2',
      verdict: 'rejected',
      note: 'stale attempt',
      expectedVersion: 0,
      now: now + 10, // same millisecond!
    }),
    (err) => {
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, 'EVIDENCE_VERSION_CONFLICT');
      assert.equal(err.expectedVersion, 0);
      assert.equal(err.currentVersion, 1);
      assert.equal(err.entry.verifyVersion, 1);
      assert.equal(err.entry.verification.status, 'verified');
      return true;
    },
  );
  assert.equal(team.evidence[0].verification.status, 'verified');
  assert.equal(team.evidence[0].verifyVersion, 1);
  assert.equal(team.swarmEvents.length, eventsBeforeConflict);
  assert.equal(eventsBeforeConflict, eventsAfterBad + 1);

  // Correct expectedVersion=1 at same millisecond succeeds: v1 -> v2 (rejected).
  const v2 = verifyEvidence(team, {
    id: entry.id,
    verifiedBy: 'op2',
    verdict: 'rejected',
    note: 'found issue',
    expectedVersion: 1,
    now: now + 10,
  });
  assert.equal(v2.verifyVersion, 2);
  assert.equal(v2.verification.status, 'rejected');
});

test('P1 #44: projects.js merges same-millisecond out-of-order responses by verifyVersion', () => {
  const { helpers, swarmEvidenceCache, swarmLatestVerification } = extractProjectsHelpers();
  const key = 'proj1:e-T-44-1';
  const sameTs = 1700004000123;

  // Server approved first (v1) then rejected (v2) at the exact same millisecond.
  const approveV1 = {
    id: 'e-T-44-1',
    verifyVersion: 1,
    verification: { status: 'verified', verifiedBy: 'op1', verifiedAt: sameTs, verificationSource: 'manual' },
  };
  const rejectV2 = {
    id: 'e-T-44-1',
    verifyVersion: 2,
    verification: { status: 'rejected', verifiedBy: 'op2', verifiedAt: sameTs, verificationSource: 'manual' },
  };

  // Out-of-order arrival: reject (v2) arrives FIRST, approve (v1) arrives SECOND.
  const afterReject = helpers.mergeEvidenceEntry({}, rejectV2);
  helpers.rememberSwarmVerification(key, afterReject.verification, afterReject.verifyVersion);
  swarmEvidenceCache.set(key, { detail: afterReject, expanded: true, loading: false, error: '' });

  const afterLateApprove = helpers.mergeEvidenceEntry(afterReject, approveV1);
  assert.equal(afterLateApprove.verifyVersion, 2);
  assert.equal(afterLateApprove.verification.status, 'rejected');

  // reconcileSwarmVerification also keeps v2 even when snapshot still carries v1.
  const staleSnapshot = {
    id: 'e-T-44-1',
    verifyVersion: 1,
    verification: { ...approveV1.verification },
  };
  const winner = helpers.reconcileSwarmVerification(key, staleSnapshot);
  assert.equal(winner.status, 'rejected');
  assert.equal(winner.verifyVersion, 2);
  assert.equal(staleSnapshot.verification.status, 'rejected');
  assert.equal(staleSnapshot.verifyVersion, 2);
  assert.equal(swarmLatestVerification.get(key).status, 'rejected');
});

test('P1 #51: queryEvidence returns dirty:false with zero evidenceUse writes on zero-hit, missing id, and readOnly queries', () => {
  const team = makeTeam();
  const now = 1700005000000;
  const entry = admitEvidence(team, {
    taskId: 'T-51',
    owner: 'workerA',
    title: 'Real evidence',
    summary: 'Contains searchable token ZEBRA',
    now,
  });

  // Zero-hit search -> dirty: false, no evidenceUse writes.
  const zeroHit = queryEvidence(team, { actor: 'supervisor', query: 'NO_SUCH_TOKEN', now: now + 1 });
  assert.equal(zeroHit.dirty, false);
  assert.equal(zeroHit.total, 0);
  assert.deepEqual(zeroHit.entries, []);
  assert.equal(team.evidenceUse.length, 0);

  // Missing id lookup -> dirty: false, no evidenceUse writes.
  const missing = queryEvidence(team, { actor: 'supervisor', id: 'e-T-51-999', now: now + 2 });
  assert.equal(missing.dirty, false);
  assert.equal(missing.total, 0);
  assert.deepEqual(missing.entries, []);
  assert.equal(team.evidenceUse.length, 0);

  // readOnly preview -> dirty: false, no evidenceUse writes.
  const roPreview = queryEvidence(team, { actor: 'supervisor', query: 'ZEBRA', readOnly: true, now: now + 3 });
  assert.equal(roPreview.dirty, false);
  assert.equal(roPreview.total, 1);
  assert.equal(roPreview.entries[0].id, entry.id);
  assert.equal(team.evidenceUse.length, 0);

  // readOnly unfold -> dirty: false, no evidenceUse or evidenceUnfolded writes.
  const roUnfold = queryEvidence(team, { actor: 'supervisor', taskId: 'T-51', id: entry.id, readOnly: true, now: now + 4 });
  assert.equal(roUnfold.dirty, false);
  assert.equal(roUnfold.total, 1);
  assert.equal(team.evidenceUse.length, 0);
  assert.deepEqual(team.evidenceUnfolded, {});

  // Normal preview hit -> dirty: true, writes evidenceUse.
  const hit = queryEvidence(team, { actor: 'supervisor', query: 'ZEBRA', now: now + 5 });
  assert.equal(hit.dirty, true);
  assert.equal(hit.total, 1);
  assert.equal(team.evidenceUse.length, 1);
});

test('P1 #43/#44: projects.js handleSwarmEvidenceVerify sends expectedVersion and refreshes on 409 conflict', () => {
  const src = loadProjectsSource();
  assert.ok(src.includes('if (expectedVersion >= 0) payload.expectedVersion = expectedVersion;'));
  assert.ok(src.includes('409 版本冲突'));
  assert.ok(src.includes('await fetchProjectSwarm(projId, { force: true });'));
  // Ensure our fake element helper keeps lint happy if extended later.
  const el = createFakeElement('button');
  assert.equal(el.tagName, 'BUTTON');
});

test('zero-hash policy: modified files contain no SHA256/createHash/crypto', () => {
  for (const rel of ['../src/team-evidence.mjs', '../src/web/assets/projects.js', './swarm-evidence-fixes.test.mjs']) {
    const content = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    if (rel === './swarm-evidence-fixes.test.mjs') continue;
    assert.doesNotMatch(content, /sha256/i);
    assert.doesNotMatch(content, /createHash/);
    assert.doesNotMatch(content, /node:crypto|from ['"]crypto['"]/);
  }
});
