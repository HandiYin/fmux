import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  mergeAgyQuotaMonotonic,
  mergeCodexQuotaMonotonic,
  mergeQuotaBucketMonotonic,
  parseAgyQuotaPayload,
  parseCodexRateLimitsPayload,
  probeCodexRateLimits,
  QuotaMonitor,
} from '../src/web/quota.mjs';
import {
  buildAgyRelaunchCommand,
  isValidAgyConversationId,
  isValidAgyModelSlug,
  planAgyRelaunch,
  resolveAgyConversationId,
  resolveAgyModelSlug,
  selectRelaunchableAgySessions,
} from '../src/agy.mjs';

test('parseCodexRateLimitsPayload parses app-server camelCase and buckets weekly vs 5h', () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const reset5hSec = Math.floor((now + 3600 * 1000) / 1000);
  const resetWkSec = Math.floor((now + 5 * 86400 * 1000) / 1000);

  const parsed = parseCodexRateLimitsPayload({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 18.4, windowDurationMins: 300, resetsAt: reset5hSec },
      secondary: { usedPercent: 35.6, windowDurationMins: 10080, resetsAt: resetWkSec },
      planType: 'pro',
      credits: { hasCredits: true, unlimited: false, balance: '1234.5' },
    },
  }, { updatedAt: now, now });

  assert.ok(parsed);
  assert.equal(parsed.source, 'codex');
  assert.equal(parsed.codexPlanTier, 'pro');
  assert.equal(parsed.codex5h.remainingPct, 81.6);
  assert.equal(parsed.codex5h.resetTime, new Date(reset5hSec * 1000).toISOString());
  assert.equal(parsed.codex5h.resetInSec, 3600);
  assert.equal(parsed.codexWeekly.remainingPct, 64.4);
  assert.equal(parsed.codexWeekly.resetTime, new Date(resetWkSec * 1000).toISOString());
  assert.equal(parsed.codexWeekly.resetInSec, 5 * 86400);
});

test('parseCodexRateLimitsPayload parses rollout JSONL snake_case and clamps used_percent', () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const resetWkSec = Math.floor((now + 7200 * 1000) / 1000);

  const parsed = parseCodexRateLimitsPayload({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 49, window_minutes: 10080, resets_at: resetWkSec },
        secondary: { used_percent: 120, window_minutes: 300, resets_at: 0 },
        plan_type: 'plus',
        credits: { has_credits: false, unlimited: false, balance: null },
      },
    },
  }, { updatedAt: now, now });

  assert.ok(parsed);
  assert.equal(parsed.codexPlanTier, 'plus');
  assert.equal(parsed.codexWeekly.remainingFraction, 0.51);
  assert.equal(parsed.codexWeekly.remainingPct, 51);
  assert.equal(parsed.codexWeekly.resetInSec, 7200);
  assert.equal(parsed.codex5h.remainingFraction, 0);
  assert.equal(parsed.codex5h.remainingPct, 0);
  assert.equal(parsed.codex5h.resetTime, '');
  assert.equal(parsed.codex5h.resetInSec, 0);
});

