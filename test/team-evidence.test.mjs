import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  admitEvidence,
  buildSwarmSummary,
  citeEvidence,
  collectWorkerInbox,
  ensureSwarmContainers,
  EVIDENCE_QUERY_RULE,
  postBroadcast,
  queryEvidence,
  recordSwarmEvent,
  verifyEvidence,
} from '../src/team-evidence.mjs';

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

test('ensureSwarmContainers initializes and normalizes containers with caps', () => {
  const bad = {
    evidence: 'nope',
    evidenceUse: null,
    inbox: { x: 1 },
    inboxCursors: [],
    swarmEvents: 42,
  };
  assert.equal(ensureSwarmContainers(bad), bad);
  assert.deepEqual(bad.evidence, []);
  assert.deepEqual(bad.evidenceUse, []);
  assert.deepEqual(bad.inbox, []);
  assert.deepEqual(bad.inboxCursors, {});
  assert.deepEqual(bad.swarmEvents, []);

  const team = makeTeam({
    evidence: Array.from({ length: 205 }, (_, i) => ({ id: `e-x-${i}` })),
    evidenceUse: Array.from({ length: 505 }, (_, i) => ({ id: i })),
    inbox: Array.from({ length: 125 }, (_, i) => ({ seq: i + 1 })),
    inboxCursors: { workerA: '7', workerB: -3, workerC: 'nan' },
    swarmEvents: Array.from({ length: 155 }, (_, i) => ({ kind: 'k', ts: i })),
  });
  ensureSwarmContainers(team);
  assert.equal(team.evidence.length, 200);
  assert.equal(team.evidence[0].id, 'e-x-5');
  assert.equal(team.evidence[199].id, 'e-x-204');
  assert.equal(team.evidenceUse.length, 500);
  assert.equal(team.inbox.length, 120);
  assert.equal(team.inbox[0].seq, 6);
  assert.equal(team.inbox[119].seq, 125);
  assert.deepEqual(team.inboxCursors, { workerA: 7, workerB: 0, workerC: 0 });
  assert.equal(team.swarmEvents.length, 150);
  assert.equal(team.swarmEvents[0].ts, 5);
});

test('admitEvidence stores provenance, unverified status, len version tag, and trims at cap', () => {
  const team = makeTeam();
  const now = 1700000000123;
  const entry = admitEvidence(team, {
    taskId: 'T-33',
    owner: 'workerA',
    title: 'Shared evidence engine',
    summary: 'Implemented evidence module',
    artifacts: ['src/team-evidence.mjs'],
    evidenceText: 'node --test passed',
    outcome: 'done',
    worktree: '/tmp/wt',
    branch: 'wt/t33',
    commitRef: 'abc1234',
    provenance: 'controller_authenticated_task_report',
    now,
  });
  assert.equal(entry.id, 'e-T-33-1');
  assert.equal(entry.taskId, 'T-33');
  assert.equal(entry.owner, 'workerA');
  assert.equal(entry.title, 'Shared evidence engine');
  assert.equal(entry.summary, 'Implemented evidence module');
  assert.equal(entry.evidenceText, 'node --test passed');
  assert.deepEqual(entry.artifacts, ['src/team-evidence.mjs']);
  assert.equal(entry.outcome, 'done');
  assert.equal(entry.worktree, '/tmp/wt');
  assert.equal(entry.branch, 'wt/t33');
  assert.equal(entry.commitRef, 'abc1234');
  assert.deepEqual(entry.snapshot, {
    outcome: 'done',
    worktree: '/tmp/wt',
    branch: 'wt/t33',
    commitRef: 'abc1234',
    capturedAt: now,
  });
  assert.deepEqual(entry.verification, {
    provenance: 'controller_authenticated_task_report',
    hasArtifact: true,
    hasEvidenceText: true,
    authorStatement: 'verbatim_attributed_unverified',
    status: 'unverified',
    verifiedBy: '',
    verifiedAt: 0,
    verifyNote: '',
  });
  assert.match(entry.versionTag, /^len:\d+:1700000000123$/);
  assert.ok(Number(entry.versionTag.split(':')[1]) > 0);
  assert.equal(entry.versionTag, `len:${Buffer.byteLength(JSON.stringify({
    taskId: entry.taskId,
    owner: entry.owner,
    title: entry.title,
    summary: entry.summary,
    evidenceText: entry.evidenceText,
    artifacts: entry.artifacts,
    ...entry.snapshot,
  }), 'utf8')}:${now}`);

  assert.equal(team.evidence.length, 1);
  assert.equal(team.evidenceUse.length, 0);
  assert.equal(team.swarmEvents.length, 1);
  assert.equal(team.swarmEvents[0].kind, 'evidence_admitted');
  assert.equal(team.swarmEvents[0].actor, 'workerA');
  assert.equal(team.swarmEvents[0].meta.evidenceId, 'e-T-33-1');
  assert.equal(team.swarmEvents[0].meta.status, 'unverified');

  const second = admitEvidence(team, { taskId: 'T-33', owner: 'workerA', title: 'Second', now: now + 1 });
  assert.equal(second.id, 'e-T-33-2');
  assert.equal(second.verification.hasArtifact, false);
  assert.equal(second.verification.hasEvidenceText, false);
  assert.equal(second.versionTag, `len:${second.versionTag.split(':')[1]}:${now + 1}`);

  const anonymous = admitEvidence(team, { owner: 'workerB', title: 'No task id', now: now + 2 });
  assert.equal(anonymous.id, 'e-rep-3');
  assert.equal(anonymous.taskId, '');

  for (let i = 3; i <= 205; i += 1) {
    admitEvidence(team, { taskId: 'T-33', owner: 'workerA', title: `Bulk ${i}`, now: now + i });
  }
  assert.equal(team.evidence.length, 200);
  assert.equal(team.evidence[team.evidence.length - 1].id, 'e-T-33-206');
  assert.equal(team.evidenceSeq, 206);
  assert.ok(!team.evidence.some((e) => e.id === 'e-T-33-1'));
});

