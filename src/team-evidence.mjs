import { oneLine } from './util.mjs';

// Caps for persisted swarm containers. All trimming keeps the newest records.
const EVIDENCE_CAP = 200;
const EVIDENCE_USE_CAP = 500;
const INBOX_CAP = 120;
const SWARM_EVENTS_CAP = 150;
export const EVIDENCE_BODY_BYTE_CAP = 16 * 1024 * 1024; // 16 MiB default body budget per team

const projectEvidenceRevs = new Map();

export function getProjectEvidenceRev(projectId) {
  const pid = cleanId(projectId);
  if (!pid) return 0;
  return projectEvidenceRevs.get(pid) || 0;
}

export function bumpProjectEvidenceRev(projectId) {
  const pid = cleanId(projectId);
  if (!pid) return 0;
  const next = (projectEvidenceRevs.get(pid) || 0) + 1;
  projectEvidenceRevs.set(pid, next);
  return next;
}

export function resetProjectEvidenceRevs() {
  projectEvidenceRevs.clear();
}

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

function normalizeVerificationSource(source, fallback = '') {
  const s = cleanId(source);
  if (s === 'manual' || s === 'auto_report' || s === 'council_accept') return s;
  return fallback;
}

function getVerifyVersion(entry) {
  const direct = Number(entry?.verifyVersion);
  if (Number.isInteger(direct) && direct >= 0) return direct;
  const nested = Number(entry?.verification?.verifyVersion);
  if (Number.isInteger(nested) && nested >= 0) return nested;
  return 0;
}

function addUnfoldedRelation(team, actor, taskId, evidenceId) {
  const cleanActor = cleanId(actor) || 'supervisor';
  const cleanTask = cleanId(taskId);
  const cleanEv = cleanId(evidenceId);
  if (!cleanEv) return false;
  if (!isObject(team.evidenceUnfolded)) team.evidenceUnfolded = {};
  if (!isObject(team.evidenceUnfolded[cleanActor])) team.evidenceUnfolded[cleanActor] = {};
  const existing = Array.isArray(team.evidenceUnfolded[cleanActor][cleanTask])
    ? team.evidenceUnfolded[cleanActor][cleanTask]
    : [];
  if (existing.includes(cleanEv)) {
    team.evidenceUnfolded[cleanActor][cleanTask] = existing;
    return false;
  }
  existing.push(cleanEv);
  team.evidenceUnfolded[cleanActor][cleanTask] = existing;
  return true;
}

function hasUnfoldedRelation(team, actor, taskId, evidenceId) {
  const cleanActor = cleanId(actor);
  const cleanTask = cleanId(taskId);
  const cleanEv = cleanId(evidenceId);
  if (!cleanActor || !cleanEv || !isObject(team.evidenceUnfolded)) return false;
  const byTask = team.evidenceUnfolded[cleanActor];
  if (!isObject(byTask)) return false;
  if (cleanTask) {
    const list = byTask[cleanTask];
    return Array.isArray(list) ? list.includes(cleanEv) : (list instanceof Set ? list.has(cleanEv) : false);
  }
  for (const list of Object.values(byTask)) {
    if (Array.isArray(list) && list.includes(cleanEv)) return true;
    if (list instanceof Set && list.has(cleanEv)) return true;
  }
  return false;
}

function normalizeUnfoldedMap(team) {
  const out = {};
  const raw = team.evidenceUnfolded;
  if (isObject(raw)) {
    for (const [actorKey, value] of Object.entries(raw)) {
      const cleanActor = cleanId(actorKey);
      if (!cleanActor || !isObject(value)) continue;
      if (!out[cleanActor]) out[cleanActor] = {};
      for (const [taskKey, ids] of Object.entries(value)) {
        const cleanTask = cleanId(taskKey);
        const src = Array.isArray(ids) ? ids : (ids instanceof Set ? [...ids] : []);
        const dest = Array.isArray(out[cleanActor][cleanTask]) ? out[cleanActor][cleanTask] : [];
        const seen = new Set(dest);
        for (const rawId of src) {
          const id = cleanId(rawId);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          dest.push(id);
        }
        if (dest.length) out[cleanActor][cleanTask] = dest;
      }
    }
  }
  team.evidenceUnfolded = out;
  // Backward-compatible migration from rolling evidenceUse log.
  for (const use of team.evidenceUse) {
    if (use && use.action === 'unfold' && use.evidenceId) {
      addUnfoldedRelation(team, use.actor || 'supervisor', use.taskId || '', use.evidenceId);
    }
  }
}

