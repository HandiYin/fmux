import { spawn } from 'node:child_process';
import fs from 'node:fs';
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

// Tracks Antigravity CLI (`agy`) weekly & 5-hour quota remaining fractions from the official
// `statusLine` JSON hook, with periodic/on-demand non-intrusive PTY probe refresh.
export class QuotaMonitor {
  constructor({ stateDir = '', onChange = null, refreshIntervalMs = 5 * 60 * 1000, autoProbe = true } = {}) {
    this.stateDir = stateDir;
    this.onChange = onChange;
    this.refreshIntervalMs = refreshIntervalMs;
    this.autoProbe = Boolean(autoProbe && stateDir && !stateDir.startsWith('/nonexistent'));
    this.file = stateDir ? path.join(stateDir, 'agy-quota.json') : '';
    this.hookFile = stateDir ? path.join(stateDir, 'agy-quota-hook.sh') : '';
    this.cachedRev = '';
    this.cachedRaw = null;
    this.cachedMtime = 0;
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

  snapshot(now = Date.now()) {
    const rec = this.readRawFromDisk();
    const parsed = rec ? parseAgyQuotaPayload(rec.raw, { updatedAt: rec.mtimeMs, now }) : null;
    return {
      ...(parsed || {
        source: 'agy',
        updatedAt: 0,
        email: '',
        planTier: '',
        geminiWeekly: null,
        gemini5h: null,
        thirdPartyWeekly: null,
        thirdParty5h: null,
      }),
      refreshing: this.refreshing,
    };
  }

  isStale(maxAgeMs = this.refreshIntervalMs) {
    const rec = this.readRawFromDisk();
    if (!rec || !rec.mtimeMs) return true;
    return Date.now() - rec.mtimeMs >= maxAgeMs;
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

  refresh({ force = false } = {}) {
    if (!this.file || !this.hookFile) return Promise.resolve(this.snapshot());
    if (!force && !this.isStale(30000)) return Promise.resolve(this.snapshot());
    if (this.refreshPromise) return this.refreshPromise;

    this.ensureHookScript();
    this.refreshing = true;
    this.onChange?.();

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

    this.refreshPromise = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.refreshing = false;
        this.refreshPromise = null;
        this.cachedRev = '';
        const snap = this.snapshot();
        this.onChange?.();
        resolve(snap);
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
    return this.refreshPromise;
  }
}
