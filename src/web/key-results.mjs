import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../util.mjs';
import { classifyFileKind, isBlockedSecretPath, resolveLocalPath } from './files.mjs';

const DURABLE_SESSION_KEY_RE = /^session:[0-9a-f-]{36}$/i;
const VALID_SCOPES = new Set(['session', 'project']);
const VALID_KINDS = new Set(['video', 'doc', 'image', 'audio', 'link', 'file']);
const VALID_ANCHOR_KINDS = new Set(['event_id', 'byte_offset', 'abs_turn', 'none']);

const MAX_GLOBAL_ITEMS = 2000;
const MAX_PROJECT_ITEMS = 500;
const MAX_TITLE_LEN = 200;
const MAX_NOTE_LEN = 2000;
const MAX_TARGET_LEN = 2048;
const MAX_HEAD_LEN = 120;

const runtimeIdentityTokens = new WeakMap();

export class KeyResultError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'KeyResultError';
    this.status = status;
    this.statusCode = status;
  }
}

function normAbsPath(raw) {
  const s = String(raw || '').trim();
  if (!s || s.includes('\0')) return '';
  const expanded = expandHome(s);
  if (!path.isAbsolute(expanded)) return '';
  try {
    return fs.realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

/**
 * Strictly immutable identity for scoping Key Results to a session instance.
 * Never falls back to `statusSince`, bare `paneId`, bare `key`, or `name`.
 */
export function keyResultSessionIdentity(session, { allowRuntime = true } = {}) {
  if (!session || typeof session !== 'object') return '';

  const key = String(session.key || '').trim();
  if (DURABLE_SESSION_KEY_RE.test(key)) return key;

  const logical = String(session.hubLogicalId || session.logicalId || '').trim();
  if (logical) return `logical:${logical}`;

  const transcript = normAbsPath(session.transcript);
  if (transcript) return `transcript:${transcript}`;

  const paneInstanceId = String(session.paneInstanceId || '').trim();
  if (paneInstanceId) return `inst:${paneInstanceId}`;

  const panePid = Number(session.panePid) || 0;
  const sessionCreated = Number(session.sessionCreated) || 0;
  if (panePid > 0 || sessionCreated > 0) {
    const paneId = String(session.paneId || '').trim();
    return `inst:${paneId}:${sessionCreated}:${panePid}`;
  }

  if (allowRuntime) {
    let token = runtimeIdentityTokens.get(session);
    if (!token) {
      token = `runtime:${randomUUID()}`;
      runtimeIdentityTokens.set(session, token);
    }
    return token;
  }

  return '';
}

function extractLineAnchor(raw) {
  const s = String(raw || '');
  const hashIdx = s.indexOf('#');
  if (hashIdx < 0) return '';
  const frag = s.slice(hashIdx + 1).trim();
  if (/^L?\d+(?:-L?\d+)?$/i.test(frag)) return `#${frag}`;
  return '';
}

function inferKindFromTarget(targetType, resolvedPath) {
  if (targetType === 'url') return 'link';
  const rawKind = classifyFileKind(resolvedPath);
  if (rawKind === 'video') return 'video';
  if (rawKind === 'image') return 'image';
  if (rawKind === 'audio') return 'audio';
  if (rawKind === 'pdf' || rawKind === 'html' || rawKind === 'markdown' || rawKind === 'text') return 'doc';
  return 'file';
}

function validateAndNormalizeTarget(rawTarget, cwd = '') {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) throw new KeyResultError(400, 'target 不能为空。');
  if (raw.includes('\0')) throw new KeyResultError(400, 'target 含非法空字节。');
  if (raw.length > MAX_TARGET_LEN) throw new KeyResultError(400, 'target 长度超过限制。');

  // Detect explicit URL schemes (anything like scheme: except Windows drive letter).
  const schemeMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      let parsed;
      try {
        parsed = new URL(raw);
      } catch {
        throw new KeyResultError(400, '无效的 URL 格式。');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new KeyResultError(400, '仅允许 http/https URL。');
      }
      const normalized = parsed.toString();
      return { target: normalized, targetType: 'url', resolvedPath: '' };
    }
    if (scheme !== 'file') {
      throw new KeyResultError(400, `不允许的 URL 协议：${scheme}:（仅支持 http/https 或本地文件路径）。`);
    }
  }

  // Local path (file://, absolute, ~/, or relative to cwd).
  const anchor = extractLineAnchor(raw);
  let resolved;
  try {
    resolved = resolveLocalPath(raw, cwd);
  } catch (err) {
    throw new KeyResultError(400, err?.message || '非法的本地文件路径。');
  }
  if (!resolved?.filePath || resolved.filePath.includes('\0')) {
    throw new KeyResultError(400, '非法的本地文件路径。');
  }
  if (isBlockedSecretPath(resolved.filePath)) {
    throw new KeyResultError(400, '出于安全策略，禁止保存私密密钥/凭证文件为 Key Result。');
  }
  return {
    target: `${resolved.filePath}${anchor}`,
    targetType: 'file',
    resolvedPath: resolved.filePath,
  };
}

