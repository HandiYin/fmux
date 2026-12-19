import { oneLine } from './util.mjs';

// Caps for persisted swarm containers. All trimming keeps the newest records.
const EVIDENCE_CAP = 200;
const EVIDENCE_USE_CAP = 500;
const INBOX_CAP = 120;
const SWARM_EVENTS_CAP = 150;

const BROADCAST_TEXT_MAX = 600;
const PREVIEW_MAX = 300;
const EVIDENCE_DEFAULT_LIMIT = 8;
const EVIDENCE_LIMIT_MAX = 16;
const CITE_MAX = 8;
const SUMMARY_RECENT_EVIDENCE = 12;
const SUMMARY_RECENT_INBOX = 15;
const SUMMARY_TIMELINE = 30;

export const EVIDENCE_QUERY_RULE =
  '预览可能省略限定条件；引用某条证据前必须先展开全文；未核验的作者声明不等同于已证实事实。';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireTeam(team) {
  if (!isObject(team)) throw new TypeError('team object is required');
}

function cleanId(value) {
  return String(value ?? '').trim();
}

function normalizeNow(now) {
  const n = Number(now);
  return Number.isFinite(n) ? n : Date.now();
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function boundChars(value, max) {
  const cps = Array.from(String(value ?? ''));
  if (cps.length <= max) return cps.join('');
  if (max <= 1) return cps.slice(0, Math.max(0, max)).join('');
  return cps.slice(0, max - 1).join('') + '…';
}

function makePreview(value, max = PREVIEW_MAX) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (Array.from(flat).length <= max) return { preview: flat, previewTruncated: false };
  return { preview: oneLine(flat, max - 1), previewTruncated: true };
}

function normalizeArtifacts(artifacts) {
  if (Array.isArray(artifacts)) {
    return artifacts.map((x) => cleanId(x)).filter(Boolean);
  }
  const single = cleanId(artifacts);
  return single ? [single] : [];
}

function normalizeArrayField(team, key, cap) {
  const raw = Array.isArray(team[key]) ? team[key].filter((x) => isObject(x)) : [];
  team[key] = raw.length > cap ? raw.slice(-cap) : raw;
}