test('probeCodexRateLimits falls back to latest rollout JSONL when app-server is unavailable', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-codex-home-'));
  try {
    const sessDir = path.join(tmpHome, 'sessions', '2026', '12', '12');
    fs.mkdirSync(sessDir, { recursive: true });
    const rollout = path.join(sessDir, 'rollout-test.jsonl');
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    fs.writeFileSync(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'test' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 25, window_minutes: 10080, resets_at: resetSec },
            secondary: null,
            plan_type: 'pro',
          },
        },
      }),
    ].join('\n') + '\n');

    const raw = await probeCodexRateLimits({
      codexHome: tmpHome,
      codexBin: '/nonexistent/codex-binary-for-test',
      timeoutMs: 500,
    });
    assert.ok(raw);
    assert.equal(raw.source, 'rollout');
    const parsed = parseCodexRateLimitsPayload(raw);
    assert.equal(parsed.codexWeekly.remainingPct, 75);
    assert.equal(parsed.codex5h, null);
    assert.equal(parsed.codexPlanTier, 'pro');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('QuotaMonitor.snapshot returns AGY + Codex only and excludes Claude/3P while keeping parseAgyQuotaPayload compatible', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-dual-'));
  try {
    const agyPayload = {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.201, reset_time: '2026-12-18T00:00:00Z', reset_in_seconds: 10000 },
        'gemini-5h': { remaining_fraction: 0.85, reset_time: '2026-12-12T18:00:00Z', reset_in_seconds: 3000 },
        '3p-weekly': { remaining_fraction: 0.05, reset_time: '2026-12-18T00:00:00Z', reset_in_seconds: 10000 },
        '3p-5h': { remaining_fraction: 0.1, reset_time: '2026-12-12T18:00:00Z', reset_in_seconds: 3000 },
      },
    };
    // Backwards compatibility for test/web.test.mjs
    const legacyParsed = parseAgyQuotaPayload(agyPayload);
    assert.equal(legacyParsed.thirdPartyWeekly.remainingPct, 5);

    const agyFile = path.join(stateDir, 'agy-quota.json');
    const codexFile = path.join(stateDir, 'codex-quota.json');
    fs.writeFileSync(agyFile, JSON.stringify(agyPayload));
    fs.writeFileSync(codexFile, JSON.stringify({
      rateLimits: {
        primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.UTC(2026, 11, 19, 0, 0, 0) / 1000) },
        secondary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: Math.floor(Date.UTC(2026, 11, 12, 17, 0, 0) / 1000) },
        planType: 'pro',
      },
    }));

    const mon = new QuotaMonitor({ stateDir, autoProbe: false });
    const snap = mon.snapshot(Date.UTC(2026, 11, 12, 12, 0, 0));
    mon.close();

    assert.equal(snap.email, 'dev@example.com');
    assert.equal(snap.planTier, 'ultra');
    assert.equal(snap.geminiWeekly.remainingPct, 20.1);
    assert.equal(snap.gemini5h.remainingPct, 85);
    assert.equal(snap.codexWeekly.remainingPct, 100);
    assert.equal(snap.codex5h.remainingPct, 87.5);
    assert.equal(snap.codexPlanTier, 'pro');
    assert.equal('thirdPartyWeekly' in snap, false);
    assert.equal('thirdParty5h' in snap, false);
    assert.equal(snap.weekly.agy.remainingPct, 20.1);
    assert.equal(snap.weekly.codex.remainingPct, 100);
    // Must be min(20.1, 100) = 20.1, ignoring 3p-weekly (5%)
    assert.equal(snap.weekly.minRemainingPct, 20.1);
    assert.ok(snap.agyUpdatedAt > 0);
    assert.ok(snap.codexUpdatedAt > 0);
    assert.equal(snap.updatedAt, Math.max(snap.agyUpdatedAt, snap.codexUpdatedAt));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('UI and app.js render AGY + Codex weekly quota and remove Claude/3P labels', () => {
  const uiHtml = fs.readFileSync(path.resolve('src/web/ui.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('src/web/assets/app.js'), 'utf8');

  assert.match(uiHtml, /WEEKLY QUOTA \/\/ AGY \+ CODEX/);
  assert.doesNotMatch(uiHtml, /assets\/app\.(js|css)\?v=/);
  assert.doesNotMatch(appJs, /CLAUDE \/ GPT WEEKLY/);
  assert.doesNotMatch(appJs, /CLAUDE \/ GPT 5H/);
  assert.doesNotMatch(appJs, /thirdPartyWeekly/);
  assert.doesNotMatch(appJs, /thirdParty5h/);
  assert.match(appJs, /AGY WEEKLY \(主额度\)/);
  assert.match(appJs, /AGY 5H 滚动窗口/);
  assert.match(appJs, /CODEX WEEKLY/);
  assert.match(appJs, /CODEX 5H 滚动窗口/);
  assert.match(uiHtml, /quotaRelaunchAgyBtn/);
  assert.match(uiHtml, /热重启空闲 AGY（切号）/);
  assert.match(appJs, /\/api\/sessions\/relaunch-agy/);
  assert.match(appJs, /window\.confirm\(/);
});

function writeAtomicJson(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, filePath);
}

test('mergeQuotaBucketMonotonic blocks same-cycle bounce-back, allows downward & new-cycle, blocks old-cycle, and honors force', () => {
  const wkCycle1 = '2026-12-18T00:00:00.000Z';
  const wkCycle1Jitter = '2026-12-18T00:00:30.000Z';
  const wkCycle2 = '2026-12-25T00:00:00.000Z';

  const b831 = { remainingFraction: 0.831, remainingPct: 83.1, resetTime: wkCycle1, resetInSec: 10000, disabled: false };
  const b838 = { remainingFraction: 0.838, remainingPct: 83.8, resetTime: wkCycle1, resetInSec: 10000, disabled: false };
  const b838Jitter = { remainingFraction: 0.838, remainingPct: 83.8, resetTime: wkCycle1Jitter, resetInSec: 10030, disabled: false };
  const b825 = { remainingFraction: 0.825, remainingPct: 82.5, resetTime: wkCycle1, resetInSec: 9900, disabled: false };
  const bNewCycle = { remainingFraction: 1, remainingPct: 100, resetTime: wkCycle2, resetInSec: 604800, disabled: false };
  const bOldCycleLow = { remainingFraction: 0.12, remainingPct: 12, resetTime: wkCycle1, resetInSec: 0, disabled: false };
  const bNoReset = { remainingFraction: 0.5, remainingPct: 50, resetTime: '', resetInSec: 0, disabled: false };

  // Null handling
  assert.deepEqual(mergeQuotaBucketMonotonic(null, b831), b831);
  assert.deepEqual(mergeQuotaBucketMonotonic(b831, null), b831);

  // Same cycle: higher fraction rejected
  assert.equal(mergeQuotaBucketMonotonic(b831, b838).remainingPct, 83.1);
  assert.equal(mergeQuotaBucketMonotonic(b831, b838Jitter).remainingPct, 83.1);

  // Same cycle: lower fraction accepted
  assert.equal(mergeQuotaBucketMonotonic(b831, b825).remainingPct, 82.5);

  // New reset cycle (> +60s): jump back to 100% accepted
  assert.equal(mergeQuotaBucketMonotonic(b825, bNewCycle).remainingPct, 100);
  assert.equal(mergeQuotaBucketMonotonic(b825, bNewCycle).resetTime, wkCycle2);

  // Old reset cycle (< -60s): rejected even if remainingFraction is lower
  assert.equal(mergeQuotaBucketMonotonic(bNewCycle, bOldCycleLow).remainingPct, 100);
  assert.equal(mergeQuotaBucketMonotonic(bNewCycle, bOldCycleLow).resetTime, wkCycle2);

  // Previous had no resetTime, next has resetTime -> accept next
  assert.equal(mergeQuotaBucketMonotonic(bNoReset, b838).remainingPct, 83.8);

  // Force override accepts upward adjustment in same cycle
  assert.equal(mergeQuotaBucketMonotonic(b831, b838, { force: true }).remainingPct, 83.8);
});

test('mergeAgyQuotaMonotonic handles account switching, per-bucket monotonicity, and force override', () => {
  const wk = '2026-12-18T00:00:00.000Z';
  const h5 = '2026-12-12T17:00:00.000Z';
  const h5Next = '2026-12-12T22:00:00.000Z';

  const prev = parseAgyQuotaPayload({
    email: 'alice@example.com',
    plan_tier: 'ultra',
    quota: {
      'gemini-weekly': { remaining_fraction: 0.831, reset_time: wk },
      'gemini-5h': { remaining_fraction: 0.6, reset_time: h5 },
    },
  }, { updatedAt: 1000 });

  // Stale weekly (0.838) rejected while 5h advances to new cycle (1.0)
  const nextMixed = parseAgyQuotaPayload({
    email: 'alice@example.com',
    plan_tier: 'ultra',
    quota: {
      'gemini-weekly': { remaining_fraction: 0.838, reset_time: wk },
      'gemini-5h': { remaining_fraction: 1.0, reset_time: h5Next },
    },
  }, { updatedAt: 2000 });

  const merged = mergeAgyQuotaMonotonic(prev, nextMixed);
  assert.equal(merged.geminiWeekly.remainingPct, 83.1);
  assert.equal(merged.gemini5h.remainingPct, 100);
  assert.equal(merged.gemini5h.resetTime, h5Next);
  assert.equal(merged.updatedAt, 2000);

  // Switching email resets quota even when higher
  const otherAccount = parseAgyQuotaPayload({
    email: 'bob@example.com',
    plan_tier: 'pro',
    quota: {
      'gemini-weekly': { remaining_fraction: 0.99, reset_time: wk },
      'gemini-5h': { remaining_fraction: 1.0, reset_time: h5 },
    },
  }, { updatedAt: 3000 });
  const switched = mergeAgyQuotaMonotonic(prev, otherAccount);
  assert.equal(switched.email, 'bob@example.com');
  assert.equal(switched.planTier, 'pro');
  assert.equal(switched.geminiWeekly.remainingPct, 99);

  // Force accepts upward adjustment on same account
  const forced = mergeAgyQuotaMonotonic(prev, nextMixed, { force: true });
  assert.equal(forced.geminiWeekly.remainingPct, 83.8);
});

test('mergeCodexQuotaMonotonic prevents same-cycle bounce-back and honors force for live app-server', () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const resetWk = Math.floor((now + 5 * 86400 * 1000) / 1000);
  const reset5h = Math.floor((now + 3600 * 1000) / 1000);

  const prev = parseCodexRateLimitsPayload({
    rateLimits: {
      primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: resetWk },
      secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: reset5h },
      planType: 'pro',
    },
  }, { updatedAt: 1000, now });

  const staleHigher = parseCodexRateLimitsPayload({
    rateLimits: {
      primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: resetWk },
      secondary: { usedPercent: 25, windowDurationMins: 300, resetsAt: reset5h },
      planType: 'pro',
    },
  }, { updatedAt: 2000, now });

  const merged = mergeCodexQuotaMonotonic(prev, staleHigher);
  assert.equal(merged.codexWeekly.remainingPct, 70);
  assert.equal(merged.codex5h.remainingPct, 60);
  assert.equal(merged.updatedAt, 2000);

  // Force with live app-server (or plain object) accepts upward value
  const forced = mergeCodexQuotaMonotonic(prev, { ...staleHigher, probeSource: 'app-server' }, { force: true });
  assert.equal(forced.codexWeekly.remainingPct, 80);

  // Force with rollout fallback still enforces monotonic guard
  const forcedRollout = mergeCodexQuotaMonotonic(prev, { ...staleHigher, probeSource: 'rollout' }, { force: true });
  assert.equal(forcedRollout.codexWeekly.remainingPct, 70);
});