test('queryEvidence returns 300-char previews, unfolds by id, records use, and searches newest first', () => {
  const team = makeTeam();
  const now = 1700000001000;
  const longSummary = 'A'.repeat(420);
  const fullEvidence = 'FULL-EVIDENCE-' + 'B'.repeat(500);
  const first = admitEvidence(team, {
    taskId: 'T-33',
    owner: 'WorkerAda',
    title: 'Engine Alpha',
    summary: longSummary,
    evidenceText: fullEvidence,
    artifacts: ['a.txt', 'b.txt'],
    now,
  });
  const second = admitEvidence(team, {
    taskId: 'T-34',
    owner: 'workerBob',
    title: 'Engine Beta',
    summary: 'short beta summary with KEYWORD inside',
    now: now + 1,
  });
  const third = admitEvidence(team, {
    taskId: 'T-35',
    owner: 'workerCara',
    title: 'Other Work',
    summary: 'A'.repeat(20),
    evidenceText: 'mentions Keyword in evidence text',
    now: now + 2,
  });

  // Keyword search is case-insensitive over title/summary/evidenceText/owner/taskId,
  // newest-first, and previews are bounded to <=300 code points.
  const hit = queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', query: 'keyword', now: now + 10 });
  assert.equal(hit.total, 2);
  assert.equal(hit.rule, EVIDENCE_QUERY_RULE);
  assert.deepEqual(hit.entries.map((e) => e.id), [third.id, second.id]);
  assert.equal(hit.entries[0].previewTruncated, false);
  assert.equal(hit.entries[0].unfoldHint, `fmuxctl team evidence --id ${third.id}`);
  assert.equal(hit.entries[1].preview, 'short beta summary with KEYWORD inside');
  assert.ok(hit.entries.every((e) => Array.from(e.preview).length <= 300));
  assert.ok(!('summary' in hit.entries[1]));
  assert.ok(!('evidenceText' in hit.entries[1]));
  assert.ok(!('artifacts' in hit.entries[1]));
  assert.equal(team.evidenceUse.filter((u) => u.action === 'preview').length, 2);
  assert.ok(team.evidenceUse.every((u) => u.actor === 'supervisor' && u.taskId === 'T-33'));

  const byOwner = queryEvidence(team, { actor: 'supervisor', query: 'workerada', now: now + 11 });
  assert.deepEqual(byOwner.entries.map((e) => e.id), [first.id]);
  assert.equal(byOwner.entries[0].previewTruncated, true);
  assert.ok(Array.from(byOwner.entries[0].preview).length <= 300);
  assert.ok(byOwner.entries[0].preview.endsWith('…'));

  const byTask = queryEvidence(team, { query: 't-34', now: now + 12 });
  assert.deepEqual(byTask.entries.map((e) => e.id), [second.id]);

  const limited = queryEvidence(team, { query: 'a', limit: 1, now: now + 13 });
  assert.equal(limited.entries.length, 1);
  assert.ok(limited.total >= 2);
  assert.equal(limited.entries[0].id, third.id);

  const clampedLow = queryEvidence(team, { query: 'a', limit: 0, now: now + 14 });
  assert.equal(clampedLow.entries.length, 1);

  // Unfold by id returns the complete entry and records an unfold in evidenceUse.
  const unfolded = queryEvidence(team, { actor: 'reviewer1', taskId: 'T-33', id: first.id, now: now + 20 });
  assert.equal(unfolded.total, 1);
  assert.equal(unfolded.entries.length, 1);
  assert.equal(unfolded.entries[0].id, first.id);
  assert.equal(unfolded.entries[0].summary, longSummary);
  assert.equal(unfolded.entries[0].evidenceText, fullEvidence);
  assert.deepEqual(unfolded.entries[0].artifacts, ['a.txt', 'b.txt']);
  assert.equal(unfolded.entries[0].verification.status, 'unverified');
  assert.equal(unfolded.entries[0].snapshot.branch, '');
  const unfoldUse = team.evidenceUse.filter((u) => u.action === 'unfold');
  assert.equal(unfoldUse.length, 1);
  assert.deepEqual(unfoldUse[0], {
    actor: 'reviewer1',
    taskId: 'T-33',
    evidenceId: first.id,
    action: 'unfold',
    ts: now + 20,
  });

  const missing = queryEvidence(team, { actor: 'reviewer1', id: 'e-missing-1', now: now + 21 });
  assert.deepEqual(missing.entries, []);
  assert.equal(missing.total, 0);
  assert.equal(missing.rule, EVIDENCE_QUERY_RULE);

  // Limit is clamped to the documented upper bound of 16.
  const many = makeTeam();
  for (let i = 0; i < 20; i += 1) {
    admitEvidence(many, { taskId: 'T-99', owner: 'w', title: `item ${i}`, now: now + 100 + i });
  }
  const maxed = queryEvidence(many, { query: 'item', limit: 100, actor: 'sup', now: now + 200 });
  assert.equal(maxed.entries.length, 16);
  assert.equal(maxed.total, 20);
  assert.equal(maxed.entries[0].title, 'item 19');
});