export function ensureSwarmContainers(team) {
  if (!isObject(team)) return team;
  normalizeArrayField(team, 'evidence', EVIDENCE_CAP);
  normalizeArrayField(team, 'evidenceUse', EVIDENCE_USE_CAP);
  normalizeArrayField(team, 'inbox', INBOX_CAP);
  normalizeArrayField(team, 'swarmEvents', SWARM_EVENTS_CAP);
  const cursors = {};
  if (isObject(team.inboxCursors)) {
    for (const [key, value] of Object.entries(team.inboxCursors)) {
      const n = Number(value);
      cursors[key] = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    }
  }
  team.inboxCursors = cursors;
  let maxSeq = 0;
  for (const entry of team.evidence) {
    const explicit = Number(entry?.seq);
    if (Number.isFinite(explicit) && explicit > maxSeq) maxSeq = Math.floor(explicit);
    const m = /-(\d+)$/.exec(String(entry?.id || ''));
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  const currentSeq = Number(team.evidenceSeq);
  const baseSeq = Number.isFinite(currentSeq) && currentSeq >= 0 ? Math.floor(currentSeq) : 0;
  team.evidenceSeq = Math.max(baseSeq, maxSeq);
  return team;
}

function cloneVerification(verification) {
  return isObject(verification) ? { ...verification } : {};
}

function cloneEvidenceEntry(entry) {
  return {
    ...entry,
    artifacts: Array.isArray(entry.artifacts) ? [...entry.artifacts] : [],
    verification: cloneVerification(entry.verification),
    snapshot: isObject(entry.snapshot) ? { ...entry.snapshot } : {},
  };
}

function nextEvidenceSeq(team) {
  const current = Number(team.evidenceSeq);
  const next = (Number.isFinite(current) && current >= 0 ? Math.floor(current) : 0) + 1;
  team.evidenceSeq = next;
  return next;
}

function evidencePreviewSource(entry) {
  return String(entry?.summary || entry?.title || entry?.evidenceText || '');
}

function pushEvidenceUse(team, record) {
  team.evidenceUse.push(record);
  if (team.evidenceUse.length > EVIDENCE_USE_CAP) {
    team.evidenceUse.splice(0, team.evidenceUse.length - EVIDENCE_USE_CAP);
  }
}

function nextBroadcastSeq(team) {
  let max = 0;
  for (const item of team.inbox) {
    const n = Number(item?.seq);
    if (Number.isFinite(n) && n > max) max = n;
  }
  for (const event of team.swarmEvents) {
    if (event?.kind === 'broadcast') {
      const n = Number(event?.meta?.seq);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  for (const value of Object.values(team.inboxCursors || {})) {
    const n = Number(value);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return Math.floor(max) + 1;
}

function formatInboxLine(item) {
  const kind = cleanId(item.kind) || 'note';
  const from = cleanId(item.from) || 'unknown';
  const target = cleanId(item.target);
  const text = oneLine(item.text, 180);
  return `- [${kind}] @${from}${target ? ` → @${target}` : ''}: ${text}`;
}

export function recordSwarmEvent(team, { kind = '', actor = '', summary = '', meta = {}, now = Date.now() } = {}) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const cleanKind = cleanId(kind);
  if (!cleanKind) throw new Error('Swarm event kind is required');
  const event = {
    kind: cleanKind,
    actor: cleanId(actor),
    summary: String(summary ?? ''),
    meta: isObject(meta) ? { ...meta } : {},
    ts: normalizeNow(now),
  };
  team.swarmEvents.push(event);
  if (team.swarmEvents.length > SWARM_EVENTS_CAP) {
    team.swarmEvents.splice(0, team.swarmEvents.length - SWARM_EVENTS_CAP);
  }
  return { ...event, meta: { ...event.meta } };
}

export function admitEvidence(
  team,
  {
    taskId = '',
    owner = '',
    title = '',
    summary = '',
    artifacts = [],
    evidenceText = '',
    outcome = 'done',
    worktree = '',
    branch = '',
    commitRef = '',
    provenance = 'manual_api_submission',
    now = Date.now(),
  } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const ts = normalizeNow(now);
  const cleanTask = cleanId(taskId);
  const cleanOwner = cleanId(owner);
  const cleanTitle = String(title ?? '').trim();
  const cleanSummary = String(summary ?? '');
  const cleanEvidenceText = String(evidenceText ?? '');
  const artifactList = normalizeArtifacts(artifacts);
  const snapshot = {
    outcome: cleanId(outcome) || 'done',
    worktree: cleanId(worktree),
    branch: cleanId(branch),
    commitRef: cleanId(commitRef),
    capturedAt: ts,
  };
  const versionRaw = JSON.stringify({
    taskId: cleanTask,
    owner: cleanOwner,
    title: cleanTitle,
    summary: cleanSummary,
    evidenceText: cleanEvidenceText,
    artifacts: artifactList,
    ...snapshot,
  });
  const rawLen = Buffer.byteLength(versionRaw, 'utf8');
  const taskPart = cleanTask || 'rep';
  const seq = nextEvidenceSeq(team);
  const id = `e-${taskPart}-${seq}`;
  const cleanProvenance = provenance === 'controller_authenticated_task_report'
    ? 'controller_authenticated_task_report'
    : 'manual_api_submission';
  const entry = {
    id,
    seq,
    taskId: cleanTask,
    owner: cleanOwner,
    title: cleanTitle,
    summary: cleanSummary,
    evidenceText: cleanEvidenceText,
    artifacts: artifactList,
    outcome: snapshot.outcome,
    worktree: snapshot.worktree,
    branch: snapshot.branch,
    commitRef: snapshot.commitRef,
    snapshot,
    verification: {
      provenance: cleanProvenance,
      hasArtifact: artifactList.length > 0,
      hasEvidenceText: cleanEvidenceText.trim().length > 0,
      authorStatement: 'verbatim_attributed_unverified',
      status: 'unverified',
      verifiedBy: '',
      verifiedAt: 0,
      verifyNote: '',
    },
    versionTag: `len:${rawLen}:${ts}`,
    ts,
  };
  team.evidence.push(entry);
  if (team.evidence.length > EVIDENCE_CAP) {
    team.evidence.splice(0, team.evidence.length - EVIDENCE_CAP);
  }
  recordSwarmEvent(team, {
    kind: 'evidence_admitted',
    actor: cleanOwner,
    summary: `Evidence ${id} admitted by @${cleanOwner || 'unknown'}${cleanTitle ? `: ${cleanTitle}` : ''}`,
    meta: { evidenceId: id, taskId: cleanTask, versionTag: entry.versionTag, status: 'unverified' },
    now: ts,
  });
  return cloneEvidenceEntry(entry);
}

export function queryEvidence(
  team,
  { actor = 'supervisor', taskId = '', query = '', id = '', limit = EVIDENCE_DEFAULT_LIMIT, now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const ts = normalizeNow(now);
  const cleanActor = cleanId(actor) || 'supervisor';
  const cleanTask = cleanId(taskId);
  const cleanIdValue = cleanId(id);

  if (cleanIdValue) {
    const entry = team.evidence.find((e) => e && String(e.id) === cleanIdValue);
    if (!entry) return { entries: [], total: 0, rule: EVIDENCE_QUERY_RULE };
    pushEvidenceUse(team, {
      actor: cleanActor,
      taskId: cleanTask,
      evidenceId: cleanIdValue,
      action: 'unfold',
      ts,
    });
    return { entries: [cloneEvidenceEntry(entry)], total: 1, rule: EVIDENCE_QUERY_RULE };
  }

  const q = String(query ?? '').trim().toLowerCase();
  const lim = clampInt(limit, 1, EVIDENCE_LIMIT_MAX, EVIDENCE_DEFAULT_LIMIT);
  const matched = [];
  for (let i = team.evidence.length - 1; i >= 0; i -= 1) {
    const entry = team.evidence[i];
    if (!entry) continue;
    if (q) {
      const fields = [entry.title, entry.summary, entry.evidenceText, entry.owner, entry.taskId];
      const hit = fields.some((field) => String(field ?? '').toLowerCase().includes(q));
      if (!hit) continue;
    }
    matched.push(entry);
  }
  const entries = matched.slice(0, lim).map((entry) => {
    pushEvidenceUse(team, {
      actor: cleanActor,
      taskId: cleanTask,
      evidenceId: entry.id,
      action: 'preview',
      ts,
    });
    const { preview, previewTruncated } = makePreview(evidencePreviewSource(entry), PREVIEW_MAX);
    return {
      id: entry.id,
      taskId: entry.taskId || '',
      owner: entry.owner || '',
      title: entry.title || '',
      preview,
      previewTruncated,
      unfoldHint: `fmuxctl team evidence --id ${entry.id}`,
      verification: cloneVerification(entry.verification),
      versionTag: entry.versionTag || '',
      ts: Number(entry.ts || 0),
    };
  });
  return { entries, total: matched.length, rule: EVIDENCE_QUERY_RULE };
}

export function citeEvidence(team, { actor = '', taskId = '', ids = [], now = Date.now() } = {}) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const ts = normalizeNow(now);
  const cleanActor = cleanId(actor);
  if (!cleanActor) throw new Error('actor is required to cite evidence');
  const cleanTask = cleanId(taskId);
  const list = Array.isArray(ids) ? ids.map((id) => cleanId(id)) : [];
  if (!list.length) throw new Error('At least one evidence id is required');
  if (list.length > CITE_MAX) throw new Error(`Too many evidence ids: max ${CITE_MAX} per citation`);

  const seen = new Set();
  for (const id of list) {
    if (!id) throw new Error('Evidence id cannot be empty');
    if (seen.has(id)) throw new Error(`Duplicate evidence id: ${id}`);
    seen.add(id);
    if (!team.evidence.some((entry) => entry && String(entry.id) === id)) {
      throw new Error(`Unknown evidence id: ${id}`);
    }
  }

  for (const id of list) {
    const unfolded = team.evidenceUse.some((use) => use
      && use.action === 'unfold'
      && String(use.actor || '') === cleanActor
      && String(use.evidenceId || '') === id
      && (!cleanTask || String(use.taskId || '') === cleanTask));
    if (!unfolded) throw new Error(`Unfold evidence before citing: ${id}`);
  }

  for (const id of list) {
    pushEvidenceUse(team, {
      actor: cleanActor,
      taskId: cleanTask,
      evidenceId: id,
      action: 'cited',
      ts,
    });
  }
  return { citedIds: [...list] };
}

export function verifyEvidence(
  team,
  { id = '', verifiedBy = 'supervisor', verdict = '', note = '', now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const cleanIdValue = cleanId(id);
  if (!cleanIdValue) throw new Error('Evidence id is required');
  if (verdict !== 'verified' && verdict !== 'rejected') {
    throw new Error(`Invalid verdict: ${verdict} (expected "verified" or "rejected")`);
  }
  const entry = team.evidence.find((e) => e && String(e.id) === cleanIdValue);
  if (!entry) throw new Error(`Unknown evidence id: ${cleanIdValue}`);
  const ts = normalizeNow(now);
  if (!isObject(entry.verification)) entry.verification = {};
  entry.verification.status = verdict;
  entry.verification.verifiedBy = cleanId(verifiedBy) || 'supervisor';
  entry.verification.verifiedAt = ts;
  entry.verification.verifyNote = String(note ?? '');
  recordSwarmEvent(team, {
    kind: 'evidence_verified',
    actor: entry.verification.verifiedBy,
    summary: `Evidence ${cleanIdValue} ${verdict}${entry.verification.verifyNote ? `: ${entry.verification.verifyNote}` : ''}`,
    meta: { evidenceId: cleanIdValue, verdict, verifiedBy: entry.verification.verifiedBy },
    now: ts,
  });
  return cloneEvidenceEntry(entry);
}

export function autoVerifyEvidenceForTasks(
  team,
  taskIds,
  { verifiedBy = 'supervisor', note = '', now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const rawIds = Array.isArray(taskIds) ? taskIds : [taskIds];
  const wanted = new Set(
    rawIds
      .map((value) => cleanId(value).toUpperCase())
      .filter(Boolean),
  );
  if (!wanted.size) return { ok: true, verifiedIds: [], count: 0 };
  const ts = normalizeNow(now);
  const actor = cleanId(verifiedBy) || 'supervisor';
  const cleanNote = String(note ?? '').trim().slice(0, 300);
  const verifiedIds = [];
  for (const entry of team.evidence) {
    if (!entry || !isObject(entry.verification)) continue;
    if (entry.verification.status !== 'unverified') continue;
    const entryTaskId = cleanId(entry.taskId).toUpperCase();
    if (!entryTaskId || !wanted.has(entryTaskId)) continue;
    entry.verification.status = 'verified';
    entry.verification.verifiedBy = actor;
    entry.verification.verifiedAt = ts;
    entry.verification.verifyNote = cleanNote;
    recordSwarmEvent(team, {
      kind: 'evidence_verified',
      actor,
      summary: `Evidence ${entry.id} verified (auto by ${actor})${cleanNote ? `: ${cleanNote}` : ''}`,
      meta: { evidenceId: entry.id, verdict: 'verified', verifiedBy: actor, auto: true, taskId: entryTaskId },
      now: ts,
    });
    verifiedIds.push(entry.id);
  }
  return { ok: true, verifiedIds, count: verifiedIds.length };
}

export function postBroadcast(
  team,
  { from = 'supervisor', text = '', target = '', kind = 'note', refId = '', now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const rawText = String(text ?? '').trim();
  if (!rawText) throw new Error('Broadcast text is required');
  const ts = normalizeNow(now);
  const seq = nextBroadcastSeq(team);
  const record = {
    seq,
    from: cleanId(from) || 'supervisor',
    text: boundChars(rawText, BROADCAST_TEXT_MAX),
    target: cleanId(target),
    kind: cleanId(kind) || 'note',
    refId: cleanId(refId),
    ts,
  };
  team.inbox.push(record);
  if (team.inbox.length > INBOX_CAP) {
    team.inbox.splice(0, team.inbox.length - INBOX_CAP);
  }
  recordSwarmEvent(team, {
    kind: 'broadcast',
    actor: record.from,
    summary: record.target
      ? `Broadcast #${seq} @${record.from} → @${record.target}: ${oneLine(record.text, 160)}`
      : `Broadcast #${seq} @${record.from}: ${oneLine(record.text, 160)}`,
    meta: {
      seq,
      from: record.from,
      target: record.target,
      kind: record.kind,
      refId: record.refId,
    },
    now: ts,
  });
  return { ...record };
}

export function collectWorkerInbox(
  team,
  { workerName = '', limit = 8, advanceCursor = true, now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const cleanWorker = cleanId(workerName);
  if (!cleanWorker) throw new Error('workerName is required');
  const lim = clampInt(limit, 1, INBOX_CAP, 8);
  const lowerWorker = cleanWorker.toLowerCase();
  const cursor = Math.max(0, Math.trunc(Number(team.inboxCursors[cleanWorker]) || 0));

  const unread = team.inbox
    .filter((item) => item && Number(item.seq) > cursor)
    .filter((item) => cleanId(item.from).toLowerCase() !== lowerWorker)
    .filter((item) => {
      const target = cleanId(item.target);
      return !target || target.toLowerCase() === lowerWorker;
    })
    .sort((a, b) => Number(a.seq) - Number(b.seq));

  const selected = unread.slice(0, lim).map((item) => ({ ...item }));
  const lastSeq = selected.length ? Number(selected[selected.length - 1].seq) : cursor;
  const formattedText = selected.length
    ? [`[TEAM INBOX | ${selected.length} 条队友实时动态]`, ...selected.map(formatInboxLine)].join('\n')
    : '';
  if (advanceCursor && selected.length) {
    team.inboxCursors[cleanWorker] = lastSeq;
  }
  return { items: selected, formattedText, lastSeq };
}

function memberEntries(members) {
  if (!members) return [];
  if (Array.isArray(members)) {
    return members
      .map((member, index) => [cleanId(member?.id) || String(index), member])
      .filter(([, member]) => isObject(member));
  }
  if (isObject(members)) {
    return Object.entries(members).filter(([, member]) => isObject(member));
  }
  return [];
}

function classifyMemberRole(team, sid, member) {
  const role = String(member?.role || '').trim();
  const isSupervisor = Boolean(
    member?.isSupervisor
    || (team.supervisorId && String(team.supervisorId) === sid)
    || /^supervisor\b/i.test(role),
  );
  if (isSupervisor) return 'supervisor';
  const isReviewer = Boolean(member?.isReviewer || /reviewer/i.test(role));
  if (isReviewer) return 'reviewer';
  return 'worker';
}

function splitWorktreeFields(record) {
  let worktree = cleanId(record?.worktreePath || record?.worktreeDir);
  let branch = cleanId(record?.branch || record?.worktreeBranch);
  const rawWorktree = cleanId(record?.worktree);
  if (rawWorktree) {
    if (!worktree && (rawWorktree.startsWith('/') || rawWorktree.startsWith('~') || rawWorktree.includes('\\'))) {
      worktree = rawWorktree;
    } else if (!branch) {
      branch = rawWorktree;
    }
  }
  return { worktree, branch };
}

export function buildSwarmSummary(team, { liveSessions = [], modelSwitchSnapshot = null } = {}) {
  requireTeam(team);
  ensureSwarmContainers(team);

  const evidenceTotal = team.evidence.length;
  let verifiedCount = 0;
  let rejectedCount = 0;
  for (const entry of team.evidence) {
    const status = entry?.verification?.status;
    if (status === 'verified') verifiedCount += 1;
    else if (status === 'rejected') rejectedCount += 1;
  }
  const unverifiedCount = evidenceTotal - verifiedCount - rejectedCount;
  const citationCount = team.evidenceUse.filter((use) => use?.action === 'cited').length;
  const recentEvidence = team.evidence
    .slice(-SUMMARY_RECENT_EVIDENCE)
    .reverse()
    .map((entry) => ({
      id: entry.id,
      taskId: entry.taskId || '',
      owner: entry.owner || '',
      title: entry.title || '',
      preview: makePreview(evidencePreviewSource(entry), PREVIEW_MAX).preview,
      verification: cloneVerification(entry.verification),
      ts: Number(entry.ts || 0),
    }));

  const recentInbox = team.inbox
    .slice(-SUMMARY_RECENT_INBOX)
    .reverse()
    .map((item) => ({ ...item }));

  const liveList = Array.isArray(liveSessions) ? liveSessions.filter((s) => isObject(s)) : [];
  const hasLiveInfo = liveList.length > 0;
  const liveById = new Map();
  const liveByName = new Map();
  for (const session of liveList) {
    for (const key of [session.id, session.key, session.logicalId]) {
      const clean = cleanId(key);
      if (clean) liveById.set(clean, session);
    }
    const name = cleanId(session.name);
    if (name) liveByName.set(name.toLowerCase(), session);
  }
  const findLive = (sid, name) => liveById.get(cleanId(sid))
    || (cleanId(name) ? liveByName.get(cleanId(name).toLowerCase()) : null)
    || null;

  const members = memberEntries(team.members);
  const tasks = Array.isArray(team.tasks) ? team.tasks.filter((task) => isObject(task)) : [];

  const roleStats = {
    supervisorCount: 0,
    workerCount: 0,
    reviewerCount: 0,
    activeWorkers: 0,
    doneTasks: tasks.filter((task) => task.status === 'done').length,
    openTasks: tasks.filter((task) => task.status !== 'done' && task.status !== 'cancelled').length,
  };
  const supervisorSids = new Set();
  for (const [sid, member] of members) {
    const kind = classifyMemberRole(team, sid, member);
    const name = cleanId(member.name) || sid;
    if (kind === 'supervisor') {
      roleStats.supervisorCount += 1;
      supervisorSids.add(sid);
    } else if (kind === 'reviewer') {
      roleStats.reviewerCount += 1;
    } else {
      roleStats.workerCount += 1;
      const live = findLive(sid, name);
      if (live && !member.retired && !member.humanTakeover) {
        roleStats.activeWorkers += 1;
      }
    }
  }
  if (team.supervisorId && !supervisorSids.has(cleanId(team.supervisorId))) {
    roleStats.supervisorCount += 1;
  }

  const worktrees = [];
  const rowBySid = new Map();
  const rowByName = new Map();
  const rememberRow = (row) => {
    if (row.sid) rowBySid.set(row.sid, row);
    if (row.member) rowByName.set(row.member.toLowerCase(), row);
  };
  for (const [sid, member] of members) {
    const { worktree, branch } = splitWorktreeFields(member);
    if (!worktree && !branch) continue;
    const name = cleanId(member.name) || cleanId(member.id) || sid;
    const live = findLive(sid, name);
    const openTask = tasks.find((task) => (
      (cleanId(task.assigneeId) && cleanId(task.assigneeId) === sid)
      || (!cleanId(task.assigneeId) && cleanId(task.assigneeName) && cleanId(task.assigneeName).toLowerCase() === name.toLowerCase())
    ) && task.status !== 'done' && task.status !== 'cancelled') || null;
    const isOpenTask = (task) => Boolean(task && task.status !== 'done' && task.status !== 'cancelled');
    const memberActiveId = cleanId(member.activeTaskId);
    const memberActiveTask = memberActiveId
      ? tasks.find((task) => cleanId(task.id) === memberActiveId && isOpenTask(task)) || null
      : null;
    const lastAssignedId = cleanId(member.lastAssignedTaskId);
    const lastAssignedTask = lastAssignedId
      ? tasks.find((task) => cleanId(task.id) === lastAssignedId && isOpenTask(task)) || null
      : null;
    const status = member.retired
      ? 'retired'
      : cleanId(live?.status) || cleanId(member.status) || (member.humanTakeover ? 'human_takeover' : 'active');
    const row = {
      member: name,
      sid,
      role: cleanId(member.role) || (sid === cleanId(team.supervisorId) ? 'Supervisor' : ''),
      branch,
      worktree,
      status,
      activeTaskId: cleanId(memberActiveTask?.id) || cleanId(openTask?.id) || cleanId(lastAssignedTask?.id) || '',
      spawnedBy: cleanId(member.spawnedBy) || 'user',
    };
    worktrees.push(row);
    rememberRow(row);
  }
  for (const task of tasks) {
    const { worktree, branch } = splitWorktreeFields(task);
    if (!worktree && !branch) continue;
    const assigneeId = cleanId(task.assigneeId);
    const assigneeName = cleanId(task.assigneeName);
    let row = (assigneeId && rowBySid.get(assigneeId))
      || (assigneeName && rowByName.get(assigneeName.toLowerCase()))
      || null;
    const taskOpen = task.status !== 'done' && task.status !== 'cancelled';
    if (row) {
      if (!row.branch && branch) row.branch = branch;
      if (!row.worktree && worktree) row.worktree = worktree;
      if (!row.activeTaskId && taskOpen) row.activeTaskId = cleanId(task.id);
      continue;
    }
    const memberHit = members.find(([sid, member]) => (
      (assigneeId && sid === assigneeId)
      || (assigneeName && (cleanId(member.name) || sid).toLowerCase() === assigneeName.toLowerCase())
    ));
    row = {
      member: assigneeName || cleanId(memberHit?.[1]?.name) || assigneeId,
      sid: assigneeId || cleanId(memberHit?.[0]),
      role: cleanId(memberHit?.[1]?.role) || cleanId(task.assigneeRole) || 'Worker',
      branch,
      worktree,
      status: cleanId(task.status) || 'todo',
      activeTaskId: taskOpen ? cleanId(task.id) : '',
      spawnedBy: cleanId(memberHit?.[1]?.spawnedBy) || cleanId(task.spawnedBy),
    };
    worktrees.push(row);
    rememberRow(row);
  }

  const timeline = team.swarmEvents
    .slice(-SUMMARY_TIMELINE)
    .reverse()
    .map((event) => ({ ...event, meta: isObject(event?.meta) ? { ...event.meta } : {} }));

  return {
    evidence: {
      total: evidenceTotal,
      verified: verifiedCount,
      unverified: unverifiedCount,
      rejected: rejectedCount,
      citations: citationCount,
      recent: recentEvidence,
    },
    inbox: {
      total: team.inbox.length,
      recent: recentInbox,
    },
    worktrees,
    roleStats,
    modelSwitch: modelSwitchSnapshot || null,
    timeline,
  };
}