test('QuotaMonitor filters stale bounce-back, persists agy-quota-best.json across restarts, handles cycle & email changes, and supports force refresh', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-mono-'));
  try {
    const agyFile = path.join(stateDir, 'agy-quota.json');
    const bestFile = path.join(stateDir, 'agy-quota-best.json');
    const wkCycle1 = '2026-12-18T00:00:00.000Z';
    const wkCycle2 = '2026-12-25T00:00:00.000Z';
    const h5Cycle1 = '2026-12-12T17:00:00.000Z';
    const t0 = Date.UTC(2026, 11, 12, 12, 0, 0);

    // 1. Initial reading: 83.1%
    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.831, reset_time: wkCycle1 },
        'gemini-5h': { remaining_fraction: 0.9, reset_time: h5Cycle1 },
      },
    });
    const mon1 = new QuotaMonitor({ stateDir, autoProbe: false });
    const snap1 = mon1.snapshot(t0);
    assert.equal(snap1.geminiWeekly.remainingPct, 83.1);
    assert.equal(snap1.gemini5h.resetInSec, 5 * 3600);
    assert.ok(fs.existsSync(bestFile));
    const bestMtime1 = fs.statSync(bestFile).mtimeMs;

    // 2. Idle agy process overwrites with stale higher fraction 0.838 (same cycle) -> blocked, no rewrite
    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.838, reset_time: wkCycle1 },
        'gemini-5h': { remaining_fraction: 0.95, reset_time: h5Cycle1 },
      },
    });
    const snap2 = mon1.snapshot(t0 + 60_000);
    assert.equal(snap2.geminiWeekly.remainingPct, 83.1);
    assert.equal(snap2.gemini5h.remainingPct, 90);
    // resetInSec still refreshes dynamically with `now`
    assert.equal(snap2.gemini5h.resetInSec, 5 * 3600 - 60);
    assert.equal(fs.statSync(bestFile).mtimeMs, bestMtime1);

    // 3. Lower fraction 0.825 in same cycle -> accepted & persisted
    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.825, reset_time: wkCycle1 },
        'gemini-5h': { remaining_fraction: 0.88, reset_time: h5Cycle1 },
      },
    });
    const snap3 = mon1.snapshot(t0 + 120_000);
    assert.equal(snap3.geminiWeekly.remainingPct, 82.5);
    assert.equal(snap3.gemini5h.remainingPct, 88);
    mon1.close();

    // 4. Simulate restart while stale idle process wrote 0.838 into agy-quota.json
    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.838, reset_time: wkCycle1 },
        'gemini-5h': { remaining_fraction: 0.95, reset_time: h5Cycle1 },
      },
    });
    const mon2 = new QuotaMonitor({ stateDir, autoProbe: false });
    const snapAfterRestart = mon2.snapshot(t0 + 180_000);
    assert.equal(snapAfterRestart.geminiWeekly.remainingPct, 82.5);
    assert.equal(snapAfterRestart.gemini5h.remainingPct, 88);

    // 5. Cross reset cycle -> resets to 100%, then old-cycle stale write is blocked
    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 1.0, reset_time: wkCycle2 },
        'gemini-5h': { remaining_fraction: 0.88, reset_time: h5Cycle1 },
      },
    });
    const snapCycle2 = mon2.snapshot(t0 + 240_000);
    assert.equal(snapCycle2.geminiWeekly.remainingPct, 100);
    assert.equal(snapCycle2.geminiWeekly.resetTime, wkCycle2);

    writeAtomicJson(agyFile, {
      email: 'dev@example.com',
      plan_tier: 'ultra',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.15, reset_time: wkCycle1 },
        'gemini-5h': { remaining_fraction: 0.88, reset_time: h5Cycle1 },
      },
    });
    const snapOldBlocked = mon2.snapshot(t0 + 300_000);
    assert.equal(snapOldBlocked.geminiWeekly.remainingPct, 100);
    assert.equal(snapOldBlocked.geminiWeekly.resetTime, wkCycle2);

    // 6. Authoritative account switch via dedicated probe file resets quota and updates
    //    agy-quota-best.json (old-account agy-quota.json is ignored once authoritative is known).
    writeAtomicJson(path.join(stateDir, 'agy-quota-probe.json'), {
      email: 'other@example.com',
      plan_tier: 'pro',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.72, reset_time: wkCycle2 },
        'gemini-5h': { remaining_fraction: 0.99, reset_time: h5Cycle1 },
      },
    });
    const snapSwitched = mon2.snapshot(t0 + 360_000);
    assert.equal(snapSwitched.email, 'other@example.com');
    assert.equal(snapSwitched.geminiWeekly.remainingPct, 72);
    assert.equal(snapSwitched.gemini5h.remainingPct, 99);
    assert.equal(JSON.parse(fs.readFileSync(bestFile, 'utf8')).authoritativeEmail, 'other@example.com');

    // 7. Failed active probe during refresh({ force: true }) must NOT allow stale disk bounce-back
    writeAtomicJson(agyFile, {
      email: 'other@example.com',
      plan_tier: 'pro',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.91, reset_time: wkCycle2 },
        'gemini-5h': { remaining_fraction: 0.99, reset_time: h5Cycle1 },
      },
    });
    mon2.probeAgy = async () => ({ ok: false });
    mon2.probeCodex = async () => null;
    const snapFailedForce = await mon2.refresh({ force: true });
    assert.equal(snapFailedForce.geminiWeekly.remainingPct, 72);

    // 8. Successful active probe during refresh({ force: true }) accepts upward adjustment (e.g. quota top-up)
    const toppedUpRaw = {
      email: 'other@example.com',
      plan_tier: 'pro',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.95, reset_time: wkCycle2 },
        'gemini-5h': { remaining_fraction: 1.0, reset_time: h5Cycle1 },
      },
    };
    mon2.probeAgy = async () => {
      writeAtomicJson(agyFile, toppedUpRaw);
      return { ok: true, raw: toppedUpRaw, mtimeMs: Date.now() };
    };
    mon2.probeCodex = async () => null;
    const snapForcedOk = await mon2.refresh({ force: true });
    assert.equal(snapForcedOk.geminiWeekly.remainingPct, 95);
    assert.equal(snapForcedOk.gemini5h.remainingPct, 100);

    // Verify persisted bestAgy was updated to 95%
    const persisted = JSON.parse(fs.readFileSync(bestFile, 'utf8'));
    assert.equal(persisted.geminiWeekly.remainingPct, 95);
    mon2.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});