test('citeEvidence enforces unfold-before-cite and rejects duplicates, overflow, and unknown ids', () => {
  const team = makeTeam();
  const now = 1700000002000;
  const ids = [];
  for (let i = 0; i < 10; i += 1) {
    ids.push(admitEvidence(team, { taskId: 'T-33', owner: 'w', title: `ev ${i}`, now: now + i }).id);
  }

  // Not unfolded yet.
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: [ids[0]], now: now + 10 }),
    /Unfold evidence before citing: e-T-33-1/,
  );

  // An unfold by another actor or in another task does not satisfy the gate.
  queryEvidence(team, { actor: 'someoneElse', taskId: 'T-33', id: ids[0], now: now + 11 });
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-99', id: ids[0], now: now + 12 });
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: [ids[0]], now: now + 13 }),
    /Unfold evidence before citing: e-T-33-1/,
  );

  // Reject duplicate, too many, unknown, and empty inputs.
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', id: ids[0], now: now + 14 });
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: [ids[0], ids[0]], now: now + 15 }),
    /Duplicate evidence id: e-T-33-1/,
  );
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: ids.slice(0, 9), now: now + 16 }),
    /Too many evidence ids: max 8/,
  );
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: ['e-unknown-9'], now: now + 17 }),
    /Unknown evidence id: e-unknown-9/,
  );
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: [], now: now + 18 }),
    /At least one evidence id is required/,
  );

  // Failed citations did not leave cited records behind.
  assert.equal(team.evidenceUse.filter((u) => u.action === 'cited').length, 0);

  // Unfold then cite succeeds and records each citation with scope metadata.
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', id: ids[1], now: now + 19 });
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', id: ids[2], now: now + 20 });
  const result = citeEvidence(team, {
    actor: 'supervisor',
    taskId: 'T-33',
    ids: [ids[0], ids[1], ids[2]],
    now: now + 21,
  });
  assert.deepEqual(result.citedIds, [ids[0], ids[1], ids[2]]);
  const cited = team.evidenceUse.filter((u) => u.action === 'cited');
  assert.equal(cited.length, 3);
  assert.ok(cited.every((u) => u.actor === 'supervisor' && u.taskId === 'T-33' && u.ts === now + 21));

  // Citing under a different taskId requires an unfold in that task scope.
  assert.throws(
    () => citeEvidence(team, { actor: 'supervisor', taskId: 'T-77', ids: [ids[0]], now: now + 22 }),
    /Unfold evidence before citing: e-T-33-1/,
  );

  // Global (no taskId) cite accepts any prior unfold by that actor.
  const globalCite = citeEvidence(team, { actor: 'supervisor', ids: [ids[0]], now: now + 23 });
  assert.deepEqual(globalCite.citedIds, [ids[0]]);
  assert.equal(team.evidenceUse.filter((u) => u.action === 'cited').length, 4);

  // Actor is required.
  assert.throws(
    () => citeEvidence(team, { actor: '', ids: [ids[0]], now: now + 24 }),
    /actor is required/,
  );
});

