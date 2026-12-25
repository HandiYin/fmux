import fs from 'node:fs';
import { runningTasks } from '../agy-tasks.mjs';
import { sessionProjectIdentity } from './projects.mjs';

export const DEFAULT_AUTO_HIDE_IDLE_USER_MS = 48 * 60 * 60 * 1000;

const DEPUTY_RE = /副手|deputy|backup/i;

function isSessionInOpenCouncil(teams, sid, name = '') {
  for (const team of Object.values(teams || {})) {
    const open = (team?.councils || []).some((c) => {
      if (!c || c.status !== 'open') return false;
      if (sid && (c.leadId === sid || c.reviewerId === sid)) return true;
      if (name && (c.leadName === name || c.reviewerName === name)) return true;
      if (Array.isArray(c.reviewers)) {
        return c.reviewers.some((r) => r && ((sid && r.id === sid) || (name && r.name === name)));
      }
      return false;
    });
    if (open) return true;
  }
  return false;
}

function findMemberRecord(teams, session) {
  const sid = sessionProjectIdentity(session);
  const name = String(session?.name || '').trim();
  const lower = name.toLowerCase();
  const allTeams = Object.values(teams || {});

  // Pass 1: strictly match by stable session identity across ALL teams first.
  if (sid) {
    for (const team of allTeams) {
      if (!team) continue;
      const members = team.members || {};
      if (members[sid]) {
        return { team, sid, member: members[sid] };
      }
      if (sid === team.supervisorId) {
        return { team, sid, member: null };
      }
    }
  }

  // Pass 2: only if no team matched by sid, fall back to name matching non-retired members.
  if (name) {
    for (const team of allTeams) {
      if (!team) continue;
      const members = team.members || {};
      for (const [mSid, m] of Object.entries(members)) {
        if (!m || m.retired) continue;
        if (String(m.name || '').trim().toLowerCase() === lower) {
          return { team, sid: mSid, member: m };
        }
      }
    }
  }

  return { team: null, sid, member: null };
}

function readTranscriptMtimeMs(transcriptPath) {
  if (!transcriptPath) return 0;
  try {
    const st = fs.statSync(transcriptPath);
    if (st && Number.isFinite(st.mtimeMs)) return Math.trunc(st.mtimeMs);
  } catch {
    // Ignore missing/unreadable transcripts.
  }
  return 0;
}

export function computeAutoHideCandidates({
  sessions = [],
  teams = {},
  isSuperadmin = null,
  hiddenSet = new Set(),
  unhiddenAtMap = {},
  btwParentKeys = new Set(),
  btwBranchKeys = new Set(),
  hasPendingQueue = null,
  now = Date.now(),
  idleMs = DEFAULT_AUTO_HIDE_IDLE_USER_MS,
} = {}) {
  const threshold = Number(idleMs);
  if (!Number.isFinite(threshold) || threshold <= 0) return [];
  const candidates = [];

  for (const s of sessions || []) {
    if (!s) continue;
    const hideId = String(s.tmuxSession || s.name || s.key || '').trim();
    if (!hideId) continue;

    // Already hidden.
    if (hiddenSet?.has?.(hideId)) continue;

    const { team, sid, member } = findMemberRecord(teams, s);

    // Exclude temporary workers and independent reviewers.
    if (member?.spawnedBy === 'supervisor' || member?.isReviewer) continue;

    // Exclude project supervisor.
    if (team && sid && sid === team.supervisorId) continue;

    // Exclude project deputy / backup supervisor.
    if (DEPUTY_RE.test(String(s.name || ''))
      || DEPUTY_RE.test(String(member?.role || ''))
      || DEPUTY_RE.test(String(member?.name || ''))) {
      continue;
    }

    // Exclude superadmin sessions.
    if (typeof isSuperadmin === 'function' && isSuperadmin(s) === true) continue;

    // Exclude busy or interactive sessions.
    if (s.status === 'working' || s.status === 'background' || s.status === 'blocked') continue;
    if (runningTasks(s).length > 0 || Number(s.runningTasks || 0) > 0) continue;
    if (typeof hasPendingQueue === 'function' && hasPendingQueue(s)) continue;
    if (Number(s.clients || 0) > 0) continue;

    // Exclude active BTW parent/branch sessions.
    if (btwParentKeys?.has?.(s.key) || btwBranchKeys?.has?.(s.key) || s.isBtwBranch || s.btwBranchKey || s.btwParentKey) {
      continue;
    }

    // Exclude sessions participating in an open Council across all teams.
    if (isSessionInOpenCouncil(teams, sid, s.name || member?.name || '')) continue;

    const transcriptMtime = readTranscriptMtimeMs(s.transcript);
    const unhiddenAt = Number(unhiddenAtMap?.[hideId] || 0) || 0;
    const isTranscriptlessShell = s.kind === 'shell' && transcriptMtime === 0;
    let trueActivity = 0;
    if (isTranscriptlessShell) {
      trueActivity = Math.max(
        Number(s.activityAt || 0) || 0,
        Number(s.sentAt || 0) || 0,
        Number(member?.updatedAt || 0) || 0,
        Number(member?.lastReportedAt || 0) || 0,
        (Number(s.sessionCreated || 0) || 0) * 1000,
      );
    } else {
      const agentActivity = Math.max(
        transcriptMtime,
        Number(s.sentAt || 0) || 0,
        Number(member?.updatedAt || 0) || 0,
        Number(member?.lastReportedAt || 0) || 0,
      );
      trueActivity = agentActivity > 0
        ? agentActivity
        : Math.max(Number(s.activityAt || 0) || 0, (Number(s.sessionCreated || 0) || 0) * 1000);
    }
    const realLastActive = Math.max(trueActivity, unhiddenAt);

    if (realLastActive > 0 && (now - realLastActive) >= threshold) {
      candidates.push({
        hideId,
        key: s.key || '',
        name: s.name || hideId,
        realLastActive,
        idleMs: now - realLastActive,
      });
    }
  }

  return candidates;
}
