import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../util.mjs';

const HOOK_SCRIPT_BODY = `#!/usr/bin/env bash
out="$1"
[ -n "$out" ] || exit 0
tmp="\${out}.tmp.$$"
cat > "$tmp" 2>/dev/null || { rm -f "$tmp"; exit 0; }
if grep -q '"quota"' "$tmp" 2>/dev/null; then
  mv -f "$tmp" "$out" 2>/dev/null || rm -f "$tmp"
else
  rm -f "$tmp"
fi
`;

function formatBucket(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const frac = Number(raw.remaining_fraction);
  if (!Number.isFinite(frac)) return null;
  const clamped = Math.max(0, Math.min(1, frac));
  const resetTime = typeof raw.reset_time === 'string' && raw.reset_time && !raw.reset_time.startsWith('1970-')
    ? raw.reset_time
    : '';
  const resetMs = resetTime ? Date.parse(resetTime) : 0;
  const resetInSec = resetMs > now
    ? Math.max(0, Math.round((resetMs - now) / 1000))
    : Math.max(0, Math.round(Number(raw.reset_in_seconds) || 0));
  return {
    remainingFraction: clamped,
    remainingPct: Math.round(clamped * 1000) / 10,
    resetTime,
    resetInSec,
    disabled: Boolean(raw.disabled),
  };
}

export function parseAgyQuotaPayload(raw, { updatedAt = Date.now(), now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || !raw.quota || typeof raw.quota !== 'object') return null;
  const q = raw.quota;
  const geminiWeekly = formatBucket(q['gemini-weekly'], now);
  const gemini5h = formatBucket(q['gemini-5h'], now);
  const thirdPartyWeekly = formatBucket(q['3p-weekly'], now);
  const thirdParty5h = formatBucket(q['3p-5h'], now);
  if (!geminiWeekly && !gemini5h && !thirdPartyWeekly && !thirdParty5h) return null;
  return {
    source: 'agy',
    updatedAt,
    email: String(raw.email || ''),
    planTier: String(raw.plan_tier || ''),
    geminiWeekly,
    gemini5h,
    thirdPartyWeekly,
    thirdParty5h,
  };
}

function parseCodexResetTime(rawReset) {
  if (rawReset == null || rawReset === '') return { resetTime: '', resetMs: 0 };
  if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
    const ms = rawReset < 1e12 ? Math.round(rawReset * 1000) : Math.round(rawReset);
    if (ms < Date.UTC(2000, 0, 1)) return { resetTime: '', resetMs: 0 };
    return { resetTime: new Date(ms).toISOString(), resetMs: ms };
  }
  if (typeof rawReset === 'string') {
    const trimmed = rawReset.trim();
    if (!trimmed || trimmed.startsWith('1970-')) return { resetTime: '', resetMs: 0 };
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseCodexResetTime(Number(trimmed));
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms >= Date.UTC(2000, 0, 1)) {
      return { resetTime: new Date(ms).toISOString(), resetMs: ms };
    }
  }
  return { resetTime: '', resetMs: 0 };
}

function formatCodexBucket(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const usedRaw = raw.usedPercent ?? raw.used_percent;
  if (usedRaw == null) return null;
  const usedPercent = Number(usedRaw);
  if (!Number.isFinite(usedPercent)) return null;
  const remainingFraction = Math.max(0, Math.min(1, 1 - usedPercent / 100));
  const remainingPct = Math.round(remainingFraction * 1000) / 10;
  const { resetTime, resetMs } = parseCodexResetTime(raw.resetsAt ?? raw.resets_at);
  const resetInSec = resetMs > now ? Math.max(0, Math.round((resetMs - now) / 1000)) : 0;
  const windowRaw = raw.windowDurationMins ?? raw.window_minutes;
  const windowMins = Number(windowRaw);
  return {
    windowMins: Number.isFinite(windowMins) ? windowMins : NaN,
    bucket: {
      remainingFraction,
      remainingPct,
      resetTime,
      resetInSec,
      disabled: false,
    },
  };
}

function unwrapCodexRateLimits(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.result && typeof raw.result === 'object') {
    return unwrapCodexRateLimits(raw.result);
  }
  if (raw.rateLimits && typeof raw.rateLimits === 'object') {
    return raw.rateLimits;
  }
  if (raw.rate_limits && typeof raw.rate_limits === 'object') {
    return raw.rate_limits;
  }
  if (raw.payload && typeof raw.payload === 'object') {
    if (raw.payload.rate_limits && typeof raw.payload.rate_limits === 'object') {
      return raw.payload.rate_limits;
    }
    if (raw.payload.rateLimits && typeof raw.payload.rateLimits === 'object') {
      return raw.payload.rateLimits;
    }
  }
  if (raw.primary || raw.secondary) {
    return raw;
  }
  return null;
}