function normalizeCiteCounts(team) {
  const out = {};
  const raw = team.evidenceCiteCounts;
  if (isObject(raw)) {
    for (const [rawId, val] of Object.entries(raw)) {
      const id = cleanId(rawId);
      const n = Number(val);
      if (id && Number.isFinite(n) && n > 0) out[id] = Math.trunc(n);
    }
  }
  // Backward-compatible migration: never drop historical cite counts from rolling log.
  const useCounts = {};
  for (const use of team.evidenceUse) {
    if (use && use.action === 'cited' && use.evidenceId) {
      const id = cleanId(use.evidenceId);
      if (!id) continue;
      useCounts[id] = (useCounts[id] || 0) + 1;
    }
  }
  for (const [id, count] of Object.entries(useCounts)) {
    const prev = out[id] || 0;
    if (count > prev) out[id] = count;
  }
  team.evidenceCiteCounts = out;
}

export function getEvidenceRevision(team) {
  const n = Number(team?.evidenceRev);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function bumpEvidenceRevision(team) {
  requireTeam(team);
  const next = getEvidenceRevision(team) + 1;
  team.evidenceRev = next;
  return next;
}

export function evidenceBodyByteLength(entry) {
  if (!isObject(entry)) return 0;
  return Buffer.byteLength(String(entry.summary ?? ''), 'utf8')
    + Buffer.byteLength(String(entry.evidenceText ?? ''), 'utf8');
}

export function totalEvidenceBodyBytes(team) {
  if (!isObject(team) || !Array.isArray(team.evidence)) return 0;
  let total = 0;
  for (const entry of team.evidence) {
    total += evidenceBodyByteLength(entry);
  }
  return total;
}

function resolveEvidenceBodyCap(team, maxBytes) {
  const explicit = Number(maxBytes);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  const configured = Number(team?.evidenceBodyByteCap);
  if (Number.isFinite(configured) && configured >= 0) return Math.floor(configured);
  return EVIDENCE_BODY_BYTE_CAP;
}

function preserveEntryPreview(entry) {
  if (typeof entry.preview === 'string' && entry.preview.length > 0) {
    if (typeof entry.previewTruncated !== 'boolean') entry.previewTruncated = false;
    return;
  }
  const { preview, previewTruncated } = makePreview(
    String(entry?.summary || entry?.title || entry?.evidenceText || ''),
    PREVIEW_MAX,
  );
  entry.preview = preview;
  entry.previewTruncated = previewTruncated;
}

export function enforceEvidenceBodyBudget(team, { maxBytes = undefined, now = Date.now(), projectId = '' } = {}) {
  requireTeam(team);
  if (!Array.isArray(team.evidence)) team.evidence = [];
  const cap = resolveEvidenceBodyCap(team, maxBytes);
  let totalBytes = totalEvidenceBodyBytes(team);
  if (totalBytes <= cap) {
    return { trimmedCount: 0, totalBytes, cap, changed: false };
  }
  const ts = normalizeNow(now);
  let trimmedCount = 0;
  for (let i = 0; i < team.evidence.length && totalBytes > cap; i += 1) {
    const entry = team.evidence[i];
    if (!isObject(entry)) continue;
    const entryBytes = evidenceBodyByteLength(entry);
    if (entryBytes <= 0) continue;
    preserveEntryPreview(entry);
    entry.bodyOriginalBytes = Math.max(Number(entry.bodyOriginalBytes) || 0, entryBytes);
    entry.summary = '';
    entry.evidenceText = '';
    entry.bodyTrimmed = true;
    entry.bodyTrimmedAt = ts;
    totalBytes -= entryBytes;
    trimmedCount += 1;
  }
  if (trimmedCount > 0) {
    bumpEvidenceRevision(team);
    if (projectId) bumpProjectEvidenceRev(projectId);
  }
  return { trimmedCount, totalBytes, cap, changed: trimmedCount > 0 };
}

export function ensureSwarmContainers(team) {
  if (!isObject(team)) return team;
  normalizeArrayField(team, 'evidence', EVIDENCE_CAP);
  normalizeArrayField(team, 'evidenceUse', EVIDENCE_USE_CAP);
  normalizeArrayField(team, 'inbox', INBOX_CAP);
  normalizeArrayField(team, 'swarmEvents', SWARM_EVENTS_CAP);
  normalizeUnfoldedMap(team);
  normalizeCiteCounts(team);
  team.evidenceRev = getEvidenceRevision(team);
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
    entry.verifyVersion = getVerifyVersion(entry);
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
    verifyVersion: getVerifyVersion(entry),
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
  if (entry?.bodyTrimmed && typeof entry.preview === 'string' && entry.preview.length > 0) {
    return entry.preview;
  }
  return String(entry?.summary || entry?.title || entry?.evidenceText || entry?.preview || '');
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
    maxBodyBytes = undefined,
    projectId = '',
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
    verifyVersion: 0,
    versionTag: `len:${rawLen}:${ts}`,
    ts,
  };
  team.evidence.push(entry);
  if (team.evidence.length > EVIDENCE_CAP) {
    team.evidence.splice(0, team.evidence.length - EVIDENCE_CAP);
  }
  enforceEvidenceBodyBudget(team, { maxBytes: maxBodyBytes, now: ts });
  bumpEvidenceRevision(team);
  if (projectId) bumpProjectEvidenceRev(projectId);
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
  { actor = 'supervisor', taskId = '', query = '', id = '', limit = EVIDENCE_DEFAULT_LIMIT, readOnly = false, now = Date.now() } = {},
) {
  requireTeam(team);
  ensureSwarmContainers(team);
  const ts = normalizeNow(now);
  const cleanActor = cleanId(actor) || 'supervisor';
  const cleanTask = cleanId(taskId);
  const cleanIdValue = cleanId(id);
  const isReadOnly = Boolean(readOnly);

  if (cleanIdValue) {
    const entry = team.evidence.find((e) => e && String(e.id) === cleanIdValue);
    if (!entry) return { entries: [], total: 0, rule: EVIDENCE_QUERY_RULE, dirty: false };
    if (!isReadOnly) {
      addUnfoldedRelation(team, cleanActor, cleanTask, cleanIdValue);
      pushEvidenceUse(team, {
        actor: cleanActor,
        taskId: cleanTask,
        evidenceId: cleanIdValue,
        action: 'unfold',
        ts,
      });
    }
    return { entries: [cloneEvidenceEntry(entry)], total: 1, rule: EVIDENCE_QUERY_RULE, dirty: !isReadOnly };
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
  if (!matched.length) {
    return { entries: [], total: 0, rule: EVIDENCE_QUERY_RULE, dirty: false };
  }
  const selected = matched.slice(0, lim);
  let dirty = false;
  const entries = selected.map((entry) => {
    if (!isReadOnly) {
      pushEvidenceUse(team, {
        actor: cleanActor,
        taskId: cleanTask,
        evidenceId: entry.id,
        action: 'preview',
        ts,
      });
      dirty = true;
    }
    const { preview, previewTruncated } = entry.bodyTrimmed && typeof entry.preview === 'string'
      ? { preview: entry.preview, previewTruncated: Boolean(entry.previewTruncated) }
      : makePreview(evidencePreviewSource(entry), PREVIEW_MAX);
    const unfoldTaskId = cleanTask || cleanId(entry.taskId);
    const unfoldCommand = unfoldTaskId
      ? `fmuxctl team evidence --id ${entry.id} --task ${unfoldTaskId}`
      : `fmuxctl team evidence --id ${entry.id}`;
    return {
      id: entry.id,
      taskId: entry.taskId || '',
      owner: entry.owner || '',
      title: entry.title || '',
      preview,
      previewTruncated,
      ...(entry.bodyTrimmed ? { bodyTrimmed: true, bodyOriginalBytes: Number(entry.bodyOriginalBytes) || 0 } : {}),
      unfoldHint: `fmuxctl team evidence --id ${entry.id}`,
      unfoldTaskId,
      unfoldCommand,
      verification: cloneVerification(entry.verification),
      verifyVersion: getVerifyVersion(entry),
      versionTag: entry.versionTag || '',
      ts: Number(entry.ts || 0),
    };
  });
  return { entries, total: matched.length, rule: EVIDENCE_QUERY_RULE, dirty };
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
    const unfolded = hasUnfoldedRelation(team, cleanActor, cleanTask, id);
    if (!unfolded) throw new Error(`Unfold evidence before citing: ${id}`);
  }

  for (const id of list) {
    team.evidenceCiteCounts[id] = (Number(team.evidenceCiteCounts[id]) || 0) + 1;
    pushEvidenceUse(team, {
      actor: cleanActor,
      taskId: cleanTask,
      evidenceId: id,
      action: 'cited',
      ts,
    });
  }
  bumpEvidenceRevision(team);
  return { citedIds: [...list] };
}