function defaultTitleForTarget(target, targetType) {
  if (targetType === 'url') {
    try {
      const u = new URL(target);
      const base = path.posix.basename(u.pathname || '');
      return (base && base !== '/' ? base : u.hostname || target).slice(0, MAX_TITLE_LEN);
    } catch {
      return target.slice(0, MAX_TITLE_LEN);
    }
  }
  const withoutAnchor = target.split('#')[0];
  return (path.basename(withoutAnchor) || target).slice(0, MAX_TITLE_LEN);
}

function normalizeSourceTurn(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      anchorKind: 'none',
      eventId: '',
      byteOffset: null,
      absTurnIndex: null,
      transcriptPath: '',
      promptHead: '',
      textHead: '',
    };
  }
  const eventId = typeof raw.eventId === 'string' ? raw.eventId.trim() : '';
  const byteOffset = (typeof raw.byteOffset === 'number' && Number.isFinite(raw.byteOffset) && raw.byteOffset >= 0)
    ? Math.floor(raw.byteOffset)
    : null;
  const absTurnIndex = (typeof raw.absTurnIndex === 'number' && Number.isInteger(raw.absTurnIndex) && raw.absTurnIndex >= 0)
    ? raw.absTurnIndex
    : null;
  const transcriptPath = typeof raw.transcriptPath === 'string' ? raw.transcriptPath.trim().slice(0, MAX_TARGET_LEN) : '';
  const promptHead = typeof raw.promptHead === 'string' ? raw.promptHead.slice(0, MAX_HEAD_LEN) : '';
  const textHead = typeof raw.textHead === 'string' ? raw.textHead.slice(0, MAX_HEAD_LEN) : '';

  let anchorKind = typeof raw.anchorKind === 'string' ? raw.anchorKind.trim() : '';
  if (!VALID_ANCHOR_KINDS.has(anchorKind)) {
    if (eventId) anchorKind = 'event_id';
    else if (byteOffset !== null) anchorKind = 'byte_offset';
    else if (absTurnIndex !== null) anchorKind = 'abs_turn';
    else anchorKind = 'none';
  }
  return { anchorKind, eventId, byteOffset, absTurnIndex, transcriptPath, promptHead, textHead };
}

function normalizeKind(rawKind, targetType, resolvedPath) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k) {
    if (!VALID_KINDS.has(k)) throw new KeyResultError(400, `无效的 kind：${k}`);
    return k;
  }
  return inferKindFromTarget(targetType, resolvedPath);
}

function normalizeScope(rawScope) {
  const s = String(rawScope || 'session').trim().toLowerCase();
  if (!VALID_SCOPES.has(s)) throw new KeyResultError(400, `无效的 scope：${s}（仅支持 session 或 project）`);
  return s;
}

