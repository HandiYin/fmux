import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyRelaunchCoordinator, parseAgyYoloFromCmdline } from '../src/web/agy-relaunch.mjs';
import { SessionQueueManager } from '../src/web/queue.mjs';
import { startWebServer } from '../src/web.mjs';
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
  assert.match(uiHtml, /全量即刻切换 AGY 账号/);
  assert.match(appJs, /\/api\/sessions\/relaunch-agy/);
  assert.match(appJs, /includeAll:\s*true,\s*force:\s*true,\s*refreshQuota:\s*true/);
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

    // 6. Authoritative account switch happens ONLY via live probe (refresh()), never via
    //    stale disk cache replay once authoritativeEmail is already established.
    const otherRaw = {
      email: 'other@example.com',
      plan_tier: 'pro',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.72, reset_time: wkCycle2 },
        'gemini-5h': { remaining_fraction: 0.99, reset_time: h5Cycle1 },
      },
    };
    writeAtomicJson(path.join(stateDir, 'agy-quota-probe.json'), otherRaw);
    const snapDiskIgnored = mon2.snapshot(t0 + 350_000);
    assert.equal(snapDiskIgnored.email, 'dev@example.com');
    mon2.probeAgy = async () => ({ ok: true, raw: otherRaw, mtimeMs: t0 + 360_000 });
    mon2.probeCodex = async () => null;
    const snapSwitched = await mon2.refresh({ force: false });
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
  assert.equal(buildAgyRelaunchCommand({ conversationId: 'bad' }), '');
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

test('QuotaMonitor fires onAccountSwitch only on liveProbe account change and never rolls back on older disk probe', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-switch-cb-'));
  try {
    const switches = [];
    const probeFile = path.join(stateDir, 'agy-quota-probe.json');
    const wk = '2026-12-25T00:00:00.000Z';
    const mon = new QuotaMonitor({
      stateDir,
      autoProbe: false,
      onAccountSwitch: (ev) => switches.push(ev),
    });

    // 1. Cold start via disk probe does not fire onAccountSwitch.
    writeAtomicJson(probeFile, {
      email: 'alice@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.8, reset_time: wk } },
    });
    const tBase = Math.trunc(fs.statSync(probeFile).mtimeMs);
    mon.snapshot(tBase);
    await new Promise((r) => setImmediate(r));
    assert.equal(switches.length, 0);
    assert.equal(mon.authoritativeEmail, 'alice@example.com');

    // 2. Live probe returning same email does not fire.
    mon.probeAgy = async () => ({
      ok: true,
      raw: { email: 'Alice@Example.com', plan_tier: 'pro', quota: { 'gemini-weekly': { remaining_fraction: 0.75, reset_time: wk } } },
      mtimeMs: tBase + 5000,
    });
    mon.probeCodex = async () => null;
    await mon.refresh({ force: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(switches.length, 0);

    // 3. Live probe returning different email fires exactly once with seq=1.
    mon.probeAgy = async () => ({
      ok: true,
      raw: { email: 'bob@example.com', plan_tier: 'ultra', quota: { 'gemini-weekly': { remaining_fraction: 0.99, reset_time: wk } } },
      mtimeMs: tBase + 10_000,
    });
    await mon.refresh({ force: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(switches.length, 1);
    assert.equal(switches[0].seq, 1);
    assert.equal(switches[0].from, 'alice@example.com');
    assert.equal(switches[0].to, 'bob@example.com');

    // 4. Older disk probe must NOT roll authoritativeEmail back to alice@example.com.
    writeAtomicJson(probeFile, {
      email: 'alice@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.1, reset_time: wk } },
    });
    const oldDate = new Date(tBase + 1000);
    fs.utimesSync(probeFile, oldDate, oldDate);
    mon.probeCachedRev = '';
    const afterOldDisk = mon.snapshot(tBase + 20_000);
    assert.equal(afterOldDisk.email, 'bob@example.com');
    assert.equal(mon.authoritativeEmail, 'bob@example.com');
    assert.equal(switches.length, 1);
    mon.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('AgyRelaunchCoordinator handles allowBlocked, PID reuse guard, SIGKILL escalation, pending queue, seq safety, and mutex', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map(),
    policies: new Map(),
    starting: new Set(),
    list() { return [...this.sessions.values()]; },
    async poll() {},
  });
  const sent = [];
  const kills = [];
  const alive = new Set([101, 102, 103, 104]);
  let startMsMap = new Map([[101, 1000], [102, 2000], [103, 3000], [104, 4000]]);
  let reusedCall = 0;

  const coord = new AgyRelaunchCoordinator({
    router: {
      registry,
      tmux: {
        async sendText(key, text, opts) {
          sent.push({ key, text, opts });
        },
      },
      touchAttached() {},
    },
    psParentIsShell: async () => true,
    readProcStartMs: async (pid) => {
      if (pid === 102) {
        reusedCall += 1;
        return reusedCall === 1 ? 2000 : 9999; // Simulate PID reuse before SIGTERM
      }
      return startMsMap.get(pid) || 0;
    },
    pidIsAlive: (pid) => alive.has(pid),
    killPid: (pid, sig) => {
      kills.push({ pid, sig });
      if (pid === 103 && sig === 'SIGTERM') return; // Ignore SIGTERM to test SIGKILL escalation
      alive.delete(pid);
    },
    sleepFn: async () => {},
    termWaitMs: 50,
    killWaitMs: 50,
    shellSettleMs: 0,
    sweepMs: 60_000,
  });

  try {
    // 1. Blocked session succeeds with allowBlocked: true.
    registry.sessions.set('%1', { key: '%1', paneId: '%1', name: 'blk', kind: 'agy', status: 'blocked', agentPid: 101, conversationId: convId, model: 'gemini-helium-medium' });
    const blkRes = await coord.relaunchOne('%1');
    assert.equal(blkRes.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].opts.allowBlocked, true);

    // 2. PID reuse refuses to send SIGTERM.
    registry.sessions.set('%2', { key: '%2', paneId: '%2', name: 'reuse', kind: 'agy', status: 'idle', agentPid: 102, conversationId: convId });
    const reuseRes = await coord.relaunchOne('%2');
    assert.equal(reuseRes.ok, false);
    assert.equal(reuseRes.reason, 'pid-reused');
    assert.equal(kills.some((k) => k.pid === 102), false);

    // 3. force=true escalates to SIGKILL when SIGTERM times out.
    registry.sessions.set('%3', { key: '%3', paneId: '%3', name: 'stubborn', kind: 'agy', status: 'working', agentPid: 103, conversationId: convId });
    const forceRes = await coord.relaunchOne('%3', { force: true });
    assert.equal(forceRes.ok, true);
    assert.deepEqual(kills.filter((k) => k.pid === 103), [{ pid: 103, sig: 'SIGTERM' }, { pid: 103, sig: 'SIGKILL' }]);

    // 4. handleAccountSwitch immediately relaunches non-working and queues working; working->idle auto-relaunches.
    alive.add(104);
    registry.sessions.set('%4', { key: '%4', paneId: '%4', name: 'busy', kind: 'agy', status: 'working', agentPid: 104, conversationId: convId });
    const sw = await coord.handleAccountSwitch({ seq: 2, from: 'a@x', to: 'b@x', at: Date.now() });
    assert.ok(sw.queued.some((x) => x.key === '%4'));
    assert.equal(coord.pendingSwitch.get('%4')?.seq, 2);

    // Older completion seq=1 must NOT clear pending seq=2.
    coord._clearPendingIfCovered('%4', { seq: 1 });
    assert.equal(coord.pendingSwitch.has('%4'), true);

    // Transition working -> idle triggers automatic relaunch and clears pending.
    registry.sessions.get('%4').status = 'idle';
    registry.emit('status', registry.sessions.get('%4'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.some((s) => s.key === '%4' && s.opts.allowBlocked === true), true);
    assert.equal(coord.pendingSwitch.has('%4'), false);

    // 5. Concurrent calls for the same key are mutually exclusive.
    coord.inFlight.add('%1');
    const busyLock = await coord.relaunchOne('%1');
    assert.equal(busyLock.ok, false);
    assert.equal(busyLock.reason, 'relaunch-in-progress');
    coord.inFlight.delete('%1');
  } finally {
    coord.close();
  }
});

test('POST /api/sessions/relaunch-agy enforces same-origin check and preserves default idle-only compatibility', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map([
      ['%1', { key: '%1', paneId: '%1', name: 'working-s', kind: 'agy', status: 'working', agentPid: 999999, conversationId: convId }],
    ]),
    policies: new Map(),
    list() { return [...this.sessions.values()]; },
    async poll() {},
  });
  const router = {
    registry,
    api: { status: async () => ({ ok: true }) },
    tmux: { async sendText() {} },
    touchAttached() {},
  };
  const srv = await startWebServer({
    router,
    cfg: {
      stateDir: '/nonexistent',
      agents: { agy: { flags: '--dangerously-skip-permissions' } },
      web: { host: '127.0.0.1', port: 0, quotaProbe: false },
    },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    // Cross-origin POST is rejected with 403.
    const cross = await fetch(`${base}/api/sessions/relaunch-agy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({}),
    });
    assert.equal(cross.status, 403);

    // Same-origin default POST skips working session (backward compat).
    const same = await fetch(`${base}/api/sessions/relaunch-agy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Fmux-Request': '1' },
      body: JSON.stringify({}),
    });
    assert.equal(same.status, 200);
    const body = await same.json();
    assert.equal(body.ok, true);
    assert.equal(body.restarted.length, 0);
    assert.ok(body.skipped.some((x) => x.key === '%1' && x.reason === 'working'));
    assert.equal(Array.isArray(body.queued), true);
    assert.equal(typeof body.pendingSwitchCount, 'number');
  } finally {
    await srv.close();
  }
});