export function verifyEvidence(
  team,
  { id = '', verifiedBy = 'supervisor', verdict = '', note = '', expectedVersion = undefined, verificationSource = 'manual', now = Date.now() } = {},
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
  const currentVersion = getVerifyVersion(entry);
  if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== '') {
    const expected = Number(expectedVersion);
    if (!Number.isInteger(expected) || expected < 0) {
      const err = new Error(`Invalid expectedVersion: ${expectedVersion}`);
      err.statusCode = 400;
      throw err;
    }
    if (expected !== currentVersion) {
      const err = new Error(`Evidence version conflict for ${cleanIdValue}: expected v${expected}, current v${currentVersion}`);
      err.statusCode = 409;
      err.code = 'EVIDENCE_VERSION_CONFLICT';
      err.expectedVersion = expected;
      err.currentVersion = currentVersion;
      err.entry = cloneEvidenceEntry(entry);
      throw err;
    }
  }
  const ts = normalizeNow(now);
  const nextVersion = currentVersion + 1;
  const source = normalizeVerificationSource(verificationSource, 'manual');
  if (!isObject(entry.verification)) entry.verification = {};
  entry.verification.status = verdict;
  entry.verification.verifiedBy = cleanId(verifiedBy) || 'supervisor';
  entry.verification.verifiedAt = ts;
  entry.verification.verifyNote = String(note ?? '');
  entry.verification.verificationSource = source;
  entry.verifyVersion = nextVersion;
  bumpEvidenceRevision(team);
  recordSwarmEvent(team, {
    kind: 'evidence_verified',
    actor: entry.verification.verifiedBy,
    summary: `Evidence ${cleanIdValue} ${verdict}${entry.verification.verifyNote ? `: ${entry.verification.verifyNote}` : ''}`,
    meta: {
      evidenceId: cleanIdValue,
      verdict,
      verifiedBy: entry.verification.verifiedBy,
      verificationSource: source,
      verifyVersion: nextVersion,
    },
    now: ts,
  });
  return cloneEvidenceEntry(entry);
}