export function parseCodexRateLimitsPayload(raw, { updatedAt = Date.now(), now = Date.now() } = {}) {
  const rl = unwrapCodexRateLimits(raw);
  if (!rl || typeof rl !== 'object') return null;

  let codexWeekly = null;
  let codex5h = null;
  let weeklyWin = -1;
  let shortWin = Infinity;

  for (const candidate of [rl.primary, rl.secondary]) {
    const parsed = formatCodexBucket(candidate, now);
    if (!parsed) continue;
    const { windowMins, bucket } = parsed;
    if (Number.isFinite(windowMins) && windowMins >= 1440) {
      if (!codexWeekly || windowMins > weeklyWin) {
        codexWeekly = bucket;
        weeklyWin = windowMins;
      }
    } else if (Number.isFinite(windowMins) && windowMins > 0 && windowMins < 1440) {
      if (!codex5h || windowMins < shortWin) {
        codex5h = bucket;
        shortWin = windowMins;
      }
    }
  }

  if (!codexWeekly && !codex5h) return null;
  const planTier = String(rl.planType ?? rl.plan_type ?? '');
  const credits = rl.credits && typeof rl.credits === 'object' ? rl.credits : null;
  return {
    source: 'codex',
    updatedAt,
    planTier,
    codexPlanTier: planTier,
    credits,
    codexWeekly,
    codex5h,
  };
}

function collectRolloutFiles(dir, out = [], depth = 0) {
  if (!dir || depth > 5) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectRolloutFiles(full, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        out.push({ file: full, mtimeMs: Math.trunc(st.mtimeMs), size: st.size });
      } catch {
        // ignore vanished files
      }
    }
  }
  return out;
}

function readTailText(filePath, size, maxBytes = 131072) {
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  if (length <= 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readCodexRateLimitsFromRollouts(codexHome, maxFiles = 8) {
  const sessionsDir = path.join(codexHome, 'sessions');
  const files = collectRolloutFiles(sessionsDir)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles);

  for (const item of files) {
    try {
      const tail = readTailText(item.file, item.size);
      const lines = tail.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('rate_limits')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const rl = obj?.payload?.rate_limits || obj?.rate_limits;
        if (rl && parseCodexRateLimitsPayload(rl)) {
          return { rate_limits: rl, updatedAt: item.mtimeMs, source: 'rollout' };
        }
      }
    } catch {
      // try next file
    }
  }
  return null;
}

function probeCodexAppServer({ codexHome, codexBin = 'codex', timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    let buf = '';
    let sentRateLimits = false;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (child && !child.killed) {
        try { child.kill('SIGTERM'); } catch {}
      }
      resolve(val);
    };

    try {
      const env = { ...process.env };
      env.PATH = `${path.join(os.homedir(), '.local', 'bin')}:${env.PATH || ''}`;
      if (codexHome) env.CODEX_HOME = codexHome;

      child = spawn(codexBin, ['app-server'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env,
      });

      timer = setTimeout(() => {
        if (child && !child.killed) {
          try { child.kill('SIGKILL'); } catch {}
        }
        finish(null);
      }, timeoutMs);
      timer.unref?.();

      child.on('error', () => finish(null));
      child.on('exit', () => finish(null));
      child.stdin.on('error', () => {});

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id === 1 && !sentRateLimits) {
            if (msg.error) {
              finish(null);
              return;
            }
            sentRateLimits = true;
            try {
              child.stdin.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'account/rateLimits/read',
                params: {},
              })}\n`);
            } catch {
              finish(null);
              return;
            }
          } else if (msg.id === 2) {
            if (msg.result && parseCodexRateLimitsPayload(msg.result)) {
              finish({ ...msg.result, updatedAt: Date.now(), source: 'app-server' });
            } else {
              finish(null);
            }
            return;
          }
        }
      });

      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'fmux', version: '1.0.0' } },
      })}\n`);
    } catch {
      finish(null);
    }
  });
}