test('QuotaMonitor concurrent snapshot() during refresh does not swallow onAccountSwitch and rejects same-ms stale probe', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-race-'));
  try {
    const switches = [];
    const probeFile = path.join(stateDir, 'agy-quota-probe.json');
    const wk = '2026-12-25T00:00:00.000Z';
    const t0 = Date.now() - 5000;
    writeAtomicJson(probeFile, {
      email: 'alice@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.8, reset_time: wk } },
    });
    const mon = new QuotaMonitor({
      stateDir,
      autoProbe: false,
      onAccountSwitch: (ev) => switches.push(ev),
    });
    mon.snapshot(t0);
    assert.equal(mon.authoritativeEmail, 'alice@example.com');

    // Simulate slow Codex probe while AGY probe completes early and triggers concurrent snapshot().
    let resolveCodex;
    mon.probeCodex = () => new Promise((r) => { resolveCodex = r; });
    mon.probeAgy = async () => {
      const bobRaw = {
        email: 'bob@example.com',
        plan_tier: 'ultra',
        quota: { 'gemini-weekly': { remaining_fraction: 0.99, reset_time: wk } },
      };
      writeAtomicJson(probeFile, bobRaw);
      mon.probeCachedRev = '';
      // Concurrent snapshot() while refresh is still waiting on Codex.
      mon.snapshot(t0 + 2000);
      return { ok: true, raw: bobRaw, mtimeMs: t0 + 2000 };
    };
    const refreshP = mon.refresh({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    // Must already have switched and emitted onAccountSwitch BEFORE Codex resolves.
    assert.equal(mon.authoritativeEmail, 'bob@example.com');
    assert.equal(switches.length, 1);
    assert.equal(switches[0].from, 'alice@example.com');
    assert.equal(switches[0].to, 'bob@example.com');
    resolveCodex(null);
    await refreshP;

    // Same-millisecond stale probe (mtimeMs === bestAgy.updatedAt) must NOT roll back authoritativeEmail.
    const sameMs = mon.bestAgy.updatedAt;
    writeAtomicJson(probeFile, {
      email: 'alice@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.1, reset_time: wk } },
    });
    fs.utimesSync(probeFile, new Date(sameMs), new Date(sameMs));
    mon.probeCachedRev = '';
    const afterSameMs = mon.snapshot(sameMs + 1000);
    assert.equal(afterSameMs.email, 'bob@example.com');
    assert.equal(mon.authoritativeEmail, 'bob@example.com');
    assert.equal(switches.length, 1);
    mon.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('AgyRelaunchCoordinator enforces pre-SIGTERM working recheck, pre-SIGKILL parent shell check, seq=9 preservation, in-flight queueing, sweep fault isolation, capture(), and cmdline yolo fallback', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map(),
    policies: new Map(), // intentionally empty to test cmdline fallback
    starting: new Set(),
    list() { return [...this.sessions.values()]; },
    async poll() {},
  });
  const sent = [];
  const kills = [];
  const alive = new Set([201, 202, 203, 204, 205]);
  let shellChecks = new Map();
  let procArgsMap = new Map([
    [201, `agy\0-r\0${convId}\0`],
    [202, `agy\0--dangerously-skip-permissions\0-r\0${convId}\0`],
    [203, `agy\0-r\0${convId}\0`], // non-yolo!
    [204, `agy\0--dangerously-skip-permissions\0-r\0${convId}\0`],
    [205, `agy\0--dangerously-skip-permissions\0-r\0${convId}\0`],
  ]);
  let capturedKeys = [];
  let releaseMidFlight;
  const midFlightGate = new Promise((r) => { releaseMidFlight = r; });

  const coord = new AgyRelaunchCoordinator({
    router: {
      registry,
      tmux: {
        async sendText(key, text, opts) {
          sent.push({ key, text, opts });
        },
        async capture(key) {
          capturedKeys.push(key);
          if (key === '%5') return 'Error: Individual quota reached';
          return 'still working';
        },
      },
      touchAttached() {},
    },
    psParentIsShell: async (pid) => {
      const c = (shellChecks.get(pid) || 0) + 1;
      shellChecks.set(pid, c);
      if (pid === 201 && c === 1) {
        // Flip session to working right before SIGTERM during non-force relaunch.
        registry.sessions.get('%1').status = 'working';
      }
      if (pid === 202 && c === 2) {
        // Parent shell check fails immediately before SIGKILL.
        return false;
      }
      return true;
    },
    readProcStartMs: async (pid) => pid * 100,
    readProcArgs: async (pid) => procArgsMap.get(pid) || '',
    pidIsAlive: (pid) => alive.has(pid),
    killPid: (pid, sig) => {
      kills.push({ pid, sig });
      if (pid === 202 && sig === 'SIGTERM') return; // force SIGKILL path
      alive.delete(pid);
    },
    sleepFn: async () => {},
    termWaitMs: 30,
    killWaitMs: 30,
    shellSettleMs: 0,
    sweepMs: 60_000,
  });

  try {
    // 1. Non-force relaunch aborts if session becomes working before SIGTERM.
    registry.sessions.set('%1', { key: '%1', paneId: '%1', name: 'flip', kind: 'agy', status: 'idle', agentPid: 201, conversationId: convId });
    const flipRes = await coord.relaunchOne('%1', { force: false });
    assert.equal(flipRes.ok, false);
    assert.equal(flipRes.reason, 'working');
    assert.equal(kills.some((k) => k.pid === 201), false);

    // 2. SIGKILL aborts if parent shell check fails right before kill.
    registry.sessions.set('%2', { key: '%2', paneId: '%2', name: 'shellgone', kind: 'agy', status: 'working', agentPid: 202, conversationId: convId });
    const sgRes = await coord.relaunchOne('%2', { force: true });
    assert.equal(sgRes.ok, false);
    assert.equal(sgRes.reason, 'parent-not-shell');
    assert.deepEqual(kills.filter((k) => k.pid === 202), [{ pid: 202, sig: 'SIGTERM' }]);

    // 3. Missing launchPolicy reads cmdline and preserves non-yolo (no --dangerously-skip-permissions).
    registry.sessions.set('%3', { key: '%3', paneId: '%3', name: 'nonyolo', kind: 'agy', status: 'idle', agentPid: 203, conversationId: convId });
    const nyRes = await coord.relaunchOne('%3');
    assert.equal(nyRes.ok, true);
    const nySent = sent.find((s) => s.key === '%3');
    assert.ok(nySent);
    assert.equal(nySent.text.includes('--dangerously-skip-permissions'), false);

    // 4. force(seq=0) completion does NOT delete a newer seq=9 queued mid-flight; in-flight switch queues into pendingSwitch.
    registry.sessions.set('%4', { key: '%4', paneId: '%4', name: 'inflight', kind: 'agy', status: 'idle', agentPid: 204, conversationId: convId });
    const origKill = coord.killPid;
    coord.killPid = (pid, sig) => {
      if (pid === 204) {
        return origKill(pid, sig);
      }
      return origKill(pid, sig);
    };
    const origSleep = coord.sleepFn;
    coord.shellSettleMs = 10;
    let firstSleep = true;
    coord.sleepFn = async () => {
      if (firstSleep) {
        firstSleep = false;
        // New account switch seq=9 arrives while %4 is inFlight!
        await coord.handleAccountSwitch({ seq: 9, from: 'a@x', to: 'c@x', at: Date.now() });
        await midFlightGate;
      }
      return origSleep();
    };
    const p4 = coord.relaunchOne('%4', { force: true, seq: 0 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(coord.pendingSwitch.get('%4')?.seq, 9, 'in-flight session must queue new switch seq=9');
    releaseMidFlight();
    const r4 = await p4;
    assert.equal(r4.ok, true);
    assert.equal(coord.pendingSwitch.get('%4')?.seq, 9, 'force(seq=0) completion must NOT erase newer seq=9');
    coord.sleepFn = origSleep;
    coord.shellSettleMs = 0;

    // 5. sweepPending isolates throwing item and uses tmux.capture() to detect quota-exhausted working screen.
    registry.sessions.set('%5', { key: '%5', paneId: '%5', name: 'quota-screen', kind: 'agy', status: 'working', agentPid: 205, conversationId: convId });
    coord.pendingSwitch.set('%bad', { seq: 1, queuedAt: Date.now(), retries: 0, nextRetryAt: 0 });
    coord.pendingSwitch.set('%5', { seq: 10, queuedAt: Date.now(), retries: 0, nextRetryAt: 0 });
    const origTry = coord._tryPendingOne.bind(coord);
    coord._tryPendingOne = async (k) => {
      if (k === '%bad') throw new Error('boom');
      return origTry(k);
    };
    await coord._sweepPending();
    assert.ok(capturedKeys.includes('%5'), 'sweepPending must call tmux.capture() for working sessions');
    assert.ok(sent.some((s) => s.key === '%5' && s.opts.allowBlocked === true), 'quota-exhausted screen must trigger force relaunch');
    assert.equal(coord.pendingSwitch.has('%5'), false);
  } finally {
    coord.close();
  }
});

test('HTTP POST /api/session/:key/relaunch returns 400 for shell/missing-id and POST /send returns 409 while relaunching', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const child = spawn('bash', ['-c', 'node -e "process.on(\'SIGTERM\',()=>setTimeout(()=>process.exit(0),350));setInterval(()=>{},1000)" ; true'], {
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 120));
  const psKids = await new Promise((resolve) => {
    const p = spawn('ps', ['--ppid', String(child.pid), '-o', 'pid='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (c) => { out += c.toString(); });
    p.on('close', () => resolve(Number(out.trim().split(/\s+/)[0]) || 0));
  });

  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map([
      ['%shell', { key: '%shell', paneId: '%shell', name: 'sh', kind: 'shell', status: 'shell' }],
      ['%noid', { key: '%noid', paneId: '%noid', name: 'noid', kind: 'agy', status: 'idle', agentPid: 0 }],
      ['%live', { key: '%live', paneId: '%live', name: 'live', kind: 'agy', status: 'idle', agentPid: psKids, conversationId: convId }],
    ]),
    policies: new Map([['%live', '--dangerously-skip-permissions']]),
    list() { return [...this.sessions.values()]; },
    resolve(k) { return this.sessions.get(k) || null; },
    async poll() {},
  });
  const router = {
    registry,
    api: { status: async () => ({ ok: true }) },
    tmux: { async sendText() {} },
    touchAttached() {},
  };
  const srv = await startWebServer({
    router,
    cfg: {
      stateDir: '/nonexistent',
      agents: { agy: { flags: '--dangerously-skip-permissions' } },
      web: { host: '127.0.0.1', port: 0, quotaProbe: false },
    },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const hdrs = { 'Content-Type': 'application/json', Origin: base, 'X-Fmux-Request': '1' };

    const shRes = await fetch(`${base}/api/session/${encodeURIComponent('%shell')}/relaunch`, {
      method: 'POST', headers: hdrs, body: JSON.stringify({}),
    });
    assert.equal(shRes.status, 400);

    const noIdRes = await fetch(`${base}/api/session/${encodeURIComponent('%noid')}/relaunch`, {
      method: 'POST', headers: hdrs, body: JSON.stringify({}),
    });
    assert.equal(noIdRes.status, 400);

    if (psKids > 0) {
      const relaunchP = fetch(`${base}/api/session/${encodeURIComponent('%live')}/relaunch`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({}),
      });
      await new Promise((r) => setTimeout(r, 80));
      const sendRes = await fetch(`${base}/api/session/${encodeURIComponent('%live')}/send`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(sendRes.status, 409);
      const sendBody = await sendRes.json();
      assert.equal(sendBody.reason, 'relaunch-in-progress');
      const handoffRes = await fetch(`${base}/api/session/${encodeURIComponent('%live')}/handoff`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ action: 'launch', brief: 'continue work' }),
      });
      assert.equal(handoffRes.status, 409);
      const handoffBody = await handoffRes.json();
      assert.equal(handoffBody.reason, 'relaunch-in-progress');
      const relRes = await relaunchP;
      assert.equal(relRes.status, 200);
    }
  } finally {
    await srv.close();
    try { child.kill('SIGKILL'); } catch {}
  }
});

