import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, log } from '../util.mjs';
import { ensureSafeUserDir } from './files.mjs';

const VALID_COLORS = new Set(['cyan', 'amber', 'green', 'violet', 'rose', 'slate']);
const MAX_CONTEXT_BYTES = 256 * 1024;
const DETACHED_MARK = '__none__';

export class ProjectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DURABLE_SESSION_KEY_RE = /^session:[0-9a-f-]{36}$/i;

// Persistent session key for project assignments: never rely on volatile tmux paneId (`%1`)!
export function sessionProjectIdentity(session) {
  if (!session) return '';
  const key = String(session.key || '').trim();
  if (DURABLE_SESSION_KEY_RE.test(key)) return key;
  return String(session.hubLogicalId || session.logicalId || session.tmuxSession || session.name || key || '').trim();
}

function normAbsPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const expanded = expandHome(s);
  if (!path.isAbsolute(expanded)) return '';
  try {
    return fs.realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

function isSameOrInside(childPath, rootPath) {
  if (!childPath || !rootPath) return false;
  if (childPath === rootPath) return true;
  const rel = path.relative(rootPath, childPath);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

// Broad directories like $HOME (/home/ubuntu) or filesystem root (/) must NEVER auto-absorb child sessions by prefix!
export function isBroadProjectRoot(rawPath) {
  const norm = normAbsPath(rawPath);
  if (!norm) return false;
  const home = normAbsPath(os.homedir());
  const fsRoot = path.parse(norm).root;
  return norm === fsRoot || (home && norm === home);
}

const gitCommonRootCache = new Map();

// If `dir` is a linked git worktree, resolve its main repository root by reading `.git` ("gitdir: <repo>/.git/worktrees/<name>").
export function resolveGitCommonRoot(dir) {
  if (!dir) return '';
  if (gitCommonRootCache.has(dir)) return gitCommonRootCache.get(dir);
  let cur = dir;
  let found = '';
  for (let i = 0; i < 6; i++) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isFile()) {
        const txt = fs.readFileSync(dotGit, 'utf8');
        const m = txt.match(/^\s*gitdir:\s*(.+?)\s*$/m);
        if (m) {
          const gitDir = path.resolve(cur, m[1]);
          const wtMatch = gitDir.match(/^(.+?)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/);
          if (wtMatch) found = normAbsPath(wtMatch[1]);
        }
        break;
      }
      if (st.isDirectory()) {
        found = normAbsPath(cur);
        break;
      }
    } catch {
      // walk up
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (found) {
    if (gitCommonRootCache.size >= 200) gitCommonRootCache.delete(gitCommonRootCache.keys().next().value);
    gitCommonRootCache.set(dir, found);
  }
  return found;
}

function runGit(args, cwd, timeout = 2500) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve(String(stdout || ''));
    });
  });
}

// Fast, bounded git repository snapshot for Project Hub (branch, dirty count, active worktrees).
export async function readProjectGitInfo(rootCwd) {
  const dir = normAbsPath(rootCwd);
  if (!dir || !fs.existsSync(dir)) return { isGit: false, branch: '', dirty: 0, worktrees: [] };
  try {
    const top = (await runGit(['rev-parse', '--show-toplevel'], dir, 1500)).trim();
    if (!top) return { isGit: false, branch: '', dirty: 0, worktrees: [] };
    const [branchRaw, statusRaw, wtRaw] = await Promise.all([
      runGit(['rev-parse', '--abbrev-ref', 'HEAD'], dir, 1500).catch(() => ''),
      runGit(['status', '--porcelain'], dir, 1500).catch(() => ''),
      runGit(['worktree', 'list', '--porcelain'], dir, 1500).catch(() => ''),
    ]);
    const branch = branchRaw.trim();
    const dirty = statusRaw ? statusRaw.split('\n').filter((l) => l.trim()).length : 0;
    const worktrees = [];
    let cur = null;
    for (const line of wtRaw.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (cur) worktrees.push(cur);
        cur = { path: line.slice(9).trim(), branch: '', head: '' };
      } else if (cur && line.startsWith('HEAD ')) {
        cur.head = line.slice(5).trim().slice(0, 8);
      } else if (cur && line.startsWith('branch ')) {
        cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      } else if (cur && line.trim() === 'detached') {
        cur.branch = 'detached';
      }
    }
    if (cur) worktrees.push(cur);
    return { isGit: true, topLevel: top, branch, dirty, worktrees };
  } catch {
    return { isGit: false, branch: '', dirty: 0, worktrees: [] };
  }
}

