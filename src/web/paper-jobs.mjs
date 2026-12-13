import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PAPERS_DIR, PaperError } from './papers.mjs';

const VALID_AGENTS = new Set(['agy', 'claude', 'codex', 'dsh']);
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_HISTORY = 30;
const DEFAULT_MEM_LIMIT_PCT = 60;
const DEFAULT_POLL_INTERVAL_MS = 15000;
const DEFAULT_TAIL_BYTES = 32768;
const MAX_TAIL_BYTES = 256 * 1024;
const ERROR_SUMMARY_TAIL_BYTES = 16384;
const ERROR_SUMMARY_MAX_LEN = 160;
const CANCEL_KILL_DELAY_MS = 2000;

export function readSystemMemUsedPct(meminfoPath = '/proc/meminfo') {
  try {
    const raw = fs.readFileSync(meminfoPath, 'utf8');
    let totalKb = 0;
    let availKb = 0;
    for (const line of raw.split('\n')) {
      if (line.startsWith('MemTotal:')) {
        totalKb = parseInt(line.replace(/[^0-9]/g, ''), 10) || 0;
      } else if (line.startsWith('MemAvailable:')) {
        availKb = parseInt(line.replace(/[^0-9]/g, ''), 10) || 0;
      }
      if (totalKb > 0 && availKb > 0) break;
    }
    if (totalKb <= 0) return 0;
    const used = Math.max(0, totalKb - availKb);
    return Math.round((used / totalKb) * 1000) / 10;
  } catch {
    return 0;
  }
}

export function buildPaperJobCommand({ agent = 'agy', prompt = '' } = {}) {
  const cleanAgent = VALID_AGENTS.has(String(agent || '').trim()) ? String(agent).trim() : 'agy';
  const textPrompt = String(prompt || '');
  if (cleanAgent === 'claude') {
    return {
      agent: cleanAgent,
      cmd: 'claude',
      args: ['-p', '--dangerously-skip-permissions', '--effort', 'medium', textPrompt],
    };
  }
  if (cleanAgent === 'codex') {
    return {
      agent: cleanAgent,
      cmd: 'codex',
      args: ['exec', '--yolo', '--skip-git-repo-check', textPrompt],
    };
  }
  // agy (and dsh fallback to agy -p for clean non-interactive exit)
  return {
    agent: cleanAgent,
    cmd: 'agy',
    args: ['--dangerously-skip-permissions', '--model', 'gemini-4-neon-medium', '--output-format', 'text', `-p=${textPrompt}`],
  };
}

function buildSpawnEnv() {
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const curPath = String(process.env.PATH || '');
  const parts = curPath.split(path.delimiter).filter(Boolean);
  const nextPath = parts.includes(localBin) ? curPath : [localBin, ...parts].join(path.delimiter);
  return {
    ...process.env,
    PATH: nextPath,
  };
}

function deriveJobTitle({ paperId = '', source = '', sessionName = '' } = {}) {
  if (paperId) return String(paperId).trim().slice(0, 80);
  const raw = String(source || '').trim();
  if (raw) {
    try {
      if (/^https?:\/\//i.test(raw)) {
        const u = new URL(raw);
        const tail = u.pathname.split('/').filter(Boolean).slice(-2).join('/');
        const label = tail ? `${u.hostname.replace(/^www\./, '')}/${tail}` : u.hostname.replace(/^www\./, '');
        return label.slice(0, 80);
      }
    } catch {}
    const base = path.basename(raw);
    if (base && base !== '.' && base !== '/') return base.slice(0, 80);
    return raw.slice(0, 80);
  }
  return String(sessionName || 'paper-read').slice(0, 80);
}

function makeJobId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `pj_${ts}_${rand}`;
}

