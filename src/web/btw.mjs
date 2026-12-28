import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { defaultAgyHome } from '../agent-files.mjs';
import { log, quoteArg } from '../util.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/;

const DEFAULT_AGENT_SPECS = {
  agy: { flags: '--dangerously-skip-permissions', command: 'agy {flags}', promptFlag: '-i' },
  claude: { flags: '--dangerously-skip-permissions', command: 'claude {flags} -n {name}' },
  codex: { flags: '--yolo', command: 'codex {flags}' },
  dsh: { flags: '', command: 'dsh-tui', promptFlag: '--' },
  pi: { flags: '', command: 'pi' },
};

export function extractParentConvId(session) {
  if (!session) return '';
  const kind = String(session.kind || '');
  const transcript = String(session.transcript || '');
  if (kind === 'agy') {
    const m = transcript.match(/[/\\]brain[/\\]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[/\\]/i);
    if (m) return m[1];
    if (session.conversationId && UUID_RE.test(session.conversationId)) return session.conversationId;
    return '';
  }
  if (kind === 'claude') {
    if (session.conversationId && SAFE_ID_RE.test(session.conversationId)) return session.conversationId;
    if (transcript.endsWith('.jsonl')) {
      const id = path.basename(transcript, '.jsonl');
      if (SAFE_ID_RE.test(id)) return id;
    }
    return '';
  }
  if (kind === 'codex') {
    if (session.conversationId && UUID_RE.test(session.conversationId)) return session.conversationId;
    const m = path.basename(transcript).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
    return m ? m[1] : '';
  }
  if (kind === 'dsh') {
    if (session.conversationId && SAFE_ID_RE.test(session.conversationId)) return session.conversationId;
    if (transcript.endsWith('.zstd')) {
      const dirName = path.basename(path.dirname(transcript));
      if (SAFE_ID_RE.test(dirName)) return dirName;
    }
    return '';
  }
  return '';
}

