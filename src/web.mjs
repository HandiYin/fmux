import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { inferEffortFromModel, listAgyModels, planAgyRelaunch, selectRelaunchableAgySessions } from './agy.mjs';
import { listTasks, readTaskLog, runningTasks } from './agy-tasks.mjs';
import { formatCodexModelDisplay, listCodexModelsLive } from './codex.mjs';
import { createFeishuOidc, parseCookies } from './feishu-oidc.mjs';
import { GpuRegistry } from './gpu.mjs';
import { createHighlighter } from './highlight.mjs';
import { OpsEngine } from './ops.mjs';
import { findDialog, keysFor, keysForMulti, looksWorking } from './screen.mjs';
import { detectSessionAttention } from './attention.mjs';
import { DEFAULT_WORKER_AGENT, DEFAULT_WORKER_AGY_EFFORT, extractSessionPaneInstanceId, hasAgyPromptDraft, TeamCoordinator, TeamError } from './team.mjs';
import { adapters, lastTurnsWithMeta } from './transcript.mjs';
import { log, sh, sleep } from './util.mjs';
import { createAgyRelaunchCoordinator } from './web/agy-relaunch.mjs';
import { BtwBranchManager } from './web/btw.mjs';
import { createLocalDir, handleLoopbackProxy, handleLoopbackUpgrade, listLocalDirs, readFileMetaPayload, resolveOpenLocalTarget, serveLocalFile } from './web/files.mjs';
import { computeSessionHealth, generateHandoffBrief, suggestSuccessorName } from './web/handoff.mjs';
import { HandoffCoordinator } from './web/handoff-coordinator.mjs';
import { createKeyResultsStore, handleKeyResultsHttp, keyResultSessionIdentity } from './web/key-results.mjs';
import { renderOidcLoginGate } from './web/login-page.mjs';
import { findWorkspaceMentions } from './web/mentions.mjs';
import { createPaperLibrary, DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_PAPERS_DIR, PaperError } from './web/papers.mjs';
import { createPaperJobManager } from './web/paper-jobs.mjs';
import { ProjectContextRefresher } from './web/project-context-refresh.mjs';
import { buildProjectInjectPrompt, createProjectStore, createProjectWorktree, ProjectError, readProjectGitInfo, sessionProjectIdentity } from './web/projects.mjs';
import { SessionQueueManager } from './web/queue.mjs';
import { QuotaMonitor } from './web/quota.mjs';
import { computeAutoHideCandidates, DEFAULT_AUTO_HIDE_IDLE_USER_MS } from './web/session-hygiene.mjs';
import { ensureLocalTlsCerts } from './web/tls.mjs';
import { VoiceEngine } from './web/voice.mjs';
import { createWallpaperStore } from './web/wallpaper.mjs';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const UI_HTML = path.join(WEB_DIR, 'ui.html');
const STATIC_ASSETS = new Map([
  ['/assets/app.css', { file: path.join(WEB_DIR, 'assets', 'app.css'), mime: 'text/css; charset=utf-8' }],
  ['/assets/markdown.js', { file: path.join(WEB_DIR, 'assets', 'markdown.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/wallpaper.js', { file: path.join(WEB_DIR, 'assets', 'wallpaper.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/voice.js', { file: path.join(WEB_DIR, 'assets', 'voice.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/projects.js', { file: path.join(WEB_DIR, 'assets', 'projects.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/papers.js', { file: path.join(WEB_DIR, 'assets', 'papers.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/key-results.js', { file: path.join(WEB_DIR, 'assets', 'key-results.js'), mime: 'application/javascript; charset=utf-8' }],
  ['/assets/app.js', { file: path.join(WEB_DIR, 'assets', 'app.js'), mime: 'application/javascript; charset=utf-8' }],
]);

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function safeDecodeParam(raw) {
  const s = String(raw || '');
  try { return decodeURIComponent(s); } catch { return s; }
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseStrictIndex(val) {
  if (typeof val === 'number' && Number.isInteger(val)) return val;
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  return null;
}

function stripProxyToken(url, hasToken) {
  if (!hasToken || !url.searchParams.has('token')) return url.search || '';
  const sp = new URLSearchParams(url.search);
  sp.delete('token');
  const q = sp.toString();
  return q ? `?${q}` : '';
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data, req = null) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  if (body.length >= 2048 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(body, { level: 1 });
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Cache-Control': 'no-store',
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readTranscriptRev(file, bindingGen = 0) {
  if (!file) return '';
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${bindingGen}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return '';
  }
}

function pidIsAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function psParentIsShell(pid) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return false;
  try {
    const ppidOut = await sh('ps', ['-o', 'ppid=', '-p', String(target)], { timeout: 2000 });
    const ppid = Number(String(ppidOut || '').trim().split(/\s+/)[0]);
    if (!Number.isFinite(ppid) || ppid <= 0) return false;
    const commOut = await sh('ps', ['-o', 'comm=', '-p', String(ppid)], { timeout: 2000 });
    const comm = path.basename(String(commOut || '').trim().replace(/^-/, '')).toLowerCase();
    return /^(bash|zsh|sh|dash|fish)$/.test(comm);
  } catch {
    return false;
  }
}

// Lightweight HTTP + SSE server sharing the live Registry, Router, OpsEngine, and GpuRegistry,
// with Feishu OIDC auth, modular static UI assets, candidate message queue, and DeepSeek highlighting.
export function startWebServer({
  router,
  cfg,
  ops = null,
  gpu = null,
  projectStore: customProjectStore = null,
  keyResultsStore: customKeyResultsStore = null,
  team: customTeam = null,
  getAppSecret,
  oidc: customOidc = null,
  highlighter: customHighlighter = null,
  projectContextRefresher: customProjectContextRefresher = null,
  fetchImpl,
  paperJobSpawnFn = null,
  paperJobReadMemPct = null,
}) {
  const webCfg = cfg.web || {};
  const host = webCfg.host || '127.0.0.1';
  const port = webCfg.port ?? 18790;
  const token = String(webCfg.token || '').trim();
  const oidcCfg = webCfg.oidc || {};
  const oidcEnabled = Boolean(oidcCfg.enabled || customOidc);
  const oidc = customOidc || (oidcEnabled ? createFeishuOidc({
    appId: cfg.app?.id || '',
    getAppSecret: getAppSecret || (async () => ''),
    tenant: cfg.app?.tenant || 'feishu',
    ownerOpenId: cfg.owner?.openId || '',
    allowedOpenIds: oidcCfg.allowedOpenIds || [],
    redirectUri: oidcCfg.redirectUri || '',
    publicUrl: webCfg.publicUrl || '',
    sessionTtlMs: Math.max(1, Number(oidcCfg.sessionHours || 24)) * 3600 * 1000,
    sessionsFile: cfg.stateDir && cfg.stateDir !== '/nonexistent' ? path.join(cfg.stateDir, 'oidc-sessions.json') : '',
    fetchImpl,
  }) : null);

  const ownedOps = !ops && !router.ops;
  const opsEngine = ops || router.ops || new OpsEngine({ router, stateDir: '' });
  const ownedGpu = !gpu && !router.gpu;
  const gpuRegistry = gpu || router.gpu || new GpuRegistry({ registry: router.registry, stateDir: '' });
  router.ops ??= opsEngine;
  router.gpu ??= gpuRegistry;

  const hlCfg = cfg.highlight || {};
  const highlighter = customHighlighter || createHighlighter({
    stateDir: cfg.stateDir && cfg.stateDir !== '/nonexistent' ? cfg.stateDir : '',
    baseUrl: hlCfg.baseUrl || 'https://api.deepseek.com/v1',
    model: hlCfg.model || 'deepseek-flash',
    apiKey: hlCfg.apiKey || '',
    enabled: hlCfg.enabled !== false,
    fetchImpl,
  });

  const wallpaperStore = createWallpaperStore(cfg.stateDir);
  const paperLib = createPaperLibrary({
    papersDir: webCfg.papersDir || process.env.FMUX_PAPERS_DIR || DEFAULT_PAPERS_DIR,
  });
  const paperJobMgr = createPaperJobManager({
    paperLib,
    stateDir: cfg.stateDir,
    onChange: () => broadcast(),
    ...(paperJobSpawnFn ? { spawnFn: paperJobSpawnFn } : {}),
    ...(paperJobReadMemPct ? { readMemPct: paperJobReadMemPct } : {}),
  });
  const papersMaxUploadBytes = Number(webCfg.papersMaxUploadBytes) > 0
    ? Number(webCfg.papersMaxUploadBytes)
    : DEFAULT_MAX_UPLOAD_BYTES;
  const sseClients = new Set();

  let pushTimer = null;
  const writeSse = (res, chunk) => {
    if (res.destroyed || res.writableEnded) {
      sseClients.delete(res);
      return;
    }
    if (res.writableLength > 2 * 1024 * 1024) {
      sseClients.delete(res);
      try { res.destroy(); } catch {}
      return;
    }
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  };
  let pushInflight = false;
  let pushPending = false;
  const pushStateNow = async () => {
    if (!sseClients.size) return;
    if (pushInflight) {
      pushPending = true;
      return;
    }
    pushInflight = true;
    try {
      do {
        pushPending = false;
        if (!sseClients.size) break;
        const payload = `event: state\ndata: ${JSON.stringify(await snapshot())}\n\n`;
        for (const res of [...sseClients]) writeSse(res, payload);
      } while (pushPending && sseClients.size);
    } catch (err) {
      log('warn', 'web.broadcast', { message: err.message });
    } finally {
      pushInflight = false;
    }
  };
  const broadcast = ({ immediate = false } = {}) => {
    if (!sseClients.size) return;
    if (immediate) {
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
      void pushStateNow();
      return;
    }
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void pushStateNow();
    }, 150);
    pushTimer.unref?.();
  };

  let agyRelaunch = null;
  const queueMgr = new SessionQueueManager({
    router,
    broadcast,
    isRelaunching: (k) => Boolean(agyRelaunch?.isQueueDeliveryBlocked(k)),
    ...(typeof webCfg.queueVerifyMs === 'number' ? { verifyDelayMs: webCfg.queueVerifyMs } : {}),
  });
  const quotaMonitor = new QuotaMonitor({
    stateDir: cfg.stateDir,
    onChange: broadcast,
    onAccountSwitch: (ev) => agyRelaunch?.handleAccountSwitch(ev),
    autoProbe: cfg.web?.quotaProbe !== false,
  });
  const voiceEngine = new VoiceEngine({
    stateDir: cfg.stateDir,
    voiceDir: cfg.web?.voiceDir || '',
    apiKey: cfg.highlight?.apiKey || '',
    baseUrl: cfg.highlight?.baseUrl || '',
    deepseekAsr: cfg.web?.deepseekAsr !== false,
    deepseekTts: cfg.web?.deepseekTts !== false,
    fetchImpl,
  });
  let actualHttpsPort = 0;
  let tlsInfo = null;

  // Metadata-keyed (bindingGen:dev:ino:size:mtimeNs, zero hashing) transcript turns cache so tab switches are <1ms.
  const MAX_TRANSCRIPT_TAIL_BYTES = 12 * 1024 * 1024;
  const MAX_DISPLAY_TURNS = 80;
  const bindingMeta = new Map(); // session.key -> { file, gen }
  function sessionTranscriptRev(session) {
    if (!session?.transcript) return '';
    const key = session.key || session.transcript;
    const prev = bindingMeta.get(key);
    if (!prev || prev.file !== session.transcript) {
      const gen = (prev?.gen || 0) + 1;
      bindingMeta.set(key, { file: session.transcript, gen });
      return readTranscriptRev(session.transcript, gen);
    }
    return readTranscriptRev(session.transcript, prev.gen);
  }
  const turnsCache = new Map(); // file -> { rev, turns, omittedTurns, truncatedByBytes }
  function getCachedTurns(session, { force = false } = {}) {
    if (!session?.transcript || !adapters[session.kind]) return { rev: '', turns: [], omittedTurns: 0, truncatedByBytes: false, transcriptPath: '' };
    const file = session.transcript;
    const rev = sessionTranscriptRev(session);
    if (!rev) return { rev: '', turns: [], omittedTurns: 0, truncatedByBytes: false, transcriptPath: file };
    const hit = turnsCache.get(file);
    if (!force && hit && hit.rev === rev) return hit;
    const { turns: parsed, truncatedByBytes } = lastTurnsWithMeta(file, adapters[session.kind], MAX_TRANSCRIPT_TAIL_BYTES);
    const sliced = parsed.slice(-MAX_DISPLAY_TURNS);
    const omittedTurns = Math.max(0, parsed.length - sliced.length);
    const turns = sliced.map((t, idx) => ({
      ...t,
      eventId: t.eventId ?? null,
      byteOffset: typeof t.byteOffset === 'number' && Number.isFinite(t.byteOffset) ? t.byteOffset : null,
      absTurnIndex: truncatedByBytes ? null : (omittedTurns + idx),
    }));
    const entry = { rev, turns, omittedTurns, truncatedByBytes, transcriptPath: file };
    turnsCache.set(file, entry);
    if (turnsCache.size > 32) turnsCache.delete(turnsCache.keys().next().value);
    return entry;
  }

  const memHidden = new Set();
  const sessionHideId = (s) => String(s?.tmuxSession || s?.name || s?.key || '').trim();
  const getHiddenSet = () => {
    const saved = router.store?.get?.('hiddenSessions');
    if (Array.isArray(saved)) return new Set(saved.filter(Boolean));
    return memHidden;
  };
  const saveHiddenSet = (nextSet) => {
    const arr = [...nextSet].filter(Boolean);
    memHidden.clear();
    for (const item of arr) memHidden.add(item);
    router.store?.set?.('hiddenSessions', arr);
  };

  const memUnhiddenAt = {};
  const getUnhiddenAtMap = () => {
    const saved = router.store?.get?.('unhiddenAtSessions');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return { ...saved };
    return { ...memUnhiddenAt };
  };
  const saveUnhiddenAtMap = (nextMap) => {
    const clean = (nextMap && typeof nextMap === 'object' && !Array.isArray(nextMap)) ? { ...nextMap } : {};
    for (const k of Object.keys(memUnhiddenAt)) delete memUnhiddenAt[k];
    Object.assign(memUnhiddenAt, clean);
    router.store?.set?.('unhiddenAtSessions', clean);
  };

  const memHiddenProjects = new Set();
  const getHiddenProjectsSet = () => {
    const saved = router.store?.get?.('hiddenProjects');
    if (Array.isArray(saved)) return new Set(saved.filter(Boolean));
    return memHiddenProjects;
  };
  const saveHiddenProjectsSet = (nextSet) => {
    const arr = [...nextSet].filter(Boolean);
    memHiddenProjects.clear();
    for (const item of arr) memHiddenProjects.add(item);
    router.store?.set?.('hiddenProjects', arr);
  };

  const btwMgr = new BtwBranchManager({
    router,
    cfg,
    getTurnCount: (s) => getCachedTurns(s).turns.length,
    getForkAnchor: (s) => {
      const entry = getCachedTurns(s);
      const lastTurn = entry.turns.at(-1) || null;
      return {
        eventId: lastTurn?.eventId || '',
        byteOffset: typeof lastTurn?.byteOffset === 'number' && Number.isFinite(lastTurn.byteOffset) ? lastTurn.byteOffset : null,
        absTurnCount: entry.truncatedByBytes ? null : (Number(entry.omittedTurns || 0) + entry.turns.length),
      };
    },
    agyHome: webCfg.agyHome || undefined,
  });
  const projectStore = customProjectStore || router.projectStore || createProjectStore(cfg.stateDir);
  router.projectStore ??= projectStore;
  const keyResultsStore = customKeyResultsStore || router.keyResultsStore || createKeyResultsStore(cfg.stateDir, { onChange: () => broadcast({ immediate: true }) });
  router.keyResultsStore ??= keyResultsStore;
  const ownedTeam = !customTeam && !router.team;
  const teamCoordinator = customTeam || router.team || new TeamCoordinator({
    router,
    projectStore,
    stateDir: cfg.stateDir,
    ...(typeof webCfg.teamWakeupDebounceMs === 'number' ? { wakeupDebounceMs: webCfg.teamWakeupDebounceMs } : {}),
  });
  router.team ??= teamCoordinator;
  teamCoordinator.setDeliverer((s, txt, opts) => queueMgr.enqueueOrSend(s, txt, opts));
  teamCoordinator.setQueueChecker((s, { queuedOnly = false } = {}) => queueMgr.serialize(s).some((x) => !queuedOnly || x.state === 'queued'));
  queueMgr.setBeforeInject((s, item) => teamCoordinator.onHumanMessage(s, item.text, { council: Boolean(item.council) }));
  queueMgr.setOnItemInjected((s, item) => {
    if (item?.meta?.taskId) {
      teamCoordinator.onQueuedTaskDelivered(s, item.meta.taskId, item.meta.dispatchId || '');
    }
  });
  if (ownedTeam) teamCoordinator.wire();

  const snapshot = async ({ fullTeams = false } = {}) => {
    const rawSessions = await router.api.ls({ stable: true });
    const hidden = getHiddenSet();
    const hiddenProjSet = getHiddenProjectsSet();
    const { byParent, byBranch } = btwMgr.liveState();
    const projectSnap = projectStore.snapshot();
    let visIdx = 0;
    const sessions = rawSessions.map((s) => {
      const live = router.registry.sessions.get(s.key) || s;
      const pendingQueue = queueMgr.serialize(live);
      const branchRec = byBranch.get(s.key) || null;
      const childRec = byParent.get(s.key) || null;
      const isBtwBranch = Boolean(branchRec);
      const isHidden = hidden.has(sessionHideId(live));
      let proj = projectStore.resolveForSession(live);
      if (!proj.projectId && branchRec?.parentKey) {
        const parentLive = router.registry.sessions.get(branchRec.parentKey);
        if (parentLive) {
          const pProj = projectStore.resolveForSession(parentLive);
          if (pProj.projectId) proj = { projectId: pProj.projectId, auto: true };
        }
      }
      const cachedTurns = live.transcript ? (turnsCache.get(live.transcript) || null) : null;
      const health = computeSessionHealth(live, cachedTurns);
      const teamBadge = teamCoordinator.sessionBadge(live);
      const queuePaused = queueMgr.isPaused(live);
      const latestReplyText = live.lastText || cachedTurns?.turns?.at(-1)?.texts?.join('\n\n') || '';
      const attention = detectSessionAttention({
        session: live,
        dialog: live.dialog || null,
        teamBadge,
        pendingQueue,
        queuePaused,
        lastText: latestReplyText,
      });
      const runningOnlyTasks = Array.isArray(s.tasks)
        ? s.tasks
          .filter((t) => t && t.status === 'running')
          .map((t) => ({
            id: t.id,
            shortId: t.shortId,
            kind: t.kind,
            status: t.status,
            description: String(t.description || '').slice(0, 140),
            startedAt: t.startedAt || 0,
            hasLog: Boolean(t.logFile || t.hasLog),
            subagentType: t.subagentType || '',
            subagentRole: t.subagentRole || '',
            subagentModel: t.subagentModel || '',
          }))
        : [];
      const activeSubagents = Array.isArray(s.activeSubagents)
        ? s.activeSubagents
        : (Array.isArray(live.activeSubagents) ? live.activeSubagents : []);
      const activeSubagentCount = Number.isFinite(Number(s.activeSubagentCount))
        ? Number(s.activeSubagentCount)
        : activeSubagents.length;
      return {
        ...s,
        activeSubagents,
        activeSubagentCount,
        tasks: runningOnlyTasks,
        hidden: isHidden,
        isBtwBranch,
        projectId: proj.projectId,
        projectAuto: proj.auto,
        krSessionId: keyResultSessionIdentity(live),
        isSuperadmin: Boolean(projectStore.isSuperadmin?.(live)),
        health,
        team: teamBadge,
        autorun: teamCoordinator.getSessionAutorunState(live),
        attention,
        btwParentKey: branchRec?.parentKey || '',
        btwParentName: branchRec?.parentName || '',
        btwForked: Boolean(branchRec?.forked ?? childRec?.forked),
        btwBaseTurnCount: Number(branchRec?.baseTurnCount || 0),
        btwBaseEventId: String(branchRec?.baseEventId || ''),
        btwBaseByteOffset: typeof branchRec?.baseByteOffset === 'number' && Number.isFinite(branchRec.baseByteOffset) ? branchRec.baseByteOffset : null,
        btwBaseAbsTurnCount: typeof branchRec?.baseAbsTurnCount === 'number' && Number.isFinite(branchRec.baseAbsTurnCount) ? branchRec.baseAbsTurnCount : null,
        btwBranchKey: childRec?.branchKey || '',
        btwBranchStatus: childRec?.branch?.status || '',
        btwBranchName: childRec?.branch?.name || '',
        unitId: isHidden ? 0 : ++visIdx,
        dialog: live.dialog || null,
        transcriptRev: sessionTranscriptRev(live),
        pendingQueue,
        queuePaused,
      };
    });
    const krSnap = keyResultsStore.countsSnapshot();
    return {
      sessions,
      projects: projectSnap.projects.map((p) => ({ ...p, hidden: hiddenProjSet.has(p.id) })),
      keyResultsVersion: krSnap.version,
      keyResultCounts: krSnap.counts,
      teams: fullTeams ? teamCoordinator.snapshotAll() : teamCoordinator.snapshotAllSummary(),
      status: await router.api.status(),
      agents: Object.keys(cfg.agents || {}),
      ops: opsEngine.snapshot(),
      gpu: gpuRegistry.snapshot(),
      quota: quotaMonitor.snapshot(),
      voice: { ...voiceEngine.status(), httpsPort: actualHttpsPort },
      httpsPort: actualHttpsPort,
      wallpaperVersion: wallpaperStore.readMeta()?.updatedAt || 0,
      paperJobs: paperJobMgr.snapshot(),
      oidcEnabled,
      now: Date.now(),
    };
  };

  const onRegSessionProgress = (session) => {
    if (session) {
      queueMgr.reconcile(session);
      if (session.status !== 'working' && session.status !== 'blocked' && !agyRelaunch?.isQueueDeliveryBlocked(session.key)) {
        queueMgr.maybeFlush(session);
      }
    }
    broadcast();
  };
  const staticAssetCache = new Map();
  const projectContextRefresher = customProjectContextRefresher || new ProjectContextRefresher({
    projectStore,
    fetchImpl,
    apiKey: hlCfg.apiKey || '',
    baseUrl: hlCfg.baseUrl || '',
    model: hlCfg.model || 'deepseek-flash',
    cooldownMs: typeof webCfg.projectContextCooldownMs === 'number' ? webCfg.projectContextCooldownMs : undefined,
    staleMs: typeof webCfg.projectContextStaleMs === 'number' ? webCfg.projectContextStaleMs : undefined,
    autoEnabled: hlCfg.enabled !== false && webCfg.projectContextAutoRefresh !== false,
    onChange: () => broadcast(),
  });
  if (typeof teamCoordinator.setProjectContextTrigger === 'function') {
    teamCoordinator.setProjectContextTrigger((projectId, opts = {}) => {
      const proj = projectStore.get(projectId);
      if (proj) projectContextRefresher.maybeTrigger(proj, opts);
    });
  }
  const projectContextSweepTimer = setInterval(() => {
    const hiddenSet = getHiddenProjectsSet();
    const projects = projectStore.snapshot().projects.filter((p) => !hiddenSet.has(p.id));
    void projectContextRefresher.sweepStaleProjects(projects).catch((err) => {
      log('warn', 'web.project_context_sweep', { message: err?.message || String(err) });
    });
  }, 30 * 60 * 1000);
  projectContextSweepTimer.unref?.();
  const rawAutoHideMs = webCfg.autoHideIdleUserSessionMs;
  const autoHideIdleUserMs = typeof rawAutoHideMs === 'number' && Number.isFinite(rawAutoHideMs)
    ? (rawAutoHideMs <= 0 ? 0 : rawAutoHideMs)
    : DEFAULT_AUTO_HIDE_IDLE_USER_MS;
  const sweepAutoHideIdleUserSessions = () => {
    if (autoHideIdleUserMs <= 0) return [];
    const sessions = router.registry.list();
    const { byParent, byBranch } = btwMgr.liveState();
    const hid = getHiddenSet();
    const unhiddenAtMap = getUnhiddenAtMap();
    const candidates = computeAutoHideCandidates({
      sessions,
      teams: teamCoordinator?.data?.teams || {},
      isSuperadmin: (s) => Boolean(projectStore.isSuperadmin?.(s)),
      hiddenSet: hid,
      unhiddenAtMap,
      btwParentKeys: new Set(byParent.keys()),
      btwBranchKeys: new Set(byBranch.keys()),
      hasPendingQueue: (s) => queueMgr.serialize(s).length > 0,
      now: Date.now(),
      idleMs: autoHideIdleUserMs,
    });
    if (!candidates.length) return [];
    for (const c of candidates) hid.add(c.hideId);
    saveHiddenSet(hid);
    log('info', 'web.auto_hide_idle_sessions', {
      count: candidates.length,
      sessions: candidates.map((c) => c.hideId),
      idleThresholdMs: autoHideIdleUserMs,
    });
    broadcast({ immediate: true });
    return candidates;
  };
  const autoHideStartupDelayMs = typeof webCfg.autoHideStartupDelayMs === 'number' && Number.isFinite(webCfg.autoHideStartupDelayMs) && webCfg.autoHideStartupDelayMs >= 0
    ? webCfg.autoHideStartupDelayMs
    : 5000;
  const autoHideStartupTimer = autoHideIdleUserMs > 0
    ? setTimeout(() => {
      try { sweepAutoHideIdleUserSessions(); } catch (err) { log('warn', 'web.auto_hide_sweep', { message: err?.message || String(err) }); }
    }, autoHideStartupDelayMs)
    : null;
  autoHideStartupTimer?.unref?.();
  const autoHideSweepTimer = autoHideIdleUserMs > 0
    ? setInterval(() => {
      try { sweepAutoHideIdleUserSessions(); } catch (err) { log('warn', 'web.auto_hide_sweep', { message: err?.message || String(err) }); }
    }, 5 * 60 * 1000)
    : null;
  autoHideSweepTimer?.unref?.();
  const handoffMgr = new HandoffCoordinator({
    router,
    projectStore,
    teamCoordinator,
    gpuRegistry,
    queueMgr,
    btwMgr,
    cfg,
    webCfg,
    stateDir: cfg?.stateDir || '',
    getCachedTurns,
    getHiddenSet,
    saveHiddenSet,
    sessionHideId,
    broadcast,
    onHandoffCompleted: (proj) => {
      const liveProj = projectStore.get(proj?.id) || proj;
      if (liveProj) projectContextRefresher.maybeTrigger(liveProj, { reason: 'handoff_completed' });
    },
  });
  teamCoordinator.setGpuRegistry(gpuRegistry);
  teamCoordinator.setHandoffGuard(
    (session) => handoffMgr.isHandingOff(session) || Boolean(agyRelaunch?.isRelaunching(session?.key)),
    (projectId) => handoffMgr.isProjectHandingOff(projectId),
  );
  teamCoordinator.setAutorunHandoffTrigger((session) => handoffMgr.maybeAutoHandoff(session, { fromAutorun: true }));
  void handoffMgr.recoverFromDisk().catch((err) => log('warn', 'web.handoff_recover', { message: err?.message || String(err) }));
  void teamCoordinator.recoverPendingDispatches().catch((err) => log('warn', 'web.outbox_recover', { message: err?.message || String(err) }));

  function executeHandoffLaunch(session, body = {}) {
    if (agyRelaunch?.isRelaunching(session?.key)) {
      return Promise.resolve({ ok: false, reason: 'relaunch-in-progress' });
    }
    return handoffMgr.executeHandoffLaunch(session, body);
  }

  // In-place hot restart & automatic account-switch coordinator for AGY sessions.
  agyRelaunch = createAgyRelaunchCoordinator({
    router,
    broadcast,
    handoffGuard: (session) => handoffMgr.isHandingOff(session),
    setQueueGuard: (k, guard) => queueMgr.setRelaunchGuard(k, guard),
    clearQueueGuard: (k) => queueMgr.clearRelaunchGuard(k),
    onRelaunchReady: (session) => {
      if (session?.key && session.status !== 'working' && session.status !== 'blocked') {
        void queueMgr.drain(session.key);
      }
    },
  });

  function scheduleAutoHandoff(session) {
    if (agyRelaunch?.isRelaunching(session?.key)) return null;
    return handoffMgr.scheduleAutoHandoff(session);
  }

  const onRegTurnEnd = (session, turn) => {
    if (session) {
      queueMgr.onTurnEnd(session);
      queueMgr.reconcile(session);
      if (session.status !== 'working' && session.status !== 'blocked' && !agyRelaunch?.isQueueDeliveryBlocked(session.key)) {
        queueMgr.maybeFlush(session);
      }
      scheduleAutoHandoff(session);
    }
    broadcast();
  };
  const onRegRemoved = (session) => {
    if (session?.key) queueMgr.delete(session.key);
    broadcast();
  };

  const regEvents = ['added', 'task_update', 'changed'];
  for (const name of regEvents) router.registry.on(name, broadcast);
  router.registry.on('status', onRegSessionProgress);
  router.registry.on('output', onRegSessionProgress);
  router.registry.on('turn_end', onRegTurnEnd);
  router.registry.on('removed', onRegRemoved);
  opsEngine.on('changed', broadcast);
  gpuRegistry.on('changed', broadcast);
  teamCoordinator.on('changed', broadcast);

  const keepalive = setInterval(() => {
    for (const res of [...sseClients]) writeSse(res, ': ping\n\n');
  }, 15000);
  keepalive.unref?.();

  function isHttpsReq(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    return Boolean(req.socket?.encrypted) || proto === 'https' || String(webCfg.publicUrl || '').startsWith('https://');
  }

  function checkToken(req, url, res) {
    if (!token) return false;
    const queryToken = url.searchParams.get('token');
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const cookieToken = parseCookies(req.headers.cookie).fmux_token || '';
    if (queryToken && safeEqual(queryToken, token)) {
      if (url.pathname === '/') {
        const sec = isHttpsReq(req) ? '; Secure' : '';
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': `fmux_token=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax${sec}`,
        });
        res.end();
        return 'redirected';
      }
      return true;
    }
    return safeEqual(bearer, token) || safeEqual(cookieToken, token);
  }

  function verifySameOriginWrite(req, res) {
    const expectedHost = String(req.headers.host || '').trim().toLowerCase();
    const origin = String(req.headers.origin || '').trim();
    if (origin) {
      if (origin.toLowerCase() === 'null') {
        sendJson(res, 403, { error: 'forbidden: Origin: null is not allowed for write requests' });
        return false;
      }
      let parsedOrigin;
      try { parsedOrigin = new URL(origin); } catch {
        sendJson(res, 403, { error: 'forbidden: invalid Origin header' });
        return false;
      }
      if (expectedHost && parsedOrigin.host.toLowerCase() !== expectedHost) {
        sendJson(res, 403, { error: 'forbidden: cross-origin write request rejected' });
        return false;
      }
    } else {
      const referer = String(req.headers.referer || '').trim();
      if (referer) {
        let parsedRef;
        try { parsedRef = new URL(referer); } catch {
          sendJson(res, 403, { error: 'forbidden: invalid Referer header' });
          return false;
        }
        if (expectedHost && parsedRef.host.toLowerCase() !== expectedHost) {
          sendJson(res, 403, { error: 'forbidden: cross-origin Referer rejected' });
          return false;
        }
      }
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const hasBearer = /^Bearer\s+\S+/i.test(authHeader);
    if (!hasBearer) {
      const xReq = String(req.headers['x-fmux-request'] || '').trim();
      if (xReq !== '1') {
        sendJson(res, 403, { error: 'forbidden: missing X-Fmux-Request: 1 header for cookie-authenticated write' });
        return false;
      }
    }
    return true;
  }

  function servePaperAsset(req, res, asset) {
    const baseHeaders = {
      'Content-Type': asset.mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...(asset.isSvg ? { 'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" } : {}),
    };
    const total = asset.size;
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(total) });
      res.end();
      return;
    }
    const rangeHdr = String(req.headers.range || '').trim();
    if (rangeHdr && /^bytes=/i.test(rangeHdr) && total > 0) {
      const m = rangeHdr.match(/^bytes=(\d*)-(\d*)$/i);
      if (!m) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      let start = m[1] === '' ? 0 : Number(m[1]);
      let end = m[2] === '' ? total - 1 : Number(m[2]);
      if (m[1] === '' && m[2] !== '') {
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      end = Math.min(end, total - 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      });
      const stream = fs.createReadStream(asset.realPath, { start, end });
      stream.on('error', () => { if (!res.writableEnded) res.end(); });
      stream.pipe(res);
      return;
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': String(total) });
    const stream = fs.createReadStream(asset.realPath);
    stream.on('error', () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
  }

  function authorize(req, url, res) {
    if (oidc) {
      const sess = oidc.getSession(req);
      if (sess) return { ok: true, mode: 'oidc', user: { openId: sess.openId, name: sess.name, avatarUrl: sess.avatarUrl } };
    }
    if (token) {
      const tok = checkToken(req, url, res);
      if (tok === 'redirected') return { ok: false, handled: true };
      if (tok === true) return { ok: true, mode: 'token', user: { openId: cfg.owner?.openId || '', name: 'Operator', avatarUrl: '' } };
    }
    if (!oidc && !token) {
      return { ok: true, mode: 'local', user: { openId: cfg.owner?.openId || '', name: 'DOCTOR // LOCAL', avatarUrl: '' } };
    }
    if (oidc && req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderOidcLoginGate({ appId: cfg.app?.id, tenant: cfg.app?.tenant }));
      return { ok: false, handled: true };
    }
    sendJson(res, 401, { error: oidc ? 'unauthorized: Feishu OIDC login required (/auth/login)' : 'unauthorized: provide ?token=... or Authorization: Bearer <token>' });
    return { ok: false, handled: true };
  }

  const handleRequest = async (req, res) => {
    try {
      const url = new URL(req.url || '/', `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host || 'localhost'}`);

      // Public local Root CA cert download (public cert only, enables one-tap HTTPS trust on iOS/Android/macOS)
      if (req.method === 'GET' && url.pathname === '/ca.crt' && tlsInfo?.caPem) {
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="fmux-local-ca.crt"',
          'Content-Length': String(tlsInfo.caPem.byteLength),
          'Cache-Control': 'no-store',
        });
        res.end(tlsInfo.caPem);
        return;
      }

      // Public OIDC endpoints
      if (oidc && req.method === 'GET' && url.pathname === '/auth/login') {
        oidc.startLogin(req, res, url.searchParams.get('next') || '/');
        return;
      }
      if (oidc && req.method === 'GET' && url.pathname === '/auth/callback') {
        await oidc.handleCallback(req, url, res);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auth/logout') {
        const sec = isHttpsReq(req) ? '; Secure' : '';
        const clearTok = `fmux_token=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${sec}`;
        if (oidc) {
          const origWriteHead = res.writeHead.bind(res);
          res.writeHead = (status, hdrs = {}) => {
            const existing = hdrs['Set-Cookie'];
            const next = Array.isArray(existing) ? [...existing, clearTok] : existing ? [existing, clearTok] : [clearTok];
            return origWriteHead(status, { ...hdrs, 'Set-Cookie': next });
          };
          oidc.logout(req, res);
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearTok });
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }

      // Whitelisted static UI assets (no secrets/session data; avoids WebView cookie edge cases)
      if (req.method === 'GET' && STATIC_ASSETS.has(url.pathname)) {
        const asset = STATIC_ASSETS.get(url.pathname);
        const st = fs.statSync(asset.file);
        let entry = staticAssetCache.get(url.pathname);
        if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
          const rawBuf = fs.readFileSync(asset.file);
          const gzBuf = rawBuf.length >= 2048 ? zlib.gzipSync(rawBuf, { level: 1 }) : null;
          const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
          entry = { mtimeMs: st.mtimeMs, size: st.size, rawBuf, gzBuf, etag };
          staticAssetCache.set(url.pathname, entry);
        }
        if (String(req.headers['if-none-match'] || '').trim() === entry.etag) {
          res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'no-cache' });
          res.end();
          return;
        }
        const acceptEnc = String(req.headers['accept-encoding'] || '');
        if (entry.gzBuf && /\bgzip\b/i.test(acceptEnc)) {
          res.writeHead(200, { 'Content-Type': asset.mime, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', ETag: entry.etag, 'Cache-Control': 'no-cache' });
          res.end(entry.gzBuf);
        } else {
          res.writeHead(200, { 'Content-Type': asset.mime, ETag: entry.etag, 'Cache-Control': 'no-cache' });
          res.end(entry.rawBuf);
        }
        return;
      }

      const auth = authorize(req, url, res);
      if (!auth.ok) return;

      if (req.method === 'GET' && url.pathname === '/auth/me') {
        sendJson(res, 200, { authenticated: true, mode: auth.mode, oidcEnabled, user: auth.user });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(UI_HTML, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        const fullTeams = url.searchParams.get('fullTeams') === '1';
        sendJson(res, 200, { ...(await snapshot({ fullTeams })), user: auth.user, authMode: auth.mode }, req);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const cleanup = () => sseClients.delete(res);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        sseClients.add(res);
        try {
          const snap = await snapshot();
          writeSse(res, `event: state\ndata: ${JSON.stringify({ ...snap, user: auth.user, authMode: auth.mode })}\n\n`);
        } catch {
          cleanup();
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // ---- Wallpaper API ----
      if (req.method === 'GET' && url.pathname === '/api/wallpaper') {
        const wp = wallpaperStore.read();
        if (!wp) return sendJson(res, 404, { error: 'no wallpaper configured' });
        res.writeHead(200, {
          'Content-Type': wp.mime,
          'Content-Length': wp.buf.length,
          'Cache-Control': 'private, max-age=300',
        });
        res.end(wp.buf);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/wallpaper') {
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const match = String(body.dataUrl || '').match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!match) return sendJson(res, 400, { error: 'invalid image dataUrl (supports PNG/JPG/WebP/GIF)' });
        const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
        const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
        if (!buf.length || buf.length > 12 * 1024 * 1024) return sendJson(res, 400, { error: 'image must be under 12 MB' });
        const updatedAt = wallpaperStore.save(mime, buf);
        broadcast();
        sendJson(res, 200, { ok: true, updatedAt, bytes: buf.length });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/wallpaper') {
        wallpaperStore.clear();
        broadcast();
        sendJson(res, 200, { ok: true, updatedAt: 0 });
        return;
      }

      // ---- Local Files, Media Preview & Tailscale/Localhost Smart Proxy ----
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/file') {
        const rawPath = url.searchParams.get('path') || '';
        const cwd = url.searchParams.get('cwd') || '';
        const download = url.searchParams.get('download') === '1';
        try {
          serveLocalFile(req, res, rawPath, { cwd, download });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/dirs') {
        const rawPath = url.searchParams.get('path') || '~';
        const showHidden = url.searchParams.get('hidden') === '1';
        try {
          sendJson(res, 200, listLocalDirs(rawPath, { showHidden }), req);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/dirs') {
        if (!verifySameOriginWrite(req, res)) return;
        try {
          const body = await readJsonBody(req, 16 * 1024);
          const out = createLocalDir({ parentPath: body?.parent, name: body?.name });
          sendJson(res, 200, { ok: true, created: out.created, path: out.path });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/file-meta') {
        const rawPath = url.searchParams.get('path') || '';
        const cwd = url.searchParams.get('cwd') || '';
        try {
          sendJson(res, 200, readFileMetaPayload(rawPath, cwd), req);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/open-local') {
        const rawTarget = url.searchParams.get('url') || '';
        try {
          const selfPort = typeof server.address() === 'object' ? server.address()?.port || port : port;
          const resolved = await resolveOpenLocalTarget(req, rawTarget, { selfPort });
          res.writeHead(302, { Location: resolved.location, 'Cache-Control': 'no-store' });
          res.end();
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return;
      }
      const proxyMatch = url.pathname.match(/^\/proxy\/(\d+)(\/.*)?$/);
      if (proxyMatch) {
        const targetPort = Number(proxyMatch[1]);
        const restPath = `${proxyMatch[2] || '/'}${stripProxyToken(url, Boolean(token))}`;
        const selfPort = typeof server.address() === 'object' ? server.address()?.port || port : port;
        handleLoopbackProxy(req, res, { port: targetPort, restPath, selfPort });
        return;
      }

      // ---- Global APIs ----
      if (req.method === 'GET' && url.pathname === '/api/quota') {
        sendJson(res, 200, quotaMonitor.snapshot());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/quota/refresh') {
        const snap = await quotaMonitor.refresh({ force: true });
        sendJson(res, 200, snap);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const agent = url.searchParams.get('agent') || '';
        const limitParam = url.searchParams.get('limit');
        const offsetParam = url.searchParams.get('offset');
        const q = url.searchParams.get('q');
        const cwd = url.searchParams.get('cwd') || '';
        if (agent || limitParam != null || offsetParam != null || q != null || cwd) {
          const result = await router.api.history({
            agent,
            limit: Number(limitParam || 50),
            offset: Number(offsetParam || 0),
            q: q || '',
            cwd,
          });
          sendJson(res, 200, Array.isArray(result) ? { conversations: result, total: result.length, hasMore: false, offset: 0, limit: result.length, agent: agent || 'all', cwd } : result, req);
          return;
        }
        sendJson(res, 200, { conversations: await router.api.history() }, req);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        const force = url.searchParams.get('refresh') === '1';
        const codexModels = await listCodexModelsLive({ force });
        const codexSlugs = codexModels.map((m) => m.slug).filter(Boolean);
        sendJson(res, 200, {
          agy: await listAgyModels({ force }),
          codex: codexModels,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          presets: {
            dsh: ['deepseek-flash', 'deepseek-v4-pro'],
            claude: ['claude-opus-4-6', 'claude-sonnet-4-6', 'opus', 'sonnet', 'haiku'],
            codex: codexSlugs.length ? codexSlugs : ['gpt-5-codex', 'o3', 'o4-mini'],
          },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/highlight') {
        const body = await readJsonBody(req);
        sendJson(res, 200, highlighter.request(body.text || '', { marksOnly: Boolean(body.marks_only) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/highlight/thought') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').slice(0, 24000);
        const tools = Array.isArray(body.tools)
          ? body.tools.slice(0, 20).map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        sendJson(res, 200, highlighter.requestThought(text, { tools, live: Boolean(body.live) }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/voice/status') {
        sendJson(res, 200, { ...voiceEngine.status(), httpsPort: actualHttpsPort });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/asr') {
        const ct = String(req.headers['content-type'] || '');
        let buffer;
        let mimeType = ct.split(';')[0].trim() || 'audio/wav';
        let language = url.searchParams.get('lang') || 'auto';
        if (/application\/json/i.test(ct)) {
          const body = await readJsonBody(req, 12 * 1024 * 1024);
          buffer = Buffer.from(String(body.audioBase64 || ''), 'base64');
          mimeType = String(body.mimeType || 'audio/wav');
          language = String(body.language || language || 'auto');
        } else {
          buffer = await readRawBody(req, 8 * 1024 * 1024);
        }
        try {
          const out = await voiceEngine.transcribe({ buffer, mimeType, language });
          sendJson(res, 200, out);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/tts') {
        const body = await readJsonBody(req);
        const abortCtrl = new AbortController();
        res.on('close', () => { if (!res.writableEnded) abortCtrl.abort(); });
        const voiceId = String(body.voice || body.voice_id || 'stella').trim().toLowerCase();
        try {
          if (body.format === 'pcm' || body.stream === true) {
            let headersSent = false;
            const writeChunk = (pcm, sampleRate, engineName = 'deepseek-tts') => {
              if (res.destroyed || res.writableEnded) return;
              if (!headersSent) {
                headersSent = true;
                res.writeHead(200, {
                  'Content-Type': 'application/octet-stream',
                  'X-Voice-Format': 'pcm_s16le',
                  'X-Sample-Rate': String(sampleRate || 24000),
                  'X-Voice-Engine': engineName,
                  'Cache-Control': 'no-store',
                });
              }
              res.write(pcm);
            };
            await voiceEngine.synthesizeStream({
              text: body.text || '',
              voice: voiceId,
              speed: body.speed,
              sid: body.sid,
              raw: Boolean(body.raw),
              signal: abortCtrl.signal,
              onChunk: writeChunk,
            });
            if (!headersSent && !res.destroyed && !res.writableEnded && !abortCtrl.signal.aborted) {
              res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'X-Voice-Format': 'pcm_s16le',
                'X-Sample-Rate': '24000',
              });
            }
            if (!res.writableEnded) res.end();
            return;
          }
          const out = await voiceEngine.synthesize({
            text: body.text || '',
            voice: voiceId,
            speed: body.speed,
            sid: body.sid,
            raw: Boolean(body.raw),
            signal: abortCtrl.signal,
          });
          if (res.destroyed || res.writableEnded || abortCtrl.signal.aborted) return;
          res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': String(out.wav.byteLength),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=300',
            'X-Voice-Engine': out.engine,
            'X-Voice-Duration': String(out.durationSec || 0),
            'X-Voice-Elapsed-Ms': String(out.elapsedMs || 0),
          });
          res.end(out.wav);
        } catch (err) {
          if (!res.headersSent && !abortCtrl.signal.aborted) sendJson(res, 400, { error: err.message });
          else if (!res.writableEnded) res.end();
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        try {
          const rawName = String(url.searchParams.get('name') || 'attachment');
          const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
          const buf = await readRawBody(req, 20 * 1024 * 1024);
          if (!buf.byteLength) return sendJson(res, 400, { error: 'empty file upload' });
          const baseName = path.basename(rawName).replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
          const extFromMime = !path.extname(baseName)
            ? (mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : mime === 'application/pdf' ? '.pdf' : '')
            : '';
          const uploadDir = path.join(cfg.stateDir || path.join(process.env.HOME || '/tmp', '.local', 'state', 'fmux'), 'uploads');
          fs.mkdirSync(uploadDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
          const rand = crypto.randomBytes(3).toString('hex');
          const fileName = `${stamp}-${rand}-${baseName}${extFromMime}`;
          const savedPath = path.join(uploadDir, fileName);
          fs.writeFileSync(savedPath, buf);
          sendJson(res, 200, {
            ok: true,
            name: `${baseName}${extFromMime}`,
            path: savedPath,
            size: buf.byteLength,
            mime,
            previewUrl: `/api/file?path=${encodeURIComponent(savedPath)}`,
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/detach') {
        await router.detach();
        broadcast();
        sendJson(res, 200, { attached: null });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const agent = body.agent || 'agy';
        const cwd = body.cwd || '~';
        const defaultModel = (!body.model && !body.effort && agent === 'agy')
          ? teamCoordinator.defaultWorkerAgyModel({ cwd })
          : '';
        const defaultEffort = !body.effort
          ? (agent === 'agy'
            ? (defaultModel ? DEFAULT_WORKER_AGY_EFFORT : '')
            : teamCoordinator.defaultNonLeadEffort({ agent }))
          : '';
        const created = await router.api.new({
          name: body.name || '',
          agent,
          cwd,
          prompt: body.prompt || '',
          resume: body.resume || 'new',
          model: body.model || defaultModel,
          effort: body.effort || defaultEffort,
          yolo: body.yolo !== false,
          attach: body.attach !== false,
          createDir: true,
        });
        const hid = getHiddenSet();
        const cid = sessionHideId(created);
        if (cid && hid.delete(cid)) saveHiddenSet(hid);
        broadcast({ immediate: true });
        sendJson(res, 200, { ...created, hidden: false });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/unhide') {
        const prevHid = getHiddenSet();
        if (prevHid.size > 0) {
          const unhiddenAt = getUnhiddenAtMap();
          const now = Date.now();
          for (const id of prevHid) unhiddenAt[id] = now;
          saveUnhiddenAtMap(unhiddenAt);
        }
        saveHiddenSet(new Set());
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, hiddenCount: 0 });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/relaunch-agy') {
        if (!verifySameOriginWrite(req, res)) return;
        const body = await readJsonBody(req);
        const minAgeSec = Math.max(0, Number(body.minAgeSec ?? body.min_age_sec ?? 0) || 0);
        const excludeKeys = Array.isArray(body.excludeKeys) ? body.excludeKeys : null;
        const out = await agyRelaunch.relaunchBatch({
          minAgeSec,
          includeAll: body.includeAll === true,
          force: body.force === true,
          includeBackground: body.includeBackground === true,
          includeBlocked: body.includeBlocked === true,
          includeNoConversation: body.includeNoConversation === true,
          excludeKeys,
        });
        if (body.refreshQuota === true) {
          quotaMonitor.refresh({ force: true }).catch(() => {});
        }
        sendJson(res, 200, {
          ok: true,
          restarted: out.restarted,
          queued: out.queued,
          skipped: out.skipped,
          pendingSwitchCount: out.pendingSwitchCount,
        });
        return;
      }

      // ---- Heartbeat & Long-Horizon Goals APIs ----
      if (req.method === 'GET' && url.pathname === '/api/ops') {
        sendJson(res, 200, opsEngine.snapshot());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/heartbeats') {
        sendJson(res, 200, opsEngine.addHeartbeat(await readJsonBody(req)));
        return;
      }
      const hbMatch = url.pathname.match(/^\/api\/heartbeats\/([^/]+)(?:\/([a-z]+))?$/);
      if (hbMatch) {
        const id = decodeURIComponent(hbMatch[1]);
        const sub = hbMatch[2];
        if (req.method === 'PATCH' && !sub) return sendJson(res, 200, opsEngine.updateHeartbeat(id, await readJsonBody(req)));
        if (req.method === 'DELETE' && !sub) return sendJson(res, 200, opsEngine.deleteHeartbeat(id));
        if (req.method === 'POST' && sub === 'run') return sendJson(res, 200, await opsEngine.runHeartbeat(id, { manual: true }));
      }
      if (req.method === 'POST' && url.pathname === '/api/goals') {
        sendJson(res, 200, opsEngine.addGoal(await readJsonBody(req)));
        return;
      }
      const goalMatch = url.pathname.match(/^\/api\/goals\/([^/]+)(?:\/([a-z]+))?$/);
      if (goalMatch) {
        const id = decodeURIComponent(goalMatch[1]);
        const sub = goalMatch[2];
        if (req.method === 'PATCH' && !sub) return sendJson(res, 200, opsEngine.updateGoal(id, await readJsonBody(req)));
        if (req.method === 'DELETE' && !sub) return sendJson(res, 200, opsEngine.deleteGoal(id));
        if (req.method === 'POST' && sub === 'supervise') return sendJson(res, 200, await opsEngine.superviseGoal(id, { manual: true }));
      }

      // ---- Unified GPU Registry APIs ----
      if (req.method === 'GET' && url.pathname === '/api/gpu') {
        sendJson(res, 200, gpuRegistry.snapshot(), req);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/gpu/poll') {
        await gpuRegistry.poll({ forceGongji: true });
        sendJson(res, 200, gpuRegistry.snapshot(), req);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/gpu/register') {
        sendJson(res, 200, gpuRegistry.register(await readJsonBody(req)));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/gpu/heartbeat') {
        const { id, ...rest } = await readJsonBody(req);
        sendJson(res, 200, gpuRegistry.heartbeat(id, rest));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/gpu/release') {
        sendJson(res, 200, gpuRegistry.release(await readJsonBody(req)));
        return;
      }

      // ---- Paper Reading Library APIs (03 // PAPERS) ----
      if (req.method === 'GET' && url.pathname === '/api/papers') {
        const q = url.searchParams.get('q') || '';
        const sort = url.searchParams.get('sort') || '';
        const list = paperLib.listPapers({ q, sort });
        sendJson(res, 200, { ok: true, ...list }, req);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/papers/upload') {
        if (!verifySameOriginWrite(req, res)) return;
        const filename = url.searchParams.get('name') || 'paper.pdf';
        const out = await paperLib.streamUploadPdf(req, filename, { maxBytes: papersMaxUploadBytes });
        sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/papers/read') {
        if (!verifySameOriginWrite(req, res)) return;
        const body = await readJsonBody(req, 64 * 1024);
        const job = paperJobMgr.enqueue({
          sourceType: body.sourceType || 'url',
          source: body.source || '',
          mode: body.mode || 'briefing',
          focus: body.focus || '',
          paperId: body.paperId || '',
          agent: body.agent || 'agy',
        });
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, mode: job.mode, job });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/papers/jobs') {
        sendJson(res, 200, { ok: true, ...paperJobMgr.snapshot() }, req);
        return;
      }
      const paperJobLogMatch = url.pathname.match(/^\/api\/papers\/jobs\/([^/]+)\/log$/);
      if (paperJobLogMatch && req.method === 'GET') {
        const jobId = safeDecodeParam(paperJobLogMatch[1]);
        const tailParam = Number(url.searchParams.get('tail') || 0);
        const out = paperJobMgr.readLog(jobId, tailParam > 0 ? { tailBytes: tailParam } : {});
        sendJson(res, 200, { ok: true, ...out }, req);
        return;
      }
      const paperJobCancelMatch = url.pathname.match(/^\/api\/papers\/jobs\/([^/]+)\/cancel$/);
      if (paperJobCancelMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const jobId = safeDecodeParam(paperJobCancelMatch[1]);
        const job = paperJobMgr.cancel(jobId);
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, job });
        return;
      }
      const paperJobRetryMatch = url.pathname.match(/^\/api\/papers\/jobs\/([^/]+)\/retry$/);
      if (paperJobRetryMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const jobId = safeDecodeParam(paperJobRetryMatch[1]);
        const job = paperJobMgr.retry(jobId);
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, job });
        return;
      }
      const paperJobItemMatch = url.pathname.match(/^\/api\/papers\/jobs\/([^/]+)$/);
      if (paperJobItemMatch && req.method === 'DELETE') {
        if (!verifySameOriginWrite(req, res)) return;
        const jobId = safeDecodeParam(paperJobItemMatch[1]);
        const out = paperJobMgr.dismiss(jobId);
        broadcast({ immediate: true });
        sendJson(res, 200, out);
        return;
      }
      const paperAssetMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/asset$/);
      if (paperAssetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const paperId = safeDecodeParam(paperAssetMatch[1]);
        const relPath = url.searchParams.get('path') || '';
        const asset = paperLib.resolvePaperAsset(paperId, relPath);
        servePaperAsset(req, res, asset);
        return;
      }
      const paperPrintPdfMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/print-pdf$/);
      if (paperPrintPdfMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperPrintPdfMatch[1]);
        const out = await paperLib.buildPrintPdf(paperId);
        sendJson(res, 200, out);
        return;
      }
      const paperFollowupMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/followup$/);
      if (paperFollowupMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperFollowupMatch[1]);
        const body = await readJsonBody(req, 64 * 1024);
        const prep = paperLib.prepareFollowupSession(paperId, {
          doc: body.doc || 'briefing',
          question: body.question || '',
        });
        const agent = ['agy', 'claude', 'codex', 'dsh'].includes(String(body.agent || '').trim())
          ? String(body.agent).trim()
          : 'agy';
        const defaultModel = agent === 'agy' ? teamCoordinator.defaultWorkerAgyModel({ cwd: prep.cwd }) : '';
        const defaultEffort = agent === 'agy'
          ? (defaultModel ? DEFAULT_WORKER_AGY_EFFORT : '')
          : teamCoordinator.defaultNonLeadEffort({ agent });
        const created = await router.api.new({
          name: prep.sessionName,
          agent,
          cwd: prep.cwd,
          prompt: prep.prompt,
          resume: 'new',
          model: defaultModel,
          effort: defaultEffort,
          yolo: true,
          attach: false,
        });
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, session: created });
        return;
      }
      const paperDetailMatch = url.pathname.match(/^\/api\/papers\/([^/]+)$/);
      if (paperDetailMatch && req.method === 'GET') {
        const paperId = safeDecodeParam(paperDetailMatch[1]);
        const paper = paperLib.getPaper(paperId);
        sendJson(res, 200, { ok: true, paper }, req);
        return;
      }
      if (paperDetailMatch && req.method === 'DELETE') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperDetailMatch[1]);
        sendJson(res, 200, paperLib.removePaper(paperId));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/papers/folders') {
        if (!verifySameOriginWrite(req, res)) return;
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, paperLib.createFolder({ name: body.name, color: body.color }));
        return;
      }
      const paperFolderItemMatch = url.pathname.match(/^\/api\/papers\/folders\/([^/]+)$/);
      if (paperFolderItemMatch) {
        const fid = safeDecodeParam(paperFolderItemMatch[1]);
        if (req.method === 'PATCH') {
          if (!verifySameOriginWrite(req, res)) return;
          const body = await readJsonBody(req, 16 * 1024);
          sendJson(res, 200, paperLib.updateFolder(fid, { name: body.name, color: body.color }));
          return;
        }
        if (req.method === 'DELETE') {
          if (!verifySameOriginWrite(req, res)) return;
          sendJson(res, 200, paperLib.deleteFolder(fid));
          return;
        }
      }
      const paperAssignFolderMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/folder$/);
      if (paperAssignFolderMatch && req.method === 'PUT') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperAssignFolderMatch[1]);
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, paperLib.assignPaperFolder(paperId, body.folderId || ''));
        return;
      }
      const paperNotesMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/notes$/);
      if (paperNotesMatch && req.method === 'PUT') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperNotesMatch[1]);
        const body = await readJsonBody(req, 600 * 1024);
        sendJson(res, 200, paperLib.savePaperNotes(paperId, body.content ?? ''));
        return;
      }
      if (paperNotesMatch && req.method === 'DELETE') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperNotesMatch[1]);
        sendJson(res, 200, paperLib.deletePaperNotes(paperId));
        return;
      }
      const paperHighlightsMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/highlights$/);
      if (paperHighlightsMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperHighlightsMatch[1]);
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, paperLib.addPaperHighlight(paperId, {
          doc: body.doc || 'briefing',
          text: body.text || '',
          prefix: body.prefix || '',
          suffix: body.suffix || '',
          section: body.section || '',
          color: body.color || 'yellow',
          note: body.note || '',
        }));
        return;
      }
      const paperHighlightItemMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/highlights\/([^/]+)$/);
      if (paperHighlightItemMatch) {
        const paperId = safeDecodeParam(paperHighlightItemMatch[1]);
        const hlId = safeDecodeParam(paperHighlightItemMatch[2]);
        if (req.method === 'PATCH') {
          if (!verifySameOriginWrite(req, res)) return;
          const body = await readJsonBody(req, 32 * 1024);
          sendJson(res, 200, paperLib.updatePaperHighlight(paperId, hlId, { color: body.color, note: body.note }));
          return;
        }
        if (req.method === 'DELETE') {
          if (!verifySameOriginWrite(req, res)) return;
          sendJson(res, 200, paperLib.deletePaperHighlight(paperId, hlId));
          return;
        }
      }
      const paperCommentsMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/comments$/);
      if (paperCommentsMatch && req.method === 'POST') {
        if (!verifySameOriginWrite(req, res)) return;
        const paperId = safeDecodeParam(paperCommentsMatch[1]);
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, paperLib.addPaperComment(paperId, {
          section: body.section || '',
          quote: body.quote || '',
          text: body.text || '',
        }));
        return;
      }
      const paperCommentItemMatch = url.pathname.match(/^\/api\/papers\/([^/]+)\/comments\/([^/]+)$/);
      if (paperCommentItemMatch) {
        const paperId = safeDecodeParam(paperCommentItemMatch[1]);
        const cid = safeDecodeParam(paperCommentItemMatch[2]);
        if (req.method === 'PATCH') {
          if (!verifySameOriginWrite(req, res)) return;
          const body = await readJsonBody(req, 32 * 1024);
          sendJson(res, 200, paperLib.updatePaperComment(paperId, cid, { text: body.text, resolved: body.resolved }));
          return;
        }
        if (req.method === 'DELETE') {
          if (!verifySameOriginWrite(req, res)) return;
          sendJson(res, 200, paperLib.deletePaperComment(paperId, cid));
          return;
        }
      }

      if (await handleKeyResultsHttp(req, res, url, { store: keyResultsStore, router, projectStore, readJsonBody, sendJson, verifySameOriginWrite, broadcast })) return;

      // ---- Project-Based Multi-Session Management APIs ----
      if (req.method === 'GET' && url.pathname === '/api/projects') {
        const hiddenProjSet = getHiddenProjectsSet();
        const projects = projectStore.snapshot().projects.map((p) => ({ ...p, hidden: hiddenProjSet.has(p.id) }));
        sendJson(res, 200, { projects }, req);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const project = projectStore.add(body || {});
        broadcast({ immediate: true });
        sendJson(res, 201, { ok: true, project });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/projects/unhide') {
        const body = await readJsonBody(req);
        const targetId = String(body?.id || '').trim();
        const hid = getHiddenProjectsSet();
        if (targetId) {
          hid.delete(targetId);
          saveHiddenProjectsSet(hid);
        } else {
          saveHiddenProjectsSet(new Set());
        }
        broadcast({ immediate: true });
        sendJson(res, 200, { ok: true, hiddenProjects: [...getHiddenProjectsSet()] });
        return;
      }
      const projMatch = url.pathname.match(/^\/api\/projects\/([a-f0-9-]+)(?:\/(context\/refresh|context|session|hide))?$/);
      if (projMatch) {
        const projId = projMatch[1];
        const sub = projMatch[2] || '';
        if (!sub && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const project = projectStore.update(projId, body || {});
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, project });
          return;
        }
        if (!sub && req.method === 'DELETE') {
          projectStore.remove(projId);
          teamCoordinator.deleteProject(projId);
          keyResultsStore.deleteProject(projId);
          const hid = getHiddenProjectsSet();
          if (hid.delete(projId)) saveHiddenProjectsSet(hid);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (sub === 'hide' && req.method === 'POST') {
          const project = projectStore.get(projId);
          if (!project) return sendJson(res, 404, { error: '找不到该项目。' });
          const body = await readJsonBody(req);
          const hid = getHiddenProjectsSet();
          const nextHidden = body?.hidden === undefined ? true : Boolean(body.hidden);
          if (nextHidden) hid.add(projId);
          else hid.delete(projId);
          saveHiddenProjectsSet(hid);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, id: projId, hidden: nextHidden, hiddenProjects: [...hid] });
          return;
        }
        if (sub === 'context/refresh' && req.method === 'POST') {
          if (!verifySameOriginWrite(req, res)) return;
          const project = projectStore.get(projId);
          if (!project) return sendJson(res, 404, { error: '找不到该项目。' });
          const out = await projectContextRefresher.refreshProjectContext(project, { reason: 'manual', force: true });
          if (!out?.ok) {
            const status = out?.skipped ? 409 : 502;
            return sendJson(res, status, { ok: false, error: out?.error || out?.reason || 'PROJECT.md 刷新失败' });
          }
          broadcast({ immediate: true });
          const ctxPath = out.path || projectStore.contextPathFor(project);
          const exists = Boolean(ctxPath && fs.existsSync(ctxPath));
          sendJson(res, 200, {
            ok: true,
            content: out.content,
            path: ctxPath,
            exists,
            bytes: out.bytes,
            updatedAt: out.updatedAt,
          });
          return;
        }
        if (sub === 'context' && req.method === 'GET') {
          const project = projectStore.get(projId);
          if (!project) return sendJson(res, 404, { error: '找不到该项目。' });
          const ctx = projectStore.readContext(projId);
          const gitInfo = project.rootCwd ? await readProjectGitInfo(project.rootCwd) : { isGit: false, branch: '', dirty: 0, worktrees: [] };
          sendJson(res, 200, { ok: true, project, ...ctx, gitInfo }, req);
          return;
        }
        if (sub === 'context' && req.method === 'PUT') {
          const body = await readJsonBody(req, 512 * 1024);
          const ctx = projectStore.writeContext(projId, body?.content ?? '');
          broadcast();
          sendJson(res, 200, { ok: true, ...ctx });
          return;
        }
        if (sub === 'session' && req.method === 'POST') {
          const project = projectStore.get(projId);
          if (!project) return sendJson(res, 404, { error: '找不到该项目。' });
          const body = await readJsonBody(req, 512 * 1024);
          const agent = String(body.agent || 'agy').trim() || 'agy';
          let targetCwd = String(body.cwd || project.rootCwd || '~').trim() || '~';
          let worktree = null;
          if (body.useWorktree && project.rootCwd) {
            worktree = await createProjectWorktree(project.rootCwd, body.worktreeSlug || body.name || '');
            targetCwd = worktree.path;
          }
          const resume = String(body.resume || 'new').trim() || 'new';
          const isResume = resume !== 'new';
          const injectContext = !isResume && body.injectContext !== false;
          const rawPrompt = String(body.prompt || '').trim();
          let finalPrompt = rawPrompt;
          if (injectContext && agent !== 'shell') {
            const ctx = projectStore.readContext(projId);
            const snapNow = await snapshot();
            const siblings = snapNow.sessions.filter((x) => x.projectId === projId);
            if (ctx.content.trim() || project.instructions?.trim() || rawPrompt) {
              finalPrompt = buildProjectInjectPrompt({
                project,
                contextText: ctx.content,
                userPrompt: rawPrompt,
                siblings,
              });
            }
          }
          const defaultModel = (!body.model && !body.effort && agent === 'agy')
            ? teamCoordinator.defaultWorkerAgyModel({ projectId: projId })
            : '';
          const defaultEffort = !body.effort
            ? (agent === 'agy'
              ? (defaultModel ? DEFAULT_WORKER_AGY_EFFORT : '')
              : teamCoordinator.defaultNonLeadEffort({ agent }))
            : '';
          const created = await router.api.new({
            name: String(body.name || '').trim(),
            agent,
            cwd: targetCwd,
            prompt: finalPrompt,
            resume,
            model: body.model || defaultModel,
            effort: body.effort || defaultEffort,
            yolo: true,
            createDir: true,
          });
          const live = router.registry.sessions.get(created.key) || created;
          projectStore.assign(live, projId);
          broadcast({ immediate: true });
          const nextSnap = await snapshot();
          const enriched = nextSnap.sessions.find((x) => x.key === created.key) || created;
          sendJson(res, 200, { ok: true, session: enriched, worktree });
          return;
        }
      }

      // ---- Project Team (Supervisor + Worker Agent Group) APIs ----
      const teamMatch = url.pathname.match(/^\/api\/projects\/([a-f0-9-]+)\/team(?:\/([a-z-]+)(?:\/([^/]+)(?:\/([a-z-]+))?)?)?$/);
      if (teamMatch) {
        const projId = teamMatch[1];
        const sub = teamMatch[2] || '';
        const itemId = safeDecodeParam(teamMatch[3] || '');
        const subAction = teamMatch[4] || '';

        if (!sub && req.method === 'GET') {
          if (!projectStore.get(projId)) return sendJson(res, 404, { error: '找不到该项目。' });
          sendJson(res, 200, { ok: true, team: teamCoordinator.snapshotProject(projId) }, req);
          return;
        }
        if (sub === 'supervisor' && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          if (body.spawn) {
            const out = await teamCoordinator.spawnSupervisor(projId, {
              name: body.name || '',
              agent: body.agent || 'agy',
              prompt: body.prompt || '',
              injectContext: body.injectContext !== false,
              council: Boolean(body.council),
            });
            broadcast({ immediate: true });
            const nextSnap = await snapshot();
            const enriched = nextSnap.sessions.find((x) => x.key === out.session?.key) || out.session;
            sendJson(res, 200, { ok: true, session: enriched, team: out.team });
            return;
          }
          const team = await teamCoordinator.setSupervisor(projId, body.sessionRef || '', {
            injectProtocol: Boolean(body.injectProtocol),
          });
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, team });
          return;
        }
        if (sub === 'spawn' && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          const out = await teamCoordinator.spawnWorker(projId, {
            name: body.name || '',
            agent: body.agent || DEFAULT_WORKER_AGENT,
            role: body.role || '',
            prompt: body.prompt || '',
            taskId: body.taskId || '',
            taskTitle: body.taskTitle || '',
            model: body.model || '',
            effort: body.effort || '',
            useWorktree: Boolean(body.useWorktree),
            cwd: body.cwd || '',
            injectContext: body.injectContext !== false,
            spawnedBy: body.spawnedBy === 'supervisor' ? 'supervisor' : 'user',
            force: Boolean(body.force),
          });
          broadcast({ immediate: true });
          const nextSnap = await snapshot();
          const enriched = nextSnap.sessions.find((x) => x.key === out.session?.key) || out.session;
          sendJson(res, 200, { ok: true, session: enriched, task: out.task, worktree: out.worktree, team: out.team });
          return;
        }
        if (sub === 'retire' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const out = await teamCoordinator.retireWorker(projId, body.workerRef || body.sessionRef || '', {
            reason: body.reason || '',
            force: Boolean(body.force),
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'retire-idle' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const out = await teamCoordinator.retireIdleWorkers(projId, {
            includeTakeover: body.includeTakeover !== false,
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'revive' && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          const out = await teamCoordinator.reviveWorker(projId, body.workerRef || body.sessionRef || '', {
            prompt: body.prompt || '',
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          const nextSnap = await snapshot();
          const enriched = nextSnap.sessions.find((x) => x.key === out.session?.key) || out.session;
          sendJson(res, 200, { ...out, session: enriched });
          return;
        }
        if (sub === 'assign' && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          const taskId = String(body.taskId || '').trim();
          const rawInstruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
          const out = await teamCoordinator.assignTask({
            projectId: projId,
            workerRef: body.workerRef || '',
            taskId,
            title: body.title || '',
            instruction: taskId && !rawInstruction ? '' : rawInstruction,
            dispatchId: String(body.dispatchId || '').trim(),
            force: Boolean(body.force),
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, { ...out, team: teamCoordinator.snapshotProject(projId) });
          return;
        }
        if (sub === 'tasks' && !itemId && req.method === 'POST') {
          const body = await readJsonBody(req);
          const out = teamCoordinator.addTask(projId, {
            title: body.title || '',
            description: body.description || '',
            assignee: body.assignee || '',
            dependsOn: body.dependsOn || [],
            deliverable: body.deliverable || '',
            deliverTo: body.deliverTo || '',
            status: body.status || 'todo',
            actor: 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 201, { ok: true, ...out });
          return;
        }
        if (sub === 'tasks' && itemId && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const out = teamCoordinator.updateTask(projId, itemId, body || {}, { actor: 'user' });
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        if (sub === 'tasks' && itemId && req.method === 'DELETE') {
          const out = teamCoordinator.deleteTask(projId, itemId);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        if (sub === 'config' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const team = teamCoordinator.setAutoDispatch(projId, body.autoDispatch, {
            maxAutoRounds: body.maxAutoRounds,
            reviewerModel: body.reviewerModel,
            councilMaxRounds: body.councilMaxRounds,
            autoCouncil: typeof body.autoCouncil === 'boolean' ? body.autoCouncil : undefined,
            autoCouncilMode: typeof body.autoCouncilMode === 'string' ? body.autoCouncilMode : undefined,
          });
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, team });
          return;
        }
        if (sub === 'council' && !itemId && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          const out = await teamCoordinator.openCouncil(projId, {
            topic: body.topic || '',
            brief: body.brief || '',
            taskIds: body.taskIds || [],
            gateProject: Boolean(body.gateProject),
            hardGate: body.hardGate !== false,
            phase: body.phase || '',
            model: body.model || '',
            maxRounds: body.maxRounds || null,
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          const nextSnap = await snapshot();
          const enrichedRev = nextSnap.sessions.find((x) => x.key === out.reviewer?.key) || out.reviewer;
          sendJson(res, 201, { ...out, reviewer: enrichedRev });
          return;
        }
        if (sub === 'council' && itemId && subAction === 'verdict' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const out = await teamCoordinator.submitCouncilVerdict(projId, itemId, {
            verdict: body.verdict || '',
            summary: body.summary || '',
            actor: body.actor || 'Reviewer',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'council' && itemId && subAction === 'respond' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const out = await teamCoordinator.respondCouncil(projId, itemId, {
            response: body.response || '',
            escalate: Boolean(body.escalate),
            actor: body.actor || 'Supervisor',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'council' && itemId && subAction === 'decide' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const out = await teamCoordinator.decideCouncil(projId, itemId, {
            decision: body.decision || 'approve',
            note: body.note || '',
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'ask' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const out = await teamCoordinator.askPeer({
            projectId: projId,
            fromRef: body.fromRef || '',
            toRef: body.toRef || '',
            taskId: body.taskId || '',
            question: body.question || '',
            force: Boolean(body.force),
          });
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'ledger' && !itemId && req.method === 'POST') {
          const body = await readJsonBody(req);
          const out = teamCoordinator.addLedgerEntry(projId, {
            kind: body.kind || 'fact',
            text: body.text || '',
            source: body.source || '',
            actor: body.actor || 'user',
          });
          broadcast({ immediate: true });
          sendJson(res, 201, out);
          return;
        }
        if (sub === 'ledger' && itemId && req.method === 'DELETE') {
          const out = teamCoordinator.removeLedgerEntry(projId, itemId);
          broadcast({ immediate: true });
          sendJson(res, 200, out);
          return;
        }
        if (sub === 'swarm' && req.method === 'GET') {
          if (!projectStore.get(projId)) return sendJson(res, 404, { error: '找不到该项目。' });
          const swarm = teamCoordinator.getSwarmSummary(projId);
          sendJson(res, 200, { ok: true, swarm }, req);
          return;
        }
        if (sub === 'evidence' && !itemId && req.method === 'GET') {
          const query = url.searchParams.get('query') || '';
          const id = url.searchParams.get('id') || '';
          const actor = url.searchParams.get('actor') || 'supervisor';
          const taskId = url.searchParams.get('taskId') || '';
          const limitRaw = url.searchParams.get('limit');
          const limit = limitRaw != null && String(limitRaw).trim() !== '' ? Number(limitRaw) : undefined;
          const out = teamCoordinator.queryEvidence(projId, {
            query,
            id,
            actor,
            taskId,
            ...(limit !== undefined ? { limit } : {}),
          });
          sendJson(res, 200, { ok: true, ...out }, req);
          return;
        }
        if (sub === 'evidence' && !itemId && req.method === 'POST') {
          const body = await readJsonBody(req, 512 * 1024);
          if (body.action === 'cite') {
            const ids = Array.isArray(body.ids)
              ? body.ids
              : String(body.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
            const out = teamCoordinator.citeEvidence(projId, {
              actor: body.actor || body.from || 'user',
              taskId: body.taskId || body.task || '',
              ids,
            });
            broadcast({ immediate: true });
            sendJson(res, 201, { ok: true, ...out });
            return;
          }
          const out = teamCoordinator.admitEvidence(projId, {
            taskId: body.taskId || '',
            owner: body.owner || body.actor || 'user',
            title: body.title || '',
            summary: body.summary || '',
            artifacts: body.artifacts || [],
            evidenceText: body.evidenceText ?? body.evidence ?? '',
            outcome: body.outcome || body.status || 'done',
            worktree: body.worktree || '',
            branch: body.branch || '',
            commitRef: body.commitRef || '',
            provenance: 'manual_api_submission',
          });
          broadcast({ immediate: true });
          sendJson(res, 201, { ok: true, ...out, entry: out });
          return;
        }
        if (sub === 'evidence' && itemId && subAction === 'verify' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const verdict = String(body.verdict ?? '').trim();
          if (verdict !== 'verified' && verdict !== 'rejected') {
            return sendJson(res, 400, { error: 'verdict must be explicitly "verified" or "rejected"' });
          }
          const authUser = auth && typeof auth === 'object' ? auth.user : null;
          let verifiedBy = 'operator';
          if (auth && auth.mode === 'oidc' && authUser && typeof authUser === 'object') {
            const authName = String(authUser.name || '').trim();
            const authOpenId = String(authUser.openId || '').trim();
            verifiedBy = authName || authOpenId || 'operator';
          }
          try {
            const out = teamCoordinator.verifyEvidence(projId, {
              id: itemId,
              verdict,
              note: body.note || '',
              verifiedBy,
              ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
            });
            broadcast({ immediate: true });
            sendJson(res, 200, { ok: true, entry: out });
          } catch (err) {
            const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
              ? err.statusCode
              : 500;
            sendJson(res, status, { error: err?.message || String(err) });
          }
          return;
        }
        if (sub === 'broadcast' && req.method === 'POST') {
          const body = await readJsonBody(req, 256 * 1024);
          const out = await teamCoordinator.postBroadcast(projId, {
            from: body.from || body.actor || 'user',
            text: body.text || '',
            target: body.target || body.to || '',
            kind: body.kind || 'note',
            push: body.push === true,
          });
          broadcast({ immediate: true });
          sendJson(res, 201, { ok: true, ...out });
          return;
        }
        if (sub === 'inbox' && req.method === 'GET') {
          const worker = url.searchParams.get('worker') || url.searchParams.get('workerName') || '';
          const limitRaw = url.searchParams.get('limit');
          const limit = limitRaw != null && String(limitRaw).trim() !== '' ? Number(limitRaw) : undefined;
          const advanceRaw = url.searchParams.get('advance');
          const advanceCursor = advanceRaw == null
            ? undefined
            : !['0', 'false', 'no', 'off'].includes(String(advanceRaw).trim().toLowerCase());
          const out = teamCoordinator.collectWorkerInbox(projId, {
            workerName: worker,
            ...(limit !== undefined ? { limit } : {}),
            ...(advanceCursor !== undefined ? { advanceCursor } : {}),
          });
          sendJson(res, 200, { ok: true, ...out }, req);
          return;
        }
        if (sub === 'modelswitch' && req.method === 'POST') {
          const body = await readJsonBody(req, 128 * 1024);
          const rawAction = body.action === undefined || body.action === null
            ? ''
            : String(body.action).trim().toLowerCase();
          if (!['', 'config', 'check', 'check_stalls', 'evaluate', 'clear_stalls'].includes(rawAction)) {
            return sendJson(res, 400, { error: 'invalid action' });
          }
          const action = rawAction || 'config';
          const hasConfig = body.enabled !== undefined || body.mode !== undefined || body.judgeEvery !== undefined;
          let modelSwitch = null;
          let actions;
          if (hasConfig) {
            modelSwitch = teamCoordinator.configureModelSwitch(projId, {
              enabled: body.enabled,
              mode: body.mode,
              judgeEvery: body.judgeEvery,
            });
          }
          if (action === 'check' || action === 'check_stalls') {
            const out = await teamCoordinator.evaluateModelSwitch(projId, { checkStallsOnly: true });
            modelSwitch = out.modelSwitch;
            actions = out.actions;
          } else if (action === 'evaluate') {
            const out = await teamCoordinator.evaluateModelSwitch(projId, {});
            modelSwitch = out.modelSwitch;
            actions = out.actions;
          } else if (action === 'clear_stalls') {
            const out = await teamCoordinator.clearModelSwitchStalls(projId, {
              sessionKey: String(body.sessionKey || '').trim(),
            });
            broadcast({ immediate: true });
            sendJson(res, 200, { ok: true, cleared: out.cleared, modelSwitch: out.modelSwitch });
            return;
          }
          if (!modelSwitch) modelSwitch = teamCoordinator.getModelSwitchSnapshot(projId);
          if (hasConfig || actions !== undefined) broadcast({ immediate: true });
          const payload = { ok: true, modelSwitch };
          if (actions !== undefined) payload.actions = actions;
          sendJson(res, 200, payload);
          return;
        }
        if (sub === 'takeover' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const team = await teamCoordinator.setHumanTakeover(projId, body.sessionRef || '', Boolean(body.active), {
            notifySupervisor: body.notifySupervisor !== false,
            reason: body.reason || '',
          });
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, team });
          return;
        }
        if (sub === 'role' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const team = teamCoordinator.setMemberRole(projId, body.sessionRef || '', body.role || '');
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, team });
          return;
        }
        if (sub === 'escalations' && itemId && subAction === 'resolve' && req.method === 'POST') {
          const team = teamCoordinator.resolveEscalation(projId, itemId);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, team });
          return;
        }
        if (sub === 'autorun') {
          if (req.method === 'GET') {
            sendJson(res, 200, teamCoordinator.autorunStatus(projId), req);
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const op = String(body.action || 'status').trim().toLowerCase();
            let out;
            if (op === 'start') {
              out = await teamCoordinator.startAutorun(projId, {
                goal: body.goal,
                hours: body.hours,
                maxWaves: body.maxWaves,
                metricName: body.metricName,
                direction: body.direction,
                targetValue: body.targetValue,
                minDelta: body.minDelta,
                plateauPatience: body.plateauPatience,
                softCouncilPolicy: body.softCouncilPolicy,
                actor: 'user',
              });
            } else if (op === 'pause') {
              out = teamCoordinator.pauseAutorun(projId, { reason: body.reason || 'manual_pause', actor: 'user' });
            } else if (op === 'update') {
              out = await teamCoordinator.updateAutorun(projId, {
                goal: body.goal,
                hours: body.hours,
                maxWaves: body.maxWaves,
                metricName: body.metricName,
                direction: body.direction,
                targetValue: body.targetValue,
                minDelta: body.minDelta,
                plateauPatience: body.plateauPatience,
              });
            } else if (op === 'resume') {
              out = await teamCoordinator.resumeAutorun(projId, {
                goal: body.goal,
                hours: body.hours,
                maxWaves: body.maxWaves,
                metricName: body.metricName,
                direction: body.direction,
                targetValue: body.targetValue,
                minDelta: body.minDelta,
                plateauPatience: body.plateauPatience,
                actor: 'user',
              });
            } else if (op === 'stop') {
              out = await teamCoordinator.stopAutorun(projId, { reason: body.reason || 'manual_stop', actor: 'user' });
            } else if (op === 'wave') {
              out = await teamCoordinator.recordAutorunWave(projId, {
                waveId: body.waveId,
                summary: body.summary,
                evidence: body.evidence,
                metricValue: body.metricValue,
                metricName: body.metricName,
                actor: 'user',
              });
            } else if (op === 'finish') {
              out = await teamCoordinator.finishAutorun(projId, {
                outcome: body.outcome,
                summary: body.summary,
                evidence: body.evidence,
                metricValue: body.metricValue,
                actor: 'user',
              });
            } else if (op === 'status') {
              out = teamCoordinator.autorunStatus(projId);
            } else {
              return sendJson(res, 400, { error: `unknown autorun action: ${op}` });
            }
            broadcast({ immediate: true });
            sendJson(res, 200, out);
            return;
          }
        }
      }

      // ---- Session-specific APIs ----
      const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/([a-z]+)$/);
      if (sessionMatch) {
        const key = safeDecodeParam(sessionMatch[1]);
        const action = sessionMatch[2];
        const session = router.registry.sessions.get(key) || router.registry.resolve(key);
        if (!session) return sendJson(res, 404, { error: `session not found: ${key}` });

        if (req.method === 'GET' && action === 'turns') {
          const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
          const since = force ? '' : (url.searchParams.get('since') || '');
          const pendingQueue = queueMgr.serialize(session);
          const queuePaused = queueMgr.isPaused(session);
          const rev = sessionTranscriptRev(session);
          if (!force && since && rev && since === rev) {
            const cached = session.transcript ? turnsCache.get(session.transcript) : null;
            sendJson(res, 200, { key: session.key, name: session.name, kind: session.kind, rev, unchanged: true, health: computeSessionHealth(session, cached), pendingQueue, queuePaused }, req);
            return;
          }
          const entry = getCachedTurns(session, { force });
          const { turns, omittedTurns, truncatedByBytes } = entry;
          sendJson(res, 200, { key: session.key, name: session.name, kind: session.kind, rev, transcriptPath: session.transcript || '', turns, omittedTurns, truncatedByBytes, health: computeSessionHealth(session, entry), pendingQueue, queuePaused }, req);
          return;
        }
        if (req.method === 'GET' && action === 'mentions') {
          if (session.kind === 'shell') return sendJson(res, 200, { matches: [] }, req);
          const matches = await findWorkspaceMentions(session.cwd, url.searchParams.get('q') || '');
          sendJson(res, 200, { matches }, req);
          return;
        }
        if (req.method === 'POST' && action === 'superadmin') {
          if (!verifySameOriginWrite(req, res)) return;
          const body = await readJsonBody(req, 16 * 1024);
          const enabled = Boolean(body?.enabled);
          const result = projectStore.setSuperadmin(session, enabled);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, key: session.key, isSuperadmin: enabled, id: result?.id || '' });
          return;
        }
        if (req.method === 'PUT' && action === 'project') {
          const body = await readJsonBody(req);
          const rawPid = body?.projectId;
          if (rawPid !== null && rawPid !== '' && typeof rawPid !== 'string') {
            return sendJson(res, 400, { error: '请选择目标项目。' });
          }
          const assigned = projectStore.assign(session, rawPid || null);
          void teamCoordinator.ensureWorkerAgyModel(assigned || '', session).catch(() => {});
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, projectId: assigned });
          return;
        }
        if (action === 'autorun') {
          if (req.method === 'GET') {
            sendJson(res, 200, teamCoordinator.sessionAutorunStatus(session), req);
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const op = String(body.action || 'status').trim().toLowerCase();
            const out = await teamCoordinator.dispatchSessionAutorun(session, op, {
              goal: body.goal,
              hours: body.hours,
              maxWaves: body.maxWaves,
              metricName: body.metricName,
              direction: body.direction,
              targetValue: body.targetValue,
              minDelta: body.minDelta,
              plateauPatience: body.plateauPatience,
              reason: body.reason,
              waveId: body.waveId,
              summary: body.summary,
              evidence: body.evidence,
              metricValue: body.metricValue,
              outcome: body.outcome,
              scope: body.scope || 'auto',
            });
            broadcast({ immediate: true });
            sendJson(res, 200, out);
            return;
          }
        }
        if (req.method === 'POST' && action === 'handoff') {
          if (agyRelaunch?.isRelaunching(session.key)) {
            return sendJson(res, 409, { error: '会话正在切换账号重启中，请稍后再试', reason: 'relaunch-in-progress' });
          }
          if (session.kind === 'shell') return sendJson(res, 400, { error: 'Shell 会话没有 Agent 对话上下文，不支持交接。' });
          const body = await readJsonBody(req, 512 * 1024);
          const op = String(body?.action || 'draft').trim().toLowerCase();
          const projRes = projectStore.resolveForSession(session);
          const project = projRes.projectId ? projectStore.get(projRes.projectId) : null;
          if (op === 'draft') {
            const entry = getCachedTurns(session);
            const health = computeSessionHealth(session, entry);
            const ctx = project ? projectStore.readContext(project.id) : { content: '' };
            const gitInfo = session.cwd ? await readProjectGitInfo(session.cwd) : null;
            const { brief, source } = await generateHandoffBrief(session, {
              project,
              projectContext: ctx.content,
              turns: entry.turns,
              gitInfo,
              cfg,
              fetchImpl,
            });
            const taken = new Set(router.registry.list().map((s) => s.tmuxSession));
            const teamBadge = teamCoordinator.sessionBadge(session);
            sendJson(res, 200, {
              ok: true,
              brief,
              source,
              health,
              isSupervisor: Boolean(teamBadge?.isSupervisor),
              suggestedName: suggestSuccessorName(session.tmuxSession || session.name, taken),
              agent: session.kind,
              cwd: session.cwd || project?.rootCwd || '~',
              projectId: project?.id || null,
              projectName: project?.name || '',
              isGit: Boolean(gitInfo?.isGit),
            }, req);
            return;
          }
          if (op === 'launch') {
            if (!String(body?.brief || '').trim()) return sendJson(res, 400, { error: '交接简报内容不能为空。' });
            if (agyRelaunch?.isRelaunching(session.key)) {
              return sendJson(res, 409, { error: '会话正在切换账号重启中，请稍后再试', reason: 'relaunch-in-progress' });
            }
            const launchRes = await executeHandoffLaunch(session, body);
            if (!launchRes || launchRes.ok === false || !launchRes.created) {
              const reason = launchRes?.reason || 'relaunch-in-progress';
              return sendJson(res, 409, { error: `会话正在切换账号重启中，请稍后再试 (${reason})`, reason });
            }
            const { created, worktree, archivedOld, interactive, handoverId } = launchRes;
            const nextSnap = await snapshot();
            const enriched = nextSnap.sessions.find((x) => x.key === created.key) || created;
            sendJson(res, 200, { ok: true, session: enriched, worktree, archivedOld, interactive: Boolean(interactive), handoverId: handoverId || '' });
            return;
          }
          sendJson(res, 400, { error: `unknown handoff action: ${op}` });
          return;
        }
        if (req.method === 'GET' && action === 'screen') {
          const lines = clampInt(url.searchParams.get('lines'), 10, 300, 80);
          const screen = await router.tmux.capture(session.key, { history: Math.max(0, lines - 50) });
          sendJson(res, 200, { key: session.key, screen: screen.split('\n').slice(-lines).join('\n'), dialog: findDialog(screen) }, req);
          return;
        }
        if (req.method === 'GET' && action === 'tasks') {
          const lines = clampInt(url.searchParams.get('lines'), 10, 300, 80);
          const taskId = url.searchParams.get('taskId') || '';
          const tasks = listTasks(session);
          const selected = taskId
            ? tasks.find((t) => t.id === taskId || t.shortId === taskId)
            : (tasks.find((t) => t.status === 'running' && t.logFile) || tasks.find((t) => t.logFile) || tasks[0] || null);
          sendJson(res, 200, {
            key: session.key,
            tasks: tasks.map((t) => ({ ...t, hasLog: Boolean(t.logFile) })),
            selectedTaskId: selected?.id || null,
            log: selected ? readTaskLog(selected, { maxLines: lines }) : '',
          }, req);
          return;
        }
        if (req.method === 'POST' && action === 'relaunch') {
          if (!verifySameOriginWrite(req, res)) return;
          const body = await readJsonBody(req);
          const force = body.force === true;
          const allowNoConversation = body.allowNoConversation === true;
          const plan = planAgyRelaunch(session, { force, allowNoConversation });
          if (!plan.ok) {
            const isBadReq = plan.reason === 'not-agy' || plan.reason === 'invalid-conversation-id';
            const status = isBadReq ? 400 : 409;
            const msg = plan.reason === 'working'
              ? '当前会话正在工作中，请等待完成或传 force=true 强制热重启'
              : (plan.reason === 'not-agy'
                ? '仅支持 agy 会话原地热重启'
                : (plan.reason === 'invalid-conversation-id'
                  ? '会话缺少有效的 AGY conversationId，无法原地热重启'
                  : `无法热重启会话：${plan.reason}`));
            return sendJson(res, status, { ok: false, error: msg, reason: plan.reason });
          }
          const out = await agyRelaunch.relaunchOne(session.key, {
            force,
            allowNoConversation,
          });
          if (!out.ok) {
            const isBadReq = out.reason === 'not-agy' || out.reason === 'invalid-conversation-id';
            const status = isBadReq ? 400 : 409;
            const msg = out.reason === 'working'
              ? '当前会话正在工作中，请等待完成或传 force=true 强制热重启'
              : (out.reason === 'not-agy'
                ? '仅支持 agy 会话原地热重启'
                : (out.reason === 'invalid-conversation-id'
                  ? '会话缺少有效的 AGY conversationId，无法原地热重启'
                  : `无法热重启会话：${out.reason}`));
            return sendJson(res, status, { ok: false, error: msg, reason: out.reason });
          }
          setTimeout(() => router.registry.poll().then(() => broadcast()).catch(() => {}), 400);
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, key: out.key, conversationId: out.conversationId, model: out.model });
          return;
        }
        if (req.method === 'POST' && action === 'model') {
          if (session.kind === 'shell') return sendJson(res, 400, { error: 'shell 会话不支持切换模型' });
          if (session.status === 'working' || session.status === 'blocked') {
            return sendJson(res, 409, { error: '当前会话正在思考/等待确认中，请先等待完成或点击 STOP 后再切换' });
          }
          const snapshotInstanceIdentity = (sess) => {
            if (!sess) return null;
            const projRes = projectStore.resolveForSession(sess);
            return {
              sid: sessionProjectIdentity(sess),
              paneInstanceId: extractSessionPaneInstanceId(sess),
              projectId: projRes?.projectId || '',
            };
          };
          const lookupFreshSession = () => {
            const reg = router.registry;
            if (!reg) return null;
            return reg.sessions?.get?.(session.key)
              || reg.sessions?.get?.(key)
              || reg.resolve?.(key)
              || null;
          };
          // Fix the session identity synchronously BEFORE awaiting the request body.
          const initialIdentity = snapshotInstanceIdentity(lookupFreshSession() || session);
          const resolveSameInstance = () => {
            const fresh = lookupFreshSession();
            if (!fresh || !initialIdentity) {
              return { ok: false, result: { status: 409, body: { error: 'session instance changed during model switch' } } };
            }
            const nowIdentity = snapshotInstanceIdentity(fresh);
            if (!nowIdentity
              || nowIdentity.sid !== initialIdentity.sid
              || nowIdentity.paneInstanceId !== initialIdentity.paneInstanceId
              || nowIdentity.projectId !== initialIdentity.projectId) {
              return { ok: false, result: { status: 409, body: { error: 'session instance changed during model switch' } } };
            }
            return { ok: true, session: fresh };
          };
          const body = await readJsonBody(req);
          const postBodyIdentity = resolveSameInstance();
          if (!postBodyIdentity.ok) return sendJson(res, postBodyIdentity.result.status, postBodyIdentity.result.body);
          const model = String(body.model || '').trim();
          const effort = String(body.effort || '').trim().toLowerCase();
          if (!model && !effort) return sendJson(res, 400, { error: 'model or effort required' });
          if (model && !/^[A-Za-z0-9._:/-]+$/.test(model)) return sendJson(res, 400, { error: 'invalid model identifier' });
          if (effort && !/^(minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(effort)) return sendJson(res, 400, { error: 'invalid effort level' });

          const runManualSwitch = async () => {
            const locked = resolveSameInstance();
            if (!locked.ok) return locked.result;
            let targetSession = locked.session;
            if (targetSession.kind === 'shell') return { status: 400, body: { error: 'shell 会话不支持切换模型' } };
            if (targetSession.status === 'working' || targetSession.status === 'blocked') {
              return { status: 409, body: { error: '当前会话正在思考/等待确认中，请先等待完成或点击 STOP 后再切换' } };
            }
            if (targetSession.kind === 'codex') {
              const targetModel = model
                || targetSession.modelFamily
                || String(targetSession.model || '').replace(/\s*·\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '').trim();
              if (!targetModel) {
                return { status: 400, body: { error: 'Codex 切换思考档位需先确定当前模型' } };
              }
              const cmdSlug = targetModel.toLowerCase();
              const cmd = effort ? `/model ${cmdSlug} --reasoning=${effort}` : `/model ${cmdSlug}`;
              const preSend = resolveSameInstance();
              if (!preSend.ok) return preSend.result;
              await router.tmux.sendText(preSend.session.key, cmd, { keys: true });
              const postSend = resolveSameInstance();
              if (!postSend.ok) return postSend.result;
              targetSession = postSend.session;
              targetSession.modelFamily = cmdSlug;
              if (effort) {
                targetSession.effort = effort;
              } else if (model) {
                const inferred = inferEffortFromModel(model);
                if (inferred) targetSession.effort = inferred;
              }
              targetSession.model = formatCodexModelDisplay(targetSession.modelFamily, targetSession.effort);
            } else {
              if (model) {
                const preModel = resolveSameInstance();
                if (!preModel.ok) return preModel.result;
                await router.tmux.sendText(preModel.session.key, `/model ${model}`, { keys: true });
                const postModel = resolveSameInstance();
                if (!postModel.ok) return postModel.result;
                targetSession = postModel.session;
                targetSession.model = model;
                const inferred = inferEffortFromModel(model);
                if (inferred) targetSession.effort = inferred;
              }
              const modelAlreadyHasEffort = model && effort && model.toLowerCase().endsWith(`-${effort}`);
              if (effort && !modelAlreadyHasEffort) {
                if (model) await new Promise((r) => setTimeout(r, 420));
                const preEffort = resolveSameInstance();
                if (!preEffort.ok) return preEffort.result;
                await router.tmux.sendText(preEffort.session.key, `/effort ${effort}`, { keys: true });
                const postEffort = resolveSameInstance();
                if (!postEffort.ok) return postEffort.result;
                targetSession = postEffort.session;
                targetSession.effort = effort;
              }
            }
            router.touchAttached(targetSession);
            teamCoordinator.markManualModelOverride(targetSession, { model, effort });
            await new Promise((r) => setTimeout(r, 550));
            await router.registry.poll().catch(() => {});
            broadcast();
            return {
              status: 200,
              body: {
                ok: true,
                model: targetSession.model,
                modelFamily: targetSession.modelFamily,
                effort: targetSession.effort,
              },
            };
          };
          let lockedResult;
          try {
            lockedResult = typeof teamCoordinator.withSessionSwitchLock === 'function'
              ? await teamCoordinator.withSessionSwitchLock(session.key, runManualSwitch)
              : await runManualSwitch();
          } catch (err) {
            return sendJson(res, 500, { error: err?.message || String(err) });
          }
          sendJson(res, lockedResult.status, lockedResult.body);
          return;
        }
        if (req.method === 'POST' && action === 'send') {
          if (agyRelaunch?.isRelaunching(session.key)) {
            return sendJson(res, 409, { error: '会话正在切换账号重启中，请稍后再试', reason: 'relaunch-in-progress' });
          }
          const body = await readJsonBody(req);
          const trimmed = String(body.text || '').trim();
          if (!trimmed) return sendJson(res, 400, { error: 'text is empty' });
          const result = await queueMgr.enqueueOrSend(session, trimmed, {
            immediate: Boolean(body.immediate),
            council: Boolean(body.council),
            humanOrigin: true,
          });
          sendJson(res, 200, result);
          return;
        }
        if (req.method === 'POST' && action === 'btw') {
          const body = await readJsonBody(req, 512 * 1024);
          const op = String(body.action || 'open').trim().toLowerCase();
          try {
            if (op === 'open' || op === 'fork') {
              const prompt = String(body.prompt || body.text || '').trim();
              const parentProj = projectStore.resolveForSession(session);
              const branchModel = session.kind === 'agy'
                ? teamCoordinator.defaultWorkerAgyModel()
                : '';
              const branchEffort = session.kind === 'claude'
                ? teamCoordinator.defaultNonLeadEffort({ agent: 'claude' })
                : '';
              let worktree = null;
              let targetCwd = String(body.cwd || '').trim();
              if (body.useWorktree) {
                const parentProjObj = parentProj.projectId ? projectStore.get(parentProj.projectId) : null;
                const wtBase = parentProjObj?.rootCwd || session.cwd;
                worktree = await createProjectWorktree(wtBase, body.name || `${session.name}-fork`);
                targetCwd = worktree.path;
              }
              const out = await btwMgr.openOrFork(session, {
                fresh: op === 'fork' || Boolean(body.fresh),
                keepExisting: op === 'fork' ? body.keepExisting !== false : Boolean(body.keepExisting),
                prompt,
                model: branchModel,
                effort: branchEffort,
                cwd: targetCwd,
                name: body.name || '',
              });
              if (parentProj.projectId && out.branch) {
                try { projectStore.assign(out.branch, parentProj.projectId); } catch {}
              }
              broadcast({ immediate: true });
              const branchSnap = (await snapshot()).sessions.find((x) => x.key === out.branch.key) || {
                key: out.branch.key, name: out.branch.name, kind: out.branch.kind, status: out.branch.status, isBtwBranch: true,
              };
              sendJson(res, 200, { ok: true, branch: branchSnap, meta: out.meta, reused: out.reused, sentPrompt: Boolean(out.sentPrompt), ...(worktree ? { worktree } : {}) });
              return;
            }
            if (op === 'send') {
              const text = String(body.text || body.prompt || '').trim();
              if (!text) return sendJson(res, 400, { error: 'text is empty' });
              const existing = btwMgr.getBranchForParent(session.key);
              if (!existing) {
                const parentProj = projectStore.resolveForSession(session);
                const branchModel = session.kind === 'agy'
                  ? teamCoordinator.defaultWorkerAgyModel()
                  : '';
                const branchEffort = session.kind === 'claude'
                  ? teamCoordinator.defaultNonLeadEffort({ agent: 'claude' })
                  : '';
                const out = await btwMgr.openOrFork(session, {
                  fresh: false,
                  prompt: text,
                  model: branchModel,
                  effort: branchEffort,
                });
                if (parentProj.projectId && out.branch) {
                  try { projectStore.assign(out.branch, parentProj.projectId); } catch {}
                }
                broadcast({ immediate: true });
                const branchSnap = (await snapshot()).sessions.find((x) => x.key === out.branch.key) || {
                  key: out.branch.key, name: out.branch.name, kind: out.branch.kind, status: out.branch.status, isBtwBranch: true,
                };
                sendJson(res, 200, { ok: true, branch: branchSnap, meta: out.meta, forkedNow: true });
                return;
              }
              const sendRes = await queueMgr.enqueueOrSend(existing.branch, text, { immediate: Boolean(body.immediate) });
              broadcast({ immediate: true });
              sendJson(res, 200, { ok: true, branchKey: existing.branch.key, ...sendRes });
              return;
            }
            if (op === 'stop') {
              const existing = btwMgr.getBranchForParent(session.key);
              if (!existing?.branch) return sendJson(res, 200, { ok: true, stopped: false });
              const br = existing.branch;
              queueMgr.pauseIfQueued(br.key);
              const keys = br.kind === 'shell' ? ['c-c'] : ['esc'];
              await router.tmux.sendKeys(br.key, keys);
              router.registry.markStopped?.(br);
              setTimeout(() => router.registry.poll().then(() => broadcast()).catch(() => {}), 450);
              broadcast({ immediate: true });
              sendJson(res, 200, { ok: true, stopped: br.name });
              return;
            }
            if (op === 'promote') {
              const out = await btwMgr.promoteBranch(session.key);
              broadcast({ immediate: true });
              sendJson(res, 200, { ok: true, branchKey: out.branch.key, name: out.branch.name });
              return;
            }
            if (op === 'close' || op === 'kill') {
              const existing = btwMgr.getBranchForParent(session.key);
              if (existing?.branch) queueMgr.delete(existing.branch.key);
              const out = await btwMgr.closeBranch(session.key);
              broadcast({ immediate: true });
              sendJson(res, 200, { ok: true, ...out });
              return;
            }
            sendJson(res, 400, { error: `unknown btw action: ${op}` });
          } catch (err) {
            sendJson(res, 400, { error: err.message });
          }
          return;
        }
        if (action === 'queue') {
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, pendingQueue: queueMgr.serialize(session), queuePaused: queueMgr.isPaused(session) });
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const resObj = await queueMgr.applyAction(session, {
              action: String(body.action || '').trim(),
              id: String(body.id || '').trim(),
              dir: body.dir,
              all: Boolean(body.all),
            });
            sendJson(res, resObj.status, resObj.body);
            return;
          }
        }
        if (req.method === 'POST' && action === 'stop') {
          queueMgr.onSessionStopped(session.key);
          const keys = session.kind === 'shell' ? ['c-c'] : ['esc'];
          await router.tmux.sendKeys(session.key, keys);
          router.registry.markStopped?.(session);
          const stopMarker = session.stoppedAt || Date.now();
          router.touchAttached(session);
          setTimeout(async () => {
            try {
              if (session.kind !== 'shell' && session.stoppedAt === stopMarker) {
                const scr = await router.tmux.capture(session.key);
                if (looksWorking(scr) && session.stoppedAt === stopMarker) {
                  await router.tmux.sendKeys(session.key, ['esc']);
                  router.registry.markStopped?.(session);
                }
              }
              await router.registry.poll();
              broadcast();
            } catch {}
          }, 350);
          setTimeout(() => router.registry.poll().then(() => broadcast()).catch(() => {}), 1100);
          broadcast();
          sendJson(res, 200, { ok: true, stopped: session.name, keys });
          return;
        }
        if (req.method === 'POST' && action === 'keys') {
          const { keys = [] } = await readJsonBody(req);
          if (!Array.isArray(keys) || !keys.length) return sendJson(res, 400, { error: 'keys must be a non-empty array' });
          await router.tmux.sendKeys(session.key, keys);
          if (keys.some((k) => /^(esc|c-c)$/i.test(String(k)))) {
            queueMgr.onSessionStopped(session.key);
            router.registry.markStopped?.(session);
          }
          router.touchAttached(session);
          broadcast();
          sendJson(res, 200, { ok: true, keys });
          return;
        }
        if (req.method === 'POST' && action === 'answer') {
          const body = await readJsonBody(req);
          const rawKey = String(body.key || '').trim().toLowerCase();
          const scheduleRefresh = () => {
            setTimeout(() => router.registry.poll().then(() => broadcast()).catch(() => {}), 320);
            setTimeout(() => router.registry.poll().then(() => broadcast()).catch(() => {}), 1050);
          };
          if (rawKey === 'esc' || rawKey === 'c-r') {
            await router.tmux.sendKeys(session.key, [rawKey]);
            router.touchAttached(session);
            scheduleRefresh();
            broadcast();
            sendJson(res, 200, { ok: true, keys: [rawKey], answered: rawKey });
            return;
          }
          const screen = await router.tmux.capture(session.key);
          const dialog = findDialog(screen);
          if (!dialog) {
            await router.registry.poll().catch(() => {});
            broadcast();
            sendJson(res, 409, { error: '当前终端上已没有等待回答的选项（可能已提交或已关闭）' });
            return;
          }
          const customText = typeof body.text === 'string' ? body.text.trim() : '';
          let keys = [];
          let answered = '';
          if (Array.isArray(body.indices)) {
            const idxs = body.indices
              .map(parseStrictIndex)
              .filter((n) => n !== null && n >= 0 && n < dialog.options.length);
            keys = keysForMulti(dialog, idxs);
            await router.tmux.sendKeys(session.key, keys);
            answered = idxs.map((i) => dialog.options[i]?.label || `#${i + 1}`).join(', ');
          } else if (customText) {
            const parsedIdx = parseStrictIndex(body.index);
            let idx = parsedIdx !== null ? parsedIdx : dialog.options.findIndex((o) => o.writeIn);
            if (idx < 0 || idx >= dialog.options.length) idx = dialog.options.length - 1;
            keys = keysFor(dialog, idx);
            await router.tmux.sendKeys(session.key, keys);
            await new Promise((r) => setTimeout(r, 220));
            await router.tmux.sendText(session.key, customText, { keys: true, allowBlocked: true });
            answered = customText;
          } else {
            const idx = parseStrictIndex(body.index);
            const opt = idx !== null ? dialog.options[idx] : null;
            if (!opt) return sendJson(res, 400, { error: 'invalid option index' });
            if (body.expectedLabel && !opt.label.startsWith(String(body.expectedLabel).slice(0, 24))) {
              await router.registry.poll().catch(() => {});
              broadcast();
              return sendJson(res, 409, { error: '终端选项内容已更新，请重新选择' });
            }
            keys = keysFor(dialog, idx);
            await router.tmux.sendKeys(session.key, keys);
            answered = opt.label;
          }
          router.touchAttached(session);
          router.blocked?.delete(session.key);
          scheduleRefresh();
          broadcast();
          sendJson(res, 200, { ok: true, keys, answered });
          return;
        }
        if (req.method === 'POST' && action === 'attach') {
          await router.attach(session, { announce: false });
          broadcast();
          sendJson(res, 200, { attached: session.name });
          return;
        }
        if (req.method === 'POST' && action === 'rename') {
          const body = await readJsonBody(req);
          const prevProjId = sessionProjectIdentity(session);
          const prevKrSid = keyResultSessionIdentity(session, { allowRuntime: false });
          const curProjId = projectStore.resolveForSession(session)?.projectId || '';
          try {
            const out = await router.renameSession(session, {
              tmuxName: body.tmuxName ?? '',
              sessionTitle: body.sessionTitle ?? '',
            });
            const nextProjId = sessionProjectIdentity(session);
            if (prevProjId && nextProjId && prevProjId !== nextProjId) {
              projectStore.renameSession(prevProjId, nextProjId);
              teamCoordinator.renameSession(prevProjId, nextProjId);
            }
            const nextKrSid = keyResultSessionIdentity(session, { allowRuntime: false });
            if (prevKrSid && nextKrSid && prevKrSid !== nextKrSid) {
              keyResultsStore.renameSession(prevKrSid, nextKrSid, { projectId: curProjId, sessionName: session.name });
            }
            broadcast();
            sendJson(res, 200, out);
          } catch (err) {
            sendJson(res, /运行中/.test(err.message) ? 409 : 400, { error: err.message });
          }
          return;
        }
        if (req.method === 'POST' && action === 'hide') {
          const body = await readJsonBody(req);
          const id = sessionHideId(session);
          const hid = getHiddenSet();
          const nextHidden = body.hidden === undefined ? !hid.has(id) : Boolean(body.hidden);
          if (id) {
            if (nextHidden) {
              hid.add(id);
            } else {
              hid.delete(id);
              const unhiddenAt = getUnhiddenAtMap();
              unhiddenAt[id] = Date.now();
              saveUnhiddenAtMap(unhiddenAt);
            }
            saveHiddenSet(hid);
          }
          broadcast({ immediate: true });
          sendJson(res, 200, { ok: true, key: session.key, name: session.name, hidden: nextHidden });
          return;
        }
        if (req.method === 'POST' && action === 'kill') {
          btwMgr.unlinkParent(session.key);
          await router.tmux.killSession(session.tmuxSession, { key: session.key });
          btwMgr.cleanupKilledBranch(session.key);
          queueMgr.delete(session.key);
          const hid = getHiddenSet();
          const id = sessionHideId(session);
          if (id && hid.delete(id)) saveHiddenSet(hid);
          await router.registry.poll().catch(() => {});
          broadcast({ immediate: true });
          sendJson(res, 200, { killed: session.tmuxSession });
          return;
        }
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof ProjectError || err instanceof TeamError || err instanceof PaperError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message });
        return;
      }
      log('warn', 'web.request', { url: req.url, message: err.message });
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
    }
  };

  const server = http.createServer(handleRequest);

  const handleUpgrade = (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host || 'localhost'}`);
      const proxyMatch = url.pathname.match(/^\/proxy\/(\d+)(\/.*)?$/);
      if (!proxyMatch) { socket.destroy(); return; }
      const authOk = (oidc && Boolean(oidc.getSession(req)))
        || (token && (safeEqual(url.searchParams.get('token') || '', token)
          || safeEqual((String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')), token)
          || safeEqual(parseCookies(req.headers.cookie).fmux_token || '', token)))
        || (!oidc && !token);
      if (!authOk) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      const selfPort = typeof server.address() === 'object' ? server.address()?.port || port : port;
      handleLoopbackUpgrade(req, socket, head, {
        port: Number(proxyMatch[1]),
        restPath: `${proxyMatch[2] || '/'}${stripProxyToken(url, Boolean(token))}`,
        selfPort,
      });
    } catch {
      socket.destroy();
    }
  };

  server.on('upgrade', handleUpgrade);

  const wantHttps = webCfg.https !== false && (webCfg.httpsPort !== undefined || port > 0);
  const desiredHttpsPort = webCfg.httpsPort !== undefined ? Number(webCfg.httpsPort) : (port > 0 ? port + 1 : 0);
  let httpsServer = null;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, async () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      if (wantHttps) {
        try {
          const extraHosts = [];
          if (webCfg.publicUrl) {
            try { extraHosts.push(new URL(webCfg.publicUrl).hostname); } catch {}
          }
          tlsInfo = ensureLocalTlsCerts({
            tlsDir: webCfg.tlsDir || path.join(cfg.stateDir || path.join(process.env.HOME || '/tmp', '.local', 'state', 'fmux'), 'tls'),
            extraHosts,
          });
          httpsServer = https.createServer({ key: tlsInfo.key, cert: tlsInfo.cert }, handleRequest);
          httpsServer.on('upgrade', handleUpgrade);
          await new Promise((resHttps, rejHttps) => {
            httpsServer.once('error', rejHttps);
            httpsServer.listen(desiredHttpsPort, host, () => {
              const hAddr = httpsServer.address();
              actualHttpsPort = typeof hAddr === 'object' && hAddr ? hAddr.port : desiredHttpsPort;
              resHttps();
            });
          });
          log('info', 'web.https.listening', { host, port: actualHttpsPort, ca: tlsInfo.caPath });
        } catch (err) {
          log('warn', 'web.https.disabled', { message: err.message });
          httpsServer = null;
          actualHttpsPort = 0;
        }
      }
      log('info', 'web.listening', { host, port: actualPort, httpsPort: actualHttpsPort, oidc: oidcEnabled, token: Boolean(token) });
      resolve({
        server,
        httpsServer,
        host,
        port: actualPort,
        httpsPort: actualHttpsPort,
        ops: opsEngine,
        gpu: gpuRegistry,
        team: teamCoordinator,
        close: async () => {
          clearInterval(keepalive);
          clearInterval(projectContextSweepTimer);
          if (autoHideStartupTimer) clearTimeout(autoHideStartupTimer);
          if (autoHideSweepTimer) clearInterval(autoHideSweepTimer);
          clearTimeout(pushTimer);
          handoffMgr.close();
          queueMgr.close();
          quotaMonitor.close();
          paperJobMgr.close();
          voiceEngine.close();
          if (ownedOps) opsEngine.stop();
          if (ownedGpu) gpuRegistry.stop();
          if (ownedTeam) teamCoordinator.close();
          for (const name of regEvents) router.registry.off(name, broadcast);
          router.registry.off('status', onRegSessionProgress);
          router.registry.off('output', onRegSessionProgress);
          router.registry.off('turn_end', onRegTurnEnd);
          router.registry.off('removed', onRegRemoved);
          opsEngine.off('changed', broadcast);
          gpuRegistry.off('changed', broadcast);
          teamCoordinator.off('changed', broadcast);
          for (const client of sseClients) client.end();
          sseClients.clear();
          await Promise.all([
            new Promise((done) => server.close(() => done())),
            httpsServer ? new Promise((done) => httpsServer.close(() => done())) : Promise.resolve(),
          ]);
          agyRelaunch?.close();
        },
      });
    });
  });
}