test('verifyEvidence transitions verified/rejected and rejects invalid input', () => {
  const team = makeTeam();
  const now = 1700000003000;
  const entry = admitEvidence(team, { taskId: 'T-33', owner: 'workerA', title: 'Verify me', provenance: 'controller_authenticated_task_report', now });
  assert.throws(
    () => verifyEvidence(team, { id: 'e-T-33-999', verdict: 'verified', now: now + 1 }),
    /Unknown evidence id: e-T-33-999/,
  );
  assert.throws(
    () => verifyEvidence(team, { id: entry.id, verdict: 'maybe', now: now + 2 }),
    /Invalid verdict: maybe/,
  );

  const verified = verifyEvidence(team, {
    id: entry.id,
    verifiedBy: 'supervisor',
    verdict: 'verified',
    note: 'tests pass and artifact exists',
    now: now + 3,
  });
  assert.equal(verified.verification.status, 'verified');
  assert.equal(verified.verification.verifiedBy, 'supervisor');
  assert.equal(verified.verification.verifiedAt, now + 3);
  assert.equal(verified.verification.verifyNote, 'tests pass and artifact exists');
  assert.equal(verified.verification.provenance, 'controller_authenticated_task_report');
  const verifiedEvent = team.swarmEvents[team.swarmEvents.length - 1];
  assert.equal(verifiedEvent.kind, 'evidence_verified');
  assert.equal(verifiedEvent.meta.evidenceId, entry.id);
  assert.equal(verifiedEvent.meta.verdict, 'verified');
  assert.equal(verifiedEvent.actor, 'supervisor');

  const rejected = verifyEvidence(team, {
    id: entry.id,
    verifiedBy: 'reviewer1',
    verdict: 'rejected',
    note: 'claim does not match artifacts',
    now: now + 4,
  });
  assert.equal(rejected.verification.status, 'rejected');
  assert.equal(rejected.verification.verifiedBy, 'reviewer1');
  assert.equal(rejected.verification.verifiedAt, now + 4);
  assert.equal(rejected.verification.verifyNote, 'claim does not match artifacts');
  assert.equal(team.swarmEvents[team.swarmEvents.length - 1].kind, 'evidence_verified');
  assert.equal(team.swarmEvents[team.swarmEvents.length - 1].meta.verdict, 'rejected');
  assert.equal(team.evidence[0].verification.status, 'rejected');
});

