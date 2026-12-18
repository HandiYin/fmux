import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../util.mjs';

const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_STALE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TASKS_PER_REFRESH = 5;
const DEFAULT_TIMEOUT_MS = 45 * 1000;
const MAX_OUTPUT_BYTES = 7800;

const TEAM_BOARD_CHAR_LIMIT = 6000;
const LEDGER_CHAR_LIMIT = 4000;
const GIT_LOG_CHAR_LIMIT = 3000;

const SYSTEM_PROMPT = `你是项目共享记忆（PROJECT.md）整理助手。请用简体中文、直白易懂的语言，把现有 PROJECT.md 与最新项目进展整合为一份更新后的项目共享记忆。
硬性要求：
1. 只输出 Markdown 正文，不要输出解释、前言、寒暄或包裹全文的代码围栏。
2. 必须包含以下五个二级标题，顺序固定：
   ## 项目简介
   ## 当前阶段与最新进展
   ## 关键文件与模块
   ## 硬性约束与避坑
   ## 待办 / 下一步
3. 禁止甩未解释的内部代号、代码变量名、自造词或比喻黑话；确需引用文件路径、命令名或专有名词时保留原名并简要说明用途。
4. 只写输入材料中有依据的事实，禁止编造数字、文件名、提交记录或结论；过时信息可合并更新但不要凭空扩展。
5. 全文严格控制在 7800 字节以内（UTF-8 编码，约 2600 个汉字），宁可精炼也不要超长，优先保留硬性约束、避坑与下一步。`;