// Online WAL-safe SQLite clone of an Antigravity (`agy`) conversation DB to a fresh branch UUID.
// Safe to run even while the parent `agy` process is actively mid-turn!
export async function cloneAgyConversationDb(parentConvId, { agyHome = defaultAgyHome() } = {}) {
  const srcDbPath = path.join(agyHome, 'conversations', `${parentConvId}.db`);
  if (!fs.existsSync(srcDbPath)) return null;
  const branchConvId = crypto.randomUUID();
  const branchTrajId = crypto.randomUUID();
  const dstDbPath = path.join(agyHome, 'conversations', `${branchConvId}.db`);
  const cleanupDst = () => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${dstDbPath}${suffix}`); } catch {}
    }
  };
  const src = new DatabaseSync(srcDbPath, { readOnly: true });
  try {
    await backup(src, dstDbPath);
  } catch (err) {
    cleanupDst();
    throw err;
  } finally {
    try { src.close(); } catch {}
  }
  let dst = null;
  try {
    dst = new DatabaseSync(dstDbPath);
    dst.prepare('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?').run(branchTrajId, branchConvId);
  } catch (err) {
    try { dst?.close(); } catch {}
    cleanupDst();
    throw err;
  }
  try { dst.close(); } catch {}
  try { fs.chmodSync(dstDbPath, 0o600); } catch {}
  return { branchConvId, dstDbPath };
}

// Fork a DSH `.zstd` session transcript into a sibling directory with a new session ID.
export function cloneDshSessionTranscript(transcriptPath) {
  if (!transcriptPath || !transcriptPath.endsWith('.zstd') || !fs.existsSync(transcriptPath)) return null;
  const raw = execFileSync('zstd', ['-dc', transcriptPath], { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
  const nl = raw.indexOf('\n');
  const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
  const rest = nl >= 0 ? raw.slice(nl) : '';
  const hdr = JSON.parse(firstLine);
  const branchUuid = crypto.randomUUID();
  const branchSessionId = `session-${branchUuid}`;
  const nextHdr = {
    ...hdr,
    id: branchSessionId,
    parentSession: hdr.id || path.basename(path.dirname(transcriptPath)),
    createdAt: Date.now(),
  };
  const nextDir = path.join(path.dirname(path.dirname(transcriptPath)), branchUuid);
  fs.mkdirSync(nextDir, { recursive: true, mode: 0o700 });
  const dstPath = path.join(nextDir, path.basename(transcriptPath));
  const compressed = execFileSync('zstd', ['-c', '-q'], { input: `${JSON.stringify(nextHdr)}${rest}`, maxBuffer: 64 * 1024 * 1024 });
  fs.writeFileSync(dstPath, compressed, { mode: 0o600 });
  return { branchConvId: branchSessionId, dstPath };
}

function makeBranchTmuxName(parentName, takenNames) {
  const slug = String(parentName || 'unit')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26) || 'unit';
  for (let i = 0; i < 8; i++) {
    const suffix = crypto.randomBytes(2).toString('hex');
    const cand = `btw-${slug}-${suffix}`;
    if (!takenNames.has(cand)) return cand;
  }
  return `btw-${Date.now().toString(36)}`;
}

export async function buildBranchLaunch(parent, cfg, { prompt = '', agyHome = defaultAgyHome(), model = '', effort = '' } = {}) {
  const kind = String(parent?.kind || '');
  if (!kind || kind === 'shell') {
    throw new Error('Shell 会话没有 Agent 对话上下文，无法分叉 BTW 分支会话');
  }
  const cfgSpec = cfg?.agents?.[kind];
  const baseSpec = DEFAULT_AGENT_SPECS[kind];
  const spec = baseSpec || cfgSpec ? { ...baseSpec, ...cfgSpec } : null;
  if (!spec) throw new Error(`不支持的 Agent 类型：${kind}`);
  const flags = spec.flags || '';
  const parentConvId = extractParentConvId(parent);
  const trimmedPrompt = String(prompt || '').trim();
  const promptPart = trimmedPrompt
    ? (spec.promptFlag ? `${spec.promptFlag} ${quoteArg(trimmedPrompt)}` : quoteArg(trimmedPrompt))
    : '';
  const cleanModel = String(model || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();
  const validEffort = /^(low|medium|high|xhigh|max)$/.test(cleanEffort) ? cleanEffort : '';
  const agyModelFlag = (kind === 'agy' && cleanModel && /^[A-Za-z0-9._:/-]+$/.test(cleanModel))
    ? `--model ${quoteArg(cleanModel)}`
    : '';
  const agyEffortFlag = (kind === 'agy' && !agyModelFlag && validEffort)
    ? `--effort ${quoteArg(validEffort)}`
    : '';
  const claudeEffortFlag = (kind === 'claude' && validEffort)
    ? `--effort ${quoteArg(validEffort)}`
    : '';

  if (kind === 'agy') {
    if (parentConvId) {
      const cloned = await cloneAgyConversationDb(parentConvId, { agyHome });
      if (cloned) {
        const base = `agy ${flags} ${agyModelFlag} ${agyEffortFlag} -r ${cloned.branchConvId}`.replace(/\s+/g, ' ').trim();
        return {
          command: promptPart ? `${base} ${promptPart}` : base,
          forked: true,
          branchConvId: cloned.branchConvId,
          copiesOldTranscript: false,
        };
      }
    }
    const base = `agy ${flags} ${agyModelFlag} ${agyEffortFlag}`.replace(/\s+/g, ' ').trim();
    return { command: promptPart ? `${base} ${promptPart}` : base, forked: false, branchConvId: '', copiesOldTranscript: false };
  }

  if (kind === 'claude') {
    if (parentConvId && SAFE_ID_RE.test(parentConvId)) {
      const base = `claude ${flags} ${claudeEffortFlag} --resume ${parentConvId} --fork-session`.replace(/\s+/g, ' ').trim();
      return {
        command: promptPart ? `${base} ${promptPart}` : base,
        forked: true,
        branchConvId: '',
        copiesOldTranscript: true,
      };
    }
    const base = `claude ${flags} ${claudeEffortFlag}`.replace(/\s+/g, ' ').trim();
    return { command: promptPart ? `${base} ${promptPart}` : base, forked: false, branchConvId: '', copiesOldTranscript: false };
  }

  if (kind === 'codex') {
    if (parentConvId && SAFE_ID_RE.test(parentConvId)) {
      const base = `codex fork ${flags} ${parentConvId}`.replace(/\s+/g, ' ').trim();
      return {
        command: promptPart ? `${base} ${promptPart}` : base,
        forked: true,
        branchConvId: '',
        copiesOldTranscript: true,
      };
    }
    const base = `codex ${flags}`.replace(/\s+/g, ' ').trim();
    return { command: promptPart ? `${base} ${promptPart}` : base, forked: false, branchConvId: '', copiesOldTranscript: false };
  }

  if (kind === 'dsh') {
    if (parent.transcript && String(parent.transcript).endsWith('.zstd')) {
      try {
        const cloned = cloneDshSessionTranscript(parent.transcript);
        if (cloned) {
          const base = `dsh-tui --resume ${cloned.branchConvId}`.replace(/\s+/g, ' ').trim();
          return {
            command: promptPart ? `${base} ${promptPart}` : base,
            forked: true,
            branchConvId: cloned.branchConvId,
            copiesOldTranscript: true,
          };
        }
      } catch (err) {
        log('warn', 'btw.dsh_clone', { session: parent.name, message: err.message });
      }
    }
    const base = `dsh-tui ${flags}`.replace(/\s+/g, ' ').trim();
    return { command: promptPart ? `${base} ${promptPart}` : base, forked: false, branchConvId: '', copiesOldTranscript: false };
  }

  const base = (spec.command || kind).replace('{flags}', flags).replace('{name}', parent.name || kind).replace(/\s+/g, ' ').trim();
  return { command: promptPart ? `${base} ${promptPart}` : base, forked: false, branchConvId: '', copiesOldTranscript: false };
}

export class BtwBranchManager {
  constructor({ router, cfg, getTurnCount, getForkAnchor = null, agyHome = defaultAgyHome() }) {
    this.router = router;
    this.cfg = cfg;
    this.getTurnCount = getTurnCount || (() => 0);
    this.getForkAnchor = typeof getForkAnchor === 'function' ? getForkAnchor : null;
    this.agyHome = agyHome;
    this.memMap = new Map();
    this.inflight = new Map();
    this.parentLocks = new Map();
    this.missedPolls = new Map();
  }

  async withParentLock(parentKey, fn) {
    const prev = this.parentLocks.get(parentKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    const tail = run.then(() => {}, () => {});
    this.parentLocks.set(parentKey, tail);
    try {
      return await run;
    } finally {
      if (this.parentLocks.get(parentKey) === tail) this.parentLocks.delete(parentKey);
    }
  }

  readMap() {
    const saved = this.router.store?.get?.('btwBranches');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      return new Map(Object.entries(saved));
    }
    return new Map(this.memMap);
  }

  writeMap(map) {
    this.memMap = new Map(map);
    this.router.store?.set?.('btwBranches', Object.fromEntries(map.entries()));
  }

  // Returns live mappings and prunes any branch sessions that are no longer alive in tmux.
  liveState() {
    const map = this.readMap();
    const sessions = this.router.registry.sessions;
    const byParent = new Map();
    const byBranch = new Map();
    if (sessions.size === 0) {
      return { byParent, byBranch };
    }
    const kept = new Map();
    let dirty = false;
    for (const [entryKey, rec] of map) {
      if (!rec?.branchKey) { dirty = true; continue; }
      const branch = sessions.get(rec.branchKey)
        || [...sessions.values()].find((s) => s.tmuxSession === rec.branchTmux);
      if (!branch) {
        // Keep brand-new entries for a brief 8s startup window while tmux polls,
        // and require at least 3 consecutive missed polls before pruning/deleting AGY branch DBs.
        if (Date.now() - Number(rec.createdAt || 0) <= 8000) {
          kept.set(entryKey, rec);
        } else {
          const misses = (this.missedPolls.get(entryKey) || 0) + 1;
          if (misses >= 3) {
            this.missedPolls.delete(entryKey);
            this.cleanupAgyBranchDb(rec);
            dirty = true;
          } else {
            this.missedPolls.set(entryKey, misses);
            kept.set(entryKey, rec);
          }
        }
        continue;
      }
      this.missedPolls.delete(entryKey);
      if (branch.key !== rec.branchKey) {
        rec.branchKey = branch.key;
        dirty = true;
      }
      const parentKey = rec.parentKey || (entryKey.startsWith('branch:') ? '' : entryKey);
      kept.set(entryKey, rec);
      if (parentKey && !entryKey.startsWith('branch:')) {
        byParent.set(parentKey, { ...rec, parentKey, branch });
      }
      byBranch.set(branch.key, { ...rec, parentKey });
    }
    if (dirty) {
      this.writeMap(kept);
    }
    return { byParent, byBranch };
  }

  renameSession(oldTmux, newTmux) {
    if (!oldTmux || !newTmux || oldTmux === newTmux) return false;
    const map = this.readMap();
    let dirty = false;
    for (const [k, rec] of map) {
      if (!rec) continue;
      let changed = false;
      const next = { ...rec };
      if (next.branchTmux === oldTmux) {
        next.branchTmux = newTmux;
        changed = true;
      }
      if (next.parentTmux === oldTmux) {
        next.parentTmux = newTmux;
        changed = true;
      }
      if (next.parentName === oldTmux) {
        next.parentName = newTmux;
        changed = true;
      }
      if (changed) {
        map.set(k, next);
        dirty = true;
      }
    }
    if (dirty) this.writeMap(map);
    return dirty;
  }

  getBranchForParent(parentKey) {
    return this.liveState().byParent.get(parentKey) || null;
  }

  async openOrFork(parent, { fresh = false, keepExisting = false, prompt = '', model = '', effort = '', cwd: customCwd = '', name: customName = '' } = {}) {
    if (!parent) throw new Error('session not found');
    return this.withParentLock(parent.key, async () => {
      const existing = this.getBranchForParent(parent.key);
      if (existing && !fresh) {
        return { branch: existing.branch, meta: existing, reused: true };
      }
      if (existing && fresh && !keepExisting) {
        await this.closeBranch(parent.key).catch(() => {});
      }
      const cwd = customCwd && fs.existsSync(customCwd)
        ? customCwd
        : (parent.cwd && fs.existsSync(parent.cwd) ? parent.cwd : (process.env.HOME || '/tmp'));
      const taken = new Set(this.router.registry.list().map((s) => s.tmuxSession));
      const cleanCustom = String(customName || '').trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 32);
      const branchTmux = cleanCustom && !taken.has(cleanCustom)
        ? cleanCustom
        : makeBranchTmuxName(cleanCustom || parent.tmuxSession || parent.name, taken);
      const baseTurnCount = this.getTurnCount(parent);
      const forkAnchor = this.getForkAnchor ? (this.getForkAnchor(parent) || {}) : {};
      const parentConvId = extractParentConvId(parent);
      const launch = await buildBranchLaunch(parent, this.cfg, { prompt, agyHome: this.agyHome, model, effort });
      let branch = null;
      try {
        await this.router.tmux.newSession({ name: branchTmux, cwd, command: launch.command });
        await this.router.registry.poll();
        branch = this.router.registry.list().find((s) => s.tmuxSession === branchTmux);
        if (!branch) throw new Error('BTW 分支会话创建后未出现在 tmux 中');
      } catch (err) {
        if (launch.forked && parent.kind === 'agy' && launch.branchConvId) {
          this.cleanupAgyBranchDb({
            forked: true,
            agent: parent.kind,
            branchConvId: launch.branchConvId,
            parentConvId,
          });
        }
        throw err;
      }
      this.router.registry.setLaunchPolicy?.(branch, { agent: parent.kind, yolo: true });
      const rec = {
        branchKey: branch.key,
        branchTmux,
        parentKey: parent.key,
        parentTmux: parent.tmuxSession || '',
        parentName: parent.name,
        parentConvId,
        agent: parent.kind,
        forked: launch.forked,
        branchConvId: launch.branchConvId || '',
        baseTurnCount: launch.copiesOldTranscript ? baseTurnCount : 0,
        baseEventId: launch.copiesOldTranscript ? (forkAnchor.eventId || '') : '',
        baseByteOffset: launch.copiesOldTranscript && Number.isFinite(forkAnchor.byteOffset) ? forkAnchor.byteOffset : null,
        baseAbsTurnCount: launch.copiesOldTranscript && Number.isFinite(forkAnchor.absTurnCount) ? forkAnchor.absTurnCount : null,
        createdAt: Date.now(),
      };
      const map = this.readMap();
      const prev = map.get(parent.key);
      if (keepExisting && prev?.branchKey) {
        map.set(`branch:${prev.branchKey}`, prev);
      }
      map.set(parent.key, rec);
      this.missedPolls.delete(parent.key);
      this.writeMap(map);
      log('info', 'btw.branch_created', { parent: parent.name, branch: branchTmux, agent: parent.kind, forked: launch.forked });
      return { branch, meta: rec, reused: false, sentPrompt: Boolean(String(prompt || '').trim()) };
    });
  }

  cleanupAgyBranchDb(rec) {
    if (rec?.forked && rec.agent === 'agy' && rec.branchConvId
      && STRICT_UUID_RE.test(rec.branchConvId) && rec.branchConvId !== rec.parentConvId) {
      const base = path.join(this.agyHome, 'conversations', `${rec.branchConvId}.db`);
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(`${base}${suffix}`); } catch {}
      }
    }
  }

  cleanupKilledBranch(branchKey) {
    if (!branchKey) return;
    const map = this.readMap();
    let changed = false;
    for (const [k, rec] of map) {
      if (rec?.branchKey === branchKey) {
        this.cleanupAgyBranchDb(rec);
        this.missedPolls.delete(k);
        map.delete(k);
        changed = true;
      }
    }
    if (changed) this.writeMap(map);
  }

  unlinkParent(parentKey) {
    if (!parentKey) return;
    const map = this.readMap();
    let changed = false;
    const rec = map.get(parentKey);
    if (rec) {
      map.delete(parentKey);
      if (rec.branchKey) map.set(`branch:${rec.branchKey}`, { ...rec, parentKey: '' });
      changed = true;
    }
    for (const [k, v] of [...map.entries()]) {
      if (k.startsWith('branch:') && v?.parentKey === parentKey) {
        map.set(k, { ...v, parentKey: '' });
        changed = true;
      }
    }
    if (changed) this.writeMap(map);
  }

  async promoteBranch(key) {
    const live = this.liveState();
    const asBranch = live.byBranch.get(key) || null;
    const asParent = !asBranch ? (live.byParent.get(key) || null) : null;
    if (!asBranch && !asParent) throw new Error('当前会话没有活跃的 BTW 分支');
    const rec = asBranch || asParent;
    const branchKey = rec.branchKey || key;
    const parentKey = rec.parentKey || (asParent ? key : '');
    const branch = asParent?.branch || this.router.registry.sessions.get(branchKey) || null;
    const map = this.readMap();
    if (parentKey && map.get(parentKey)?.branchKey === branchKey) {
      map.delete(parentKey);
      this.missedPolls.delete(parentKey);
    }
    map.delete(`branch:${branchKey}`);
    this.missedPolls.delete(`branch:${branchKey}`);
    this.writeMap(map);
    log('info', 'btw.branch_promoted', { parent: rec.parentName || '', branch: rec.branchTmux || branch?.name || '' });
    return { branch, meta: rec };
  }

  async closeBranch(parentKey) {
    const existing = this.getBranchForParent(parentKey);
    const map = this.readMap();
    map.delete(parentKey);
    this.missedPolls.delete(parentKey);
    if (existing?.branchKey) {
      map.delete(`branch:${existing.branchKey}`);
      this.missedPolls.delete(`branch:${existing.branchKey}`);
    }
    this.writeMap(map);
    if (!existing?.branch) return { closed: false };
    try {
      await this.router.tmux.killSession(existing.branch.tmuxSession, { key: existing.branch.key });
      await this.router.registry.poll().catch(() => {});
    } catch (err) {
      log('warn', 'btw.branch_close', { branch: existing.branch.name, message: err.message });
    }
    this.cleanupAgyBranchDb(existing);
    return { closed: true, branchName: existing.branch.name };
  }
}
