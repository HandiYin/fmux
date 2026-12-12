import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseAgyQuotaPayload,
  parseCodexRateLimitsPayload,
  probeCodexRateLimits,
  QuotaMonitor,
} from '../src/web/quota.mjs';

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
});