test('postBroadcast and collectWorkerInbox deliver broadcasts/targets without self-echo and advance cursors', () => {
  const team = makeTeam();
  const now = 1700000004000;
  assert.throws(() => postBroadcast(team, { text: '   ', now }), /Broadcast text is required/);
  assert.throws(() => postBroadcast(team, { text: '', now }), /Broadcast text is required/);

  const longText = 'Z'.repeat(900);
  const first = postBroadcast(team, { from: 'supervisor', text: 'hello all', now: now + 1 });
  assert.equal(first.seq, 1);
  assert.equal(first.kind, 'note');
  assert.equal(first.target, '');
  const second = postBroadcast(team, {
    from: 'supervisor',
    text: 'targeted to worker A',
    target: 'WORKERA',
    kind: 'tip',
    refId: 'T-33',
    now: now + 2,
  });
  assert.equal(second.seq, 2);
  const third = postBroadcast(team, { from: 'supervisor', text: 'targeted to worker B', target: 'workerB', now: now + 3 });
  assert.equal(third.seq, 3);
  const fourth = postBroadcast(team, { from: 'WorkerA', text: 'self echo from workerA', now: now + 4 });
  assert.equal(fourth.seq, 4);
  const fifth = postBroadcast(team, { from: 'supervisor', text: longText, now: now + 5 });
  assert.equal(fifth.seq, 5);
  assert.equal(Array.from(fifth.text).length, 600);
  assert.ok(fifth.text.endsWith('…'));
  assert.equal(team.inbox.length, 5);
  assert.equal(team.swarmEvents.filter((e) => e.kind === 'broadcast').length, 5);
  assert.equal(team.swarmEvents[team.swarmEvents.length - 1].meta.seq, 5);

  // workerA sees broadcast #1, targeted #2 (case-insensitive), not #3 (other target),
  // not #4 (self echo), and #5 (broadcast) when limit allows.
  const inboxA = collectWorkerInbox(team, { workerName: 'workerA', limit: 8, now: now + 10 });
  assert.deepEqual(inboxA.items.map((item) => item.seq), [1, 2, 5]);
  assert.equal(inboxA.lastSeq, 5);
  assert.equal(team.inboxCursors.workerA, 5);
  assert.ok(inboxA.formattedText.startsWith('[TEAM INBOX | 3 条队友实时动态]\n'));
  assert.match(inboxA.formattedText, /- \[note\] @supervisor: hello all/);
  assert.match(inboxA.formattedText, /- \[tip\] @supervisor → @WORKERA: targeted to worker A/);
  assert.ok(!inboxA.formattedText.includes('targeted to worker B'));
  assert.ok(!inboxA.formattedText.includes('self echo from workerA'));
  assert.ok(inboxA.formattedText.includes('…'));

  // Cursor prevents duplicate delivery.
  const inboxA2 = collectWorkerInbox(team, { workerName: 'workerA', now: now + 11 });
  assert.deepEqual(inboxA2.items, []);
  assert.equal(inboxA2.formattedText, '');
  assert.equal(inboxA2.lastSeq, 5);

  // New broadcast after cursor is delivered once.
  const sixth = postBroadcast(team, { from: 'supervisor', text: 'after cursor', now: now + 12 });
  assert.equal(sixth.seq, 6);
  const inboxA3 = collectWorkerInbox(team, { workerName: 'workerA', now: now + 13 });
  assert.deepEqual(inboxA3.items.map((item) => item.seq), [6]);
  assert.equal(team.inboxCursors.workerA, 6);

  // workerB gets broadcast #1, targeted #3, #4 from workerA (broadcast, not self), and later ones.
  const inboxB = collectWorkerInbox(team, { workerName: 'workerB', limit: 3, now: now + 14 });
  assert.deepEqual(inboxB.items.map((item) => item.seq), [1, 3, 4]);
  assert.equal(inboxB.lastSeq, 4);
  assert.equal(team.inboxCursors.workerB, 4);
  // Remaining unread for workerB start at seq 5 because cursor only advanced to 4.
  const inboxB2 = collectWorkerInbox(team, { workerName: 'workerB', limit: 10, now: now + 15 });
  assert.deepEqual(inboxB2.items.map((item) => item.seq), [5, 6]);
  assert.equal(team.inboxCursors.workerB, 6);

  // workerC sees only broadcast items (#1, #4), skipping targeted #2 and #3.
  // advanceCursor=false re-delivers the same unread items.
  const inboxC1 = collectWorkerInbox(team, { workerName: 'workerC', limit: 2, advanceCursor: false, now: now + 16 });
  assert.deepEqual(inboxC1.items.map((item) => item.seq), [1, 4]);
  assert.equal(inboxC1.lastSeq, 4);
  assert.equal(team.inboxCursors.workerC, undefined);
  const inboxC2 = collectWorkerInbox(team, { workerName: 'workerC', limit: 2, advanceCursor: false, now: now + 17 });
  assert.deepEqual(inboxC2.items.map((item) => item.seq), [1, 4]);

  // limit clamps low to 1 and high to inbox cap; cursor advances to last returned.
  const inboxD = collectWorkerInbox(team, { workerName: 'workerD', limit: 0, now: now + 18 });
  assert.deepEqual(inboxD.items.map((item) => item.seq), [1]);
  assert.equal(inboxD.lastSeq, 1);

  // Inbox keeps only the newest 120 broadcasts while seq keeps increasing.
  for (let i = 0; i < 130; i += 1) {
    postBroadcast(team, { from: 'supervisor', text: `bulk ${i}`, now: now + 100 + i });
  }
  assert.equal(team.inbox.length, 120);
  assert.equal(team.inbox[0].seq, 17);
  assert.equal(team.inbox[119].seq, 136);
  const next = postBroadcast(team, { from: 'supervisor', text: 'after trim', now: now + 300 });
  assert.equal(next.seq, 137);
  assert.equal(team.inbox.length, 120);
  assert.equal(team.inbox[119].seq, 137);
});