function resolveBaseUrl(cfgBaseUrl = '') {
  return String(cfgBaseUrl || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').trim()
    || 'https://api.deepseek.com/v1';
}

// Same credential precedence as src/highlight.mjs: explicit config > DEEPSEEK_API_KEY > ~/.dsh/.credentials.yaml.
export function resolveDeepSeekConfig({ apiKey = '', baseUrl = '', home = os.homedir() } = {}) {
  let key = String(apiKey || '').trim();
  if (!key && process.env.DEEPSEEK_API_KEY) key = process.env.DEEPSEEK_API_KEY.trim();
  if (!key) {
    try {
      const raw = fs.readFileSync(path.join(home, '.dsh', '.credentials.yaml'), 'utf8');
      const m = raw.match(/^\s*DEEPSEEK_API_KEY:\s*['"]?([^'"\s#]+)['"]?/m);
      if (m?.[1]) key = m[1].trim();
    } catch {
      // no dsh credentials file
    }
  }
  return {
    apiKey: key,
    baseUrl: resolveBaseUrl(baseUrl),
  };
}

export function projectContextPaths(project) {
  const root = String(project?.rootCwd || '').trim();
  if (!root) {
    return { fmuxDir: '', projectMd: '', teamBoard: '', ledger: '', backup: '' };
  }
  const expanded = root === '~' ? os.homedir() : (root.startsWith('~/') || root.startsWith('~\\') ? path.join(os.homedir(), root.slice(2)) : root);
  const fmuxDir = path.join(expanded, '.fmux');
  return {
    fmuxDir,
    projectMd: path.join(fmuxDir, 'PROJECT.md'),
    teamBoard: path.join(fmuxDir, 'TEAM_BOARD.md'),
    ledger: path.join(fmuxDir, 'LEDGER.md'),
    backup: path.join(fmuxDir, 'PROJECT.md.bak'),
  };
}

function readTextIfExists(file) {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function tailChars(text, maxChars) {
  const s = String(text || '');
  if (!s) return '';
  const cps = Array.from(s);
  if (cps.length <= maxChars) return s;
  return cps.slice(cps.length - maxChars).join('');
}

function defaultExecGit(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 3000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '');
        reject(err);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

// Read-only inputs collected from the project's own directory (never touches other projects).
export async function collectProjectRefreshInputs(project, { execGit = null } = {}) {
  const paths = projectContextPaths(project);
  const existingContext = readTextIfExists(paths.projectMd);
  const teamBoard = tailChars(readTextIfExists(paths.teamBoard), TEAM_BOARD_CHAR_LIMIT);
  const ledger = tailChars(readTextIfExists(paths.ledger), LEDGER_CHAR_LIMIT);
  let gitLog = '';
  const root = String(project?.rootCwd || '').trim();
  if (root) {
    try {
      const runner = typeof execGit === 'function' ? execGit : defaultExecGit;
      const raw = await runner(root, ['log', '-n', '15', '--oneline']);
      gitLog = tailChars(String(raw || '').trim(), GIT_LOG_CHAR_LIMIT);
    } catch {
      // not a git repo / git unavailable / timeout: ignore
    }
  }
  return {
    existingContext,
    projectMd: existingContext,
    teamBoard,
    ledger,
    gitLog,
    paths,
  };
}

// Truncate text to <= maxBytes UTF-8 bytes on a safe character/paragraph boundary.
export function truncateToUtf8Bytes(text, maxBytes = MAX_OUTPUT_BYTES) {
  const input = String(text ?? '');
  const limit = Math.max(1, Math.floor(Number(maxBytes) || MAX_OUTPUT_BYTES));
  if (Buffer.byteLength(input, 'utf8') <= limit) return input;
  const buf = Buffer.from(input, 'utf8');
  let cut = limit;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1;
  let out = buf.subarray(0, cut).toString('utf8');
  const minKeep = Math.floor(limit * 0.6);
  // Prefer the last full paragraph / line boundary so the tail is not a half-sentence.
  const paraIdx = out.lastIndexOf('\n\n');
  if (paraIdx >= minKeep) {
    out = out.slice(0, paraIdx);
  } else {
    const lineIdx = out.lastIndexOf('\n');
    if (lineIdx >= minKeep) out = out.slice(0, lineIdx);
  }
  out = out.replace(/\s+$/, '');
  if (Buffer.byteLength(`${out}\n`, 'utf8') <= limit) return `${out}\n`;
  while (out && Buffer.byteLength(out, 'utf8') > limit) {
    out = out.slice(0, -1);
  }
  return out;
}

function stripOuterFence(text) {
  const s = String(text || '').trim();
  const m = s.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i);
  return m ? m[1].trim() : s;
}

const ERROR_OUTPUT_RE = /^(?:error|exception|traceback|internal server error|bad gateway|service unavailable|rate limit|invalid api|authentication|unauthorized|forbidden|failed\b)|^(?:抱歉|对不起|很抱歉|我无法|无法生成|无法完成|无法处理|请求失败|服务异常)/i;

function looksLikeErrorOutput(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  const head = s.slice(0, 400);
  if (/^\{\s*"(?:error|code|message)"\s*:/i.test(head) && /"error"\s*:/i.test(head)) return true;
  const firstLine = head.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return ERROR_OUTPUT_RE.test(firstLine);
}

function validateGeneratedContext(raw) {
  const cleaned = stripOuterFence(raw);
  if (!cleaned) throw new Error('DeepSeek 返回空内容');
  if (cleaned.length < 80) throw new Error('DeepSeek 返回内容过短（少于 80 字符）');
  if (looksLikeErrorOutput(cleaned)) throw new Error('DeepSeek 返回明显报错文本，已拒绝覆盖');
  return truncateToUtf8Bytes(cleaned, MAX_OUTPUT_BYTES);
}

function buildUserPrompt(project, inputs) {
  const parts = [];
  parts.push(`项目名称：${project?.name || '(未命名)'}`);
  if (project?.rootCwd) parts.push(`项目目录：${project.rootCwd}`);
  if (project?.description) parts.push(`项目描述：${project.description}`);
  if (project?.instructions) parts.push(`项目硬性指令：\n${String(project.instructions).slice(0, 2000)}`);
  parts.push(`\n=== 现有 PROJECT.md ===\n${inputs.existingContext || '(尚不存在)'}`);
  parts.push(`\n=== 最新 TEAM_BOARD.md（尾部摘录） ===\n${inputs.teamBoard || '(无)'}`);
  parts.push(`\n=== 最新 LEDGER.md（尾部摘录） ===\n${inputs.ledger || '(无)'}`);
  parts.push(`\n=== 最近 15 条 git 提交 ===\n${inputs.gitLog || '(无或非 git 仓库)'}`);
  parts.push('\n请基于以上材料输出整合后的完整 PROJECT.md 正文。');
  return parts.join('\n');
}

function summarizeRefreshResult(r) {
  if (!r) return { ok: false };
  return {
    ok: Boolean(r.ok),
    skipped: Boolean(r.skipped),
    reason: r.reason,
    bytes: r.bytes,
    updatedAt: r.updatedAt,
    error: r.error,
  };
}

export class ProjectContextRefresher {
  constructor({
    projectStore = null,
    fetchImpl = globalThis.fetch,
    apiKey = '',
    baseUrl = '',
    model = 'deepseek-flash',
    home = os.homedir(),
    cooldownMs = DEFAULT_COOLDOWN_MS,
    staleMs = DEFAULT_STALE_MS,
    tasksPerRefresh = DEFAULT_TASKS_PER_REFRESH,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_OUTPUT_BYTES,
    now = () => Date.now(),
    autoEnabled = true,
    execGit = null,
    onChange = null,
  } = {}) {
    this.projectStore = projectStore;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.model = String(model || 'deepseek-flash');
    this.home = home;
    this.cooldownMs = Math.max(0, Number.isFinite(Number(cooldownMs)) ? Number(cooldownMs) : DEFAULT_COOLDOWN_MS);
    this.staleMs = Math.max(0, Number.isFinite(Number(staleMs)) ? Number(staleMs) : DEFAULT_STALE_MS);
    const tpr = Number(tasksPerRefresh);
    this.tasksPerRefresh = Number.isFinite(tpr) && tpr > 0 ? Math.floor(tpr) : DEFAULT_TASKS_PER_REFRESH;
    this.timeoutMs = Math.max(1000, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS);
    this.maxBytes = Math.min(8000, Math.max(256, Math.floor(Number(maxBytes) || MAX_OUTPUT_BYTES)));
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.autoEnabled = autoEnabled !== false;
    this.execGit = typeof execGit === 'function' ? execGit : null;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    this.inFlight = new Map(); // projectId -> Promise
    this.lastSuccessAt = new Map(); // projectId -> timestamp
    this.doneTaskCounts = new Map(); // projectId -> accumulated done tasks since last refresh trigger
    this.hiddenIds = new Set();
    this.sweepInFlight = null;
  }

  setHiddenProjects(ids) {
    this.hiddenIds = ids instanceof Set ? new Set(ids) : new Set(Array.isArray(ids) ? ids : []);
  }

  async callDeepSeek(userPrompt) {
    const cfg = resolveDeepSeekConfig({ apiKey: this.apiKey, baseUrl: this.baseUrl, home: this.home });
    if (!cfg.apiKey) throw new Error('缺少 DeepSeek API Key');
    const fetcher = this.fetchImpl || globalThis.fetch;
    if (typeof fetcher !== 'function') throw new Error('fetch 不可用');
    const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const modelName = String(this.model || 'deepseek-flash');
    const tryModels = modelName === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-chat'] : [modelName];
    let lastErr = null;
    for (const m of tryModels) {
      let signal;
      try {
        signal = typeof AbortSignal?.timeout === 'function'
          ? AbortSignal.timeout(this.timeoutMs)
          : (() => {
            const c = new AbortController();
            const t = setTimeout(() => c.abort(), this.timeoutMs);
            t.unref?.();
            return c.signal;
          })();
      } catch {
        signal = undefined;
      }
      const init = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: m,
          temperature: 0.2,
          max_tokens: 4000,
          ...(m === 'deepseek-flash' ? { thinking: { type: 'disabled' } } : {}),
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
      };
      if (signal) init.signal = signal;
      let res;
      try {
        res = await fetcher(url, init);
      } catch (err) {
        throw new Error(`DeepSeek 请求失败: ${err?.name === 'TimeoutError' ? '超时' : (err?.message || String(err))}`);
      }
      if (res && res.ok) {
        let data;
        try {
          data = await res.json();
        } catch {
          throw new Error('DeepSeek 返回非法 JSON');
        }
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new Error('DeepSeek 响应缺少消息内容');
        return { content, model: m };
      }
      lastErr = new Error(`DeepSeek HTTP ${res?.status || 'unknown'}`);
      if (res?.status !== 400 && res?.status !== 404) break;
    }
    throw lastErr || new Error('DeepSeek 请求失败');
  }

  refreshProjectContext(project, { reason = 'manual', force = false } = {}) {
    const id = String(project?.id || '').trim();
    if (!id) return Promise.resolve({ ok: false, error: '缺少项目 ID', reason });
    if (this.inFlight.has(id)) return this.inFlight.get(id);
    const task = this._refreshInner(project, { reason, force })
      .finally(() => {
        if (this.inFlight.get(id) === task) this.inFlight.delete(id);
      });
    this.inFlight.set(id, task);
    return task;
  }

  async _refreshInner(project, { reason, force }) {
    const id = String(project.id);
    const last = this.lastSuccessAt.get(id) || 0;
    if (!force && this.cooldownMs > 0 && last && (this.now() - last) < this.cooldownMs) {
      return { ok: true, skipped: true, reason: 'cooldown', projectId: id };
    }
    const liveProject = (this.projectStore && typeof this.projectStore.get === 'function' && this.projectStore.get(id)) || project;
    const paths = projectContextPaths(liveProject);
    if (!paths.projectMd) {
      return { ok: false, skipped: true, reason: 'no-root', projectId: id, error: '项目未配置有效目录' };
    }
    try {
      const inputs = await collectProjectRefreshInputs(liveProject, { execGit: this.execGit });
      const userPrompt = buildUserPrompt(liveProject, inputs);
      const { content: raw } = await this.callDeepSeek(userPrompt);
      const content = validateGeneratedContext(raw);
      const finalContent = truncateToUtf8Bytes(content, this.maxBytes);

      fs.mkdirSync(paths.fmuxDir, { recursive: true, mode: 0o755 });
      if (fs.existsSync(paths.projectMd)) {
        fs.copyFileSync(paths.projectMd, paths.backup);
      }
      let written;
      if (this.projectStore && typeof this.projectStore.writeContext === 'function' && typeof this.projectStore.get === 'function' && this.projectStore.get(id)) {
        written = this.projectStore.writeContext(id, finalContent);
      } else {
        const tmp = `${paths.projectMd}.tmp`;
        fs.writeFileSync(tmp, finalContent, { mode: 0o644 });
        fs.renameSync(tmp, paths.projectMd);
        const st = fs.statSync(paths.projectMd);
        written = { path: paths.projectMd, content: finalContent, updatedAt: Math.round(st.mtimeMs) };
      }
      const updatedAt = Number(written?.updatedAt) || this.now();
      const bytes = Buffer.byteLength(finalContent, 'utf8');
      this.lastSuccessAt.set(id, this.now());
      if (this.onChange) {
        try { this.onChange({ projectId: id, ...written, content: finalContent, bytes, updatedAt, reason }); } catch {}
      }
      return {
        ok: true,
        projectId: id,
        bytes,
        updatedAt,
        reason,
        content: finalContent,
        path: written?.path || paths.projectMd,
        exists: true,
      };
    } catch (err) {
      log('warn', 'web.project_context_refresh', { projectId: id, reason, message: err?.message || String(err) });
      return { ok: false, projectId: id, reason, error: err?.message || String(err) };
    }
  }

  maybeTrigger(project, { reason = 'manual', doneTaskDelta = 0 } = {}) {
    if (!this.autoEnabled) return false;
    const id = String(project?.id || '').trim();
    if (!id) return false;
    const liveProject = (this.projectStore && typeof this.projectStore.get === 'function' && this.projectStore.get(id)) || project;
    if (!liveProject?.id) return false;
    let shouldTrigger = reason === 'council_approved' || reason === 'handoff_completed';
    const delta = Math.max(0, Math.floor(Number(doneTaskDelta) || 0));
    if (delta > 0) {
      const next = (this.doneTaskCounts.get(id) || 0) + delta;
      if (next >= this.tasksPerRefresh) {
        this.doneTaskCounts.set(id, 0);
        shouldTrigger = true;
      } else {
        this.doneTaskCounts.set(id, next);
      }
    }
    if (!shouldTrigger) return false;
    try {
      const p = this.refreshProjectContext(liveProject, { reason, force: false });
      Promise.resolve(p).catch((err) => {
        log('warn', 'web.project_context_trigger', { projectId: id, reason, message: err?.message || String(err) });
      });
    } catch (err) {
      log('warn', 'web.project_context_trigger', { projectId: id, reason, message: err?.message || String(err) });
    }
    return true;
  }

  sweepStaleProjects(projects = [], { staleMs = this.staleMs, maxPerSweep = 2 } = {}) {
    if (!this.autoEnabled) return Promise.resolve({ checked: 0, eligible: 0, refreshed: 0, results: [] });
    if (this.sweepInFlight) return this.sweepInFlight;
    const task = this._sweepInner(projects, { staleMs, maxPerSweep })
      .finally(() => {
        if (this.sweepInFlight === task) this.sweepInFlight = null;
      });
    this.sweepInFlight = task;
    return task;
  }

  async _sweepInner(projects, { staleMs = this.staleMs, maxPerSweep = 2 } = {}) {
    const source = Array.isArray(projects)
      ? projects
      : (this.projectStore?.snapshot?.().projects || []);
    const visible = source.filter((p) => p && p.id && !p.hidden && !p.archived && !this.hiddenIds.has(p.id));
    const now = this.now();
    const rawLimit = Number(maxPerSweep);
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.min(10, Math.floor(rawLimit))) : 2;
    const eligible = [];
    for (const project of visible) {
      const paths = projectContextPaths(project);
      if (!paths.projectMd) continue;
      let mdMtime = -1;
      let boardMtime = -1;
      let ledgerMtime = -1;
      try { mdMtime = fs.statSync(paths.projectMd).mtimeMs; } catch {}
      try { boardMtime = fs.statSync(paths.teamBoard).mtimeMs; } catch {}
      try { ledgerMtime = fs.statSync(paths.ledger).mtimeMs; } catch {}
      const mdExists = mdMtime >= 0;
      const boardExists = boardMtime >= 0;
      const ledgerExists = ledgerMtime >= 0;
      const sourceNewer = (boardExists && (!mdExists || boardMtime > mdMtime))
        || (ledgerExists && (!mdExists || ledgerMtime > mdMtime));
      if (!sourceNewer) continue;
      if (!mdExists) {
        if (!boardExists) continue;
      } else if ((now - mdMtime) < staleMs) {
        continue;
      }
      eligible.push(project);
    }
    const candidates = eligible.slice(0, limit);
    const results = [];
    let refreshed = 0;
    // Strictly serial (at most one refresh in flight at a time) and capped per sweep.
    for (const project of candidates) {
      const r = await this.refreshProjectContext(project, { reason: 'stale_sweep', force: false });
      if (r?.ok && !r?.skipped) refreshed += 1;
      results.push({ projectId: project.id, ...summarizeRefreshResult(r) });
    }
    return { checked: visible.length, eligible: eligible.length, refreshed, results };
  }
}