export async function probeCodexRateLimits({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  timeoutMs = 5000,
  codexBin = 'codex',
} = {}) {
  const fromServer = await probeCodexAppServer({ codexHome, codexBin, timeoutMs });
  if (fromServer) return fromServer;
  return readCodexRateLimitsFromRollouts(codexHome);
}

const CYCLE_TOLERANCE_MS = 60_000;

function parseBucketResetMs(bucket) {
  const rt = bucket?.resetTime;
  if (!rt || typeof rt !== 'string' || rt.startsWith('1970-')) return 0;
  const ms = Date.parse(rt);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function refreshBucketResetInSec(bucket, now = Date.now()) {
  if (!bucket || typeof bucket !== 'object') return null;
  const resetMs = parseBucketResetMs(bucket);
  if (resetMs > 0) {
    const resetInSec = resetMs > now ? Math.max(0, Math.round((resetMs - now) / 1000)) : 0;
    if (resetInSec !== bucket.resetInSec) {
      return { ...bucket, resetInSec };
    }
  }
  return bucket;
}

export function mergeQuotaBucketMonotonic(prev, next, { force = false } = {}) {
  if (!prev) return next || null;
  if (!next) return prev;
  if (force) return next;

  const prevResetMs = parseBucketResetMs(prev);
  const nextResetMs = parseBucketResetMs(next);

  if (nextResetMs > 0 && prevResetMs > 0) {
    if (nextResetMs > prevResetMs + CYCLE_TOLERANCE_MS) return next;
    if (prevResetMs > nextResetMs + CYCLE_TOLERANCE_MS) return prev;
  } else if (nextResetMs > 0 && prevResetMs === 0) {
    return next;
  }

  return next.remainingFraction <= prev.remainingFraction ? next : prev;
}

export function mergeAgyQuotaMonotonic(prev, next, { force = false } = {}) {
  if (!prev) return next || null;
  if (!next) return prev;
  if (force) return next;
  if (prev.email && next.email && prev.email !== next.email) return next;

  return {
    source: next.source || prev.source || 'agy',
    updatedAt: Math.max(prev.updatedAt || 0, next.updatedAt || 0),
    email: next.email || prev.email || '',
    planTier: next.planTier || prev.planTier || '',
    geminiWeekly: mergeQuotaBucketMonotonic(prev.geminiWeekly, next.geminiWeekly),
    gemini5h: mergeQuotaBucketMonotonic(prev.gemini5h, next.gemini5h),
    thirdPartyWeekly: mergeQuotaBucketMonotonic(prev.thirdPartyWeekly, next.thirdPartyWeekly),
    thirdParty5h: mergeQuotaBucketMonotonic(prev.thirdParty5h, next.thirdParty5h),
  };
}

export function mergeCodexQuotaMonotonic(prev, next, { force = false } = {}) {
  if (!prev) return next || null;
  if (!next) return prev;
  const allowForce = Boolean(force) && next.probeSource !== 'rollout';
  if (allowForce) return next;

  return {
    source: next.source || prev.source || 'codex',
    updatedAt: Math.max(prev.updatedAt || 0, next.updatedAt || 0),
    planTier: next.planTier || prev.planTier || '',
    codexPlanTier: next.codexPlanTier || prev.codexPlanTier || '',
    credits: next.credits ?? prev.credits ?? null,
    codexWeekly: mergeQuotaBucketMonotonic(prev.codexWeekly, next.codexWeekly),
    codex5h: mergeQuotaBucketMonotonic(prev.codex5h, next.codex5h),
  };
}

function refreshAgyResetInSec(agy, now = Date.now()) {
  if (!agy) return null;
  return {
    ...agy,
    geminiWeekly: refreshBucketResetInSec(agy.geminiWeekly, now),
    gemini5h: refreshBucketResetInSec(agy.gemini5h, now),
    thirdPartyWeekly: refreshBucketResetInSec(agy.thirdPartyWeekly, now),
    thirdParty5h: refreshBucketResetInSec(agy.thirdParty5h, now),
  };
}

function refreshCodexResetInSec(codex, now = Date.now()) {
  if (!codex) return null;
  return {
    ...codex,
    codexWeekly: refreshBucketResetInSec(codex.codexWeekly, now),
    codex5h: refreshBucketResetInSec(codex.codex5h, now),
  };
}

function normalizePersistedBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const frac = Number(raw.remainingFraction);
  if (!Number.isFinite(frac)) return null;
  const clamped = Math.max(0, Math.min(1, frac));
  const resetTime = typeof raw.resetTime === 'string' && raw.resetTime && !raw.resetTime.startsWith('1970-')
    ? raw.resetTime
    : '';
  const resetInSec = Math.max(0, Math.round(Number(raw.resetInSec) || 0));
  return {
    remainingFraction: clamped,
    remainingPct: Math.round(clamped * 1000) / 10,
    resetTime,
    resetInSec,
    disabled: Boolean(raw.disabled),
  };
}