function extractLogErrorSummary(logPath) {
  if (!logPath) return '';
  let fd;
  try {
    if (!fs.existsSync(logPath)) return '';
    fd = fs.openSync(logPath, 'r');
    const st = fs.fstatSync(fd);
    const size = st.size || 0;
    if (size <= 0) return '';
    const readLen = Math.min(size, ERROR_SUMMARY_TAIL_BYTES);
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, offset);
    let text = buf.toString('utf8');
    const lastStart = text.lastIndexOf('[paper-job] id=');
    if (lastStart >= 0) {
      const nl = text.indexOf('\n', lastStart);
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const candidates = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      if (!line || line.startsWith('[paper-job]')) continue;
      candidates.push(line);
    }
    if (!candidates.length) return '';
    const errLine = candidates.find((line) => /error:/i.test(line)) || candidates[0];
    return errLine.slice(0, ERROR_SUMMARY_MAX_LEN);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function publicJob(j) {
  return {
    id: j.id,
    paperId: j.paperId || '',
    title: j.title || j.id,
    sourceType: j.sourceType || 'url',
    source: j.source || '',
    mode: j.mode || 'briefing',
    focus: j.focus || '',
    agent: j.agent || 'agy',
    status: j.status,
    createdAt: j.createdAt || 0,
    startedAt: j.startedAt || 0,
    finishedAt: j.finishedAt || 0,
    exitCode: j.exitCode ?? null,
    error: j.error || '',
    logPath: j.logPath || '',
    resultPaperId: j.resultPaperId || '',
  };
}

export function createPaperJobManager({
  paperLib,
  stateDir = '',
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  maxHistory = DEFAULT_MAX_HISTORY,
  memLimitPct = DEFAULT_MEM_LIMIT_PCT,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onChange = () => {},
  spawnFn = spawn,
  readMemPct = readSystemMemUsedPct,
} = {}) {
  const limit = Math.max(1, Number(maxConcurrent) || DEFAULT_MAX_CONCURRENT);
  const historyCap = Math.max(5, Number(maxHistory) || DEFAULT_MAX_HISTORY);
  const memCap = Math.max(10, Math.min(99, Number(memLimitPct) || DEFAULT_MEM_LIMIT_PCT));
  const retryDelayMs = Math.max(200, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);

  const papersRoot = path.resolve(paperLib?.papersDir || stateDir || DEFAULT_PAPERS_DIR);
  const jobsDir = path.join(papersRoot, '_jobs');
  const stateFile = path.join(jobsDir, 'jobs.json');

  const jobs = [];
  const runtimeById = new Map(); // jobId -> { prompt, cwd, sessionName, beforePapers }
  const runningProcs = new Map(); // jobId -> { child, killTimer }
  const cancelKillTimers = new Set();
  let memRetryTimer = null;
  let memPaused = false;
  let lastMemUsedPct = 0;
  let closed = false;

  function ensureJobsDir() {
    fs.mkdirSync(jobsDir, { recursive: true });
  }

  function appendLog(logPath, text) {
    if (!logPath || !text) return;
    try {
      ensureJobsDir();
      fs.appendFileSync(logPath, text, 'utf8');
    } catch {}
  }

  function pruneHistory() {
    if (jobs.length <= historyCap) return;
    const active = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    const finished = jobs
      .filter((j) => j.status !== 'running' && j.status !== 'queued')
      .sort((a, b) => (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));
    const keepFinished = Math.max(0, historyCap - active.length);
    const kept = [...active, ...finished.slice(0, keepFinished)]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    jobs.length = 0;
    jobs.push(...kept);
  }

  function saveState() {
    try {
      ensureJobsDir();
      pruneHistory();
      const payload = JSON.stringify({ jobs: jobs.map(publicJob), updatedAt: Date.now() }, null, 2);
      const tmpPath = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, stateFile);
    } catch {}
  }

  function loadState() {
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      let dirty = false;
      const now = Date.now();
      for (const item of list.slice(0, historyCap)) {
        if (!item || typeof item !== 'object' || !item.id) continue;
        const rec = publicJob(item);
        if (rec.status === 'running' || rec.status === 'queued') {
          rec.status = 'failed';
          rec.finishedAt = now;
          rec.error = '服务重启中断，可点击重试';
          dirty = true;
        }
        jobs.push(rec);
      }
      if (dirty) saveState();
    } catch {}
  }

  loadState();

  function notify() {
    try { onChange(); } catch {}
  }

  function scheduleMemRetry() {
    if (closed || memRetryTimer) return;
    memRetryTimer = setTimeout(() => {
      memRetryTimer = null;
      pump();
    }, retryDelayMs);
    if (typeof memRetryTimer.unref === 'function') memRetryTimer.unref();
  }

  function clearMemRetry() {
    if (memRetryTimer) {
      clearTimeout(memRetryTimer);
      memRetryTimer = null;
    }
  }

  function capturePaperMtimes() {
    const map = new Map();
    try {
      const list = paperLib?.listPapers?.({ sort: 'updated_desc' });
      for (const p of list?.papers || []) {
        map.set(p.id, Number(p.updatedAt || 0));
      }
    } catch {}
    return map;
  }

  function detectResultPaperId(job, beforeMap) {
    if (job.paperId) return job.paperId;
    try {
      const list = paperLib?.listPapers?.({ sort: 'updated_desc' });
      const papers = list?.papers || [];
      const changed = [];
      for (const p of papers) {
        const prev = beforeMap?.get(p.id);
        if (prev === undefined || Number(p.updatedAt || 0) > prev) {
          changed.push(p);
        }
      }
      if (changed.length) {
        changed.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return changed[0].id;
      }
    } catch {}
    return '';
  }

  function startJob(job) {
    const rt = runtimeById.get(job.id);
    if (!rt) {
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.error = '缺少任务执行上下文，请重试';
      saveState();
      notify();
      return;
    }

    const { cmd, args } = buildPaperJobCommand({ agent: job.agent, prompt: rt.prompt });
    job.status = 'running';
    job.startedAt = Date.now();
    job.finishedAt = 0;
    job.exitCode = null;
    job.error = '';
    rt.beforePapers = capturePaperMtimes();

    ensureJobsDir();
    appendLog(
      job.logPath,
      `\n[paper-job] id=${job.id} agent=${job.agent} mode=${job.mode} cmd=${cmd} cwd=${rt.cwd} started=${new Date(job.startedAt).toISOString()}\n`,
    );

    let child;
    try {
      child = spawnFn(cmd, args, {
        cwd: rt.cwd,
        env: buildSpawnEnv(),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.error = err?.message || String(err);
      appendLog(job.logPath, `[paper-job] spawn error: ${job.error}\n`);
      runtimeById.delete(job.id);
      saveState();
      notify();
      return;
    }

    const procEntry = { child, killTimer: null };
    runningProcs.set(job.id, procEntry);
    saveState();
    notify();

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        appendLog(job.logPath, Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        appendLog(job.logPath, Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      });
    }

    let settled = false;
    const finish = ({ code = null, signal = null, err = null } = {}) => {
      if (settled) return;
      settled = true;
      const entry = runningProcs.get(job.id);
      if (entry?.killTimer) clearTimeout(entry.killTimer);
      runningProcs.delete(job.id);
      const beforePapers = rt.beforePapers;
      runtimeById.delete(job.id);

      if (job.status !== 'cancelled') {
        job.finishedAt = Date.now();
        job.exitCode = typeof code === 'number' ? code : null;
        if (err) {
          job.status = 'failed';
          job.error = err.message || String(err);
          appendLog(job.logPath, `\n[paper-job] error: ${job.error}\n`);
        } else if (code === 0) {
          job.status = 'done';
          job.error = '';
          job.resultPaperId = detectResultPaperId(job, beforePapers);
          appendLog(job.logPath, `\n[paper-job] finished exitCode=0 resultPaperId=${job.resultPaperId || '-'}\n`);
        } else {
          job.status = 'failed';
          if (signal) {
            job.error = `进程被信号 ${signal} 终止`;
          } else {
            const detail = extractLogErrorSummary(job.logPath);
            const codeLabel = `退出码 ${code ?? 'unknown'}`;
            job.error = detail ? `${codeLabel} · ${detail}` : codeLabel;
          }
          appendLog(job.logPath, `\n[paper-job] failed exitCode=${code ?? 'null'} signal=${signal || '-'}\n`);
        }
      }
      saveState();
      notify();
      if (!closed) pump();
    };

    if (typeof child.on === 'function') {
      child.on('error', (err) => finish({ err }));
      child.on('close', (code, signal) => finish({ code, signal }));
      child.on('exit', (code, signal) => {
        // Fallback in case a mock child emits only 'exit' without 'close'
        if (!child.stdout && !child.stderr) finish({ code, signal });
      });
    }
  }

  function pump() {
    if (closed) return;
    const queued = jobs
      .filter((j) => j.status === 'queued')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    if (!queued.length) {
      memPaused = false;
      clearMemRetry();
      return;
    }

    if (runningProcs.size >= limit) return;

    const memPct = Number(readMemPct() || 0);
    lastMemUsedPct = memPct;
    if (memPct > memCap) {
      const changed = !memPaused;
      memPaused = true;
      scheduleMemRetry();
      if (changed) notify();
      return;
    }

    memPaused = false;
    clearMemRetry();

    for (const next of queued) {
      if (runningProcs.size >= limit) break;
      const curMem = Number(readMemPct() || 0);
      lastMemUsedPct = curMem;
      if (curMem > memCap) {
        memPaused = true;
        scheduleMemRetry();
        notify();
        break;
      }
      startJob(next);
    }
  }

  function enqueue({
    sourceType = 'url',
    source = '',
    mode = 'briefing',
    focus = '',
    paperId = '',
    agent = 'agy',
  } = {}) {
    if (!paperLib || typeof paperLib.prepareReadSession !== 'function') {
      throw new PaperError(500, '论文库未初始化');
    }
    const cleanAgent = VALID_AGENTS.has(String(agent || '').trim()) ? String(agent).trim() : 'agy';
    const prep = paperLib.prepareReadSession({
      sourceType,
      source,
      mode,
      focus,
      paperId,
    });

    const id = makeJobId();
    const logPath = path.join(jobsDir, `${id}.log`);
    const job = {
      id,
      paperId: String(paperId || '').trim(),
      title: deriveJobTitle({ paperId, source, sessionName: prep.sessionName }),
      sourceType: String(sourceType || (paperId ? 'local' : 'url')).trim().toLowerCase(),
      source: String(source || '').trim(),
      mode: prep.mode,
      focus: String(focus || '').trim().slice(0, 800),
      agent: cleanAgent,
      status: 'queued',
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      exitCode: null,
      error: '',
      logPath,
      resultPaperId: '',
    };

    runtimeById.set(id, {
      prompt: prep.prompt,
      cwd: prep.cwd,
      sessionName: prep.sessionName,
      beforePapers: null,
    });
    jobs.unshift(job);
    saveState();
    notify();
    pump();
    return publicJob(job);
  }

  function findJob(jobId) {
    const id = String(jobId || '').trim();
    const job = jobs.find((j) => j.id === id);
    if (!job) throw new PaperError(404, `未找到精读任务: ${id}`);
    return job;
  }

  function killProcessGroup(child, sig) {
    const pid = Number(child?.pid || 0);
    if (pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {}
    }
    try {
      child?.kill?.(sig);
    } catch {}
  }

  function cancel(jobId) {
    const job = findJob(jobId);
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return publicJob(job);
    }
    const wasRunning = job.status === 'running';
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    job.error = '已手动取消';
    appendLog(job.logPath, '\n[paper-job] cancelled by user\n');

    if (wasRunning) {
      const entry = runningProcs.get(job.id);
      runningProcs.delete(job.id);
      if (entry?.child) {
        killProcessGroup(entry.child, 'SIGTERM');
        const kt = setTimeout(() => {
          cancelKillTimers.delete(kt);
          killProcessGroup(entry.child, 'SIGKILL');
        }, CANCEL_KILL_DELAY_MS);
        if (typeof kt.unref === 'function') kt.unref();
        cancelKillTimers.add(kt);
        if (typeof entry.child.once === 'function') {
          entry.child.once('close', () => {
            clearTimeout(kt);
            cancelKillTimers.delete(kt);
          });
        }
      }
    }
    runtimeById.delete(job.id);
    saveState();
    notify();
    if (!closed) pump();
    return publicJob(job);
  }

  function retry(jobId) {
    const job = findJob(jobId);
    if (job.status === 'running' || job.status === 'queued') {
      throw new PaperError(409, '任务正在进行或排队中，无需重试');
    }
    const prep = paperLib.prepareReadSession({
      sourceType: job.sourceType,
      source: job.source,
      mode: job.mode,
      focus: job.focus,
      paperId: job.paperId,
    });
    job.status = 'queued';
    job.createdAt = Date.now();
    job.startedAt = 0;
    job.finishedAt = 0;
    job.exitCode = null;
    job.error = '';
    job.resultPaperId = '';
    runtimeById.set(job.id, {
      prompt: prep.prompt,
      cwd: prep.cwd,
      sessionName: prep.sessionName,
      beforePapers: null,
    });
    appendLog(job.logPath, `\n[paper-job] retry requested at ${new Date().toISOString()}\n`);
    saveState();
    notify();
    pump();
    return publicJob(job);
  }

  function dismiss(jobId) {
    const job = findJob(jobId);
    if (job.status === 'running' || job.status === 'queued') {
      throw new PaperError(409, '进行中或排队中的任务请先取消再清除');
    }
    const idx = jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) jobs.splice(idx, 1);
    runtimeById.delete(job.id);
    try {
      if (job.logPath && fs.existsSync(job.logPath)) fs.unlinkSync(job.logPath);
    } catch {}
    saveState();
    notify();
    return { ok: true };
  }

  function readLog(jobId, { tailBytes = DEFAULT_TAIL_BYTES } = {}) {
    const job = findJob(jobId);
    const maxBytes = Math.max(1024, Math.min(MAX_TAIL_BYTES, Number(tailBytes) || DEFAULT_TAIL_BYTES));
    if (!job.logPath || !fs.existsSync(job.logPath)) {
      return { id: job.id, status: job.status, log: '', truncated: false, size: 0 };
    }
    let fd;
    try {
      fd = fs.openSync(job.logPath, 'r');
      const st = fs.fstatSync(fd);
      const size = st.size || 0;
      const readLen = Math.min(size, maxBytes);
      const offset = Math.max(0, size - readLen);
      const buf = Buffer.alloc(readLen);
      if (readLen > 0) fs.readSync(fd, buf, 0, readLen, offset);
      return {
        id: job.id,
        status: job.status,
        log: buf.toString('utf8'),
        truncated: size > maxBytes,
        size,
      };
    } catch {
      return { id: job.id, status: job.status, log: '', truncated: false, size: 0 };
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  function snapshot() {
    let activeCount = 0;
    let queuedCount = 0;
    for (const j of jobs) {
      if (j.status === 'running') activeCount += 1;
      else if (j.status === 'queued') queuedCount += 1;
    }
    return {
      jobs: jobs.map(publicJob),
      activeCount,
      queuedCount,
      maxConcurrent: limit,
      memPaused,
      memUsedPct: lastMemUsedPct,
    };
  }

  function close() {
    closed = true;
    clearMemRetry();
    for (const kt of cancelKillTimers) clearTimeout(kt);
    cancelKillTimers.clear();
    for (const entry of runningProcs.values()) {
      if (entry?.killTimer) clearTimeout(entry.killTimer);
    }
  }

  return {
    enqueue,
    cancel,
    retry,
    dismiss,
    readLog,
    snapshot,
    pump,
    close,
    jobsDir,
  };
}