test('QuotaMonitor uses dedicated agy-quota-probe.json and prefers it over statusLine agy-quota.json', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-probe-file-'));
  try {
    const agyFile = path.join(stateDir, 'agy-quota.json');
    const probeFile = path.join(stateDir, 'agy-quota-probe.json');
    const bestFile = path.join(stateDir, 'agy-quota-best.json');
    const now = Date.UTC(2026, 11, 18, 0, 0, 0);
    const wk = '2026-12-25T00:00:00.000Z';
    writeAtomicJson(agyFile, {
      email: 'old@example.com',
      plan_tier: 'free',
      quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: wk } },
    });
    writeAtomicJson(probeFile, {
      email: 'new@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.65, reset_time: wk } },
    });
    const mon = new QuotaMonitor({ stateDir, autoProbe: false });
    assert.equal(mon.probeFile, probeFile);
    assert.notEqual(mon.probeFile, mon.file);
    const snap = mon.snapshot(now);
    assert.equal(snap.email, 'new@example.com');
    assert.equal(snap.planTier, 'pro');
    assert.equal(snap.geminiWeekly.remainingPct, 65);
    const best = JSON.parse(fs.readFileSync(bestFile, 'utf8'));
    assert.equal(best.email, 'new@example.com');
    assert.equal(best.authoritativeEmail, 'new@example.com');
    assert.equal(best.geminiWeekly.remainingPct, 65);
    mon.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('QuotaMonitor blocks old-account agy-quota.json via authoritativeEmail, trims/case-folds, and falls back to email for legacy best file', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-auth-email-'));
  try {
    const agyFile = path.join(stateDir, 'agy-quota.json');
    const bestFile = path.join(stateDir, 'agy-quota-best.json');
    const now = Date.UTC(2026, 11, 18, 0, 0, 0);
    const wk = '2026-12-25T00:00:00.000Z';
    const resetInSec = Math.round((Date.parse(wk) - now) / 1000);
    writeAtomicJson(bestFile, {
      source: 'agy',
      updatedAt: now,
      email: 'new@example.com',
      authoritativeEmail: 'new@example.com',
      planTier: 'pro',
      geminiWeekly: { remainingFraction: 0.65, remainingPct: 65, resetTime: wk, resetInSec, disabled: false },
      gemini5h: null,
      thirdPartyWeekly: null,
      thirdParty5h: null,
    });
    // Old account's still-running agy process keeps writing 0% into agy-quota.json.
    writeAtomicJson(agyFile, {
      email: 'old@example.com',
      plan_tier: 'free',
      quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: wk } },
    });
    const mon = new QuotaMonitor({ stateDir, autoProbe: false });
    assert.equal(mon.authoritativeEmail, 'new@example.com');
    const snap = mon.snapshot(now);
    assert.equal(snap.email, 'new@example.com');
    assert.equal(snap.geminiWeekly.remainingPct, 65);
    assert.equal(JSON.parse(fs.readFileSync(bestFile, 'utf8')).email, 'new@example.com');

    // Same account differing only by whitespace/case is accepted (case-insensitive trim compare).
    writeAtomicJson(agyFile, {
      email: ' New@Example.com ',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.6, reset_time: wk } },
    });
    const snapSame = mon.snapshot(now + 60_000);
    assert.equal(snapSame.geminiWeekly.remainingPct, 60);
    mon.close();

    // Legacy best file without authoritativeEmail falls back to its email field.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-legacy-best-'));
    try {
      writeAtomicJson(path.join(legacyDir, 'agy-quota-best.json'), {
        source: 'agy',
        updatedAt: now,
        email: 'legacy@example.com',
        planTier: 'pro',
        geminiWeekly: { remainingFraction: 0.42, remainingPct: 42, resetTime: wk, resetInSec, disabled: false },
        gemini5h: null,
        thirdPartyWeekly: null,
        thirdParty5h: null,
      });
      writeAtomicJson(path.join(legacyDir, 'agy-quota.json'), {
        email: 'intruder@example.com',
        quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: wk } },
      });
      const legacyMon = new QuotaMonitor({ stateDir: legacyDir, autoProbe: false });
      assert.equal(legacyMon.authoritativeEmail, 'legacy@example.com');
      const legacySnap = legacyMon.snapshot(now);
      assert.equal(legacySnap.email, 'legacy@example.com');
      assert.equal(legacySnap.geminiWeekly.remainingPct, 42);
      legacyMon.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('QuotaMonitor probe detecting a new email force-resets authoritative baseline and persists it even with force=false', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-probe-switch-'));
  try {
    const agyFile = path.join(stateDir, 'agy-quota.json');
    const bestFile = path.join(stateDir, 'agy-quota-best.json');
    const now = Date.UTC(2026, 11, 18, 0, 0, 0);
    const wk = '2026-12-25T00:00:00.000Z';
    const resetInSec = Math.round((Date.parse(wk) - now) / 1000);
    writeAtomicJson(bestFile, {
      source: 'agy',
      updatedAt: now,
      email: 'old@example.com',
      authoritativeEmail: 'old@example.com',
      planTier: 'pro',
      geminiWeekly: { remainingFraction: 0.2, remainingPct: 20, resetTime: wk, resetInSec, disabled: false },
      gemini5h: null,
      thirdPartyWeekly: null,
      thirdParty5h: null,
    });
    const mon = new QuotaMonitor({ stateDir, autoProbe: false });
    assert.equal(mon.snapshot(now).geminiWeekly.remainingPct, 20);

    const newRaw = {
      email: 'new@example.com',
      plan_tier: 'ultra',
      quota: { 'gemini-weekly': { remaining_fraction: 0.65, reset_time: wk } },
    };
    mon.probeAgy = async () => ({ ok: true, raw: newRaw, mtimeMs: now + 1000 });
    mon.probeCodex = async () => null;
    const snap = await mon.refresh({ force: false });
    assert.equal(snap.email, 'new@example.com');
    assert.equal(snap.planTier, 'ultra');
    assert.equal(snap.geminiWeekly.remainingPct, 65);
    const best = JSON.parse(fs.readFileSync(bestFile, 'utf8'));
    assert.equal(best.email, 'new@example.com');
    assert.equal(best.authoritativeEmail, 'new@example.com');
    assert.equal(best.geminiWeekly.remainingPct, 65);

    // The old account's stale agy-quota.json (0%) is now blocked by the new authoritativeEmail.
    writeAtomicJson(agyFile, {
      email: 'old@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0, reset_time: wk } },
    });
    const afterOldOverwrite = mon.snapshot(now + 2000);
    assert.equal(afterOldOverwrite.email, 'new@example.com');
    assert.equal(afterOldOverwrite.geminiWeekly.remainingPct, 65);
    mon.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('AGY relaunch helpers validate conversation/model, build commands, plan single relaunch, and filter batch candidates', () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  assert.equal(isValidAgyConversationId(convId), true);
  assert.equal(isValidAgyConversationId('not-a-uuid'), false);
  assert.equal(isValidAgyConversationId(''), false);
  assert.equal(isValidAgyModelSlug('gemini-4-neon-high'), true);
  assert.equal(isValidAgyModelSlug('gemini-4-neon-high; rm -rf /'), false);
  assert.equal(isValidAgyModelSlug('bad model'), false);

  assert.equal(
    buildAgyRelaunchCommand({ conversationId: convId }),
    `agy --dangerously-skip-permissions -r ${convId}`,
  );
  assert.equal(
    buildAgyRelaunchCommand({ conversationId: convId, model: 'gemini-4-neon-high' }),
    `agy --dangerously-skip-permissions -r ${convId} --model gemini-4-neon-high`,
  );
  assert.throws(() => buildAgyRelaunchCommand({ conversationId: 'bad' }));
  assert.throws(() => buildAgyRelaunchCommand({ conversationId: convId, model: 'bad model' }));

  // Conversation ID can be resolved from explicit field or transcript path.
  assert.equal(resolveAgyConversationId({ kind: 'agy', transcript: `/home/u/.antigravity/brain/${convId}/.system_generated/logs/transcript_full.jsonl` }), convId);
  // Model slug can be resolved from a slug or mapped from the display footer.
  assert.equal(resolveAgyModelSlug({ model: 'gemini-4-neon-high' }), 'gemini-4-neon-high');
  assert.equal(resolveAgyModelSlug({ model: 'Gemini 4 Neon · high' }), 'gemini-4-neon-high');
  assert.equal(resolveAgyModelSlug({ modelFamily: 'Gemini 4 Carbon', effort: 'high' }), 'gemini-4-carbon-high');
  assert.equal(resolveAgyModelSlug({ model: 'Gemini 4 Neon' }), '');
  assert.equal(resolveAgyModelSlug({ model: 'Gemini Helium · medium' }), 'gemini-helium-medium');
  assert.equal(resolveAgyModelSlug({ model: 'Gemini Helium (Medium)' }), 'gemini-helium-medium');
  assert.equal(resolveAgyModelSlug({ modelFamily: 'Gemini Helium', effort: 'high' }), 'gemini-helium-high');

  const busy = { key: '%1', name: 'a', kind: 'agy', status: 'working', conversationId: convId, model: 'gemini-4-neon-high' };
  assert.deepEqual(planAgyRelaunch(busy), { ok: false, reason: 'working' });
  assert.equal(planAgyRelaunch(busy, { force: true }).ok, true);
  assert.equal(planAgyRelaunch({ kind: 'claude', status: 'idle', conversationId: convId }).reason, 'not-agy');
  assert.equal(planAgyRelaunch({ kind: 'agy', status: 'idle' }).reason, 'invalid-conversation-id');
  assert.equal(planAgyRelaunch({ kind: 'agy', status: 'blocked', conversationId: convId }).ok, true);
  const heliumPlan = planAgyRelaunch({ kind: 'agy', status: 'idle', conversationId: convId, model: 'Gemini Helium · medium' });
  assert.equal(heliumPlan.ok, true);
  assert.equal(heliumPlan.model, 'gemini-helium-medium');
  assert.equal(heliumPlan.command, `agy --dangerously-skip-permissions -r ${convId} --model gemini-helium-medium`);

  const now = 1_000_000;
  const sessions = [
    { key: '%1', name: 'idle-old', kind: 'agy', status: 'idle', statusSince: now - 120_000, transcript: `/x/brain/${convId}/.system_generated/logs/transcript_full.jsonl`, model: 'Gemini 4 Neon · high' },
    { key: '%2', name: 'idle-young', kind: 'agy', status: 'idle', statusSince: now - 5_000, conversationId: convId },
    { key: '%3', name: 'working', kind: 'agy', status: 'working', statusSince: now - 120_000, conversationId: convId },
    { key: '%4', name: 'no-conv', kind: 'agy', status: 'idle', statusSince: now - 120_000 },
    { key: '%5', name: 'claude', kind: 'claude', status: 'idle', statusSince: now - 120_000, conversationId: convId },
    { key: '%6', name: 'background', kind: 'agy', status: 'background', statusSince: now - 120_000, conversationId: convId },
  ];
  const picked = selectRelaunchableAgySessions(sessions, { minAgeSec: 30, now });
  assert.deepEqual(picked.restartable.map((x) => x.key), ['%1']);
  assert.equal(picked.restartable[0].conversationId, convId);
  assert.equal(picked.restartable[0].model, 'gemini-4-neon-high');
  assert.equal(picked.restartable[0].command, `agy --dangerously-skip-permissions -r ${convId} --model gemini-4-neon-high`);
  assert.ok(picked.skipped.some((x) => x.key === '%2' && x.reason === 'too-young'));
  assert.ok(picked.skipped.some((x) => x.key === '%3' && x.reason === 'working'));
  assert.ok(picked.skipped.some((x) => x.key === '%4' && x.reason === 'no-conversation-id'));
  assert.ok(picked.skipped.some((x) => x.key === '%5' && x.reason === 'not-agy'));
  assert.ok(picked.skipped.some((x) => x.key === '%6'));

  const allIdle = selectRelaunchableAgySessions(sessions, { minAgeSec: 0, now });
  assert.deepEqual(allIdle.restartable.map((x) => x.key), ['%1', '%2']);

  const pickedHelium = selectRelaunchableAgySessions([
    { key: '%7', name: 'helium-idle', kind: 'agy', status: 'idle', statusSince: now - 120_000, conversationId: convId, model: 'Gemini Helium · medium' },
  ], { minAgeSec: 30, now });
  assert.equal(pickedHelium.restartable.length, 1);
  assert.equal(pickedHelium.restartable[0].model, 'gemini-helium-medium');
  assert.equal(pickedHelium.restartable[0].command, `agy --dangerously-skip-permissions -r ${convId} --model gemini-helium-medium`);
});