export function autoVerifyEvidenceForTasks(
  team,
  taskIds,
  { verifiedBy = 'supervisor', note = '', evidenceIds = null, verificationSource = 'auto_report', now = Date.now() } = {},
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
  let wantedEvidenceIds = null;
  if (evidenceIds !== null && evidenceIds !== undefined) {
    const rawEv = evidenceIds instanceof Set
      ? [...evidenceIds]
      : (Array.isArray(evidenceIds) ? evidenceIds : [evidenceIds]);
    wantedEvidenceIds = new Set(rawEv.map((v) => cleanId(v)).filter(Boolean));
    if (!wantedEvidenceIds.size) return { ok: true, verifiedIds: [], count: 0 };
  }
  const source = normalizeVerificationSource(verificationSource, 'auto_report');
  const ts = normalizeNow(now);
  const actor = cleanId(verifiedBy) || 'supervisor';
  const cleanNote = String(note ?? '').trim().slice(0, 300);
  const verifiedIds = [];
  for (const entry of team.evidence) {
    if (!entry || !isObject(entry.verification)) continue;
    if (entry.verification.status !== 'unverified') continue;
    const entryTaskId = cleanId(entry.taskId).toUpperCase();
    if (!entryTaskId || !wanted.has(entryTaskId)) continue;
    if (wantedEvidenceIds && !wantedEvidenceIds.has(cleanId(entry.id))) continue;
    if (source === 'auto_report') {
      const outcome = cleanId(entry.outcome || entry.snapshot?.outcome).toLowerCase();
      if (outcome === 'blocked') continue;
      if (entry.verification.provenance === 'manual_api_submission') continue;
    }
    const nextVersion = getVerifyVersion(entry) + 1;
    entry.verification.status = 'verified';
    entry.verification.verifiedBy = actor;
    entry.verification.verifiedAt = ts;
    entry.verification.verifyNote = cleanNote;
    entry.verification.verificationSource = source;
    entry.verifyVersion = nextVersion;
    const sourceLabel = source === 'council_accept' ? 'council_accept' : (source === 'manual' ? 'manual' : 'auto_report');
    recordSwarmEvent(team, {
      kind: 'evidence_verified',
      actor,
      summary: `Evidence ${entry.id} verified (${sourceLabel} by ${actor})${cleanNote ? `: ${cleanNote}` : ''}`,
      meta: {
        evidenceId: entry.id,
        verdict: 'verified',
        verifiedBy: actor,
        auto: source !== 'manual',
        verificationSource: source,
        verifyVersion: nextVersion,
        taskId: entryTaskId,
      },
      now: ts,
    });
    verifiedIds.push(entry.id);
  }
  if (verifiedIds.length > 0) bumpEvidenceRevision(team);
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
  let trimmedCount = 0;
  let bodyBytes = 0;
  for (const entry of team.evidence) {
    const status = entry?.verification?.status;
    if (status === 'verified') verifiedCount += 1;
    else if (status === 'rejected') rejectedCount += 1;
    if (entry?.bodyTrimmed) trimmedCount += 1;
    bodyBytes += evidenceBodyByteLength(entry);
  }
  const unverifiedCount = evidenceTotal - verifiedCount - rejectedCount;
  const citationCount = Object.values(team.evidenceCiteCounts || {})
    .reduce((acc, n) => acc + (Number.isFinite(Number(n)) && Number(n) > 0 ? Math.trunc(Number(n)) : 0), 0);
  const recentEvidence = team.evidence
    .slice(-SUMMARY_RECENT_EVIDENCE)
    .reverse()
    .map((entry) => ({
      id: entry.id,
      taskId: entry.taskId || '',
      owner: entry.owner || '',
      title: entry.title || '',
      preview: makePreview(evidencePreviewSource(entry), PREVIEW_MAX).preview,
      verification: {
        ...cloneVerification(entry.verification),
        verifyVersion: getVerifyVersion(entry),
      },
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
      bodyBytes,
      bodyByteCap: resolveEvidenceBodyCap(team, undefined),
      trimmedCount,
      rev: getEvidenceRevision(team),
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
