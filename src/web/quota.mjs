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

// Tracks Antigravity CLI (`agy`) and Codex CLI (`codex`) weekly & 5-hour quota remaining fractions.
export class QuotaMonitor {
  constructor({
    stateDir = '',
    codexHome = '',
    onChange = null,
    refreshIntervalMs = 5 * 60 * 1000,
    autoProbe = true,
  } = {}) {
    this.stateDir = stateDir;
    this.codexHome = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    this.onChange = onChange;
    this.refreshIntervalMs = refreshIntervalMs;
    this.autoProbe = Boolean(autoProbe && stateDir && !stateDir.startsWith('/nonexistent'));
    this.file = stateDir ? path.join(stateDir, 'agy-quota.json') : '';
    this.codexFile = stateDir ? path.join(stateDir, 'codex-quota.json') : '';
    this.hookFile = stateDir ? path.join(stateDir, 'agy-quota-hook.sh') : '';
    this.cachedRev = '';
    this.cachedRaw = null;
    this.cachedMtime = 0;
    this.codexCachedRev = '';
    this.codexCachedRaw = null;
    this.codexCachedMtime = 0;
    this.refreshing = false;
    this.refreshPromise = null;
    this.timer = null;

    if (this.autoProbe) {
      this.ensureHookScript();
      this.start();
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
      const rev = `${st.size}:${Math.trunc(st.mtimeMs)}`;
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

  readCodexFromDisk() {
    if (!this.codexFile) return null;
    try {
      const st = fs.statSync(this.codexFile);
      const rev = `${st.size}:${Math.trunc(st.mtimeMs)}`;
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

  snapshot(now = Date.now()) {
    const agyRec = this.readRawFromDisk();
    const agy = agyRec ? parseAgyQuotaPayload(agyRec.raw, { updatedAt: agyRec.mtimeMs, now }) : null;
    const codexRec = this.readCodexFromDisk();
    const codex = codexRec ? parseCodexRateLimitsPayload(codexRec.raw, { updatedAt: codexRec.mtimeMs, now }) : null;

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

  isStale(maxAgeMs = this.refreshIntervalMs) {
    const now = Date.now();
    const agyRec = this.readRawFromDisk();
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

  probeAgy() {
    if (!this.file || !this.hookFile) return Promise.resolve();
    this.ensureHookScript();

    const prevMtime = (() => {
      try { return Math.trunc(fs.statSync(this.file).mtimeMs); } catch { return 0; }
    })();
    const settingsArg = JSON.stringify({
      statusLine: {
        type: 'command',
        command: `${this.hookFile} ${this.file}`,
        enabled: true,
        stack_with_default: true,
      },
    });
    const pyScript = [
      'import json, os, pty, select, subprocess, sys, time',
      'out_file, settings_json, prev_mtime = sys.argv[1], sys.argv[2], int(sys.argv[3])',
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
      '      st = os.stat(out_file)',
      '      if int(st.st_mtime * 1000) > prev_mtime:',
      '        with open(out_file) as f:',
      '          if json.load(f).get("quota"): break',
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
        resolve();
      };
      try {
        const child = spawn('python3', ['-c', pyScript, this.file, settingsArg, String(prevMtime)], {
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
    if (!this.codexFile) return;
    try {
      const payload = await probeCodexRateLimits({ codexHome: this.codexHome });
      if (payload) {
        this.writeCodexToDisk(payload);
      }
    } catch (err) {
      log('warn', 'quota.codex.probe', { message: err.message });
    }
  }

  refresh({ force = false } = {}) {
    if (!this.file && !this.codexFile) return Promise.resolve(this.snapshot());
    if (!force && !this.isStale(30000)) return Promise.resolve(this.snapshot());
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshing = true;
    this.onChange?.();

    this.refreshPromise = Promise.allSettled([
      this.probeAgy(),
      this.probeCodex(),
    ]).then(() => {
      this.refreshing = false;
      this.refreshPromise = null;
      this.cachedRev = '';
      this.codexCachedRev = '';
      const snap = this.snapshot();
      this.onChange?.();
      return snap;
    });
    return this.refreshPromise;
  }
}