function normalizePersistedAgy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const geminiWeekly = normalizePersistedBucket(raw.geminiWeekly);
  const gemini5h = normalizePersistedBucket(raw.gemini5h);
  const thirdPartyWeekly = normalizePersistedBucket(raw.thirdPartyWeekly);
  const thirdParty5h = normalizePersistedBucket(raw.thirdParty5h);
  if (!geminiWeekly && !gemini5h && !thirdPartyWeekly && !thirdParty5h) return null;
  return {
    source: 'agy',
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    email: String(raw.email || ''),
    planTier: String(raw.planTier || ''),
    geminiWeekly,
    gemini5h,
    thirdPartyWeekly,
    thirdParty5h,
  };
}

function bucketMeaningfullyChanged(prev, next) {
  if (Boolean(prev) !== Boolean(next)) return true;
  if (!prev || !next) return false;
  if (prev.remainingFraction !== next.remainingFraction) return true;
  if ((prev.resetTime || '') !== (next.resetTime || '')) return true;
  if (Boolean(prev.disabled) !== Boolean(next.disabled)) return true;
  return false;
}

function hasAgyQuotaMeaningfulChange(prev, next) {
  if (!next) return false;
  if (!prev) return true;
  if ((prev.email || '') !== (next.email || '')) return true;
  if ((prev.planTier || '') !== (next.planTier || '')) return true;
  return (
    bucketMeaningfullyChanged(prev.geminiWeekly, next.geminiWeekly) ||
    bucketMeaningfullyChanged(prev.gemini5h, next.gemini5h) ||
    bucketMeaningfullyChanged(prev.thirdPartyWeekly, next.thirdPartyWeekly) ||
    bucketMeaningfullyChanged(prev.thirdParty5h, next.thirdParty5h)
  );
}

// Tracks Antigravity CLI (`agy`) and Codex CLI (`codex`) weekly & 5-hour quota remaining fractions.
export class QuotaMonitor {
  constructor({
    stateDir = '',
    codexHome = '',
    onChange = null,
    onAccountSwitch = null,
    refreshIntervalMs = 5 * 60 * 1000,
    autoProbe = true,
  } = {}) {
    this.stateDir = stateDir;
    this.codexHome = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    this.onChange = onChange;
    this.onAccountSwitch = typeof onAccountSwitch === 'function' ? onAccountSwitch : null;
    this.accountSwitchSeq = 0;
    this.refreshIntervalMs = refreshIntervalMs;
    this.autoProbe = Boolean(autoProbe && stateDir && !stateDir.startsWith('/nonexistent'));
    this.file = stateDir ? path.join(stateDir, 'agy-quota.json') : '';
    this.probeFile = stateDir ? path.join(stateDir, 'agy-quota-probe.json') : '';
    this.bestAgyFile = stateDir ? path.join(stateDir, 'agy-quota-best.json') : '';
    this.codexFile = stateDir ? path.join(stateDir, 'codex-quota.json') : '';
    this.hookFile = stateDir ? path.join(stateDir, 'agy-quota-hook.sh') : '';
    this.cachedRev = '';
    this.cachedRaw = null;
    this.cachedMtime = 0;
    this.probeCachedRev = '';
    this.probeCachedRaw = null;
    this.probeCachedMtime = 0;
    this.codexCachedRev = '';
    this.codexCachedRaw = null;
    this.codexCachedMtime = 0;
    const persistedBest = this.readBestAgyFromDisk();
    this.bestAgy = persistedBest.agy;
    this.authoritativeEmail = persistedBest.authoritativeEmail;
    this.bestCodex = null;
    this.refreshing = false;
    this.refreshPromise = null;
    this.timer = null;

    if (this.autoProbe) {
      this.ensureHookScript();
      this.start();
    }
  }

  readFileRev(filePath) {
    if (!filePath) return '';
    try {
      const st = fs.statSync(filePath);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return '';
    }
  }