test('T-96 regressions: queue blocks during relaunch & drains on ready, full-field pre-signal & capture recheck, NUL cmdline yolo, and legacy quota bool', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';

  // 1. NUL-delimited cmdline parser never treats flag text inside -i prompt as yolo=true.
  assert.equal(parseAgyYoloFromCmdline('agy\0--dangerously-skip-permissions\0-r\0' + convId + '\0'), true);
  assert.equal(parseAgyYoloFromCmdline('agy\0-i\0please pass --dangerously-skip-permissions\0'), false);
  assert.equal(parseAgyYoloFromCmdline('agy\0--prompt=--dangerously-skip-permissions\0'), false);
  assert.equal(parseAgyYoloFromCmdline('agy\0--\0--dangerously-skip-permissions\0'), false);

  // 2. Real coord.relaunchOne() keeps isRelaunching===true through awaitingReady so shell/turn_end
  //    does NOT flush queued msg to shell; once new agy PID settles to idle, drain() delivers to new agy.
  const delivered = [];
  const alive = new Set([301, 302, 303, 304]);
  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map([
      ['%q1', { key: '%q1', paneId: '%q1', name: 'q1', kind: 'agy', status: 'idle', agentPid: 301, conversationId: convId }],
    ]),
    policies: new Map(),
    starting: new Set(),
    list() { return [...this.sessions.values()]; },
    async poll() {},
    commit() {},
  });
  let qm = null;
  const qCoord = new AgyRelaunchCoordinator({
    router: { registry, tmux: { async sendText() {} }, touchAttached() {} },
    onRelaunchReady: (s) => { void qm.drain(s.key); },
    psParentIsShell: async () => true,
    readProcStartMs: async (pid) => pid * 10,
    readProcCmdline: async () => `agy\0-r\0${convId}\0`,
    pidIsAlive: (pid) => alive.has(pid),
    killPid: (pid) => { alive.delete(pid); },
    sleepFn: async () => {},
    shellSettleMs: 0,
    sweepMs: 60_000,
  });
  qm = new SessionQueueManager({
    router: {
      registry,
      tmux: {},
      deliver: async (s, text) => { delivered.push({ key: s.key, kind: s.kind, pid: s.agentPid, text }); return true; },
    },
    broadcast() {},
    stateDir: '/nonexistent',
    isRelaunching: (k) => qCoord.isRelaunching(k),
  });
  qm.get('%q1').items.push({ id: 'q-1', text: 'queued msg', state: 'queued', createdAt: Date.now() });
  const qRel = await qCoord.relaunchOne('%q1');
  assert.equal(qRel.ok, true);
  assert.equal(qCoord.isRelaunching('%q1'), true, 'awaitingReady must keep isRelaunching true until new agy PID is ready');
  // Simulate transient shell state + turn_end during boot window.
  registry.sessions.get('%q1').kind = 'shell';
  registry.sessions.get('%q1').status = 'idle';
  registry.sessions.get('%q1').agentPid = 0;
  registry.emit('turn_end', registry.sessions.get('%q1'));
  await qm.maybeFlush(registry.sessions.get('%q1'));
  assert.equal(delivered.length, 0, 'must NOT flush queued msg into shell during awaitingReady');
  // Now new agy PID 401 starts and becomes idle.
  registry.sessions.get('%q1').kind = 'agy';
  registry.sessions.get('%q1').status = 'idle';
  registry.sessions.get('%q1').agentPid = 401;
  registry.emit('status', registry.sessions.get('%q1'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(qCoord.isRelaunching('%q1'), false);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].kind, 'agy');
  assert.equal(delivered[0].pid, 401);
  assert.equal(delivered[0].text, 'queued msg');
  qCoord.close();

  // 3. Same pane changing PID or entering starting aborts before SIGTERM; capture() drift aborts without killing new instance.
  const kills = [];
  const coord = new AgyRelaunchCoordinator({
    router: {
      registry,
      tmux: {
        async sendText() {},
        async capture(k) {
          if (k === '%c1') {
            // Pane instance & PID changed while capture() was in flight!
            registry.sessions.set('%c1', {
              key: '%c1', paneId: '%c1', paneInstanceId: 'inst-NEW', name: 'c1', kind: 'agy', status: 'working', agentPid: 999, conversationId: convId,
            });
            return 'Error: Individual quota reached';
          }
          return '';
        },
      },
      touchAttached() {},
    },
    psParentIsShell: async (pid) => {
      if (pid === 302) registry.sessions.get('%p1').agentPid = 888;
      if (pid === 303) registry.starting.add('%s1');
      return true;
    },
    readProcStartMs: async (pid) => pid * 10,
    readProcCmdline: async () => `agy\0-r\0${convId}\0`,
    pidIsAlive: () => true,
    killPid: (pid, sig) => { kills.push({ pid, sig }); },
    sleepFn: async () => {},
    sweepMs: 60_000,
  });
  try {
    registry.sessions.set('%p1', { key: '%p1', paneId: '%p1', name: 'p1', kind: 'agy', status: 'idle', agentPid: 302, conversationId: convId });
    const p1Res = await coord.relaunchOne('%p1');
    assert.equal(p1Res.ok, false);
    assert.equal(p1Res.reason, 'pid-changed');
    assert.equal(kills.some((k) => k.pid === 302), false);

    registry.sessions.set('%s1', { key: '%s1', paneId: '%s1', name: 's1', kind: 'agy', status: 'idle', agentPid: 303, conversationId: convId });
    const s1Res = await coord.relaunchOne('%s1');
    assert.equal(s1Res.ok, false);
    assert.equal(s1Res.reason, 'starting');
    assert.equal(kills.some((k) => k.pid === 303), false);

    registry.sessions.set('%c1', {
      key: '%c1', paneId: '%c1', paneInstanceId: 'inst-OLD', name: 'c1', kind: 'agy', status: 'working', agentPid: 304, conversationId: convId,
    });
    coord.pendingSwitch.set('%c1', { seq: 5, paneInstanceId: 'inst-OLD', queuedAt: Date.now(), retries: 0, nextRetryAt: 0 });
    await coord._tryPendingOne('%c1');
    assert.equal(kills.some((k) => k.pid === 999 || k.pid === 304), false, 'capture drift must not kill old or new instance');
  } finally {
    coord.close();
  }

  // 4. QuotaMonitor legacy boolean probeAgy return path uses liveProbe: false and never emits onAccountSwitch.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-quota-legacy-bool-'));
  try {
    const switches = [];
    const wk = '2026-12-25T00:00:00.000Z';
    const mon = new QuotaMonitor({
      stateDir,
      autoProbe: false,
      onAccountSwitch: (ev) => switches.push(ev),
    });
    writeAtomicJson(path.join(stateDir, 'agy-quota-probe.json'), {
      email: 'alice@example.com',
      plan_tier: 'pro',
      quota: { 'gemini-weekly': { remaining_fraction: 0.8, reset_time: wk } },
    });
    mon.snapshot(Date.now());
    assert.equal(mon.authoritativeEmail, 'alice@example.com');
    writeAtomicJson(path.join(stateDir, 'agy-quota.json'), {
      email: 'bob@example.com',
      plan_tier: 'ultra',
      quota: { 'gemini-weekly': { remaining_fraction: 0.99, reset_time: wk } },
    });
    mon.probeAgy = async () => true; // legacy boolean return
    mon.probeCodex = async () => null;
    await mon.refresh({ force: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(mon.authoritativeEmail, 'alice@example.com', 'legacy boolean return must not overwrite authoritativeEmail');
    assert.equal(switches.length, 0, 'legacy boolean return path must not fire liveProbe onAccountSwitch');
    // Subsequent live probe returning alice@example.com must NOT emit a spurious switch event.
    mon.probeAgy = async () => ({
      ok: true,
      raw: { email: 'alice@example.com', plan_tier: 'pro', quota: { 'gemini-weekly': { remaining_fraction: 0.7, reset_time: wk } } },
      mtimeMs: Date.now() + 1000,
    });
    await mon.refresh({ force: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(switches.length, 0);
    mon.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('T-100 regressions: awaitingNewAgy blocks queue delivery to bare shell after send failure or 15s poll timeout until new AGY is ready', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const alive = new Set([501, 502]);
  const delivered = [];
  let nowVal = 1_000_000;
  let failSend = true;

  const registry = Object.assign(new EventEmitter(), {
    sessions: new Map([
      ['%f1', { key: '%f1', paneId: '%f1', name: 'fail-send', kind: 'agy', status: 'idle', agentPid: 501, conversationId: convId }],
      ['%t1', { key: '%t1', paneId: '%t1', name: 'timeout-shell', kind: 'agy', status: 'idle', agentPid: 502, conversationId: convId }],
    ]),
    policies: new Map(),
    starting: new Set(),
    list() { return [...this.sessions.values()]; },
    async poll() {},
    commit() {},
  });

  let qm = null;
  const coord = new AgyRelaunchCoordinator({
    router: {
      registry,
      tmux: {
        async sendText() {
          if (failSend) throw new Error('tmux send failed');
        },
      },
      touchAttached() {},
    },
    onRelaunchReady: (s) => { void qm.drain(s.key); },
    psParentIsShell: async () => true,
    readProcStartMs: async (pid) => pid * 10,
    readProcCmdline: async () => `agy\0-r\0${convId}\0`,
    pidIsAlive: (pid) => alive.has(pid),
    killPid: (pid) => { alive.delete(pid); },
    sleepFn: async () => {},
    nowFn: () => nowVal,
    shellSettleMs: 0,
    sweepMs: 60_000,
  });

  qm = new SessionQueueManager({
    router: {
      registry,
      tmux: {},
      deliver: async (s, text) => { delivered.push({ key: s.key, kind: s.kind, pid: s.agentPid, text }); return true; },
    },
    broadcast() {},
    stateDir: '/nonexistent',
    isRelaunching: (k) => coord.isQueueDeliveryBlocked(k),
  });

  try {
    // 1. sendText throws -> awaitingNewAgy stays active -> subsequent shell event must NOT deliver queued msg.
    qm.get('%f1').items.push({ id: 'q-f1', text: 'must-not-hit-shell', state: 'queued', createdAt: nowVal });
    const f1Res = await coord.relaunchOne('%f1');
    assert.equal(f1Res.ok, false);
    assert.match(f1Res.reason, /^send-failed:/);
    assert.equal(coord.isQueueDeliveryBlocked('%f1'), true);
    registry.sessions.get('%f1').kind = 'shell';
    registry.sessions.get('%f1').status = 'idle';
    registry.sessions.get('%f1').agentPid = 0;
    registry.emit('status', registry.sessions.get('%f1'));
    await qm.maybeFlush(registry.sessions.get('%f1'));
    assert.equal(delivered.filter((d) => d.key === '%f1').length, 0);

    // 2. 15s poll timeout clears awaitingReady (so manual relaunch isn't stuck),
    //    but keeps awaitingNewAgy so blocked->shell event still must NOT deliver to shell.
    failSend = false;
    qm.get('%t1').items.push({ id: 'q-t1', text: 'original-agy-msg', state: 'queued', createdAt: nowVal });
    const t1Res = await coord.relaunchOne('%t1');
    assert.equal(t1Res.ok, true);
    assert.equal(coord.isRelaunching('%t1'), true);
    assert.equal(coord.isQueueDeliveryBlocked('%t1'), true);

    registry.sessions.get('%t1').kind = 'shell';
    registry.sessions.get('%t1').status = 'blocked';
    registry.sessions.get('%t1').agentPid = 0;
    // Advance clock past 15s timeout and wait for one poll tick.
    nowVal += 20_000;
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(coord.isRelaunching('%t1'), false, 'active poll window must stop after 15s timeout');
    assert.equal(coord.isQueueDeliveryBlocked('%t1'), true, 'awaitingNewAgy must survive 15s timeout');

    registry.sessions.get('%t1').status = 'idle';
    registry.emit('status', registry.sessions.get('%t1'));
    await qm.maybeFlush(registry.sessions.get('%t1'));
    assert.equal(delivered.filter((d) => d.key === '%t1').length, 0, 'blocked->shell after timeout must not leak to shell');

    // 3. Enqueueing another message while still shell triggers 800ms deferred flush -> STILL must NOT hit shell;
    //    once a new AGY PID (602) becomes idle on the same pane, queue drains cleanly to PID 602.
    await qm.enqueueOrSend(registry.sessions.get('%t1'), 'second-msg', { immediate: false });
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(delivered.filter((d) => d.key === '%t1').length, 0, '800ms deferred flush must not leak to shell');

    registry.sessions.get('%t1').kind = 'agy';
    registry.sessions.get('%t1').status = 'idle';
    registry.sessions.get('%t1').agentPid = 602;
    registry.emit('status', registry.sessions.get('%t1'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(coord.isQueueDeliveryBlocked('%t1'), false);
    const t1Delivered = delivered.filter((d) => d.key === '%t1');
    assert.equal(t1Delivered.length, 1);
    assert.equal(t1Delivered[0].kind, 'agy');
    assert.equal(t1Delivered[0].pid, 602);
    assert.equal(t1Delivered[0].text, 'original-agy-msg');
  } finally {
    qm.clearFlushTimer('%f1');
    qm.clearFlushTimer('%t1');
    coord.close();
  }
});

test('T-102 regressions: persisted relaunchGuard survives pane swap and full coordinator/queue restart until new AGY is ready', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t102-queue-guard-'));
  try {
    const alive = new Set([701, 702]);
    const delivered = [];
    const registry1 = Object.assign(new EventEmitter(), {
      sessions: new Map([
        ['%swap', { key: '%swap', paneId: '%paneA', name: 'swap-s', kind: 'agy', status: 'idle', agentPid: 701, conversationId: convId }],
        ['%rst', { key: '%rst', paneId: '%paneR', name: 'rst-s', kind: 'agy', status: 'idle', agentPid: 702, conversationId: convId }],
      ]),
      policies: new Map(),
      starting: new Set(),
      list() { return [...this.sessions.values()]; },
      async poll() {},
      commit() {},
    });

    let qm1 = null;
    const coord1 = new AgyRelaunchCoordinator({
      router: {
        registry: registry1,
        tmux: { async sendText() { throw new Error('send failed'); } },
        touchAttached() {},
      },
      setQueueGuard: (k, g) => qm1.setRelaunchGuard(k, g),
      clearQueueGuard: (k) => qm1.clearRelaunchGuard(k),
      onRelaunchReady: (s) => { void qm1.drain(s.key); },
      psParentIsShell: async () => true,
      readProcStartMs: async (pid) => pid * 10,
      readProcCmdline: async () => `agy\0-r\0${convId}\0`,
      pidIsAlive: (pid) => alive.has(pid),
      killPid: (pid) => { alive.delete(pid); },
      sleepFn: async () => {},
      shellSettleMs: 0,
      sweepMs: 60_000,
    });
    qm1 = new SessionQueueManager({
      router: {
        registry: registry1,
        tmux: {},
        deliver: async (s, text) => { delivered.push({ key: s.key, paneId: s.paneId, kind: s.kind, pid: s.agentPid, text }); return true; },
      },
      broadcast() {},
      stateDir,
      isRelaunching: (k) => coord1.isQueueDeliveryBlocked(k),
    });

    // 1. Same logical session swaps to a different paneId (%paneB) as shell during relaunch:
    //    guard MUST stay active and MUST NOT deliver to %paneB shell.
    qm1.get('%swap').items.push({ id: 'q-s1', text: 'swap-protected', state: 'queued', createdAt: Date.now() });
    const swapRes = await coord1.relaunchOne('%swap');
    assert.equal(swapRes.ok, false);
    registry1.sessions.get('%swap').paneId = '%paneB';
    registry1.sessions.get('%swap').kind = 'shell';
    registry1.sessions.get('%swap').status = 'idle';
    registry1.sessions.get('%swap').agentPid = 0;
    registry1.emit('status', registry1.sessions.get('%swap'));
    registry1.emit('turn_end', registry1.sessions.get('%swap'));
    await qm1.maybeFlush(registry1.sessions.get('%swap'));
    assert.equal(delivered.filter((d) => d.key === '%swap').length, 0, 'pane swap must NOT drop relaunchGuard or deliver to new shell');
    assert.equal(qm1.isRelaunchGuardBlocking('%swap', registry1.sessions.get('%swap')), true);

    // 2. Relaunch send fails -> persist queues.json -> close & recreate queueMgr + coordinator.
    qm1.get('%rst').items.push({ id: 'q-r1', text: 'persisted-agy-msg', state: 'queued', createdAt: Date.now() });
    const rstRes = await coord1.relaunchOne('%rst');
    assert.equal(rstRes.ok, false);
    qm1.save();
    qm1.clearFlushTimer('%swap');
    qm1.clearFlushTimer('%rst');
    coord1.close();

    const queuesDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'queues.json'), 'utf8'));
    const rstDiskEntry = Object.values(queuesDisk.queues).find((e) => e?.relaunchGuard?.paneId === '%paneR');
    assert.deepEqual(rstDiskEntry?.relaunchGuard, { targetKind: 'agy', paneId: '%paneR', oldPid: 702 });

    // Simulated daemon restart with fresh empty coordinator and disk-loaded queueMgr while pane is still shell.
    const registry2 = Object.assign(new EventEmitter(), {
      sessions: new Map([
        ['%rst', { key: '%rst', paneId: '%paneR', name: 'rst-s', kind: 'shell', status: 'idle', agentPid: 0 }],
      ]),
      policies: new Map(),
      starting: new Set(),
      list() { return [...this.sessions.values()]; },
      async poll() {},
      commit() {},
    });
    let qm2 = null;
    const coord2 = new AgyRelaunchCoordinator({
      router: { registry: registry2, tmux: { async sendText() {} }, touchAttached() {} },
      setQueueGuard: (k, g) => qm2.setRelaunchGuard(k, g),
      clearQueueGuard: (k) => qm2.clearRelaunchGuard(k),
      onRelaunchReady: (s) => { void qm2.drain(s.key); },
      sweepMs: 60_000,
    });
    qm2 = new SessionQueueManager({
      router: {
        registry: registry2,
        tmux: {},
        deliver: async (s, text) => { delivered.push({ key: s.key, paneId: s.paneId, kind: s.kind, pid: s.agentPid, text }); return true; },
      },
      broadcast() {},
      stateDir,
      isRelaunching: (k) => coord2.isQueueDeliveryBlocked(k),
    });

    // Enqueue a new message while still shell (triggers 800ms deferred flush) -> MUST STILL BE BLOCKED by persisted guard!
    await qm2.enqueueOrSend(registry2.sessions.get('%rst'), 'after-restart-msg', { immediate: false });
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(delivered.filter((d) => d.key === '%rst').length, 0, 'persisted relaunchGuard must block 800ms deferred flush to shell after restart');

    // Once same pane (%paneR) brings up new AGY PID 802 in idle state, guard clears and drains cleanly.
    registry2.sessions.get('%rst').kind = 'agy';
    registry2.sessions.get('%rst').status = 'idle';
    registry2.sessions.get('%rst').agentPid = 802;
    await qm2.drain('%rst');
    const rstDelivered = delivered.filter((d) => d.key === '%rst');
    assert.equal(rstDelivered.length, 1);
    assert.equal(rstDelivered[0].kind, 'agy');
    assert.equal(rstDelivered[0].pid, 802);
    assert.equal(rstDelivered[0].text, 'persisted-agy-msg');

    qm2.clearFlushTimer('%rst');
    coord2.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('T-104 regressions: repeat relaunch hydrates before guard save and rejects cross-pane guard mismatch before SIGTERM', async () => {
  const convId = '46bb36cb-e450-4407-8515-42f82eea482d';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t104-repeat-'));
  try {
    // --- Case 1: Pane A send fails -> swap to Pane B -> restart -> relaunch Pane B rejected before SIGTERM ---
    const alive1 = new Set([901, 902]);
    const kills1 = [];
    const delivered1 = [];
    const regA = Object.assign(new EventEmitter(), {
      sessions: new Map([
        ['%s', { key: '%s', paneId: '%paneA', name: 'sess-ab', kind: 'agy', status: 'idle', agentPid: 901, conversationId: convId }],
      ]),
      policies: new Map(),
      starting: new Set(),
      list() { return [...this.sessions.values()]; },
      async poll() {},
      commit() {},
    });
    let qmA = null;
    const coordA = new AgyRelaunchCoordinator({
      router: {
        registry: regA,
        tmux: { async sendText() { throw new Error('send failed'); } },
        touchAttached() {},
      },
      setQueueGuard: (k, g) => qmA.setRelaunchGuard(k, g),
      clearQueueGuard: (k) => qmA.clearRelaunchGuard(k),
      onRelaunchReady: (s) => { void qmA.drain(s.key); },
      psParentIsShell: async () => true,
      readProcStartMs: async (pid) => pid * 10,
      readProcCmdline: async () => `agy\0-r\0${convId}\0`,
      pidIsAlive: (pid) => alive1.has(pid),
      killPid: (pid, sig) => { kills1.push({ pid, sig }); alive1.delete(pid); },
      sleepFn: async () => {},
      shellSettleMs: 0,
      sweepMs: 60_000,
    });
    qmA = new SessionQueueManager({
      router: { registry: regA, tmux: {}, deliver: async (s, t) => { delivered1.push({ paneId: s.paneId, t }); return true; } },
      broadcast() {},
      stateDir,
      isRelaunching: (k) => coordA.isQueueDeliveryBlocked(k),
    });
    qmA.get('%s').items.push({ id: 'q-a1', text: 'paneA-secret-msg', state: 'queued', createdAt: Date.now() });
    const resA = await coordA.relaunchOne('%s');
    assert.equal(resA.ok, false);
    qmA.save();
    coordA.close();

    // Restart with same logical session now on %paneB with PID 902.
    const regB = Object.assign(new EventEmitter(), {
      sessions: new Map([
        ['%s', { key: '%s', paneId: '%paneB', name: 'sess-ab', kind: 'agy', status: 'idle', agentPid: 902, conversationId: convId }],
      ]),
      policies: new Map(),
      starting: new Set(),
      list() { return [...this.sessions.values()]; },
      async poll() {},
      commit() {},
    });
    const killsB = [];
    let qmB = null;
    const coordB = new AgyRelaunchCoordinator({
      router: {
        registry: regB,
        tmux: { async sendText() {} },
        touchAttached() {},
      },
      setQueueGuard: (k, g) => qmB.setRelaunchGuard(k, g),
      clearQueueGuard: (k) => qmB.clearRelaunchGuard(k),
      onRelaunchReady: (s) => { void qmB.drain(s.key); },
      psParentIsShell: async () => true,
      readProcStartMs: async (pid) => pid * 10,
      readProcCmdline: async () => `agy\0-r\0${convId}\0`,
      pidIsAlive: (pid) => alive1.has(pid),
      killPid: (pid, sig) => { killsB.push({ pid, sig }); alive1.delete(pid); },
      sleepFn: async () => {},
      shellSettleMs: 0,
      sweepMs: 60_000,
    });
    qmB = new SessionQueueManager({
      router: { registry: regB, tmux: {}, deliver: async (s, t) => { delivered1.push({ paneId: s.paneId, t }); return true; } },
      broadcast() {},
      stateDir,
      isRelaunching: (k) => coordB.isQueueDeliveryBlocked(k),
    });

    // Directly call relaunchOne on %paneB WITHOUT calling any other queue method first!
    const resB = await coordB.relaunchOne('%s');
    assert.equal(resB.ok, false);
    assert.equal(resB.reason, 'relaunch-guard-pane-mismatch');
    assert.equal(killsB.length, 0, 'cross-pane guard mismatch must abort before SIGTERM');
    assert.equal(coordB.awaitingNewAgy.has('%s'), false);
    await qmB.drain('%s');
    assert.equal(delivered1.length, 0, 'pane B must never receive pane A old queued message');
    const diskAfterB = JSON.parse(fs.readFileSync(path.join(stateDir, 'queues.json'), 'utf8'));
    const entryAfterB = Object.values(diskAfterB.queues).find((e) => e?.relaunchGuard);
    assert.equal(entryAfterB?.relaunchGuard?.paneId, '%paneA');
    assert.equal(entryAfterB?.items?.length, 1);
    coordB.close();

    // --- Case 2: Same-pane repeat relaunch after restart hydrates old message (never 1 -> 0) ---
    const stateDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-t104-samepane-'));
    try {
      const alive2 = new Set([911, 912]);
      const delivered2 = [];
      const reg1 = Object.assign(new EventEmitter(), {
        sessions: new Map([
          ['%r', { key: '%r', paneId: '%pSame', name: 'sess-same', kind: 'agy', status: 'idle', agentPid: 911, conversationId: convId }],
        ]),
        policies: new Map(),
        starting: new Set(),
        list() { return [...this.sessions.values()]; },
        async poll() {},
        commit() {},
      });
      let q1 = null;
      const c1 = new AgyRelaunchCoordinator({
        router: { registry: reg1, tmux: { async sendText() { throw new Error('send fail 1'); } }, touchAttached() {} },
        setQueueGuard: (k, g) => q1.setRelaunchGuard(k, g),
        clearQueueGuard: (k) => q1.clearRelaunchGuard(k),
        psParentIsShell: async () => true,
        readProcStartMs: async (pid) => pid * 10,
        readProcCmdline: async () => `agy\0-r\0${convId}\0`,
        pidIsAlive: (pid) => alive2.has(pid),
        killPid: (pid) => { alive2.delete(pid); },
        sleepFn: async () => {},
        shellSettleMs: 0,
        sweepMs: 60_000,
      });
      q1 = new SessionQueueManager({
        router: { registry: reg1, tmux: {}, deliver: async (s, t) => { delivered2.push({ pid: s.agentPid, t }); return true; } },
        broadcast() {},
        stateDir: stateDir2,
        isRelaunching: (k) => c1.isQueueDeliveryBlocked(k),
      });
      q1.get('%r').items.push({ id: 'q-r1', text: 'survives-repeat', state: 'queued', createdAt: Date.now() });
      assert.equal((await c1.relaunchOne('%r')).ok, false);
      q1.save();
      c1.close();

      // Recreate fresh queueMgr & coordinator, call relaunchOne directly (NO prior queue method calls!).
      const reg2 = Object.assign(new EventEmitter(), {
        sessions: new Map([
          ['%r', { key: '%r', paneId: '%pSame', name: 'sess-same', kind: 'agy', status: 'idle', agentPid: 912, conversationId: convId }],
        ]),
        policies: new Map(),
        starting: new Set(),
        list() { return [...this.sessions.values()]; },
        async poll() {},
        commit() {},
      });
      let q2 = null;
      const c2 = new AgyRelaunchCoordinator({
        router: { registry: reg2, tmux: { async sendText() { throw new Error('send fail 2'); } }, touchAttached() {} },
        setQueueGuard: (k, g) => q2.setRelaunchGuard(k, g),
        clearQueueGuard: (k) => q2.clearRelaunchGuard(k),
        psParentIsShell: async () => true,
        readProcStartMs: async (pid) => pid * 10,
        readProcCmdline: async () => `agy\0-r\0${convId}\0`,
        pidIsAlive: (pid) => alive2.has(pid),
        killPid: (pid) => { alive2.delete(pid); },
        sleepFn: async () => {},
        shellSettleMs: 0,
        sweepMs: 60_000,
      });
      q2 = new SessionQueueManager({
        router: { registry: reg2, tmux: {}, deliver: async (s, t) => { delivered2.push({ pid: s.agentPid, t }); return true; } },
        broadcast() {},
        stateDir: stateDir2,
        isRelaunching: (k) => c2.isQueueDeliveryBlocked(k),
      });
      const res2 = await c2.relaunchOne('%r');
      assert.equal(res2.ok, false);
      c2.close();

      const disk2 = JSON.parse(fs.readFileSync(path.join(stateDir2, 'queues.json'), 'utf8'));
      const entry2 = Object.values(disk2.queues).find((e) => e?.relaunchGuard?.paneId === '%pSame');
      assert.equal(entry2?.items?.length, 1, 'repeat relaunch must hydrate existing queued message instead of overwriting 1 -> 0');
      assert.equal(entry2?.relaunchGuard?.oldPid, 912);

      // Third restart: new AGY PID 913 becomes ready on %pSame and receives the original message.
      const reg3 = Object.assign(new EventEmitter(), {
        sessions: new Map([
          ['%r', { key: '%r', paneId: '%pSame', name: 'sess-same', kind: 'agy', status: 'idle', agentPid: 913, conversationId: convId }],
        ]),
        policies: new Map(),
        starting: new Set(),
        list() { return [...this.sessions.values()]; },
        async poll() {},
        commit() {},
      });
      const q3 = new SessionQueueManager({
        router: { registry: reg3, tmux: {}, deliver: async (s, t) => { delivered2.push({ pid: s.agentPid, t }); return true; } },
        broadcast() {},
        stateDir: stateDir2,
      });
      await q3.drain('%r');
      assert.equal(delivered2.length, 1);
      assert.equal(delivered2[0].pid, 913);
      assert.equal(delivered2[0].t, 'survives-repeat');
      q3.clearFlushTimer('%r');
    } finally {
      fs.rmSync(stateDir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