const SUB_GIT_REPO_SKIP = new Set(['node_modules', 'venv', '.venv', 'runs', 'outputs', 'data', 'logs', 'cache', 'packs']);

function listDirectSubGitRepos(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const repos = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (SUB_GIT_REPO_SKIP.has(entry.name)) continue;
    const child = path.join(dir, entry.name);
    try {
      fs.lstatSync(path.join(child, '.git'));
      repos.push({ name: entry.name, path: child });
    } catch {
      // Not a git repository.
    }
  }
  return repos.sort((a, b) => a.name.localeCompare(b.name));
}

async function resolveWorktreeTop(dir, git, revParseTimeout = 2500) {
  try {
    const top = String(await git(['rev-parse', '--show-toplevel'], dir, revParseTimeout) || '').trim();
    if (top) return top;
  } catch {
    // Parent directory may be a workspace shell; inspect direct child repositories below.
  }
  const subRepos = listDirectSubGitRepos(dir);
  if (subRepos.length === 1) {
    try {
      const top = String(await git(['rev-parse', '--show-toplevel'], subRepos[0].path, revParseTimeout) || '').trim();
      if (top) return top;
    } catch {
      // Fall through to the standard not-a-git-repo error.
    }
  } else if (subRepos.length > 1) {
    throw new ProjectError(
      400,
      `当前 Project 目录不是 Git 仓库，但发现 ${subRepos.length} 个子 Git 仓库：${subRepos.map((r) => r.name).join('、')}。请通过 --cwd 指定具体子仓库路径后重试。`,
    );
  }
  throw new ProjectError(400, '当前 Project 目录不是 Git 仓库，无法创建独立 Worktree。');
}

function worktreeUniqueSuffix() {
  const rand = randomUUID().replace(/-/g, '').slice(0, 4);
  return `${Date.now().toString(36)}-${rand}`;
}

function parseWorktreePaths(raw) {
  const paths = new Set();
  for (const line of String(raw || '').split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const p = line.slice('worktree '.length).trim();
    if (!p) continue;
    paths.add(p);
    try {
      paths.add(fs.realpathSync(p));
    } catch {
      // Path may already be gone (stale metadata).
    }
  }
  return paths;
}