  readBestAgyFromDisk() {
    if (!this.bestAgyFile) return { agy: null, authoritativeEmail: '' };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.bestAgyFile, 'utf8'));
      const agy = normalizePersistedAgy(parsed);
      // Backwards compatible: older best files only carry `email`.
      const authoritativeEmail = String(parsed.authoritativeEmail || parsed.email || '').trim();
      return { agy, authoritativeEmail };
    } catch {
      return { agy: null, authoritativeEmail: '' };
    }
  }

  writeBestAgyToDisk(payload) {
    if (!this.bestAgyFile || !payload) return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      const out = { ...payload };
      if (this.authoritativeEmail) out.authoritativeEmail = this.authoritativeEmail;
      const tmp = `${this.bestAgyFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
      fs.renameSync(tmp, this.bestAgyFile);
    } catch (err) {
      log('warn', 'quota.agy.best.write', { message: err.message });
    }
  }

  ensureHookScript() {
    if (!this.hookFile) return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.hookFile, HOOK_SCRIPT_BODY, { mode: 0o755 });
    } catch {
      // non-fatal
    }
  }

  readRawFromDisk() {
    if (!this.file) return null;
    try {
      const st = fs.statSync(this.file);
      const rev = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (rev === this.cachedRev && this.cachedRaw) return { raw: this.cachedRaw, mtimeMs: this.cachedMtime };
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed?.quota) {
        this.cachedRev = rev;
        this.cachedRaw = parsed;
        this.cachedMtime = Math.trunc(st.mtimeMs);
        return { raw: parsed, mtimeMs: this.cachedMtime };
      }
    } catch {
      // file missing or mid-write
    }
    return this.cachedRaw ? { raw: this.cachedRaw, mtimeMs: this.cachedMtime } : null;
  }

  readProbeFromDisk() {
    if (!this.probeFile) return null;
    try {
      const st = fs.statSync(this.probeFile);
      const rev = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (rev === this.probeCachedRev && this.probeCachedRaw) {
        return { raw: this.probeCachedRaw, mtimeMs: this.probeCachedMtime };
      }
      const parsed = JSON.parse(fs.readFileSync(this.probeFile, 'utf8'));
      if (parsed?.quota) {
        this.probeCachedRev = rev;
        this.probeCachedRaw = parsed;
        this.probeCachedMtime = Math.trunc(st.mtimeMs);
        return { raw: parsed, mtimeMs: this.probeCachedMtime };
      }
    } catch {
      // file missing or mid-write
    }
    return null;
  }

  readCodexFromDisk() {
    if (!this.codexFile) return null;
    try {
      const st = fs.statSync(this.codexFile);
      const rev = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (rev === this.codexCachedRev && this.codexCachedRaw) {
        return { raw: this.codexCachedRaw, mtimeMs: this.codexCachedMtime };
      }
      const parsed = JSON.parse(fs.readFileSync(this.codexFile, 'utf8'));
      if (parseCodexRateLimitsPayload(parsed)) {
        this.codexCachedRev = rev;
        this.codexCachedRaw = parsed;
        this.codexCachedMtime = Math.trunc(st.mtimeMs);
        return { raw: parsed, mtimeMs: this.codexCachedMtime };
      }
    } catch {
      // file missing or mid-write
    }
    return this.codexCachedRaw ? { raw: this.codexCachedRaw, mtimeMs: this.codexCachedMtime } : null;
  }

  writeCodexToDisk(payload) {
    if (!this.codexFile || !payload) return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.codexFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, this.codexFile);
    } catch (err) {
      log('warn', 'quota.codex.write', { message: err.message });
    }
  }

  buildSnapshot() {
    const agy = this.bestAgy;
    const codex = this.bestCodex;

    const geminiWeekly = agy?.geminiWeekly || null;
    const gemini5h = agy?.gemini5h || null;
    const codexWeekly = codex?.codexWeekly || null;
    const codex5h = codex?.codex5h || null;

    const agyUpdatedAt = agy?.updatedAt || 0;
    const codexUpdatedAt = codex?.updatedAt || 0;
    const updatedAt = Math.max(agyUpdatedAt, codexUpdatedAt);

    const weeklyPcts = [geminiWeekly?.remainingPct, codexWeekly?.remainingPct]
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    const minRemainingPct = weeklyPcts.length ? Math.min(...weeklyPcts) : null;

    return {
      source: 'agy+codex',
      updatedAt,
      agyUpdatedAt,
      codexUpdatedAt,
      email: agy?.email || '',
      planTier: agy?.planTier || '',
      geminiWeekly,
      gemini5h,
      codexWeekly,
      codex5h,
      codexPlanTier: codex?.codexPlanTier || '',
      weekly: {
        agy: geminiWeekly,
        codex: codexWeekly,
        minRemainingPct,
      },
      refreshing: this.refreshing,
    };
  }

  applyAgyCandidate(parsedAgy, { fromProbe = false, liveProbe = false, force = false, now = Date.now(), persist = false } = {}) {
    if (!parsedAgy) return false;
    const email = String(parsedAgy.email || '').trim();
    const prevBest = this.bestAgy;
    const prevAuth = String(this.authoritativeEmail || '').trim();
    const norm = (value) => String(value || '').trim().toLowerCase();
    let switchEvent = null;
    if (fromProbe) {
      // A successful active probe is authoritative: a different email means the user switched
      // accounts, so discard the old account baseline regardless of what agy-quota.json says.
      if (email && (!prevAuth || norm(prevAuth) !== norm(email))) {
        if (liveProbe === true && prevAuth && norm(prevAuth) !== norm(email)) {
          this.accountSwitchSeq += 1;
          switchEvent = { seq: this.accountSwitchSeq, from: prevAuth, to: email, at: now };
        }
        this.authoritativeEmail = email;
        force = true;
      }
    } else if (prevAuth && email && norm(prevAuth) !== norm(email)) {
      // An old already-running agy process still holds the old account token and keeps writing
      // 0% into agy-quota.json; never let it overwrite the authoritative account's quota.
      if (this.bestAgy) this.bestAgy = refreshAgyResetInSec(this.bestAgy, now);
      return false;
    }
    const merged = mergeAgyQuotaMonotonic(prevBest, parsedAgy, { force });
    this.bestAgy = refreshAgyResetInSec(merged, now);
    const changed = hasAgyQuotaMeaningfulChange(prevBest, this.bestAgy)
      || norm(prevAuth) !== norm(this.authoritativeEmail);
    if (changed || persist) {
      this.writeBestAgyToDisk(this.bestAgy);
    }
    if (switchEvent && this.onAccountSwitch) {
      const cb = this.onAccountSwitch;
      queueMicrotask(() => {
        try {
          const out = cb(switchEvent);
          if (out && typeof out.catch === 'function') {
            out.catch((err) => log('warn', 'quota.account_switch', { message: err?.message || String(err) }));
          }
        } catch (err) {
          log('warn', 'quota.account_switch', { message: err?.message || String(err) });
        }
      });
    }
    return changed;
  }

  syncAgyFromDisk(now = Date.now()) {
    const probeRec = this.readProbeFromDisk();
    if (probeRec) {
      const parsedProbe = parseAgyQuotaPayload(probeRec.raw, { updatedAt: probeRec.mtimeMs, now });
      if (parsedProbe) {
        const prevAuth = String(this.authoritativeEmail || '').trim();
        const norm = (value) => String(value || '').trim().toLowerCase();
        if (!prevAuth) {
          this.applyAgyCandidate(parsedProbe, { fromProbe: true, liveProbe: false, now });
          return;
        }
        const bestUpdatedAt = Number(this.bestAgy?.updatedAt || 0);
        const probeEmailDiffers = Boolean(parsedProbe.email && norm(parsedProbe.email) !== norm(prevAuth));
        const probeNotNewer = Boolean(bestUpdatedAt > 0 && probeRec.mtimeMs <= bestUpdatedAt);
        if (probeEmailDiffers || probeNotNewer) {
          // Never let a cached disk probe overwrite or roll back an established authoritativeEmail.
          if (this.bestAgy) this.bestAgy = refreshAgyResetInSec(this.bestAgy, now);
          return;
        }
        this.applyAgyCandidate(parsedProbe, { fromProbe: false, liveProbe: false, now });
        return;
      }
    }
    const agyRec = this.readRawFromDisk();
    const parsedAgy = agyRec ? parseAgyQuotaPayload(agyRec.raw, { updatedAt: agyRec.mtimeMs, now }) : null;
    if (parsedAgy) {
      this.applyAgyCandidate(parsedAgy, { fromProbe: false, liveProbe: false, now });
    } else if (this.bestAgy) {
      this.bestAgy = refreshAgyResetInSec(this.bestAgy, now);
    }
  }

  syncCodexFromDisk(now = Date.now()) {
    const codexRec = this.readCodexFromDisk();
    const parsedCodex = codexRec ? parseCodexRateLimitsPayload(codexRec.raw, { updatedAt: codexRec.mtimeMs, now }) : null;
    if (parsedCodex) {
      this.bestCodex = refreshCodexResetInSec(
        mergeCodexQuotaMonotonic(this.bestCodex, parsedCodex),
        now,
      );
    } else if (this.bestCodex) {
      this.bestCodex = refreshCodexResetInSec(this.bestCodex, now);
    }
  }

  snapshot(now = Date.now()) {
    this.syncAgyFromDisk(now);
    this.syncCodexFromDisk(now);
    return this.buildSnapshot();
  }

  isStale(maxAgeMs = this.refreshIntervalMs) {
    const now = Date.now();
    const agyRec = this.readProbeFromDisk() || this.readRawFromDisk();
    const codexRec = this.readCodexFromDisk();
    const agyStale = !agyRec || !agyRec.mtimeMs || now - agyRec.mtimeMs >= maxAgeMs;
    const codexStale = !codexRec || !codexRec.mtimeMs || now - codexRec.mtimeMs >= maxAgeMs;
    return agyStale || codexStale;
  }

  start() {
    if (this.timer || !this.autoProbe) return;
    if (this.isStale(this.refreshIntervalMs - 15000)) {
      this.refresh().catch(() => {});
    }
    this.timer = setInterval(() => {
      if (this.isStale(this.refreshIntervalMs - 15000)) {
        this.refresh().catch(() => {});
      }
    }, Math.max(60000, this.refreshIntervalMs));
    this.timer.unref?.();
  }

  close() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  probeAgy({ force = false } = {}) {
    if (!this.probeFile || !this.hookFile) return Promise.resolve({ ok: false });
    this.ensureHookScript();

    // Dedicated probe output file: live agy statusLine hooks keep writing agy-quota.json
    // (possibly from an old account still holding an in-memory token). Never share them.
    const probeFile = `${this.probeFile}.tmp.${process.pid}.${Date.now()}`;
    const settingsArg = JSON.stringify({
      statusLine: {
        type: 'command',
        command: `${this.hookFile} ${probeFile}`,
        enabled: true,
        stack_with_default: true,
      },
    });
    const pyScript = [
      'import json, os, pty, select, subprocess, sys, time',
      'out_file, settings_json = sys.argv[1], sys.argv[2]',
      'master, slave = pty.openpty()',
      'env = os.environ.copy()',
      'env["PATH"] = f"{os.path.expanduser(\'~\')}/.local/bin:" + env.get("PATH", "")',
      'env.setdefault("TERM", "xterm-256color")',
      'p = subprocess.Popen(["agy", "--settings", settings_json], stdin=slave, stdout=slave, stderr=slave, env=env, cwd=os.path.expanduser("~"), close_fds=True)',
      'os.close(slave)',
      't0 = time.time()',
      'try:',
      '  while time.time() - t0 < 7.5:',
      '    r, _, _ = select.select([master], [], [], 0.25)',
      '    if r:',
      '      try: os.read(master, 65536)',
      '      except OSError: break',
      '    try:',
      '      with open(out_file) as f:',
      '        if json.load(f).get("quota"): break',
      '    except Exception: pass',
      'finally:',
      '  p.terminate()',
      '  try: p.wait(timeout=2)',
      '  except Exception: p.kill()',
      '  os.close(master)',
    ].join('\n');

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        let result = { ok: false };
        try {
          const st = fs.statSync(probeFile);
          const parsed = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
          if (parsed?.quota) {
            const mtimeMs = Math.trunc(st.mtimeMs);
            const now = Date.now();
            // Apply live probe result BEFORE renaming into probeFile so concurrent snapshot()
            // cannot steal the email change and suppress onAccountSwitch.
            let applied = false;
            const parsedAgy = parseAgyQuotaPayload(parsed, { updatedAt: mtimeMs, now });
            if (parsedAgy) {
              this.applyAgyCandidate(parsedAgy, { fromProbe: true, liveProbe: true, force, now, persist: true });
              applied = true;
            }
            try {
              fs.renameSync(probeFile, this.probeFile);
            } catch {
              try { fs.unlinkSync(probeFile); } catch {}
            }
            result = { ok: true, raw: parsed, mtimeMs, applied };
          } else {
            try { fs.unlinkSync(probeFile); } catch {}
          }
        } catch {
          try { fs.unlinkSync(probeFile); } catch {}
        }
        resolve(result);
      };
      try {
        const child = spawn('python3', ['-c', pyScript, probeFile, settingsArg], {
          stdio: 'ignore',
        });
        const killer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          done();
        }, 10000);
        killer.unref?.();
        child.on('exit', () => { clearTimeout(killer); done(); });
        child.on('error', (err) => {
          clearTimeout(killer);
          log('warn', 'quota.probe', { message: err.message });
          done();
        });
      } catch (err) {
        log('warn', 'quota.probe', { message: err.message });
        done();
      }
    });
  }

  async probeCodex() {
    if (!this.codexFile) return null;
    try {
      const payload = await probeCodexRateLimits({ codexHome: this.codexHome });
      if (payload) {
        this.writeCodexToDisk(payload);
        return payload;
      }
    } catch (err) {
      log('warn', 'quota.codex.probe', { message: err.message });
    }
    return null;
  }

  refresh({ force = false } = {}) {
    if (!this.file && !this.codexFile) return Promise.resolve(this.snapshot());
    if (!force && !this.isStale(30000)) return Promise.resolve(this.snapshot());
    if (this.refreshPromise) return this.refreshPromise;

    const beforeAgyRev = this.readFileRev(this.file);
    const beforeCodexRev = this.readFileRev(this.codexFile);

    this.refreshing = true;
    this.onChange?.();

    let agyAppliedEarly = false;
    const agyProbePromise = Promise.resolve()
      .then(() => this.probeAgy({ force }))
      .then((agyRes) => {
        if (agyRes && typeof agyRes === 'object' && agyRes.ok && agyRes.raw) {
          if (!agyRes.applied) {
            const now = Date.now();
            const parsedAgy = parseAgyQuotaPayload(agyRes.raw, { updatedAt: agyRes.mtimeMs || now, now });
            if (parsedAgy) {
              this.applyAgyCandidate(parsedAgy, { fromProbe: true, liveProbe: true, force, now, persist: true });
              agyAppliedEarly = true;
            }
          } else {
            agyAppliedEarly = true;
          }
        }
        return agyRes;
      });

    this.refreshPromise = Promise.allSettled([
      agyProbePromise,
      this.probeCodex(),
    ]).then((results) => {
      this.refreshing = false;
      this.refreshPromise = null;
      this.cachedRev = '';
      this.probeCachedRev = '';
      this.codexCachedRev = '';

      const now = Date.now();
      let agyHandled = agyAppliedEarly;
      let codexForced = false;

      const agyRes = results[0].status === 'fulfilled' ? results[0].value : null;
      if (!agyHandled && force && (agyRes === true || (agyRes === undefined && this.readFileRev(this.file) !== beforeAgyRev))) {
        const freshAgyRec = this.readRawFromDisk();
        if (freshAgyRec) {
          const parsedAgy = parseAgyQuotaPayload(freshAgyRec.raw, { updatedAt: freshAgyRec.mtimeMs || now, now });
          if (parsedAgy) {
            this.applyAgyCandidate(parsedAgy, { fromProbe: false, liveProbe: false, force, now, persist: true });
            agyHandled = true;
          }
        }
      }

      if (force) {
        const codexRes = results[1].status === 'fulfilled' ? results[1].value : null;
        let freshCodexRaw = null;
        let freshCodexMtime = now;
        if (codexRes && typeof codexRes === 'object' && codexRes.source === 'app-server') {
          freshCodexRaw = codexRes;
          freshCodexMtime = codexRes.updatedAt || now;
        } else if (codexRes === undefined && this.readFileRev(this.codexFile) !== beforeCodexRev) {
          const rec = this.readCodexFromDisk();
          if (rec?.raw?.source === 'app-server') {
            freshCodexRaw = rec.raw;
            freshCodexMtime = rec.mtimeMs || now;
          }
        }
        if (freshCodexRaw) {
          const parsedCodex = parseCodexRateLimitsPayload(freshCodexRaw, { updatedAt: freshCodexMtime, now });
          if (parsedCodex) {
            this.bestCodex = refreshCodexResetInSec(
              mergeCodexQuotaMonotonic(this.bestCodex, parsedCodex, { force: true }),
              now,
            );
            codexForced = true;
          }
        }
      }

      if (!agyHandled) this.syncAgyFromDisk(now);
      if (!codexForced) this.syncCodexFromDisk(now);
      const snap = this.buildSnapshot();
      this.onChange?.();
      return snap;
    });
    return this.refreshPromise;
  }
}