function sortKeyResults(items) {
  return items.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const aProj = a.scope === 'project' ? 1 : 0;
    const bProj = b.scope === 'project' ? 1 : 0;
    if (aProj !== bProj) return bProj - aProj;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function createKeyResultsStore(stateDir, { onChange } = {}) {
  const memoryOnly = !stateDir || stateDir === '/nonexistent';
  const file = memoryOnly ? '' : path.join(stateDir, 'key-results.json');

  let items = [];
  let version = 1;

  if (!memoryOnly) {
    const saved = readJsonSafe(file);
    if (saved && Array.isArray(saved.items)) {
      items = saved.items.filter((x) => x && typeof x === 'object' && typeof x.id === 'string');
      if (Number.isInteger(saved.version) && saved.version > 0) version = saved.version;
    }
  }

  const persist = () => {
    version += 1;
    if (!memoryOnly) writeJsonAtomic(file, { version, items });
    try { onChange?.(version); } catch {}
  };

  const get = (id) => {
    const key = String(id || '').trim();
    if (!key) return null;
    const found = items.find((x) => x.id === key);
    return found ? { ...found, sourceTurn: found.sourceTurn ? { ...found.sourceTurn } : null } : null;
  };

  const list = ({ projectId = '', sessionId = '', scope = 'all', kind = '', q = '' } = {}) => {
    const pid = String(projectId ?? '').trim();
    const sid = String(sessionId ?? '').trim();
    const sc = String(scope || 'all').trim().toLowerCase();
    const kd = String(kind || '').trim().toLowerCase();
    const query = String(q || '').trim().toLowerCase();

    let filtered = [];
    if (sc === 'session') {
      if (!sid) return [];
      filtered = items.filter((x) => x.projectId === pid && x.sessionId === sid);
    } else if (sc === 'project') {
      if (!pid) return [];
      filtered = items.filter((x) => x.projectId === pid && x.scope === 'project');
    } else {
      // scope === 'all'
      if (pid) {
        filtered = items.filter((x) => x.projectId === pid);
      } else {
        // NEVER wildcard empty projectId!
        if (!sid) return [];
        filtered = items.filter((x) => x.projectId === '' && x.sessionId === sid);
      }
    }

    if (kd) filtered = filtered.filter((x) => x.kind === kd);
    if (query) {
      filtered = filtered.filter((x) => (
        String(x.title || '').toLowerCase().includes(query)
        || String(x.note || '').toLowerCase().includes(query)
        || String(x.target || '').toLowerCase().includes(query)
        || String(x.sessionName || '').toLowerCase().includes(query)
      ));
    }

    return sortKeyResults(filtered.map((x) => ({ ...x, sourceTurn: x.sourceTurn ? { ...x.sourceTurn } : null })));
  };

  const listAll = () => sortKeyResults(items.map((x) => ({ ...x, sourceTurn: x.sourceTurn ? { ...x.sourceTurn } : null })));

  const add = (input = {}) => {
    const projectId = String(input.projectId ?? '').trim();
    const sessionId = String(input.sessionId ?? '').trim();
    const sessionName = String(input.sessionName ?? '').trim().slice(0, 120);
    const scope = normalizeScope(input.scope || (projectId && !sessionId ? 'project' : 'session'));
    if (scope === 'project' && !projectId) {
      throw new KeyResultError(400, 'scope=project 必须指定 projectId。');
    }
    if (scope === 'session' && !sessionId) {
      throw new KeyResultError(400, 'scope=session 必须指定有效的 sessionId。');
    }

    const cwd = String(input.cwd ?? '').trim();
    const { target, targetType, resolvedPath } = validateAndNormalizeTarget(input.target, cwd);
    const kind = normalizeKind(input.kind, targetType, resolvedPath);
    const title = String(input.title ?? '').trim().slice(0, MAX_TITLE_LEN) || defaultTitleForTarget(target, targetType);
    const note = String(input.note ?? '').trim().slice(0, MAX_NOTE_LEN);
    const pinned = Boolean(input.pinned);
    const sourceTurn = input.sourceTurn !== undefined ? normalizeSourceTurn(input.sourceTurn) : normalizeSourceTurn(null);
    const createdBy = String(input.createdBy ?? '').trim().slice(0, 120);
    const now = Date.now();

    // Dedup idempotency: same (projectId, sessionId, scope, normalizedTarget).
    const existing = items.find((x) => (
      x.projectId === projectId
      && x.sessionId === sessionId
      && x.scope === scope
      && x.target === target
    ));
    if (existing) {
      if (input.title !== undefined && String(input.title).trim()) {
        existing.title = String(input.title).trim().slice(0, MAX_TITLE_LEN);
      }
      if (input.note !== undefined) existing.note = note;
      if (input.pinned !== undefined) existing.pinned = pinned;
      if (input.sourceTurn !== undefined) existing.sourceTurn = sourceTurn;
      if (input.kind !== undefined && String(input.kind).trim()) existing.kind = kind;
      if (sessionName) existing.sessionName = sessionName;
      existing.updatedAt = now;
      persist();
      return { item: { ...existing, sourceTurn: { ...existing.sourceTurn } }, created: false };
    }

    if (items.length >= MAX_GLOBAL_ITEMS) {
      throw new KeyResultError(400, `Key Results 全局数量已达上限（${MAX_GLOBAL_ITEMS}）。`);
    }
    if (projectId) {
      const projCount = items.filter((x) => x.projectId === projectId).length;
      if (projCount >= MAX_PROJECT_ITEMS) {
        throw new KeyResultError(400, `该项目 Key Results 数量已达上限（${MAX_PROJECT_ITEMS}）。`);
      }
    }

    const item = {
      id: `kr_${randomUUID().slice(0, 8)}`,
      projectId,
      sessionId,
      sessionName,
      scope,
      title,
      target,
      targetType,
      kind,
      cwd,
      note,
      pinned,
      sourceTurn,
      createdBy,
      createdAt: now,
      updatedAt: now,
    };
    items.push(item);
    persist();
    return { item: { ...item, sourceTurn: { ...item.sourceTurn } }, created: true };
  };

  const update = (id, patch = {}) => {
    const key = String(id || '').trim();
    const existing = items.find((x) => x.id === key);
    if (!existing) throw new KeyResultError(404, `找不到 Key Result：${key}`);

    if (patch.title !== undefined) {
      const t = String(patch.title || '').trim().slice(0, MAX_TITLE_LEN);
      if (t) existing.title = t;
    }
    if (patch.note !== undefined) existing.note = String(patch.note || '').trim().slice(0, MAX_NOTE_LEN);
    if (patch.pinned !== undefined) existing.pinned = Boolean(patch.pinned);
    if (patch.scope !== undefined) {
      const nextScope = normalizeScope(patch.scope);
      if (nextScope === 'project' && !existing.projectId) {
        throw new KeyResultError(400, '无项目归属的独立记录不能设为 scope=project。');
      }
      existing.scope = nextScope;
    }
    if (patch.target !== undefined) {
      const { target, targetType, resolvedPath } = validateAndNormalizeTarget(patch.target, patch.cwd ?? existing.cwd);
      existing.target = target;
      existing.targetType = targetType;
      if (patch.kind === undefined) existing.kind = inferKindFromTarget(targetType, resolvedPath);
    }
    if (patch.kind !== undefined) {
      existing.kind = normalizeKind(patch.kind, existing.targetType, existing.target.split('#')[0]);
    }
    if (patch.sourceTurn !== undefined) existing.sourceTurn = normalizeSourceTurn(patch.sourceTurn);
    if (patch.sessionName !== undefined) existing.sessionName = String(patch.sessionName || '').trim().slice(0, 120);
    existing.updatedAt = Date.now();
    persist();
    return { ...existing, sourceTurn: existing.sourceTurn ? { ...existing.sourceTurn } : null };
  };

  const remove = (id) => {
    const key = String(id || '').trim();
    const idx = items.findIndex((x) => x.id === key);
    if (idx < 0) return null;
    const [removed] = items.splice(idx, 1);
    persist();
    return removed;
  };

  const countsSnapshot = () => {
    const byProject = {};
    const bySession = {};
    for (const x of items) {
      if (x.projectId) byProject[x.projectId] = (byProject[x.projectId] || 0) + 1;
      if (x.sessionId) {
        const compositeKey = `${x.projectId || ''}::${x.sessionId}`;
        bySession[compositeKey] = (bySession[compositeKey] || 0) + 1;
      }
    }
    return { version, counts: { byProject, bySession } };
  };

  const renameSession = (prevId, nextId, { projectId = '', sessionName = '' } = {}) => {
    const prev = String(prevId || '').trim();
    const next = String(nextId || '').trim();
    const pid = String(projectId ?? '').trim();
    const sname = String(sessionName || '').trim().slice(0, 120);
    if (!prev || !next || prev === next) return 0;
    let changed = 0;
    const now = Date.now();
    for (const x of items) {
      if (x.projectId === pid && x.sessionId === prev) {
        x.sessionId = next;
        if (sname) x.sessionName = sname;
        x.updatedAt = now;
        changed += 1;
      }
    }
    if (changed > 0) persist();
    return changed;
  };

  const deleteProject = (projectId) => {
    const pid = String(projectId || '').trim();
    if (!pid) return 0;
    const before = items.length;
    items = items.filter((x) => x.projectId !== pid);
    const removed = before - items.length;
    if (removed > 0) persist();
    return removed;
  };

  return {
    get,
    list,
    listAll,
    add,
    update,
    remove,
    countsSnapshot,
    renameSession,
    deleteProject,
    version: () => version,
  };
}

/**
 * HTTP handler for /api/key-results and /api/key-results/:id.
 * Returns true if the request was handled.
 */
export async function handleKeyResultsHttp(req, res, url, ctx) {
  const {
    store,
    router,
    projectStore,
    readJsonBody,
    sendJson,
    verifySameOriginWrite,
    broadcast,
  } = ctx || {};

  const pathname = url.pathname;
  if (pathname !== '/api/key-results' && !pathname.startsWith('/api/key-results/')) return false;

  try {
    if (pathname === '/api/key-results' && req.method === 'GET') {
      const projectId = String(url.searchParams.get('projectId') ?? '').trim();
      const sessionId = String(url.searchParams.get('sessionId') ?? '').trim();
      const scope = String(url.searchParams.get('scope') ?? 'all').trim();
      const kind = String(url.searchParams.get('kind') ?? '').trim();
      const q = String(url.searchParams.get('q') ?? '').trim();
      const items = store.list({ projectId, sessionId, scope, kind, q });
      sendJson(res, 200, { items, version: store.version(), ...store.countsSnapshot() }, req);
      return true;
    }

    if (pathname === '/api/key-results' && req.method === 'POST') {
      if (verifySameOriginWrite && !verifySameOriginWrite(req, res)) return true;
      const body = await readJsonBody(req);
      const sessionKey = String(body?.sessionKey || '').trim();
      let projectId = body?.projectId !== undefined ? String(body.projectId ?? '').trim() : undefined;
      let sessionId = body?.sessionId !== undefined ? String(body.sessionId ?? '').trim() : undefined;
      let sessionName = body?.sessionName !== undefined ? String(body.sessionName ?? '').trim() : undefined;
      let cwd = body?.cwd !== undefined ? String(body.cwd ?? '').trim() : undefined;

      if (sessionKey && router?.registry) {
        const live = router.registry.sessions?.get?.(sessionKey)
          || router.registry.list?.().find((s) => s.key === sessionKey || s.name === sessionKey || s.tmuxSession === sessionKey)
          || null;
        if (live) {
          if (!sessionId) sessionId = keyResultSessionIdentity(live, { allowRuntime: true });
          if (!sessionName) sessionName = live.name || live.tmuxSession || '';
          if (cwd === undefined) cwd = live.cwd || '';
          if (projectId === undefined) {
            projectId = projectStore?.resolveForSession?.(live)?.projectId || '';
          }
        }
      }

      const result = store.add({
        projectId: projectId ?? '',
        sessionId: sessionId ?? '',
        sessionName: sessionName ?? '',
        scope: body?.scope,
        title: body?.title,
        target: body?.target,
        kind: body?.kind,
        cwd: cwd ?? '',
        note: body?.note,
        pinned: body?.pinned,
        sourceTurn: body?.sourceTurn,
        createdBy: body?.createdBy || 'web',
      });
      broadcast?.({ immediate: true });
      sendJson(res, result.created ? 201 : 200, { ok: true, ...result, version: store.version() });
      return true;
    }

    const idMatch = pathname.match(/^\/api\/key-results\/([a-zA-Z0-9_-]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (req.method === 'PATCH') {
        if (verifySameOriginWrite && !verifySameOriginWrite(req, res)) return true;
        const body = await readJsonBody(req);
        const item = store.update(id, body || {});
        broadcast?.({ immediate: true });
        sendJson(res, 200, { ok: true, item, version: store.version() });
        return true;
      }
      if (req.method === 'DELETE') {
        if (verifySameOriginWrite && !verifySameOriginWrite(req, res)) return true;
        const removed = store.remove(id);
        if (!removed) {
          sendJson(res, 404, { error: `找不到 Key Result：${id}` });
          return true;
        }
        broadcast?.({ immediate: true });
        sendJson(res, 200, { ok: true, removed: id, version: store.version() });
        return true;
      }
    }

    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  } catch (err) {
    const status = err?.status || err?.statusCode || 500;
    sendJson(res, status, { error: err?.message || String(err) });
    return true;
  }
}