// Create an isolated git worktree sibling to the repository for parallel multi-session editing.
export async function createProjectWorktree(rootCwd, rawSlug = '', opts = {}) {
  const git = typeof opts?.runGit === 'function' ? opts.runGit : runGit;
  const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 45000;
  const dir = normAbsPath(rootCwd);
  if (!dir || !fs.existsSync(dir)) throw new ProjectError(400, 'Project 目录不存在，无法创建 Git Worktree。');
  const top = await resolveWorktreeTop(dir, git, 2500);
  const repoName = path.basename(top).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo';
  const cleanSlug = String(rawSlug || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || `wt-${Date.now().toString(36).slice(-5)}`;
  const wtRoot = path.join(path.dirname(top), '.fmux-worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });

  let wtPath = path.join(wtRoot, `${repoName}-${cleanSlug}`);
  let branch = `fmux/${cleanSlug}`;
  for (let i = 2; fs.existsSync(wtPath); i++) {
    wtPath = path.join(wtRoot, `${repoName}-${cleanSlug}-${i}`);
    branch = `fmux/${cleanSlug}-${i}`;
  }
  const existedBefore = fs.existsSync(wtPath);

  const pruneWorktrees = async () => {
    try {
      await git(['worktree', 'prune'], top, timeoutMs);
    } catch {
      // Best-effort cleanup of stale worktree metadata.
    }
  };
  const isRegisteredWorktree = async (candidate) => {
    try {
      const raw = await git(['worktree', 'list', '--porcelain'], top, timeoutMs);
      const listed = parseWorktreePaths(raw);
      let resolved = path.resolve(candidate);
      try {
        resolved = fs.realpathSync(candidate);
      } catch {
        // Fall back to resolved path.
      }
      return listed.has(candidate) || listed.has(resolved);
    } catch {
      // If we cannot inspect the registry, do not risk deleting a live worktree.
      return true;
    }
  };
  const cleanupPartial = async (candidate) => {
    if (!fs.existsSync(candidate)) return;
    if (await isRegisteredWorktree(candidate)) return;
    try {
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {
      // Retry below will still pick a fresh path.
    }
  };
  const nextUniqueTarget = () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const suffix = worktreeUniqueSuffix();
      const nextPath = path.join(wtRoot, `${repoName}-${cleanSlug}-${suffix}`);
      if (!fs.existsSync(nextPath)) return { path: nextPath, branch: `fmux/${cleanSlug}-${suffix}` };
    }
    const suffix = `${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    return { path: path.join(wtRoot, `${repoName}-${cleanSlug}-${suffix}`), branch: `fmux/${cleanSlug}-${suffix}` };
  };

  try {
    await git(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], top, timeoutMs);
    return { path: wtPath, branch, worktreeRepoRoot: top, worktreeBaseDir: wtRoot };
  } catch {
    await pruneWorktrees();
    if (!existedBefore) await cleanupPartial(wtPath);

    // Retry once with a unique timestamp+random branch/path instead of falling back to detached HEAD.
    const retry = nextUniqueTarget();
    wtPath = retry.path;
    branch = retry.branch;
    try {
      await git(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], top, timeoutMs);
      return { path: wtPath, branch, worktreeRepoRoot: top, worktreeBaseDir: wtRoot };
    } catch {
      await pruneWorktrees();
      await cleanupPartial(wtPath);
      // Only if creating a new branch still fails, fall back to detached HEAD on a fresh clean path.
      const detached = nextUniqueTarget();
      wtPath = detached.path;
      try {
        await git(['worktree', 'add', '--detach', wtPath, 'HEAD'], top, timeoutMs);
        return { path: wtPath, branch: 'detached', worktreeRepoRoot: top, worktreeBaseDir: wtRoot };
      } catch (err2) {
        throw new ProjectError(500, `创建 Git Worktree 失败：${err2.stderr || err2.message || err2}`);
      }
    }
  }
}

export async function isWorktreeCleanAndMerged(rootCwd, wtPath, { worktreeBaseDir, expectedBranch = '', gitRunner } = {}) {
  const git = typeof gitRunner === 'function' ? gitRunner : runGit;
  const rootDir = normAbsPath(rootCwd);
  const wtDir = normAbsPath(wtPath);
  const baseDir = normAbsPath(worktreeBaseDir || path.join(os.homedir(), '.fmux-worktrees'));
  if (!rootDir || !wtDir || !fs.existsSync(wtDir)) {
    return { safe: false, reason: 'missing' };
  }
  if (wtDir === rootDir) {
    return { safe: false, reason: 'same_as_root' };
  }
  if (!baseDir || !isSameOrInside(wtDir, baseDir) || wtDir === baseDir) {
    return { safe: false, reason: 'outside_worktree_base' };
  }
  try {
    const wtCommon = normAbsPath(resolveGitCommonRoot(wtDir));
    const rootTop = normAbsPath(await resolveWorktreeTop(rootDir, git, 5000));
    if (!wtCommon || !rootTop || wtCommon !== rootTop) {
      return { safe: false, reason: 'wrong_repo' };
    }
  } catch (err) {
    return { safe: false, reason: 'wrong_repo', message: err?.message || String(err) };
  }
  let actualBranch = '';
  try {
    actualBranch = (await git(['-C', wtDir, 'symbolic-ref', '--short', 'HEAD'], wtDir, 5000)).trim();
  } catch {
    // Detached HEAD has no symbolic branch ref.
    actualBranch = '';
  }
  const expBranch = String(expectedBranch || '').trim();
  if (expBranch && expBranch !== 'detached') {
    if (actualBranch !== expBranch) {
      return { safe: false, reason: 'branch_mismatch', actualBranch, expectedBranch: expBranch };
    }
    try {
      await git(['-C', rootDir, 'merge-base', '--is-ancestor', `refs/heads/${expBranch}`, 'HEAD'], rootDir, 5000);
    } catch {
      return { safe: false, reason: 'unmerged', actualBranch, expectedBranch: expBranch };
    }
  }
  try {
    const statusOut = await git(['-C', wtDir, 'status', '--porcelain'], wtDir, 5000);
    if (statusOut.trim().length > 0) {
      return { safe: false, reason: 'dirty' };
    }
  } catch (err) {
    return { safe: false, reason: 'status_failed', message: err?.message || String(err) };
  }
  let wtHead = '';
  try {
    wtHead = (await git(['-C', wtDir, 'rev-parse', 'HEAD'], wtDir, 5000)).trim();
    if (!wtHead) return { safe: false, reason: 'unmerged' };
  } catch (err) {
    return { safe: false, reason: 'rev_parse_failed', message: err?.message || String(err) };
  }
  try {
    await git(['-C', rootDir, 'merge-base', '--is-ancestor', wtHead, 'HEAD'], rootDir, 5000);
  } catch {
    return { safe: false, reason: 'unmerged' };
  }
  return { safe: true, actualBranch, wtHead };
}

export async function removeCleanMergedWorktree(rootCwd, wtPath, branch = '', { worktreeBaseDir, gitRunner } = {}) {
  const git = typeof gitRunner === 'function' ? gitRunner : runGit;
  const rootDir = normAbsPath(rootCwd);
  const wtDir = normAbsPath(wtPath);
  const check = await isWorktreeCleanAndMerged(rootDir, wtDir, { worktreeBaseDir, expectedBranch: branch, gitRunner: git });
  if (!check?.safe) {
    return { removed: false, reason: check?.reason || 'unsafe' };
  }
  let top = '';
  try {
    top = normAbsPath(await resolveWorktreeTop(rootDir, git, 5000));
    if (!top) return { removed: false, reason: 'wrong_repo' };
    await git(['worktree', 'remove', wtDir], top, 5000);
  } catch {
    return { removed: false, reason: 'remove_failed' };
  }
  if (fs.existsSync(wtDir)) {
    return { removed: false, reason: 'remove_failed' };
  }
  let branchDeleted = false;
  const cleanBranch = String(branch || '').trim();
  if (cleanBranch && cleanBranch !== 'detached' && cleanBranch.startsWith('fmux/') && cleanBranch === check.actualBranch) {
    try {
      await git(['-C', rootDir, 'merge-base', '--is-ancestor', `refs/heads/${cleanBranch}`, 'HEAD'], rootDir, 5000);
      await git(['branch', '-d', cleanBranch], top, 3000);
      branchDeleted = true;
    } catch {
      branchDeleted = false;
    }
  }
  return { removed: true, branchDeleted };
}

export async function removeProjectWorktree(rootCwd, wtPath, branch = '') {
  const dir = normAbsPath(rootCwd);
  if (!dir || !wtPath) return false;
  try {
    const top = await resolveWorktreeTop(dir, runGit, 2000);
    if (!top) return false;
    await runGit(['worktree', 'remove', '--force', wtPath], top, 5000).catch(() => {});
    if (branch && branch !== 'detached' && branch.startsWith('fmux/')) {
      await runGit(['branch', '-D', branch], top, 3000).catch(() => {});
    }
    return !fs.existsSync(wtPath);
  } catch {
    return false;
  }
}

const INJECT_MAX_CHARS = 6000;
const INJECT_HEAD_CHARS = 2400;
const INJECT_TAIL_CHARS = 3400;
const CONTEXT_WARN_BYTES = 8 * 1024;
const MAX_HANDOFF_MILESTONES = 5;
const HANDOFF_MILESTONE_RE = /^### \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] Handoff:/;

export function sliceProjectContextForInject(rawText, { maxChars = INJECT_MAX_CHARS, headChars = INJECT_HEAD_CHARS, tailChars = INJECT_TAIL_CHARS } = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  let out = trimmed;
  if (trimmed.length > maxChars) {
    let head = trimmed.slice(0, headChars);
    const lastNl = head.lastIndexOf('\n');
    if (lastNl > Math.floor(headChars * 0.6)) head = head.slice(0, lastNl);

    let tail = trimmed.slice(-tailChars);
    const firstNl = tail.indexOf('\n');
    if (firstNl >= 0 && firstNl < Math.floor(tailChars * 0.25)) tail = tail.slice(firstNl + 1);

    out = `${head.trimEnd()}\n\n…（中间较早内容已省略，完整版见 .fmux/PROJECT.md）…\n\n${tail.trimStart()}`;
  }
  const bytes = Buffer.byteLength(trimmed, 'utf8');
  if (bytes > CONTEXT_WARN_BYTES) {
    out += `\n\n> 提示：PROJECT.md 当前约 ${(bytes / 1024).toFixed(1)}KB（建议控制在 8KB 以内），请 Lead 适时原地刷新「当前阶段」并压缩早期记录。`;
  }
  return out;
}

export function pruneHandoffMilestones(content, maxKeep = MAX_HANDOFF_MILESTONES) {
  const text = String(content || '');
  if (!text || !Number.isFinite(maxKeep) || maxKeep < 1) return text;
  const lines = text.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (HANDOFF_MILESTONE_RE.test(lines[i])) {
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^#{1,3}\s/.test(lines[j])) {
          end = j;
          break;
        }
      }
      blocks.push({ start: i, end });
    }
  }
  if (blocks.length <= maxKeep) return text;
  const toRemove = blocks.slice(0, blocks.length - maxKeep);
  const removeRanges = toRemove.map((b) => [b.start, b.end]);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (removeRanges.some(([s, e]) => i >= s && i < e)) continue;
    kept.push(lines[i]);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function buildProjectInjectPrompt({ project, contextText = '', userPrompt = '', siblings = [] }) {
  const sections = [];
  if (project) {
    const header = [`# Project: ${project.name}`];
    if (project.rootCwd) header.push(`- Root: \`${project.rootCwd}\``);
    if (project.description) header.push(`- Goal: ${project.description}`);
    header.push(`- **严格项目隔离**：本会话仅限当前项目「${project.name}」（\`${project.rootCwd || '-'}\`），严禁读取、引用、修改或通过 \`fmuxctl\` 操作其他项目的代码、报告、会话、任务板或实验数据。`);
    if (project.instructions?.trim()) header.push(`\n## Project Instructions\n${project.instructions.trim()}`);
    sections.push(header.join('\n'));
  }
  const slicedCtx = sliceProjectContextForInject(contextText);
  if (slicedCtx) {
    sections.push(`## Shared Project Memory (PROJECT.md)\n${slicedCtx}`);
  }
  const activeSibs = (siblings || []).filter((s) => s && !s.hidden && !s.isBtwBranch).slice(0, 6);
  if (activeSibs.length) {
    const lines = activeSibs.map((s) => `- ${s.name} [${s.status}]${s.title ? `: ${s.title}` : ''}${s.note ? ` (${s.note})` : ''}`);
    sections.push(`## Active Sibling Sessions in This Project\n${lines.join('\n')}`);
  }
  const lead = String(userPrompt || '').trim();
  if (!sections.length) return lead;
  const ctxBlock = `<PROJECT_CONTEXT>\n${sections.join('\n\n')}\n</PROJECT_CONTEXT>`;
  return lead ? `${ctxBlock}\n\n${lead}` : `${ctxBlock}\n\n已进入项目 ${project?.name || ''}，请先了解以上共享上下文并待命。`;
}

export function createProjectStore(stateDir) {
  const file = stateDir && stateDir !== '/nonexistent' ? path.join(stateDir, 'projects.json') : '';
  const fallbackCtxDir = stateDir && stateDir !== '/nonexistent' ? path.join(stateDir, 'projects') : '';
  let state = { projects: [], assignments: {}, superadminSessions: [] };
  let readFailed = false;

  const normalizeSuperadminList = (raw) => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      const id = String(item ?? '').trim();
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  };

  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(saved?.projects) || !saved.assignments || typeof saved.assignments !== 'object' || Array.isArray(saved.assignments)) {
        throw new Error('invalid projects store');
      }
      state = { ...saved, superadminSessions: normalizeSuperadminList(saved.superadminSessions) };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        readFailed = true;
        log('warn', 'web.projects.read', { message: err.message });
      }
    }
  }

  function save(next) {
    if (readFailed) throw new ProjectError(503, '无法读取项目配置，暂时无法保存。');
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    state = next;
  }

  function requireProject(id) {
    const found = state.projects.find((p) => p.id === id);
    if (!found) throw new ProjectError(404, '找不到该项目。');
    return found;
  }

  function validateName(raw, ignoreId = '') {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new ProjectError(400, '项目名称须为 1 到 48 个字符。');
    }
    if (state.projects.some((p) => p.id !== ignoreId && p.name.toLowerCase() === name.toLowerCase())) {
      throw new ProjectError(409, '已有同名项目。');
    }
    return name;
  }

  function validateRootCwd(raw, { createIfMissing = false } = {}) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return '';
    const expanded = expandHome(trimmed);
    if (!path.isAbsolute(expanded) || expanded.includes('\0')) {
      throw new ProjectError(400, '项目路径必须是有效的绝对路径或 ~ 开头路径。');
    }
    try {
      const st = fs.statSync(expanded);
      if (!st.isDirectory()) throw new ProjectError(400, `项目路径不是文件夹：${trimmed}`);
      const resolved = fs.realpathSync(expanded);
      if (isBroadProjectRoot(resolved)) {
        throw new ProjectError(400, `项目根目录不能设为 HOME 主目录或系统根目录（${resolved}），请指定具体项目目录以避免跨项目上下文污染。`);
      }
      return resolved;
    } catch (err) {
      if (err instanceof ProjectError) throw err;
      if (createIfMissing) {
        try {
          const created = ensureSafeUserDir(expanded);
          if (isBroadProjectRoot(created)) {
            throw new ProjectError(400, `项目根目录不能设为 HOME 主目录或系统根目录（${created}），请指定具体项目目录以避免跨项目上下文污染。`);
          }
          return created;
        } catch (createErr) {
          if (createErr instanceof ProjectError) throw createErr;
        }
      }
      throw new ProjectError(400, `项目目录不存在：${trimmed}`);
    }
  }

  function validateColor(raw) {
    const c = String(raw || 'cyan').trim().toLowerCase();
    return VALID_COLORS.has(c) ? c : 'cyan';
  }

  function contextPathFor(project) {
    if (!project) return '';
    if (project.rootCwd && fs.existsSync(project.rootCwd)) {
      return path.join(project.rootCwd, '.fmux', 'PROJECT.md');
    }
    if (fallbackCtxDir) {
      return path.join(fallbackCtxDir, `${project.id}.md`);
    }
    return '';
  }

  function readContext(id) {
    const project = requireProject(id);
    const ctxPath = contextPathFor(project);
    let content = '';
    let updatedAt = 0;
    if (ctxPath && fs.existsSync(ctxPath)) {
      try {
        const st = fs.statSync(ctxPath);
        updatedAt = Math.round(st.mtimeMs);
        content = fs.readFileSync(ctxPath, 'utf8');
      } catch (err) {
        log('warn', 'web.projects.read_context', { project: project.name, message: err.message });
      }
    }
    return { path: ctxPath, content, updatedAt };
  }

  function writeContext(id, rawContent) {
    const project = requireProject(id);
    const content = typeof rawContent === 'string' ? rawContent : '';
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTEXT_BYTES) {
      throw new ProjectError(400, 'PROJECT.md 内容超过 256KB 上限。');
    }
    const ctxPath = contextPathFor(project);
    if (ctxPath) {
      fs.mkdirSync(path.dirname(ctxPath), { recursive: true, mode: 0o755 });
      const tmp = `${ctxPath}.tmp`;
      fs.writeFileSync(tmp, content, { mode: 0o644 });
      fs.renameSync(tmp, ctxPath);
    }
    const now = Date.now();
    save({
      ...state,
      projects: state.projects.map((p) => (p.id === id ? { ...p, updatedAt: now } : p)),
    });
    return { path: ctxPath, content, updatedAt: now };
  }

  function appendMilestone(id, entryMarkdown, { maxHandoffMilestones = MAX_HANDOFF_MILESTONES } = {}) {
    const block = String(entryMarkdown || '').trim();
    if (!block) return null;
    const project = requireProject(id);
    const cur = readContext(id);
    const base = cur.content.trim()
      ? cur.content.trimEnd()
      : `# ${project.name}\n${project.description ? `\n> ${project.description}\n` : ''}\n## Shared Context & Milestones`;
    const combined = `${base}\n\n${block}\n`;
    const next = pruneHandoffMilestones(combined, maxHandoffMilestones);
    return writeContext(id, next);
  }

  // Resolve a session's project: explicit assignment wins; otherwise deepest rootCwd / git-worktree match.
  function resolveForSession(session) {
    if (!session || !state.projects.length) return { projectId: null, auto: false };
    const id = sessionProjectIdentity(session);
    const assigned = id ? state.assignments[id] : undefined;
    if (assigned === DETACHED_MARK) return { projectId: null, auto: false };
    if (assigned && state.projects.some((p) => p.id === assigned)) {
      return { projectId: assigned, auto: false };
    }
    const cwd = normAbsPath(session.cwd);
    if (!cwd) return { projectId: null, auto: false };
    const gitCommon = resolveGitCommonRoot(cwd);

    let best = null;
    let bestLen = -1;
    for (const p of state.projects) {
      const root = normAbsPath(p.rootCwd);
      if (!root || isBroadProjectRoot(root)) continue;
      if (isSameOrInside(cwd, root) && root.length > bestLen) {
        best = p;
        bestLen = root.length;
      } else if (gitCommon && isSameOrInside(gitCommon, root) && root.length > bestLen) {
        best = p;
        bestLen = root.length;
      }
    }
    return best ? { projectId: best.id, auto: true } : { projectId: null, auto: false };
  }

  function assign(session, projectId) {
    const id = typeof session === 'string' ? session.trim() : sessionProjectIdentity(session);
    if (!id) throw new ProjectError(400, '无效的会话标识。');
    if (projectId !== null && projectId !== '' && projectId !== DETACHED_MARK) {
      requireProject(projectId);
    }
    const assignments = { ...state.assignments };
    if (projectId === null || projectId === '') {
      // If the session would otherwise auto-match by cwd, store DETACHED_MARK so "移出项目" sticks!
      const autoWouldMatch = typeof session === 'object' && session
        ? (() => {
          const prev = assignments[id];
          delete assignments[id];
          const prevState = state.assignments;
          state.assignments = assignments;
          const res = resolveForSession(session);
          state.assignments = prevState;
          if (prev !== undefined) assignments[id] = prev;
          return Boolean(res.projectId);
        })()
        : false;
      if (autoWouldMatch) assignments[id] = DETACHED_MARK;
      else delete assignments[id];
    } else {
      assignments[id] = projectId;
    }
    save({ ...state, assignments });
    return assignments[id] === DETACHED_MARK ? null : (assignments[id] || null);
  }

  // Super-admin identity MUST be the registry-resolved canonical key (`session.key`),
  // never a mutable display/tmuxSession name. If `hubLogicalId` is present and conflicts
  // with `session.key` (e.g. a hijacked tmux option), refuse to grant super-admin.
  function superadminIdentity(sessionOrId) {
    if (typeof sessionOrId === 'string') return sessionOrId.trim();
    if (!sessionOrId || typeof sessionOrId !== 'object') return '';
    const displayNames = new Set(
      [sessionOrId.name, sessionOrId.tmuxSession]
        .map((item) => String(item ?? '').trim())
        .filter(Boolean),
    );
    const key = String(sessionOrId.key ?? '').trim();
    const hubId = String(sessionOrId.hubLogicalId ?? '').trim();
    const logicalId = String(sessionOrId.logicalId ?? '').trim();
    const isLogical = (v) => /^session:[0-9a-f-]+$/i.test(v);
    if (isLogical(key) && isLogical(hubId) && hubId !== key) return '';
    for (const id of [isLogical(key) ? key : '', hubId, logicalId, key]) {
      if (!id || displayNames.has(id)) continue;
      return id;
    }
    return '';
  }

  function listSuperadmins() {
    return normalizeSuperadminList(state.superadminSessions);
  }

  function isSuperadmin(sessionOrId) {
    const id = superadminIdentity(sessionOrId);
    if (!id) return false;
    const list = listSuperadmins();
    return list.includes(id);
  }

  function setSuperadmin(sessionOrId, enabled) {
    const on = Boolean(enabled);
    const primaryId = superadminIdentity(sessionOrId);
    if (!primaryId) throw new ProjectError(400, '无效的会话标识。');
    let next = listSuperadmins();
    if (on) {
      if (!next.includes(primaryId)) next.push(primaryId);
    } else {
      next = next.filter((id) => id !== primaryId);
    }
    next = normalizeSuperadminList(next);
    save({ ...state, superadminSessions: next });
    return { ok: true, id: primaryId, enabled: on, superadminSessions: [...next] };
  }

  function renameSession(oldIdentity, newIdentity) {
    const oldId = String(oldIdentity || '').trim();
    const newId = String(newIdentity || '').trim();
    if (!oldId || !newId || oldId === newId) return;
    if (!Object.hasOwn(state.assignments, oldId)) return;
    const assignments = { ...state.assignments };
    assignments[newId] = assignments[oldId];
    delete assignments[oldId];
    save({ ...state, assignments });
  }

  return {
    snapshot() {
      return {
        projects: state.projects.map((p) => {
          const ctxPath = contextPathFor(p);
          return {
            ...p,
            contextPath: ctxPath,
            hasContextFile: Boolean(ctxPath && fs.existsSync(ctxPath)),
          };
        }),
        assignments: { ...state.assignments },
      };
    },
    get(id) {
      return state.projects.find((p) => p.id === id) || null;
    },
    add({ name, rootCwd = '', description = '', color = 'cyan', instructions = '', createDir } = {}) {
      const now = Date.now();
      const project = {
        id: randomUUID(),
        name: validateName(name),
        rootCwd: validateRootCwd(rootCwd, { createIfMissing: createDir !== false }),
        description: String(description || '').trim().slice(0, 200),
        color: validateColor(color),
        instructions: String(instructions || '').trim().slice(0, 8000),
        createdAt: now,
        updatedAt: now,
      };
      save({ ...state, projects: [...state.projects, project] });
      return project;
    },
    update(id, patch = {}) {
      const cur = requireProject(id);
      const next = {
        ...cur,
        name: patch.name !== undefined ? validateName(patch.name, id) : cur.name,
        rootCwd: patch.rootCwd !== undefined ? validateRootCwd(patch.rootCwd) : cur.rootCwd,
        description: patch.description !== undefined ? String(patch.description || '').trim().slice(0, 200) : cur.description,
        color: patch.color !== undefined ? validateColor(patch.color) : cur.color,
        instructions: patch.instructions !== undefined ? String(patch.instructions || '').trim().slice(0, 8000) : cur.instructions,
        updatedAt: Date.now(),
      };
      save({
        ...state,
        projects: state.projects.map((p) => (p.id === id ? next : p)),
      });
      return next;
    },
    remove(id) {
      requireProject(id);
      const assignments = Object.fromEntries(
        Object.entries(state.assignments).filter(([, pid]) => pid !== id),
      );
      save({
        ...state,
        projects: state.projects.filter((p) => p.id !== id),
        assignments,
      });
    },
    assign,
    renameSession,
    isSuperadmin,
    setSuperadmin,
    listSuperadmins,
    resolveForSession,
    readContext,
    writeContext,
    appendMilestone,
    contextPathFor,
  };
}