test('recordSwarmEvent and buildSwarmSummary aggregate evidence, inbox, worktrees, roles, and timeline', () => {
  let clock = 1700000005000;
  const tick = () => {
    clock += 1;
    return clock;
  };
  const team = makeTeam({
    supervisorId: 'sid-sup',
    members: {
      'sid-sup': {
        id: 'sid-sup',
        name: 'lead',
        role: 'Supervisor',
        spawnedBy: 'user',
      },
      'sid-w1': {
        id: 'sid-w1',
        name: 'workerA',
        role: 'Worker',
        spawnedBy: 'supervisor',
        worktree: 'wt/t33',
        worktreePath: '/tmp/wt-t33',
        activeTaskId: 'T-1',
        lastAssignedTaskId: 'T-1',
      },
      'sid-w2': {
        id: 'sid-w2',
        name: 'workerB',
        role: 'Worker',
        spawnedBy: 'supervisor',
        retired: true,
        worktree: 'wt/t34',
        worktreePath: '/tmp/wt-t34',
      },
      'sid-r1': {
        id: 'sid-r1',
        name: 'rev1',
        role: 'Reviewer (c-01)',
        isReviewer: true,
        spawnedBy: 'supervisor',
      },
    },
    tasks: [
      { id: 'T-1', status: 'in_progress', assigneeId: 'sid-w1', assigneeName: 'workerA', title: 'Active task' },
      { id: 'T-2', status: 'done', assigneeId: 'sid-w1', assigneeName: 'workerA', title: 'Done task' },
      { id: 'T-3', status: 'todo', title: 'Open todo' },
      { id: 'T-4', status: 'cancelled', title: 'Cancelled task' },
      {
        id: 'T-5',
        status: 'review',
        assigneeName: 'ghost',
        title: 'Ghost worktree task',
        worktree: 'wt/ghost',
        worktreePath: '/tmp/wt-ghost',
      },
    ],
  });

  // 13 evidence entries so recent is capped to 12.
  const ids = [];
  for (let i = 1; i <= 13; i += 1) {
    ids.push(admitEvidence(team, {
      taskId: 'T-33',
      owner: i === 13 ? 'ghost' : 'workerA',
      title: i === 13 ? 'latest evidence' : `evidence ${i}`,
      summary: i === 13 ? 'S'.repeat(350) : `summary ${i}`,
      evidenceText: `evidence text ${i}`,
      artifacts: [`artifact-${i}.txt`],
      now: tick(),
    }).id);
  }
  verifyEvidence(team, { id: ids[0], verdict: 'verified', verifiedBy: 'supervisor', note: 'ok', now: tick() });
  verifyEvidence(team, { id: ids[1], verdict: 'rejected', verifiedBy: 'reviewer1', note: 'bad', now: tick() });
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', id: ids[11], now: tick() });
  queryEvidence(team, { actor: 'supervisor', taskId: 'T-33', id: ids[12], now: tick() });
  citeEvidence(team, { actor: 'supervisor', taskId: 'T-33', ids: [ids[11], ids[12]], now: tick() });

  for (let i = 1; i <= 17; i += 1) {
    postBroadcast(team, { from: 'supervisor', text: `news ${i}`, kind: i % 2 ? 'note' : 'alert', now: tick() });
  }

  const modelSwitchSnapshot = { model: 'deepseek-flash', from: 'claude', ts: 12345 };
  const summary = buildSwarmSummary(team, {
    liveSessions: [{ id: 'sid-w1', name: 'workerA', status: 'working' }],
    modelSwitchSnapshot,
  });

  assert.equal(summary.evidence.total, 13);
  assert.equal(summary.evidence.verified, 1);
  assert.equal(summary.evidence.rejected, 1);
  assert.equal(summary.evidence.unverified, 11);
  assert.equal(summary.evidence.citations, 2);
  assert.equal(summary.evidence.recent.length, 12);
  assert.equal(summary.evidence.recent[0].id, ids[12]);
  assert.equal(summary.evidence.recent[0].owner, 'ghost');
  assert.equal(summary.evidence.recent[0].title, 'latest evidence');
  assert.ok(Array.from(summary.evidence.recent[0].preview).length <= 300);
  assert.equal(summary.evidence.recent[1].id, ids[11]);
  assert.equal(summary.evidence.recent[1].taskId, 'T-33');
  assert.equal(summary.evidence.recent[11].id, ids[1]);
  assert.deepEqual(Object.keys(summary.evidence.recent[0]).sort(), [
    'id', 'owner', 'preview', 'taskId', 'title', 'ts', 'verification',
  ]);
  assert.equal(summary.evidence.recent[11].verification.status, 'rejected');

  assert.equal(summary.inbox.total, 17);
  assert.equal(summary.inbox.recent.length, 15);
  assert.equal(summary.inbox.recent[0].seq, 17);
  assert.equal(summary.inbox.recent[0].text, 'news 17');
  assert.equal(summary.inbox.recent[14].seq, 3);

  assert.equal(summary.worktrees.length, 3);
  const rowA = summary.worktrees.find((row) => row.sid === 'sid-w1');
  assert.deepEqual(rowA, {
    member: 'workerA',
    sid: 'sid-w1',
    role: 'Worker',
    branch: 'wt/t33',
    worktree: '/tmp/wt-t33',
    status: 'working',
    activeTaskId: 'T-1',
    spawnedBy: 'supervisor',
  });
  const rowB = summary.worktrees.find((row) => row.sid === 'sid-w2');
  assert.equal(rowB.member, 'workerB');
  assert.equal(rowB.branch, 'wt/t34');
  assert.equal(rowB.worktree, '/tmp/wt-t34');
  assert.equal(rowB.status, 'retired');
  assert.equal(rowB.activeTaskId, '');
  assert.equal(rowB.spawnedBy, 'supervisor');
  const ghostRow = summary.worktrees.find((row) => row.member === 'ghost');
  assert.deepEqual(ghostRow, {
    member: 'ghost',
    sid: '',
    role: 'Worker',
    branch: 'wt/ghost',
    worktree: '/tmp/wt-ghost',
    status: 'review',
    activeTaskId: 'T-5',
    spawnedBy: '',
  });

  assert.deepEqual(summary.roleStats, {
    supervisorCount: 1,
    workerCount: 2,
    reviewerCount: 1,
    activeWorkers: 1,
    doneTasks: 1,
    openTasks: 3,
  });
  assert.deepEqual(summary.modelSwitch, modelSwitchSnapshot);

  assert.ok(summary.timeline.length <= 30);
  assert.equal(summary.timeline[0].kind, 'broadcast');
  assert.equal(summary.timeline[0].meta.seq, 17);
  assert.equal(summary.timeline[summary.timeline.length - 1].kind, 'evidence_admitted');
  for (let i = 1; i < summary.timeline.length; i += 1) {
    assert.ok(summary.timeline[i - 1].ts >= summary.timeline[i].ts);
  }

  // Without liveSessions every worker is offline; modelSwitch defaults to null.
  const minimal = buildSwarmSummary(team);
  assert.equal(minimal.modelSwitch, null);
  assert.equal(minimal.roleStats.activeWorkers, 0);
  assert.equal(minimal.worktrees.find((row) => row.sid === 'sid-w1').status, 'active');

  // recordSwarmEvent caps at 150 and requires a kind.
  assert.throws(() => recordSwarmEvent(team, { kind: '', now: tick() }), /Swarm event kind is required/);
  const capTeam = makeTeam();
  for (let i = 0; i < 160; i += 1) {
    recordSwarmEvent(capTeam, {
      kind: 'pulse',
      actor: `a${i}`,
      summary: `event ${i}`,
      meta: { i },
      now: 1700000010000 + i,
    });
  }
  assert.equal(capTeam.swarmEvents.length, 150);
  assert.equal(capTeam.swarmEvents[0].meta.i, 10);
  assert.equal(capTeam.swarmEvents[149].meta.i, 159);
  const capSummary = buildSwarmSummary(capTeam);
  assert.equal(capSummary.timeline.length, 30);
  assert.equal(capSummary.timeline[0].meta.i, 159);
  assert.equal(capSummary.timeline[29].meta.i, 130);
});

test('evidenceSeq is persistent monotonic and never reuses IDs after cap eviction or reload', () => {
  const team = makeTeam();
  let last = null;
  for (let i = 1; i <= 205; i += 1) {
    last = admitEvidence(team, { taskId: 'T-77', owner: 'w', title: `ev ${i}`, now: 1700000100000 + i });
  }
  assert.equal(last.id, 'e-T-77-205');
  assert.equal(team.evidence.length, 200);
  assert.equal(team.evidenceSeq, 205);
  assert.ok(!team.evidence.some((e) => e.id === 'e-T-77-1'));

  const afterCap = admitEvidence(team, { taskId: 'T-77', owner: 'w', title: 'after cap', now: 1700000200000 });
  assert.equal(afterCap.id, 'e-T-77-206', 'evicted IDs must never be reused');
  assert.equal(afterCap.seq, 206);
  assert.equal(team.evidenceSeq, 206);

  // Reloading legacy state without an explicit counter derives the max from surviving entries.
  const reloaded = JSON.parse(JSON.stringify(team));
  delete reloaded.evidenceSeq;
  ensureSwarmContainers(reloaded);
  assert.ok(reloaded.evidenceSeq >= 206);
  const afterReload = admitEvidence(reloaded, { taskId: 'T-77', owner: 'w', title: 'after reload', now: 1700000300000 });
  assert.equal(afterReload.id, 'e-T-77-207');

  // Explicit persisted counter survives even when all evidence rows are evicted manually.
  const emptyButCounter = makeTeam({ evidence: [], evidenceSeq: 999 });
  ensureSwarmContainers(emptyButCounter);
  assert.equal(admitEvidence(emptyButCounter, { taskId: 'T-77', owner: 'w', title: 'n' }).id, 'e-T-77-1000');
});

test('admitEvidence provenance defaults to manual_api_submission and only accepts known provenance values', () => {
  const team = makeTeam();
  const manual = admitEvidence(team, { taskId: 'T-40', owner: 'user', title: 'manual' });
  assert.equal(manual.verification.provenance, 'manual_api_submission');
  const spoof = admitEvidence(team, { taskId: 'T-40', owner: 'user', title: 'spoof', provenance: 'something_fake' });
  assert.equal(spoof.verification.provenance, 'manual_api_submission');
  const internal = admitEvidence(team, {
    taskId: 'T-40',
    owner: 'workerA',
    title: 'authenticated report',
    provenance: 'controller_authenticated_task_report',
  });
  assert.equal(internal.verification.provenance, 'controller_authenticated_task_report');
  assert.throws(
    () => verifyEvidence(team, { id: manual.id, verifiedBy: 'supervisor' }),
    /Invalid verdict/,
  );
});

test('buildSwarmSummary counts only live workers and never shows completed tasks as activeTaskId', () => {
  const team = makeTeam({
    supervisorId: 'sup',
    members: {
      sup: { id: 'sup', name: 'lead', role: 'Supervisor' },
      w1: {
        id: 'w1',
        name: 'workerDone',
        role: 'Worker',
        worktree: 'wt/done',
        worktreePath: '/tmp/wt-done',
        activeTaskId: 'T-DONE',
        lastAssignedTaskId: 'T-DONE',
      },
      w2: {
        id: 'w2',
        name: 'workerOpen',
        role: 'Worker',
        worktree: 'wt/open',
        worktreePath: '/tmp/wt-open',
        activeTaskId: 'T-DONE',
        lastAssignedTaskId: 'T-DONE',
      },
    },
    tasks: [
      {
        id: 'T-DONE',
        status: 'done',
        assigneeId: 'w1',
        assigneeName: 'workerDone',
        worktree: 'wt/done',
        worktreePath: '/tmp/wt-done',
      },
      {
        id: 'T-OPEN',
        status: 'in_progress',
        assigneeId: 'w2',
        assigneeName: 'workerOpen',
        worktree: 'wt/open',
        worktreePath: '/tmp/wt-open',
      },
    ],
  });

  const offline = buildSwarmSummary(team, { liveSessions: [] });
  assert.equal(offline.roleStats.activeWorkers, 0, 'all offline -> activeWorkers must be 0');
  const rowDone = offline.worktrees.find((row) => row.sid === 'w1');
  assert.equal(rowDone.activeTaskId, '', 'completed task must not be reported as active');
  const rowOpen = offline.worktrees.find((row) => row.sid === 'w2');
  assert.equal(rowOpen.activeTaskId, 'T-OPEN');

  const online = buildSwarmSummary(team, {
    liveSessions: [
      { id: 'sup', name: 'lead' },
      { id: 'w1', name: 'workerDone' },
    ],
  });
  assert.equal(online.roleStats.activeWorkers, 1, 'supervisor must not be counted as an active worker');
});

test('source module contains no content-hash primitives (zero-hash policy)', () => {
  const source = fs.readFileSync(new URL('../src/team-evidence.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /sha256/i);
  assert.doesNotMatch(source, /createHash/);
  assert.doesNotMatch(source, /node:crypto|from ['"]crypto['"]/);
  assert.ok(source.includes('versionTag'));
});
