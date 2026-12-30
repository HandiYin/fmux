import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { parseAgyStatusBar } from './agy.mjs';
import { convIdFromTranscript, runningTasks } from './agy-tasks.mjs';
import { classifyReplyAttention, detectSessionAttention } from './attention.mjs';
import { conversationId as managedConversationId } from './managed-registry.mjs';
import { findDialog } from './screen.mjs';
import {
  AUTORUN_STATES,
  buildAutorunCouncilPolicy,
  buildAutorunProtocol,
  buildSessionAutorunProtocol,
  classifyCouncilEscalation,
  computeMetricImprovement,
  computeObjectiveProgressSig,
  DEFAULT_AUTORUN_HOURS,
  DEFAULT_AUTORUN_MAX_WAVES,
  defaultAutorunState,
  detectProjectTrainingStatus,
  detectSessionTrainingStatus,
  extractEvalRecordAndMetric,
  isMetricTargetMet,
  normalizeAutorunState,
  readGitHeadSummary,
  validateProjectEvidencePath,
  writeMorningDigest,
} from './team-autorun.mjs';
import { isSupervisorPassivelyIdle } from './web/handoff-coordinator.mjs';
import {
  buildAcceptanceBrief,
  buildAutoCouncilPlanDirective,
  buildCouncilEscalationSummary,
  buildLeadCouncilFeedbackPrompt,
  buildReviewerCouncilPrompt,
  buildReviewerNextRoundPrompt,
  DEFAULT_AUTO_COUNCIL_MODE,
  DEFAULT_CODEX_REVIEWER_EFFORT,
  DEFAULT_CODEX_REVIEWER_MODEL,
  DEFAULT_COUNCIL_MAX_ROUNDS,
  DEFAULT_REVIEWER_MODEL,
  isLeadClarifyingQuestion,
  isSubstantiveProposition,
  isWaitingForBackgroundStub,
  MAX_COUNCIL_ROUNDS_CAP,
  parseVerdictFromText,
  REVIEWER_MODEL_CHOICES,
  shouldTriggerAutoCouncil,
  VALID_AUTO_COUNCIL_MODES,
  VALID_COUNCIL_PHASES,
  VALID_COUNCIL_VERDICTS,
} from './team-council.mjs';
import {
  buildUpstreamArtifactsBlock,
  DEFAULT_STALL_IDLE_MS,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  evaluateTeamStalls,
  renderLedgerSummary,
  renderProjectLedgerMarkdown,
  VALID_LEDGER_KINDS,
  WATCHDOG_ALERT_COOLDOWN_MS,
} from './team-ledger.mjs';
import { detectTrajectoryStall, ModelSwitchController, sanitizeLastStall, sanitizeStallAlertEvent } from './model-switch.mjs';
import {
  admitEvidence,
  autoVerifyEvidenceForTasks,
  buildSwarmSummary,
  citeEvidence,
  collectWorkerInbox,
  ensureSwarmContainers,
  postBroadcast,
  queryEvidence,
  recordSwarmEvent,
  verifyEvidence,
} from './team-evidence.mjs';
import { adapters, lastTurns } from './transcript.mjs';
import { expandHome, log, oneLine, sleep } from './util.mjs';
import { buildProjectInjectPrompt, createProjectWorktree, isBroadProjectRoot, removeCleanMergedWorktree, removeProjectWorktree, resolveGitCommonRoot, sessionProjectIdentity } from './web/projects.mjs';

export { DEFAULT_CODEX_REVIEWER_EFFORT, DEFAULT_CODEX_REVIEWER_MODEL, DEFAULT_COUNCIL_MAX_ROUNDS, DEFAULT_REVIEWER_MODEL, REVIEWER_MODEL_CHOICES };
export const DEFAULT_STALE_TASK_RETIRE_MS = 30 * 60 * 1000;
export const DEFAULT_WORKER_AGENT = 'agy';
export const DEFAULT_LEADER_AGY_MODEL = 'gemini-4-neon-high';
export const DEFAULT_LEADER_EFFORT = 'high';
const DEFAULT_LEADER_AGY_DISPLAY = 'Gemini 4 Neon · high';
export const DEFAULT_WORKER_AGY_MODEL = 'gemini-helium-medium';
export const DEFAULT_WORKER_AGY_EFFORT = 'medium';
export const DEFAULT_NON_LEAD_EFFORT = 'medium';
const DEFAULT_WORKER_AGY_DISPLAY = 'Gemini Helium · medium';
const ABOVE_MEDIUM_EFFORTS = new Set(['high', 'xhigh', 'max']);
const AGY_FAMILY_HIGH_MODELS = [
  { re: /\bgemini[- ]4[- ]neon\b/i, model: 'gemini-4-neon-high', display: 'Gemini 4 Neon · high' },
  { re: /\bgemini[- ]4[- ]carbon\b/i, model: 'gemini-4-carbon-high', display: 'Gemini 4 Carbon · high' },
  { re: /\bgemini[- ]4[- ]argon\b/i, model: 'gemini-4-argon-high', display: 'Gemini 4 Argon · high' },
  { re: /\bgemini[- ]4[- ]hydrogen\b/i, model: 'gemini-4-hydrogen-high', display: 'Gemini 4 Hydrogen · high' },
  { re: /\bgemini[- ]3\.?8[- ]flash\b/i, model: 'gemini-3.8-flash-high', display: 'Gemini 3.8 Flash · high' },
  { re: /\bclaude[- ]opus[- ]5[.-]5\b/i, model: 'claude-opus-5-5-high', display: 'Claude Opus 5.5 · high' },
  { re: /\bclaude[- ]sonnet[- ]5[.-]5\b/i, model: 'claude-sonnet-5-5-high', display: 'Claude Sonnet 5.5 · high' },
];
const AGY_FAMILY_MEDIUM_MODELS = [
  { re: /\bgemini[- ]helium\b/i, model: 'gemini-helium-medium', display: 'Gemini Helium · medium' },
  { re: /\bgemini[- ]4[- ]neon\b/i, model: 'gemini-4-neon-medium', display: 'Gemini 4 Neon · medium' },
  { re: /\bgemini[- ]4[- ]carbon\b/i, model: 'gemini-4-carbon-medium', display: 'Gemini 4 Carbon · medium' },
  { re: /\bgemini[- ]4[- ]argon\b/i, model: 'gemini-4-argon-medium', display: 'Gemini 4 Argon · medium' },
  { re: /\bgemini[- ]4[- ]hydrogen\b/i, model: 'gemini-4-hydrogen-medium', display: 'Gemini 4 Hydrogen · medium' },
  { re: /\bgemini[- ]3\.?8[- ]flash\b/i, model: 'gemini-3.8-flash-medium', display: 'Gemini 3.8 Flash · medium' },
  { re: /\bclaude[- ]opus[- ]5[.-]5\b/i, model: 'claude-opus-5-5-medium', display: 'Claude Opus 5.5 · medium' },
  { re: /\bclaude[- ]sonnet[- ]5[.-]5\b/i, model: 'claude-sonnet-5-5-medium', display: 'Claude Sonnet 5.5 · medium' },
];
const MODEL_DOWNGRADE_COOLDOWN_MS = 30000;
const DEFAULT_MODEL_SYNC_DELAY_MS = 2500;
const VALID_TASK_STATUS = new Set(['todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled']);
const MAX_FEED_ITEMS = 120;
const MAX_ESCALATIONS = 40;
const MAX_COUNCILS = 40;
const MAX_LEDGER_ITEMS = 80;
const DEFAULT_WAKEUP_DEBOUNCE_MS = 3000;
export const DEFAULT_RETIRE_GRACE_MS = 45000;
export const DEFAULT_TAKEOVER_IDLE_EXPIRE_MS = 30 * 60 * 1000;
const REVIVE_FRESH_AFTER_MS = 30 * 60 * 1000;
const REVIVE_FRESH_MAX_BYTES = 500 * 1024;
const MAX_WATCHDOG_REPEATS = 2;
const DEFAULT_MAX_AUTO_ROUNDS = 4;
const SUPERVISOR_DRIFT_COOLDOWN_MS = 30 * 60 * 1000;
const SUPERVISOR_DRIFT_WRITE_TURN_THRESHOLD = 4;
const SUPERVISOR_DRIFT_WRITE_WINDOW_MS = 10 * 60 * 1000;
const SUPERVISOR_DRIFT_WRITE_WINDOW_THRESHOLD = 6;
const SUPERVISOR_DRIFT_SELF_SUBAGENT_MIN_MS = 2 * 60 * 1000;
const SUPERVISOR_WRITE_TOOL_RE = /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|apply_patch|patch_file|create_file|Edit|Write|NotebookEdit|MultiEdit)$/i;
const SAFE_SUBAGENT_TYPE_RE = /^(?:research|image[-_ ]?generator|schedule|cron|timer)$/i;
const SAFE_SUBAGENT_DESC_RE = /\b(?:research|researcher|image[-_ ]?generator|schedule|cron|timer|patrol|hees|flash|flash_lite)\b|巡检|定时提醒/i;
const BOOKKEEPING_WRITE_RE = /(?:^|[/\\\s"'(])(?:\.fmux[/\\]|PROJECT\.md\b|LEDGER\.md\b|TEAM_BOARD\.md\b)/i;
const DOC_MARKDOWN_WRITE_RE = /[^/\\\s"']\.mdx?(?:$|[\s"'):,\]])/i;
const USER_CONFIG_WRITE_RE = /(?:^|[/\\\s"'(])(?:\.config[/\\]|(?:config\.toml|client\.env)(?:$|[\s"'):,\]]))/i;

export function isBookkeepingOrDocWrite(summary) {
  const text = String(summary || '').trim();
  if (!text) return false;
  return BOOKKEEPING_WRITE_RE.test(text)
    || DOC_MARKDOWN_WRITE_RE.test(text)
    || USER_CONFIG_WRITE_RE.test(text);
}
const RESUMABLE_AGENTS = new Set(['agy', 'claude', 'codex', 'dsh']);
const DSH_TRANSCRIPT_ID_RE = /[/\\]\.dsh[/\\]sessions[/\\][^/\\]+[/\\]([^/\\]+)[/\\]/;

const uid = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;

export function isEffortAboveMedium(effort) {
  return ABOVE_MEDIUM_EFFORTS.has(String(effort || '').trim().toLowerCase());
}

export function isAgyHigh(session) {
  if (!session || session.kind !== 'agy') return false;
  const eff = String(session.effort || '').trim().toLowerCase();
  if (eff) return eff === 'high';
  return /(?:^|[\s·(-])high(?:$|[\s·)-])/i.test(String(session.model || ''));
}

export function isAgyNotHigh(session) {
  if (!session || session.kind !== 'agy') return false;
  const eff = String(session.effort || '').trim().toLowerCase();
  if (eff) return eff !== 'high';
  const raw = String(session.model || '').trim();
  if (!raw) return false;
  if (/(?:^|[\s·(-])high(?:$|[\s·)-])/i.test(raw)) return false;
  return /(?:^|[\s·(-])(low|medium|xhigh|max)(?:$|[\s·)-])/i.test(raw);
}

export const isAgyBelowXhigh = isAgyNotHigh;

export function isAgyHeliumModel(session) {
  if (!session || session.kind !== 'agy') return false;
  const raw = `${session.model || ''} ${session.modelFamily || ''}`;
  return /\bgemini[- ]helium\b/i.test(raw);
}

export function needsSupervisorAgyAlign(session) {
  if (!session || session.kind !== 'agy') return false;
  return isAgyNotHigh(session) || isAgyHeliumModel(session);
}

export function isAgyAboveMedium(session) {
  if (!session || session.kind !== 'agy') return false;
  const eff = String(session.effort || '').trim().toLowerCase();
  if (eff) return isEffortAboveMedium(eff);
  return /(?:^|[\s·(-])(xhigh|high|max)(?:$|[\s·)-])/i.test(String(session.model || ''));
}

export function resolveAgyHighTarget(session) {
  const raw = String(session?.model || '').trim();
  // Supervisor/Lead is fixed to Gemini 4 Neon · high; Helium workers must not stay in the Helium family when promoted.
  if (/\bgemini[- ]helium\b/i.test(raw)) {
    return {
      model: DEFAULT_LEADER_AGY_MODEL,
      display: DEFAULT_LEADER_AGY_DISPLAY,
      command: `/model ${DEFAULT_LEADER_AGY_MODEL}`,
    };
  }
  for (const fam of AGY_FAMILY_HIGH_MODELS) {
    if (fam.re.test(raw)) {
      return { model: fam.model, display: fam.display, command: `/model ${fam.model}` };
    }
  }
  if (/^[A-Za-z0-9._:/-]+-(?:low|medium|xhigh|max)$/i.test(raw)) {
    const nextModel = raw.replace(/-(?:low|medium|xhigh|max)$/i, '-high');
    return { model: nextModel, display: nextModel, command: `/model ${nextModel}` };
  }
  if (raw && /·\s*(?:low|medium|xhigh|max)\b/i.test(raw)) {
    const nextDisplay = raw.replace(/·\s*(?:low|medium|xhigh|max)\b/i, '· high');
    return { model: '', display: nextDisplay, command: `/effort ${DEFAULT_LEADER_EFFORT}` };
  }
  return {
    model: DEFAULT_LEADER_AGY_MODEL,
    display: DEFAULT_LEADER_AGY_DISPLAY,
    command: `/model ${DEFAULT_LEADER_AGY_MODEL}`,
  };
}

export const resolveAgyXhighTarget = resolveAgyHighTarget;

export function resolveAgyMediumTarget(session) {
  const raw = String(session?.model || '').trim();
  for (const fam of AGY_FAMILY_MEDIUM_MODELS) {
    if (fam.re.test(raw)) {
      return { model: fam.model, display: fam.display, command: `/model ${fam.model}` };
    }
  }
  if (/^[A-Za-z0-9._:/-]+-(?:high|xhigh|max)$/i.test(raw)) {
    const nextModel = raw.replace(/-(?:high|xhigh|max)$/i, '-medium');
    return { model: nextModel, display: nextModel, command: `/model ${nextModel}` };
  }
  if (raw && /·\s*(?:high|xhigh|max)\b/i.test(raw)) {
    const nextDisplay = raw.replace(/·\s*(?:high|xhigh|max)\b/i, '· medium');
    return { model: '', display: nextDisplay, command: `/effort ${DEFAULT_WORKER_AGY_EFFORT}` };
  }
  return {
    model: DEFAULT_WORKER_AGY_MODEL,
    display: DEFAULT_WORKER_AGY_DISPLAY,
    command: `/model ${DEFAULT_WORKER_AGY_MODEL}`,
  };
}

const PROMPT_PLACEHOLDERS = new Set([
  'type a message',
  'ask anything',
  'enter a prompt',
  'send a message',
  'ask codex to do anything',
  'what would you like to do',
  'what would you like to do?',
  'describe a task',
  'type your message',
  'start typing',
]);
const normalizePromptPlaceholder = (body) => String(body || '')
  .trim()
  .toLowerCase()
  .replace(/[.…]+$/g, '')
  .replace(/\s+/g, ' ');

export function hasAgyPromptDraft(screen) {
  const lines = String(screen || '').split('\n').map((l) => l.trimEnd()).slice(-14);
  const ruleRe = /^[─━═-]{8,}$/;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*([>›❯])\s*(.*)$/);
    if (!m) continue;
    const marker = m[1];
    const prevRule = i > 0 && ruleRe.test(lines[i - 1].trim());
    const nextRule = i + 1 < lines.length && ruleRe.test(lines[i + 1].trim());
    const isCodexPrompt = marker === '›';
    if (!prevRule && !nextRule && !isCodexPrompt) continue;
    const body = m[2].trim();
    if (!body) return false;
    if (PROMPT_PLACEHOLDERS.has(normalizePromptPlaceholder(body))) return false;
    return true;
  }
  return false;
}

export function extractSessionConversationId(session) {
  if (!session) return '';
  if (session.conversationId) return String(session.conversationId).trim();
  const kind = String(session.kind || '').toLowerCase();
  const tr = String(session.transcript || '').trim();
  if (!tr) return '';
  if (kind === 'agy') return convIdFromTranscript(tr) || '';
  if (kind === 'claude') {
    const base = path.basename(tr, '.jsonl');
    return base && base !== tr ? base : '';
  }
  if (kind === 'codex') {
    try {
      return managedConversationId(session) || '';
    } catch {
      return '';
    }
  }
  if (kind === 'dsh') {
    const m = DSH_TRANSCRIPT_ID_RE.exec(tr);
    return m ? m[1] : '';
  }
  return '';
}

const ephemeralPaneInstanceIds = new WeakMap();
let ephemeralPaneInstanceSeq = 0;

export function extractSessionPaneInstanceId(session) {
  if (!session || typeof session !== 'object') return '';
  const explicit = String(session.paneInstanceId || '').trim();
  if (explicit) return explicit;
  const key = String(session.paneId || session.key || '').trim();
  const sessionCreated = Number(session.sessionCreated || 0);
  const panePid = Number(session.panePid || 0);
  if (key && (sessionCreated > 0 || panePid > 0)) {
    return `${key}:${sessionCreated}:${panePid}`;
  }
  const createdAt = Number(session.createdAt || session.firstSeenAt || 0);
  if (key && createdAt > 0) {
    return `${key}:at:${createdAt}`;
  }
  // In-memory mock session without tmux metadata: bind a unique per-object instance id
  // so in-place drift on the same object succeeds, while a newly constructed object with
  // the same bare paneId fails closed.
  if (key) {
    let cached = ephemeralPaneInstanceIds.get(session);
    if (!cached) {
      ephemeralPaneInstanceSeq += 1;
      cached = `${key}:ephemeral:${ephemeralPaneInstanceSeq}`;
      ephemeralPaneInstanceIds.set(session, cached);
    }
    return cached;
  }
  return '';
}

export function detectSupervisorDriftSignal({
  session = null,
  turn = null,
  now = Date.now(),
  writeTurnThreshold = SUPERVISOR_DRIFT_WRITE_TURN_THRESHOLD,
  selfSubagentMinMs = SUPERVISOR_DRIFT_SELF_SUBAGENT_MIN_MS,
} = {}) {
  let writeCount = 0;
  const toolList = Array.isArray(turn?.toolCalls)
    ? turn.toolCalls
    : (Array.isArray(turn?.tools) ? turn.tools : []);
  for (const tool of toolList) {
    const name = String(tool?.name || '').trim();
    if (!name || !SUPERVISOR_WRITE_TOOL_RE.test(name)) continue;
    const summary = String(tool?.summary || '');
    if (isBookkeepingOrDocWrite(summary)) continue;
    writeCount += 1;
  }
  if (session) {
    for (const t of runningTasks(session)) {
      if (!t || t.kind !== 'subagent') continue;
      const modelStr = String(t.subagentModel || t.model || '').trim();
      if (/\bflash(?:_lite)?\b/i.test(modelStr)) continue;
      const rawType = String(t.subagentType || t.typeName || '').trim();
      const roleStr = String(t.subagentRole || t.role || '').trim();
      const descText = [roleStr, t.description, t.summary].filter(Boolean).join(' ');
      if (rawType) {
        if (SAFE_SUBAGENT_TYPE_RE.test(rawType)) continue;
      } else {
        if (SAFE_SUBAGENT_DESC_RE.test(descText)) continue;
      }
      const startedAt = Number(t.startedAt || 0);
      const elapsedMs = startedAt > 0 ? Math.max(0, now - startedAt) : 0;
      if (elapsedMs >= selfSubagentMinMs) {
        const label = rawType || roleStr || oneLine(t.description || t.shortId || 'self', 40);
        const mins = Math.max(1, Math.round(elapsedMs / 60000));
        return {
          signal: {
            kind: 'self_subagent',
            taskId: t.id || '',
            subagentType: rawType || 'self',
            role: roleStr,
            durationMs: elapsedMs,
            summary: `子代理「${label}」已连续运行 ${mins} 分钟`,
          },
          writeCount,
        };
      }
    }
  }
  if (writeCount >= writeTurnThreshold) {
    return {
      signal: {
        kind: 'write_tools',
        writeCount,
        summary: `单轮直接执行 ${writeCount} 次代码写入/编辑工具`,
      },
      writeCount,
    };
  }
  return { signal: null, writeCount };
}

export class TeamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normDir(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const expanded = expandHome(s);
  if (!path.isAbsolute(expanded)) return '';
  try { return fs.realpathSync(expanded); } catch { return path.resolve(expanded); }
}

function isSameOrInside(childPath, rootPath) {
  if (!childPath || !rootPath) return false;
  if (childPath === rootPath) return true;
  const rel = path.relative(rootPath, childPath);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function cleanText(raw, maxLen = 600) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function extractTurnText(turn, fallback = '') {
  if (!turn) return String(fallback || '');
  if (Array.isArray(turn.texts) && turn.texts.length) {
    const joined = turn.texts.map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    if (joined) return joined;
  }
  if (typeof turn.text === 'string' && turn.text.trim()) return turn.text;
  if (typeof turn.finalText === 'string' && turn.finalText.trim()) return turn.finalText;
  return String(fallback || '');
}

function swarmInputError(err) {
  if (err instanceof TeamError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const status = /Unknown evidence id/i.test(message) ? 404 : 400;
  return new TeamError(status, message || 'swarm operation failed');
}

function readRecentTurnsSummary(session, count = 2) {
  if (!session) return '';
  if (session.transcript && adapters[session.kind]) {
    try {
      const turns = lastTurns(session.transcript, adapters[session.kind], 2 * 1024 * 1024).slice(-Math.max(1, count));
      if (turns.length) {
        return turns.map((t, i) => {
          const p = oneLine(t.prompt || '', 120);
          const a = cleanText(extractTurnText(t, ''), 1200);
          return `[Turn -${turns.length - i}] Q: ${p || '(empty)'}\nA: ${a || '(no reply text)'}`;
        }).join('\n\n');
      }
    } catch {
      // fall back to lastText
    }
  }
  return cleanText(session.lastText || session.note || '', 1200);
}

export const DELEGATE_FIRST_REMINDER = [
  '[DELEGATE-FIRST] Tier 0/1 仅做决策验收与 research/schedule/flash 轻辅助，禁 invoke_subagent(self) 继承 high 写重代码；',
  '改共享代码/长实验/占 GPU/跨 Handoff 存活任务一律派空闲 Worker 或 `fmuxctl team spawn --worktree`（Handoff 后先核实原 schedule 已停再重挂）。',
].join('\n');

export function buildSupervisorProtocolPrompt({ project, team, members = [], boardPath = '' } = {}) {
  const pName = project?.name || 'Project';
  const lines = [
    `<TEAM_SUPERVISOR_PROTOCOL project="${pName}" id="${project?.id || ''}">`,
    `项目「${pName}」Supervisor（Tech Lead） · 根目录: ${project?.rootCwd || '~'}${boardPath ? ` · 任务板: ${boardPath}` : ''}`,
    '',
    '### 核心纪律（详规见全局 AGENTS.md，此处仅列硬门控）',
    `0. **严格项目隔离（严禁跨项目串台）**：你仅负责项目「${pName}」（根目录 \`${project?.rootCwd || '~'}\`）；**严禁读取、引用、修改或通过 \`fmuxctl\` 检视/调度任何其他项目的代码、报告、会话、任务板或实验**（\`fmuxctl\` 底层已强制按项目隔离拦截）。`,
    '1. **人类消息绝对优先 & 主动清零下属 PENDING**：凡用户直接发来的消息，**必须第一时间优先响应用户**，不得被后台 Worker 事件/巡检压过；同时对项目下属非人工接管 Worker 出现的 `PENDING`/`ASKING`/`BLOCKED`（待确认/提问/阻塞），主管须主动 `fmuxctl team inspect <worker>` 并直接拍板回复或派单推进（仅重大方向分歧或需人类权限时才 `team ask-user`）。',
    '2. **三层混合分工协议（DELEGATE-FIRST & PARALLEL-FIRST，禁止亲自下场干重活）**：① **Tier 0（Lead 亲自执行）**：人类决策与沟通、任务拆解/验收、只读摸底、GPU 租约管理、极小修（单文件 ≤20 行非核心配置/文档微调）；② **Tier 1（Lead 原生轻辅助，放行并鼓励）**：允许并鼓励用原生 `research` / `image-generator` / `run_workflow` / `schedule`（定时巡检提醒）或显式指定 `flash` 模型的轻辅助子代理；**禁止 Lead 用 `invoke_subagent(self)` 继承 `high` 模型跑多步写代码、重构或长实验**；Handoff 简报须记录在挂的 `schedule` 巡检意图，新主管接棒后须先核实原巡检任务已停止或缺失再重挂防重复；③ **Tier 2（重活一律外包 `fmuxctl team spawn`）**：凡改共享代码、需 `--worktree` 隔离、跑长实验/训练/全量测试、占 GPU、跨引擎或需跨 Handoff 存活的任务，一律交空闲 Worker 或 `fmuxctl team spawn` 临时 Worker（并发改代码必加 `--worktree`）。',
    '3. **默认三角色模型分工（2026-12-20：Neon 指挥 + Gemini Helium 默认执行 + Codex Astra 验收）**：**Neon（`gemini-4-neon-high`）负责指挥拆解与合入**；**常规编码/前端/补测试/修明确 Bug/脚本 Worker 默认直接派 `agy`（Gemini Helium · medium / `gemini-helium-medium`，`fmuxctl team spawn` 不传 `--agent` 时默认即 `agy`）**，按需再显式指定 `--agent dsh|codex|claude`；**所有方案评审与完工/Commit 验收统一由独立 `Codex GPT-6.3-Astra · high` 裁判把关**（默认 `codex:gpt-6.3-astra`）。',
    '4. **无感等待与临时回收**：拆完直接派发并结束本轮休眠（`agy` 推荐后台挂 `fmuxctl team wait --project <id>` 静默等事件，严禁 `sleep` 轮询）；`[TMP]` 临时 Worker 完工后自动回收并保留历史可 `assign`/`revive`，`[USER]` 会话永久保留。',
    '5. **优先共绩（`gongji`）多卡并行训练、单卡拉满硬门控、科学训控与本机内存 60% 熔断**：凡训练、微调、消融/对照、多 seed 或批量评测，**一律默认优先拆成多卡/多作业直接提交到共绩（`gongji`）集群并行跑**（`handi-` 前缀、永久预批免询问无预算上限、**严禁本机单卡串行排队或替用户省卡**），并登记 `fmuxctl gpu register/release --cluster gongji`；落实四项反空转加速纪律：① **单卡 GPU 拉满硬门控**（开训 2–3 分钟内必实测 `nvidia-smi`，目标 **GPU Util ≥ 85% / 力争 90%+ 且显存 70%–85%**；`< 70%` 必先修吞吐：放大 batch、`bf16`、`torch.compile`、`AdamW(fused=True)`、本地 NVMe/内存预缓存+高 `num_workers`/`pin_memory`/`prefetch_factor`、去 `.item()` 同步与异步 eval；小模型吃不满单卡则**同卡并发打包 2–4 个 seed/消融**）；② **默认 `4×5090` DDP 起步**（单卡预计 >20min 且大 batch 友好时禁用 `1×5090` 慢磨，大模型可用火山空闲 `8×A100`）；③ **同波次多假设横向并发 + ASHA 10–15 分钟级早停淘汰**；④ **训练-工程零空档流水线**（提交训练后立即并行写好下游评测/可视化/下阶段代码，禁干等进度条）；同时严守三项训控纪律：① **收敛早停与过程监督**（持续监控 loss/val 曲线并设 Early Stopping，收敛平台化即停训，不傻等超长固定步数）；② **下游中间 ckpt 先行并行**（下游依赖实验及时截取上游中间优质 checkpoint 先行并行推进，不必干等上游训完）；③ **适时动态调整权重配比**（按训练阶段/分项指标动态调整 loss 权重或采样配比）；**本机内存 > 60% 严禁在本机跑重任务**，直接卸载上云。',
    '6. **双 Leader 商议**：普通任务不拦截；按 `◎ COUNCIL` 按钮走方案+验收两阶段评审，**所有 Commit/PR 自动强制触发**独立 Reviewer（默认 `Codex GPT-6.3-Astra · high` / `' + (team?.reviewerModel || DEFAULT_REVIEWER_MODEL) + '`）审查 Diff 与证据，`APPROVE` 后方可执行。仅重大方向拍板或连续阻塞时才调 `team ask-user`。',
    '',
    '### `fmuxctl team` 速查',
    '- `fmuxctl team status` / `fmuxctl team inspect <worker> [--turns 2|--screen]`',
    '- `fmuxctl team spawn <名> [--agent agy|claude|codex|dsh（默认 agy / Gemini Helium · medium）] --role "<职责>" [--worktree] [--task T-01] [--prompt "<目标+文件边界+验收标准>"]`',
    '- `fmuxctl team assign <worker> [--task T-01] [--title "<标题>"] "<指令>"`（自动 resume 已回收 `[TMP]`）',
    '- `fmuxctl team board add "<标题>" [--assignee W] [--depends T-01] [--deliver-to S] [--deliverable D]` / `board done <T-01> "<验收摘要>"`',
    `- \`fmuxctl team wait --project ${project?.id || '<id>'} [--since <lastSeq>]\`（后台静默监听）`,
    '- `fmuxctl team council open "<议题>" --brief "<方案/证据>" [--gate-project]` / `council respond <C-01> "<回应>"`',
    '- `fmuxctl team ledger add --kind fact|decision|dead_end|unknown "<结论>"` / `team retire <w>` / `team revive <w>` / `team ask-user "<问题>"`',
  ];

  const workers = members.filter((m) => !m.isSupervisor);
  if (workers.length) {
    lines.push('', '### 当前项目成员');
    for (const w of workers.slice(0, 12)) {
      lines.push(`- ${w.name} (${w.kind || 'agent'} · ${w.status || 'offline'}${w.role ? ` · ${w.role}` : ''}${w.humanTakeover ? ' · [HUMAN]' : ''})`);
    }
  }
  const openTasks = (team?.tasks || []).filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  if (openTasks.length) {
    lines.push('', '### 未完成任务');
    for (const t of openTasks.slice(0, 10)) {
      lines.push(`- ${t.id} [${t.status.toUpperCase()}] ${t.title}${t.assigneeName ? ` (@${t.assigneeName})` : ''}`);
    }
  }
  lines.push('</TEAM_SUPERVISOR_PROTOCOL>');
  return lines.filter((l) => l !== undefined && l !== null).join('\n');
}

export function buildWorkerTaskEnvelope({ project, supervisorName = 'Supervisor', task, instruction, upstreamBlock = '', reworkHint = '' }) {
  const header = `[TEAM TASK ${task?.id || ''}${supervisorName ? ` | From 👑 ${supervisorName}` : ''}${project?.name ? ` | Project: ${project.name}` : ''}]`;
  const lines = [header];
  if (task?.title) lines.push(`任务标题: ${task.title}`);
  if (task?.deliverable && task.deliverable !== task.title) lines.push(`预期交付物: ${task.deliverable}`);
  if (task?.deliverTo) lines.push(`交付目标: ${task.deliverTo}`);
  if (upstreamBlock) lines.push('', upstreamBlock);
  lines.push('', String(instruction || task?.description || '').trim());
  if (reworkHint) lines.push('', reworkHint);
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  lines.push(
    '',
    `> 项目隔离：严格限定在项目「${project?.name || ''}」（\`${project?.rootCwd || '~'}\`）内工作，严禁读取、修改或引用其他项目的代码、报告、会话或任务。`,
    '> 内部并发加速：作为已降档为 `medium` 的执行 Worker，可在任务边界内充分利用原生 `invoke_subagent(Workspace:\'share\')` / `define_subagent` / `run_workflow`（或 Claude `Agent(isolation=\'worktree\')`）做零冷启动并行调研、分片修改与验证。',
    '> 算力与训练规范：若涉及训练/微调/消融/多 seed/批量评测，**默认优先直接上共绩（`gongji`）集群多卡/多作业并行跑**（`handi-` 前缀、免审批无预算上限、不要在本机串行或省卡）：**首要硬门控是把单卡 GPU 拉满**——开训 2–3 分钟内必查 `nvidia-smi`，目标 **GPU Util ≥ 85%（力争 90%+）且显存吃到 70%–85%**，若 `< 70%` 必须先优化 batch/`bf16`/`torch.compile`/fused AdamW/本地 NVMe 预缓存+高 `num_workers`/`prefetch_factor`/去同步卡点/异步 eval（小模型吃不满单卡就**同卡多进程并发打包 2–4 个实验**）；单卡预计 >20min 且大 batch 友好时**默认 `4×5090` DDP 起步**（大模型可用火山空闲 `8×A100`），同波次多假设横向并发 + ASHA 早停淘汰，训练期间并行备好下游评测不干等，并登记 `fmuxctl gpu register/release --cluster gongji`；同时须做到：① **收敛早停与过程监督**（持续监控 loss/val 曲线并设 Early Stopping，平台化即停训，不傻等超长固定步数）；② **中间优质 ckpt 先行并行**（有下游依赖时截取中间优质 checkpoint 让下游先并行跑，不必干等上游训完）；③ **适时动态调整 loss 权重或采样配比**。',
    `> 完成后运行 \`fmuxctl team report${projFlag} --task ${task?.id || 'T-01'} --status done --artifact "<产出路径>" --evidence "<验证结果>" "<简明结论>"\` 回传（需只读协作调 \`fmuxctl team ask${projFlag} <worker> "<问题>"\`；阻塞用 \`--status blocked\`）。`,
  );
  return lines.join('\n');
}

function renderTeamBoardMarkdown({ project, team, members = [], retiredMembers = [] }) {
  const sup = members.find((m) => m.isSupervisor);
  const lines = [
    `# TEAM BOARD — ${project?.name || team.projectId}`,
    '',
    `- **Supervisor**: ${sup ? `👑 ${sup.name} (${sup.kind} · ${sup.status})` : (team.supervisorId || '(未指定)')}`,
    `- **Auto-Dispatch**: ${team.autoDispatch ? 'ON (事件驱动自动唤醒)' : 'PAUSED (已暂停自动调度)'}`,
    `- **Max Auto Rounds / Task**: ${team.maxAutoRounds}`,
    `- **Updated**: ${new Date().toISOString()}`,
    '',
    '## Members',
    '| Name | Role | Origin | Agent | Status | Active Task | Takeover | Branch / CWD |',
    '|---|---|---|---|---|---|---|---|',
  ];
  if (!members.length) {
    lines.push('| *(暂无成员)* | - | - | - | - | - | - | - |');
  } else {
    for (const m of members) {
      const role = m.isSupervisor ? '👑 Supervisor' : (m.role || 'Worker');
      const origin = m.isSupervisor ? 'LEAD' : (m.spawnedBy === 'supervisor' ? 'TMP (Lead)' : 'USER (Keep)');
      const taskCol = m.activeTaskId || '-';
      const tkCol = m.humanTakeover ? '📌 HUMAN' : 'AUTO';
      const loc = m.worktree || m.cwd || '-';
      lines.push(`| ${m.name} | ${role} | ${origin} | ${m.kind || '-'} | ${m.status || 'offline'} | ${taskCol} | ${tkCol} | ${loc} |`);
    }
  }
  if (retiredMembers.length) {
    lines.push('', '## Retired Temporary Workers (已回收 · 可随时 assign / revive 恢复历史)', '| Name | Role | Agent | Resumable | Retired At | Reason / Last Summary |', '|---|---|---|---|---|---|');
    for (const r of retiredMembers) {
      const at = r.retiredAt ? new Date(r.retiredAt).toISOString().slice(11, 19) : '-';
      const note = oneLine(r.retireReason || r.lastSummary || '-', 90).replace(/\|/g, '\\|');
      lines.push(`| ${r.name} | ${r.role || 'Worker'} | ${r.agent || '-'} | ${r.resumable ? 'YES (history)' : 'fresh'} | ${at} | ${note} |`);
    }
  }
  lines.push('', '## Task Board', '| ID | Status | Assignee | Rounds | Title | Latest Summary |', '|---|---|---|---|---|---|');
  if (!team.tasks.length) {
    lines.push('| *(暂无任务)* | - | - | - | - | - |');
  } else {
    for (const t of team.tasks) {
      const sum = oneLine(t.summary || t.description || '', 100).replace(/\|/g, '\\|');
      const title = oneLine(t.title || '', 80).replace(/\|/g, '\\|');
      lines.push(`| ${t.id} | \`${t.status}\` | ${t.assigneeName || '-'} | ${t.rounds || 0} | ${title} | ${sum || '-'} |`);
    }
  }
  const openEsc = (team.escalations || []).filter((e) => !e.resolved);
  if (openEsc.length) {
    lines.push('', '## Pending Escalations (待人类拍板)');
    for (const e of openEsc.slice(-10)) {
      lines.push(`- [${new Date(e.ts).toISOString().slice(11, 19)}] **${e.from}**: ${oneLine(e.question, 160)}`);
    }
  }
  if (team.feed.length) {
    lines.push('', '## Recent Activity');
    for (const ev of team.feed.slice(-12)) {
      const who = ev.to ? `${ev.from} → ${ev.to}` : ev.from;
      lines.push(`- \`${new Date(ev.ts).toISOString().slice(11, 19)}\` [${ev.type}] **${who}**${ev.taskId ? ` (${ev.taskId})` : ''}: ${oneLine(ev.text, 140)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export class TeamCoordinator extends EventEmitter {
  constructor({
    router,
    projectStore,
    stateDir = '',
    deliverToSession = null,
    wakeupDebounceMs = DEFAULT_WAKEUP_DEBOUNCE_MS,
    retireGraceMs = null,
    onProjectContextTrigger = null,
  }) {
    super();
    this.router = router;
    this.projectStore = projectStore;
    this.onProjectContextTrigger = typeof onProjectContextTrigger === 'function' ? onProjectContextTrigger : null;
    this.file = (stateDir && stateDir !== '/nonexistent') ? path.join(stateDir, 'teams.json') : '';
    this.deliverToSession = deliverToSession;
    this.defaultDebounceMs = Math.max(0, Number(wakeupDebounceMs) || 0);
    const cfgGrace = router?.cfg?.web?.teamRetireGraceMs;
    this.defaultRetireGraceMs = Number.isFinite(Number(retireGraceMs)) && retireGraceMs !== null
      ? Math.max(0, Number(retireGraceMs))
      : (typeof cfgGrace === 'number' && Number.isFinite(cfgGrace) ? Math.max(0, cfgGrace) : DEFAULT_RETIRE_GRACE_MS);
    const cfgIdleTmp = router?.cfg?.web?.teamIdleTmpRetireMs;
    this.defaultIdleTmpRetireMs = typeof cfgIdleTmp === 'number' && Number.isFinite(cfgIdleTmp)
      ? Math.max(0, cfgIdleTmp)
      : 3 * 60 * 1000;
    const cfgStaleTaskRetire = router?.cfg?.web?.teamStaleTaskRetireMs;
    this.defaultStaleTaskRetireMs = typeof cfgStaleTaskRetire === 'number' && Number.isFinite(cfgStaleTaskRetire)
      ? (cfgStaleTaskRetire <= 0 ? 0 : cfgStaleTaskRetire)
      : DEFAULT_STALE_TASK_RETIRE_MS;
    const cfgTakeoverExpire = router?.cfg?.web?.teamTakeoverIdleExpireMs;
    this.defaultTakeoverIdleExpireMs = typeof cfgTakeoverExpire === 'number' && Number.isFinite(cfgTakeoverExpire)
      ? (cfgTakeoverExpire <= 0 ? 0 : cfgTakeoverExpire)
      : DEFAULT_TAKEOVER_IDLE_EXPIRE_MS;
    const cfgStaleCouncil = router?.cfg?.web?.teamStaleCouncilMs;
    this.defaultStaleCouncilMs = typeof cfgStaleCouncil === 'number' && Number.isFinite(cfgStaleCouncil)
      ? Math.max(0, cfgStaleCouncil)
      : 2 * 60 * 60 * 1000;
    const cfgOfflinePeer = router?.cfg?.web?.teamOfflinePeerGraceMs;
    this.defaultOfflinePeerGraceMs = typeof cfgOfflinePeer === 'number' && Number.isFinite(cfgOfflinePeer)
      ? Math.max(0, cfgOfflinePeer)
      : 90 * 1000;
    const cfgDriftCooldown = router?.cfg?.web?.supervisorDriftCooldownMs;
    this.supervisorDriftCooldownMs = typeof cfgDriftCooldown === 'number' && Number.isFinite(cfgDriftCooldown)
      ? Math.max(0, cfgDriftCooldown)
      : SUPERVISOR_DRIFT_COOLDOWN_MS;
    const cfgDriftSelfMin = router?.cfg?.web?.supervisorDriftSelfMinMs;
    this.supervisorDriftSelfMinMs = typeof cfgDriftSelfMin === 'number' && Number.isFinite(cfgDriftSelfMin)
      ? Math.max(0, cfgDriftSelfMin)
      : SUPERVISOR_DRIFT_SELF_SUBAGENT_MIN_MS;
    this.supervisorWriteHistory = new Map(); // projectId -> Array<{ ts, count }>
    this.data = { version: 1, teams: {}, sessionAutoruns: {}, manualModelOverrides: [] };
    this.wakeupBuffers = new Map(); // projectId -> { timer, events: [] }
    this.pendingNotices = new Map(); // projectId -> Array<notice>
    this.supervisorObservations = new Map(); // projectId -> { inspectedWorkers, retiredWorkers, handledTasks, observedCouncils, observedCouncilLsAt }
    this.idleFlushTimers = new Map(); // projectId -> timer
    this.flushingIdleProjects = new Set(); // projectId currently inside flushSupervisorPendingOnIdle
    this.eventWaiters = new Map(); // projectId -> Set<{ resolve, timer, cleanup, signal }>
    this.eventSeq = new Map(); // projectId -> monotonic event seq
    this.recentEvents = new Map(); // projectId -> Array<event> (ring buffer for --since)
    this.lastWaitAt = new Map(); // projectId -> last ts a Supervisor attached team.wait
    this.retireTimers = new Map(); // `${projectId}:${sid}` -> { timer, reason, dueAt }
    this.blockedNotified = new Map(); // sessionKey -> { sig, at }
    this.hasPendingQueue = null;
    this.gpuRegistry = null;
    this.autorunHandoffTrigger = null;
    this.modelDowngradeAt = new Map(); // sessionKey -> ts
    this.modelSwitchInflight = new Map(); // sessionKey/project lock -> Promise
    this.sessionSwitchLocks = new Map(); // sessionKey -> Promise tail (shared by auto/manual model switch)
    this.modelSwitchControllers = new Map(); // projectId -> ModelSwitchController
    this._projectSnapshotContext = null;
    this.swarmEvalInflight = new Map(); // projectId -> Promise for background watchdog evaluation
    this.swarmTurnsCache = new Map(); // sessionKey -> { transcript, mtimeMs, size, turns }
    this.swarmModelSwitchHook = null;
    this.manualModelOverrides = new Set(); // sid explicitly switched away from role default by user
    this.pendingManualModelNames = new Set(); // in-flight explicit-model session names during createSession
    this.pendingSupervisorNames = new Set(); // in-flight supervisor session names during router.api.new()
    this.pendingReviewerNames = new Set(); // in-flight reviewer session names during router.api.new()
    this.autoCouncilInflight = new Set(); // projectId guard preventing duplicate auto-council triggers
    this.manualCouncilInflight = new Set(); // sid guard preventing duplicate manual council opens
    this.councilInflight = new Set(); // councilId guard preventing concurrent respond races
    this.councilLocks = new Map(); // `${projectId}:${councilId}` -> Promise tail for per-council serialization
    this.verdictNudgeTimers = new Map(); // `${councilId}:${sid}` -> timer for missing reviewer verdict nudge
    this.peerDegradeTimers = new Map(); // `${projectId}:${councilId}` -> timer for offline peer grace expiry
    this.startupModelSyncTimer = null;
    this.watchdogTimer = null;
    this._loadCorrupt = false;
    this._loadError = '';
    this._inFlightDispatches = new Set();
    this.watchdogNotified = new Map(); // `${projectId}:${sig}` -> ts
    this.watchdogRepeatCounts = new Map(); // `${projectId}:${sig}` -> emit count (capped at MAX_WATCHDOG_REPEATS)
    const cfgSyncDelay = router?.cfg?.web?.teamModelSyncDelayMs;
    this.modelSyncDelayMs = typeof cfgSyncDelay === 'number' && Number.isFinite(cfgSyncDelay)
      ? cfgSyncDelay
      : DEFAULT_MODEL_SYNC_DELAY_MS;
    const cfgWatchdog = router?.cfg?.web?.teamWatchdogIntervalMs;
    this.watchdogIntervalMs = typeof cfgWatchdog === 'number' && Number.isFinite(cfgWatchdog)
      ? cfgWatchdog
      : DEFAULT_WATCHDOG_INTERVAL_MS;
    const cfgStall = router?.cfg?.web?.teamStallIdleMs;
    this.stallIdleMs = typeof cfgStall === 'number' && Number.isFinite(cfgStall)
      ? Math.max(1000, cfgStall)
      : DEFAULT_STALL_IDLE_MS;
    const isTestHarness = Boolean(
      router?.cfg?.web?.teamModelSyncDelayMs === -1
      || router?.cfg?.web?.quotaProbe === false
      || !this.file,
    );
    this.defaultCodexReviewerEnabled = typeof router?.cfg?.web?.codexReviewer === 'boolean'
      ? router.cfg.web.codexReviewer
      : !isTestHarness;
    this.wired = false;
    this.load();
  }

  setDeliverer(fn) {
    this.deliverToSession = fn;
  }

  setQueueChecker(fn) {
    this.hasPendingQueue = typeof fn === 'function' ? fn : null;
  }

  setProjectContextTrigger(fn) {
    this.onProjectContextTrigger = typeof fn === 'function' ? fn : null;
  }

  notifyProjectContext(projectId, opts = {}) {
    if (!this.onProjectContextTrigger || !projectId) return;
    try {
      const ret = this.onProjectContextTrigger(projectId, opts);
      if (ret && typeof ret.catch === 'function') {
        ret.catch((err) => log('warn', 'team.project_context_trigger', { projectId, message: err?.message || String(err) }));
      }
    } catch (err) {
      log('warn', 'team.project_context_trigger', { projectId, message: err?.message || String(err) });
    }
  }

  trackPendingManualModelName(name, active = true) {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (active) this.pendingManualModelNames.add(clean);
    else this.pendingManualModelNames.delete(clean);
  }

  hasManualModelOverride(session, member = null) {
    if (!session) return false;
    const sid = sessionProjectIdentity(session);
    if (sid && (this.manualModelOverrides.has(sid) || this.pendingManualModelNames.has(sid))) return true;
    if (member?.manualModelOverride) return true;
    if (session.tmuxSession && this.pendingManualModelNames.has(session.tmuxSession)) return true;
    if (session.name && this.pendingManualModelNames.has(session.name)) return true;
    return false;
  }

  trackPendingSupervisorName(name, active = true) {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (active) this.pendingSupervisorNames.add(clean);
    else this.pendingSupervisorNames.delete(clean);
  }

  isCurrentProjectSupervisor(session, team) {
    if (!session || !team || !team.supervisorId) return false;
    const supId = String(team.supervisorId);
    const sid = sessionProjectIdentity(session);
    if (sid && sid === supId) return true;
    if (session.key && String(session.key) === supId) return true;
    if (session.logicalId && String(session.logicalId) === supId) return true;
    return false;
  }

  isActiveSupervisorWaiter(w, team) {
    if (!w || w.signal?.aborted || w.observerOnly) return false;
    return Boolean(w.callerSession && this.isCurrentProjectSupervisor(w.callerSession, team));
  }

  revokeStaleSupervisorWaiters(projectId, team = this.data.teams[projectId]) {
    const waiters = this.eventWaiters.get(projectId);
    if (!waiters || !waiters.size) return 0;
    const project = this.projectStore?.get?.(projectId);
    const lastSeq = this.eventSeq.get(projectId) || 0;
    let revoked = 0;
    for (const w of [...waiters]) {
      if (w.signal?.aborted) {
        w.cleanup();
        continue;
      }
      if (!w.observerOnly && !this.isActiveSupervisorWaiter(w, team)) {
        w.cleanup();
        w.resolve({
          ok: true,
          projectId,
          projectName: project?.name || '',
          superseded: true,
          outOfBand: true,
          lastSeq,
          events: [],
          snapshot: this.buildWaitSnapshot(projectId),
        });
        revoked += 1;
      }
    }
    return revoked;
  }

  isLeadSession(session, teamHint = null) {
    if (!session) return false;
    const sid = sessionProjectIdentity(session);
    const sName = String(session.name || '').trim();
    const sTmux = String(session.tmuxSession || '').trim();
    if (sid && this.pendingSupervisorNames.has(sid)) return true;
    if (sTmux && this.pendingSupervisorNames.has(sTmux)) return true;
    if (sName && this.pendingSupervisorNames.has(sName)) return true;
    const sessProjId = this.projectStore?.resolveForSession?.(session)?.projectId || '';
    const matchesLead = (t) => {
      if (!t || !t.supervisorId) return false;
      if (t.projectId && sessProjId && t.projectId !== sessProjId) return false;
      if (sid && sid === t.supervisorId) return true;
      const supName = String(t.members?.[t.supervisorId]?.name || '').trim();
      return Boolean(supName && (supName === sName || supName === sTmux));
    };
    if (matchesLead(teamHint)) return true;
    for (const t of Object.values(this.data.teams || {})) {
      if (matchesLead(t)) return true;
    }
    return false;
  }

  syncSupervisorIdIfDrifted(projectId, team, session, sid) {
    if (!team || !team.supervisorId || !session) return false;
    if (sid && sid === team.supervisorId) return true;
    const sProjId = this.projectStore?.resolveForSession?.(session)?.projectId || '';
    if (projectId && sProjId && sProjId !== projectId) return false;
    const sKey = String(session.key || '').trim();
    const sPaneInstanceId = extractSessionPaneInstanceId(session);
    const sName = String(session.name || '').trim();
    const sTmux = String(session.tmuxSession || '').trim();
    const liveConvId = extractSessionConversationId(session);
    const supRec = team.members?.[team.supervisorId] || null;
    const supPaneInstanceId = String(supRec?.spawnPaneInstanceId || '').trim();
    // Fail-closed: NEVER hijack supervisorId by name/tmux or bare paneId reuse alone (even if old Supervisor is offline).
    // Only allow migration on matching sessionKey + paneInstanceId, stable conversationId, or an explicitly authorized handoff/spawn.
    const keyMatched = Boolean(
      supRec?.spawnSessionKey && sKey && supRec.spawnSessionKey === sKey
      && supPaneInstanceId && sPaneInstanceId && supPaneInstanceId === sPaneInstanceId,
    );
    const convMatched = Boolean(supRec?.conversationId && liveConvId && supRec.conversationId === liveConvId);
    const authorizedPending = Boolean(
      (sid && this.pendingSupervisorNames.has(sid))
      || (sTmux && this.pendingSupervisorNames.has(sTmux))
      || (sName && this.pendingSupervisorNames.has(sName)),
    );
    if (!keyMatched && !convMatched && !authorizedPending) return false;
    const oldSupLive = this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId });
    if (oldSupLive && oldSupLive.key !== session.key && !convMatched && !authorizedPending) return false;
    if (sid && sid !== team.supervisorId) {
      const oldSupId = team.supervisorId;
      team.supervisorId = sid;
      if (team.members?.[oldSupId]) {
        const prevSup = team.members[oldSupId];
        const existingTarget = team.members[sid] || {};
        team.members[sid] = {
          ...existingTarget,
          ...prevSup,
          id: sid,
          role: 'Supervisor',
          name: session.name || prevSup.name,
          agent: session.kind || prevSup.agent || '',
          cwd: session.cwd || prevSup.cwd || '',
          conversationId: liveConvId || prevSup.conversationId || '',
          spawnSessionKey: sKey || prevSup.spawnSessionKey || '',
          spawnPaneInstanceId: sPaneInstanceId || prevSup.spawnPaneInstanceId || '',
          spawnTmuxSession: sTmux || prevSup.spawnTmuxSession || '',
          migratedFromSid: oldSupId,
        };
        delete team.members[oldSupId];
      }
      if (this.manualModelOverrides.has(oldSupId)) {
        this.manualModelOverrides.delete(oldSupId);
        this.manualModelOverrides.add(sid);
        this.data.manualModelOverrides = [...this.manualModelOverrides];
      }
      for (const c of team.councils || []) {
        if (!c || (c.status !== 'open' && c.status !== 'escalated')) continue;
        if (c.leadId === oldSupId) {
          c.leadId = sid;
          if (session.name) c.leadName = session.name;
        }
      }
      if (projectId) {
        this.projectStore?.assign?.(session, projectId);
        this.changed(projectId);
      }
    }
    return true;
  }

  matchesMemberSpawnCredentials(oldRec, live) {
    if (!oldRec || !live) return false;
    const recKey = String(oldRec.spawnSessionKey || '').trim();
    const liveKey = String(live.key || '').trim();
    const recPaneInstanceId = String(oldRec.spawnPaneInstanceId || '').trim();
    const livePaneInstanceId = extractSessionPaneInstanceId(live);
    if (recKey && liveKey && recKey === liveKey) {
      // Bare paneId reuse is NEVER sufficient: require matching pane instance lifecycle.
      if (recPaneInstanceId && livePaneInstanceId && recPaneInstanceId === livePaneInstanceId) {
        return true;
      }
    }
    if (oldRec.spawnedBy !== 'supervisor') return false;
    if (oldRec.retired) return false;
    const authRebindKey = String(oldRec.authorizedRebindKey || '').trim();
    const authRebindInstance = String(oldRec.authorizedRebindPaneInstanceId || '').trim();
    if (
      authRebindKey && liveKey && authRebindKey === liveKey
      && (!authRebindInstance || (livePaneInstanceId && authRebindInstance === livePaneInstanceId))
    ) {
      return true;
    }
    const recConvId = String(oldRec.conversationId || '').trim();
    const liveConvId = extractSessionConversationId(live);
    if (recConvId && liveConvId && recConvId === liveConvId) {
      return true;
    }
    // Fail-closed: NEVER migrate spawnedBy:'supervisor' across different pane instances or by tmuxSession+cwd alone!
    return false;
  }

  matchesRetiredMemberInstance(member, live, sid = '') {
    if (!member || !live) return false;
    const recKey = String(member.spawnSessionKey || '').trim();
    const liveKey = String(live.key || '').trim();
    const recPaneInstanceId = String(member.spawnPaneInstanceId || '').trim();
    const livePaneInstanceId = extractSessionPaneInstanceId(live);
    if (
      recKey && liveKey && recKey === liveKey
      && recPaneInstanceId && livePaneInstanceId && recPaneInstanceId === livePaneInstanceId
    ) {
      return true;
    }
    // Fail-closed: a retired orphan must match BOTH spawnSessionKey and spawnPaneInstanceId.
    // Never match by name, conversationId or sid identity alone: a human-resumed session
    // can reuse any of those on a brand-new pane instance.
    return false;
  }

  findRetiredMemberOrphan(team, sid, member, { projectId = '' } = {}) {
    if (!member || !member.retired) return null;
    const candidates = [];
    const recKey = String(member.spawnSessionKey || '').trim();
    if (recKey) {
      const byKey = this.router?.registry?.sessions?.get?.(recKey) || null;
      if (byKey) candidates.push(byKey);
    }
    for (const sess of this.liveSessions()) {
      if (sess && !candidates.includes(sess)) candidates.push(sess);
    }
    for (const live of candidates) {
      if (!this.matchesRetiredMemberInstance(member, live, sid)) continue;
      if (projectId) {
        const assigned = this.projectStore?.resolveForSession?.(live)?.projectId || '';
        if (assigned && assigned !== projectId) continue;
      }
      return live;
    }
    return null;
  }

  syncMemberIdentityIfDrifted(team, liveSession, { projectId = '' } = {}) {
    if (!team || !team.members || !liveSession) return false;
    const newSid = sessionProjectIdentity(liveSession);
    if (!newSid || newSid === team.supervisorId) return false;
    const existingTarget = team.members[newSid];
    if (existingTarget && (existingTarget.spawnedBy === 'supervisor' || existingTarget.spawnSessionKey || existingTarget.migratedFromSid)) {
      return false;
    }
    const pid = projectId || team.projectId || '';
    const liveAll = this.liveSessions();
    const livePaneInstanceId = extractSessionPaneInstanceId(liveSession);
    for (const [oldSid, oldRec] of Object.entries(team.members)) {
      if (!oldRec || oldSid === newSid || oldSid === team.supervisorId || oldRec.isReviewer) continue;
      if (!this.matchesMemberSpawnCredentials(oldRec, liveSession)) continue;
      // Fail-closed: if target record already exists as user-owned and has conflicting provenance, refuse to overwrite/downgrade.
      if (existingTarget && existingTarget.spawnedBy === 'user') {
        const targetInstance = String(existingTarget.spawnPaneInstanceId || '').trim();
        const oldInstance = String(oldRec.spawnPaneInstanceId || '').trim();
        const targetConv = String(existingTarget.conversationId || '').trim();
        const oldConv = String(oldRec.conversationId || '').trim();
        const provenanceConflict = Boolean(
          (targetInstance && oldInstance && targetInstance !== oldInstance)
          || (targetConv && oldConv && targetConv !== oldConv)
          || (existingTarget.createdAt && oldRec.spawnedAt && Number(existingTarget.createdAt) < Number(oldRec.spawnedAt)),
        );
        if (provenanceConflict) continue;
      }
      const otherOwner = liveAll.find((s) => s && s.key !== liveSession.key && sessionProjectIdentity(s) === oldSid);
      if (otherOwner) continue;
      const liveConvId = extractSessionConversationId(liveSession);
      const targetTakeover = Boolean(existingTarget?.humanTakeover);
      const mergedTakeover = targetTakeover || Boolean(oldRec.humanTakeover);
      const mergedTakeoverAt = targetTakeover
        ? (Number(existingTarget.humanTakeoverAt || 0) || Number(oldRec.humanTakeoverAt || 0))
        : Number(oldRec.humanTakeoverAt || 0);
      const migrated = {
        ...oldRec,
        id: newSid,
        name: liveSession.name || liveSession.tmuxSession || oldRec.name,
        agent: liveSession.kind || oldRec.agent || '',
        cwd: liveSession.cwd || oldRec.cwd || '',
        conversationId: liveConvId || oldRec.conversationId || '',
        spawnedBy: oldRec.spawnedBy,
        humanTakeover: mergedTakeover,
        humanTakeoverAt: mergedTakeoverAt,
        retirePending: mergedTakeover ? false : Boolean(oldRec.retirePending),
        worktree: oldRec.worktree || '',
        worktreePath: oldRec.worktreePath || '',
        role: oldRec.role || '',
        lastAssignedTaskId: oldRec.lastAssignedTaskId || '',
        spawnSessionKey: liveSession.key || oldRec.spawnSessionKey || '',
        spawnPaneInstanceId: livePaneInstanceId || oldRec.spawnPaneInstanceId || '',
        spawnTmuxSession: liveSession.tmuxSession || oldRec.spawnTmuxSession || '',
        spawnedAt: oldRec.spawnedAt || 0,
        migratedFromSid: oldSid,
      };
      team.members[newSid] = migrated;
      delete team.members[oldSid];
      for (const t of team.tasks || []) {
        if (t.assigneeId === oldSid) t.assigneeId = newSid;
        if (t.deliverToId === oldSid) t.deliverToId = newSid;
      }
      if (pid) {
        const oldTimerKey = this.retireTimerKey(pid, oldSid);
        const oldTimerEntry = this.retireTimers.get(oldTimerKey);
        if (oldTimerEntry) {
          clearTimeout(oldTimerEntry?.timer || oldTimerEntry);
          this.retireTimers.delete(oldTimerKey);
          if (!mergedTakeover) {
            const newTimerKey = this.retireTimerKey(pid, newSid);
            const reason = oldTimerEntry?.reason || '任务完成且无后续待办';
            const allowStaleTasks = Boolean(oldTimerEntry?.allowStaleTasks);
            const delay = Number.isFinite(Number(oldTimerEntry?.dueAt))
              ? Math.max(0, Number(oldTimerEntry.dueAt) - Date.now())
              : this.defaultRetireGraceMs;
            const timer = setTimeout(() => {
              this.retireTimers.delete(newTimerKey);
              this.retireWorker(pid, newSid, { reason, auto: true, actor: 'system', allowStaleTasks }).catch((err) => {
                log('info', 'team.auto_retire_skip', { projectId: pid, sid: newSid, message: err.message });
              });
            }, delay);
            timer.unref?.();
            this.retireTimers.set(newTimerKey, { timer, reason, dueAt: Date.now() + delay, allowStaleTasks });
          }
        }
        if (mergedTakeover) {
          this.cancelAutoRetire(pid, newSid);
        }
      }
      if (this.manualModelOverrides.has(oldSid)) {
        this.manualModelOverrides.delete(oldSid);
        this.manualModelOverrides.add(newSid);
        this.data.manualModelOverrides = [...this.manualModelOverrides];
      }
      if (pid) {
        this.projectStore?.assign?.(liveSession, pid);
        this.changed(pid);
      } else {
        this.save();
      }
      log('info', 'team.member_identity_migrated', { projectId: pid, from: oldSid, to: newSid, name: migrated.name });
      return true;
    }
    return false;
  }

  withCouncilLock(lockKey, fn) {
    const key = String(lockKey || '').trim();
    if (!key) return Promise.resolve().then(fn);
    const prev = this.councilLocks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (this.councilLocks.get(key) === tail) this.councilLocks.delete(key);
    });
    this.councilLocks.set(key, tail);
    return run;
  }

  clearCouncilNudgeTimers(councilId, projectId = '') {
    if (!councilId) return;
    const prefix = `${councilId}:`;
    for (const [k, timer] of this.verdictNudgeTimers) {
      if (k === councilId || k.startsWith(prefix)) {
        clearTimeout(timer);
        this.verdictNudgeTimers.delete(k);
      }
    }
    const scopedPeerKey = projectId ? `${projectId}:${councilId}` : '';
    for (const [k, timer] of this.peerDegradeTimers) {
      if ((scopedPeerKey && k === scopedPeerKey) || k === councilId || (!projectId && k.endsWith(`:${councilId}`))) {
        clearTimeout(timer);
        this.peerDegradeTimers.delete(k);
      }
    }
  }

  isLeadOrReviewerSession(session, teamHint = null) {
    if (!session) return false;
    if (this.isLeadSession(session, teamHint)) return true;
    const sid = sessionProjectIdentity(session);
    const sName = String(session.name || '').trim();
    const sTmux = String(session.tmuxSession || '').trim();
    if (sid && this.pendingReviewerNames.has(sid)) return true;
    if (sTmux && this.pendingReviewerNames.has(sTmux)) return true;
    if (sName && this.pendingReviewerNames.has(sName)) return true;
    if (teamHint && this.isCouncilReviewer(teamHint, sid, session)) return true;
    for (const t of Object.values(this.data.teams || {})) {
      if (t && this.isCouncilReviewer(t, sid, session)) return true;
    }
    return false;
  }

  markManualModelOverride(session, { model = '', effort = '' } = {}) {
    if (!session) return;
    const sid = sessionProjectIdentity(session);
    if (!sid) return;
    const eff = String(effort || '').trim().toLowerCase();
    const rawModel = String(model || '').trim();
    const isLead = this.isLeadSession(session);
    const isHighChoice = eff === 'high'
      || (!eff && /(?:^|[\s·(-])high(?:$|[\s·)-])/i.test(rawModel));
    const isAboveMediumChoice = isEffortAboveMedium(eff)
      || (!eff && /(?:^|[\s·(-])(xhigh|high|max)(?:$|[\s·)-])/i.test(rawModel));
    const nextModel = rawModel || String(session.model || '').trim();
    const nextEffort = eff || String(session.effort || '').trim().toLowerCase();
    const shouldOverride = (isLead && session.kind === 'agy')
      ? needsSupervisorAgyAlign({ kind: 'agy', model: nextModel, effort: nextEffort })
      : (isLead ? !isHighChoice : isAboveMediumChoice);
    const had = this.manualModelOverrides.has(sid);
    if (shouldOverride) this.manualModelOverrides.add(sid);
    else this.manualModelOverrides.delete(sid);
    this.data.manualModelOverrides = [...this.manualModelOverrides];
    let dirty = had !== shouldOverride;
    const found = this.resolveTeamForSession(session);
    if (found?.team?.members?.[sid]) {
      found.team.members[sid].manualModelOverride = shouldOverride;
      dirty = true;
    }
    if (dirty) this.save();
  }

  hasSupervisor(projectId) {
    return Boolean(projectId && this.data.teams[projectId]?.supervisorId);
  }

  defaultLeaderAgyModel() {
    return DEFAULT_LEADER_AGY_MODEL;
  }

  defaultLeaderEffort({ agent = '' } = {}) {
    const norm = String(agent || '').trim().toLowerCase();
    if (norm === 'agy' || norm === 'claude') return DEFAULT_LEADER_EFFORT;
    return '';
  }

  defaultWorkerAgyModel({ isSupervisor = false, isReviewer = false } = {}) {
    if (isSupervisor) return DEFAULT_LEADER_AGY_MODEL;
    if (isReviewer) return '';
    return DEFAULT_WORKER_AGY_MODEL;
  }

  defaultNonLeadEffort({ agent = '', isSupervisor = false, isReviewer = false } = {}) {
    if (isSupervisor) return this.defaultLeaderEffort({ agent });
    if (isReviewer) return '';
    const norm = String(agent || '').trim().toLowerCase();
    if (norm === 'agy' || norm === 'claude') return DEFAULT_NON_LEAD_EFFORT;
    return '';
  }

  async ensureSupervisorAgyModel(projectId, session, { waitAfterMs = 0, ignoreQueue = false } = {}) {
    if (!session || session.dormant || session.kind !== 'agy') return false;
    const team = projectId ? this.data.teams[projectId] : null;
    const sid = sessionProjectIdentity(session);
    if (!sid) return false;
    if (!this.isLeadSession(session, team)) return false;
    const member = team?.members?.[sid] || this.resolveTeamForSession(session)?.team?.members?.[sid] || null;
    if (this.hasManualModelOverride(session, member)) return false;
    if (session.status === 'working' || session.status === 'blocked') return false;
    if (!ignoreQueue && this.hasPendingQueue?.(session)) return false;
    if (!needsSupervisorAgyAlign(session)) return false;
    if (this.modelSwitchInflight.has(session.key)) return this.modelSwitchInflight.get(session.key);
    const lastAt = this.modelDowngradeAt.get(session.key) || 0;
    if (Date.now() - lastAt < MODEL_DOWNGRADE_COOLDOWN_MS) return false;

    const work = (async () => {
      if (typeof this.router?.tmux?.capture === 'function') {
        const screen = await this.router.tmux.capture(session.key).catch(() => '');
        const bar = parseAgyStatusBar(screen);
        // Require the agy TUI status bar to be rendered and idle (`? for shortcuts`), never blindly
        // inject `/model` into a booting pane (which would preempt a queued `-i` launch prompt).
        if (!bar || bar.state !== 'ready') return false;
        if (bar.effort) session.effort = bar.effort;
        if (bar.display) session.model = bar.display;
        // Only skip when the pane is truly on a non-Helium high model; Helium high must still promote to Neon high.
        if (!needsSupervisorAgyAlign(session)) return false;
        if (findDialog(screen) || hasAgyPromptDraft(screen)) return false;
      }
      if (session.dormant) return false;
      if (!this.isLeadSession(session, team)) return false;
      if (this.hasManualModelOverride(session, member)) return false;
      if (session.status === 'working' || session.status === 'blocked') return false;
      if (!ignoreQueue && this.hasPendingQueue?.(session)) return false;
      const target = resolveAgyHighTarget(session);
      if (!target) return false;
      this.modelDowngradeAt.set(session.key, Date.now());
      await this.router.tmux.sendText(session.key, target.command, { keys: true });
      session.model = target.display || DEFAULT_LEADER_AGY_DISPLAY;
      session.effort = DEFAULT_LEADER_EFFORT;
      log('info', 'team.leader_model_high', { projectId: projectId || '', session: session.name, command: target.command, model: target.model || session.model });
      if (waitAfterMs > 0) await sleep(waitAfterMs);
      return true;
    })();
    this.modelSwitchInflight.set(session.key, work);
    try {
      return await work;
    } finally {
      if (this.modelSwitchInflight.get(session.key) === work) this.modelSwitchInflight.delete(session.key);
    }
  }

  async ensureWorkerAgyModel(projectId, session, { waitAfterMs = 0, ignoreTakeover = false, ignoreQueue = false } = {}) {
    if (!session || session.dormant || session.kind !== 'agy') return false;
    const team = projectId ? this.data.teams[projectId] : null;
    const sid = sessionProjectIdentity(session);
    if (!sid) return false;
    if (this.isLeadOrReviewerSession(session, team)) return false;
    const member = team?.members?.[sid] || this.resolveTeamForSession(session)?.team?.members?.[sid] || null;
    if (this.hasManualModelOverride(session, member)) return false;
    if (!ignoreTakeover && member?.humanTakeover) return false;
    if (session.status === 'working' || session.status === 'blocked') return false;
    if (!ignoreQueue && this.hasPendingQueue?.(session)) return false;
    if (!isAgyAboveMedium(session)) return false;
    if (this.modelSwitchInflight.has(session.key)) return this.modelSwitchInflight.get(session.key);
    const lastAt = this.modelDowngradeAt.get(session.key) || 0;
    if (Date.now() - lastAt < MODEL_DOWNGRADE_COOLDOWN_MS) return false;

    const work = (async () => {
      if (typeof this.router?.tmux?.capture === 'function') {
        const screen = await this.router.tmux.capture(session.key).catch(() => '');
        const bar = parseAgyStatusBar(screen);
        // Require the agy TUI status bar to be rendered and idle (`? for shortcuts`), never blindly
        // inject `/model` into a booting pane (which would preempt a queued `-i` launch prompt).
        if (!bar || bar.state !== 'ready') return false;
        if (bar.effort) {
          session.effort = bar.effort;
          if (bar.display) session.model = bar.display;
          if (!isEffortAboveMedium(bar.effort)) return false;
        }
        if (findDialog(screen) || hasAgyPromptDraft(screen)) return false;
      }
      if (session.dormant) return false;
      // Re-check role, override, status & queue right before sending in case state changed while capturing
      if (this.isLeadOrReviewerSession(session, team)) return false;
      if (this.hasManualModelOverride(session, member)) return false;
      if (session.status === 'working' || session.status === 'blocked') return false;
      if (!ignoreQueue && this.hasPendingQueue?.(session)) return false;
      const target = resolveAgyMediumTarget(session);
      this.modelDowngradeAt.set(session.key, Date.now());
      await this.router.tmux.sendText(session.key, target.command, { keys: true });
      session.model = target.display || DEFAULT_WORKER_AGY_DISPLAY;
      session.effort = DEFAULT_WORKER_AGY_EFFORT;
      log('info', 'team.non_lead_model_medium', { projectId: projectId || '', session: session.name, command: target.command, model: target.model || session.model });
      if (waitAfterMs > 0) await sleep(waitAfterMs);
      return true;
    })();
    this.modelSwitchInflight.set(session.key, work);
    try {
      return await work;
    } finally {
      if (this.modelSwitchInflight.get(session.key) === work) this.modelSwitchInflight.delete(session.key);
    }
  }

  async ensureWorkerAgyModelForSession(session, opts = {}) {
    if (!session || session.kind !== 'agy') return false;
    const found = this.resolveTeamForSession(session);
    if (this.isLeadSession(session, found?.team || null)) {
      return needsSupervisorAgyAlign(session) ? this.ensureSupervisorAgyModel(found?.projectId || '', session, opts) : false;
    }
    if (!isAgyAboveMedium(session)) return false;
    if (this.isLeadOrReviewerSession(session, found?.team || null)) return false;
    return this.ensureWorkerAgyModel(found?.projectId || '', session, opts);
  }

  async syncProjectWorkerModels(projectId) {
    const team = projectId ? this.data.teams[projectId] : null;
    let switched = 0;
    for (const s of this.liveSessions()) {
      if (s.kind !== 'agy' || s.dormant) continue;
      const proj = this.projectStore?.resolveForSession?.(s);
      const sid = sessionProjectIdentity(s);
      if (projectId) {
        if (proj?.projectId && proj.projectId !== projectId) continue;
        if (!proj?.projectId && this.isSessionExplicitlyDetached(sid)) continue;
        if (proj?.projectId !== projectId && !team?.members?.[sid]) continue;
      }
      if (this.isLeadSession(s, team)) {
        if (!needsSupervisorAgyAlign(s)) continue;
        try {
          if (await this.ensureSupervisorAgyModel(projectId || '', s)) switched += 1;
        } catch (err) {
          log('warn', 'team.leader_model_sync', { projectId, session: s.name, message: err.message });
        }
        continue;
      }
      if (!isAgyAboveMedium(s) || this.isLeadOrReviewerSession(s, team)) continue;
      try {
        if (await this.ensureWorkerAgyModel(projectId || '', s)) switched += 1;
      } catch (err) {
        log('warn', 'team.worker_model_sync', { projectId, session: s.name, message: err.message });
      }
    }
    return switched;
  }

  async syncAllSupervisedWorkerModels() {
    let total = 0;
    for (const s of this.liveSessions()) {
      if (s.kind !== 'agy') continue;
      if (this.isLeadSession(s)) {
        if (!needsSupervisorAgyAlign(s)) continue;
        try {
          if (await this.ensureWorkerAgyModelForSession(s)) total += 1;
        } catch (err) {
          log('warn', 'team.leader_model_sync', { session: s.name, message: err.message });
        }
        continue;
      }
      if (!isAgyAboveMedium(s) || this.isLeadOrReviewerSession(s)) continue;
      try {
        if (await this.ensureWorkerAgyModelForSession(s)) total += 1;
      } catch (err) {
        log('warn', 'team.non_lead_model_sync', { session: s.name, message: err.message });
      }
    }
    return total;
  }

  load() {
    if (!this.file) return;
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this._loadCorrupt = false;
        this._loadError = '';
        return;
      }
      this._loadCorrupt = true;
      this._loadError = err?.message || String(err);
      log('error', 'team.load_corrupt', { file: this.file, message: this._loadError });
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      this._loadCorrupt = false;
      this._loadError = '';
      this.manualModelOverrides.clear();
      this.data.manualModelOverrides = Array.isArray(parsed?.manualModelOverrides)
        ? [...new Set(parsed.manualModelOverrides.filter(Boolean).map(String))]
        : [];
      for (const sid of this.data.manualModelOverrides) this.manualModelOverrides.add(sid);
      this.data.sessionAutoruns = {};
      if (parsed?.sessionAutoruns && typeof parsed.sessionAutoruns === 'object') {
        for (const [sid, rawAr] of Object.entries(parsed.sessionAutoruns)) {
          if (sid && rawAr && typeof rawAr === 'object') {
            this.data.sessionAutoruns[sid] = normalizeAutorunState(rawAr);
          }
        }
      }
      if (parsed && typeof parsed.teams === 'object' && parsed.teams) {
        this.data.teams = parsed.teams;
        for (const t of Object.values(this.data.teams)) {
          if (!t.members || typeof t.members !== 'object') t.members = {};
          if (!Array.isArray(t.tasks)) t.tasks = [];
          if (!Array.isArray(t.feed)) t.feed = [];
          if (!Array.isArray(t.escalations)) t.escalations = [];
          if (!Array.isArray(t.councils)) t.councils = [];
          if (!Array.isArray(t.ledger)) t.ledger = [];
          if (!Array.isArray(t.pendingDispatches)) t.pendingDispatches = [];
          if (!Array.isArray(t.deliveredDispatchIds)) t.deliveredDispatchIds = [];
          if (!Array.isArray(t.deferredHandoffEvents)) t.deferredHandoffEvents = [];
          if (!t.supervisorDrift || typeof t.supervisorDrift !== 'object') t.supervisorDrift = null;
          t.autorun = normalizeAutorunState(t.autorun);
          if (typeof t.reviewerModel !== 'string' || !t.reviewerModel.trim()) t.reviewerModel = DEFAULT_REVIEWER_MODEL;
          if (!Number.isFinite(Number(t.councilMaxRounds)) || Number(t.councilMaxRounds) < 1) t.councilMaxRounds = DEFAULT_COUNCIL_MAX_ROUNDS;
          if (!Number.isFinite(Number(t.nextCouncilSeq)) || t.nextCouncilSeq < 1) t.nextCouncilSeq = t.councils.length + 1;
          if (!VALID_AUTO_COUNCIL_MODES.has(t.autoCouncilMode)) {
            t.autoCouncilMode = t.autoCouncil === false ? 'off' : DEFAULT_AUTO_COUNCIL_MODE;
          }
          t.autoCouncil = t.autoCouncilMode !== 'off';
          if (!Number.isFinite(Number(t.nextPropSeq)) || t.nextPropSeq < 1) t.nextPropSeq = 1;
          if (t.activeProposition && typeof t.activeProposition !== 'object') t.activeProposition = null;
          if (typeof t.autoDispatch !== 'boolean') t.autoDispatch = true;
          if (!Number.isFinite(Number(t.maxAutoRounds))) t.maxAutoRounds = DEFAULT_MAX_AUTO_ROUNDS;
          if (!Number.isFinite(Number(t.nextTaskSeq)) || t.nextTaskSeq < 1) t.nextTaskSeq = t.tasks.length + 1;
          for (const tk of t.tasks) {
            if (!Array.isArray(tk.artifacts)) tk.artifacts = [];
            if (typeof tk.evidence !== 'string') tk.evidence = '';
            if (!Number.isFinite(Number(tk.unblockedAt))) tk.unblockedAt = 0;
          }
          // Fail-closed: legacy/unknown member records default strictly to 'user' (never infer 'supervisor' by name).
          for (const [sid, m] of Object.entries(t.members)) {
            if (!m || typeof m !== 'object') continue;
            if (m.spawnedBy !== 'supervisor' && m.spawnedBy !== 'user') {
              m.spawnedBy = 'user';
            }
            if (typeof m.retired !== 'boolean') m.retired = false;
            if (m.manualModelOverride) this.manualModelOverrides.add(sid);
          }
          ensureSwarmContainers(t);
          // Sanitize legacy persisted stall alerts before any snapshot/save can expose them.
          for (let i = 0; i < t.swarmEvents.length; i += 1) {
            if (t.swarmEvents[i]?.kind === 'stall_alert') {
              t.swarmEvents[i] = sanitizeStallAlertEvent(t.swarmEvents[i]);
            }
          }
          if (!t.modelSwitchState || typeof t.modelSwitchState !== 'object' || Array.isArray(t.modelSwitchState)) {
            t.modelSwitchState = new ModelSwitchController().serialize();
          } else {
            // Deep-scrub legacy prompt-keyed counter tables on load so they never survive snapshot/save.
            const scrubLegacyCounts = (node) => {
              if (!node || typeof node !== 'object') return;
              if (Array.isArray(node)) {
                for (const item of node) scrubLegacyCounts(item);
                return;
              }
              delete node.turnCounts;
              delete node.turnToolCounts;
              for (const value of Object.values(node)) scrubLegacyCounts(value);
            };
            scrubLegacyCounts(t.modelSwitchState.sessions);
            // Rebuild legacy lastStall via whitelist so raw commands/credentials never survive load.
            const sessions = t.modelSwitchState.sessions;
            if (sessions && typeof sessions === 'object' && !Array.isArray(sessions)) {
              for (const sess of Object.values(sessions)) {
                if (!sess || typeof sess !== 'object' || Array.isArray(sess)) continue;
                if (Object.prototype.hasOwnProperty.call(sess, 'lastStall')) {
                  sess.lastStall = sanitizeLastStall(sess.lastStall);
                }
              }
            }
          }
        }
      }
      this.data.manualModelOverrides = [...this.manualModelOverrides];
    } catch (err) {
      this._loadCorrupt = true;
      this._loadError = err?.message || String(err);
      log('error', 'team.load_parse_corrupt', { file: this.file, message: this._loadError });
    }
  }

  compactTeamData() {
    for (const team of Object.values(this.data.teams || {})) {
      if (!team) continue;
      // Keep full descriptions for active tasks and the 15 most recent done tasks; trim older done descriptions.
      const doneTasks = (team.tasks || []).filter((t) => t && (t.status === 'done' || t.status === 'cancelled'));
      if (doneTasks.length > 15) {
        const oldDone = doneTasks.slice(0, doneTasks.length - 15);
        for (const t of oldDone) {
          if (typeof t.description === 'string' && t.description.length > 260) {
            t.description = `${t.description.slice(0, 250)}…`;
          }
          if (typeof t.summary === 'string' && t.summary.length > 420) {
            t.summary = `${t.summary.slice(0, 410)}…`;
          }
        }
      }
      // Trim verbose turns/briefs on already-closed councils older than the 3 most recent closed councils.
      const closedCouncils = (team.councils || []).filter((c) => c && c.status !== 'open' && c.status !== 'escalated');
      if (closedCouncils.length > 3) {
        const oldClosed = closedCouncils.slice(0, closedCouncils.length - 3);
        for (const c of oldClosed) {
          if (typeof c.brief === 'string' && c.brief.length > 400) c.brief = `${c.brief.slice(0, 390)}…`;
          if (Array.isArray(c.turns)) {
            for (const tr of c.turns) {
              if (tr && typeof tr.content === 'string' && tr.content.length > 400) tr.content = `${tr.content.slice(0, 390)}…`;
              if (tr && typeof tr.text === 'string' && tr.text.length > 400) tr.text = `${tr.text.slice(0, 390)}…`;
            }
          }
        }
      }
    }
  }

  save() {
    if (this._loadCorrupt) {
      log('warn', 'team.save_blocked_corrupt_load', { file: this.file, error: this._loadError });
      return;
    }
    this._rev = (this._rev || 0) + 1;
    if (!this.file) return;
    this.compactTeamData();
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  syncBoardFile(projectId) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    if (!project?.rootCwd || !team) return '';
    const root = expandHome(project.rootCwd);
    if (!root || !fs.existsSync(root)) return '';
    try {
      const dir = path.join(root, '.fmux');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'TEAM_BOARD.md');
      const members = this.buildMembersSnapshot(projectId);
      const retiredMembers = this.buildRetiredMembersSnapshot(projectId);
      const md = renderTeamBoardMarkdown({ project, team, members, retiredMembers });
      fs.writeFileSync(file, md, 'utf8');
      this.syncLedgerFile(projectId);
      return file;
    } catch (err) {
      log('warn', 'team.sync_board', { projectId, message: err.message });
      return '';
    }
  }

  syncLedgerFile(projectId) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    if (!project?.rootCwd || !team) return '';
    const root = expandHome(project.rootCwd);
    if (!root || !fs.existsSync(root)) return '';
    try {
      const dir = path.join(root, '.fmux');
      const file = path.join(dir, 'LEDGER.md');
      if (!Array.isArray(team.ledger) || !team.ledger.length) {
        if (fs.existsSync(file)) fs.rmSync(file, { force: true });
        return '';
      }
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, renderProjectLedgerMarkdown({ project, ledger: team.ledger }), 'utf8');
      return file;
    } catch (err) {
      log('warn', 'team.sync_ledger', { projectId, message: err.message });
      return '';
    }
  }

  changed(projectId = '') {
    this.save();
    if (projectId) this.syncBoardFile(projectId);
    this.emit('changed', { projectId });
  }

  wire() {
    if (this.wired || !this.router?.registry) return;
    this.wired = true;
    this.onTurnEndBound = (session, turn) => {
      Promise.resolve(this.onWorkerTurnEnd(session, turn)).catch((err) => log('warn', 'team.turn_end', { message: err.message }));
    };
    this.onBlockedBound = (session) => {
      Promise.resolve(this.onWorkerBlocked(session)).catch((err) => log('warn', 'team.blocked', { message: err.message }));
    };
    this.onStatusBound = (session) => {
      if (!session) return;
      const found = this.resolveTeamForSession(session);
      if (found) {
        this.syncSupervisorIdIfDrifted(found.projectId, found.team, session, found.sid);
        this.syncMemberIdentityIfDrifted(found.team, session, { projectId: found.projectId });
      }
      if (session.status !== 'idle' && session.status !== 'background') return;
      Promise.resolve(this.ensureWorkerAgyModelForSession(session)).catch((err) => log('warn', 'team.worker_model_status', { message: err.message }));
      if (session.status === 'idle') {
        this.onSessionIdle(session);
      }
    };
    this.onAddedBound = (session) => {
      if (!session) return;
      const found = this.resolveTeamForSession(session);
      if (found) {
        this.syncSupervisorIdIfDrifted(found.projectId, found.team, session, found.sid);
        this.syncMemberIdentityIfDrifted(found.team, session, { projectId: found.projectId });
      }
      if (session.status !== 'idle' && session.status !== 'background') return;
      Promise.resolve(this.ensureWorkerAgyModelForSession(session)).catch((err) => log('warn', 'team.worker_model_added', { message: err.message }));
    };
    this.onRemovedBound = (session) => {
      if (!session?.key) return;
      this.blockedNotified.delete(session.key);
      this.modelDowngradeAt.delete(session.key);
    };
    this.router.registry.on('turn_end', this.onTurnEndBound);
    this.router.registry.on('blocked', this.onBlockedBound);
    this.router.registry.on('status', this.onStatusBound);
    this.router.registry.on('added', this.onAddedBound);
    this.router.registry.on('removed', this.onRemovedBound);
    if (this.modelSyncDelayMs >= 0) {
      this.startupModelSyncTimer = setTimeout(() => {
        this.startupModelSyncTimer = null;
        this.syncAllSupervisedWorkerModels().catch((err) => log('warn', 'team.startup_model_sync', { message: err.message }));
        this.sweepPendingRetires();
      }, this.modelSyncDelayMs);
      this.startupModelSyncTimer.unref?.();
    }
    if (this.watchdogIntervalMs > 0) {
      this.watchdogTimer = setInterval(() => {
        this.runWatchdog().catch((err) => log('warn', 'team.watchdog', { message: err.message }));
      }, this.watchdogIntervalMs);
      this.watchdogTimer.unref?.();
    }
  }

  close() {
    for (const buf of this.wakeupBuffers.values()) clearTimeout(buf.timer);
    this.wakeupBuffers.clear();
    for (const t of this.idleFlushTimers.values()) clearTimeout(t);
    this.idleFlushTimers.clear();
    this.pendingNotices.clear();
    this.supervisorObservations.clear();
    for (const waiters of this.eventWaiters.values()) {
      for (const w of waiters) {
        w.cleanup();
        w.resolve({ ok: true, closed: true, events: [] });
      }
    }
    this.eventWaiters.clear();
    for (const entry of this.retireTimers.values()) clearTimeout(entry?.timer || entry);
    this.retireTimers.clear();
    for (const timer of this.verdictNudgeTimers.values()) clearTimeout(timer);
    this.verdictNudgeTimers.clear();
    for (const timer of this.peerDegradeTimers.values()) clearTimeout(timer);
    this.peerDegradeTimers.clear();
    this.councilLocks.clear();
    this.manualCouncilInflight.clear();
    if (this.startupModelSyncTimer) {
      clearTimeout(this.startupModelSyncTimer);
      this.startupModelSyncTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.wired && this.router?.registry) {
      if (this.onTurnEndBound) this.router.registry.off?.('turn_end', this.onTurnEndBound);
      if (this.onBlockedBound) this.router.registry.off?.('blocked', this.onBlockedBound);
      if (this.onStatusBound) this.router.registry.off?.('status', this.onStatusBound);
      if (this.onAddedBound) this.router.registry.off?.('added', this.onAddedBound);
      if (this.onRemovedBound) this.router.registry.off?.('removed', this.onRemovedBound);
    }
    this.wired = false;
  }

  // ---- Project / Session Resolution ----

  ensureTeam(projectId) {
    const project = this.projectStore?.get?.(projectId);
    if (!project) throw new TeamError(404, `找不到 Project: ${projectId}`);
    let team = this.data.teams[project.id];
    if (!team) {
      team = {
        projectId: project.id,
        supervisorId: '',
        autoDispatch: true,
        autoCouncil: true,
        autoCouncilMode: DEFAULT_AUTO_COUNCIL_MODE,
        maxAutoRounds: DEFAULT_MAX_AUTO_ROUNDS,
        reviewerModel: DEFAULT_REVIEWER_MODEL,
        councilMaxRounds: DEFAULT_COUNCIL_MAX_ROUNDS,
        wakeupDebounceMs: this.defaultDebounceMs,
        members: {},
        nextTaskSeq: 1,
        nextCouncilSeq: 1,
        nextPropSeq: 1,
        activeProposition: null,
        supervisorDrift: null,
        tasks: [],
        councils: [],
        ledger: [],
        feed: [],
        escalations: [],
        pendingDispatches: [],
        deliveredDispatchIds: [],
        deferredHandoffEvents: [],
        autorun: defaultAutorunState(),
        evidence: [],
        evidenceUse: [],
        inbox: [],
        inboxCursors: {},
        swarmEvents: [],
        modelSwitchState: new ModelSwitchController().serialize(),
      };
      ensureSwarmContainers(team);
      this.data.teams[project.id] = team;
    } else {
      ensureSwarmContainers(team);
      if (!team.modelSwitchState || typeof team.modelSwitchState !== 'object' || Array.isArray(team.modelSwitchState)) {
        team.modelSwitchState = new ModelSwitchController().serialize();
      }
    }
    return { project, team };
  }

  getTeam(projectId) {
    return this.data.teams[projectId] || null;
  }

  liveSessions() {
    const ctx = this._projectSnapshotContext;
    if (ctx && Array.isArray(ctx.liveSessions)) return ctx.liveSessions;
    return this.router?.registry?.list ? this.router.registry.list() : [];
  }

  assertSessionInProject(projectId, session, action = '操作') {
    if (!projectId || !session) return;
    const sid = sessionProjectIdentity(session);
    const resolved = this.projectStore?.resolveForSession?.(session);
    const targetProjId = resolved?.projectId || '';
    if (targetProjId && targetProjId !== projectId) {
      const srcName = this.projectStore?.get?.(projectId)?.name || projectId;
      const dstName = this.projectStore?.get?.(targetProjId)?.name || targetProjId;
      throw new TeamError(
        403,
        `严格项目隔离拦截：会话「${session.name || sid}」属于项目「${dstName}」，禁止从项目「${srcName}」跨项目${action}。`,
      );
    }
  }

  isSessionExplicitlyDetached(sid) {
    if (!sid) return false;
    const ctx = this._projectSnapshotContext;
    if (ctx && ctx.assignments) return ctx.assignments[sid] === '__none__';
    if (!this.projectStore?.snapshot) return false;
    return this.projectStore.snapshot().assignments?.[sid] === '__none__';
  }

  findLiveSessionByIdOrRef(ref, { allowFuzzy = true, projectId = '', sessions = null } = {}) {
    const wanted = String(ref || '').trim();
    if (!wanted) return null;
    const all = Array.isArray(sessions) ? sessions : this.liveSessions();
    const matchesRef = (s) => (
      s.key === wanted
      || s.paneId === wanted
      || sessionProjectIdentity(s) === wanted
      || s.tmuxSession === wanted
      || s.name === wanted
    );
    if (projectId) {
      const team = this.data.teams[projectId];
      const inProj = all.filter((s) => {
        const res = this.projectStore?.resolveForSession?.(s);
        if (res?.projectId) return res.projectId === projectId;
        const sid = sessionProjectIdentity(s);
        if (this.isSessionExplicitlyDetached(sid)) return false;
        return Boolean(team && (team.supervisorId === sid || team.members?.[sid]));
      });
      const exactInProj = inProj.find(matchesRef);
      if (exactInProj) return exactInProj;
      if (allowFuzzy) {
        const lower = wanted.toLowerCase();
        const fuzzyInProj = inProj.filter((s) => String(s.name || '').toLowerCase().includes(lower) || String(s.tmuxSession || '').toLowerCase().includes(lower));
        if (fuzzyInProj.length === 1) return fuzzyInProj[0];
      }
      return null;
    }
    const byExact = all.find(matchesRef);
    if (byExact || !allowFuzzy) return byExact || null;
    try {
      return this.router.registry.resolve(wanted);
    } catch {
      return null;
    }
  }

  allProjects() {
    const ctx = this._projectSnapshotContext;
    if (ctx && Array.isArray(ctx.projects)) return ctx.projects;
    if (this.projectStore?.snapshot) return this.projectStore.snapshot().projects || [];
    if (this.projectStore?.list) return this.projectStore.list() || [];
    return [];
  }

  resolveProject({ projectRef = '', sessionRef = '', cwd = '' } = {}) {
    const projects = this.allProjects();
    const pref = String(projectRef || '').trim();
    if (pref) {
      const exact = projects.find((p) => p.id === pref || p.name.toLowerCase() === pref.toLowerCase());
      if (exact) return exact;
      throw new TeamError(404, `找不到匹配的 Project: ${pref}（严格项目隔离要求使用完整项目名或 ID）`);
    }
    if (sessionRef) {
      const s = this.findLiveSessionByIdOrRef(sessionRef, { allowFuzzy: false }) || this.findLiveSessionByIdOrRef(sessionRef);
      if (s) {
        const res = this.projectStore?.resolveForSession?.(s);
        if (res?.projectId) {
          const p = this.projectStore.get(res.projectId);
          if (p) return p;
        }
      }
      // Also match stored team member / supervisor identity even if session is momentarily offline
      for (const [pid, team] of Object.entries(this.data.teams)) {
        if (team.supervisorId === sessionRef || team.members?.[sessionRef]) {
          const p = this.projectStore?.get?.(pid);
          if (p) return p;
        }
        const byName = Object.values(team.members || {}).find((m) => m.name === sessionRef);
        if (byName) {
          const p = this.projectStore?.get?.(pid);
          if (p) return p;
        }
      }
    }
    if (cwd) {
      const norm = normDir(cwd);
      const gitRoot = norm ? resolveGitCommonRoot(norm) : '';
      let best = null;
      let bestLen = -1;
      for (const p of projects) {
        const root = normDir(p.rootCwd);
        if (!root || isBroadProjectRoot(root)) continue;
        if (norm && isSameOrInside(norm, root) && root.length > bestLen) {
          best = p;
          bestLen = root.length;
        } else if (gitRoot && isSameOrInside(gitRoot, root) && root.length > bestLen) {
          best = p;
          bestLen = root.length;
        }
      }
      if (best) return best;
    }
    if (!cwd) {
      const configured = Object.keys(this.data.teams)
        .map((pid) => this.projectStore?.get?.(pid))
        .filter(Boolean);
      if (configured.length === 1 && projects.length <= 1) return configured[0];
      if (projects.length === 1) return projects[0];
    } else if (projects.length === 1 && !projects[0].rootCwd) {
      return projects[0];
    }
    throw new TeamError(400, '无法自动推断所属 Project，请通过 --project <项目名或ID> 指定。');
  }

  resolveTeamForSession(session) {
    if (!session) return null;
    const sid = sessionProjectIdentity(session);
    const proj = this.projectStore?.resolveForSession?.(session);
    if (proj?.projectId) {
      return this.data.teams[proj.projectId]
        ? { projectId: proj.projectId, team: this.data.teams[proj.projectId], sid }
        : null;
    }
    if (this.isSessionExplicitlyDetached(sid)) return null;
    for (const [projectId, team] of Object.entries(this.data.teams)) {
      if (team.supervisorId === sid || team.members?.[sid]) {
        return { projectId, team, sid };
      }
      if (this.syncSupervisorIdIfDrifted(projectId, team, session, sid) || this.syncMemberIdentityIfDrifted(team, session, { projectId })) {
        return { projectId, team, sid };
      }
    }
    return null;
  }

  ensureMemberRecord(team, session, overrides = {}) {
    const sid = sessionProjectIdentity(session);
    if (!sid) return null;
    if (!team.members[sid]) {
      this.syncMemberIdentityIfDrifted(team, session, { projectId: team.projectId || '' });
    }
    const liveConvId = extractSessionConversationId(session);
    const prev = team.members[sid] || {
      id: sid,
      name: session.name || session.tmuxSession || sid,
      role: '',
      spawnedBy: 'user',
      agent: session.kind || '',
      cwd: session.cwd || '',
      conversationId: liveConvId || '',
      lastSummary: '',
      retired: false,
      retiredAt: 0,
      retireReason: '',
      humanTakeover: false,
      humanTakeoverAt: 0,
      lastAssignedTaskId: '',
      lastDispatchedAt: 0,
      lastReportedAt: 0,
      worktree: '',
      worktreePath: '',
      spawnSessionKey: '',
      spawnPaneInstanceId: '',
      spawnTmuxSession: '',
      spawnedAt: 0,
      migratedFromSid: '',
    };
    const next = {
      ...prev,
      name: session.name || session.tmuxSession || prev.name,
      agent: session.kind || prev.agent || '',
      cwd: session.cwd || prev.cwd || '',
      conversationId: liveConvId || prev.conversationId || '',
      retired: false,
      ...overrides,
    };
    if (next.spawnedBy !== 'supervisor' && next.spawnedBy !== 'user') next.spawnedBy = 'user';
    team.members[sid] = next;
    return next;
  }

  pushFeed(team, entry) {
    team.feed.push({
      id: uid('ev'),
      ts: Date.now(),
      type: entry.type || 'info',
      from: entry.from || 'system',
      to: entry.to || '',
      taskId: entry.taskId || '',
      text: cleanText(entry.text || '', 360),
      sessionKey: entry.sessionKey || '',
    });
    if (team.feed.length > MAX_FEED_ITEMS) {
      team.feed.splice(0, team.feed.length - MAX_FEED_ITEMS);
    }
  }

  renameSession(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return;
    let overrideRenamed = false;
    if (this.manualModelOverrides.has(oldName)) {
      this.manualModelOverrides.delete(oldName);
      this.manualModelOverrides.add(newName);
      this.data.manualModelOverrides = [...this.manualModelOverrides];
      overrideRenamed = true;
    }
    if (this.data.sessionAutoruns?.[oldName] && !this.data.sessionAutoruns[newName]) {
      this.data.sessionAutoruns[newName] = this.data.sessionAutoruns[oldName];
      delete this.data.sessionAutoruns[oldName];
      overrideRenamed = true;
    }
    let anyTeamDirty = false;
    for (const [pid, team] of Object.entries(this.data.teams)) {
      let dirty = false;
      const oldTimerKey = this.retireTimerKey(pid, oldName);
      const oldTimerEntry = this.retireTimers.get(oldTimerKey);
      if (oldTimerEntry) {
        clearTimeout(oldTimerEntry?.timer || oldTimerEntry);
        this.retireTimers.delete(oldTimerKey);
      }
      if (team.supervisorId === oldName) {
        team.supervisorId = newName;
        dirty = true;
      }
      if (team.members[oldName] && !team.members[newName]) {
        team.members[newName] = { ...team.members[oldName], id: newName, name: newName };
        delete team.members[oldName];
        dirty = true;
      }
      for (const m of Object.values(team.members)) {
        if (m.name === oldName) { m.name = newName; dirty = true; }
      }
      for (const t of team.tasks) {
        if (t.assigneeId === oldName) { t.assigneeId = newName; dirty = true; }
        if (t.assigneeName === oldName) { t.assigneeName = newName; dirty = true; }
        if (t.deliverToId === oldName) { t.deliverToId = newName; dirty = true; }
        if (t.deliverTo === oldName) { t.deliverTo = newName; dirty = true; }
      }
      for (const c of team.councils || []) {
        if (c.leadId === oldName) { c.leadId = newName; dirty = true; }
        if (c.leadName === oldName) { c.leadName = newName; dirty = true; }
        if (c.reviewerId === oldName) { c.reviewerId = newName; dirty = true; }
        if (c.reviewerName === oldName) { c.reviewerName = newName; dirty = true; }
        if (Array.isArray(c.reviewers)) {
          for (const r of c.reviewers) {
            if (r.id === oldName) { r.id = newName; dirty = true; }
            if (r.name === oldName) { r.name = newName; dirty = true; }
          }
        }
      }
      if (oldTimerEntry) {
        const newKey = this.retireTimerKey(pid, newName);
        const reason = oldTimerEntry?.reason || '任务完成且无后续待办';
        const allowStaleTasks = Boolean(oldTimerEntry?.allowStaleTasks);
        const delay = Number.isFinite(Number(oldTimerEntry?.dueAt))
          ? Math.max(0, Number(oldTimerEntry.dueAt) - Date.now())
          : this.defaultRetireGraceMs;
        const timer = setTimeout(() => {
          this.retireTimers.delete(newKey);
          this.retireWorker(pid, newName, { reason, auto: true, actor: 'system', allowStaleTasks }).catch((err) => {
            log('info', 'team.auto_retire_skip', { projectId: pid, sid: newName, message: err.message });
          });
        }, delay);
        timer.unref?.();
        this.retireTimers.set(newKey, { timer, reason, dueAt: Date.now() + delay, allowStaleTasks });
      }
      if (dirty) {
        anyTeamDirty = true;
        this.changed(pid);
      }
    }
    if (overrideRenamed && !anyTeamDirty) this.save();
  }

  deleteProject(projectId) {
    const buf = this.wakeupBuffers.get(projectId);
    if (buf) {
      clearTimeout(buf.timer);
      this.wakeupBuffers.delete(projectId);
    }
    const waiters = this.eventWaiters.get(projectId);
    if (waiters) {
      for (const w of waiters) {
        w.cleanup();
        w.resolve({ ok: true, closed: true, events: [] });
      }
      this.eventWaiters.delete(projectId);
    }
    this.eventSeq.delete(projectId);
    this.recentEvents.delete(projectId);
    this.lastWaitAt.delete(projectId);
    this.autoCouncilInflight.delete(projectId);
    const existingTeam = this.data.teams[projectId];
    if (existingTeam) {
      for (const sid of Object.keys(existingTeam.members || {})) {
        this.manualCouncilInflight.delete(sid);
      }
      for (const c of existingTeam.councils || []) {
        if (c?.id) {
          this.clearCouncilNudgeTimers(c.id, projectId);
          this.councilLocks.delete(`${projectId}:${c.id}`);
        }
      }
    }
    for (const [k, entry] of this.retireTimers) {
      if (k.startsWith(`${projectId}:`)) {
        clearTimeout(entry?.timer || entry);
        this.retireTimers.delete(k);
      }
    }
    for (const [k, timer] of this.peerDegradeTimers) {
      if (k.startsWith(`${projectId}:`)) {
        clearTimeout(timer);
        this.peerDegradeTimers.delete(k);
      }
    }
    for (const k of [...this.councilLocks.keys()]) {
      if (k.startsWith(`${projectId}:`)) this.councilLocks.delete(k);
    }
    for (const k of [...this.watchdogNotified.keys()]) {
      if (k.startsWith(`${projectId}:`)) this.watchdogNotified.delete(k);
    }
    for (const k of [...this.watchdogRepeatCounts.keys()]) {
      if (k.startsWith(`${projectId}:`)) this.watchdogRepeatCounts.delete(k);
    }
    this.modelSwitchControllers.delete(projectId);
    this.swarmEvalInflight.delete(projectId);
    if (this.data.teams[projectId]) {
      delete this.data.teams[projectId];
      this.save();
      this.emit('changed', { projectId });
    }
  }

  // ---- Delivery Helper (uses WebMUX SessionQueueManager when available) ----

  async deliver(session, text, opts = {}) {
    if (!session) throw new TeamError(404, '目标会话不存在或已离线。');
    if (session.kind === 'shell') {
      log('warn', 'team.deliver_shell_rejected', {
        session: session.name || session.tmuxSession || '',
        key: session.key || '',
        reason: 'shell_session',
      });
      return { ok: false, reason: 'shell_session' };
    }
    const guard = opts && typeof opts === 'object' ? opts.deliveryGuard || null : null;
    if (this.deliverToSession) {
      if (guard) {
        const hadOwn = Object.prototype.hasOwnProperty.call(session, '__fmuxDeliveryGuard');
        const prev = hadOwn ? session.__fmuxDeliveryGuard : undefined;
        session.__fmuxDeliveryGuard = guard;
        try {
          return this.deliverToSession(session, text, opts);
        } finally {
          if (hadOwn) session.__fmuxDeliveryGuard = prev;
          else delete session.__fmuxDeliveryGuard;
        }
      }
      return this.deliverToSession(session, text, opts);
    }
    if (guard) {
      const check = await guard.verify?.(session);
      if (check && check.ok === false) return { ok: false, dropped: true, reason: check.reason || 'guard_rejected' };
    }
    await this.router.deliver(session, text);
    return { ok: true, queued: false, injected: true };
  }

  withSessionSwitchLock(sessionKey, fn) {
    const key = String(sessionKey || '').trim() || 'default';
    const prev = this.sessionSwitchLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    const tail = run.then(() => {}, () => {});
    this.sessionSwitchLocks.set(key, tail);
    return run.finally(() => {
      if (this.sessionSwitchLocks.get(key) === tail) this.sessionSwitchLocks.delete(key);
    });
  }

  acquireSessionSwitchLock(sessionKey) {
    const key = String(sessionKey || '').trim() || 'default';
    const prev = this.sessionSwitchLocks.get(key) || Promise.resolve();
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const tail = prev.catch(() => {}).then(() => gate);
    this.sessionSwitchLocks.set(key, tail);
    return prev.catch(() => {}).then(() => () => {
      try { releaseGate(); } catch {}
      if (this.sessionSwitchLocks.get(key) === tail) this.sessionSwitchLocks.delete(key);
    });
  }

  _withProjectSnapshotContext(fn) {
    if (this._projectSnapshotContext) return fn(this._projectSnapshotContext);
    const snap = this.projectStore?.snapshot ? this.projectStore.snapshot() : null;
    const ctx = {
      snapshot: snap || null,
      assignments: snap?.assignments || null,
      projects: Array.isArray(snap?.projects) ? snap.projects : null,
      liveSessions: null,
    };
    this._projectSnapshotContext = ctx;
    try {
      return fn(ctx);
    } finally {
      this._projectSnapshotContext = null;
    }
  }

  // ---- Core Team Operations ----

  async setSupervisor(projectId, sessionRef, { injectProtocol = false } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const prevSupervisorId = team.supervisorId || '';
    const clearOldSupervisorRole = (nextId = '') => {
      if (prevSupervisorId && prevSupervisorId !== nextId && team.members[prevSupervisorId]?.role === 'Supervisor') {
        team.members[prevSupervisorId].role = 'Worker';
      }
    };
    if (!sessionRef) {
      clearOldSupervisorRole('');
      team.supervisorId = '';
      this.revokeStaleSupervisorWaiters(project.id, team);
      this.pushFeed(team, { type: 'supervisor', from: 'user', text: '已取消项目主管指定' });
      this.changed(project.id);
      return this.snapshotProject(project.id);
    }
    let session = this.findLiveSessionByIdOrRef(sessionRef, { projectId: project.id });
    if (!session) {
      const globalSess = this.findLiveSessionByIdOrRef(sessionRef);
      if (globalSess) {
        this.assertSessionInProject(project.id, globalSess, '指定项目主管');
        session = globalSess;
      }
    }
    if (!session) throw new TeamError(404, `找不到要设为主管的会话: ${sessionRef}`);
    this.assertSessionInProject(project.id, session, '指定项目主管');
    this.projectStore.assign(session, project.id);
    const sid = sessionProjectIdentity(session);
    clearOldSupervisorRole(sid);
    team.supervisorId = sid;
    this.revokeStaleSupervisorWaiters(project.id, team);
    this.manualModelOverrides.delete(sid);
    this.data.manualModelOverrides = [...this.manualModelOverrides];
    this.ensureMemberRecord(team, session, {
      role: 'Supervisor',
      humanTakeover: false,
      manualModelOverride: false,
      spawnSessionKey: session.key || '',
      spawnPaneInstanceId: extractSessionPaneInstanceId(session),
      spawnTmuxSession: session.tmuxSession || '',
    });
    this.pushFeed(team, {
      type: 'supervisor',
      from: 'user',
      to: session.name,
      text: `指定 ${session.name} 为项目主管 (Supervisor)`,
      sessionKey: session.key,
    });
    const boardPath = this.syncBoardFile(project.id);
    this.save();
    this.emit('changed', { projectId: project.id });
    if (session.kind === 'agy' && needsSupervisorAgyAlign(session)) {
      await this.ensureSupervisorAgyModel(project.id, session, { waitAfterMs: injectProtocol ? 420 : 0 }).catch(() => {});
    }
    void this.syncProjectWorkerModels(project.id).catch(() => {});

    let injected = false;
    const supRec = team.members?.[sid];
    const alreadyInjected = Boolean(supRec?.protocolInjectedAt);
    if (injectProtocol && !alreadyInjected && session.kind !== 'shell') {
      const members = this.buildMembersSnapshot(project.id);
      const proto = buildSupervisorProtocolPrompt({ project, team, members, boardPath });
      await this.deliver(
        session,
        `${proto}\n\n请按上述主管协议运作：运行 \`fmuxctl team status\` 核对成员与任务板，可并行任务直接并行派发，派完即结束本轮休眠等待唤醒。`,
      );
      if (supRec) {
        supRec.protocolInjectedAt = Date.now();
        this.save();
      }
      injected = true;
    }
    return { ...this.snapshotProject(project.id), protocolInjected: injected };
  }

  async spawnSupervisor(projectId, { name = '', agent = 'agy', prompt = '', injectContext = true, council = false } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const prevSupervisorId = team.supervisorId || '';
    const boardPath = this.syncBoardFile(project.id);
    const members = this.buildMembersSnapshot(project.id);
    const proto = buildSupervisorProtocolPrompt({ project, team, members, boardPath });
    const ctx = this.projectStore.readContext(project.id);
    const userGoal = String(prompt || '').trim();
    let initialProp = null;
    const mode = VALID_AUTO_COUNCIL_MODES.has(team.autoCouncilMode) ? team.autoCouncilMode : DEFAULT_AUTO_COUNCIL_MODE;
    const trig = userGoal ? shouldTriggerAutoCouncil(userGoal, { mode, explicitCouncil: Boolean(council) }) : { trigger: false, reason: '' };
    if (trig.trigger) {
      initialProp = this.startPropositionInternal(project, team, userGoal, { triggerReason: trig.reason });
    }
    const goalBlock = userGoal
      ? (initialProp
        ? `### 人类下达的初始命题 (${initialProp.id})\n${userGoal}\n\n${buildAutoCouncilPlanDirective({ project: { ...project, councilMaxRounds: team.councilMaxRounds }, proposition: initialProp })}`
        : `### 人类下达的初始目标\n${userGoal}\n\n执行要求（务必遵守）：请按 Supervisor 铁律处理——先快速运行 \`fmuxctl team status\` 摸清成员，把目标拆解为边界清晰且**尽可能并行**的子任务记入任务板，并**直接并行派发给已有空闲 Worker 或 \`fmuxctl team spawn\` 拉起临时 Worker 执行**（不要亲自替 Worker 写业务代码或逐文件深挖；**凡训练/消融/多 seed/批量评测一律默认优先拆成多卡/多作业直接提交到共绩 \`gongji\` 集群并行跑，免审批无预算上限，严禁本机串行排队或替用户省卡，并拉高 GPU 利用率**），派完简报分工后即结束本轮休眠等待唤醒。`)
      : '请先运行 `fmuxctl team status` 了解项目成员与任务板，用简洁 3–5 行确认就绪并等待人类下达目标（普通命题拆解后直接并行派发给空闲或临时 Worker；按下 Council 按钮或涉及 Commit / PR 时自动进入双 Leader 商议与验收）。';
    const bodyPrompt = [proto, goalBlock].filter(Boolean).join('\n\n');
    const combinedPrompt = injectContext
      ? buildProjectInjectPrompt({ project, contextText: ctx.content, userPrompt: bodyPrompt, siblings: [] })
      : bodyPrompt;

    const safeBase = String(project.name || 'proj').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 18) || 'proj';
    const finalName = String(name || '').trim() || `${safeBase}-lead`;
    const normAgent = String(agent || 'agy').trim() || 'agy';
    const leadModel = normAgent === 'agy' ? this.defaultLeaderAgyModel() : '';
    const leadEffort = this.defaultLeaderEffort({ agent: normAgent });
    this.trackPendingSupervisorName(finalName, true);
    let live;
    try {
      const created = await this.router.api.new({
        name: finalName,
        agent: normAgent,
        cwd: project.rootCwd || '~',
        prompt: combinedPrompt,
        resume: 'new',
        model: leadModel,
        effort: leadEffort,
        keepDefaultModel: true,
        yolo: true,
        attach: false,
      });
      live = this.router.registry.sessions.get(created.key) || created;
      this.projectStore.assign(live, project.id);
      const sid = sessionProjectIdentity(live);
      if (prevSupervisorId && prevSupervisorId !== sid && team.members[prevSupervisorId]?.role === 'Supervisor') {
        team.members[prevSupervisorId].role = 'Worker';
      }
      team.supervisorId = sid;
      this.revokeStaleSupervisorWaiters(project.id, team);
      this.ensureMemberRecord(team, live, {
        role: 'Supervisor',
        humanTakeover: false,
        spawnSessionKey: live.key || '',
        spawnPaneInstanceId: extractSessionPaneInstanceId(live),
        spawnTmuxSession: live.tmuxSession || '',
      });
    } finally {
      this.trackPendingSupervisorName(finalName, false);
    }
    this.pushFeed(team, {
      type: 'supervisor',
      from: 'user',
      to: live.name,
      text: `启动新的主管会话 ${live.name} (${live.kind})`,
      sessionKey: live.key,
    });
    this.changed(project.id);
    void this.syncProjectWorkerModels(project.id).catch(() => {});
    return { session: live, team: this.snapshotProject(project.id) };
  }

  async spawnWorker(projectId, {
    name = '',
    agent = DEFAULT_WORKER_AGENT,
    role = '',
    prompt = '',
    taskId = '',
    taskTitle = '',
    model = '',
    effort = '',
    useWorktree = false,
    cwd = '',
    injectContext = true,
    spawnedBy = 'supervisor',
    force = false,
  } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const origin = spawnedBy === 'user' ? 'user' : 'supervisor';
    const cleanPrompt = String(prompt || '').trim();
    const cleanTaskId = String(taskId || '').trim().toUpperCase();
    let task = cleanTaskId
      ? team.tasks.find((t) => t.id.toUpperCase() === cleanTaskId) || null
      : null;
    const isDispatching = Boolean(task || cleanPrompt);
    // P1 #28: Reuse assignTask-equivalent preconditions when spawning a worker WITH a task or instruction.
    // Pure session creation (no taskId & no prompt) stays unaffected.
    if (isDispatching && origin === 'supervisor' && !force && !team.autoDispatch) {
      throw new TeamError(409, '该项目当前处于「暂停自动调度」状态，请先恢复或使用 --force 拉起带任务执行者。');
    }
    const blockingProp = this.findBlockingProposition(team);
    if (blockingProp && origin === 'supervisor' && !force) {
      throw new TeamError(
        409,
        `命题 ${blockingProp.id} 尚未完成实现方案双 Leader 评审（当前阶段: PLANNING），已拦截直接拉起执行 Worker。请先输出实现方案（本轮结束后自动发起评审，或运行 fmuxctl team council open），通过后再派发，或加 --force 覆盖。`,
      );
    }
    const blockingCouncil = this.findBlockingCouncil(team, task?.id || cleanTaskId);
    if (blockingCouncil && origin === 'supervisor' && !force) {
      throw new TeamError(
        409,
        `双 Leader 商议 ${blockingCouncil.id}「${blockingCouncil.topic}」尚未通过 (${blockingCouncil.status.toUpperCase()} · R${blockingCouncil.round}/${blockingCouncil.maxRounds})，已拦截拉起执行 Worker。请先完成商议或由人类一键批准。`,
      );
    }
    if (task && !force) {
      const pendingDeps = this.getPendingDependencies(team, task);
      if (pendingDeps.length) {
        throw new TeamError(
          409,
          `任务 ${task.id} 存在未完成前置依赖 (${pendingDeps.join(', ')})，暂不可派发（上游完成后会自动解锁，或加 --force 强制执行）。`,
        );
      }
      if ((task.rounds || 0) >= team.maxAutoRounds) {
        if (team.autorun?.state === 'running') {
          task.status = 'blocked';
          task.summary = `自动返工达上限 (${team.maxAutoRounds} 轮)，AUTORUN 自动标记阻塞并记入 LEDGER，请换思路或拆解替代方案`;
          task.updatedAt = Date.now();
          this.addLedgerEntry(project.id, { kind: 'dead_end', text: `任务 ${task.id} (${task.title}) 连续返工 ${team.maxAutoRounds} 轮未收敛，已停止同路线重试`, actor: 'autorun' });
          this.changed(project.id);
          throw new TeamError(429, `任务 ${task.id} 已达自动返工上限 (${team.maxAutoRounds} 轮)，在 AUTORUN 下已标记 blocked 并写入 LEDGER(dead_end)，请切换新思路创建替代任务。`);
        }
        const esc = {
          id: uid('esc'),
          ts: Date.now(),
          from: 'Supervisor',
          taskId: task.id,
          question: `任务 ${task.id} (${task.title}) 已达到自动返工上限 (${team.maxAutoRounds} 轮)，已触发防死循环熔断，请人类介入确认下一步。`,
          resolved: false,
        };
        team.escalations.push(esc);
        if (team.escalations.length > MAX_ESCALATIONS) team.escalations.splice(0, team.escalations.length - MAX_ESCALATIONS);
        this.pushFeed(team, { type: 'ask_user', from: 'system', taskId: task.id, text: esc.question });
        this.changed(project.id);
        throw new TeamError(429, `${esc.question}（如需继续请由人类重置轮次或加 --force）`);
      }
    }

    let targetCwd = String(cwd || project.rootCwd || '~').trim() || '~';
    let worktree = null;
    if (useWorktree && project.rootCwd) {
      let wtBase = project.rootCwd;
      const projectRootNorm = normDir(project.rootCwd);
      const requestedCwdNorm = normDir(cwd);
      if (projectRootNorm && requestedCwdNorm && isSameOrInside(requestedCwdNorm, projectRootNorm)) {
        try {
          if (fs.statSync(requestedCwdNorm).isDirectory()) wtBase = requestedCwdNorm;
        } catch {
          // Fall back to project root when the requested cwd does not exist.
        }
      }
      worktree = await createProjectWorktree(wtBase, name || role || 'worker');
      targetCwd = worktree.path;
    }

    let createdNewTask = false;
    if (!task && (taskTitle || cleanPrompt)) {
      task = this.createTaskInternal(team, {
        title: String(taskTitle || role || oneLine(cleanPrompt, 48) || name || 'Worker Task').trim(),
        description: cleanPrompt,
        status: cleanPrompt ? 'in_progress' : 'todo',
      });
      createdNewTask = true;
    }

    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const supervisorName = origin === 'user' ? 'user' : (supLive?.name || team.supervisorId || 'Supervisor');

    let finalPrompt = cleanPrompt;
    if (cleanPrompt && task) {
      const upstreamBlock = buildUpstreamArtifactsBlock(task, team.tasks);
      finalPrompt = buildWorkerTaskEnvelope({
        project,
        supervisorName: supLive?.name || team.supervisorId || 'Supervisor',
        task,
        instruction: cleanPrompt,
        upstreamBlock,
      });
    }
    if (injectContext && agent !== 'shell') {
      const ctx = this.projectStore.readContext(project.id);
      if (ctx.content.trim() || project.instructions?.trim()) {
        finalPrompt = buildProjectInjectPrompt({
          project,
          contextText: ctx.content,
          userPrompt: finalPrompt,
          siblings: [],
        });
      }
    }

    const existingCount = Object.keys(team.members).length;
    const safeBase = String(project.name || 'proj').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 14) || 'proj';
    const finalName = String(name || '').trim() || `${safeBase}-w${existingCount + 1}`;
    const requestedAgent = String(agent || DEFAULT_WORKER_AGENT).trim() || DEFAULT_WORKER_AGENT;
    const redirectedFrom = (requestedAgent.toLowerCase() === 'dsh' && force !== true) ? 'dsh' : '';
    const normAgent = redirectedFrom ? DEFAULT_WORKER_AGENT : requestedAgent;
    if (redirectedFrom) {
      log('info', 'team.spawn_redirect_dsh_to_default', {
        projectId,
        name: finalName,
        from: 'dsh',
        to: DEFAULT_WORKER_AGENT,
      });
    }
    const rawModel = String(model || '').trim();
    const rawEffort = String(effort || '').trim().toLowerCase();
    const workerModel = redirectedFrom
      ? DEFAULT_WORKER_AGY_MODEL
      : (normAgent === 'agy'
        ? (rawModel || (rawEffort ? '' : DEFAULT_WORKER_AGY_MODEL))
        : rawModel);
    const workerEffort = redirectedFrom
      ? DEFAULT_WORKER_AGY_EFFORT
      : (rawEffort || (
        normAgent === 'agy'
          ? (workerModel === DEFAULT_WORKER_AGY_MODEL ? DEFAULT_WORKER_AGY_EFFORT : '')
          : this.defaultNonLeadEffort({ agent: normAgent })
      ));
    let created;
    try {
      created = await this.router.api.new({
        name: finalName,
        agent: normAgent,
        cwd: targetCwd,
        prompt: finalPrompt,
        resume: 'new',
        model: workerModel,
        effort: workerEffort,
        yolo: true,
        attach: false,
      });
    } catch (err) {
      if (createdNewTask && task) {
        const idx = team.tasks.indexOf(task);
        if (idx >= 0) team.tasks.splice(idx, 1);
      }
      if (worktree?.path && project.rootCwd) {
        await removeProjectWorktree(project.rootCwd, worktree.path, worktree.branch).catch(() => {});
      }
      throw err;
    }
    const live = this.router.registry.sessions.get(created.key) || created;
    this.projectStore.assign(live, project.id);
    const sid = sessionProjectIdentity(live);
    const member = this.ensureMemberRecord(team, live, {
      role: String(role || '').trim() || 'Worker',
      spawnedBy: origin,
      agent: live.kind || normAgent,
      cwd: live.cwd || targetCwd,
      worktree: worktree?.branch || '',
      worktreePath: worktree?.path || '',
      worktreeRepoRoot: worktree?.worktreeRepoRoot || '',
      worktreeBaseDir: worktree?.worktreeBaseDir || '',
      spawnSessionKey: live.key || '',
      spawnPaneInstanceId: extractSessionPaneInstanceId(live),
      spawnTmuxSession: live.tmuxSession || '',
      spawnedAt: Date.now(),
      retired: false,
      retiredAt: 0,
      retireReason: '',
      humanTakeover: false,
      lastAssignedTaskId: task?.id || '',
      lastDispatchedAt: cleanPrompt ? Date.now() : 0,
    });
    if (task) {
      task.assigneeId = sid;
      task.assigneeName = live.name;
      task.assigneeOfflineSince = 0;
      task.assigneeOfflineRound = 0;
      if (cleanPrompt) {
        task.status = 'in_progress';
        task.rounds = (task.rounds || 0) + 1;
      }
      task.updatedAt = Date.now();
      this.trackPropositionTask(team, task.id);
    }
    this.pushFeed(team, {
      type: 'spawn',
      from: supervisorName,
      to: live.name,
      taskId: task?.id || '',
      text: `拉起${origin === 'supervisor' ? '临时 ' : ''}Worker ${live.name} (${live.kind}${member.role ? ` · ${member.role}` : ''}${worktree ? ` · worktree:${worktree.branch}` : ''})`,
      sessionKey: live.key,
    });
    if (origin === 'supervisor') {
      this.clearSupervisorDrift(project.id, { reason: 'spawn_worker' });
    }
    this.changed(project.id);
    const result = { session: live, task, worktree, team: this.snapshotProject(project.id) };
    if (redirectedFrom) result.redirectedFrom = redirectedFrom;
    return result;
  }

  // ---- Ephemeral Lead-Spawned Worker Lifecycle (Retire on Complete / Auto-Resume on Demand) ----

  retireTimerKey(projectId, sid) {
    return `${projectId}:${sid}`;
  }

  cancelAutoRetire(projectId, sid) {
    if (!projectId || !sid) return;
    const k = this.retireTimerKey(projectId, sid);
    const entry = this.retireTimers.get(k);
    if (entry) {
      clearTimeout(entry?.timer || entry);
      this.retireTimers.delete(k);
    }
    const member = this.data.teams[projectId]?.members?.[sid];
    if (member?.retirePending) {
      member.retirePending = false;
      member.retirePendingReason = '';
    }
  }

  setHandoffGuard(fn, projectGuardFn = null) {
    this.handoffGuard = typeof fn === 'function' ? fn : null;
    this.projectHandoffGuard = typeof projectGuardFn === 'function' ? projectGuardFn : null;
  }

  isProjectHandingOff(projectId) {
    if (!projectId) return false;
    return Boolean(this.projectHandoffGuard?.(projectId));
  }

  clearEventWaiters(projectId) {
    const waiters = this.eventWaiters.get(projectId);
    if (!waiters || !waiters.size) return 0;
    let cleared = 0;
    for (const w of [...waiters]) {
      w.cleanup();
      w.resolve({ ok: true, projectId, timeout: true, cancelledByHandoff: true, events: [] });
      cleared += 1;
    }
    this.eventWaiters.delete(projectId);
    return cleared;
  }

  hasDeliveredDispatch(projectId, dispatchId) {
    if (!projectId || !dispatchId) return false;
    const team = this.data.teams[projectId];
    return Boolean(Array.isArray(team?.deliveredDispatchIds) && team.deliveredDispatchIds.includes(String(dispatchId)));
  }

  markDeliveredDispatch(projectId, dispatchId) {
    if (!projectId || !dispatchId) return;
    const team = this.data.teams[projectId];
    if (!team) return;
    if (!Array.isArray(team.deliveredDispatchIds)) team.deliveredDispatchIds = [];
    const id = String(dispatchId);
    if (!team.deliveredDispatchIds.includes(id)) {
      team.deliveredDispatchIds.push(id);
      if (team.deliveredDispatchIds.length > 200) team.deliveredDispatchIds.splice(0, team.deliveredDispatchIds.length - 200);
      this.save();
    }
  }

  deferHandoffEvent(projectId, event) {
    const team = this.data.teams[projectId];
    if (!team || !event) return;
    if (!Array.isArray(team.deferredHandoffEvents)) team.deferredHandoffEvents = [];
    if (event.seq && team.deferredHandoffEvents.some((e) => e.seq === event.seq)) return;
    team.deferredHandoffEvents.push(event);
    if (team.deferredHandoffEvents.length > 50) {
      team.deferredHandoffEvents.splice(0, team.deferredHandoffEvents.length - 50);
    }
    this.save();
  }

  async flushDeferredHandoffEvents(projectId, targetSession) {
    const team = this.data.teams[projectId];
    if (!team || !Array.isArray(team.deferredHandoffEvents) || !team.deferredHandoffEvents.length || !targetSession) {
      return { ok: true, replayed: 0, remaining: 0, failed: 0 };
    }
    const items = [...team.deferredHandoffEvents];
    const confirmedRefs = new Set();
    const confirmedSeqs = new Set();
    let replayed = 0;
    let failed = 0;
    for (const ev of items) {
      const idTag = ev.dispatchId ? ` [DISPATCH_ID: ${ev.dispatchId}]` : '';
      const msg = `[HANDOFF REPLAYED EVENT]\n- (#${ev.seq || '?'}) [${ev.kind || 'event'}] ${ev.workerName || ''} ${ev.taskId || ''}${idTag}: ${oneLine(ev.summary || ev.fallbackText || '', 260)}`;
      try {
        const res = await this.deliver(targetSession, msg);
        const ok = !(res === false || (res && typeof res === 'object' && res.ok === false));
        if (ok) {
          replayed += 1;
          confirmedRefs.add(ev);
          if (ev.seq !== undefined && ev.seq !== null) confirmedSeqs.add(ev.seq);
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }
    if (replayed > 0) {
      team.deferredHandoffEvents = team.deferredHandoffEvents.filter((ev) => (
        !confirmedRefs.has(ev)
        && !(ev.seq !== undefined && ev.seq !== null && confirmedSeqs.has(ev.seq))
      ));
      this.save();
    }
    const remaining = team.deferredHandoffEvents.length;
    return { ok: remaining === 0 && failed === 0, replayed, remaining, failed };
  }

  onSessionIdle(session) {
    if (!session) return;
    if (this.handoffGuard?.(session)) return;
    const found = this.resolveTeamForSession(session);
    if (!found) return;
    const { projectId, team, sid } = found;
    if (sid === team.supervisorId) {
      // Prune anything the Supervisor already inspected/retired/handled/read while busy,
      // then deliver surviving notices in seq order followed by one batched [TEAM EVENT].
      this.pruneObservedSupervisorItems(projectId);
      const buf = this.wakeupBuffers.get(projectId);
      const notices = this.pendingNotices.get(projectId);
      if ((buf && buf.events.length) || (notices && notices.length)) {
        const baseDelay = Number.isFinite(Number(team.wakeupDebounceMs)) ? Math.max(0, Number(team.wakeupDebounceMs)) : this.defaultDebounceMs;
        const recentWait = (Date.now() - (this.lastWaitAt.get(projectId) || 0)) < 120_000;
        const graceMs = this.eventWaiters.get(projectId)?.size
          ? Math.min(baseDelay, 50)
          : (recentWait ? Math.max(baseDelay, 1800) : Math.min(baseDelay, 15));
        const prevTimer = this.idleFlushTimers.get(projectId);
        if (prevTimer) clearTimeout(prevTimer);
        if (buf?.timer) { clearTimeout(buf.timer); buf.timer = null; }
        const timer = setTimeout(() => {
          this.idleFlushTimers.delete(projectId);
          this.flushSupervisorPendingOnIdle(projectId).catch((err) => log('warn', 'team.wakeup_idle', { projectId, message: err.message }));
        }, graceMs);
        timer.unref?.();
        this.idleFlushTimers.set(projectId, timer);
      }
      return;
    }
    const member = team.members?.[sid];
    if (!member || member.spawnedBy !== 'supervisor' || member.retired || member.humanTakeover) return;
    if (member.retirePending) {
      this.maybeScheduleAutoRetire(projectId, sid, {
        reason: member.retirePendingReason || '任务完成且无后续待办',
        graceMs: member.isReviewer ? Math.min(this.defaultRetireGraceMs, 6000) : null,
      });
    } else if (member.isReviewer) {
      const stillActive = this.isReviewerInOpenCouncil(team, sid, member.name);
      if (!stillActive) {
        this.maybeScheduleAutoRetire(projectId, sid, {
          reason: '双 Leader 商议已结束，自动回收独立 Reviewer',
          graceMs: Math.min(this.defaultRetireGraceMs, 6000),
        });
      }
    }
  }

  isReviewerInOpenCouncil(team, sid, name = '') {
    return (team?.councils || []).some((c) => {
      if (!c || c.status !== 'open') return false;
      return this.councilReviewerList(c).some((r) => (sid && r.id === sid) || (name && r.name === name));
    });
  }

  isCouncilStale(council, now = Date.now(), staleMs = this.defaultStaleCouncilMs, team = null) {
    if (!council || council.status !== 'open') return false;
    const lastAt = Number(council.updatedAt || council.roundDispatchedAt || council.createdAt || 0);
    if (!lastAt) return false;
    const age = now - lastAt;
    if (age < staleMs) return false;
    // Never auto-expire an Acceptance Council waiting on Lead rework while active rework tasks are still in progress / queued!
    if (council.phase === 'accept' && council.waitingOn === 'lead' && team && Array.isArray(team.tasks)) {
      const activeRework = team.tasks.filter((t) =>
        t && (t.status === 'in_progress' || t.status === 'review' || (t.status === 'todo' && Number(t.createdAt || 0) >= Number(council.createdAt || 0) - 60_000)),
      );
      if (activeRework.length > 0) {
        const latestTaskTouch = activeRework.reduce((mx, t) => Math.max(mx, Number(t.updatedAt || t.createdAt || 0)), lastAt);
        const reworkStaleCapMs = Math.max(staleMs * 12, 24 * 60 * 60 * 1000);
        if ((now - latestTaskTouch) < reworkStaleCapMs) return false;
      }
    }
    const reviewers = this.councilReviewerList(council);
    const anyLive = reviewers.some((r) => Boolean(
      (r?.id && this.findLiveSessionByIdOrRef(r.id, { allowFuzzy: false }))
      || (r?.name && this.findLiveSessionByIdOrRef(r.name, { allowFuzzy: false })),
    ));
    // Stale if no reviewer is live after staleMs (default 2h), or unconditionally after 3x staleMs (default 6h)
    return !anyLive || age >= Math.max(staleMs * 3, 6 * 60 * 60 * 1000);
  }

  sweepStaleCouncils({ now = Date.now(), staleMs = this.defaultStaleCouncilMs } = {}) {
    let closedCount = 0;
    for (const [projectId, team] of Object.entries(this.data.teams || {})) {
      if (!team || !Array.isArray(team.councils) || !team.councils.length) continue;
      let touched = false;
      for (const c of team.councils) {
        if (!c || this.councilLocks?.has(`${projectId}:${c.id}`) || this.councilInflight?.has(c.id)) continue;
        if (!this.isCouncilStale(c, now, staleMs, team)) continue;
        this._bumpCouncilVersion(c);
        const linkedToProp = Boolean(team.activeProposition && (team.activeProposition.planCouncilId === c.id || team.activeProposition.acceptCouncilId === c.id));
        const isHardGated = Boolean(
          linkedToProp
          || c.gateProject
          || c.propositionId
          || (Array.isArray(c.taskIds) && c.taskIds.length > 0),
        );
        if (isHardGated) {
          // P1 #33: Hard/gated council timeout escalates for re-review or manual decision; keep proposition & gate locked.
          c.status = 'escalated';
          c.decision = 'expired';
          c.waitingOn = 'user';
          c.decidedBy = 'system';
          c.decidedAt = now;
          c.updatedAt = now;
          c.decisionNote = '硬性商议长期无进展或 Reviewer 离线，已升级等待重新评审或人工裁定（保留命题与门控锁定）';
          this.clearCouncilNudgeTimers(c.id, projectId);
          this.pushFeed(team, {
            type: 'council',
            from: 'system',
            to: this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false })?.name || 'Supervisor',
            text: `过期硬性商议 ${c.id} 已升级等待重新评审/人工裁定（保留门控锁定）（${oneLine(c.topic || '', 80)}）`,
          });
        } else {
          c.status = 'closed';
          c.decision = 'expired';
          c.decidedBy = 'system';
          c.decidedAt = now;
          c.updatedAt = now;
          c.decisionNote = '商议长期无进展且 Reviewer 已离线，系统自动归档结束';
          this.clearCouncilNudgeTimers(c.id, projectId);
          this.pushFeed(team, {
            type: 'council',
            from: 'system',
            to: this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false })?.name || 'Supervisor',
            text: `自动归档过期商议 ${c.id}（${oneLine(c.topic || '', 80)}）`,
          });
        }
        touched = true;
        closedCount += 1;
      }
      if (touched) this.changed(projectId);
    }
    return closedCount;
  }

  async sweepStaleCouncilsLocked({ now = Date.now(), staleMs = this.defaultStaleCouncilMs } = {}) {
    let closedCount = 0;
    for (const [projectId, team] of Object.entries(this.data.teams || {})) {
      if (!team || !Array.isArray(team.councils) || !team.councils.length) continue;
      for (const c of [...team.councils]) {
        if (!c || !this.isCouncilStale(c, now, staleMs, team)) continue;
        const closed = await this.withCouncilLock(`${projectId}:${c.id}`, async () => {
          const curTeam = this.data.teams[projectId];
          const curC = curTeam?.councils?.find((x) => x.id === c.id);
          if (!curC || !this.isCouncilStale(curC, now, staleMs, curTeam)) return false;
          this._bumpCouncilVersion(curC);
          const linkedToProp = Boolean(curTeam.activeProposition && (curTeam.activeProposition.planCouncilId === curC.id || curTeam.activeProposition.acceptCouncilId === curC.id));
          const isHardGated = Boolean(
            linkedToProp
            || curC.gateProject
            || curC.propositionId
            || (Array.isArray(curC.taskIds) && curC.taskIds.length > 0),
          );
          if (isHardGated) {
            curC.status = 'escalated';
            curC.decision = 'expired';
            curC.waitingOn = 'user';
            curC.decidedBy = 'system';
            curC.decidedAt = now;
            curC.updatedAt = now;
            curC.decisionNote = '硬性商议长期无进展或 Reviewer 离线，已升级等待重新评审或人工裁定（保留命题与门控锁定）';
          } else {
            curC.status = 'closed';
            curC.decision = 'expired';
            curC.decidedBy = 'system';
            curC.decidedAt = now;
            curC.updatedAt = now;
            curC.decisionNote = '商议长期无进展且 Reviewer 已离线，系统自动归档结束';
          }
          this.clearCouncilNudgeTimers(curC.id, projectId);
          this.changed(projectId);
          return true;
        });
        if (closed) closedCount += 1;
      }
    }
    return closedCount;
  }

  isReviewerLive(r) {
    if (!r) return false;
    const live = (r.id && this.findLiveSessionByIdOrRef(r.id, { allowFuzzy: false }))
      || (r.name && this.findLiveSessionByIdOrRef(r.name, { allowFuzzy: false }));
    return Boolean(live && live.kind !== 'shell');
  }

  async sweepOfflineCouncilPeers({ now = Date.now(), graceMs = this.defaultOfflinePeerGraceMs } = {}) {
    let settledCount = 0;
    for (const [projectId, team] of Object.entries(this.data.teams || {})) {
      if (!team || !Array.isArray(team.councils) || !team.councils.length) continue;
      for (const c of [...team.councils]) {
        if (!c || c.status !== 'open' || c.waitingOn !== 'reviewer' || c.lastVerdictRound === c.round) continue;
        if (c.preparing === true) continue;
        const outerReviewers = this.councilReviewerList(c);
        const outerExpected = Math.max(1, Number(c.expectedReviewerCount || outerReviewers.length || 1));
        if (outerReviewers.length < outerExpected || outerReviewers.some((r) => r && r.ready === false)) continue;
        const settled = await this.withCouncilLock(`${projectId}:${c.id}`, async () => {
          const curTeam = this.data.teams[projectId];
          const curC = curTeam?.councils?.find((x) => x.id === c.id);
          if (!curC || curC.status !== 'open' || curC.waitingOn !== 'reviewer' || curC.lastVerdictRound === curC.round) return false;
          if (curC.preparing === true) return false;
          const reviewers = this.councilReviewerList(curC);
          const expectedCount = Math.max(1, Number(curC.expectedReviewerCount || reviewers.length || 1));
          if (reviewers.length <= 1) return false;
          if (reviewers.length < expectedCount || reviewers.some((r) => r && r.ready === false)) return false;
          const voted = reviewers.filter((r) => r.lastVerdictRound === curC.round);
          const pending = reviewers.filter((r) => r.lastVerdictRound !== curC.round);
          if (!voted.length || !pending.length) return false;
          if (!pending.every((r) => !this.isReviewerLive(r))) return false;
          const baseAt = Number(curC.roundDispatchedAt || curC.updatedAt || curC.createdAt || 0);
          if (baseAt > 0 && (now - baseAt) < graceMs) return false;
          const survivingVerdict = voted.some((r) => r.roundVerdict === 'revise') ? 'revise' : 'approve';
          try {
            const { project } = this.ensureTeam(projectId);
            await this._submitCouncilVerdictLocked(project, curTeam, curC.id, {
              verdict: survivingVerdict,
              summary: '并行二审会话已离线退出，守卫自动降级按存活主审结果结算',
              actor: pending[0].name,
              fromRef: pending[0].id || pending[0].name,
              offlinePeerDegrade: true,
            });
            return true;
          } catch (err) {
            log('warn', 'team.offline_peer_degrade', { projectId, councilId: curC.id, message: err.message });
            return false;
          }
        });
        if (settled) settledCount += 1;
      }
    }
    return settledCount;
  }

  adoptHandoffEphemeralWorker(session) {
    if (!session || session.kind === 'shell') return false;
    const found = this.resolveTeamForSession(session);
    if (!found) return false;
    return this.syncMemberIdentityIfDrifted(found.team, session, { projectId: found.projectId });
  }

  findVerifiedLiveForMember(team, sid, member, { projectId = '' } = {}) {
    if (!member) return null;
    if (member.retired) {
      if (member.spawnSessionKey) {
        const byKey = this.router?.registry?.sessions?.get?.(member.spawnSessionKey) || null;
        if (byKey && this.matchesRetiredMemberInstance(member, byKey)) return byKey;
      }
      const direct = sid ? this.findLiveSessionByIdOrRef(sid, { allowFuzzy: false, projectId }) : null;
      if (direct && this.matchesRetiredMemberInstance(member, direct)) return direct;
      if (member.name) {
        const byName = this.findLiveSessionByIdOrRef(member.name, { allowFuzzy: false, projectId });
        if (byName && this.matchesRetiredMemberInstance(member, byName)) return byName;
      }
      return null;
    }
    const direct = sid ? this.findLiveSessionByIdOrRef(sid, { allowFuzzy: false, projectId }) : null;
    if (direct) return direct;
    if (member.spawnSessionKey) {
      const byKey = this.router?.registry?.sessions?.get?.(member.spawnSessionKey) || null;
      if (byKey && this.matchesMemberSpawnCredentials(member, byKey)) return byKey;
    }
    if (member.name) {
      const byName = this.findLiveSessionByIdOrRef(member.name, { allowFuzzy: false, projectId });
      if (byName) {
        const byNameSid = sessionProjectIdentity(byName);
        if (
          byNameSid === sid
          || this.matchesMemberSpawnCredentials(member, byName)
        ) {
          return byName;
        }
      }
    }
    return null;
  }

  sweepPendingRetires({ now = Date.now() } = {}) {
    this.sweepStaleCouncils({ now });
    this.sweepOfflineCouncilPeers({ now }).catch(() => {});
    const liveAll = this.liveSessions();
    for (const s of liveAll) {
      const found = this.resolveTeamForSession(s);
      if (!found) continue;
      this.syncSupervisorIdIfDrifted(found.projectId, found.team, s, found.sid);
      this.syncMemberIdentityIfDrifted(found.team, s, { projectId: found.projectId });
    }
    for (const [projectId, team] of Object.entries(this.data.teams)) {
      if (!team?.members) continue;
      let archivedGhost = false;
      for (const [sid, member] of Object.entries(team.members)) {
        if (!member || sid === team.supervisorId) continue;
        // 0) Temporary worker under humanTakeover: auto-release and retire after prolonged inactivity
        if (member.humanTakeover) {
          if (member.spawnedBy !== 'supervisor' || member.retired || sid === team.supervisorId || this.defaultTakeoverIdleExpireMs <= 0) continue;
          if (this.hasOpenTasksForMember(team, sid, member.name)) continue;
          const live = this.findVerifiedLiveForMember(team, sid, member, { projectId });
          if (!live) {
            const lastTouch = Math.max(member.humanTakeoverAt || 0, member.updatedAt || 0, member.createdAt || 0);
            if (lastTouch > 0 && (now - lastTouch) >= this.defaultTakeoverIdleExpireMs) {
              member.humanTakeover = false;
              member.humanTakeoverAt = 0;
              member.retired = true;
              member.retiredAt = now;
              member.retirePending = false;
              member.retireReason = '人工接管空闲超时且会话已离线，自动归档历史记录';
              archivedGhost = true;
            }
            continue;
          }
          if (live.status === 'working' || live.status === 'background' || live.status === 'blocked' || runningTasks(live).length > 0 || (live.runningTasks || 0) > 0 || this.hasPendingQueue?.(live)) continue;
          if (Number(live.clients || 0) > 0) continue;
          const takeoverAt = Number(member.humanTakeoverAt || 0)
            || Number(member.updatedAt || 0)
            || Number(member.spawnedAt || 0)
            || Number(member.createdAt || 0);
          const sentAt = Number(live.sentAt || 0);
          let transcriptMtime = 0;
          if (live.transcript) {
            try {
              const st = fs.statSync(live.transcript);
              if (st && Number.isFinite(st.mtimeMs)) transcriptMtime = Math.trunc(st.mtimeMs);
            } catch {}
          }
          const shellAct = (live.kind === 'shell' && !transcriptMtime) ? Number(live.activityAt || 0) : 0;
          const realLastActive = Math.max(takeoverAt, sentAt, transcriptMtime, shellAct);
          if (!(realLastActive > 0 && (now - realLastActive) >= this.defaultTakeoverIdleExpireMs)) continue;
          member.humanTakeover = false;
          member.humanTakeoverAt = 0;
          this.pushFeed(team, {
            type: 'handback',
            from: 'system',
            to: member.name,
            text: `临时 Worker「${member.name}」人工接管已空闲超时，自动交回主管并回收（历史已保留可随时 resume）`,
          });
          this.maybeScheduleAutoRetire(projectId, sid, {
            reason: '人工接管空闲超时，自动回收临时 Worker（历史已保留可随时 resume）',
            graceMs: Math.min(this.defaultRetireGraceMs, 3000),
          });
          archivedGhost = true;
          continue;
        }
        // 1) Already marked retired in teams.json, yet an orphan idle/shell tmux session still exists (e.g. sid shifted)
        if (member.retired && (member.spawnedBy === 'supervisor' || member.isReviewer)) {
          const orphan = this.findRetiredMemberOrphan(team, sid, member, { projectId });
          if (orphan) {
            const orphanSid = sessionProjectIdentity(orphan);
            const activeRecord = orphanSid ? team.members?.[orphanSid] : null;
            const belongsToOtherLive = orphanSid && orphanSid !== sid && (
              orphanSid === team.supervisorId
              || (activeRecord && (!activeRecord.retired || activeRecord.spawnedBy === 'user' || activeRecord.humanTakeover))
            );
            if (!belongsToOtherLive && orphan.status !== 'working' && orphan.status !== 'background' && orphan.status !== 'blocked' && runningTasks(orphan).length === 0) {
              this.router.tmux.killSession(orphan.tmuxSession, { key: orphan.key }).catch(() => {});
            }
          }
          continue;
        }
        if (member.spawnedBy !== 'supervisor' || member.retired) continue;
        // P1 #39: Never auto-retire any reviewer participating in an open council (e.g. waiting on Lead rework).
        if (this.isReviewerInOpenCouncil(team, sid, member.name)) continue;
        const closedReviewer = member.isReviewer && !this.isReviewerInOpenCouncil(team, sid, member.name);
        if (member.retirePending || closedReviewer) {
          const liveChk = this.findVerifiedLiveForMember(team, sid, member, { projectId });
          if (!liveChk) {
            member.retired = true;
            member.retiredAt = now;
            member.retirePending = false;
            member.retireReason = member.retirePendingReason || (closedReviewer ? '双 Leader 商议已结束，离线 Reviewer 自动归档' : '会话已离线，自动归档');
            archivedGhost = true;
            continue;
          }
          this.maybeScheduleAutoRetire(projectId, sid, {
            reason: member.retirePendingReason || (closedReviewer ? '双 Leader 商议已结束，自动回收独立 Reviewer' : '任务完成且无后续待办'),
            graceMs: closedReviewer ? Math.min(this.defaultRetireGraceMs, 6000) : null,
          });
          continue;
        }
        const hasAnyOpen = this.hasOpenTasksForMember(team, sid, member.name);
        if (hasAnyOpen) {
          if (this.defaultStaleTaskRetireMs <= 0) continue;
          if (this.hasOpenTasksForMember(team, sid, member.name, { now, ignoreStaleMs: this.defaultStaleTaskRetireMs })) continue;
          const live = this.findVerifiedLiveForMember(team, sid, member, { projectId });
          if (!live) continue;
          if (!this.isLiveEligibleForStaleAutoRetire(live)) continue;
          const realLastActive = this.computeMemberRealLastActive(live, member);
          if (realLastActive > 0 && (now - realLastActive) >= this.defaultStaleTaskRetireMs) {
            this.maybeScheduleAutoRetire(projectId, sid, {
              reason: '名下仅剩已停滞/阻塞超时任务且空闲超时，自动回收临时 Worker（历史已保留可随时 resume）',
              graceMs: Math.min(this.defaultRetireGraceMs, 6000),
              allowStaleTasks: true,
            });
          }
          continue;
        }
        const live = this.findVerifiedLiveForMember(team, sid, member, { projectId });
        if (!live) {
          const lastTouch = Math.max(member.updatedAt || 0, member.createdAt || 0, member.lastDispatchedAt || 0);
          if (!lastTouch || (now - lastTouch) > 60_000) {
            member.retired = true;
            member.retiredAt = now;
            member.retireReason = '会话已离线，自动归档历史记录';
            archivedGhost = true;
          }
          continue;
        }
        if (live.status === 'working' || live.status === 'background' || live.status === 'blocked' || runningTasks(live).length > 0 || (live.runningTasks || 0) > 0) continue;
        if (this.hasPendingQueue?.(live)) continue;
        // Bare shell (agent exited) -> retire quickly
        if (live.kind === 'shell') {
          this.maybeScheduleAutoRetire(projectId, sid, {
            reason: '临时 Worker 进程已退出为空 shell，自动回收',
            graceMs: Math.min(this.defaultRetireGraceMs, 3000),
          });
          continue;
        }
        // Idle temporary worker with no open tasks beyond idle threshold -> auto-retire cleanly (history preserved)
        if (!this.isLiveEligibleForStaleAutoRetire(live)) continue;
        const sinceMs = this.computeMemberRealLastActive(live, member)
          || live.statusSince || (live.since ? Date.parse(live.since) : 0) || member.lastReportedAt || member.createdAt || 0;
        if (sinceMs > 0 && (now - sinceMs) >= this.defaultIdleTmpRetireMs) {
          this.maybeScheduleAutoRetire(projectId, sid, {
            reason: '无待办任务且空闲超时，自动回收临时 Worker（历史已保留可随时 resume）',
            graceMs: Math.min(this.defaultRetireGraceMs, 6000),
          });
        }
      }
      if (archivedGhost) this.changed(projectId);
    }
  }

  isLiveEligibleForStaleAutoRetire(live, { queuedOnly = false } = {}) {
    if (!live) return false;
    if (live.status !== 'idle') return false;
    if (Number(live.clients || 0) !== 0) return false;
    if (runningTasks(live).length > 0 || Number(live.runningTasks || 0) > 0 || Number(live.footerTaskCount || 0) > 0) return false;
    if (this.hasPendingQueue?.(live, { queuedOnly })) return false;
    return true;
  }

  computeMemberRealLastActive(live, member) {
    let transcriptMtime = 0;
    const tx = live?.transcript;
    if (tx) {
      try {
        const st = fs.statSync(tx);
        if (st && Number.isFinite(st.mtimeMs)) transcriptMtime = Math.trunc(st.mtimeMs);
      } catch {}
    }
    const maxReal = Math.max(
      Number(live?.sentAt || 0) || 0,
      transcriptMtime,
      Number(member?.lastReportedAt || 0) || 0,
      Number(member?.lastDispatchedAt || 0) || 0,
      Number(member?.updatedAt || 0) || 0,
      Number(member?.spawnedAt || 0) || 0,
      Number(member?.createdAt || 0) || 0,
    );
    if (maxReal > 0) return maxReal;
    return Number(live?.statusSince || 0) || (live?.since ? Date.parse(live.since) : 0) || 0;
  }

  hasOpenTasksForMember(team, sid, name = '', { now = Date.now(), ignoreStaleMs = 0 } = {}) {
    if (!team || !Array.isArray(team.tasks)) return false;
    return team.tasks.some((t) => {
      if (t.status === 'done' || t.status === 'cancelled') return false;
      const assigned = (sid && t.assigneeId === sid) || (name && !t.assigneeId && t.assigneeName === name);
      if (!assigned) return false;
      if (ignoreStaleMs > 0) {
        const lastTaskAt = Math.max(Number(t.updatedAt || 0) || 0, Number(t.createdAt || 0) || 0);
        const age = now - lastTaskAt;
        if (t.status === 'blocked' && age >= ignoreStaleMs) return false;
        if ((t.status === 'in_progress' || t.status === 'review' || t.status === 'todo') && age >= ignoreStaleMs) return false;
      }
      return true;
    });
  }

  findRetiredMember(team, ref) {
    const wanted = String(ref || '').trim();
    if (!team || !wanted) return null;
    const lower = wanted.toLowerCase();
    for (const m of Object.values(team.members || {})) {
      if (!m || !m.retired) continue;
      if (m.id === wanted || String(m.name || '').toLowerCase() === lower) return m;
    }
    return null;
  }

  maybeScheduleAutoRetire(projectId, sid, { reason = '任务完成且无后续待办', graceMs = null, allowStaleTasks = false } = {}) {
    if (!projectId || !sid) return false;
    const team = this.data.teams[projectId];
    if (!team || sid === team.supervisorId) return false;
    const member = team.members?.[sid];
    // Strict rule: ONLY auto-retire Lead-spawned temporary workers; user-created sessions are ALWAYS preserved!
    if (!member || member.spawnedBy !== 'supervisor' || member.retired || member.humanTakeover) return false;
    // P1 #39: Never schedule auto-retire for a reviewer participating in an open council.
    if (this.isReviewerInOpenCouncil(team, sid, member.name)) {
      this.cancelAutoRetire(projectId, sid);
      return false;
    }
    const ignoreStaleMs = (allowStaleTasks && this.defaultStaleTaskRetireMs > 0) ? this.defaultStaleTaskRetireMs : 0;
    if (this.hasOpenTasksForMember(team, sid, member.name, { now: Date.now(), ignoreStaleMs })) {
      this.cancelAutoRetire(projectId, sid);
      return false;
    }
    const live = this.findVerifiedLiveForMember(team, sid, member, { projectId });
    if (!live) return false;
    if (live.status === 'working' || live.status === 'background' || live.status === 'blocked' || runningTasks(live).length > 0 || (live.runningTasks || 0) > 0) {
      member.retirePending = true;
      member.retirePendingReason = reason;
      this.save();
      return false;
    }

    const delay = Number.isFinite(Number(graceMs)) && graceMs !== null ? Math.max(0, Number(graceMs)) : this.defaultRetireGraceMs;
    const k = this.retireTimerKey(projectId, sid);
    const prevEntry = this.retireTimers.get(k);
    if (prevEntry) clearTimeout(prevEntry?.timer || prevEntry);
    const timer = setTimeout(() => {
      this.retireTimers.delete(k);
      this.retireWorker(projectId, sid, { reason, auto: true, actor: 'system', allowStaleTasks: Boolean(allowStaleTasks) }).catch((err) => {
        log('info', 'team.auto_retire_skip', { projectId, sid, message: err.message });
      });
    }, delay);
    timer.unref?.();
    this.retireTimers.set(k, { timer, reason, dueAt: Date.now() + delay, allowStaleTasks: Boolean(allowStaleTasks) });
    return true;
  }

  async retireWorker(projectId, workerRef, { reason = '', force = false, auto = false, actor = 'Supervisor', allowStaleTasks = false, callerSession = null } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef });
    const { team } = this.ensureTeam(project.id);
    // Strict lookup: NEVER fuzzy-match and accidentally kill a sibling session (e.g. s0-w1 -> s0-w10)!
    let live = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false, projectId: project.id });
    if (live) {
      this.assertSessionInProject(project.id, live, '回收 Worker');
      this.syncMemberIdentityIfDrifted(team, live, { projectId: project.id });
    }
    let sid = live ? sessionProjectIdentity(live) : '';
    let member = sid ? team.members[sid] : null;
    // Fail-closed: if a live session matched `workerRef`, NEVER borrow an unrelated member record by name!
    if (!member && !live) {
      const wanted = String(workerRef || '').trim().toLowerCase();
      member = Object.values(team.members || {}).find((m) => m.id === workerRef || String(m.name || '').toLowerCase() === wanted) || null;
      if (member) sid = member.id;
    }
    if (!live && member) {
      const verified = this.findVerifiedLiveForMember(team, sid, member, { projectId: project.id });
      if (verified) {
        this.assertSessionInProject(project.id, verified, '回收 Worker');
        live = verified;
        if (this.syncMemberIdentityIfDrifted(team, live, { projectId: project.id })) {
          sid = sessionProjectIdentity(live);
          member = team.members[sid] || member;
        }
      }
    }
    if (!member && !live) {
      const globalMatch = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false });
      if (globalMatch) this.assertSessionInProject(project.id, globalMatch, '回收 Worker');
      throw new TeamError(404, `找不到目标 Worker 会话: ${workerRef}`);
    }
    if (sid && sid === team.supervisorId) {
      throw new TeamError(403, '不能回收当前主管会话。');
    }
    if (!member && live) {
      member = this.ensureMemberRecord(team, live);
      sid = member.id;
    }
    // Ironclad safety rule: human-created sessions MUST ALWAYS be preserved!
    if (member.spawnedBy !== 'supervisor') {
      throw new TeamError(403, `会话「${member.name || workerRef}」由人类创建，按规则永久保留，禁止销毁（仅允许回收主管拉起的临时 Worker）。`);
    }
    if (member.humanTakeover && !force) {
      throw new TeamError(409, `会话「${member.name}」正由人类接管，已保留不回收。`);
    }
    const ignoreStaleMs = (allowStaleTasks && this.defaultStaleTaskRetireMs > 0) ? this.defaultStaleTaskRetireMs : 0;
    if (auto && this.isReviewerInOpenCouncil(team, sid, member.name)) {
      return { ok: false, skipped: 'in_open_council', worker: member.name };
    }
    if (auto && this.hasOpenTasksForMember(team, sid, member.name, { now: Date.now(), ignoreStaleMs })) {
      return { ok: false, skipped: 'has_open_tasks', worker: member.name };
    }
    const isClosedReviewer = Boolean(member.isReviewer && !this.isReviewerInOpenCouncil(team, sid, member.name));
    if (auto && live && !this.isLiveEligibleForStaleAutoRetire(live, { queuedOnly: isClosedReviewer })) {
      return { ok: false, skipped: 'not_eligible', worker: member.name };
    }
    if (auto && allowStaleTasks) {
      if (!live) {
        return { ok: false, skipped: 'session_not_found', worker: member.name };
      }
      const realLastActive = this.computeMemberRealLastActive(live, member);
      const recentlyActive = this.defaultStaleTaskRetireMs > 0
        && realLastActive > 0
        && (Date.now() - realLastActive) < this.defaultStaleTaskRetireMs;
      if (recentlyActive) {
        return { ok: false, skipped: 'recently_active', worker: member.name };
      }
    }
    if (member.retired && !live) {
      return { ok: true, alreadyRetired: true, projectId: project.id, worker: member.name, conversationId: member.conversationId || '', team: this.snapshotProject(project.id) };
    }
    if (live && !force) {
      const busy = live.status === 'working' || live.status === 'background' || live.status === 'blocked' || runningTasks(live).length > 0 || (live.runningTasks || 0) > 0;
      if (busy) {
        throw new TeamError(409, `临时 Worker「${live.name}」当前仍在执行 (${live.status})，请等待其完成后再回收或加 --force。`);
      }
    }

    this.cancelAutoRetire(project.id, sid);

    // Snapshot conversation history identity & last output BEFORE killing the tmux session!
    if (live) {
      const convId = extractSessionConversationId(live);
      if (convId) member.conversationId = convId;
      if (live.kind) member.agent = live.kind;
      if (live.cwd) member.cwd = live.cwd;
      const summary = cleanText(live.lastText || readRecentTurnsSummary(live, 1), 420);
      if (summary) member.lastSummary = summary;
    }

    const killedName = live?.tmuxSession || live?.name || member.name;
    if (live) {
      await this.router.tmux.killSession(live.tmuxSession, { key: live.key });
      if (this.router.registry?.poll) {
        try { await this.router.registry.poll(); } catch {}
      }
    }

    const cleanReason = String(reason || (auto ? '任务完成且无后续待办（自动回收）' : '主管确认生命周期结束')).trim();
    if (live?.transcript) member.transcriptPath = live.transcript;
    member.retired = true;
    member.retiredAt = Date.now();
    member.retireReason = cleanReason;
    member.retirePending = false;
    member.retirePendingReason = '';

    // Best-effort non-destructive cleanup of clean & merged git worktree created for this temporary worker.
    if (member.spawnedBy === 'supervisor' && member.worktreePath && (member.worktreeRepoRoot || project.rootCwd)) {
      const wtPath = member.worktreePath;
      const wtBranch = member.worktree || '';
      const wtRepoRoot = member.worktreeRepoRoot || project.rootCwd;
      const wtBaseDir = member.worktreeBaseDir || undefined;
      try {
        const res = await removeCleanMergedWorktree(wtRepoRoot, wtPath, wtBranch, { worktreeBaseDir: wtBaseDir });
        if (res?.removed) {
          member.worktreePath = '';
          member.worktree = '';
          member.worktreeRepoRoot = '';
          member.worktreeBaseDir = '';
        } else {
          log('info', 'team.retire_worktree_kept', {
            projectId: project.id,
            worker: member.name,
            worktreePath: wtPath,
            reason: res?.reason || 'unsafe',
          });
        }
      } catch (err) {
        log('info', 'team.retire_worktree_kept', {
          projectId: project.id,
          worker: member.name,
          worktreePath: wtPath,
          reason: 'error',
          message: err?.message || String(err),
        });
      }
    }

    const resumable = Boolean(member.conversationId && RESUMABLE_AGENTS.has(String(member.agent || '').toLowerCase()));
    this.pushFeed(team, {
      type: 'retire',
      from: actor || 'Supervisor',
      to: member.name,
      taskId: member.lastAssignedTaskId || '',
      text: `回收临时 Worker ${member.name}（${cleanReason}；${resumable ? `已保存历史 ${member.agent}:${member.conversationId.slice(0, 8)}，后续需要可自动 resume` : '后续需要可重新拉起'}）`,
    });
    this.changed(project.id);
    if (!auto && callerSession) {
      const retiredTasks = member.lastAssignedTaskId ? [member.lastAssignedTaskId] : [];
      const retireObs = { kind: 'retire', workerName: member.name, taskIds: retiredTasks };
      this.markSupervisorObserved(project.id, callerSession, retireObs);
    }
    return {
      ok: true,
      projectId: project.id,
      killed: killedName,
      worker: member.name,
      conversationId: member.conversationId || '',
      resumable,
      team: this.snapshotProject(project.id),
    };
  }

  async retireIdleWorkers(projectId, { includeTakeover = false, actor = 'user' } = {}) {
    const project = this.resolveProject({ projectRef: projectId });
    const { team } = this.ensureTeam(project.id);
    const retired = [];
    const skipped = [];
    const entries = Object.entries(team.members || {});
    for (const [sid, member] of entries) {
      if (!member || member.retired || sid === team.supervisorId) continue;
      // Strict isolation: NEVER touch human-created sessions!
      if (member.spawnedBy !== 'supervisor') continue;
      if (this.hasOpenTasksForMember(team, sid, member.name)) {
        skipped.push({ id: sid, name: member.name, reason: 'has_open_tasks' });
        continue;
      }
      if (!includeTakeover && member.humanTakeover) {
        skipped.push({ id: sid, name: member.name, reason: 'human_takeover' });
        continue;
      }
      const live = this.findVerifiedLiveForMember(team, sid, member, { projectId: project.id });
      if (!live) {
        skipped.push({ id: sid, name: member.name, reason: 'offline' });
        continue;
      }
      const busy = live.status === 'working'
        || live.status === 'background'
        || live.status === 'blocked'
        || runningTasks(live).length > 0
        || (live.runningTasks || 0) > 0;
      if (busy) {
        skipped.push({ id: sid, name: member.name, reason: `busy:${live.status || 'running'}` });
        continue;
      }
      try {
        const res = await this.retireWorker(project.id, sid, {
          reason: '用户一键回收空闲临时 Worker（历史已保留可随时 resume）',
          force: Boolean(includeTakeover),
          actor,
        });
        if (res?.ok) retired.push(res.worker || member.name);
        else skipped.push({ id: sid, name: member.name, reason: res?.skipped || 'skipped' });
      } catch (err) {
        skipped.push({ id: sid, name: member.name, reason: err?.message || String(err) });
      }
    }
    return {
      ok: true,
      projectId: project.id,
      retired,
      skipped,
      team: this.snapshotProject(project.id),
    };
  }

  async reviveWorker(projectId, workerRef, { prompt = '', task = null, actor = 'Supervisor', force = false } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef });
    const { team } = this.ensureTeam(project.id);
    // Check exact live match BEFORE retired match, and never let fuzzy match hijack a retired worker's name!
    const alreadyLive = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false, projectId: project.id });
    if (alreadyLive) {
      this.assertSessionInProject(project.id, alreadyLive, '恢复/唤醒 Worker');
      const liveSid = sessionProjectIdentity(alreadyLive);
      this.cancelAutoRetire(project.id, liveSid);
      const cleanPrompt = String(prompt || '').trim();
      if (cleanPrompt) {
        await this.deliver(alreadyLive, cleanPrompt);
      }
      return { ok: true, alreadyLive: true, resumedHistory: false, deliveredPrompt: Boolean(cleanPrompt), session: alreadyLive, team: this.snapshotProject(project.id) };
    }
    const retired = this.findRetiredMember(team, workerRef);
    if (!retired) throw new TeamError(404, `找不到可恢复的已回收临时 Worker: ${workerRef}`);
    if (!task && actor !== 'user' && !force && !retired.isReviewer) {
      const blockingProp = this.findBlockingProposition(team);
      if (blockingProp) {
        throw new TeamError(
          409,
          `命题 ${blockingProp.id} 尚未完成实现方案双 Leader 评审，已拦截恢复执行 Worker。请先完成方案评审或使用 --force。`,
        );
      }
      const blockingCouncil = this.findBlockingCouncil(team, '');
      if (blockingCouncil) {
        throw new TeamError(
          409,
          `双 Leader 商议 ${blockingCouncil.id}「${blockingCouncil.topic}」尚未通过 (${blockingCouncil.status.toUpperCase()} · R${blockingCouncil.round}/${blockingCouncil.maxRounds})，已拦截恢复执行 Worker。请先完成商议或使用 --force。`,
        );
      }
    }

    const agent = String(retired.agent || 'agy').trim() || 'agy';
    const hasSavedCwd = retired.cwd && fs.existsSync(expandHome(retired.cwd));
    const targetCwd = hasSavedCwd ? retired.cwd : (project.rootCwd || '~');
    let canResumeHistory = Boolean(retired.conversationId && RESUMABLE_AGENTS.has(agent.toLowerCase()));
    // Avoid cold-cache replaying megabytes of stale transcript hours later when KV cache has expired.
    if (canResumeHistory && !retired.isReviewer && retired.retiredAt && (Date.now() - retired.retiredAt) >= REVIVE_FRESH_AFTER_MS) {
      const trPath = retired.transcriptPath || '';
      if (trPath) {
        try {
          if (fs.statSync(trPath).size >= REVIVE_FRESH_MAX_BYTES) canResumeHistory = false;
        } catch {}
      }
    }
    const resumeSpec = canResumeHistory ? `${agent}:${retired.conversationId}` : 'new';

    let finalPrompt = String(prompt || '').trim();
    if (!canResumeHistory && retired.lastSummary) {
      const ctxNote = `[RESUMED TEMPORARY WORKER: ${retired.name}]\n上次工作摘要: ${retired.lastSummary}`;
      finalPrompt = finalPrompt ? `${ctxNote}\n\n${finalPrompt}` : ctxNote;
    }

    const normReviveAgent = agent.toLowerCase();
    const hasManualOverride = Boolean(retired.manualModelOverride || this.manualModelOverrides.has(retired.id));
    const reviveModelOpts = (retired.isReviewer || hasManualOverride)
      ? { keepDefaultModel: true }
      : (normReviveAgent === 'agy'
        ? { model: DEFAULT_WORKER_AGY_MODEL, effort: DEFAULT_WORKER_AGY_EFFORT }
        : (normReviveAgent === 'claude'
          ? { effort: DEFAULT_NON_LEAD_EFFORT }
          : { keepDefaultModel: true }));
    if (retired.isReviewer) this.trackPendingReviewerName(retired.name, true);
    let created;
    try {
      created = await this.router.api.new({
        name: retired.name,
        agent,
        cwd: targetCwd,
        prompt: finalPrompt,
        resume: resumeSpec,
        exactResume: canResumeHistory,
        ...reviveModelOpts,
        yolo: true,
        attach: false,
      });
    } finally {
      if (retired.isReviewer) this.trackPendingReviewerName(retired.name, false);
    }
    const live = this.router.registry.sessions.get(created.key) || created;
    this.projectStore.assign(live, project.id);
    const oldSid = retired.id;
    const newSid = sessionProjectIdentity(live);
    // Re-read latest humanTakeover state AFTER await router.api.new() so concurrent takeover is never clobbered.
    const latestOldRec = oldSid ? team.members?.[oldSid] : null;
    const latestNewRec = newSid ? team.members?.[newSid] : null;
    const takeoverSource = (latestNewRec?.humanTakeover && latestNewRec)
      || (latestOldRec?.humanTakeover && latestOldRec)
      || (retired.humanTakeover && retired)
      || null;
    const preservedHumanTakeover = Boolean(takeoverSource);
    const preservedHumanTakeoverAt = preservedHumanTakeover
      ? (takeoverSource.humanTakeoverAt || latestNewRec?.humanTakeoverAt || latestOldRec?.humanTakeoverAt || retired.humanTakeoverAt || 0)
      : 0;
    if (oldSid && newSid && oldSid !== newSid) {
      delete team.members[oldSid];
      if (this.manualModelOverrides.has(oldSid)) {
        this.manualModelOverrides.delete(oldSid);
        this.manualModelOverrides.add(newSid);
        this.data.manualModelOverrides = [...this.manualModelOverrides];
      }
      for (const t of team.tasks) {
        if (t.assigneeId === oldSid) t.assigneeId = newSid;
        if (t.deliverToId === oldSid) t.deliverToId = newSid;
      }
      for (const c of team.councils || []) {
        if (c.leadId === oldSid) c.leadId = newSid;
        if (c.reviewerId === oldSid) c.reviewerId = newSid;
        if (Array.isArray(c.reviewers)) {
          for (const r of c.reviewers) {
            if (r.id === oldSid) r.id = newSid;
          }
        }
      }
    }
    this.ensureMemberRecord(team, live, {
      role: retired.role || 'Worker',
      spawnedBy: 'supervisor',
      isReviewer: Boolean(retired.isReviewer),
      manualModelOverride: hasManualOverride,
      agent: live.kind || agent,
      cwd: live.cwd || targetCwd,
      conversationId: extractSessionConversationId(live) || retired.conversationId || '',
      worktree: retired.worktree || '',
      worktreePath: retired.worktreePath || '',
      spawnSessionKey: live.key || '',
      spawnPaneInstanceId: extractSessionPaneInstanceId(live),
      spawnTmuxSession: live.tmuxSession || '',
      spawnedAt: retired.spawnedAt || Date.now(),
      lastSummary: retired.lastSummary || '',
      retired: false,
      retiredAt: 0,
      retireReason: '',
      humanTakeover: preservedHumanTakeover,
      humanTakeoverAt: preservedHumanTakeoverAt,
      lastAssignedTaskId: task?.id || retired.lastAssignedTaskId || '',
      lastDispatchedAt: finalPrompt ? Date.now() : (retired.lastDispatchedAt || 0),
    });
    if (preservedHumanTakeover) {
      this.cancelAutoRetire(project.id, newSid);
      if (oldSid && oldSid !== newSid) this.cancelAutoRetire(project.id, oldSid);
    }
    if (task) {
      task.assigneeId = newSid;
      task.assigneeName = live.name;
    }
    this.pushFeed(team, {
      type: 'revive',
      from: actor || 'Supervisor',
      to: live.name,
      taskId: task?.id || '',
      text: canResumeHistory
        ? `从历史对话 (${agent}:${retired.conversationId.slice(0, 8)}) 恢复临时 Worker ${live.name}`
        : `重新拉起临时 Worker ${live.name}（附带上次上下文摘要）`,
      sessionKey: live.key,
    });
    this.changed(project.id);
    return {
      ok: true,
      resumedHistory: canResumeHistory,
      conversationId: retired.conversationId || '',
      session: live,
      team: this.snapshotProject(project.id),
    };
  }

  createTaskInternal(team, {
    title,
    description = '',
    status = 'todo',
    assigneeId = '',
    assigneeName = '',
    dependsOn = [],
    deliverable = '',
    deliverToId = '',
    deliverTo = '',
    artifacts = [],
    evidence = '',
    dispatchId = '',
  }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new TeamError(400, '任务标题不能为空。');
    const st = VALID_TASK_STATUS.has(status) ? status : 'todo';
    const id = `T-${String(team.nextTaskSeq++).padStart(2, '0')}`;
    const now = Date.now();
    const task = {
      id,
      title: cleanTitle.slice(0, 120),
      description: String(description || '').trim().slice(0, 4000),
      status: st,
      assigneeId: String(assigneeId || '').trim(),
      assigneeName: String(assigneeName || '').trim(),
      dependsOn: Array.isArray(dependsOn) ? [...new Set(dependsOn.map((x) => String(x).trim().toUpperCase()).filter(Boolean))] : [],
      deliverable: String(deliverable || '').trim().slice(0, 160),
      deliverToId: String(deliverToId || '').trim(),
      deliverTo: String(deliverTo || '').trim().slice(0, 80),
      artifacts: Array.isArray(artifacts) ? [...new Set(artifacts.map((x) => String(x).trim().slice(0, 260)).filter(Boolean))].slice(-12) : [],
      evidence: String(evidence || '').trim().slice(0, 600),
      dispatchId: String(dispatchId || '').trim(),
      unblockedAt: 0,
      rounds: 0,
      summary: '',
      createdAt: now,
      updatedAt: now,
    };
    team.tasks.push(task);
    return task;
  }

  validateTaskDependencies(team, taskId, deps = [], { requireExisting = false } = {}) {
    const selfId = String(taskId || '').trim().toUpperCase();
    const clean = [...new Set((Array.isArray(deps) ? deps : []).map((x) => String(x || '').trim().toUpperCase()).filter(Boolean))];
    if (selfId && clean.includes(selfId)) {
      throw new TeamError(400, `任务 ${selfId} 不能依赖自身。`);
    }
    if (!selfId || !clean.length) return clean;
    const byId = new Map((team?.tasks || []).map((t) => [String(t.id || '').toUpperCase(), t]));
    if (requireExisting) {
      const missing = clean.filter((depId) => !byId.has(depId));
      if (missing.length) {
        throw new TeamError(400, `任务 ${selfId} 引用了不存在的依赖任务: ${missing.join(', ')}。`);
      }
    }
    const visited = new Set();
    const stack = [...clean];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || visited.has(cur)) continue;
      if (cur === selfId) {
        throw new TeamError(400, `任务依赖存在循环 (${selfId} <-> ${clean.join(', ')})，无法保存。`);
      }
      visited.add(cur);
      const t = byId.get(cur);
      if (t && Array.isArray(t.dependsOn)) {
        for (const next of t.dependsOn) stack.push(String(next || '').trim().toUpperCase());
      }
    }
    return clean;
  }

  _buildTaskIndex(team) {
    return new Map((team?.tasks || []).map((t) => [String(t.id || '').toUpperCase(), t]));
  }

  getPendingDependencies(team, task, taskById = null) {
    if (!team || !task || !Array.isArray(task.dependsOn) || !task.dependsOn.length) return [];
    const byId = taskById instanceof Map ? taskById : this._buildTaskIndex(team);
    return task.dependsOn.filter((depId) => {
      const dep = byId.get(String(depId || '').toUpperCase());
      return !dep || dep.status !== 'done';
    });
  }

  checkUnblockedDownstreamTasks(projectId, team, completedTaskId) {
    const cid = String(completedTaskId || '').trim().toUpperCase();
    if (!cid || !team) return [];
    const taskById = this._buildTaskIndex(team);
    const newlyReady = [];
    for (const dt of team.tasks || []) {
      if (dt.status !== 'todo') continue;
      const deps = (dt.dependsOn || []).map((d) => String(d).toUpperCase());
      if (!deps.includes(cid)) continue;
      if (this.getPendingDependencies(team, dt, taskById).length > 0) continue;
      if (this.findBlockingCouncil(team, dt.id)) continue;
      dt.unblockedAt = Date.now();
      newlyReady.push(dt);
      this.pushFeed(team, {
        type: 'unblock',
        from: 'system',
        to: dt.assigneeName || '',
        taskId: dt.id,
        text: `上游 ${cid} 已完成，下游任务 ${dt.id}「${oneLine(dt.title, 70)}」已解锁 READY（上游 Artifact 将自动直传）`,
      });
    }
    if (newlyReady.length && team.autoDispatch && team.supervisorId) {
      this.enqueueSupervisorEvent(projectId, {
        kind: 'unblocked',
        workerName: newlyReady.map((x) => x.assigneeName || x.id).join(', '),
        taskId: newlyReady.map((x) => x.id).join(','),
        summary: `前置 ${cid} 完工，以下下游任务已全部满足依赖可立即派发：${newlyReady.map((x) => `${x.id}(@${x.assigneeName || '待指派'}: ${oneLine(x.title, 44)})`).join('；')}（调 \`fmuxctl team assign\` 时上游产出路径与摘要会自动注入）。`,
      });
    }
    return newlyReady;
  }

  resolveMemberEndpoint(project, team, ref) {
    const raw = String(ref || '').trim();
    if (!raw) return { id: '', name: '' };
    const lower = raw.toLowerCase();
    if (lower === 'user' || lower === 'human' || raw === '人类') {
      return { id: '__user__', name: 'USER' };
    }
    if ((lower === 'supervisor' || lower === 'lead' || raw === '主管') && team.supervisorId) {
      const supLive = this.findLiveSessionByIdOrRef(team.supervisorId);
      const supMeta = team.members?.[team.supervisorId];
      return { id: team.supervisorId, name: supLive?.name || supMeta?.name || team.supervisorId };
    }
    const live = this.findLiveSessionByIdOrRef(raw, { projectId: project.id });
    if (live) {
      this.assertSessionInProject(project.id, live, '关联任务成员');
      this.projectStore.assign(live, project.id);
      this.ensureMemberRecord(team, live);
      return { id: sessionProjectIdentity(live), name: live.name };
    }
    const globalMatch = this.findLiveSessionByIdOrRef(raw, { allowFuzzy: false });
    if (globalMatch) this.assertSessionInProject(project.id, globalMatch, '关联任务成员');
    const stored = Object.values(team.members || {}).find(
      (m) => m && (m.id === raw || String(m.name || '').toLowerCase() === lower),
    );
    if (stored) return { id: stored.id, name: stored.name || raw };
    return { id: '', name: raw };
  }

  markDispatchConsumedInMemory(team, dispatchId) {
    const did = String(dispatchId || '').trim();
    if (!did || !team) return;
    if (!Array.isArray(team.deliveredDispatchIds)) team.deliveredDispatchIds = [];
    if (!team.deliveredDispatchIds.includes(did)) {
      team.deliveredDispatchIds.push(did);
      if (team.deliveredDispatchIds.length > 200) team.deliveredDispatchIds.splice(0, team.deliveredDispatchIds.length - 200);
    }
    if (Array.isArray(team.pendingDispatches)) {
      for (const pd of team.pendingDispatches) {
        if (pd && pd.id === did) {
          pd.status = 'sent';
          pd.sentAt = pd.sentAt || Date.now();
        }
      }
    }
  }

  addTask(projectId, { title, description = '', assignee = '', dependsOn = [], deliverable = '', deliverTo = '', status = 'todo', dispatchId = '', actor = 'user' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const cleanDid = String(dispatchId || '').trim();
    // Atomic consumer-side deduplication: if a task was already created for this dispatchId,
    // return it idempotently and mark the Outbox entry sent in the same persistence step.
    if (cleanDid) {
      const dup = (team.tasks || []).find((t) => t && t.dispatchId === cleanDid);
      if (dup) {
        this.markDispatchConsumedInMemory(team, cleanDid);
        this.changed(project.id);
        return { task: dup, idempotent: true, team: this.snapshotProject(project.id) };
      }
    }
    const nextId = `T-${String(team.nextTaskSeq).padStart(2, '0')}`;
    const cleanDeps = this.validateTaskDependencies(team, nextId, dependsOn);
    const ass = this.resolveMemberEndpoint(project, team, assignee);
    const dst = this.resolveMemberEndpoint(project, team, deliverTo);
    const task = this.createTaskInternal(team, {
      title,
      description,
      status,
      assigneeId: ass.id,
      assigneeName: ass.name,
      dependsOn: cleanDeps,
      deliverable,
      deliverToId: dst.id,
      deliverTo: dst.name,
      dispatchId: cleanDid,
    });
    if (cleanDid) this.markDispatchConsumedInMemory(team, cleanDid);
    this.trackPropositionTask(team, task.id);
    this.pushFeed(team, {
      type: 'board',
      from: actor,
      to: ass.name,
      taskId: task.id,
      text: `新增任务 ${task.id}: ${task.title}${dst.name ? ` (交付 → ${dst.name})` : ''}`,
    });
    this.changed(project.id);
    return { task, team: this.snapshotProject(project.id) };
  }

  updateTask(projectId, taskId, patch = {}, { actor = 'user', callerSession = null } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const id = String(taskId || '').trim().toUpperCase();
    const task = team.tasks.find((t) => t.id.toUpperCase() === id);
    if (!task) throw new TeamError(404, `找不到任务: ${taskId}`);
    const touchesAssigneeOrStatus = patch.assigneeId !== undefined
      || patch.assigneeName !== undefined
      || patch.assignee !== undefined
      || patch.status !== undefined
      || Boolean(patch.resetRounds);
    if (
      touchesAssigneeOrStatus
      && this.pendingTaskDeliveries instanceof Map
      && this.pendingTaskDeliveries.has(`${project.id}:${task.id}`)
    ) {
      throw new TeamError(409, `任务 ${task.id} 正在派发投递中，请稍候再改派或修改状态。`);
    }
    const prevStatus = task.status;

    // P1 #25: Validate ALL fields and dependency graph on a staged copy before mutating memory!
    const staged = { ...task, artifacts: Array.isArray(task.artifacts) ? [...task.artifacts] : [] };
    if (patch.title !== undefined) {
      const next = String(patch.title || '').trim();
      if (!next) throw new TeamError(400, '任务标题不能为空。');
      staged.title = next.slice(0, 120);
    }
    if (patch.description !== undefined) staged.description = String(patch.description || '').trim().slice(0, 4000);
    if (patch.status !== undefined) {
      const st = String(patch.status || '').trim().toLowerCase();
      if (!VALID_TASK_STATUS.has(st)) throw new TeamError(400, `无效的任务状态: ${patch.status}`);
      staged.status = st;
    }
    if (patch.summary !== undefined) staged.summary = String(patch.summary || '').trim().slice(0, 1500);
    if (patch.deliverable !== undefined) staged.deliverable = String(patch.deliverable || '').trim().slice(0, 160);
    if (patch.evidence !== undefined) staged.evidence = String(patch.evidence || '').trim().slice(0, 600);
    if (Array.isArray(patch.artifacts)) {
      const nextArts = patch.artifacts.map((x) => String(x).trim().slice(0, 260)).filter(Boolean);
      staged.artifacts = [...new Set([...(staged.artifacts || []), ...nextArts])].slice(-12);
    }
    if (patch.assignee !== undefined) {
      if (!patch.assignee) {
        staged.assigneeId = '';
        staged.assigneeName = '';
      } else {
        const ass = this.resolveMemberEndpoint(project, team, patch.assignee);
        staged.assigneeId = ass.id;
        staged.assigneeName = ass.name;
      }
    }
    if (patch.deliverTo !== undefined) {
      if (!patch.deliverTo) {
        staged.deliverToId = '';
        staged.deliverTo = '';
      } else {
        const dst = this.resolveMemberEndpoint(project, team, patch.deliverTo);
        staged.deliverToId = dst.id;
        staged.deliverTo = dst.name;
      }
    }
    if (Array.isArray(patch.dependsOn)) {
      staged.dependsOn = this.validateTaskDependencies(team, task.id, patch.dependsOn, { requireExisting: true });
    }
    if (patch.resetRounds) staged.rounds = 0;
    staged.mutationVersion = (Number(task.mutationVersion) || 0) + 1;
    if (touchesAssigneeOrStatus) {
      staged.dispatchRevision = (Number(task.dispatchRevision) || 0) + 1;
    }
    staged.updatedAt = Date.now();

    // All validations passed -> commit staged fields atomically to memory.
    Object.assign(task, staged);
    this.pushFeed(team, {
      type: 'board',
      from: actor,
      to: task.assigneeName,
      taskId: task.id,
      text: `更新 ${task.id} → [${task.status.toUpperCase()}]${task.summary ? ` · ${oneLine(task.summary, 90)}` : ''}`,
    });
    if (task.assigneeId) {
      if (task.status === 'done' || task.status === 'cancelled') {
        if (task.summary && team.members[task.assigneeId]) {
          team.members[task.assigneeId].lastSummary = cleanText(task.summary, 420);
        }
        this.maybeScheduleAutoRetire(project.id, task.assigneeId, {
          reason: `任务 ${task.id} 已完成且无后续待办`,
        });
      } else {
        this.cancelAutoRetire(project.id, task.assigneeId);
      }
    }
    let unblocked = [];
    if (patch?.status !== undefined && task.status === 'done') {
      const isManualClose = actor === 'supervisor' || actor === 'user';
      this._autoVerifyEvidenceForProject(team, [task.id], {
        verifiedBy: 'supervisor',
        ...(isManualClose ? { verificationSource: 'manual' } : {}),
        note: `主管已将任务 ${task.id} 标记为 done`,
      });
      if (prevStatus !== 'done') {
        unblocked = this.checkUnblockedDownstreamTasks(project.id, team, task.id);
      }
    }
    this.changed(project.id);
    if (callerSession) {
      this.markSupervisorObserved(project.id, callerSession, { kind: 'task_action', taskId: task.id });
    }
    if (task.status === 'done' && prevStatus !== 'done') {
      this.notifyProjectContext(project.id, { reason: 'task_done', doneTaskDelta: 1 });
      void this.maybeTriggerAcceptanceCouncil(project.id).catch((err) => log('warn', 'team.auto_accept_update', { projectId: project.id, message: err.message }));
    }
    return { task, unblocked: unblocked.map((x) => x.id), team: this.snapshotProject(project.id) };
  }

  deleteTask(projectId, taskId, { callerSession = null } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const id = String(taskId || '').trim().toUpperCase();
    const idx = team.tasks.findIndex((t) => t.id.toUpperCase() === id);
    if (idx < 0) throw new TeamError(404, `找不到任务: ${taskId}`);
    const [removed] = team.tasks.splice(idx, 1);
    const remId = removed.id.toUpperCase();
    for (const t of team.tasks) {
      if (Array.isArray(t.dependsOn) && t.dependsOn.some((d) => String(d).toUpperCase() === remId)) {
        t.dependsOn = t.dependsOn.filter((d) => String(d).toUpperCase() !== remId);
        if (t.status === 'todo' && !this.getPendingDependencies(team, t).length && !this.findBlockingCouncil(team, t.id)) {
          t.unblockedAt = Date.now();
        }
      }
    }
    this.pushFeed(team, { type: 'board', from: 'user', taskId: removed.id, text: `删除任务 ${removed.id}: ${removed.title}` });
    this.changed(project.id);
    if (callerSession) {
      this.markSupervisorObserved(project.id, callerSession, { kind: 'task_action', taskId: removed.id });
    }
    return { removed, team: this.snapshotProject(project.id) };
  }

  setMemberRole(projectId, sessionRef, role) {
    const { project, team } = this.ensureTeam(projectId);
    const live = this.findLiveSessionByIdOrRef(sessionRef, { projectId: project.id });
    if (live) {
      this.assertSessionInProject(project.id, live, '修改成员角色');
    } else {
      const globalMatch = this.findLiveSessionByIdOrRef(sessionRef, { allowFuzzy: false });
      if (globalMatch) this.assertSessionInProject(project.id, globalMatch, '修改成员角色');
    }
    const sid = live ? sessionProjectIdentity(live) : String(sessionRef || '').trim();
    if (!sid) throw new TeamError(400, '缺少成员标识。');
    if (live) {
      this.projectStore.assign(live, project.id);
      this.ensureMemberRecord(team, live, { role: String(role || '').trim().slice(0, 40) });
    } else if (team.members[sid]) {
      team.members[sid].role = String(role || '').trim().slice(0, 40);
    } else {
      throw new TeamError(404, `找不到成员会话: ${sessionRef}`);
    }
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  setAutoDispatch(projectId, enabled, { maxAutoRounds, reviewerModel, codexReviewerEnabled, codexReviewerModel, councilMaxRounds, autoCouncil, autoCouncilMode } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    if (typeof enabled === 'boolean') {
      team.autoDispatch = enabled;
      if (!enabled) {
        const buf = this.wakeupBuffers.get(project.id);
        if (buf) { clearTimeout(buf.timer); this.wakeupBuffers.delete(project.id); }
        const idleT = this.idleFlushTimers.get(project.id);
        if (idleT && !this.pendingNotices.get(project.id)?.length) {
          clearTimeout(idleT);
          this.idleFlushTimers.delete(project.id);
        }
        const waiters = this.eventWaiters.get(project.id);
        if (waiters && waiters.size) {
          const snap = this.buildWaitSnapshot(project.id);
          const lastSeq = this.eventSeq.get(project.id) || 0;
          for (const w of [...waiters]) {
            w.cleanup();
            w.resolve({ ok: true, projectId: project.id, projectName: project.name, paused: true, outOfBand: true, lastSeq, events: [], snapshot: snap });
          }
        }
      }
      this.pushFeed(team, {
        type: 'pause',
        from: 'user',
        text: enabled ? '已恢复主管自动调度与事件唤醒 (AUTO)' : '已暂停主管自动调度总闸 (PAUSED)',
      });
    }
    let nextMode = '';
    if (typeof autoCouncilMode === 'string' && autoCouncilMode.trim()) {
      const m = autoCouncilMode.trim().toLowerCase();
      if (!VALID_AUTO_COUNCIL_MODES.has(m)) {
        throw new TeamError(400, `无效的自动商议模式: ${autoCouncilMode}（可选 commit_pr / all / off）`);
      }
      nextMode = m;
    } else if (typeof autoCouncil === 'boolean') {
      nextMode = autoCouncil ? 'all' : 'off';
    }
    if (nextMode) {
      team.autoCouncilMode = nextMode;
      team.autoCouncil = nextMode !== 'off';
      if (nextMode === 'off' && team.activeProposition?.stage === 'planning') {
        team.activeProposition.stage = 'executing';
      }
      const modeLbl = nextMode === 'commit_pr'
        ? '仅按钮 + Commit/PR 自动触发'
        : nextMode === 'all'
          ? '所有命题自动触发（实现 + 验收）'
          : '仅按钮/手动触发';
      this.pushFeed(team, {
        type: 'council',
        from: 'user',
        text: `双 Leader 商议触发模式已切换为：${modeLbl}`,
      });
    }
    if (Number.isFinite(Number(maxAutoRounds)) && Number(maxAutoRounds) >= 1) {
      team.maxAutoRounds = Math.min(20, Math.floor(Number(maxAutoRounds)));
    }
    if (typeof reviewerModel === 'string' && reviewerModel.trim()) {
      const m = reviewerModel.trim();
      if (!/^[A-Za-z0-9._:/-]+$/.test(m)) throw new TeamError(400, `无效的 Reviewer 模型标识: ${m}`);
      team.reviewerModel = m;
    }
    if (typeof codexReviewerEnabled === 'boolean') {
      team.codexReviewerEnabled = codexReviewerEnabled;
    }
    if (typeof codexReviewerModel === 'string' && codexReviewerModel.trim()) {
      const cm = codexReviewerModel.trim();
      if (!/^[A-Za-z0-9._:/-]+$/.test(cm)) throw new TeamError(400, `无效的 Codex Reviewer 模型标识: ${cm}`);
      team.codexReviewerModel = cm;
    }
    if (Number.isFinite(Number(councilMaxRounds)) && Number(councilMaxRounds) >= 1) {
      team.councilMaxRounds = Math.min(MAX_COUNCIL_ROUNDS_CAP, Math.floor(Number(councilMaxRounds)));
    }
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  // ---- Human Takeover Protection ----

  async setHumanTakeover(projectId, sessionRef, active, { notifySupervisor = false, reason = '' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const live = this.findLiveSessionByIdOrRef(sessionRef, { projectId: project.id });
    if (live) {
      this.assertSessionInProject(project.id, live, '设置人工接管');
    } else {
      const globalMatch = this.findLiveSessionByIdOrRef(sessionRef, { allowFuzzy: false });
      if (globalMatch) this.assertSessionInProject(project.id, globalMatch, '设置人工接管');
    }
    const sid = live ? sessionProjectIdentity(live) : String(sessionRef || '').trim();
    if (!sid) throw new TeamError(400, '缺少目标会话。');
    if (sid === team.supervisorId) throw new TeamError(400, '主管会话本身无需人工接管锁。');
    const member = live
      ? this.ensureMemberRecord(team, live, { humanTakeover: Boolean(active), humanTakeoverAt: active ? Date.now() : 0 })
      : team.members[sid];
    if (!member) throw new TeamError(404, `找不到成员: ${sessionRef}`);
    member.humanTakeover = Boolean(active);
    member.humanTakeoverAt = active ? Date.now() : 0;
    if (active) this.cancelAutoRetire(project.id, sid);

    this.pushFeed(team, {
      type: active ? 'takeover' : 'handback',
      from: 'user',
      to: member.name,
      taskId: member.lastAssignedTaskId || '',
      text: active
        ? `人类开始直接接管 ${member.name}${reason ? `（${reason}）` : ''}，已暂停主管向其自动派单`
        : `人类已将 ${member.name} 交回主管继续调度`,
      sessionKey: live?.key || '',
    });
    this.changed(project.id);
    if (!active && live) {
      void this.ensureWorkerAgyModel(project.id, live).catch(() => {});
    }

    if (!active && notifySupervisor && team.autoDispatch) {
      this.enqueueSupervisorEvent(project.id, {
        kind: 'handback',
        workerName: member.name,
        taskId: member.lastAssignedTaskId || '',
        summary: `人类已结束直接接管 ${member.name}，交回主管继续统筹。可运行 \`fmuxctl team inspect ${member.name}\` 查看最新状态。`,
      });
    }
    return this.snapshotProject(project.id);
  }

  // Called when a human directly sends a message to a session from WebMUX / Feishu.
  onHumanMessage(session, text = '', { council = false } = {}) {
    if (!session) return null;
    const cleanReply = String(text || '').trim();
    // Standalone / non-Lead session AUTORUN immediately pauses when the human sends a direct message!
    const rawSid = sessionProjectIdentity(session);
    if (cleanReply && !cleanReply.startsWith('/') && rawSid && this.data.sessionAutoruns?.[rawSid]?.state === 'running') {
      const ar = this.data.sessionAutoruns[rawSid];
      ar.state = 'paused';
      ar.enabled = false;
      ar.stopReason = 'human_message_auto_pause';
      ar.updatedAt = Date.now();
      this.changed('');
    }
    const explicitManual = Boolean(council || /\[council\]/i.test(cleanReply))
      && !/\[no-council\]|#quick\b/i.test(cleanReply)
      && !cleanReply.startsWith('/');
    let found = this.resolveTeamForSession(session);
    if (!found && explicitManual) {
      const proj = this.projectStore?.resolveForSession?.(session);
      if (proj?.projectId) {
        const ensured = this.ensureTeam(proj.projectId);
        found = { projectId: proj.projectId, team: ensured.team, sid: sessionProjectIdentity(session) };
      }
    }
    if (!found) return null;
    const { projectId, team, sid } = found;
    if (!team.supervisorId && !explicitManual) return null;

    // Auto-resolve pending non-council `ask-user` escalations when the human directly replies to Supervisor (or sender).
    if (cleanReply && !cleanReply.startsWith('/') && Array.isArray(team.escalations) && team.escalations.length) {
      const councilEscIds = new Set(
        (team.councils || [])
          .filter((c) => c && (c.status === 'open' || c.status === 'escalated') && c.escalationId)
          .map((c) => c.escalationId),
      );
      let resolvedAny = false;
      const now = Date.now();
      const isSup = this.syncSupervisorIdIfDrifted(projectId, team, session, sid);
      for (const esc of team.escalations) {
        if (!esc || esc.resolved || councilEscIds.has(esc.id)) continue;
        if (isSup || esc.from === session.name || esc.from === session.tmuxSession) {
          esc.resolved = true;
          esc.resolvedAt = now;
          esc.resolvedBy = 'human_reply';
          resolvedAny = true;
        }
      }
      if (resolvedAny) this.changed(projectId);
    }

    const isSup = this.syncSupervisorIdIfDrifted(projectId, team, session, sid);

    // Human message to Supervisor always takes strict priority: defer any pending automated wakeup flush
    // so the human prompt enters Supervisor first without colliding with `[TEAM EVENT]`.
    if (isSup && cleanReply && !cleanReply.startsWith('/')) {
      team.lastHumanMessageToSupAt = Date.now();
      // Human takeover of Supervisor automatically pauses AUTORUN so Watchdog/Nudge never collides with live user chat.
      if (team.autorun?.state === 'running') {
        team.autorun.state = 'paused';
        team.autorun.enabled = false;
        team.autorun.updatedAt = Date.now();
        this.pushFeed(team, {
          type: 'system',
          from: 'autorun',
          to: session.name,
          text: '检测到人类直接向主管发送消息，AUTORUN 模式已自动暂停（可随时手动恢复）。',
          sessionKey: session.key,
        });
        this.changed(projectId);
      }
      const pendingBuf = this.wakeupBuffers.get(projectId);
      if (pendingBuf?.timer && pendingBuf.events?.length) {
        clearTimeout(pendingBuf.timer);
        pendingBuf.timer = setTimeout(() => {
          this.flushSupervisorWakeup(projectId).catch((err) => log('warn', 'team.wakeup', { projectId, message: err.message }));
        }, 6000);
        pendingBuf.timer.unref?.();
      }
    }

    // Human sent a message to Project Supervisor: trigger Dual-Leader Council ONLY when
    // (a) user pressed ◎ COUNCIL button (`council: true`) / `[council]` tag,
    // (b) message involves commit / PR (when autoCouncilMode !== 'off'), or
    // (c) autoCouncilMode === 'all' with a substantive proposition.
    if (isSup) {
      const cleanTextIn = String(text || '').trim();
      if (session.kind === 'shell') return null;
      const mode = VALID_AUTO_COUNCIL_MODES.has(team.autoCouncilMode) ? team.autoCouncilMode : DEFAULT_AUTO_COUNCIL_MODE;
      const trig = shouldTriggerAutoCouncil(cleanTextIn, { mode, explicitCouncil: Boolean(council) });
      const cur = team.activeProposition;
      const project = this.projectStore?.get?.(projectId);

      // If already in `planning` stage and user clarifies before plan review, append clarification
      if (cur?.stage === 'planning' && !trig.trigger && isSubstantiveProposition(cleanTextIn)) {
        cur.prompt = `${cur.prompt}\n\n[补充要求] ${cleanTextIn}`.slice(0, 4000);
        cur.startedAt = Date.now();
        this.changed(projectId);
        return {
          projectId,
          takeover: false,
          proposition: cur,
          augmentedText: `${cleanTextIn}\n\n${buildAutoCouncilPlanDirective({ project: { ...project, councilMaxRounds: team.councilMaxRounds }, proposition: cur })}`,
        };
      }
      if (!trig.trigger) return null;
      const bodyWithoutTag = cleanTextIn.replace(/\[council\]/ig, '').trim();
      if (!bodyWithoutTag) return null;

      const forceNew = trig.reason === 'button' || trig.reason === 'tag' || trig.reason === 'commit_pr';
      const curTasksAllClosed = Boolean(
        cur?.stage === 'executing'
        && Array.isArray(cur.taskIds)
        && cur.taskIds.length > 0
        && cur.taskIds.every((tid) => {
          const tk = team.tasks.find((x) => x.id === tid);
          return !tk || tk.status === 'done' || tk.status === 'cancelled';
        }),
      );
      if (cur?.stage === 'planning' && !forceNew) {
        cur.prompt = `${cur.prompt}\n\n[补充要求] ${cleanTextIn}`.slice(0, 4000);
        cur.startedAt = Date.now();
        this.changed(projectId);
        return {
          projectId,
          takeover: false,
          proposition: cur,
          augmentedText: `${cleanTextIn}\n\n${buildAutoCouncilPlanDirective({ project: { ...project, councilMaxRounds: team.councilMaxRounds }, proposition: cur })}`,
        };
      }
      const hasOpenCouncil = (team.councils || []).some((c) => (
        (c.status === 'open' || c.status === 'escalated')
        && (c.gateProject || !c.leadId || c.leadId === team.supervisorId)
      ));
      if (hasOpenCouncil) return null;
      const canStartNew = forceNew || !cur || cur.stage === 'accepted' || cur.stage === 'rejected' || curTasksAllClosed;
      if (!canStartNew) return null;
      const prop = this.startPropositionInternal(project, team, bodyWithoutTag, { triggerReason: trig.reason });
      this.changed(projectId);
      return {
        projectId,
        takeover: false,
        proposition: prop,
        augmentedText: `${bodyWithoutTag}\n\n${buildAutoCouncilPlanDirective({ project: { ...project, councilMaxRounds: team.councilMaxRounds }, proposition: prop })}`,
      };
    }

    const member = this.ensureMemberRecord(team, session);
    let takeoverResult = null;
    if (team.supervisorId) {
      if (member.humanTakeover) {
        member.humanTakeoverAt = Date.now();
        takeoverResult = { projectId, takeover: true, newlyLocked: false };
      } else {
        member.humanTakeover = true;
        member.humanTakeoverAt = Date.now();
        this.cancelAutoRetire(projectId, sid);
        this.pushFeed(team, {
          type: 'takeover',
          from: 'user',
          to: session.name,
          taskId: member.lastAssignedTaskId || '',
          text: `人类在聊天框直接向 ${session.name} 发消息，自动开启人工接管保护（点击「交回主管」恢复自动派单）`,
          sessionKey: session.key,
        });
        takeoverResult = { projectId, takeover: true, newlyLocked: true };
      }
    }
    // Non-Lead sessions: ONLY trigger Council when the human explicitly clicked ◎ COUNCIL (or wrote [council]).
    if (explicitManual && session.kind !== 'shell') {
      const bodyWithoutTag = cleanReply.replace(/\[council\]/ig, '').trim();
      if (bodyWithoutTag) {
        const project = this.projectStore?.get?.(projectId);
        const mc = { id: uid('mc'), prompt: bodyWithoutTag.slice(0, 4000), startedAt: Date.now() };
        member.pendingManualCouncil = mc;
        this.changed(projectId);
        return {
          ...(takeoverResult || { projectId, takeover: false }),
          manualCouncil: mc,
          augmentedText: `${bodyWithoutTag}\n\n${buildAutoCouncilPlanDirective({ project: { ...project, councilMaxRounds: team.councilMaxRounds }, proposition: { id: mc.id, prompt: mc.prompt } })}`,
        };
      }
    }
    if (takeoverResult) {
      this.changed(projectId);
      return takeoverResult;
    }
    return null;
  }

  // ---- Dispatch / Report / Inspect / Ask-User ----

  async assignTask({ projectId = '', workerRef, taskId = '', title = '', instruction = '', dispatchId = '', force = false, actor = '', callerSession = null } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef });
    const { team } = this.ensureTeam(project.id);
    const cleanDid = String(dispatchId || '').trim();
    if (!(this.inflightDispatchPromises instanceof Map)) this.inflightDispatchPromises = new Map();
    const didKey = cleanDid ? `${project.id}:${cleanDid}` : '';
    let result;
    if (cleanDid) {
      // Check real in-flight promise FIRST so concurrent retries share the real outcome (never fake success on failure).
      const inflight = this.inflightDispatchPromises.get(didKey);
      if (inflight) {
        const res = await inflight;
        result = {
          ok: true,
          idempotent: true,
          task: res?.task || null,
          worker: res?.worker || res?.task?.assigneeName || workerRef,
          team: this.snapshotProject(project.id),
        };
      } else {
        const existingByDid = (team.tasks || []).find((t) => t && (t.dispatchId === cleanDid || t.pendingDispatchId === cleanDid));
        if (existingByDid) {
          this.markDispatchConsumedInMemory(team, cleanDid);
          this.changed(project.id);
          result = { ok: true, idempotent: true, task: existingByDid, worker: existingByDid.assigneeName || workerRef, team: this.snapshotProject(project.id) };
        } else {
          const bodyPromise = this._assignTaskBody({ project, team, workerRef, taskId, title, instruction, cleanDid, force, actor });
          this.inflightDispatchPromises.set(didKey, bodyPromise);
          try {
            result = await bodyPromise;
          } finally {
            if (this.inflightDispatchPromises.get(didKey) === bodyPromise) {
              this.inflightDispatchPromises.delete(didKey);
            }
          }
        }
      }
    } else {
      result = await this._assignTaskBody({ project, team, workerRef, taskId, title, instruction, cleanDid, force, actor });
    }
    if (callerSession && result?.ok !== false) {
      const obsTaskId = result?.task?.id || taskId;
      if (obsTaskId) {
        this.markSupervisorObserved(project.id, callerSession, { kind: 'task_action', taskId: obsTaskId });
      }
    }
    return result;
  }

  async _assignTaskBody({ project, team, workerRef, taskId = '', title = '', instruction = '', cleanDid = '', force = false, actor = '' }) {
    if (!team.autoDispatch && !force) {
      throw new TeamError(409, '该项目当前处于「暂停自动调度」状态，请先恢复或使用 --force 派发。');
    }
    const cleanInstr = String(instruction || '').trim();
    if (!cleanInstr && !taskId) throw new TeamError(400, '请提供派发给 Worker 的任务内容。');

    // Match exact live worker first (scoped to project), then retired worker by name/id, BEFORE fuzzy fallback
    let worker = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false, projectId: project.id });
    const retiredTarget = !worker ? this.findRetiredMember(team, workerRef) : null;
    if (!worker && !retiredTarget) worker = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: true, projectId: project.id });
    if (!worker && !retiredTarget) {
      const globalMatch = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false })
        || this.findLiveSessionByIdOrRef(workerRef);
      if (globalMatch) {
        this.assertSessionInProject(project.id, globalMatch, '派发任务');
        worker = globalMatch;
      }
    }
    if (!worker && !retiredTarget) throw new TeamError(404, `找不到目标 Worker 会话: ${workerRef}`);
    if (worker) this.assertSessionInProject(project.id, worker, '派发任务');
    if (worker && worker.kind === 'shell') {
      throw new TeamError(409, `目标会话「${worker.name}」当前处于 shell 状态，已拒绝注入任务指令以避免被当作 bash 命令执行。`);
    }

    const targetSid = worker ? sessionProjectIdentity(worker) : retiredTarget.id;
    const targetName = worker ? worker.name : retiredTarget.name;
    const existingMember = worker ? team.members?.[targetSid] : retiredTarget;

    if (existingMember?.humanTakeover && !force) {
      throw new TeamError(
        409,
        `Worker「${targetName}」当前处于人类接管中 (humanTakeover)，已拦截自动派单以避免打断人类。请等待人类点击「交回主管」，或通过 fmuxctl team ask-user 询问人类。`,
      );
    }

    const cleanTaskId = String(taskId || '').trim().toUpperCase();
    let task = cleanTaskId ? team.tasks.find((t) => t.id.toUpperCase() === cleanTaskId) : null;
    // P0 #05: Explicit non-existent taskId MUST throw 404 before modifying any state!
    if (cleanTaskId && !task) {
      throw new TeamError(404, `找不到任务: ${taskId}`);
    }
    const blockingProp = this.findBlockingProposition(team);
    if (blockingProp && !force) {
      throw new TeamError(
        409,
        `命题 ${blockingProp.id} 尚未完成实现方案双 Leader 评审（当前阶段: PLANNING），已拦截自动派单。请先输出实现方案（本轮结束后自动发起评审，或运行 fmuxctl team council open），通过后再派发，或使用 --force 覆盖。`,
      );
    }
    const blockingCouncil = this.findBlockingCouncil(team, task?.id || cleanTaskId);
    if (blockingCouncil && !force) {
      throw new TeamError(
        409,
        `双 Leader 商议 ${blockingCouncil.id}「${blockingCouncil.topic}」尚未通过 (${blockingCouncil.status.toUpperCase()} · R${blockingCouncil.round}/${blockingCouncil.maxRounds})，已拦截自动派单。请先通过商议、由人类一键批准，或使用 --force 覆盖。`,
      );
    }
    if (task) {
      const preDeps = this.getPendingDependencies(team, task);
      if (preDeps.length && !force) {
        throw new TeamError(
          409,
          `任务 ${task.id} 存在未完成前置依赖 (${preDeps.join(', ')})，暂不可派发（上游全部完成后自动解锁 READY，或加 --force 强制派发）。`,
        );
      }
      if ((task.rounds || 0) >= team.maxAutoRounds && !force) {
        if (team.autorun?.state === 'running') {
          task.status = 'blocked';
          task.summary = `自动返工达上限 (${team.maxAutoRounds} 轮)，AUTORUN 自动标记阻塞并记入 LEDGER，请换思路或拆解替代方案`;
          task.updatedAt = Date.now();
          this.addLedgerEntry(project.id, { kind: 'dead_end', text: `任务 ${task.id} (${task.title}) 连续返工 ${team.maxAutoRounds} 轮未收敛，已停止同路线重试`, actor: 'autorun' });
          this.changed(project.id);
          throw new TeamError(429, `任务 ${task.id} 已达自动返工上限 (${team.maxAutoRounds} 轮)，在 AUTORUN 下已标记 blocked 并写入 LEDGER(dead_end)，请切换新思路创建替代任务。`);
        }
        const esc = {
          id: uid('esc'),
          ts: Date.now(),
          from: actor || 'Supervisor',
          taskId: task.id,
          question: `任务 ${task.id} (${task.title}) 已达到自动返工上限 (${team.maxAutoRounds} 轮)，已触发防死循环熔断，请人类介入确认下一步。`,
          resolved: false,
        };
        team.escalations.push(esc);
        if (team.escalations.length > MAX_ESCALATIONS) team.escalations.splice(0, team.escalations.length - MAX_ESCALATIONS);
        this.pushFeed(team, { type: 'ask_user', from: 'system', taskId: task.id, text: esc.question });
        this.changed(project.id);
        throw new TeamError(429, `${esc.question}（如需继续请由人类重置轮次或加 --force）`);
      }
    }

    if (!(this.pendingTaskDeliveries instanceof Map)) this.pendingTaskDeliveries = new Map();
    if (task && this.pendingTaskDeliveries.has(`${project.id}:${task.id}`)) {
      throw new TeamError(409, `任务 ${task.id} 正在派发投递中，禁止并发重入。`);
    }

    const memberExistedBefore = Boolean(team.members?.[targetSid]);
    const prevMemberSnapshot = memberExistedBefore
      ? JSON.parse(JSON.stringify(team.members[targetSid]))
      : null;
    this.cancelAutoRetire(project.id, targetSid);
    let member = null;
    if (worker) {
      this.projectStore.assign(worker, project.id);
      member = this.ensureMemberRecord(team, worker);
    } else {
      member = retiredTarget;
    }

    let createdNewTask = false;
    let prevTaskSnapshot = null;
    let wroteDescription = false;
    let writtenDescription = '';
    const prevAssigneeId = task?.assigneeId || '';
    let oldMember = null;
    let prevOldMemberSnapshot = null;
    const effectiveDispatchId = cleanDid || `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    if (task) {
      prevTaskSnapshot = {
        description: task.description,
        assigneeId: task.assigneeId,
        assigneeName: task.assigneeName,
        dispatchId: task.dispatchId || '',
        pendingDispatchId: task.pendingDispatchId || '',
        status: task.status,
        rounds: task.rounds,
        updatedAt: task.updatedAt,
      };
      if (cleanInstr) {
        task.description = cleanInstr;
        wroteDescription = true;
        writtenDescription = cleanInstr;
      }
      task.assigneeId = targetSid;
      task.assigneeName = targetName;
      // Separate active dispatchId from queued/pendingDispatchId; never overwrite task.dispatchId before delivery succeeds.
      task.pendingDispatchId = effectiveDispatchId;
      // Do NOT mark task in_progress before deliver() finishes (prevents omitted-taskId late done reports from stealing it).
    } else {
      task = this.createTaskInternal(team, {
        title: String(title || oneLine(cleanInstr, 56) || `Task for ${targetName}`).trim(),
        description: cleanInstr,
        status: 'todo',
        assigneeId: targetSid,
        assigneeName: targetName,
        dispatchId: '',
      });
      task.pendingDispatchId = effectiveDispatchId;
      createdNewTask = true;
    }

    if (prevAssigneeId && prevAssigneeId !== targetSid && team.members?.[prevAssigneeId]) {
      oldMember = team.members[prevAssigneeId];
      prevOldMemberSnapshot = JSON.parse(JSON.stringify(oldMember));
      if (oldMember.activeTaskId === task.id) {
        oldMember.activeTaskId = '';
        oldMember.activeDispatchId = '';
      }
      if (oldMember.lastAssignedTaskId === task.id) {
        oldMember.lastAssignedTaskId = '';
      }
      if (Array.isArray(oldMember.queuedTaskIds)) {
        oldMember.queuedTaskIds = oldMember.queuedTaskIds.filter((qid) => qid !== task.id);
      }
    }

    const pendingDeps = this.getPendingDependencies(team, task);

    task.rounds = (task.rounds || 0) + 1;
    const writtenRounds = task.rounds;
    task.updatedAt = Date.now();
    const propRef = team.activeProposition || null;
    const hadTaskInProp = Boolean(propRef && Array.isArray(propRef.taskIds) && propRef.taskIds.includes(task.id));
    this.trackPropositionTask(team, task.id);

    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const supervisorName = actor || supLive?.name || team.supervisorId || 'Supervisor';
    const upstreamBlock = buildUpstreamArtifactsBlock(task, team.tasks);
    const reworkHint = task.rounds >= 2
      ? `> 外循环防停滞提示（第 ${task.rounds} 轮返工）：请先核对根因与 \`.fmux/LEDGER.md\` 中的已证实事实/已否决路线，避免在旧假设上重复试错；若发现上游前提错误请立即 \`--status blocked\` 上报。`
      : '';
    const envelope = buildWorkerTaskEnvelope({
      project,
      supervisorName,
      task,
      instruction: cleanInstr || task.description,
      upstreamBlock,
      reworkHint,
    });

    const pendingKey = `${project.id}:${task.id}`;
    const expectedDispatchRevision = Number(task.dispatchRevision || 0);
    this.pendingTaskDeliveries.set(pendingKey, effectiveDispatchId);

    const rollbackAssignment = () => {
      // Only roll back if this dispatch still owns pendingTaskDeliveries, dispatchId/pendingDispatchId, and dispatchRevision.
      const ownsPending = this.pendingTaskDeliveries.get(pendingKey) === effectiveDispatchId
        && Number(task.dispatchRevision || 0) === expectedDispatchRevision
        && (task.pendingDispatchId === effectiveDispatchId || (!task.pendingDispatchId && task.dispatchId === effectiveDispatchId));
      if (!ownsPending) return;
      if (task) {
        if (createdNewTask) {
          const idx = team.tasks.indexOf(task);
          if (idx >= 0) team.tasks.splice(idx, 1);
        } else if (prevTaskSnapshot) {
          // Restore ONLY dispatch-owned fields so concurrent non-conflicting edits (e.g. title/description) survive!
          if (wroteDescription && task.description === writtenDescription) {
            task.description = prevTaskSnapshot.description;
          }
          task.assigneeId = prevTaskSnapshot.assigneeId;
          task.assigneeName = prevTaskSnapshot.assigneeName;
          task.dispatchId = prevTaskSnapshot.dispatchId;
          task.pendingDispatchId = prevTaskSnapshot.pendingDispatchId;
          task.status = prevTaskSnapshot.status;
          if (task.rounds === writtenRounds) {
            task.rounds = prevTaskSnapshot.rounds;
          }
          task.updatedAt = prevTaskSnapshot.updatedAt;
        }
      }
      if (propRef && team.activeProposition === propRef && !hadTaskInProp && Array.isArray(propRef.taskIds)) {
        // Surgically remove ONLY this task.id so concurrent tasks added to the proposition are preserved!
        propRef.taskIds = propRef.taskIds.filter((id) => id !== task.id);
      }
      const liveOldMember = prevAssigneeId ? (team.members?.[prevAssigneeId] || oldMember) : null;
      if (liveOldMember && prevOldMemberSnapshot) {
        if (!liveOldMember.activeTaskId && prevOldMemberSnapshot.activeTaskId === task.id) {
          liveOldMember.activeTaskId = prevOldMemberSnapshot.activeTaskId;
          liveOldMember.activeDispatchId = prevOldMemberSnapshot.activeDispatchId || '';
        }
        if (!liveOldMember.lastAssignedTaskId && prevOldMemberSnapshot.lastAssignedTaskId === task.id) {
          liveOldMember.lastAssignedTaskId = prevOldMemberSnapshot.lastAssignedTaskId;
        }
        if (Array.isArray(prevOldMemberSnapshot.queuedTaskIds) && prevOldMemberSnapshot.queuedTaskIds.includes(task.id)) {
          if (!Array.isArray(liveOldMember.queuedTaskIds)) liveOldMember.queuedTaskIds = [];
          if (!liveOldMember.queuedTaskIds.includes(task.id)) liveOldMember.queuedTaskIds.push(task.id);
        }
      }
      const liveMember = team.members?.[targetSid] || member;
      if (liveMember) {
        if (liveMember.activeTaskId === task.id && liveMember.activeDispatchId === effectiveDispatchId) {
          liveMember.activeTaskId = prevMemberSnapshot?.activeTaskId || '';
          liveMember.activeDispatchId = prevMemberSnapshot?.activeDispatchId || '';
        }
        if (Array.isArray(liveMember.queuedTaskIds) && !prevMemberSnapshot?.queuedTaskIds?.includes(task.id)) {
          liveMember.queuedTaskIds = liveMember.queuedTaskIds.filter((qid) => qid !== task.id);
        }
        if (liveMember.lastAssignedTaskId === task.id) {
          liveMember.lastAssignedTaskId = prevMemberSnapshot?.lastAssignedTaskId || '';
          liveMember.lastDispatchedAt = prevMemberSnapshot?.lastDispatchedAt || 0;
        }
        const hasOtherActive = Boolean(liveMember.activeTaskId && liveMember.activeTaskId !== task.id);
        const hasOtherQueued = Array.isArray(liveMember.queuedTaskIds) && liveMember.queuedTaskIds.some((qid) => qid !== task.id);
        const hasOtherTasks = team.tasks.some((t) => t && t.id !== task.id && t.assigneeId === targetSid);
        if (!memberExistedBefore && !hasOtherActive && !hasOtherQueued && !hasOtherTasks) {
          delete team.members[targetSid];
        }
      }
      // Persist rolled-back state immediately so an interleaved save() never resurrects a failed task after reload.
      this.changed(project.id);
    };

    let delivery;
    let revived = false;
    let resumedHistory = false;
    try {
      if (worker) {
        await this.ensureWorkerAgyModel(project.id, worker, { waitAfterMs: 420 }).catch(() => {});
        const dispatchMeta = {
          projectId: project.id,
          expectedProjectId: project.id,
          expectedSid: targetSid,
          taskId: task.id,
          dispatchId: effectiveDispatchId,
        };
        const dispatchGuard = {
          kind: 'task_dispatch',
          projectId: project.id,
          expectedSid: targetSid,
          taskId: task.id,
          dispatchId: effectiveDispatchId,
          ...(force ? { allowHumanTakeover: true } : {}),
        };
        delivery = await this.deliver(worker, envelope, { meta: dispatchMeta, guard: dispatchGuard });
        if (team.members?.[targetSid]) member = team.members[targetSid];
        if (delivery?.ok === false && delivery?.reason === 'shell_session') {
          throw new TeamError(409, `目标 Worker「${worker.name}」当前是空白 shell 会话（Agent 已退出），拒绝派发任务；请先重启为 Agent 会话后重试。`);
        }
        if (delivery?.ok === false || delivery?.dropped) {
          throw new TeamError(409, `任务 ${task.id} 投递被护栏拒绝（${delivery?.reason || 'dropped'}），已回滚本次派单。`);
        }
        const stillOwned = this.pendingTaskDeliveries.get(pendingKey) === effectiveDispatchId
          && Number(task.dispatchRevision || 0) === expectedDispatchRevision
          && (task.pendingDispatchId === effectiveDispatchId || (!task.pendingDispatchId && task.dispatchId === effectiveDispatchId));
        if (!stillOwned) {
          throw new TeamError(409, `任务 ${task.id} 派单状态已变更，中止陈旧派单提交。`);
        }
        if (cleanDid) this.markDispatchConsumedInMemory(team, cleanDid);
        if (delivery?.queued) {
          // Keep pendingDispatchId = effectiveDispatchId and leave task.dispatchId untouched (active D1 stays D1, new task stays '').
          task.pendingDispatchId = effectiveDispatchId;
          if (!Array.isArray(member.queuedTaskIds)) member.queuedTaskIds = [];
          if (!member.queuedTaskIds.includes(task.id)) member.queuedTaskIds.push(task.id);
          if (task.id === member.activeTaskId) {
            // Rework dispatched for the active task: keep status and incremented rounds so maxAutoRounds still trips.
            task.updatedAt = Date.now();
          } else {
            // P0 #04: Queued task B MUST NOT overwrite currently active task A or mark B in_progress!
            task.status = 'todo';
            task.updatedAt = Date.now();
          }
        } else {
          task.pendingDispatchId = '';
          task.dispatchId = effectiveDispatchId;
          task.status = 'in_progress';
          task.updatedAt = Date.now();
          member.activeTaskId = task.id;
          member.activeDispatchId = effectiveDispatchId;
          member.lastAssignedTaskId = task.id;
          member.lastDispatchedAt = Date.now();
          if (Array.isArray(member.queuedTaskIds)) {
            member.queuedTaskIds = member.queuedTaskIds.filter((qid) => qid !== task.id);
          }
        }
      } else {
        const rev = await this.reviveWorker(project.id, retiredTarget.id, { prompt: envelope, task, actor: supervisorName, force });
        if (team.members?.[targetSid]) member = team.members[targetSid];
        const stillOwnedRev = this.pendingTaskDeliveries.get(pendingKey) === effectiveDispatchId
          && Number(task.dispatchRevision || 0) === expectedDispatchRevision
          && (task.pendingDispatchId === effectiveDispatchId || (!task.pendingDispatchId && task.dispatchId === effectiveDispatchId));
        if (!stillOwnedRev) {
          throw new TeamError(409, `任务 ${task.id} 派单状态已变更，中止陈旧派单提交。`);
        }
        if (cleanDid) this.markDispatchConsumedInMemory(team, cleanDid);
        worker = rev.session;
        revived = true;
        resumedHistory = Boolean(rev.resumedHistory);
        task.pendingDispatchId = '';
        task.dispatchId = effectiveDispatchId;
        task.status = 'in_progress';
        task.updatedAt = Date.now();
        member.activeTaskId = task.id;
        member.activeDispatchId = effectiveDispatchId;
        delivery = { ok: true, queued: false, injected: true, revived: true, resumedHistory };
      }
    } catch (err) {
      rollbackAssignment();
      throw err;
    } finally {
      if (this.pendingTaskDeliveries.get(pendingKey) === effectiveDispatchId) {
        this.pendingTaskDeliveries.delete(pendingKey);
      }
    }

    this.pushFeed(team, {
      type: 'assign',
      from: supervisorName,
      to: worker.name,
      taskId: task.id,
      text: `${task.title}${cleanInstr ? ` — ${oneLine(cleanInstr, 120)}` : ''}${revived ? (resumedHistory ? ' (已自动 resume 历史并派发)' : ' (已自动恢复并派发)') : (delivery?.queued ? ' (已排队等待 Worker 空闲)' : '')}`,
      sessionKey: worker.key,
    });
    this.clearSupervisorDrift(project.id, { reason: 'assign_task' });
    this.changed(project.id);
    return { ok: true, projectId: project.id, task, worker: worker.name, delivery, revived, resumedHistory, pendingDeps };
  }

  onQueuedTaskDelivered(session, taskId, dispatchId = '') {
    if (!session || !taskId) return false;
    const found = this.resolveTeamForSession(session);
    if (!found) return false;
    const { projectId, team, sid } = found;
    const member = team.members?.[sid];
    if (!member) return false;
    const task = team.tasks.find((t) => t.id === taskId);
    if (!task) return false;
    // Validate ALL ownership & dispatch invariants BEFORE mutating queuedTaskIds or any field!
    if (task.status === 'done' || task.status === 'cancelled') return false;
    if (task.assigneeId !== sid) return false;
    const cleanDid = String(dispatchId || '').trim();
    if (task.pendingDispatchId) {
      if (cleanDid !== task.pendingDispatchId) return false;
    } else if (cleanDid && task.dispatchId && cleanDid !== task.dispatchId) {
      return false;
    }
    if (Array.isArray(member.queuedTaskIds)) {
      member.queuedTaskIds = member.queuedTaskIds.filter((qid) => qid !== task.id);
    }
    const promotedDid = cleanDid || task.pendingDispatchId || task.dispatchId || '';
    task.pendingDispatchId = '';
    task.dispatchId = promotedDid;
    task.status = 'in_progress';
    task.updatedAt = Date.now();
    member.activeTaskId = task.id;
    member.activeDispatchId = promotedDid;
    member.lastAssignedTaskId = task.id;
    member.lastDispatchedAt = Date.now();
    this.changed(projectId);
    return true;
  }

  async reportProgress({ projectId = '', workerRef = '', taskId = '', status = 'done', summary = '', artifacts = [], evidence = '', cwd = '' } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: workerRef, cwd });
    const { team } = this.ensureTeam(project.id);
    let worker = workerRef
      ? (this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false, projectId: project.id })
        || this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: true, projectId: project.id }))
      : null;
    if (!worker && workerRef) {
      const globalMatch = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false });
      if (globalMatch) this.assertSessionInProject(project.id, globalMatch, '上报任务进度');
    }
    if (worker) this.assertSessionInProject(project.id, worker, '上报任务进度');

    const cleanTaskId = String(taskId || '').trim();
    let task = null;
    if (cleanTaskId) {
      task = team.tasks.find((t) => t.id.toUpperCase() === cleanTaskId.toUpperCase()) || null;
      // P0 #05: Explicit non-existent taskId MUST throw 404 BEFORE mutating any state (never fall back to lastAssignedTaskId)!
      if (!task) {
        throw new TeamError(404, `找不到任务: ${cleanTaskId}`);
      }
    }
    // Fallback: when `FMUX_SESSION` / `TMUX_PANE` wasn't passed in worker env, resolve worker via task.assigneeId
    // so `member.lastReportedAt` / `lastReportedTurnStartedAt` are properly recorded (preventing duplicate `turn_end` wakeups!).
    if (!worker && task?.assigneeId) {
      worker = this.findLiveSessionByIdOrRef(task.assigneeId, { allowFuzzy: false, projectId: project.id })
        || (task.assigneeName ? this.findLiveSessionByIdOrRef(task.assigneeName, { allowFuzzy: false, projectId: project.id }) : null);
      if (worker) this.assertSessionInProject(project.id, worker, '上报任务进度');
    }
    const sid = worker ? sessionProjectIdentity(worker) : (task?.assigneeId || '');
    const member = worker ? this.ensureMemberRecord(team, worker) : (sid ? (team.members[sid] || null) : null);

    // When taskId is omitted, match ONLY the member's real active task assigned to THIS session
    // (never a queued-only todo task, never a task with pending rework dispatch, never a task awaiting deliver()).
    const queuedSet = new Set(Array.isArray(member?.queuedTaskIds) ? member.queuedTaskIds : []);
    const isPendingDelivery = (tid) => Boolean(this.pendingTaskDeliveries instanceof Map && this.pendingTaskDeliveries.has(`${project.id}:${tid}`));
    if (cleanTaskId && task) {
      if (task.assigneeId && sid && task.assigneeId !== sid) {
        throw new TeamError(409, `任务 ${task.id} 负责人已变更，拒绝旧负责人上报。`);
      }
      if (task.pendingDispatchId || isPendingDelivery(task.id) || queuedSet.has(task.id)) {
        throw new TeamError(409, `任务 ${task.id} 存在尚未投递的派单/返工，拒绝提前结案。`);
      }
      if (member?.activeDispatchId && task.dispatchId && member.activeDispatchId !== task.dispatchId) {
        throw new TeamError(409, `任务 ${task.id} 活动派单不匹配，拒绝陈旧派单上报。`);
      }
    }
    let rejectedTaskId = '';
    if (!task && member?.activeTaskId) {
      const actTask = team.tasks.find((t) => t.id === member.activeTaskId) || null;
      const didOk = !member.activeDispatchId || !actTask?.dispatchId || member.activeDispatchId === actTask.dispatchId;
      const hasPendingRework = Boolean(actTask?.pendingDispatchId);
      if (
        actTask
        && actTask.assigneeId === sid
        && didOk
        && !hasPendingRework
        && (actTask.status === 'in_progress' || actTask.status === 'blocked')
        && !queuedSet.has(actTask.id)
        && !isPendingDelivery(actTask.id)
      ) {
        task = actTask;
      } else if (actTask && (hasPendingRework || !didOk)) {
        rejectedTaskId = actTask.id;
      }
    }
    if (!task && sid) {
      const activeOpen = team.tasks.filter((t) => {
        if (t.assigneeId !== sid) return false;
        if (rejectedTaskId && t.id === rejectedTaskId) return false;
        if (t.pendingDispatchId) return false;
        if (t.status !== 'in_progress' && t.status !== 'blocked') return false;
        if (queuedSet.has(t.id)) return false;
        if (isPendingDelivery(t.id)) return false;
        if (member?.activeDispatchId && t.dispatchId && member.activeDispatchId !== t.dispatchId) return false;
        return true;
      });
      if (activeOpen.length === 1) {
        task = activeOpen[0];
      }
    }

    const normStatus = VALID_TASK_STATUS.has(String(status || '').toLowerCase())
      ? String(status).toLowerCase()
      : 'review';
    const cleanSummary = cleanText(summary || (worker ? readRecentTurnsSummary(worker, 1) : ''), 1200) || '(未附带文字总结)';
    const prevStatus = task?.status || '';

    if (task) {
      task.status = normStatus;
      task.summary = cleanSummary;
      if (Array.isArray(artifacts) && artifacts.length) {
        const cleanArts = artifacts.map((x) => String(x).trim().slice(0, 260)).filter(Boolean);
        task.artifacts = [...new Set([...(task.artifacts || []), ...cleanArts])].slice(-12);
      }
      if (typeof evidence === 'string' && evidence.trim()) {
        task.evidence = evidence.trim().slice(0, 600);
      }
      task.updatedAt = Date.now();
    }
    if (member) {
      member.lastReportedAt = Date.now();
      member.lastReportedTurnStartedAt = Number(worker?.turn?.startedAt || 0);
      member.lastSummary = cleanText(cleanSummary, 420);
    }

    const fromName = worker?.name || member?.name || task?.assigneeName || (workerRef && !/^%\d+$/.test(workerRef) ? workerRef : 'Worker');
    this.pushFeed(team, {
      type: 'report',
      from: fromName,
      to: team.supervisorId ? (this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false })?.name || team.supervisorId) : '',
      taskId: task?.id || '',
      text: `[${normStatus.toUpperCase()}] ${oneLine(cleanSummary, 160)}${task?.artifacts?.length ? ` · 产出 ${task.artifacts.length} 项` : ''}`,
      sessionKey: worker?.key || '',
    });
    let admitted = null;
    try {
      admitted = admitEvidence(team, {
        taskId: task?.id || String(taskId || '').trim(),
        owner: fromName,
        title: task?.title || '',
        summary: cleanSummary,
        artifacts: Array.isArray(artifacts) && artifacts.length
          ? artifacts
          : (Array.isArray(task?.artifacts) ? task.artifacts : []),
        evidenceText: typeof evidence === 'string' ? evidence : String(evidence ?? ''),
        outcome: normStatus,
        provenance: 'controller_authenticated_task_report',
        worktree: member?.worktreePath || '',
        branch: member?.worktree || member?.branch || '',
      });
      postBroadcast(team, {
        from: fromName,
        kind: 'report',
        refId: admitted.id,
        text: `[${normStatus.toUpperCase()}] @${fromName}${task?.id ? ` ${task.id}` : ''}${task?.title ? ` ${task.title}` : ''}: ${oneLine(cleanSummary, 180)}${task?.artifacts?.length ? ` · 产出 ${task.artifacts.length} 项` : ''}`,
      });
    } catch (err) {
      log('warn', 'team.report_swarm', { projectId: project.id, message: err.message });
    }

    if (task && task.status === 'done' && admitted?.id) {
      this._autoVerifyEvidenceForProject(team, [task.id], {
        verifiedBy: 'auto_report',
        evidenceIds: [admitted.id],
        verificationSource: 'auto_report',
        note: `任务 ${task.id} 已上报完成，自动核验本次交付证据`,
      });
    }
    if (member && task && (task.status === 'done' || task.status === 'cancelled' || task.status === 'review')) {
      if (member.activeTaskId === task.id) {
        member.activeTaskId = '';
        member.activeDispatchId = '';
      }
      if (Array.isArray(member.queuedTaskIds)) {
        member.queuedTaskIds = member.queuedTaskIds.filter((qid) => qid !== task.id);
      }
    }

    let unblocked = [];
    if (task && normStatus === 'done' && prevStatus !== 'done') {
      unblocked = this.checkUnblockedDownstreamTasks(project.id, team, task.id);
    }
    this.changed(project.id);
    if (task && normStatus === 'done' && prevStatus !== 'done') {
      this.notifyProjectContext(project.id, { reason: 'task_done', doneTaskDelta: 1 });
    }

    let acceptanceCouncilOpened = false;
    if (task && normStatus === 'done' && prevStatus !== 'done') {
      acceptanceCouncilOpened = await this.maybeTriggerAcceptanceCouncil(project.id).catch((err) => {
        log('warn', 'team.auto_accept_report', { projectId: project.id, message: err.message });
        return false;
      });
    }

    let wakeupScheduled = false;
    if (!acceptanceCouncilOpened && team.autoDispatch && team.supervisorId && (!sid || sid !== team.supervisorId)) {
      this.enqueueSupervisorEvent(project.id, {
        kind: 'report',
        workerName: fromName,
        taskId: task?.id || '',
        status: normStatus,
        summary: cleanSummary,
        artifacts: Array.isArray(task?.artifacts) ? [...task.artifacts] : [],
        evidence: task?.evidence || '',
        worktree: member?.worktree || '',
      });
      wakeupScheduled = true;
    }
    return { ok: true, projectId: project.id, task, status: normStatus, unblocked: unblocked.map((x) => x.id), wakeupScheduled, acceptanceCouncilOpened };
  }

  async inspectWorker({ projectId = '', workerRef, turns = 2, screen = false, lines = 40, callerSession = null } = {}) {
    let scopedPid = '';
    if (projectId) {
      scopedPid = this.resolveProject({ projectRef: projectId }).id;
    }
    const worker = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false, projectId: scopedPid })
      || this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: true, projectId: scopedPid });
    if (!worker) {
      if (scopedPid) {
        const globalMatch = this.findLiveSessionByIdOrRef(workerRef, { allowFuzzy: false })
          || this.findLiveSessionByIdOrRef(workerRef);
        if (globalMatch) this.assertSessionInProject(scopedPid, globalMatch, '查看/Inspect 会话');
      }
      throw new TeamError(404, `找不到 Worker 会话: ${workerRef}`);
    }
    if (scopedPid) this.assertSessionInProject(scopedPid, worker, '查看/Inspect 会话');
    const found = this.resolveTeamForSession(worker);
    const pid = scopedPid || found?.projectId || '';
    const team = pid ? this.data.teams[pid] : null;
    const sid = sessionProjectIdentity(worker);
    const member = team?.members?.[sid] || null;
    const task = member?.lastAssignedTaskId ? team.tasks.find((t) => t.id === member.lastAssignedTaskId) : null;

    let screenText = '';
    if (screen || worker.kind === 'shell') {
      const cap = await this.router.tmux.capture(worker.key, { history: Math.max(0, lines - 50) });
      screenText = String(cap || '').split('\n').slice(-lines).join('\n');
    }
    const transcriptSummary = readRecentTurnsSummary(worker, Math.max(1, Math.min(6, Number(turns) || 2)));
    if (callerSession && pid) {
      this.markSupervisorObserved(pid, callerSession, { kind: 'inspect', workerName: worker.name });
    }
    return {
      ok: true,
      name: worker.name,
      key: worker.key,
      kind: worker.kind,
      status: worker.status,
      cwd: worker.cwd,
      role: member?.role || '',
      humanTakeover: Boolean(member?.humanTakeover),
      activeTask: task || null,
      dialog: worker.dialog || null,
      transcript: transcriptSummary,
      screen: screenText,
    };
  }

  async askUser({ projectId = '', from = '', taskId = '', question = '', cwd = '', hardBlock = false, internal = false } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: from, cwd });
    const { team } = this.ensureTeam(project.id);
    const q = String(question || '').trim();
    if (!q) throw new TeamError(400, '请提供需要人类确认的问题内容。');
    const isExplicitHard = Boolean(hardBlock || /\[HARD_BLOCK\]|--hard-block\b/i.test(q));
    if (!internal && team.autorun?.state === 'running' && !isExplicitHard) {
      throw new TeamError(
        409,
        '当前项目处于 ⚡ AUTORUN 无人值守模式，禁止向睡眠中的人类发起开放式提问。请按保守可回滚方案或同波次并行短验证自主拍板并用 `fmuxctl team ledger add --kind decision` 留痕；仅遇到不可恢复硬阻塞（删数据风险/集群全挂/缺凭证）时加 `--hard-block` 停机告警。',
      );
    }
    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const fromSess = from ? this.findLiveSessionByIdOrRef(from, { allowFuzzy: false }) : null;
    const sender = String(fromSess?.name || (from && !/^%\d+$/.test(String(from).trim()) ? from : '') || supLive?.name || 'Supervisor').trim();
    const esc = {
      id: uid('esc'),
      ts: Date.now(),
      from: sender,
      taskId: String(taskId || '').trim().toUpperCase(),
      question: q.slice(0, 1200),
      resolved: false,
    };
    team.escalations.push(esc);
    if (team.escalations.length > MAX_ESCALATIONS) team.escalations.splice(0, team.escalations.length - MAX_ESCALATIONS);
    this.pushFeed(team, {
      type: 'ask_user',
      from: sender,
      to: 'User',
      taskId: esc.taskId,
      text: esc.question,
      sessionKey: supLive?.key || '',
    });
    this.changed(project.id);

    // If an explicit hardBlock askUser fired during AUTORUN, atomically transition autorun to hard_block & write Morning Digest.
    if (!internal && team.autorun?.state === 'running' && isExplicitHard) {
      await this.finalizeAutorun(project.id, 'hard_block', q).catch(() => {});
    }

    // Best-effort Feishu push notification if connected
    try {
      if (this.router?.api?.notify && this.router?.chatId) {
        await this.router.api.notify({
          title: `👑 [${project.name}] 主管请求拍板`,
          text: `${sender}${esc.taskId ? ` (${esc.taskId})` : ''}:\n${esc.question}`,
        });
      }
    } catch {
      // ignore if Feishu isn't connected
    }
    return { ok: true, projectId: project.id, escalation: esc };
  }

  resolveEscalation(projectId, escId) {
    const { project, team } = this.ensureTeam(projectId);
    const esc = team.escalations.find((e) => e.id === escId);
    if (!esc) throw new TeamError(404, `找不到待确认项: ${escId}`);
    esc.resolved = true;
    esc.resolvedAt = Date.now();
    this.changed(project.id);
    return this.snapshotProject(project.id);
  }

  // ---- Dual-Leader Council (Low-Context Independent Reviewer + Max 5 Rounds + Hard Gate) ----

  trackPendingReviewerName(name, active) {
    const clean = String(name || '').trim();
    if (!clean) return;
    const prefix = String(this.router?.cfg?.sessions?.namePrefix || '');
    const keys = prefix ? [clean, `${prefix}${clean}`] : [clean];
    for (const k of keys) {
      if (active) this.pendingReviewerNames.add(k);
      else this.pendingReviewerNames.delete(k);
    }
  }

  uniqueReviewerName(project, councilId, preferred = '') {
    const taken = new Set(
      this.liveSessions().flatMap((s) => [s.name, s.tmuxSession].filter(Boolean).map((x) => String(x).toLowerCase())),
    );
    const cleanPref = String(preferred || '').trim();
    if (cleanPref && !taken.has(cleanPref.toLowerCase())) return cleanPref;
    const rawBase = String(project?.name || '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 12);
    const fallbackBase = String(project?.id || 'proj').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 8) || 'proj';
    const base = `${rawBase || fallbackBase}-rev-${String(councilId || 'c').toLowerCase()}`;
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; i < 99; i++) {
      const cand = `${base}-${i}`;
      if (!taken.has(cand.toLowerCase())) return cand;
    }
    return `${base}-${Date.now().toString(36).slice(-3)}`;
  }

  isCouncilReviewer(team, sid, session = null) {
    const sName = String(session?.name || '').trim();
    const sTmux = String(session?.tmuxSession || '').trim();
    if (sid && this.pendingReviewerNames.has(sid)) return true;
    if (sTmux && this.pendingReviewerNames.has(sTmux)) return true;
    if (sName && this.pendingReviewerNames.has(sName)) return true;
    if (!team) return false;
    if (sid && team.members?.[sid]?.isReviewer) return true;
    if (sid && (team.councils || []).some((c) => (c.status === 'open' || c.status === 'escalated') && (c.reviewerId === sid || (Array.isArray(c.reviewers) && c.reviewers.some((r) => r.id === sid))))) return true;
    if (sName || sTmux) {
      for (const m of Object.values(team.members || {})) {
        if (!m?.isReviewer) continue;
        const mName = String(m.name || '').trim();
        if (mName && (mName === sName || mName === sTmux)) return true;
      }
      if ((team.councils || []).some((c) => {
        const rn = String(c?.reviewerName || '').trim();
        if (rn && (rn === sName || rn === sTmux)) return true;
        return Array.isArray(c?.reviewers) && c.reviewers.some((r) => {
          const n = String(r?.name || '').trim();
          return Boolean(n && (n === sName || n === sTmux));
        });
      })) return true;
    }
    return false;
  }

  isReviewerIdentity(team, sid, session = null, member = null) {
    const rec = member || (sid && team?.members?.[sid]) || null;
    if (rec?.isReviewer) return true;
    if (/reviewer/i.test(String(rec?.role || ''))) return true;
    if (this.isCouncilReviewer(team, sid, session)) return true;
    const names = new Set();
    if (session?.name) names.add(String(session.name).trim().toLowerCase());
    if (session?.tmuxSession) names.add(String(session.tmuxSession).trim().toLowerCase());
    if (!names.size && !sid) return false;
    for (const c of (team?.councils || [])) {
      if (sid && (String(c?.reviewerId || '') === sid)) return true;
      const rn = String(c?.reviewerName || '').trim().toLowerCase();
      if (rn && names.has(rn)) return true;
      for (const r of (Array.isArray(c?.reviewers) ? c.reviewers : [])) {
        if (sid && String(r?.id || '') === sid) return true;
        const n = String(r?.name || '').trim().toLowerCase();
        if (n && names.has(n)) return true;
      }
    }
    return false;
  }

  isCouncilLeadIdentity(team, sid, session = null, member = null) {
    if (!team) return false;
    if (team.supervisorId && sid && String(team.supervisorId) === String(sid)) return true;
    const names = new Set();
    if (session?.name) names.add(String(session.name).trim().toLowerCase());
    if (session?.tmuxSession) names.add(String(session.tmuxSession).trim().toLowerCase());
    if (member?.name) names.add(String(member.name).trim().toLowerCase());
    for (const c of (team.councils || [])) {
      const active = !c || !c.status || c.status === 'open' || c.status === 'escalated';
      if (!active) continue;
      if (sid && c.leadId && String(c.leadId) === String(sid)) return true;
      const leadName = String(c.leadName || '').trim().toLowerCase();
      if (leadName && names.has(leadName)) return true;
    }
    return false;
  }

  sessionBelongsToProject(projectId, team, session) {
    if (!projectId || !session) return false;
    const sid = sessionProjectIdentity(session);
    if (!sid) return false;
    if (this.isSessionExplicitlyDetached(sid)) return false;
    if (this.projectStore?.resolveForSession) {
      const res = this.projectStore.resolveForSession(session);
      return Boolean(res && res.projectId === projectId);
    }
    return Boolean(team && (team.supervisorId === sid || team.members?.[sid]));
  }

  isManualModelOverride(session, member = null, team = null) {
    if (!session) return false;
    const sid = sessionProjectIdentity(session);
    if (this.hasManualModelOverride(session, member)) return true;
    if (sid && this.manualModelOverrides?.has?.(sid)) return true;
    if (member?.manualModelOverride) return true;
    if (sid && team?.manualModelOverrides) {
      const mm = team.manualModelOverrides;
      if (mm instanceof Set ? mm.has(sid) : (Array.isArray(mm) ? mm.includes(sid) : Boolean(mm[sid]))) return true;
    }
    return false;
  }

  startPropositionInternal(project, team, rawPrompt, { triggerReason = 'button' } = {}) {
    if (!Number.isFinite(Number(team.nextPropSeq)) || team.nextPropSeq < 1) team.nextPropSeq = 1;
    const id = `P-${String(team.nextPropSeq++).padStart(2, '0')}`;
    const clean = String(rawPrompt || '').replace(/\[council\]/ig, '').trim().slice(0, 4000);
    const prop = {
      id,
      prompt: clean,
      triggerReason: triggerReason || 'button',
      stage: 'planning', // planning -> plan_council -> executing -> accept_council -> accepted | rejected
      planCouncilId: '',
      acceptCouncilId: '',
      taskIds: [],
      startedAt: Date.now(),
      planApprovedAt: 0,
      acceptedAt: 0,
    };
    team.activeProposition = prop;
    const reasonTag = prop.triggerReason === 'commit_pr' ? '（Commit/PR 自动触发）' : prop.triggerReason === 'button' ? '（Council 按钮触发）' : '（双 Leader 商议）';
    this.pushFeed(team, {
      type: 'council',
      from: 'user',
      to: team.supervisorId ? (this.findLiveSessionByIdOrRef(team.supervisorId)?.name || team.supervisorId) : 'Supervisor',
      text: `命题 ${id} 已开启双 Leader 商议门控${reasonTag}: ${oneLine(clean, 100)}`,
    });
    return prop;
  }

  trackPropositionTask(team, taskId) {
    const tid = String(taskId || '').trim().toUpperCase();
    const prop = team?.activeProposition;
    if (!tid || !prop || !['planning', 'plan_council', 'executing'].includes(prop.stage)) return;
    if (!Array.isArray(prop.taskIds)) prop.taskIds = [];
    if (!prop.taskIds.includes(tid)) prop.taskIds.push(tid);
  }

  findBlockingProposition(team) {
    if (!team) return null;
    const prop = team.activeProposition;
    if (prop && prop.stage === 'planning') return prop;
    return null;
  }

  syncPropositionFromCouncil(team, council) {
    const prop = team?.activeProposition;
    if (!prop || !council) return;
    if (council.propositionId && council.propositionId !== prop.id) return;
    const isPlan = council.phase === 'plan' || (prop.planCouncilId && prop.planCouncilId === council.id);
    const isAccept = council.phase === 'accept' || (prop.acceptCouncilId && prop.acceptCouncilId === council.id);
    if (isPlan) {
      if (council.status === 'approved' || council.status === 'resolved_autorun') {
        prop.stage = 'executing';
        prop.planApprovedAt = Date.now();
      } else if (council.status === 'rejected') {
        prop.stage = 'rejected';
      }
    } else if (isAccept) {
      if (council.status === 'approved') {
        prop.stage = 'accepted';
        prop.acceptedAt = Date.now();
      } else if (council.status === 'rejected' || council.status === 'rejected_autorun_rework') {
        prop.stage = 'executing';
        prop.acceptCouncilId = '';
        prop.acceptanceRejectedAt = Date.now();
      }
    }
  }

  resolveCouncilLead(team, council) {
    const targetId = council?.leadId || team?.supervisorId || '';
    const live = targetId ? this.findLiveSessionByIdOrRef(targetId, { allowFuzzy: false }) : null;
    if (live) return live;
    if (council?.leadName) return this.findLiveSessionByIdOrRef(council.leadName, { allowFuzzy: false });
    return null;
  }

  findActiveCouncilForSession(team, sid) {
    if (!team || !sid || !Array.isArray(team.councils)) return null;
    const isSup = Boolean(team.supervisorId && team.supervisorId === sid);
    const now = Date.now();
    const active = [...team.councils].reverse().find(
      (c) => c.status === 'open'
        && !this.isCouncilStale(c, now, this.defaultStaleCouncilMs, team)
        && ((c.leadId ? c.leadId === sid : isSup) || c.reviewerId === sid || (Array.isArray(c.reviewers) && c.reviewers.some((r) => r.id === sid))),
    );
    if (!active) return null;
    const isRev = active.reviewerId === sid || (Array.isArray(active.reviewers) && active.reviewers.some((r) => r.id === sid));
    return {
      id: active.id,
      phase: active.phase || 'general',
      topic: active.topic,
      round: active.round || 1,
      maxRounds: active.maxRounds || DEFAULT_COUNCIL_MAX_ROUNDS,
      waitingOn: active.waitingOn || 'reviewer',
      role: isRev ? 'reviewer' : 'lead',
    };
  }

  findEscalatedCouncilForSession(team, sid) {
    if (!team || !sid || !Array.isArray(team.councils)) return null;
    const isSup = Boolean(team.supervisorId && team.supervisorId === sid);
    const esc = [...team.councils].reverse().find(
      (c) => c.status === 'escalated' && (c.leadId ? c.leadId === sid : isSup),
    );
    if (!esc) return null;
    return {
      id: esc.id,
      phase: esc.phase || 'general',
      topic: esc.topic,
      round: esc.round || 1,
      maxRounds: esc.maxRounds || DEFAULT_COUNCIL_MAX_ROUNDS,
    };
  }

  findPendingEscalationForSession(team, sid, sessionName = '', activeTaskId = '') {
    if (!team || !sid || !Array.isArray(team.escalations)) return null;
    const open = team.escalations.filter((e) => e && !e.resolved);
    if (!open.length) return null;
    const isSup = Boolean(team.supervisorId && team.supervisorId === sid);
    if (isSup) {
      const latest = open.at(-1);
      return { id: latest.id, from: latest.from || '', taskId: latest.taskId || '', question: cleanText(latest.question, 160) };
    }
    const lowerName = String(sessionName || '').trim().toLowerCase();
    const upperTask = String(activeTaskId || '').trim().toUpperCase();
    const mine = [...open].reverse().find((e) => {
      const fromLow = String(e.from || '').trim().toLowerCase();
      const tidUp = String(e.taskId || '').trim().toUpperCase();
      return (lowerName && (fromLow === lowerName || fromLow.endsWith(` ${lowerName}`)))
        || (upperTask && tidUp && tidUp === upperTask);
    });
    if (!mine) return null;
    return { id: mine.id, from: mine.from || '', taskId: mine.taskId || '', question: cleanText(mine.question, 160) };
  }

  findBlockingCouncil(team, taskId = '') {
    if (!team || !Array.isArray(team.councils)) return null;
    const tid = String(taskId || '').trim().toUpperCase();
    for (const c of team.councils) {
      if (c.status !== 'open' && c.status !== 'escalated') continue;
      if (c.hardGate === false) continue;
      // During Acceptance Council REVISE (waitingOn === 'lead'), allow Lead to dispatch rework Workers to fix defects
      if (c.phase === 'accept' && c.status === 'open' && c.waitingOn === 'lead') continue;
      if (c.gateProject) return c;
      if (tid && Array.isArray(c.taskIds) && c.taskIds.includes(tid)) return c;
    }
    return null;
  }

  findCouncil(team, councilId = '') {
    const list = team?.councils || [];
    const cid = String(councilId || '').trim().toUpperCase();
    if (cid) return list.find((c) => c.id.toUpperCase() === cid) || null;
    return [...list].reverse().find((c) => c.status === 'open')
      || [...list].reverse().find((c) => c.status === 'escalated')
      || list.at(-1)
      || null;
  }

  councilReviewerList(council) {
    if (!council) return [];
    if (Array.isArray(council.reviewers) && council.reviewers.length) return council.reviewers;
    if (council.reviewerId) {
      return [{
        id: council.reviewerId,
        key: council.reviewerKey || council.reviewerId,
        name: council.reviewerName || 'Reviewer',
        agent: 'agy',
        model: council.reviewerModel || DEFAULT_REVIEWER_MODEL,
        roundVerdict: '',
        roundSummary: '',
        lastVerdictRound: council.lastVerdictRound || 0,
      }];
    }
    return [];
  }

  scheduleReviewerRetire(projectId, council, reason = '双 Leader 商议已结束') {
    const team = this.data.teams[projectId];
    if (!team) return;
    const graceMs = Math.min(this.defaultRetireGraceMs, 6000);
    for (const r of this.councilReviewerList(council)) {
      if (!r?.id) continue;
      const member = team.members?.[r.id];
      if (!member || member.spawnedBy !== 'supervisor' || member.humanTakeover) continue;
      this.maybeScheduleAutoRetire(projectId, r.id, { reason, graceMs });
    }
  }

  async acquireReviewerSession(project, team, {
    councilId,
    priorReviewerId = '',
    agent = 'agy',
    model = '',
    effort = '',
    revName = '',
    revPrompt = '',
    leadName = 'Supervisor',
  }) {
    // 1) Reuse Plan Reviewer in Acceptance phase (live or retired-resumable) to preserve codebase context!
    // Never reuse, deliver to, overwrite, or schedule retirement for a human-taken-over Reviewer.
    if (priorReviewerId) {
      const priorMember = team.members?.[priorReviewerId];
      const livePrior = priorMember?.humanTakeover
        ? null
        : this.findLiveSessionByIdOrRef(priorReviewerId, { allowFuzzy: false, projectId: project.id });
      const liveSid = livePrior ? sessionProjectIdentity(livePrior) : '';
      const liveMember = liveSid ? team.members?.[liveSid] : null;
      const isTakenOver = Boolean(priorMember?.humanTakeover || liveMember?.humanTakeover);
      if (!isTakenOver) {
        if (livePrior && livePrior.kind !== 'shell' && (!agent || livePrior.kind === agent)) {
          this.cancelAutoRetire(project.id, liveSid);
          await this.deliver(livePrior, revPrompt);
          // Re-read latest humanTakeover state AFTER await deliver() to close async TOCTOU window.
          const refreshedLiveSid = sessionProjectIdentity(livePrior) || liveSid;
          const latestLiveRec = refreshedLiveSid ? team.members?.[refreshedLiveSid] : null;
          const latestOrigLiveRec = (liveSid && liveSid !== refreshedLiveSid) ? team.members?.[liveSid] : null;
          const latestPriorRec = priorReviewerId ? team.members?.[priorReviewerId] : null;
          const takenOverAfterDeliver = Boolean(
            latestLiveRec?.humanTakeover
            || latestOrigLiveRec?.humanTakeover
            || latestPriorRec?.humanTakeover
          );
          if (!takenOverAfterDeliver) {
            this.ensureMemberRecord(team, livePrior, {
              role: `Reviewer (${councilId})`,
              spawnedBy: 'supervisor',
              isReviewer: true,
              agent: livePrior.kind || agent,
              cwd: livePrior.cwd || project.rootCwd || '~',
              spawnSessionKey: livePrior.key || '',
              spawnPaneInstanceId: extractSessionPaneInstanceId(livePrior),
              spawnTmuxSession: livePrior.tmuxSession || '',
              humanTakeover: false,
              retired: false,
            });
            return { session: livePrior, sid: refreshedLiveSid, reused: true };
          }
          log('info', 'team.reviewer_reuse_takeover_fallback', {
            projectId: project.id,
            councilId,
            priorReviewerId,
            sid: refreshedLiveSid,
            phase: 'deliver',
          });
        } else {
          const retiredRec = team.members?.[priorReviewerId];
          if (retiredRec?.retired && !retiredRec.humanTakeover && retiredRec.conversationId && (!agent || String(retiredRec.agent || '').toLowerCase() === agent)) {
            try {
              const rev = await this.reviveWorker(project.id, priorReviewerId, { prompt: revPrompt, actor: leadName, force: true });
              const liveRev = rev.session;
              const sid = sessionProjectIdentity(liveRev);
              // Re-read latest humanTakeover state AFTER await reviveWorker() to close async TOCTOU window.
              const latestSidRec = sid ? team.members?.[sid] : null;
              const latestPriorRec = priorReviewerId ? team.members?.[priorReviewerId] : null;
              const takenOverAfterRevive = Boolean(latestSidRec?.humanTakeover || latestPriorRec?.humanTakeover);
              if (!takenOverAfterRevive) {
                this.ensureMemberRecord(team, liveRev, {
                  role: `Reviewer (${councilId})`,
                  spawnedBy: 'supervisor',
                  isReviewer: true,
                  agent: liveRev.kind || agent,
                  cwd: liveRev.cwd || project.rootCwd || '~',
                  spawnSessionKey: liveRev.key || '',
                  spawnPaneInstanceId: extractSessionPaneInstanceId(liveRev),
                  spawnTmuxSession: liveRev.tmuxSession || '',
                  humanTakeover: false,
                  retired: false,
                });
                return { session: liveRev, sid, reused: true };
              }
              log('info', 'team.reviewer_reuse_takeover_fallback', {
                projectId: project.id,
                councilId,
                priorReviewerId,
                sid,
                phase: 'revive',
              });
            } catch (err) {
              log('warn', 'team.reviewer_reuse_fallback', { projectId: project.id, priorReviewerId, message: err.message });
            }
          }
        }
      }
    }

    // 2) Fresh spawn
    this.trackPendingReviewerName(revName, true);
    let created;
    try {
      created = await this.router.api.new({
        name: revName,
        agent,
        cwd: project.rootCwd || '~',
        prompt: revPrompt,
        resume: 'new',
        model,
        effort,
        keepDefaultModel: true,
        yolo: true,
        attach: false,
      });
    } finally {
      this.trackPendingReviewerName(revName, false);
    }
    const liveRev = this.router.registry.sessions.get(created.key) || created;
    this.projectStore.assign(liveRev, project.id);
    const revSid = sessionProjectIdentity(liveRev);
    this.ensureMemberRecord(team, liveRev, {
      role: `Reviewer (${councilId})`,
      spawnedBy: 'supervisor',
      isReviewer: true,
      agent: liveRev.kind || agent,
      cwd: liveRev.cwd || project.rootCwd || '~',
      spawnSessionKey: liveRev.key || '',
      spawnPaneInstanceId: extractSessionPaneInstanceId(liveRev),
      spawnTmuxSession: liveRev.tmuxSession || '',
      humanTakeover: false,
      retired: false,
    });
    return { session: liveRev, sid: revSid, reused: false };
  }

  _pruneCouncils(team, maxResolved = MAX_COUNCILS) {
    if (!team || !Array.isArray(team.councils)) return;
    const isUnresolved = (c) => Boolean(c && (c.status === 'open' || c.status === 'escalated'));
    let resolvedCount = 0;
    for (const c of team.councils) {
      if (!isUnresolved(c)) resolvedCount += 1;
    }
    let toDrop = Math.max(0, resolvedCount - maxResolved);
    if (toDrop <= 0) return;
    // P1 #34: Only trim resolved history; ALL unresolved (open / escalated) councils are preserved permanently.
    team.councils = team.councils.filter((c) => {
      if (isUnresolved(c)) return true;
      if (toDrop > 0) {
        toDrop -= 1;
        return false;
      }
      return true;
    });
  }

  _bumpCouncilVersion(council) {
    if (!council) return 0;
    council.version = (Number(council.version) || 0) + 1;
    return council.version;
  }

  async openCouncil(projectId, {
    topic = '',
    brief = '',
    taskIds = [],
    gateProject = false,
    hardGate = true,
    phase = '',
    propositionId = '',
    triggerSource = '',
    model = '',
    maxRounds = null,
    actor = 'Supervisor',
    leadId = '',
    leadName: customLeadName = '',
  } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const cleanTopic = String(topic || '').trim();
    if (!cleanTopic) throw new TeamError(400, '请提供双 Leader 商议议题 (topic)。');
    const chosenModel = String(model || team.reviewerModel || DEFAULT_REVIEWER_MODEL).trim();
    if (!/^[A-Za-z0-9._:/-]+$/.test(chosenModel)) throw new TeamError(400, `无效的 Reviewer 模型标识: ${chosenModel}`);
    const roundsCap = Number.isFinite(Number(maxRounds)) && Number(maxRounds) >= 1
      ? Math.min(MAX_COUNCIL_ROUNDS_CAP, Math.floor(Number(maxRounds)))
      : (team.councilMaxRounds || DEFAULT_COUNCIL_MAX_ROUNDS);
    const cleanTasks = [...new Set((Array.isArray(taskIds) ? taskIds : String(taskIds || '').split(','))
      .map((x) => String(x || '').trim().toUpperCase())
      .filter(Boolean))];
    const effectiveLeadId = String(leadId || team.supervisorId || '').trim();
    const isSupCaller = !team.supervisorId || !effectiveLeadId || effectiveLeadId === team.supervisorId;
    const explicitPhase = String(phase || '').trim().toLowerCase();
    const normPhase = VALID_COUNCIL_PHASES.has(explicitPhase)
      ? explicitPhase
      : ((team.activeProposition?.stage === 'planning' && isSupCaller) ? 'plan' : 'general');
    const propRefId = String(
      propositionId
      || ((normPhase === 'plan' || (normPhase === 'accept' && isSupCaller)) ? (team.activeProposition?.id || '') : ''),
    ).trim();
    const linkedProp = (team.activeProposition && propRefId && team.activeProposition.id === propRefId)
      ? team.activeProposition
      : ((normPhase === 'plan' || normPhase === 'accept') ? team.activeProposition : null);
    const resolvedTriggerSource = String(triggerSource || linkedProp?.triggerReason || '').trim();
    const now = Date.now();
    // Reserve council seq BEFORE awaiting router.api.new() to prevent concurrent duplicate IDs/names!
    const id = `C-${String(team.nextCouncilSeq++).padStart(2, '0')}`;
    const supLive = effectiveLeadId ? this.findLiveSessionByIdOrRef(effectiveLeadId, { allowFuzzy: false, projectId: project.id }) : null;
    const leadName = String(customLeadName || supLive?.name || team.members?.[effectiveLeadId]?.name || actor || 'Supervisor').trim();
    const rawBrief = String(brief || '').trim();
    const cleanBrief = rawBrief.length > 12000
      ? `${rawBrief.slice(0, 11920)}\n\n[...超过 12,000 字已截断，请按需用只读工具核查完整文件/最新回复]`
      : rawBrief;

    const council = {
      id,
      version: 1,
      phase: normPhase,
      propositionId: propRefId,
      triggerSource: resolvedTriggerSource,
      leadId: effectiveLeadId,
      leadName,
      topic: cleanTopic.slice(0, 140),
      brief: cleanBrief,
      taskIds: cleanTasks,
      gateProject: Boolean(gateProject || normPhase === 'plan'),
      hardGate: hardGate !== false,
      reviewerModel: chosenModel,
      maxRounds: roundsCap,
      round: 1,
      status: 'open',
      waitingOn: 'reviewer',
      preparing: true,
      reviewerId: '',
      reviewerKey: '',
      reviewerName: '',
      expectedReviewerCount: 0,
      reviewers: [],
      turns: [{
        round: 1,
        role: 'lead',
        actor: leadName,
        verdict: 'propose',
        content: cleanBrief || cleanTopic,
        ts: now,
      }],
      decisionNote: '',
      decidedBy: '',
      escalationId: '',
      lastVerdictRound: 0,
      lastVerdictAt: 0,
      roundDispatchedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const gatedTasks = cleanTasks
      .map((tid) => team.tasks.find((t) => t.id.toUpperCase() === tid))
      .filter(Boolean);
    const ledgerSummary = renderLedgerSummary(team.ledger || []);
    const revPrompt = buildReviewerCouncilPrompt({
      project,
      council,
      leadName,
      ledgerSummary,
      gatedTasks,
      autorunPolicy: buildAutorunCouncilPolicy(team.autorun),
    });

    const codexConfigured = Boolean(this.router?.cfg?.agents?.codex?.command);
    const codexEnabled = typeof team.codexReviewerEnabled === 'boolean'
      ? team.codexReviewerEnabled
      : this.defaultCodexReviewerEnabled;
    const codexModel = String(team.codexReviewerModel || DEFAULT_CODEX_REVIEWER_MODEL).trim();

    // Default reviewer is Codex GPT-6.3-Astra · high ('codex:gpt-6.3-astra'). When a `codex:` selector
    // is chosen, run it as the SINGLE primary reviewer (never spawn a duplicate parallel Codex peer).
    const requestedCodexPrimary = chosenModel.startsWith('codex:');
    let primaryAgent = 'agy';
    let primaryModel = chosenModel;
    let primaryEffort = '';
    if (requestedCodexPrimary) {
      if (codexConfigured) {
        primaryAgent = 'codex';
        primaryModel = chosenModel.slice('codex:'.length).trim() || codexModel;
        primaryEffort = DEFAULT_CODEX_REVIEWER_EFFORT;
      } else {
        // Graceful fallback when codex command is unavailable (e.g. minimal test env): use AGY Carbon-high.
        primaryAgent = 'agy';
        primaryModel = 'gemini-4-carbon-high';
        primaryEffort = '';
      }
    }
    const codexPrimary = primaryAgent === 'codex';
    // Legacy dual-reviewer mode stays intact for explicit non-codex primaries (e.g. gemini-4-carbon-high).
    const useCodexReviewer = Boolean(!codexPrimary && codexEnabled && codexConfigured && codexModel);

    const priorPlan = (normPhase === 'accept' && propRefId)
      ? [...(team.councils || [])].reverse().find((c) => c.id === team.activeProposition?.planCouncilId || (c.propositionId === propRefId && c.phase === 'plan'))
      : null;
    const priorReviewers = priorPlan ? this.councilReviewerList(priorPlan) : [];
    const priorPrimary = priorReviewers.find((r) => (r.agent || 'agy') === primaryAgent) || priorReviewers[0] || null;
    const priorCodex = useCodexReviewer
      ? (priorReviewers.find((r) => r.agent === 'codex' && r.id !== priorPrimary?.id) || null)
      : null;

    const revName = this.uniqueReviewerName(project, id);
    const codexRevName = useCodexReviewer ? this.uniqueReviewerName(project, `${id}-cx`) : '';

    // P1 #35: Pre-register ALL expected reviewer placeholder slots BEFORE spawning any session,
    // so a fast vote on one seat while the peer is still preparing NEVER settles prematurely.
    const primaryDispatchedAt = Date.now();
    const codexDispatchedAt = primaryDispatchedAt;
    const specs = [{
      slotIndex: 0,
      kind: 'primary',
      priorReviewerId: priorPrimary?.id || '',
      agent: primaryAgent,
      model: primaryModel,
      effort: primaryEffort,
      revName,
      dispatchedAt: primaryDispatchedAt,
      seedId: priorPrimary?.id || '',
      seedKey: priorPrimary?.key || '',
      seedName: priorPrimary?.name || revName,
    }];
    if (useCodexReviewer) {
      specs.push({
        slotIndex: 1,
        kind: 'codex',
        priorReviewerId: priorCodex?.id || '',
        agent: 'codex',
        model: codexModel,
        effort: DEFAULT_CODEX_REVIEWER_EFFORT,
        revName: codexRevName,
        dispatchedAt: codexDispatchedAt,
        seedId: priorCodex?.id || '',
        seedKey: priorCodex?.key || '',
        seedName: priorCodex?.name || codexRevName,
      });
    }
    council.expectedReviewerCount = specs.length;
    council.reviewers = specs.map((spec) => ({
      slotIndex: spec.slotIndex,
      id: spec.seedId,
      key: spec.seedKey,
      name: spec.seedName,
      agent: spec.agent,
      model: spec.model,
      reused: false,
      ready: false,
      dispatchedAt: 0,
      roundVerdict: '',
      roundSummary: '',
      lastVerdictRound: 0,
    }));

    team.councils.push(council);
    this._pruneCouncils(team);
    this.changed(project.id);

    const updateSlotInPlace = (spec, out) => {
      if (!out?.session) return;
      if (!Array.isArray(council.reviewers)) council.reviewers = [];
      let idx = council.reviewers.findIndex((r) => r && r.slotIndex === spec.slotIndex);
      if (idx < 0) idx = council.reviewers.findIndex((r) => r && r.id && r.id === out.sid);
      const prev = idx >= 0 ? council.reviewers[idx] : {};
      // Preserve any vote that arrived during preparing on this slot!
      const updated = {
        ...prev,
        slotIndex: spec.slotIndex,
        id: out.sid,
        key: out.session.key,
        name: out.session.name,
        agent: out.session.kind || spec.agent,
        model: spec.model,
        reused: Boolean(out.reused),
        ready: true,
        dispatchedAt: spec.dispatchedAt,
        roundVerdict: prev.roundVerdict || '',
        roundSummary: prev.roundSummary || '',
        lastVerdictRound: prev.lastVerdictRound || 0,
      };
      if (idx >= 0) council.reviewers[idx] = updated;
      else council.reviewers.push(updated);
      if (!council.reviewerId) {
        council.reviewerId = out.sid;
        council.reviewerKey = out.session.key;
        council.reviewerName = out.session.name;
      }
      this.save();
    };

    const primarySpec = specs[0];
    const codexSpec = specs[1] || null;
    const primaryTask = this.acquireReviewerSession(project, team, {
      councilId: id,
      priorReviewerId: primarySpec.priorReviewerId,
      agent: primarySpec.agent,
      model: primarySpec.model,
      effort: primarySpec.effort,
      revName: primarySpec.revName,
      revPrompt,
      leadName,
    }).then((out) => {
      updateSlotInPlace(primarySpec, out);
      return out;
    });
    const codexTask = codexSpec
      ? this.acquireReviewerSession(project, team, {
        councilId: id,
        priorReviewerId: codexSpec.priorReviewerId,
        agent: codexSpec.agent,
        model: codexSpec.model,
        effort: codexSpec.effort,
        revName: codexSpec.revName,
        revPrompt,
        leadName,
      }).then((out) => {
        updateSlotInPlace(codexSpec, out);
        return out;
      }).catch((err) => {
        log('warn', 'team.codex_reviewer_spawn_failed', { projectId: project.id, councilId: id, message: err.message });
        return null;
      })
      : Promise.resolve(null);

    const [primaryRes, codexRes] = await Promise.allSettled([primaryTask, codexTask]);
    if (primaryRes.status === 'rejected') {
      // Clean up codex reviewer ONLY if it was freshly spawned so we never kill an already-existing reused Plan Reviewer!
      const codexVal = codexRes.status === 'fulfilled' ? codexRes.value : null;
      if (codexVal?.session && !codexVal.reused) {
        this.router.tmux.killSession(codexVal.session.tmuxSession, { key: codexVal.session.key }).catch(() => {});
        if (codexVal.sid && team.members?.[codexVal.sid]) {
          delete team.members[codexVal.sid];
        }
      }
      const errMsg = String(primaryRes.reason?.message || primaryRes.reason || 'unknown error');
      await this.withCouncilLock(`${project.id}:${council.id}`, async () => {
        const curTeam = this.data.teams[project.id] || team;
        const curCouncil = this.findCouncil(curTeam, council.id);
        if (!curCouncil) return;
        curCouncil.preparing = false;
        const anyVote = Boolean(curCouncil.lastVerdictRound) || (curCouncil.reviewers || []).some((r) => r && r.lastVerdictRound > 0);
        if (!anyVote) {
          const idx = curTeam.councils.indexOf(curCouncil);
          if (idx >= 0) curTeam.councils.splice(idx, 1);
          this.changed(project.id);
          return;
        }
        curCouncil.status = 'escalated';
        curCouncil.waitingOn = '';
        curCouncil.decidedBy = 'system';
        curCouncil.decisionNote = `主席 Reviewer 启动失败（${errMsg}），已保留筹备期早票并转为升级待处理`;
        curCouncil.updatedAt = Date.now();
        this.pushFeed(curTeam, {
          type: 'council',
          from: 'system',
          to: leadName,
          taskId: curCouncil.taskIds?.[0] || '',
          text: `[ESCALATED] 商议 ${curCouncil.id} 主席 Reviewer 启动失败（${oneLine(errMsg, 120)}），已退出筹备态并升级人工处理`,
        });
        this.changed(project.id);
      });
      throw primaryRes.reason;
    }
    const primaryOut = primaryRes.value;
    const codexOut = codexRes.status === 'fulfilled' ? codexRes.value : null;
    const liveRev = primaryOut.session;
    const revSid = primaryOut.sid;

    updateSlotInPlace(primarySpec, primaryOut);
    if (codexSpec && codexOut?.session) {
      updateSlotInPlace(codexSpec, codexOut);
    } else if (codexSpec) {
      // Optional secondary reviewer failed to spawn: drop unready placeholder with no vote.
      council.reviewers = (council.reviewers || []).filter((r) => r && (r.slotIndex !== codexSpec.slotIndex || r.ready || r.lastVerdictRound > 0));
    }
    council.expectedReviewerCount = council.reviewers.length;
    council.reviewerId = revSid;
    council.reviewerKey = liveRev.key;
    council.reviewerName = liveRev.name;
    council.reusedReviewer = Boolean(primaryOut.reused || codexOut?.reused);
    council.preparing = false;
    council.roundDispatchedAt = Math.min(primaryDispatchedAt, council.roundDispatchedAt || primaryDispatchedAt);
    this._pruneCouncils(team);
    if (team.activeProposition && (council.phase === 'plan' || isSupCaller) && (!propRefId || propRefId === team.activeProposition.id)) {
      if (council.phase === 'plan' && team.activeProposition.stage === 'planning') {
        team.activeProposition.planCouncilId = council.id;
        team.activeProposition.stage = 'plan_council';
      } else if (council.phase === 'accept' && team.activeProposition.stage === 'executing' && isSupCaller) {
        team.activeProposition.acceptCouncilId = council.id;
        team.activeProposition.stage = 'accept_council';
      }
    }

    const phaseLbl = council.phase === 'accept' ? ' [验收评审]' : council.phase === 'plan' ? ' [实现评审]' : '';
    const revDesc = council.reviewers.map((r) => `${r.model}${r.reused ? '(复用)' : ''}`).join(' + ');
    this.pushFeed(team, {
      type: 'council',
      from: leadName,
      to: council.reviewers.map((r) => r.name).join(', '),
      taskId: cleanTasks[0] || '',
      text: `发起双 Leader 商议${phaseLbl} ${id}「${council.topic}」· Reviewer: ${revDesc} (上限 ${roundsCap} 轮${council.hardGate ? ' · 硬门控' : ''})`,
      sessionKey: liveRev.key,
    });
    this.changed(project.id);

    // If all expected reviewers already submitted their Round 1 vote during preparing, settle ONCE under lock!
    await this.withCouncilLock(`${project.id}:${council.id}`, async () => {
      const curTeam = this.data.teams[project.id] || team;
      const curCouncil = this.findCouncil(curTeam, council.id);
      if (!curCouncil || curCouncil.status !== 'open' || curCouncil.waitingOn !== 'reviewer') return;
      if (curCouncil.lastVerdictRound === curCouncil.round) return;
      const curReviewers = this.councilReviewerList(curCouncil);
      const expectedCount = Math.max(curReviewers.length, Number(curCouncil.expectedReviewerCount || 0));
      const allVoted = expectedCount > 0
        && curReviewers.length >= expectedCount
        && curReviewers.every((r) => r && r.ready !== false && r.lastVerdictRound === curCouncil.round);
      if (!allVoted) return;
      const lastVoter = curReviewers.at(-1);
      await this._settleCouncilRoundLocked(project, curTeam, curCouncil, {
        verdict: lastVoter?.roundVerdict || 'approve',
        summary: lastVoter?.roundSummary || '',
        voterName: lastVoter?.name || curCouncil.reviewerName || 'Reviewer',
        now: Date.now(),
        isImmediateHardEscalate: false,
      });
    });

    return {
      ok: true,
      projectId: project.id,
      council,
      reviewer: liveRev,
      reviewers: council.reviewers,
      reusedReviewer: council.reusedReviewer,
      team: this.snapshotProject(project.id),
    };
  }

  async submitCouncilVerdict(projectId, councilId, { verdict = '', summary = '', actor = 'Reviewer', fromRef = '', offlinePeerDegrade = false } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const initialCouncil = this.findCouncil(team, councilId);
    if (!initialCouncil) throw new TeamError(404, `找不到商议议题: ${councilId || '(当前无活动议题)'}`);
    return this.withCouncilLock(`${project.id}:${initialCouncil.id}`, async () => {
      const curTeam = this.data.teams[project.id] || team;
      return this._submitCouncilVerdictLocked(project, curTeam, initialCouncil.id, { verdict, summary, actor, fromRef, offlinePeerDegrade });
    });
  }

  async _submitCouncilVerdictLocked(project, team, councilId, { verdict = '', summary = '', actor = 'Reviewer', fromRef = '', offlinePeerDegrade = false } = {}) {
    const council = this.findCouncil(team, councilId);
    if (!council) throw new TeamError(404, `找不到商议议题: ${councilId || '(当前无活动议题)'}`);
    if (council.status !== 'open') {
      throw new TeamError(409, `商议 ${council.id} 当前状态为 ${council.status.toUpperCase()}，无法继续提交裁决。`);
    }
    if (council.waitingOn !== 'reviewer' || council.lastVerdictRound === council.round) {
      throw new TeamError(409, `商议 ${council.id} 第 ${council.round} 轮当前等待主 Leader 回应（或已提交过裁决），请勿重复提交。`);
    }
    const v = String(verdict || '').trim().toLowerCase();
    if (!VALID_COUNCIL_VERDICTS.has(v)) {
      throw new TeamError(400, `无效的商议裁决: ${verdict}（可选 approve / revise / escalate）`);
    }
    const cleanSum = cleanText(summary || '(未附带详细说明)', 2400);
    const now = Date.now();
    const reviewers = this.councilReviewerList(council);
    const expectedCount = Math.max(reviewers.length, Number(council.expectedReviewerCount || 0));
    const readyCount = reviewers.filter((r) => r && r.ready !== false).length;
    const isPreparing = Boolean(council.preparing);
    const isMultiReviewer = expectedCount > 1 || reviewers.length > 1;
    const matchSlot = (refStr) => {
      const cleanRef = String(refStr || '').trim();
      if (!cleanRef) return null;
      const sess = this.findLiveSessionByIdOrRef(cleanRef, { allowFuzzy: false, projectId: project.id });
      const sid = sess ? sessionProjectIdentity(sess) : '';
      const name = sess?.name || cleanRef;
      return reviewers.find((r) => (
        (sid && r.id && r.id === sid)
        || (r.id && r.id === cleanRef)
        || (r.key && r.key === cleanRef)
        || (r.name && r.name === cleanRef)
        || (name && ((r.name && r.name === name) || (r.key && r.key === name) || (r.id && r.id === name)))
      )) || null;
    };
    const normFrom = String(fromRef || '').trim();
    const normActor = String(actor || '').trim();
    let revEntry = (normFrom ? matchSlot(normFrom) : null) || (normActor ? matchSlot(normActor) : null);
    if (!revEntry && !offlinePeerDegrade) {
      if (isMultiReviewer) {
        throw new TeamError(400, `双审商议 ${council.id} 无法识别提交裁决的 Reviewer 身份 (${normFrom || normActor || 'unknown'})，请携带 --from <Reviewer会话名> 或从对应 Reviewer 会话内执行。`);
      }
      revEntry = reviewers[0] || null;
    }
    if (revEntry && revEntry.lastVerdictRound === council.round) {
      throw new TeamError(409, `Reviewer ${revEntry.name || 'Reviewer'} 已提交第 ${council.round} 轮裁决，请勿重复提交或覆写早票。`);
    }

    const voterName = revEntry?.name || council.reviewerName || normActor || normFrom || 'Reviewer';
    if (offlinePeerDegrade) {
      // Mark all remaining offline pending peers as degraded-offline and settle using surviving voters only
      for (const r of reviewers) {
        if (r.lastVerdictRound !== council.round) {
          r.roundVerdict = 'abstain_offline';
          r.roundSummary = cleanSum;
          r.lastVerdictRound = council.round;
        }
      }
      council.turns.push({
        round: council.round,
        role: 'system',
        actor: 'offline-peer-guard',
        verdict: v,
        content: cleanSum,
        ts: now,
      });
    } else {
      if (revEntry) {
        revEntry.roundVerdict = v;
        revEntry.roundSummary = cleanSum;
        revEntry.lastVerdictRound = council.round;
      }
      council.turns.push({
        round: council.round,
        role: 'reviewer',
        actor: voterName,
        verdict: v,
        content: cleanSum,
        ts: now,
      });
    }
    council.updatedAt = now;

    // Dual-reviewer consensus & preparing guard: unless escalating immediately (or explicit [HARD_BLOCK] during AUTORUN),
    // never settle while preparing, while readyCount < expectedReviewerCount, or while any expected slot has not voted.
    const isAutorunActive = team.autorun?.state === 'running';
    const isImmediateHardEscalate = v === 'escalate' && (!isAutorunActive || /\[HARD_BLOCK\]|--hard-block\b/i.test(cleanSum));
    const pendingPeers = reviewers.filter((r) => r.lastVerdictRound !== council.round);
    const mustWaitPreparing = isPreparing || readyCount < expectedCount;
    if (!isImmediateHardEscalate && !offlinePeerDegrade && (mustWaitPreparing || (isMultiReviewer && pendingPeers.length > 0))) {
      const canOfflineDegrade = !mustWaitPreparing && pendingPeers.length > 0 && pendingPeers.every((r) => !this.isReviewerLive(r));
      const dispatchedAt = Number(council.roundDispatchedAt || council.createdAt || 0);
      const graceMs = this.defaultOfflinePeerGraceMs;
      const elapsed = dispatchedAt > 0 ? Math.max(0, now - dispatchedAt) : graceMs;
      if (canOfflineDegrade && elapsed >= graceMs) {
        for (const r of pendingPeers) {
          r.roundVerdict = 'abstain_offline';
          r.roundSummary = '并行二审会话已离线退出，自动降级按存活主审裁决结算';
          r.lastVerdictRound = council.round;
        }
      } else {
        if (canOfflineDegrade) {
          const peerTimerKey = `${project.id}:${council.id}`;
          const prevTimer = this.peerDegradeTimers.get(peerTimerKey);
          if (prevTimer) clearTimeout(prevTimer);
          const waitMs = Math.max(1000, graceMs - elapsed + 250);
          const pt = setTimeout(() => {
            this.peerDegradeTimers.delete(peerTimerKey);
            this.sweepOfflineCouncilPeers().catch((err) => log('warn', 'team.offline_peer_timer', { projectId: project.id, councilId: council.id, message: err.message }));
          }, waitMs);
          pt.unref?.();
          this.peerDegradeTimers.set(peerTimerKey, pt);
        }
        const totalExpected = Math.max(reviewers.length, expectedCount);
        const votedCnt = reviewers.filter((r) => r.lastVerdictRound === council.round).length;
        const waitingNames = pendingPeers.map((r) => r.name || `slot-${r.slotIndex ?? '?'}`);
        council.status = 'open';
        council.waitingOn = 'reviewer';
        this.pushFeed(team, {
          type: 'council',
          from: voterName,
          to: waitingNames.join(', '),
          taskId: council.taskIds[0] || '',
          text: `[${votedCnt}/${totalExpected} ${v.toUpperCase()} R${council.round}/${council.maxRounds}] ${voterName} 已提交裁决，等待 ${waitingNames.join(', ') || '其余席位准备完成'}`,
        });
        this.changed(project.id);
        return {
          ok: true,
          projectId: project.id,
          council,
          status: council.status,
          waitingForPeers: waitingNames,
          preparing: isPreparing,
          team: this.snapshotProject(project.id),
        };
      }
    }

    return this._settleCouncilRoundLocked(project, team, council, {
      verdict: v,
      summary: cleanSum,
      voterName,
      now,
      isImmediateHardEscalate,
    });
  }

  async _settleCouncilRoundLocked(project, team, council, { verdict: v, summary: cleanSum, voterName, now = Date.now(), isImmediateHardEscalate = false } = {}) {
    const reviewers = this.councilReviewerList(council);
    // All reviewers for this round have voted (or offline peer degraded / immediate hard escalate) -> compute final round verdict & merged summary!
    const activeReviewers = reviewers.filter((r) => r.roundVerdict !== 'abstain_offline');
    const anyReviewerEscalated = v === 'escalate' || activeReviewers.some((r) => r.roundVerdict === 'escalate');
    const anyReviewerHardBlock = activeReviewers.some((r) => r.roundVerdict === 'escalate' && /\[HARD_BLOCK\]|--hard-block\b/i.test(String(r.roundSummary || '')))
      || (v === 'escalate' && /\[HARD_BLOCK\]|--hard-block\b/i.test(cleanSum));
    const finalVerdict = anyReviewerEscalated
      ? 'escalate'
      : (activeReviewers.some((r) => r.roundVerdict === 'revise') ? 'revise' : v);
    const finalSummary = (reviewers.length > 1 && !isImmediateHardEscalate)
      ? cleanText(reviewers.map((r) => {
        const vLbl = r.roundVerdict === 'abstain_offline' ? 'OFFLINE·已降级跳过' : (r.roundVerdict || 'approve').toUpperCase();
        return `#### [${r.name} · ${r.model} · ${vLbl}]\n${r.roundSummary || '(无附加说明)'}`;
      }).join('\n\n'), 3600)
      : cleanSum;
    const revName = (reviewers.length > 1 && !isImmediateHardEscalate)
      ? (activeReviewers.length ? activeReviewers : reviewers).map((r) => r.name).join(' + ')
      : voterName;

    council.lastVerdictRound = council.round;
    council.lastVerdictAt = now;

    const supLive = this.resolveCouncilLead(team, council);
    this.clearCouncilNudgeTimers(council.id, project.id);

    if (finalVerdict === 'approve') {
      council.status = 'approved';
      council.waitingOn = '';
      council.decidedBy = revName;
      council.decisionNote = finalSummary;
      this.syncPropositionFromCouncil(team, council);
      const isAccept = council.phase === 'accept'
        || Boolean(team.activeProposition?.acceptCouncilId && team.activeProposition.acceptCouncilId === council.id);
      if (isAccept) {
        const acceptTaskIds = this._acceptanceDoneTaskIds(team, council);
        this._autoVerifyEvidenceForProject(
          team,
          acceptTaskIds,
          { verifiedBy: 'reviewer', verificationSource: 'council_accept', note: `独立验收商议 ${council.id} 通过` },
        );
      }
      this.pushFeed(team, {
        type: 'council',
        from: revName,
        to: supLive?.name || team.supervisorId || 'Supervisor',
        taskId: council.taskIds[0] || '',
        text: isAccept
          ? `[ACCEPT PASS] 验收商议 ${council.id} 第 ${council.round}/${council.maxRounds} 轮一致通过，命题已闭环: ${oneLine(finalSummary, 120)}`
          : `[APPROVE] 双 Leader 商议 ${council.id} 第 ${council.round}/${council.maxRounds} 轮一致通过，已解锁执行: ${oneLine(finalSummary, 120)}`,
        sessionKey: supLive?.key || '',
      });
      this.changed(project.id);
      this.notifyProjectContext(project.id, { reason: 'council_approved' });
      this.scheduleReviewerRetire(project.id, council, `商议 ${council.id} 已一致通过，自动回收独立 Reviewer`);
      if (supLive) {
        const unlocked = council.taskIds.length ? `已解锁任务: ${council.taskIds.join(', ')}` : '项目门控已解除';
        const approveMsg = isAccept
          ? `[COUNCIL ACCEPTED ${council.id} | 验收通过 | R${council.round}/${council.maxRounds} | ${revName}]\n议题: ${council.topic}\n独立验收结论:\n${finalSummary}\n\n本命题实现与验收双 Leader 商议已全部通过，请向用户输出简洁的最终交付总结与关键验证证据。`
          : `[COUNCIL APPROVED ${council.id} | 实现方案通过 | R${council.round}/${council.maxRounds} | ${revName}]\n议题: ${council.topic}\nReviewer 通过说明:\n${finalSummary}\n\n${unlocked}。现在可按已审定方案立即并行派发 Worker 执行（全部子任务完成后将自动进入独立验收商议）。`;
        await this.deliverSupervisorNotice(project.id, supLive, {
          kind: isAccept ? 'council_accepted' : 'council_approved',
          workerName: revName,
          taskId: council.id,
          status: 'approved',
          summary: finalSummary,
          councilId: council.id,
          phase: council.phase || 'general',
          fallbackText: approveMsg,
        });
      }
      return { ok: true, projectId: project.id, council, status: council.status, team: this.snapshotProject(project.id) };
    }

    const hitRoundCap = finalVerdict === 'revise' && council.round >= council.maxRounds;
    if (finalVerdict === 'escalate' || hitRoundCap) {
      return this.resolveCouncilEscalation(project, team, council, {
        source: hitRoundCap ? 'hit_round_cap' : 'reviewer_escalate',
        summary: finalSummary,
        escFrom: `${council.id} 双Leader商议`,
        escQuestion: hitRoundCap
          ? buildCouncilEscalationSummary(council)
          : `双 Leader 商议 ${council.id}「${council.topic}」(R${council.round}/${council.maxRounds}) 提前升级请人类拍板：\n${finalSummary}`,
        reviewerHardBlock: anyReviewerHardBlock,
        hitRoundCap,
        revName,
      });
    }

    // REVISE with remaining rounds -> route critique directly to Supervisor
    council.waitingOn = 'lead';
    this.pushFeed(team, {
      type: 'council',
      from: revName,
      to: supLive?.name || team.supervisorId || 'Supervisor',
      taskId: council.taskIds[0] || '',
      text: `[REVISE R${council.round}/${council.maxRounds}] ${council.id}: ${oneLine(finalSummary, 140)}`,
      sessionKey: supLive?.key || '',
    });
    this.changed(project.id);
    if (supLive) {
      const fb = buildLeadCouncilFeedbackPrompt({ project, council, reviewerName: revName, verdictText: finalSummary });
      await this.deliverSupervisorNotice(project.id, supLive, {
        kind: 'council_revise',
        workerName: revName,
        taskId: council.id,
        status: 'revise',
        summary: finalSummary,
        councilId: council.id,
        phase: council.phase || 'general',
        fallbackText: fb,
      });
    }
    return { ok: true, projectId: project.id, council, status: council.status, team: this.snapshotProject(project.id) };
  }

  async respondCouncil(projectId, councilId, { response = '', escalate = false, actor = 'Supervisor', callerSession = null } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const initialCouncil = this.findCouncil(team, councilId);
    if (!initialCouncil) throw new TeamError(404, `找不到商议议题: ${councilId || '(当前无活动议题)'}`);
    return this.withCouncilLock(`${project.id}:${initialCouncil.id}`, async () => {
      const curTeam = this.data.teams[project.id] || team;
      const council = this.findCouncil(curTeam, initialCouncil.id);
      if (!council) throw new TeamError(404, `找不到商议议题: ${councilId || '(当前无活动议题)'}`);
      if (council.status !== 'open') {
        throw new TeamError(409, `商议 ${council.id} 当前状态为 ${council.status.toUpperCase()}，无法继续回应。`);
      }
      if (this.councilInflight.has(council.id)) {
        throw new TeamError(409, `商议 ${council.id} 正在处理上一条回应，请勿并发重复提交。`);
      }
      let revLive = this.findLiveSessionByIdOrRef(council.reviewerId, { allowFuzzy: false, projectId: project.id })
        || this.findLiveSessionByIdOrRef(council.reviewerName, { allowFuzzy: false, projectId: project.id });
      if (revLive && revLive.kind === 'shell') revLive = null;
      const allSlots = this.councilReviewerList(council);
      const hasOfflineUnvotedPeer = allSlots.some((r) => r.lastVerdictRound !== council.round && !this.isReviewerLive(r));
      const isOfflineReviewerRecovery = !escalate && council.waitingOn === 'reviewer' && (!revLive || hasOfflineUnvotedPeer);
      if (!escalate && council.waitingOn !== 'lead' && !isOfflineReviewerRecovery) {
        throw new TeamError(409, `商议 ${council.id} 当前正在等待 Reviewer 提交第 ${council.round} 轮裁决，请等待评审完成（或使用 escalate 升级人类）。`);
      }
      const cleanResp = String(response || (isOfflineReviewerRecovery ? 'Reviewer 离线，重新拉起继续当前轮次复核' : '')).trim().slice(0, 4000);
      if (!cleanResp) throw new TeamError(400, '请提供主 Leader 的回应或修订方案内容。');
      const supLive = this.resolveCouncilLead(curTeam, council);
      const leadName = council.leadName || supLive?.name || actor || 'Supervisor';
      const now = Date.now();

      if (escalate) {
        council.turns.push({ round: council.round, role: 'lead', actor: leadName, verdict: 'escalate', content: cleanResp, ts: now });
        this.clearCouncilNudgeTimers(council.id, project.id);
        return this.resolveCouncilEscalation(project, curTeam, council, {
          source: 'lead_escalate',
          summary: cleanResp,
          escFrom: `${council.id} ${leadName}`,
          escQuestion: `双 Leader 商议 ${council.id}「${council.topic}」(R${council.round}/${council.maxRounds}) 由主 Leader 升级请人类拍板：\n${cleanResp}`,
          reviewerHardBlock: /\[HARD_BLOCK\]|--hard-block\b/i.test(cleanResp),
          hitRoundCap: false,
          revName: leadName,
        });
      }

      if (!isOfflineReviewerRecovery && council.round >= council.maxRounds) {
        council.turns.push({ round: council.round, role: 'lead', actor: leadName, verdict: 'respond', content: cleanResp, ts: now });
        this.clearCouncilNudgeTimers(council.id, project.id);
        return this.resolveCouncilEscalation(project, curTeam, council, {
          source: 'respond_round_cap',
          summary: cleanResp,
          escFrom: `${council.id} 双Leader商议`,
          escQuestion: buildCouncilEscalationSummary(council),
          reviewerHardBlock: /\[HARD_BLOCK\]|--hard-block\b/i.test(cleanResp),
          hitRoundCap: true,
          revName: leadName,
        });
      }

      this.councilInflight.add(council.id);
      this.clearCouncilNudgeTimers(council.id, project.id);
      const reviewers = this.councilReviewerList(council);
      const prevRound = council.round;
      const prevWaitingOn = council.waitingOn;
      const prevDispatchedAt = council.roundDispatchedAt;
      const prevUpdatedAt = council.updatedAt;
      const prevTurnsLen = council.turns.length;
      const prevSlotStates = reviewers.map((r) => ({
        roundVerdict: r.roundVerdict,
        roundSummary: r.roundSummary,
      }));
      const nextRound = isOfflineReviewerRecovery ? council.round : (council.round + 1);
      const nextPrompt = buildReviewerNextRoundPrompt({ project, council, leadName, responseText: cleanResp, round: nextRound });
      const gatedTasks = (council.taskIds || [])
        .map((tid) => curTeam.tasks.find((t) => t.id.toUpperCase() === tid))
        .filter(Boolean);
      const priorTurnsSnapshot = (council.turns || []).slice(0, prevTurnsLen);

      // Transition round state BEFORE delivering prompts so a fast reviewer verdict never hits a stale waitingOn/round (409).
      // Roll back atomically if ALL attempted deliveries fail AND council version has not moved (P1 #36).
      const dispatchAt = Date.now();
      const prevVersion = Number(council.version) || 0;
      const dispatchVersion = this._bumpCouncilVersion(council);
      council.round = nextRound;
      council.waitingOn = 'reviewer';
      council.roundDispatchedAt = dispatchAt;
      council.updatedAt = dispatchAt;
      if (!isOfflineReviewerRecovery) {
        for (const r of reviewers) {
          r.roundVerdict = '';
          r.roundSummary = '';
          r.dispatchedAt = dispatchAt;
        }
        council.turns.push({ round: nextRound, role: 'lead', actor: leadName, verdict: 'respond', content: cleanResp, ts: dispatchAt });
      }

      try {
        const deliveryPlans = reviewers.map((r, idx) => ({ r, idx, skip: isOfflineReviewerRecovery && r.lastVerdictRound === prevRound }));
        const results = await Promise.allSettled(deliveryPlans.map(async ({ r, idx, skip }) => {
          if (skip) return { skipped: true };
          let targetLive = this.findLiveSessionByIdOrRef(r.id, { allowFuzzy: false, projectId: project.id })
            || this.findLiveSessionByIdOrRef(r.name, { allowFuzzy: false, projectId: project.id });
          if (targetLive && targetLive.kind === 'shell') targetLive = null;
          if (targetLive) {
            await this.deliver(targetLive, nextPrompt);
            if (idx === 0) revLive = targetLive;
            return { delivered: true };
          }
          const revAgent = r.agent || 'agy';
          const revModel = r.model || (revAgent === 'codex' ? DEFAULT_CODEX_REVIEWER_MODEL : (council.reviewerModel || DEFAULT_REVIEWER_MODEL));
          const revEffort = revAgent === 'codex' ? DEFAULT_CODEX_REVIEWER_EFFORT : '';
          const revName = this.uniqueReviewerName(project, idx === 0 ? council.id : `${council.id}-cx`, r.name);
          const fullPrompt = `${buildReviewerCouncilPrompt({
            project,
            council,
            leadName,
            ledgerSummary: renderLedgerSummary(curTeam.ledger || []),
            gatedTasks,
            includeInitialRound: false,
            priorTurns: priorTurnsSnapshot,
          })}\n\n${nextPrompt}`;
          const out = await this.acquireReviewerSession(project, curTeam, {
            councilId: council.id,
            agent: revAgent,
            model: revModel,
            effort: revEffort,
            revName,
            revPrompt: fullPrompt,
            leadName,
          });
          r.id = out.sid;
          r.key = out.session.key;
          r.name = out.session.name;
          if (idx === 0) {
            revLive = out.session;
            council.reviewerId = out.sid;
            council.reviewerKey = out.session.key;
            council.reviewerName = out.session.name;
          }
          return { delivered: true };
        }));

        const attempted = results.filter((res, i) => !deliveryPlans[i].skip);
        const succeeded = attempted.filter((res) => res.status === 'fulfilled');
        const failed = attempted.filter((res) => res.status === 'rejected');
        if (attempted.length > 0 && succeeded.length === 0) {
          // P1 #36: Only rollback if council is still open at the exact version we transitioned to!
          // Never overwrite a terminal state set concurrently by decideCouncil / sweepStaleCouncils.
          if (council.status === 'open' && (Number(council.version) || 0) === dispatchVersion && council.round === nextRound) {
            council.version = prevVersion;
            council.round = prevRound;
            council.waitingOn = prevWaitingOn;
            council.roundDispatchedAt = prevDispatchedAt;
            council.updatedAt = prevUpdatedAt;
            council.turns.length = prevTurnsLen;
            reviewers.forEach((r, i) => {
              r.roundVerdict = prevSlotStates[i].roundVerdict;
              r.roundSummary = prevSlotStates[i].roundSummary;
            });
          }
          throw failed[0].reason;
        }
        if (failed.length > 0) {
          log('warn', 'team.council_respond_partial_fail', {
            projectId: project.id,
            councilId: council.id,
            failedCount: failed.length,
            message: failed[0].reason?.message || String(failed[0].reason),
          });
        }

        council.updatedAt = Date.now();
        const feedRevName = revLive?.name || council.reviewerName || 'Reviewer';
        this.pushFeed(curTeam, {
          type: 'council',
          from: leadName,
          to: feedRevName,
          taskId: council.taskIds[0] || '',
          text: isOfflineReviewerRecovery
            ? `[R${council.round}/${council.maxRounds}] Reviewer 已离线，已重新拉起 ${feedRevName} 继续复核`
            : `[R${council.round}/${council.maxRounds}] 回应 Reviewer 意见并重新提交复核: ${oneLine(cleanResp, 130)}`,
          sessionKey: revLive?.key || council.reviewerKey || '',
        });
        this.changed(project.id);
        if (callerSession) {
          const respObs = { kind: 'council_respond', councilId: council.id, ts: now };
          this.markSupervisorObserved(project.id, callerSession, respObs);
        }
        return { ok: true, projectId: project.id, council, relaunchedReviewer: isOfflineReviewerRecovery, team: this.snapshotProject(project.id) };
      } finally {
        this.councilInflight.delete(council.id);
      }
    });
  }

  async decideCouncil(projectId, councilId, { decision = 'approve', note = '', actor = 'user' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const initialCouncil = this.findCouncil(team, councilId);
    if (!initialCouncil) throw new TeamError(404, `找不到商议议题: ${councilId}`);
    return this.withCouncilLock(`${project.id}:${initialCouncil.id}`, async () => {
      const curTeam = this.data.teams[project.id] || team;
      const council = this.findCouncil(curTeam, initialCouncil.id);
      if (!council) throw new TeamError(404, `找不到商议议题: ${councilId}`);
      if (council.status !== 'open' && council.status !== 'escalated') {
        throw new TeamError(409, `商议 ${council.id} 已处于终态 (${council.status.toUpperCase()})，不可重复拍板。`);
      }
      const dec = String(decision || '').trim().toLowerCase();
      if (!['approve', 'reject', 'escalate'].includes(dec)) {
        throw new TeamError(400, `无效的拍板动作: ${decision}（可选 approve / reject / escalate）`);
      }
      const cleanNote = String(note || '').trim().slice(0, 1200);
      const now = Date.now();
      this._bumpCouncilVersion(council);
      council.status = dec === 'approve' ? 'approved' : dec === 'reject' ? 'rejected' : 'escalated';
      council.waitingOn = '';
      council.decidedBy = actor || 'user';
      council.decisionNote = cleanNote || (dec === 'approve' ? '人类直接批准放行' : dec === 'reject' ? '人类驳回方案' : '升级待拍板');
      council.updatedAt = now;
      this.syncPropositionFromCouncil(curTeam, council);
      const decideIsAccept = council.phase === 'accept'
        || Boolean(curTeam.activeProposition?.acceptCouncilId && curTeam.activeProposition.acceptCouncilId === council.id);
      if (dec === 'approve' && decideIsAccept) {
        const acceptTaskIds = this._acceptanceDoneTaskIds(curTeam, council);
        this._autoVerifyEvidenceForProject(
          curTeam,
          acceptTaskIds,
          { verifiedBy: 'reviewer', note: `验收商议 ${council.id} 经人类批准通过` },
        );
      }
      council.turns.push({
        round: council.round,
        role: 'user',
        actor: actor || 'user',
        verdict: dec,
        content: council.decisionNote,
        ts: now,
      });

      if (dec === 'escalate' && !council.escalationId) {
        const escRes = await this.askUser({
          projectId: project.id,
          from: `${council.id} ${actor || 'user'}`,
          taskId: council.taskIds[0] || '',
          question: `双 Leader 商议 ${council.id}「${council.topic}」(R${council.round}/${council.maxRounds}) 标记为升级待拍板：${council.decisionNote}`,
        });
        council.escalationId = escRes.escalation?.id || '';
      } else if (council.escalationId && (dec === 'approve' || dec === 'reject')) {
        const esc = (curTeam.escalations || []).find((e) => e.id === council.escalationId);
        if (esc && !esc.resolved) { esc.resolved = true; esc.resolvedAt = now; }
      }

      const supLive = this.resolveCouncilLead(curTeam, council);
      this.clearCouncilNudgeTimers(council.id, project.id);
      this.pushFeed(curTeam, {
        type: 'council',
        from: actor || 'user',
        to: supLive?.name || council.leadName || curTeam.supervisorId || 'Supervisor',
        taskId: council.taskIds[0] || '',
        text: `[HUMAN ${dec.toUpperCase()}] 商议 ${council.id}「${council.topic}」: ${oneLine(council.decisionNote, 130)}`,
        sessionKey: supLive?.key || '',
      });
      this.changed(project.id);
      this.scheduleReviewerRetire(project.id, council, `人类已拍板 (${dec})`);

      if (supLive && (dec === 'approve' || dec === 'reject')) {
        const isAccept = council.phase === 'accept';
        const msg = dec === 'approve'
          ? (isAccept
            ? `[COUNCIL HUMAN ACCEPTED ${council.id}] 人类已直接批准验收「${council.topic}」${cleanNote ? `\n人类批注: ${cleanNote}` : ''}\n本命题已验收闭环。`
            : `[COUNCIL HUMAN APPROVED ${council.id}] 人类已直接批准议题「${council.topic}」${cleanNote ? `\n人类批注: ${cleanNote}` : ''}\n门控已解除，请立即按批准方案并行派发执行。`)
          : (isAccept
            ? `[COUNCIL HUMAN REJECTED ACCEPTANCE ${council.id}] 人类驳回了验收「${council.topic}」${cleanNote ? `\n驳回理由: ${cleanNote}` : ''}\n请针对问题组织返工修复并重新提交验收。`
            : `[COUNCIL HUMAN REJECTED ${council.id}] 人类已驳回议题「${council.topic}」${cleanNote ? `\n驳回理由: ${cleanNote}` : ''}\n请停止该方案并按人类要求重新规划。`);
        await this.deliverSupervisorNotice(project.id, supLive, {
          kind: dec === 'approve' ? 'council_human_approved' : 'council_human_rejected',
          workerName: actor || 'user',
          taskId: council.id,
          status: dec,
          summary: council.decisionNote,
          councilId: council.id,
          phase: council.phase || 'general',
          fallbackText: msg,
        });
      }
      return { ok: true, projectId: project.id, council, team: this.snapshotProject(project.id) };
    });
  }

  // ---- Peer-to-Peer Mailbox (Worker-to-Worker Clarification without Bloating Lead Context) ----

  async askPeer({ projectId = '', fromRef = '', toRef = '', taskId = '', question = '', force = false, cwd = '' } = {}) {
    const project = this.resolveProject({ projectRef: projectId, sessionRef: fromRef || toRef, cwd });
    const { team } = this.ensureTeam(project.id);
    const q = String(question || '').trim();
    if (!q) throw new TeamError(400, '请提供要询问协作方的问题内容。');
    const target = this.findLiveSessionByIdOrRef(toRef);
    if (!target) throw new TeamError(404, `找不到目标协作会话: ${toRef}`);
    if (target.kind === 'shell') {
      throw new TeamError(400, `目标会话「${target.name}」是原生 Shell 终端，已禁止点对点文本注入以避免命令执行风险。`);
    }
    const targetSid = sessionProjectIdentity(target);
    const targetProjId = this.projectStore?.resolveForSession?.(target)?.projectId || '';
    const inSameProject = targetProjId === project.id || team.supervisorId === targetSid || Boolean(team.members?.[targetSid]);
    if (!inSameProject) {
      throw new TeamError(403, `会话「${target.name}」不属于当前项目「${project.name}」，已拦截跨项目点对点提问。`);
    }
    const fromSess = fromRef ? this.findLiveSessionByIdOrRef(fromRef) : null;
    if (fromSess && fromSess.key === target.key) throw new TeamError(400, '不能向自己发送点对点提问。');
    const targetTeam = this.resolveTeamForSession(target)?.team || team;
    const targetMember = team.members?.[targetSid] || targetTeam?.members?.[targetSid];
    if (targetMember?.humanTakeover && !force) {
      throw new TeamError(409, `会话「${target.name}」正由人类接管中，已拦截点对点提问以避免打断。`);
    }
    const fromName = fromSess?.name || String(fromRef || 'Teammate').trim();
    const tid = String(taskId || '').trim().toUpperCase();
    const replyHint = fromSess
      ? `> 点对点协作提示: 请仅就上述问题做简明只读澄清（勿擅自修改你任务边界外的文件），回答后可直接调 \`fmuxctl team ask ${fromName} "<简明答复>"\` 回传给 @${fromName}。`
      : '> 点对点协作提示: 请仅就上述问题做简明只读澄清（勿擅自修改你任务边界外的文件）。';
    const msg = [
      `[TEAM PEER QUESTION | From @${fromName} → @${target.name}${tid ? ` | Task ${tid}` : ''} | Project: ${project.name}]`,
      '',
      q,
      '',
      replyHint,
    ].join('\n');
    const delivery = await this.deliver(target, msg);
    this.pushFeed(team, {
      type: 'peer',
      from: fromName,
      to: target.name,
      taskId: tid,
      text: `点对点提问: ${oneLine(q, 140)}`,
      sessionKey: target.key,
    });
    this.changed(project.id);
    return { ok: true, projectId: project.id, from: fromName, to: target.name, delivery };
  }

  // ---- Structured Project Ledger (Magentic-One Task Ledger: Facts / Decisions / Dead Ends) ----

  addLedgerEntry(projectId, { kind = 'fact', text = '', source = '', actor = 'Supervisor' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const k = String(kind || 'fact').trim().toLowerCase();
    if (!VALID_LEDGER_KINDS.has(k)) throw new TeamError(400, `无效的账本条目类型: ${kind}（可选 fact / decision / dead_end / unknown）`);
    const clean = String(text || '').trim();
    if (!clean) throw new TeamError(400, '账本内容不能为空。');
    const entry = {
      id: uid('led'),
      kind: k,
      text: clean.slice(0, 500),
      source: String(source || '').trim().slice(0, 140),
      actor: String(actor || 'Supervisor').trim().slice(0, 60),
      ts: Date.now(),
    };
    team.ledger.push(entry);
    if (team.ledger.length > MAX_LEDGER_ITEMS) team.ledger.splice(0, team.ledger.length - MAX_LEDGER_ITEMS);
    this.pushFeed(team, {
      type: 'ledger',
      from: entry.actor,
      text: `[${k.toUpperCase()}] ${oneLine(entry.text, 140)}`,
    });
    try {
      postBroadcast(team, {
        from: entry.actor,
        kind: 'ledger',
        refId: entry.id,
        text: `[${k.toUpperCase()}] ${entry.text}`,
      });
    } catch (err) {
      log('warn', 'team.ledger_swarm', { projectId: project.id, message: err.message });
    }
    this.changed(project.id);
    return { ok: true, entry, team: this.snapshotProject(project.id) };
  }

  removeLedgerEntry(projectId, entryId) {
    const { project, team } = this.ensureTeam(projectId);
    const idx = (team.ledger || []).findIndex((x) => x.id === entryId);
    if (idx < 0) throw new TeamError(404, `找不到账本条目: ${entryId}`);
    const [removed] = team.ledger.splice(idx, 1);
    this.changed(project.id);
    return { ok: true, removed, team: this.snapshotProject(project.id) };
  }

  // ---- Shared Swarm Evidence Library, Live Inbox, Broadcast & Model-Switch Controller ----

  _modelSwitchActiveSessions(projectId, team, liveOverride = null) {
    const all = Array.isArray(liveOverride) ? liveOverride : this.liveSessions();
    const out = [];
    for (const sess of all) {
      if (!sess || sess.kind === 'shell' || sess.dormant) continue;
      const sid = sessionProjectIdentity(sess);
      if (!sid) continue;
      if (!this.sessionBelongsToProject(projectId, team, sess)) continue;
      const key = String(sess.key || sid || sess.name || '').trim();
      if (!key) continue;
      out.push({ key, sid, session: sess, paneInstanceId: extractSessionPaneInstanceId(sess) });
    }
    return out;
  }

  _modelSwitchActiveKeys(projectId, team, liveOverride = null) {
    return this._modelSwitchActiveSessions(projectId, team, liveOverride).map((x) => x.key);
  }

  _pruneModelSwitchController(projectId, team, ctrl, liveOverride = null, { save = false } = {}) {
    const activeSessions = this._modelSwitchActiveSessions(projectId, team, liveOverride);
    const activeKeys = activeSessions.map((x) => x.key);
    const touched = new Set();
    if (ctrl && typeof ctrl.syncPaneInstance === 'function') {
      for (const active of activeSessions) {
        if (active.paneInstanceId && ctrl.syncPaneInstance(active.key, active.paneInstanceId)) {
          touched.add(active.key);
        }
      }
    }
    const removed = typeof ctrl?.pruneOfflineSessions === 'function' ? ctrl.pruneOfflineSessions(activeKeys) : [];
    for (const key of removed) touched.add(key);
    // Only sessions currently in status === 'working' may retain an active stall alert;
    // idle/background/offline sessions automatically lose stale lastStall markers.
    const workingKeys = new Set(
      activeSessions
        .filter((active) => String(active?.session?.status || '').trim() === 'working')
        .map((active) => active.key),
    );
    if (ctrl && typeof ctrl.clearInactiveStalls === 'function') {
      const staleKeys = Object.entries(ctrl.sessions || {})
        .filter(([key, session]) => session?.lastStall && !workingKeys.has(key))
        .map(([key]) => key);
      if (ctrl.clearInactiveStalls(workingKeys)) {
        for (const key of staleKeys) touched.add(key);
      }
    }
    if (touched.size) {
      for (const key of touched) this.swarmTurnsCache.delete(key);
      if (team) {
        team.modelSwitchState = ctrl.serialize();
        if (save) this.save();
      }
    }
    return [...touched];
  }

  getModelSwitchController(projectId, team = null) {
    const pid = String(projectId || '').trim();
    if (!pid) throw new TeamError(400, 'projectId is required');
    let ctrl = this.modelSwitchControllers.get(pid);
    if (ctrl) return ctrl;
    const t = team || this.data.teams?.[pid] || null;
    const hlCfg = this.router?.cfg?.highlight || {};
    ctrl = new ModelSwitchController({
      state: t?.modelSwitchState && typeof t.modelSwitchState === 'object' ? t.modelSwitchState : {},
      apiKey: hlCfg.apiKey || '',
      baseUrl: hlCfg.baseUrl || 'https://api.deepseek.com/v1',
    });
    this.modelSwitchControllers.set(pid, ctrl);
    return ctrl;
  }

  getModelSwitchSnapshot(projectId) {
    return this._withProjectSnapshotContext(() => {
      const team = this.data.teams?.[projectId] || null;
      const ctrl = this.getModelSwitchController(projectId, team);
      this._pruneModelSwitchController(projectId, team, ctrl, null, { save: true });
      return { ...ctrl.snapshot(), judgeEvery: ctrl.judgeEvery };
    });
  }

  getSwarmStats(projectId, opts = {}) {
    return this._withProjectSnapshotContext(() => this._getSwarmStatsInner(projectId, opts));
  }

  _getSwarmStatsInner(projectId, { liveSessions: liveOverride = null } = {}) {
    const team = this.data.teams?.[projectId] || null;
    const evidence = Array.isArray(team?.evidence) ? team.evidence : [];
    let verified = 0;
    let rejected = 0;
    for (const entry of evidence) {
      const status = entry?.verification?.status;
      if (status === 'verified') verified += 1;
      else if (status === 'rejected') rejected += 1;
    }
    const inboxTotal = Array.isArray(team?.inbox) ? team.inbox.length : 0;
    const ctrl = this.getModelSwitchController(projectId, team);
    const liveAll = Array.isArray(liveOverride) ? liveOverride : null;
    this._pruneModelSwitchController(projectId, team, ctrl, liveAll, { save: true });
    let activeStallsCount = 0;
    let estimatedSavedCalls = 0;
    for (const session of Object.values(ctrl.sessions || {})) {
      if (session?.lastStall) activeStallsCount += 1;
      estimatedSavedCalls += Number(session?.estimatedSavedCalls) || 0;
    }
    return {
      evidenceTotal: evidence.length,
      evidenceUnverified: Math.max(0, evidence.length - verified - rejected),
      inboxTotal,
      msEnabled: ctrl.enabled === true,
      msMode: ctrl.mode === 'bidirectional' ? 'bidirectional' : 'one_way',
      activeStallsCount,
      estimatedSavedCalls,
    };
  }

  getSwarmSummary(projectId, opts = {}) {
    return this._withProjectSnapshotContext(() => this._getSwarmSummaryInner(projectId, opts));
  }

  _getSwarmSummaryInner(projectId, { liveSessions: liveOverride = null } = {}) {
    const realTeam = this.data.teams?.[projectId] || null;
    const team = realTeam || ensureSwarmContainers({
      projectId,
      supervisorId: '',
      members: {},
      tasks: [],
      evidence: [],
      evidenceUse: [],
      inbox: [],
      inboxCursors: {},
      swarmEvents: [],
    });
    ensureSwarmContainers(team);
    const ctrl = this.getModelSwitchController(projectId, realTeam);
    const sourceLive = Array.isArray(liveOverride) ? liveOverride : this.liveSessions();
    const liveAll = sourceLive.filter((sess) => {
      if (!sess || sess.kind === 'shell' || sess.dormant) return false;
      const sid = sessionProjectIdentity(sess);
      if (!sid) return false;
      return this.sessionBelongsToProject(projectId, realTeam, sess);
    });
    this._pruneModelSwitchController(projectId, realTeam, ctrl, liveAll, { save: true });
    return buildSwarmSummary(team, {
      liveSessions: liveAll,
      modelSwitchSnapshot: ctrl.snapshot(),
    });
  }

  _snapshotEvidenceState(team) {
    const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    return {
      hasEvidence: Object.prototype.hasOwnProperty.call(team, 'evidence'),
      evidence: cloneVal(team.evidence),
      hasEvidenceUse: Object.prototype.hasOwnProperty.call(team, 'evidenceUse'),
      evidenceUse: cloneVal(team.evidenceUse),
      hasEvidenceUsage: Object.prototype.hasOwnProperty.call(team, 'evidenceUsage'),
      evidenceUsage: cloneVal(team.evidenceUsage),
      hasEvidenceUnfolded: Object.prototype.hasOwnProperty.call(team, 'evidenceUnfolded'),
      evidenceUnfolded: cloneVal(team.evidenceUnfolded),
      hasEvidenceCiteCounts: Object.prototype.hasOwnProperty.call(team, 'evidenceCiteCounts'),
      evidenceCiteCounts: cloneVal(team.evidenceCiteCounts),
      hasEvidenceSeq: Object.prototype.hasOwnProperty.call(team, 'evidenceSeq'),
      evidenceSeq: team.evidenceSeq,
    };
  }

  _restoreEvidenceState(team, snap) {
    if (!team || !snap) return;
    if (snap.hasEvidence) team.evidence = snap.evidence; else delete team.evidence;
    if (snap.hasEvidenceUse) team.evidenceUse = snap.evidenceUse; else delete team.evidenceUse;
    if (snap.hasEvidenceUsage) team.evidenceUsage = snap.evidenceUsage; else delete team.evidenceUsage;
    if (snap.hasEvidenceUnfolded) team.evidenceUnfolded = snap.evidenceUnfolded; else delete team.evidenceUnfolded;
    if (snap.hasEvidenceCiteCounts) team.evidenceCiteCounts = snap.evidenceCiteCounts; else delete team.evidenceCiteCounts;
    if (snap.hasEvidenceSeq) team.evidenceSeq = snap.evidenceSeq; else delete team.evidenceSeq;
  }

  queryEvidence(projectId, opts = {}) {
    const { team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    let out;
    try {
      out = queryEvidence(team, opts || {});
    } catch (err) {
      throw swarmInputError(err);
    }
    if (out?.dirty !== false) {
      this.save();
    }
    return out;
  }

  admitEvidence(projectId, opts = {}) {
    const { team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const snap = this._snapshotEvidenceState(team);
    let out;
    try {
      out = admitEvidence(team, opts || {});
    } catch (err) {
      throw swarmInputError(err);
    }
    try {
      this.save();
    } catch (err) {
      this._restoreEvidenceState(team, snap);
      throw new TeamError(500, `保存证据失败: ${err?.message || String(err)}`);
    }
    return out;
  }

  citeEvidence(projectId, opts = {}) {
    const { team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const snap = this._snapshotEvidenceState(team);
    let out;
    try {
      out = citeEvidence(team, opts || {});
    } catch (err) {
      throw swarmInputError(err);
    }
    try {
      this.save();
    } catch (err) {
      this._restoreEvidenceState(team, snap);
      throw new TeamError(500, `保存证据引用失败: ${err?.message || String(err)}`);
    }
    return out;
  }

  verifyEvidence(projectId, opts = {}) {
    const { team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const snap = this._snapshotEvidenceState(team);
    let out;
    try {
      out = verifyEvidence(team, opts || {});
    } catch (err) {
      throw swarmInputError(err);
    }
    try {
      this.save();
    } catch (err) {
      this._restoreEvidenceState(team, snap);
      throw new TeamError(500, `保存证据核验失败: ${err?.message || String(err)}`);
    }
    return out;
  }

  _acceptanceDoneTaskIds(team, council) {
    const councilIds = Array.isArray(council?.taskIds) ? council.taskIds : [];
    const sameProp = !council?.propositionId
      || (team?.activeProposition?.id && council.propositionId === team.activeProposition.id);
    const scopeIds = councilIds.length
      ? councilIds
      : (sameProp && Array.isArray(team?.activeProposition?.taskIds) ? team.activeProposition.taskIds : []);
    const wanted = new Set(
      scopeIds.map((id) => String(id || '').trim().toUpperCase()).filter(Boolean),
    );
    if (!wanted.size) return [];
    return (team.tasks || [])
      .filter((t) => t && t.status === 'done' && wanted.has(String(t.id || '').trim().toUpperCase()))
      .map((t) => t.id);
  }

  _autoVerifyEvidenceForProject(team, taskIds, opts = {}) {
    try {
      ensureSwarmContainers(team);
      return autoVerifyEvidenceForTasks(team, taskIds, opts);
    } catch (err) {
      log('warn', 'team.auto_verify_evidence', { message: err?.message || String(err) });
      return { ok: false, verifiedIds: [], count: 0 };
    }
  }

  collectWorkerInbox(projectId, { workerName = '', limit = 8, advanceCursor = true } = {}) {
    const { team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    try {
      const out = collectWorkerInbox(team, { workerName, limit, advanceCursor });
      this.save();
      return out;
    } catch (err) {
      throw swarmInputError(err);
    }
  }

  _verifyBroadcastTarget(projectId, team, liveSession, expected = {}) {
    if (!liveSession || liveSession.dormant || liveSession.kind === 'shell') {
      return { ok: false, reason: 'session_offline' };
    }
    const sidNow = sessionProjectIdentity(liveSession);
    if (!sidNow || (expected.sid && String(sidNow) !== String(expected.sid))) {
      return { ok: false, reason: 'session_changed' };
    }
    if (expected.sessionKey && liveSession.key && String(liveSession.key) !== String(expected.sessionKey)) {
      return { ok: false, reason: 'session_changed' };
    }
    if (!this.sessionBelongsToProject(projectId, team, liveSession)) {
      return { ok: false, reason: 'project_mismatch' };
    }
    if (expected.paneInstanceId !== undefined) {
      const paneNow = extractSessionPaneInstanceId(liveSession);
      if (!paneNow || paneNow !== expected.paneInstanceId) return { ok: false, reason: 'pane_changed' };
    }
    if (team?.supervisorId && sidNow === team.supervisorId) return { ok: false, reason: 'supervisor' };
    const memberNow = team?.members?.[sidNow] || null;
    if (memberNow?.retired) return { ok: false, reason: 'retired' };
    if (memberNow?.humanTakeover) return { ok: false, reason: 'human_takeover' };
    if (memberNow?.isReviewer || memberNow?.isReviewerName || this.isReviewerIdentity(team, sidNow, liveSession, memberNow)) {
      return { ok: false, reason: 'reviewer' };
    }
    const fromLower = String(expected.from || '').trim().toLowerCase();
    if (fromLower) {
      const keys = [liveSession.name, liveSession.tmuxSession, liveSession.key, sidNow]
        .filter(Boolean).map((x) => String(x).trim().toLowerCase());
      if (keys.includes(fromLower)) return { ok: false, reason: 'self_echo' };
    }
    return { ok: true, sid: sidNow, member: memberNow, live: liveSession };
  }

  async postBroadcast(projectId, { from = 'supervisor', text = '', target = '', kind = 'note', push = false } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const rawText = String(text ?? '').trim();
    if (!rawText) throw swarmInputError(new Error('Broadcast text is required'));
    const targetRaw = String(target ?? '').trim();
    const fromLower = String(from || '').trim().toLowerCase();
    const candidates = [];
    for (const sess of this.liveSessions()) {
      if (!sess || sess.kind === 'shell' || sess.dormant) continue;
      const sid = sessionProjectIdentity(sess);
      if (!sid) continue;
      // Strict realtime project membership: never trust stale team.members rows.
      if (!this.sessionBelongsToProject(project.id, team, sess)) continue;
      const member = team.members?.[sid] || null;
      if (member?.retired) continue;
      const sessName = String(sess.name || '').trim();
      const tmuxName = String(sess.tmuxSession || '').trim();
      const keyLower = String(sess.key || '').trim().toLowerCase();
      if (fromLower && (
        sessName.toLowerCase() === fromLower
        || tmuxName.toLowerCase() === fromLower
        || keyLower === fromLower
        || sid.toLowerCase() === fromLower
      )) continue;
      if (team.supervisorId && sid === team.supervisorId) continue;
      if (member?.isReviewer || member?.isReviewerName || this.isReviewerIdentity(team, sid, sess, member)) continue;
      if (member?.humanTakeover) continue;
      candidates.push({
        sess,
        sid,
        expected: {
          sid,
          from,
          sessionKey: String(sess.key || '').trim(),
          paneInstanceId: extractSessionPaneInstanceId(sess),
        },
      });
    }

    let selected = candidates;
    if (targetRaw) {
      const want = targetRaw.toLowerCase();
      selected = candidates.filter(({ sess, sid }) => {
        const keys = [sess.key, sid, sess.name, sess.tmuxSession]
          .filter(Boolean)
          .map((x) => String(x).trim().toLowerCase());
        return keys.includes(want);
      });
      if (selected.length !== 1) {
        const error = selected.length > 1
          ? `broadcast target "${targetRaw}" is ambiguous (${selected.length} online matches)`
          : `broadcast target "${targetRaw}" not found or not online in current project`;
        return { ok: false, targetMissing: true, error, pushedTo: [] };
      }
    }

    let item;
    try {
      item = postBroadcast(team, { from, text: rawText, target: targetRaw, kind });
    } catch (err) {
      throw swarmInputError(err);
    }
    this.save();
    const pushedTo = [];
    let targetMissing = false;
    if (push === true) {
      const seen = new Set();
      for (const cand of selected) {
        const expected = cand.expected;
        if (seen.has(expected.sessionKey || expected.sid)) continue;
        seen.add(expected.sessionKey || expected.sid);
        const liveNow = this.liveSessions().find((s) => s && s.key === expected.sessionKey) || null;
        const pre = this._verifyBroadcastTarget(project.id, team, liveNow, expected);
        if (!pre.ok) {
          log('warn', 'team.broadcast_target_changed', { projectId: project.id, target: cand.sess?.name || expected.sid, reason: pre.reason });
          continue;
        }
        const guard = {
          projectId: project.id,
          sid: expected.sid,
          sessionKey: expected.sessionKey,
          paneInstanceId: expected.paneInstanceId,
          verify: (live) => this._verifyBroadcastTarget(project.id, team, live, expected),
        };
        try {
          const res = await this.deliver(
            liveNow,
            `[TEAM BROADCAST #${item.seq}] @${item.from}: ${oneLine(item.text, 180)}`,
            { deliveryGuard: guard },
          );
          if (!res || res.dropped || !(res.ok || res.queued || res.sent)) {
            log('warn', 'team.broadcast_dropped', { projectId: project.id, target: liveNow.name || liveNow.key, reason: res?.reason || '' });
            continue;
          }
          pushedTo.push(liveNow.name || liveNow.key);
        } catch (err) {
          log('warn', 'team.broadcast_push', { projectId: project.id, target: liveNow.name, message: err.message });
        }
      }
    }
    return { ok: true, item, pushedTo, ...(targetRaw ? { targetMissing } : {}) };
  }

  configureModelSwitch(projectId, { enabled, mode, judgeEvery } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const ctrl = this.getModelSwitchController(project.id, team);
    const patch = {};
    if (enabled !== undefined) {
      const bool = typeof enabled === 'boolean'
        ? enabled
        : ['true', '1', 'yes', 'on'].includes(String(enabled).trim().toLowerCase());
      patch.enabled = bool;
    }
    if (mode !== undefined) {
      patch.mode = String(mode).trim().toLowerCase() === 'bidirectional' ? 'bidirectional' : 'one_way';
    }
    if (judgeEvery !== undefined) {
      const n = Math.floor(Number(judgeEvery));
      if (Number.isFinite(n) && n >= 1) patch.judgeEvery = n;
    }
    const cfg = ctrl.setConfig(patch);
    team.modelSwitchState = ctrl.serialize();
    recordSwarmEvent(team, {
      kind: 'model_switch_config',
      actor: 'user',
      summary: `ModelSwitch ${cfg.enabled ? 'enabled' : 'disabled'} (${cfg.mode}, judgeEvery=${cfg.judgeEvery})`,
      meta: { enabled: cfg.enabled, mode: cfg.mode, judgeEvery: cfg.judgeEvery },
    });
    this.save();
    return { ...ctrl.snapshot(), judgeEvery: ctrl.judgeEvery };
  }

  clearModelSwitchStalls(projectId, { sessionKey = '' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const ctrl = this.getModelSwitchController(project.id, team);
    const key = String(sessionKey || '').trim();
    const cleared = ctrl.clearStall(key);
    team.modelSwitchState = ctrl.serialize();
    recordSwarmEvent(team, {
      kind: 'stall_cleared',
      actor: 'user',
      summary: key
        ? `手动清除卡死告警 [${key}]${cleared ? '' : '（无匹配告警）'}`
        : `手动清除全部卡死告警（清除 ${cleared} 条）`,
      meta: { sessionKey: key, cleared },
    });
    this.save();
    return { ok: true, cleared, modelSwitch: ctrl.snapshot() };
  }

  _swarmTurnsForSession(session, opts = {}) {
    if (opts?.turnsBySession && typeof opts.turnsBySession === 'object') {
      const provided = opts.turnsBySession[session.key] ?? opts.turnsBySession[session.name];
      if (Array.isArray(provided)) return provided;
    }
    if (typeof opts?.turnsProvider === 'function') {
      const provided = opts.turnsProvider(session);
      if (Array.isArray(provided)) return provided;
    }
    const adapter = session?.transcript && adapters[session.kind];
    if (!adapter) return [];
    const transcript = String(session.transcript || '');
    let stat = null;
    try {
      stat = fs.statSync(transcript);
    } catch {
      return [];
    }
    if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) return [];
    const cacheKey = String(session.key || transcript);
    const cached = this.swarmTurnsCache.get(cacheKey);
    if (cached && cached.transcript === transcript && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.turns;
    }
    try {
      const turns = lastTurns(transcript, adapter, 2 * 1024 * 1024);
      if (this.swarmTurnsCache.has(cacheKey)) this.swarmTurnsCache.delete(cacheKey);
      this.swarmTurnsCache.set(cacheKey, {
        transcript,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        turns,
      });
      if (this.swarmTurnsCache.size > 500) {
        const oldest = this.swarmTurnsCache.keys().next().value;
        if (oldest !== undefined) this.swarmTurnsCache.delete(oldest);
      }
      return turns;
    } catch {
      return [];
    }
  }

  _activeWorkerSessionsForProject(projectId, team, liveOverride = null) {
    const all = Array.isArray(liveOverride) ? liveOverride : this.liveSessions();
    return all.filter((sess) => {
      if (!sess || sess.kind === 'shell' || sess.dormant) return false;
      const sid = sessionProjectIdentity(sess);
      if (!sid) return false;
      if (!this.sessionBelongsToProject(projectId, team, sess)) return false;
      if (team?.supervisorId && sid === team.supervisorId) return false;
      const member = team?.members?.[sid] || null;
      if (member?.isReviewer || member?.isReviewerName || this.isReviewerIdentity(team, sid, sess, member)) return false;
      if (this.isCouncilLeadIdentity(team, sid, sess, member)) return false;
      if (member?.humanTakeover) return false;
      if (this.isManualModelOverride(sess, member, team)) return false;
      return true;
    });
  }

  _projectSwarmSessions(projectId, team, liveOverride = null) {
    const all = Array.isArray(liveOverride) ? liveOverride : this.liveSessions();
    const out = [];
    for (const sess of all) {
      if (!sess || sess.kind === 'shell' || sess.dormant) continue;
      const sid = sessionProjectIdentity(sess);
      if (!sid) continue;
      // Only sessions that currently belong to this project participate; stale team.members are ignored.
      if (!this.sessionBelongsToProject(projectId, team, sess)) continue;
      const member = team?.members?.[sid] || null;
      if (team?.supervisorId && sid === team.supervisorId) continue;
      if (member?.humanTakeover || member?.retired) continue;
      if (member?.isReviewer || member?.isReviewerName || this.isReviewerIdentity(team, sid, sess, member)) continue;
      if (this.isCouncilLeadIdentity(team, sid, sess, member)) continue;
      if (this.isManualModelOverride(sess, member, team)) continue;
      const statusNow = String(sess.status || '').trim();
      if (statusNow !== 'idle' && statusNow !== 'working') continue;
      out.push({ session: sess, sid, member });
    }
    return out;
  }

  _resolveModelSwitchLive(expected = {}) {
    const reg = this.router?.registry;
    const key = String(expected?.sessionKey || '').trim();
    const sid = String(expected?.sid || '').trim();
    if (key && reg?.sessions && typeof reg.sessions.get === 'function') {
      const byKey = reg.sessions.get(key);
      if (byKey) return byKey;
    }
    if (sid) {
      if (reg?.sessions && typeof reg.sessions.values === 'function') {
        for (const s of reg.sessions.values()) {
          if (s && sessionProjectIdentity(s) === sid) return s;
        }
      }
      if (typeof reg?.list === 'function') {
        const found = reg.list().find((s) => s && sessionProjectIdentity(s) === sid);
        if (found) return found;
      }
    }
    return null;
  }

  _verifyModelSwitchEligible(projectId, team, liveNow, expected = {}) {
    if (!liveNow || liveNow.dormant || liveNow.kind === 'shell') {
      return { ok: false, reason: 'session_offline' };
    }
    const sidNow = sessionProjectIdentity(liveNow);
    if (!sidNow) return { ok: false, reason: 'session_offline' };
    if (expected.sid && String(sidNow) !== String(expected.sid)) return { ok: false, reason: 'session_changed' };
    if (expected.sessionKey && liveNow.key && String(liveNow.key) !== String(expected.sessionKey)) {
      return { ok: false, reason: 'session_changed' };
    }
    if (!this.sessionBelongsToProject(projectId, team, liveNow)) return { ok: false, reason: 'project_mismatch' };
    if (expected.paneInstanceId !== undefined) {
      const paneNow = extractSessionPaneInstanceId(liveNow);
      if (!paneNow || paneNow !== expected.paneInstanceId) return { ok: false, reason: 'pane_changed' };
    }
    if (team?.supervisorId && sidNow === team.supervisorId) return { ok: false, reason: 'supervisor' };
    const memberNow = team?.members?.[sidNow] || null;
    if (memberNow?.retired) return { ok: false, reason: 'retired' };
    if (memberNow?.humanTakeover) return { ok: false, reason: 'human_takeover' };
    if (memberNow?.isReviewer || memberNow?.isReviewerName || this.isReviewerIdentity(team, sidNow, liveNow, memberNow)) {
      return { ok: false, reason: 'reviewer' };
    }
    if (this.isCouncilLeadIdentity(team, sidNow, liveNow, memberNow)) return { ok: false, reason: 'council_lead' };
    if (this.isManualModelOverride(liveNow, memberNow, team)) return { ok: false, reason: 'manual_override' };
    if (liveNow.status !== 'idle') return { ok: false, reason: 'not_idle' };
    if (typeof this.hasPendingQueue === 'function' && this.hasPendingQueue(liveNow)) {
      return { ok: false, reason: 'queue_pending' };
    }
    return { ok: true, live: liveNow, sid: sidNow, member: memberNow };
  }

  async _captureModelSwitchScreen(session) {
    const captureFn = this.router?.tmux?.capture;
    if (typeof captureFn !== 'function') return { ok: false, reason: 'capture_unavailable' };
    let screen;
    try {
      screen = await captureFn.call(this.router.tmux, session.key);
    } catch (err) {
      return { ok: false, reason: 'capture_failed', error: err?.message || String(err) };
    }
    if (typeof screen !== 'string' || !screen.trim()) return { ok: false, reason: 'capture_failed' };
    if (findDialog(screen)) return { ok: false, reason: 'dialog_open' };
    if (hasAgyPromptDraft(screen)) return { ok: false, reason: 'prompt_draft' };
    return { ok: true, screen };
  }

  _validateModelSwitchTarget(target) {
    const rawList = Array.isArray(target?.commands) && target.commands.length
      ? target.commands
      : [target?.command];
    const commands = [];
    for (const raw of rawList) {
      const cmd = String(raw || '').trim();
      if (!cmd || cmd.length > 160 || /[\r\n\0`;&|$()<>"']/.test(cmd)) {
        return { ok: false, commands: [], reason: 'invalid_command' };
      }
      if (!/^\/(?:model|effort)\s+[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\s+(?:--[A-Za-z0-9_-]+=)?[A-Za-z0-9][A-Za-z0-9._:=/-]*)*$/.test(cmd)) {
        return { ok: false, commands: [], reason: 'invalid_command' };
      }
      commands.push(cmd);
    }
    if (!commands.length) return { ok: false, commands: [], reason: 'missing_command' };
    return { ok: true, commands };
  }

  async _sendModelSwitchCommand(projectId, team, session, target, opts = {}) {
    const expected = opts.expected && typeof opts.expected === 'object' ? opts.expected : null;
    const lockKey = String(expected?.sessionKey || session?.key || expected?.sid || session?.name || '').trim();
    if (!lockKey) return this._sendModelSwitchCommandLocked(projectId, team, session, target, opts);
    return this.withSessionSwitchLock(lockKey, () => this._sendModelSwitchCommandLocked(projectId, team, session, target, opts));
  }

  async _sendModelSwitchCommandLocked(projectId, team, session, target, opts = {}) {
    const validation = this._validateModelSwitchTarget(target);
    if (!validation.ok) return { switched: false, reason: validation.reason };
    const commands = validation.commands;
    const expected = opts.expected && typeof opts.expected === 'object' ? opts.expected : null;
    const expectedSid = expected?.sid || sessionProjectIdentity(session);
    const expectedKey = expected?.sessionKey || session?.key || '';
    const expectedPane = expected?.paneInstanceId !== undefined
      ? expected.paneInstanceId
      : extractSessionPaneInstanceId(session);
    const expectedProjectId = expected?.projectId || projectId;
    if (!expectedSid || !expectedPane || expectedProjectId !== projectId) {
      return { switched: false, reason: 'stale_snapshot' };
    }
    const controller = opts.ctrl || this.getModelSwitchController(projectId, team);
    const verifyLive = () => {
      const liveNow = this._resolveModelSwitchLive({ sessionKey: expectedKey, sid: expectedSid });
      return this._verifyModelSwitchEligible(projectId, team, liveNow, {
        sid: expectedSid,
        sessionKey: expectedKey,
        paneInstanceId: expectedPane,
      });
    };
    const pre = verifyLive();
    if (!pre.ok) return { switched: false, reason: pre.reason };
    const live = pre.live;
    const initialScreen = await this._captureModelSwitchScreen(live);
    if (!initialScreen.ok) {
      return { switched: false, reason: initialScreen.reason, ...(initialScreen.error ? { error: initialScreen.error } : {}) };
    }
    const isEnabled = () => {
      try {
        return !controller || typeof controller.getConfig !== 'function' || controller.getConfig().enabled === true;
      } catch {
        return false;
      }
    };
    if (!isEnabled()) return { switched: false, reason: 'disabled' };
    const postCapture = verifyLive();
    if (!postCapture.ok) return { switched: false, reason: postCapture.reason };
    const initialLive = postCapture.live;

    const calibrateFromLive = () => {
      const liveNow = this._resolveModelSwitchLive({ sessionKey: expectedKey, sid: expectedSid }) || initialLive;
      if (!liveNow) return;
      const curModel = typeof liveNow.model === 'string' ? liveNow.model.trim() : '';
      const curEffort = typeof liveNow.effort === 'string' ? liveNow.effort.trim() : '';
      if (curModel) {
        if (initialLive) initialLive.model = liveNow.model;
        if (session && session !== liveNow) session.model = liveNow.model;
      }
      if (curEffort) {
        if (initialLive) initialLive.effort = liveNow.effort;
        if (session && session !== liveNow) session.effort = liveNow.effort;
      }
    };
    const fail = async (reason, sentCount = 0, extra = null) => {
      if (sentCount > 0) {
        try {
          if (typeof this.router?.registry?.pollOnce === 'function') {
            await this.router.registry.pollOnce();
          }
        } catch {}
        calibrateFromLive();
      }
      return {
        switched: false,
        reason,
        ...(sentCount > 0 ? { partial: true, sentCommands: commands.slice(0, sentCount) } : {}),
        ...(extra && typeof extra === 'object' ? extra : {}),
      };
    };

    const command = commands[0];
    const hook = typeof opts.switchModel === 'function'
      ? opts.switchModel
      : (typeof this.swarmModelSwitchHook === 'function' ? this.swarmModelSwitchHook : null);
    let sentCount = 0;
    try {
      if (!isEnabled()) return await fail('disabled', 0);
      if (hook) {
        const preHook = verifyLive();
        if (!preHook.ok) return await fail(preHook.reason, 0);
        const result = await hook({ projectId, team, session: preHook.live, target, command, commands });
        if (!isEnabled()) return await fail('disabled', 0);
        const postHook = verifyLive();
        if (!postHook.ok) return await fail(postHook.reason, 0);
        const switched = result === false || result?.switched === false ? false : true;
        if (!switched) return await fail(result?.reason || 'hook_skipped', 0);
        postHook.live.model = target.label || target.model || postHook.live.model;
        if (target.effort) postHook.live.effort = target.effort;
        if (session && session !== postHook.live) {
          session.model = postHook.live.model;
          if (target.effort) session.effort = target.effort;
        }
        return { switched: true, commands };
      }
      const sendText = typeof this.router?.tmux?.sendText === 'function'
        ? this.router.tmux.sendText
        : null;
      if (!sendText) return await fail('no_transport', 0);
      let targetLive = initialLive;
      for (let i = 0; i < commands.length; i += 1) {
        if (i > 0) await sleep(420);
        // Per-command revalidation: detect disable, takeover, role/pane change, busy or fresh draft/stop.
        if (!isEnabled()) return await fail('disabled', sentCount);
        const nowCheck = verifyLive();
        if (!nowCheck.ok) return await fail(nowCheck.reason, sentCount);
        const screenNow = await this._captureModelSwitchScreen(nowCheck.live);
        if (!screenNow.ok) return await fail(screenNow.reason, sentCount, screenNow.error ? { error: screenNow.error } : null);
        if (!isEnabled()) return await fail('disabled', sentCount);
        const preSend = verifyLive();
        if (!preSend.ok) return await fail(preSend.reason, sentCount);
        targetLive = preSend.live;
        await sendText.call(this.router.tmux, targetLive.key, commands[i], { keys: true });
        sentCount += 1;
      }
      if (!isEnabled()) return await fail('disabled', sentCount);
      const afterSend = verifyLive();
      if (!afterSend.ok) return await fail(afterSend.reason, sentCount);
      targetLive = afterSend.live;
      // P1 #48: Do NOT blindly overwrite model/effort immediately after sendText!
      // Verify against fresh status bar / model event via pollOnce before confirming switch.
      const matchTarget = (sess) => {
        if (!sess) return { modelOk: false, effortOk: false };
        const norm = (v) => String(v || '').trim().toLowerCase();
        const curModel = norm(sess.model);
        const curEffort = norm(sess.effort);
        const wantModel = norm(target.model);
        const wantLabel = norm(target.label);
        const wantEffort = norm(target.effort);
        const modelOk = !wantModel || (curModel && (curModel === wantModel || (wantLabel && curModel === wantLabel) || curModel.includes(wantModel)));
        const effortOk = !wantEffort || (curEffort && curEffort === wantEffort);
        return { modelOk, effortOk };
      };
      const pollTimeoutMs = Number.isFinite(Number(opts.confirmTimeoutMs)) ? Number(opts.confirmTimeoutMs) : 0;
      const pollFn = typeof this.router?.registry?.pollOnce === 'function' ? () => this.router.registry.pollOnce() : null;
      if (pollFn) {
        try { await pollFn(); } catch {}
      }
      let checkLive = this._resolveModelSwitchLive({ sessionKey: expectedKey, sid: expectedSid }) || targetLive;
      let match = matchTarget(checkLive);
      if (!(match.modelOk && match.effortOk) && pollTimeoutMs > 0) {
        const deadline = Date.now() + pollTimeoutMs;
        while (!(match.modelOk && match.effortOk) && Date.now() < deadline) {
          await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
          if (pollFn) {
            try { await pollFn(); } catch {}
          }
          checkLive = this._resolveModelSwitchLive({ sessionKey: expectedKey, sid: expectedSid }) || checkLive;
          match = matchTarget(checkLive);
        }
      }
      if (match.modelOk && match.effortOk) {
        if (controller?.sessions?.[expectedKey]) {
          delete controller.sessions[expectedKey].pendingModelSwitch;
        }
        return { switched: true, confirmed: true, commands, sentCommands: commands.slice() };
      }
      const partialConfirmed = Boolean(
        (target.model && match.modelOk && target.effort && !match.effortOk)
        || (target.model && !match.modelOk && target.effort && match.effortOk),
      );
      if (controller && expectedKey) {
        if (!controller.sessions) controller.sessions = {};
        if (!controller.sessions[expectedKey]) controller.sessions[expectedKey] = {};
        const prevPending = controller.sessions[expectedKey].pendingModelSwitch;
        const attempts = (prevPending?.command === commands[0] ? (prevPending.attempts || 0) : 0) + 1;
        controller.sessions[expectedKey].pendingModelSwitch = {
          command: commands[0],
          commands: commands.slice(),
          target: { model: target.model || '', label: target.label || '', effort: target.effort || '' },
          sentAt: Date.now(),
          attempts,
          status: partialConfirmed ? 'partial_unconfirmed' : 'unconfirmed',
        };
      }
      return {
        switched: false,
        confirmed: false,
        pending: true,
        partial: partialConfirmed,
        reason: partialConfirmed ? 'partial_unconfirmed' : 'unconfirmed',
        commands,
        sentCommands: commands.slice(),
      };
    } catch (err) {
      return await fail('error', sentCount, { error: err?.message || String(err) });
    }
  }

  async evaluateModelSwitch(projectId, opts = {}) {
    const pid = String(projectId || '').trim();
    const lockKey = `project:${pid}`;
    const prev = this.modelSwitchInflight.get(lockKey);
    const work = (async () => {
      if (prev) {
        try { await prev; } catch {}
      }
      return this._evaluateModelSwitchLocked(projectId, opts || {});
    })();
    this.modelSwitchInflight.set(lockKey, work);
    try {
      return await work;
    } finally {
      if (this.modelSwitchInflight.get(lockKey) === work) this.modelSwitchInflight.delete(lockKey);
    }
  }

  async _evaluateModelSwitchLocked(projectId, { checkStallsOnly = false, ...opts } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    ensureSwarmContainers(team);
    const ctrl = this.getModelSwitchController(project.id, team);
    const ctrlEnabled = () => {
      try {
        return Boolean(ctrl?.getConfig?.().enabled);
      } catch {
        return false;
      }
    };
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const liveAll = Array.isArray(opts.liveSessions) ? opts.liveSessions : this.liveSessions();
    const actions = [];
    let stateChanged = false;
    let teamDirty = false;
    const pruned = this._pruneModelSwitchController(project.id, team, ctrl, liveAll, { save: false });
    if (pruned.length) stateChanged = true;

    const workerLive = this._activeWorkerSessionsForProject(project.id, team, liveAll);
    if (!ctrl.enabled && workerLive.length === 0) {
      if (stateChanged) {
        team.modelSwitchState = ctrl.serialize();
        this.save();
      }
      return {
        modelSwitch: { ...ctrl.snapshot(), judgeEvery: ctrl.judgeEvery },
        actions,
      };
    }

    const entries = this._projectSwarmSessions(project.id, team, liveAll).map(({ session, sid, member }) => {
      const sessionKey = String(session.key || sid || session.name || '').trim();
      return {
        session,
        sid,
        member,
        sessionKey,
        expected: {
          sid,
          sessionKey,
          name: session.name || '',
          paneInstanceId: extractSessionPaneInstanceId(session),
          projectId: project.id,
        },
      };
    });

    const recordStallAlert = (sess, sessionKey, stall, { duplicate = false } = {}) => {
      const signal = String(stall?.signal || 'stall');
      const detail = String(stall?.detail || stall?.reason || '检测到轨迹卡死');
      const severity = String(stall?.severity || 'medium');
      if (!duplicate) {
        recordSwarmEvent(team, {
          kind: 'stall_alert',
          actor: sess.name || sessionKey,
          summary: `轨迹卡死告警 [${sess.name || sessionKey}] ${signal}: ${detail}`,
          meta: {
            sessionKey,
            sessionName: sess.name || '',
            signal,
            severity,
            detail,
          },
          now,
        });
        teamDirty = true;
      }
      actions.push({
        sessionKey,
        sessionName: sess.name || '',
        action: 'stall_alert',
        signal,
        severity,
        detail,
        ...(duplicate ? { duplicate: true } : {}),
      });
    };

    for (const entry of entries) {
      const { sessionKey, sid, expected } = entry;
      if (!sessionKey) continue;
      const resolveFreshLive = () => this._resolveModelSwitchLive({
        sessionKey: expected.sessionKey,
        sid: expected.sid,
      });
      // Always re-resolve the live session from the registry right before evaluating/judging this person.
      let liveNow = resolveFreshLive();
      if (!liveNow) {
        if (ctrl.clearStall(sessionKey)) stateChanged = true;
        continue;
      }
      const liveStatusNow = String(liveNow.status || '').trim();
      if (liveStatusNow !== 'working') {
        // Only status === 'working' sessions may keep or raise an active stall alert.
        // Idle/background/offline sessions immediately drop any residual alert.
        if (ctrl.clearStall(sessionKey)) stateChanged = true;
        if (checkStallsOnly) continue;
      } else {
        // Working session: run zero-cost stall detection only (never model-switch judge/command).
        const beforeStallSession = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
        const prevStallRaw = ctrl.sessions?.[sessionKey]?.lastStall || null;
        const prevStall = prevStallRaw && typeof prevStallRaw === 'object'
          ? {
            signal: String(prevStallRaw.signal || ''),
            detail: String(prevStallRaw.detail || ''),
            dedupeKey: String(prevStallRaw.dedupeKey || ''),
          }
          : null;
        const stallTurns = this._swarmTurnsForSession(liveNow, opts);
        try {
          const stall = ctrl.checkStall(sessionKey, stallTurns, { now, paneInstanceId: expected.paneInstanceId, currentTurnOnly: true });
          const afterStallSession = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
          if (afterStallSession !== beforeStallSession) stateChanged = true;
          if (stall) {
            const signal = String(stall.signal || 'stall');
            const detail = String(stall.detail || stall.reason || '检测到轨迹卡死');
            const dedupeKey = String(stall.dedupeKey || `${signal}:${detail}`);
            const duplicate = Boolean(prevStall && (
              prevStall.dedupeKey
                ? prevStall.dedupeKey === dedupeKey
                : (prevStall.signal === signal && prevStall.detail === detail)
            ));
            recordStallAlert(liveNow, sessionKey, stall, { duplicate });
          }
        } catch (err) {
          log('warn', 'team.model_switch_eval', { projectId: project.id, session: liveNow.name || sessionKey, message: err?.message || String(err) });
        }
        continue;
      }
      const elig = this._verifyModelSwitchEligible(project.id, team, liveNow, expected);
      if (!elig.ok) {
        log('warn', 'team.model_switch_revalidate_skip', { projectId: project.id, session: expected.name || sessionKey, reason: elig.reason });
        continue;
      }
      if (!checkStallsOnly && ctrlEnabled()) {
        // Fail-closed screen guard BEFORE any external judge request.
        const screenCheck = await this._captureModelSwitchScreen(liveNow);
        if (!screenCheck.ok) {
          const beforeSkip = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
          if (typeof ctrl._session === 'function') ctrl._session(sessionKey, expected.paneInstanceId);
          const afterSkip = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
          if (afterSkip !== beforeSkip) stateChanged = true;
          actions.push({
            sessionKey,
            sessionName: liveNow.name || entry.session?.name || '',
            action: 'skip',
            switched: false,
            committed: false,
            skipReason: screenCheck.reason,
            ...(screenCheck.error ? { error: screenCheck.error } : {}),
          });
          continue;
        }
        // Every await must be followed by a fresh registry lookup + full eligibility/config revalidation.
        liveNow = resolveFreshLive();
        const enabledAfterScreen = ctrlEnabled();
        const postScreenElig = this._verifyModelSwitchEligible(project.id, team, liveNow, expected);
        if (!enabledAfterScreen || !postScreenElig.ok) {
          const reason = !enabledAfterScreen ? 'disabled' : postScreenElig.reason;
          log('warn', 'team.model_switch_revalidate_skip', { projectId: project.id, session: expected.name || sessionKey, reason });
          actions.push({
            sessionKey,
            sessionName: (liveNow || entry.session)?.name || entry.session?.name || sessionKey,
            action: 'skip',
            switched: false,
            committed: false,
            skipReason: reason,
          });
          continue;
        }
        liveNow = postScreenElig.live;
      }

      let session = liveNow;
      const member = team?.members?.[sid] || null;
      const beforeSession = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
      const prevStallRaw = ctrl.sessions?.[sessionKey]?.lastStall || null;
      const prevStall = prevStallRaw && typeof prevStallRaw === 'object'
        ? {
          signal: String(prevStallRaw.signal || ''),
          detail: String(prevStallRaw.detail || ''),
          dedupeKey: String(prevStallRaw.dedupeKey || ''),
        }
        : null;
      const kind = String(session.kind || member?.agent || '').trim();
      const model = String(session.model || '').trim();
      const effort = String(session.effort || '').trim();
      const role = team.supervisorId === sid
        ? 'supervisor'
        : ((member?.isReviewer || this.isReviewerIdentity(team, sid, session, member)) ? 'reviewer' : 'worker');
      const turns = this._swarmTurnsForSession(session, opts);
      try {
        if (checkStallsOnly) {
          const stall = ctrl.checkStall(sessionKey, turns, { now, paneInstanceId: expected.paneInstanceId, currentTurnOnly: true });
          const afterSession = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
          if (afterSession !== beforeSession) stateChanged = true;
          if (stall) {
            const signal = String(stall.signal || 'stall');
            const detail = String(stall.detail || stall.reason || '检测到轨迹卡死');
            const dedupeKey = String(stall.dedupeKey || `${signal}:${detail}`);
            const duplicate = Boolean(prevStall && (
              prevStall.dedupeKey
                ? prevStall.dedupeKey === dedupeKey
                : (prevStall.signal === signal && prevStall.detail === detail)
            ));
            recordStallAlert(session, sessionKey, stall, { duplicate });
          }
          continue;
        }
        const result = await ctrl.evaluateSession({
          sessionKey,
          kind,
          model,
          effort,
          role,
          turns,
          now,
          dryCommit: true,
          paneInstanceId: expected.paneInstanceId,
          // Non-working session: keep judge-based downshift/upshift, but never persist a stall alert or trigger stall actions.
          persistStall: false,
          sessionStatus: liveStatusNow,
          currentTurnOnly: true,
          canProceed: () => {
            try {
              if (!ctrlEnabled()) return false;
              const latestLive = resolveFreshLive();
              if (!latestLive) return false;
              const latestElig = this._verifyModelSwitchEligible(project.id, team, latestLive, expected);
              return Boolean(latestElig.ok && ctrlEnabled());
            } catch {
              return false;
            }
          },
        });
        const afterEval = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
        if (afterEval !== beforeSession) stateChanged = true;
        if (!result || result.action === 'none') {
          if (result?.phase === 'aborted') {
            const abortLive = resolveFreshLive();
            const abortElig = this._verifyModelSwitchEligible(project.id, team, abortLive, expected);
            const skipReason = !ctrlEnabled() ? 'disabled' : (abortElig.ok ? 'aborted' : abortElig.reason);
            log('warn', 'team.model_switch_revalidate_skip', { projectId: project.id, session: session.name || sessionKey, reason: skipReason });
            actions.push({
              sessionKey,
              sessionName: session.name || '',
              action: 'skip',
              switched: false,
              committed: false,
              skipReason,
            });
          }
          if (result?.pendingCommit) {
            const commitLive = resolveFreshLive();
            const commitElig = this._verifyModelSwitchEligible(project.id, team, commitLive, expected);
            if (ctrlEnabled() && commitElig.ok) {
              const beforeCommit = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
              ctrl.commitSwitch(sessionKey, result, { now, paneInstanceId: expected.paneInstanceId });
              const afterCommit = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
              if (afterCommit !== beforeCommit) stateChanged = true;
            }
          }
          continue;
        }
        if (result.action === 'stall_alert') {
          // Non-working sessions (idle/background) must never raise active stall alerts.
          if (ctrl.clearStall(sessionKey)) stateChanged = true;
          continue;
        }
        if ((result.action === 'downshift' || result.action === 'upshift') && result.target?.command) {
          if (!ctrlEnabled()) {
            actions.push({
              sessionKey,
              sessionName: session.name || '',
              action: 'skip',
              switched: false,
              committed: false,
              skipReason: 'disabled',
            });
            continue;
          }
          // Revalidate the live session from the registry immediately after the judge await.
          const postJudgeLive = resolveFreshLive();
          const postJudgeElig = this._verifyModelSwitchEligible(project.id, team, postJudgeLive, expected);
          if (!postJudgeElig.ok || !ctrlEnabled()) {
            const reason = !ctrlEnabled() ? 'disabled' : postJudgeElig.reason;
            log('warn', 'team.model_switch_revalidate_skip', { projectId: project.id, session: session.name || sessionKey, reason });
            actions.push({
              sessionKey,
              sessionName: session.name || '',
              action: result.action,
              target: { ...result.target },
              reason: result.reason || '',
              phase: result.phase || '',
              signal: result.signal || null,
              switched: false,
              committed: false,
              skipReason: reason,
            });
            continue;
          }
          session = postJudgeElig.live;
          const payload = {
            sessionKey,
            sessionName: session.name || '',
            action: result.action,
            target: { ...result.target },
            reason: result.reason || '',
            phase: result.phase || '',
            signal: result.signal || null,
          };
          const sendRes = await this._sendModelSwitchCommand(project.id, team, session, result.target, {
            ...opts,
            expected,
            ctrl,
          });
          payload.switched = Boolean(sendRes?.switched);
          if (sendRes?.reason) payload.skipReason = sendRes.reason;
          if (sendRes?.error) payload.error = sendRes.error;
          if (sendRes?.partial) payload.partial = true;
          if (Array.isArray(sendRes?.sentCommands) && sendRes.sentCommands.length) {
            payload.sentCommands = sendRes.sentCommands;
          }
          if (sendRes?.switched) {
            // Revalidate once more after the send await: never commit if session/config changed.
            const postSendLive = resolveFreshLive();
            const postSendElig = this._verifyModelSwitchEligible(project.id, team, postSendLive, expected);
            if (!ctrlEnabled() || !postSendElig.ok) {
              const reason = !ctrlEnabled() ? 'disabled' : postSendElig.reason;
              payload.switched = false;
              payload.skipReason = reason;
              payload.committed = false;
              log('warn', 'team.model_switch_revalidate_skip', { projectId: project.id, session: session.name || sessionKey, reason });
            } else {
              session = postSendElig.live;
              const beforeCommit = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
              ctrl.commitSwitch(sessionKey, result, { now, paneInstanceId: expected.paneInstanceId });
              const afterCommit = JSON.stringify(ctrl.sessions?.[sessionKey] ?? null);
              if (afterCommit !== beforeCommit) stateChanged = true;
              payload.committed = true;
            }
          } else {
            payload.committed = false;
          }
          recordSwarmEvent(team, {
            kind: 'model_switch',
            actor: session.name || sessionKey,
            summary: `${result.action === 'downshift' ? '降档' : '回升'} ${session.name || sessionKey} → ${result.target.label || result.target.model || ''}${payload.switched ? '' : '（未注入）'}: ${result.reason || result.phase || ''}`,
            meta: {
              sessionKey,
              sessionName: session.name || '',
              action: result.action,
              from: model,
              fromEffort: effort,
              to: result.target.model || '',
              toEffort: result.target.effort || '',
              label: result.target.label || '',
              command: result.target.command,
              reason: result.reason || '',
              phase: result.phase || '',
              signal: result.signal || null,
              switched: payload.switched,
              committed: payload.committed,
              skipReason: payload.skipReason || '',
              error: payload.error || '',
            },
            now,
          });
          teamDirty = true;
          actions.push(payload);
        }
      } catch (err) {
        log('warn', 'team.model_switch_eval', { projectId: project.id, session: session.name, message: err?.message || String(err) });
      }
    }
    if (stateChanged) team.modelSwitchState = ctrl.serialize();
    if (stateChanged || teamDirty) this.save();
    return {
      modelSwitch: { ...ctrl.snapshot(), judgeEvery: ctrl.judgeEvery },
      actions,
    };
  }

  // ---- Zero-Token Deterministic Stall Watchdog ----

  async runWatchdog({ now = Date.now(), stallIdleMs = this.stallIdleMs, projectId: filterProjectId = '' } = {}) {
    for (const [k, ts] of [...this.watchdogNotified.entries()]) {
      if (now - ts >= WATCHDOG_ALERT_COOLDOWN_MS) this.watchdogNotified.delete(k);
    }
    const liveAll = this.liveSessions();
    const emitted = [];
    const activeKeys = new Set();
    const entries = filterProjectId
      ? (this.data.teams[filterProjectId] ? [[filterProjectId, this.data.teams[filterProjectId]]] : [])
      : Object.entries(this.data.teams);
    for (const [projectId, team] of entries) {
      if (team) {
        try {
          const ctrl = this.getModelSwitchController(projectId, team);
          if (ctrl.enabled) {
            if (!this.swarmEvalInflight.has(projectId)) {
              const run = this.evaluateModelSwitch(projectId, { now })
                .catch((err) => log('warn', 'team.swarm_watchdog', { projectId, message: err?.message || String(err) }))
                .finally(() => {
                  if (this.swarmEvalInflight.get(projectId) === run) this.swarmEvalInflight.delete(projectId);
                });
              this.swarmEvalInflight.set(projectId, run);
            }
          } else {
            void this.evaluateModelSwitch(projectId, { checkStallsOnly: true, now })
              .catch((err) => log('warn', 'team.swarm_watchdog', { projectId, message: err?.message || String(err) }));
          }
        } catch (err) {
          log('warn', 'team.swarm_watchdog', { projectId, message: err?.message || String(err) });
        }
      }
      const hasActiveCouncil = Array.isArray(team?.councils)
        && team.councils.some((c) => c && (c.status === 'open' || c.status === 'escalated'));
      if (!team || (!team.supervisorId && !hasActiveCouncil)) continue;
      // P1 #40: Independently track offline start time per in_progress task; clear on reconnect or status change.
      let offlineMetaChanged = false;
      for (const t of team.tasks || []) {
        if (!t) continue;
        if (t.status !== 'in_progress') {
          if (t.assigneeOfflineSince) {
            t.assigneeOfflineSince = 0;
            t.assigneeOfflineRound = 0;
            offlineMetaChanged = true;
          }
          continue;
        }
        const liveWorker = (t.assigneeId && liveAll.find((s) => s && sessionProjectIdentity(s) === t.assigneeId))
          || (t.assigneeName && liveAll.find((s) => s && String(s.name || '').toLowerCase() === String(t.assigneeName).toLowerCase()))
          || null;
        if (liveWorker) {
          if (t.assigneeOfflineSince) {
            t.assigneeOfflineSince = 0;
            t.assigneeOfflineRound = 0;
            offlineMetaChanged = true;
          }
        } else if (t.assigneeId || t.assigneeName) {
          if (!t.assigneeOfflineSince || t.assigneeOfflineRound !== (t.rounds || 0)) {
            t.assigneeOfflineSince = now;
            t.assigneeOfflineRound = t.rounds || 0;
            offlineMetaChanged = true;
          }
        }
      }
      if (offlineMetaChanged) this.changed(projectId);
      const alerts = evaluateTeamStalls({
        team,
        liveSessions: liveAll,
        resolveIdentity: sessionProjectIdentity,
        now,
        stallIdleMs,
      });
      if (team.supervisorId && team.autoDispatch !== false) {
        for (const s of liveAll) {
          if (!s || s.dormant || s.kind === 'shell' || s.status !== 'idle' || runningTasks(s).length > 0 || (s.footerTaskCount || 0) > 0) continue;
          const sProj = this.projectStore?.resolveForSession?.(s);
          if (sProj?.projectId !== projectId) continue;
          const sid = sessionProjectIdentity(s);
          if (!sid || sid === team.supervisorId) continue;
          const member = team.members?.[sid];
          if (member?.humanTakeover || member?.isReviewer) continue;
          if (this.findActiveCouncilForSession(team, sid)) continue;
          const statusSince = Number(s.statusSince || 0);
          if (statusSince > 0 && (now - statusSince) < stallIdleMs) continue;
          const attn = classifyReplyAttention(s.lastText || '');
          if (!attn) continue;
          const summaryShort = oneLine(attn.summary || s.lastText || '', 120);
          alerts.push({
            kind: 'worker_pending',
            sig: `pending:${sid}:${summaryShort.slice(0, 48)}`,
            workerName: s.name,
            taskId: member?.lastAssignedTaskId || '',
            summary: `Worker @${s.name} 当前处于 ${attn.label}（${summaryShort}）。请运行 \`fmuxctl team inspect ${s.name} --turns 2\` 查看并直接拍板回复/派单推进（仅需人类决策时才 \`fmuxctl team ask-user\`）。`,
          });
        }
      }
      let projectChanged = false;
      for (const a of alerts) {
        const key = `${projectId}:${a.sig}`;
        activeKeys.add(key);
        const prevCount = this.watchdogRepeatCounts.get(key) || 0;
        if (prevCount >= MAX_WATCHDOG_REPEATS) continue;
        const lastAt = this.watchdogNotified.get(key) || 0;
        if (now - lastAt < WATCHDOG_ALERT_COOLDOWN_MS) continue;
        this.watchdogNotified.set(key, now);
        this.watchdogRepeatCounts.set(key, prevCount + 1);
        emitted.push({ projectId, ...a });
        projectChanged = true;
        let leadSess = a.target === 'lead' ? (a.session || null) : null;
        if (!leadSess && a.councilId && (a.target === 'lead' || !team.supervisorId || team.autoDispatch === false)) {
          const cObj = (team.councils || []).find((x) => x.id === a.councilId);
          if (cObj) leadSess = this.resolveCouncilLead(team, cObj);
        }
        const feedTo = a.target === 'reviewer'
          ? (a.session?.name || 'Reviewer')
          : (leadSess?.name || (team.supervisorId ? (this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId })?.name || team.supervisorId) : 'Supervisor'));
        this.pushFeed(team, {
          type: 'watchdog',
          from: 'watchdog',
          to: feedTo,
          taskId: a.taskId || '',
          text: a.summary,
          sessionKey: a.session?.key || leadSess?.key || '',
        });
        if (a.target === 'reviewer' && a.session) {
          await this.deliver(a.session, `[WATCHDOG STALL REMINDER]\n${a.summary}`).catch(() => {});
        } else if (leadSess && (a.target === 'lead' || !team.supervisorId || team.autoDispatch === false)) {
          await this.deliverSupervisorNotice(projectId, leadSess, {
            kind: a.kind,
            workerName: a.workerName || 'watchdog',
            taskId: a.taskId || a.councilId || '',
            summary: a.summary,
            councilId: a.councilId || '',
            fallbackText: `[WATCHDOG STALL REMINDER]\n${a.summary}`,
          }).catch(() => {});
        } else if (team.supervisorId) {
          this.enqueueSupervisorEvent(projectId, {
            kind: a.kind,
            workerName: a.workerName || 'watchdog',
            taskId: a.taskId || a.councilId || '',
            summary: a.summary,
          });
        }
      }
      if (projectChanged) this.changed(projectId);
      if (team.supervisorId) {
        const supLiveForDrift = this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId });
        if (supLiveForDrift) {
          this.syncSupervisorIdIfDrifted(projectId, team, supLiveForDrift, sessionProjectIdentity(supLiveForDrift));
          this.evaluateSupervisorDrift(projectId, team, supLiveForDrift, { now });
        }
      }
      if (team.autorun?.state === 'running') {
        const arRes = await this.runAutorunWatchdogForProject(projectId, { now, liveAll }).catch((err) => {
          log('warn', 'team.autorun.watchdog', { projectId, message: err.message });
          return null;
        });
        if (arRes && ['nudged', 'training_heartbeat', 'stuck', 'deadline', 'max_waves', 'handoff_triggered'].includes(arRes.action)) {
          const kindMap = {
            nudged: 'autorun_nudge',
            training_heartbeat: 'autorun_training_heartbeat',
            stuck: 'autorun_stuck',
            deadline: 'autorun_deadline',
            max_waves: 'autorun_max_waves',
            handoff_triggered: 'autorun_handoff_triggered',
          };
          emitted.push({ projectId, kind: kindMap[arRes.action], ...arRes });
        }
      }
    }
    // Standalone / non-Lead session AUTORUN watchdog pass
    for (const [sid, rawAr] of Object.entries(this.data.sessionAutoruns || {})) {
      if (!rawAr || rawAr.state !== 'running') continue;
      const arRes = await this.runSessionAutorunWatchdog(sid, { now, liveAll, filterProjectId }).catch((err) => {
        log('warn', 'session.autorun.watchdog', { sid, message: err.message });
        return null;
      });
      if (arRes && ['nudged', 'training_heartbeat', 'stuck', 'deadline', 'max_waves', 'handoff_triggered'].includes(arRes.action)) {
        const kindMap = {
          nudged: 'session_autorun_nudge',
          training_heartbeat: 'session_autorun_training_heartbeat',
          stuck: 'session_autorun_stuck',
          deadline: 'session_autorun_deadline',
          max_waves: 'session_autorun_max_waves',
          handoff_triggered: 'session_autorun_handoff_triggered',
        };
        emitted.push({ sessionId: sid, kind: kindMap[arRes.action], ...arRes });
      }
    }
    for (const k of [...this.watchdogRepeatCounts.keys()]) {
      if (filterProjectId && !k.startsWith(`${filterProjectId}:`)) continue;
      if (!activeKeys.has(k)) this.watchdogRepeatCounts.delete(k);
    }
    if (!filterProjectId) {
      this.sweepPendingRetires({ now });
    }
    return emitted;
  }

  async maybeTriggerAcceptanceCouncil(projectId, { supervisorSummary = '', fromSupervisorTurnEnd = false, turnStartedAt = 0 } = {}) {
    const team = this.data.teams[projectId];
    const prop = team?.activeProposition;
    if (!team || !prop || prop.stage !== 'executing' || prop.acceptCouncilId) return false;
    const hasOpenLeadCouncil = (team.councils || []).some((c) => (
      (c.status === 'open' || c.status === 'escalated')
      && (c.gateProject || !c.leadId || c.leadId === team.supervisorId)
    ));
    if (hasOpenLeadCouncil) return false;
    if (this.autoCouncilInflight.has(projectId)) return false;

    const trackedIdSet = new Set((Array.isArray(prop.taskIds) ? prop.taskIds : []).map((tid) => String(tid).toUpperCase()));
    // Include any tasks created since this proposition started so wave-2 queued/todo tasks prevent premature Acceptance Council!
    const propTasks = (team.tasks || []).filter((t) =>
      trackedIdSet.has(String(t.id || '').toUpperCase())
      || (prop.startedAt > 0 && Number(t.createdAt || 0) >= prop.startedAt));
    const rejectedAt = Number(prop.acceptanceRejectedAt || 0);

    let shouldOpen = false;
    if (propTasks.length > 0) {
      const allClosed = propTasks.every((t) => t.status === 'done' || t.status === 'cancelled');
      const hasDone = propTasks.some((t) => t.status === 'done');
      const hasPostRejectWork = !rejectedAt
        || propTasks.some((t) => Number(t.updatedAt || 0) > rejectedAt)
        || (fromSupervisorTurnEnd && (!turnStartedAt || turnStartedAt > rejectedAt) && String(supervisorSummary || '').trim().length >= 60 && /(?:已修复|已重新|已完成|全部通过|验收|PASS|verified)/i.test(String(supervisorSummary || '')));
      shouldOpen = allClosed && hasDone && hasPostRejectWork;
    } else if (fromSupervisorTurnEnd) {
      const cleanSum = String(supervisorSummary || '').trim();
      const anyOpenTask = (team.tasks || []).some((t) => t.status === 'in_progress' || t.status === 'review');
      const afterReject = !rejectedAt || !turnStartedAt || turnStartedAt > rejectedAt;
      const looksDone = cleanSum.length >= 60
        && /(?:已完成|已实现|已修复|已部署|全部通过|验收|PASS|completed|verified)/i.test(cleanSum)
        && !/(?:待确认|请确认|请问|无法继续|阻塞)/.test(cleanSum.slice(-120));
      shouldOpen = !anyOpenTask && afterReject && looksDone;
    }
    if (!shouldOpen) return false;

    // Commit/PR auto-triggered propositions only require the Phase 1 Diff+Verification Council;
    // avoid spawning a redundant second cold-cache Acceptance Reviewer after a single commit/PR!
    if (prop.triggerReason === 'commit_pr') {
      prop.stage = 'accepted';
      prop.completedAt = Date.now();
      this._autoVerifyEvidenceForProject(
        team,
        propTasks.filter((t) => t.status === 'done').map((t) => t.id),
        { verifiedBy: 'reviewer', note: `命题 ${prop.id} Commit/PR 单阶段评审验收收尾` },
      );
      this.pushFeed(team, {
        type: 'council',
        from: 'system',
        text: `命题 ${prop.id} (Commit/PR 单阶段评审) 已执行收尾，自动标记验收完成`,
      });
      this.changed(projectId);
      return false;
    }

    this.autoCouncilInflight.add(projectId);
    try {
      const planCouncil = prop.planCouncilId
        ? (team.councils || []).find((c) => c.id === prop.planCouncilId) || null
        : null;
      const brief = buildAcceptanceBrief({
        proposition: prop,
        planCouncil,
        tasks: propTasks,
        supervisorSummary,
      });
      const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false }) : null;
      await this.openCouncil(projectId, {
        phase: 'accept',
        propositionId: prop.id,
        topic: `[验收评审] ${oneLine(prop.prompt, 64)}`,
        brief,
        taskIds: propTasks.map((t) => t.id),
        gateProject: true,
        hardGate: true,
        actor: supLive?.name || 'Supervisor',
      });
      return true;
    } catch (err) {
      log('warn', 'team.auto_accept_council', { projectId, message: err.message });
      return false;
    } finally {
      this.autoCouncilInflight.delete(projectId);
    }
  }

  refreshSupervisorDriftState(projectId, team, { now = Date.now(), persist = false } = {}) {
    if (!team?.supervisorDrift || typeof team.supervisorDrift !== 'object') return null;
    if (team.supervisorDrift.active) {
      const ttlEnd = Number(team.supervisorDrift.cooldownUntil || 0)
        || (Number(team.supervisorDrift.detectedAt || 0) + this.supervisorDriftCooldownMs);
      if (ttlEnd > 0 && now >= ttlEnd) {
        team.supervisorDrift.active = false;
        team.supervisorDrift.pendingAdvice = false;
        team.supervisorDrift.clearedAt = now;
        team.supervisorDrift.clearReason = 'ttl_expired';
        if (persist && projectId) this.changed(projectId);
      }
    }
    return team.supervisorDrift;
  }

  clearSupervisorDrift(projectId, { reason = 'delegated', now = Date.now() } = {}) {
    const team = this.data.teams[projectId];
    if (!team?.supervisorDrift?.active) return false;
    team.supervisorDrift.active = false;
    team.supervisorDrift.pendingAdvice = false;
    team.supervisorDrift.clearedAt = now;
    team.supervisorDrift.clearReason = reason;
    return true;
  }

  evaluateSupervisorDrift(projectId, team, session, { turn = null, now = Date.now() } = {}) {
    if (!projectId || !team || !session) return null;
    this.refreshSupervisorDriftState(projectId, team, { now, persist: true });
    const { signal: directSignal, writeCount } = detectSupervisorDriftSignal({
      session,
      turn,
      now,
      selfSubagentMinMs: this.supervisorDriftSelfMinMs,
    });
    let signal = directSignal;
    if (writeCount > 0) {
      let hist = this.supervisorWriteHistory.get(projectId);
      if (!hist) {
        hist = [];
        this.supervisorWriteHistory.set(projectId, hist);
      }
      hist.push({ ts: now, count: writeCount });
      const cutoff = now - SUPERVISOR_DRIFT_WRITE_WINDOW_MS;
      while (hist.length && hist[0].ts < cutoff) hist.shift();
      if (!signal) {
        const totalWrites = hist.reduce((acc, item) => acc + item.count, 0);
        if (totalWrites >= SUPERVISOR_DRIFT_WRITE_WINDOW_THRESHOLD) {
          signal = {
            kind: 'write_tools',
            writeCount: totalWrites,
            summary: `近 10 分钟累计直接执行 ${totalWrites} 次代码写入/编辑工具`,
          };
        }
      }
    }
    if (!signal) return null;
    const prev = team.supervisorDrift;
    if (prev?.detectedAt && (now - Number(prev.detectedAt)) < this.supervisorDriftCooldownMs) {
      return null;
    }
    team.supervisorDrift = {
      active: true,
      kind: signal.kind,
      detectedAt: now,
      lastAdvisedAt: prev?.lastAdvisedAt || 0,
      cooldownUntil: now + this.supervisorDriftCooldownMs,
      count: (Number(prev?.count) || 0) + 1,
      summary: cleanText(signal.summary, 180),
      pendingAdvice: true,
    };
    this.changed(projectId);
    return team.supervisorDrift;
  }

  consumeSupervisorDriftAdvice(projectId, { now = Date.now() } = {}) {
    const team = this.data.teams[projectId];
    if (!team?.supervisorDrift?.pendingAdvice) return '';
    team.supervisorDrift.pendingAdvice = false;
    team.supervisorDrift.lastAdvisedAt = now;
    this.save();
    const kindLabel = team.supervisorDrift.kind === 'self_subagent' ? '长跑 self 子代理' : '高密度直接改代码';
    return `💡 [分工建议] 检测到主管近期存在${kindLabel}（${team.supervisorDrift.summary}），建议重活交 \`fmuxctl team spawn --worktree\` 或空闲 Worker 并行推进（非阻塞提示）。`;
  }

  onSupervisorTurnEnd(projectId, team, session, turn) {
    if (!team) return;
    // Non-blocking advisory drift check (not coupled to openTasks === 0; 30-min cooldown).
    this.evaluateSupervisorDrift(projectId, team, session, { turn });
    // Auto-clear stale non-council `ask-user` escalation ONLY when a real human message arrived after `esc.ts`
    // (never silently dismiss open human escalations on background worker wakeups!).
    const turnStartedAt = Number(turn?.startedAt || 0);
    const lastHumanAt = Number(team.lastHumanMessageToSupAt || 0);
    const turnPrompt = String(turn?.prompt || '').trim();
    const isRealHumanTurn = Boolean(
      (lastHumanAt > 0 && turnStartedAt >= lastHumanAt - 2000)
      || (turnPrompt && !/^(?:\[(?:TEAM|COUNCIL|WATCHDOG|AUTO_COUNCIL|SYSTEM|RESUMED)[\s:|]|<(?:PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|AUTO_COUNCIL_GATE))/i.test(turnPrompt)),
    );
    if (isRealHumanTurn && turnStartedAt > 0 && Array.isArray(team.escalations) && team.escalations.length) {
      const councilEscIds = new Set(
        (team.councils || [])
          .filter((c) => c && (c.status === 'open' || c.status === 'escalated') && c.escalationId)
          .map((c) => c.escalationId),
      );
      let cleared = false;
      const now = Date.now();
      for (const esc of team.escalations) {
        if (!esc || esc.resolved || councilEscIds.has(esc.id)) continue;
        if (esc.ts && (lastHumanAt > esc.ts || turnStartedAt > esc.ts + 2000)) {
          esc.resolved = true;
          esc.resolvedAt = now;
          esc.resolvedBy = 'supervisor_next_turn';
          cleared = true;
        }
      }
      if (cleared) this.changed(projectId);
    }
    if (!team.activeProposition) return;
    if (session.status === 'blocked' || session.dialog) return;
    if (this.hasPendingQueue?.(session, { queuedOnly: true })) return;
    const hasBackgroundWork = session.status === 'background'
      || runningTasks(session).length > 0
      || (session.footerTaskCount || 0) > 0;
    const prop = team.activeProposition;
    if (turnStartedAt > 0 && prop.startedAt && turnStartedAt < prop.startedAt - 2000) return;
    const text = cleanText(extractTurnText(turn, ''), 12500);
    if (!text) return;

    // Phase 1: Lead finished drafting implementation plan for a council-engaged proposition -> auto-open Plan Council.
    // Allow launching even while the Lead has unrelated background tasks (e.g. `team wait` or GPU training monitors),
    // skipping only clarifying questions or short "waiting on background task" stubs.
    if (prop.stage === 'planning' && !prop.planCouncilId && !this.autoCouncilInflight.has(projectId)) {
      if (isLeadClarifyingQuestion(text)) return;
      if (hasBackgroundWork && isWaitingForBackgroundStub(text)) return;
      this.autoCouncilInflight.add(projectId);
      const isCommitPr = prop.triggerReason === 'commit_pr';
      const topicPrefix = isCommitPr ? '[Commit/PR 评审]' : '[实现评审]';
      const brief = `### 原始用户命题 (${prop.id}${isCommitPr ? ' · Commit/PR 自动触发' : ''})\n${cleanText(prop.prompt, 1800)}\n\n### 主 Leader 方案\n${cleanText(text, 10000)}`;
      Promise.resolve(this.openCouncil(projectId, {
        phase: 'plan',
        propositionId: prop.id,
        topic: `${topicPrefix} ${oneLine(prop.prompt, 64)}`,
        brief,
        gateProject: true,
        hardGate: true,
        actor: session.name,
      })).catch((err) => {
        log('warn', 'team.auto_plan_council', { projectId, message: err.message });
      }).finally(() => {
        this.autoCouncilInflight.delete(projectId);
      });
      return;
    }

    // Phase 2 fallback: keep strict background guard so Acceptance Council never fires while execution tasks are still running.
    if (hasBackgroundWork) return;
    if (prop.stage === 'executing' && !prop.acceptCouncilId) {
      Promise.resolve(this.maybeTriggerAcceptanceCouncil(projectId, {
        supervisorSummary: text,
        fromSupervisorTurnEnd: true,
        turnStartedAt,
      })).catch((err) => log('warn', 'team.auto_accept_turn_end', { projectId, message: err.message }));
    }
  }

  // ---- Event-Driven Supervisor Wakeup ----

  onWorkerTurnEnd(session, turn) {
    if (!session) return;
    if (this.handoffGuard?.(session)) return;
    const found = this.resolveTeamForSession(session);
    if (!found) {
      if (session.kind === 'agy' && isAgyAboveMedium(session)) {
        Promise.resolve(this.ensureWorkerAgyModelForSession(session)).catch((err) => log('warn', 'team.non_lead_model_turn_end', { message: err.message }));
      }
      return;
    }
    const { projectId, team, sid } = found;
    this.syncMemberIdentityIfDrifted(team, session, { projectId });
    // Keep conversationId/agent/cwd up to date for BOTH Supervisor and Workers (before Supervisor early-return)
    // and persist when changed so teams.json never stays pinned to a stale startup conversation UUID.
    const memberForSync = team.members?.[sid];
    if (memberForSync) {
      const liveConvId = extractSessionConversationId(session);
      let metaChanged = false;
      if (liveConvId && memberForSync.conversationId !== liveConvId) {
        memberForSync.conversationId = liveConvId;
        metaChanged = true;
      }
      if (session.kind && memberForSync.agent !== session.kind) {
        memberForSync.agent = session.kind;
        metaChanged = true;
      }
      if (session.cwd && memberForSync.cwd !== session.cwd) {
        memberForSync.cwd = session.cwd;
        metaChanged = true;
      }
      if (metaChanged) this.save();
    }
    if (this.syncSupervisorIdIfDrifted(projectId, team, session, sid)) {
      this.onSupervisorTurnEnd(projectId, team, session, turn);
      if (session.kind === 'agy' && needsSupervisorAgyAlign(session)) {
        Promise.resolve(this.ensureSupervisorAgyModel(projectId, session)).catch((err) => log('warn', 'team.leader_model_turn_end', { message: err.message }));
      }
      if (session.status === 'idle') this.onSessionIdle(session);
      return;
    }
    if (session.kind === 'agy' && isAgyAboveMedium(session)) {
      Promise.resolve(this.ensureWorkerAgyModel(projectId, session)).catch((err) => log('warn', 'team.worker_model_turn_end', { message: err.message }));
    }

    // Manual on-demand Council initiated by the user on a non-Lead session (via ◎ COUNCIL button or [council] tag)
    const manualMember = team.members?.[sid];
    if (
      manualMember?.pendingManualCouncil
      && !this.manualCouncilInflight.has(sid)
      && session.status !== 'blocked'
      && !session.dialog
      && !this.hasPendingQueue?.(session, { queuedOnly: true })
    ) {
      const hasBg = session.status === 'background'
        || runningTasks(session).length > 0
        || (session.footerTaskCount || 0) > 0;
      const mc = manualMember.pendingManualCouncil;
      const turnStartedAt = Number(turn?.startedAt || 0);
      const replyText = cleanText(extractTurnText(turn, ''), 12500);
      if (
        replyText
        && (!turnStartedAt || !mc.startedAt || turnStartedAt >= mc.startedAt - 2000)
        && !isLeadClarifyingQuestion(replyText)
        && !(hasBg && isWaitingForBackgroundStub(replyText))
      ) {
        this.manualCouncilInflight.add(sid);
        const brief = `### 用户命题 (${mc.id} · 手动评审 @${session.name})\n${cleanText(mc.prompt, 1800)}\n\n### 方案详情\n${cleanText(replyText, 10000)}`;
        Promise.resolve(this.openCouncil(projectId, {
          phase: 'general',
          topic: `[手动评审] ${oneLine(mc.prompt, 64)}`,
          brief,
          gateProject: false,
          leadId: sid,
          leadName: session.name,
          actor: session.name,
        })).then(() => {
          if (manualMember.pendingManualCouncil?.id === mc.id) {
            delete manualMember.pendingManualCouncil;
            this.changed(projectId);
          }
        }).catch((err) => log('warn', 'team.manual_council_open', { projectId, session: session.name, message: err.message }))
          .finally(() => { this.manualCouncilInflight.delete(sid); });
        return;
      }
    }

    const member = team.members[sid];

    // Fallback verdict capture for active Council Reviewer (primary agy OR parallel codex Astra) if it replied in text with [VERDICT: ...] without running CLI.
    // Must run even in projects without a Supervisor (no-Lead manual Council)!
    const activeCouncil = (team.councils || []).find((c) => c.status === 'open' && c.waitingOn === 'reviewer' && this.councilReviewerList(c).some((r) => r.id === sid));
    if (activeCouncil) {
      const revSlot = this.councilReviewerList(activeCouncil).find((r) => r.id === sid);
      const turnStartedAt = Number(turn?.startedAt || 0);
      const slotDispatchedAt = Number(revSlot?.dispatchedAt || activeCouncil.roundDispatchedAt || 0);
      const staleTurn = (turnStartedAt > 0 && slotDispatchedAt > 0 && turnStartedAt < slotDispatchedAt - 2000)
        || (turnStartedAt > 0 && activeCouncil.lastVerdictAt && turnStartedAt <= activeCouncil.lastVerdictAt);
      const rawReply = extractTurnText(turn, '');
      const slotAlreadyVoted = revSlot ? revSlot.lastVerdictRound === activeCouncil.round : activeCouncil.lastVerdictRound === activeCouncil.round;
      if (
        !slotAlreadyVoted
        && !staleTurn
        && !this.hasPendingQueue?.(session, { queuedOnly: true })
      ) {
        // P0 #06: Extract verdict from FULL untruncated reply BEFORE truncating display summary to 2400 chars!
        const parsedVerdict = rawReply ? parseVerdictFromText(rawReply) : '';
        const replyText = cleanText(rawReply, 2400);
        if (parsedVerdict) {
          Promise.resolve(this.submitCouncilVerdict(projectId, activeCouncil.id, {
            verdict: parsedVerdict,
            summary: replyText,
            actor: session.name,
            fromRef: sid,
          })).catch((err) => log('warn', 'team.council_fallback_verdict', { message: err.message }));
        } else if (
          session.status === 'idle'
          && runningTasks(session).length === 0
          && (session.footerTaskCount || 0) === 0
          && (revSlot ? revSlot.nudgedRound !== activeCouncil.round : activeCouncil.nudgedRound !== activeCouncil.round)
        ) {
          // Avoid waiting 5 minutes for Watchdog when a Reviewer slot finishes a turn without emitting a verdict!
          const cid = activeCouncil.id;
          const expectedRound = activeCouncil.round;
          const nudgeKey = `${cid}:${sid}`;
          const prevT = this.verdictNudgeTimers.get(nudgeKey);
          if (prevT) clearTimeout(prevT);
          const nt = setTimeout(() => {
            this.verdictNudgeTimers.delete(nudgeKey);
            const curTeam = this.data.teams[projectId];
            const curC = curTeam?.councils?.find((x) => x.id === cid);
            if (!curC || curC.status !== 'open' || curC.waitingOn !== 'reviewer' || curC.round !== expectedRound || curC.lastVerdictRound === expectedRound) return;
            const curSlot = this.councilReviewerList(curC).find((r) => r.id === sid) || null;
            if (curSlot && curSlot.lastVerdictRound === expectedRound) return;
            const liveRev = this.findLiveSessionByIdOrRef(sid, { allowFuzzy: false, projectId })
              || (curSlot?.name ? this.findLiveSessionByIdOrRef(curSlot.name, { allowFuzzy: false, projectId }) : null);
            if (!liveRev || liveRev.status !== 'idle') return;
            if (curSlot) curSlot.nudgedRound = expectedRound;
            else curC.nudgedRound = expectedRound;
            this.deliver(liveRev, `[COUNCIL VERDICT REQUIRED ${cid} | R${expectedRound}/${curC.maxRounds}]\n你上一轮尚未提交正式裁决。请立即运行 \`fmuxctl team council verdict ${cid} --project ${projectId} --verdict approve|revise|escalate "<关键核查依据>"\`（或在回复末尾单独一行输出 \`[VERDICT: APPROVE]\` / \`[VERDICT: REVISE]\` / \`[VERDICT: ESCALATE]\`）。`).catch(() => {});
          }, 3000);
          nt.unref?.();
          this.verdictNudgeTimers.set(nudgeKey, nt);
        }
      }
      return;
    }

    // If an ephemeral Council Reviewer finished its turn and its council is already closed (approved/escalated/rejected), auto-retire it cleanly even if autoDispatch is paused or no Supervisor exists.
    if (member?.isReviewer && member.spawnedBy === 'supervisor' && !member.humanTakeover) {
      const stillActive = this.isReviewerInOpenCouncil(team, sid, member.name);
      if (!stillActive) {
        this.maybeScheduleAutoRetire(projectId, sid, {
          reason: '双 Leader 商议已结束，自动回收独立 Reviewer',
          graceMs: Math.min(this.defaultRetireGraceMs, 6000),
        });
      }
      return;
    }

    if (!team.supervisorId) return;

    if (!member) {
      // Even if a freshly handed-off worker hasn't been registered in team.members yet,
      // wake Supervisor if it finishes a turn in PENDING/ASKING/AUTH so Lead can unblock it.
      if (team.autoDispatch && session.status !== 'background' && runningTasks(session).length === 0 && (session.footerTaskCount || 0) === 0) {
        const rawSnippet = cleanText(extractTurnText(turn, ''), 700);
        const replyAttn = rawSnippet ? classifyReplyAttention(rawSnippet) : null;
        if (replyAttn) {
          const attnSummary = oneLine(replyAttn.summary || rawSnippet, 140);
          const sig = `${session.key}:pending:${attnSummary.slice(0, 60)}`;
          const prev = this.blockedNotified.get(session.key);
          if (!prev || prev.sig !== sig || Date.now() - prev.at >= 30000) {
            this.blockedNotified.set(session.key, { sig, at: Date.now() });
            this.pushFeed(team, {
              type: 'pending',
              from: session.name,
              to: this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId })?.name || team.supervisorId,
              taskId: '',
              text: `处于 ${replyAttn.label} 待处理: ${attnSummary}`,
              sessionKey: session.key,
            });
            this.changed(projectId);
            this.enqueueSupervisorEvent(projectId, {
              kind: 'worker_pending',
              workerName: session.name,
              taskId: '',
              status: replyAttn.kind,
              summary: `处于 ${replyAttn.label}（${attnSummary}）。请运行 \`fmuxctl team inspect ${session.name} --turns 2\` 查看并直接拍板回复/派单推进（仅重大决策时才 \`fmuxctl team ask-user\`）。`,
            });
          }
        }
      }
      return;
    }

    if (!team.autoDispatch) return;

    // P0 #04: Prefer explicitly activeTaskId over lastAssignedTaskId; never bind a queued-only 'todo' task as active!
    const queuedSet = new Set(Array.isArray(member.queuedTaskIds) ? member.queuedTaskIds : []);
    const activeTaskIdObj = member.activeTaskId ? team.tasks.find((t) => t.id === member.activeTaskId) : null;
    const lastTaskObj = member.lastAssignedTaskId ? team.tasks.find((t) => t.id === member.lastAssignedTaskId) : null;
    const activeTask = (activeTaskIdObj && activeTaskIdObj.status !== 'done' && activeTaskIdObj.status !== 'cancelled' ? activeTaskIdObj : null)
      || (lastTaskObj && lastTaskObj.status !== 'done' && lastTaskObj.status !== 'cancelled' && !(queuedSet.has(lastTaskObj.id) && lastTaskObj.status === 'todo') ? lastTaskObj : null)
      || [...team.tasks].reverse().find((t) => t.assigneeId === sid && (t.status === 'in_progress' || t.status === 'blocked'))
      || ((lastTaskObj && !queuedSet.has(lastTaskObj.id)) ? lastTaskObj : null)
      || null;

    // If a Lead-spawned temporary worker's task was already closed and it has no remaining open tasks, schedule cleanup.
    if (member.spawnedBy === 'supervisor' && !member.humanTakeover && (!activeTask || activeTask.status === 'done' || activeTask.status === 'cancelled')) {
      const doneBefore = Boolean(activeTask && (activeTask.status === 'done' || activeTask.status === 'cancelled'));
      if (doneBefore && !this.hasOpenTasksForMember(team, sid, member.name)) {
        this.maybeScheduleAutoRetire(projectId, sid, { reason: `任务 ${activeTask.id} 已完成且无后续待办` });
      }
    }

    // Skip if worker already explicitly called `fmuxctl team report` in this turn or within the last 12s
    const turnStartedAt = Number(turn?.startedAt || 0);
    if (turnStartedAt > 0 && member.lastReportedTurnStartedAt === turnStartedAt) return;
    if (member.lastReportedAt && Date.now() - member.lastReportedAt < 12000) return;

    // If human has taken over this worker, do NOT trigger automatic supervisor takeover/reassign!
    if (member.humanTakeover) return;
    // If worker yielded to sleep while still running background commands / timers / subagents, it is NOT done yet!
    if (session.status === 'background' || runningTasks(session).length > 0 || (session.footerTaskCount || 0) > 0) return;

    // Guard against empty/intermediate turns with no text and no tool calls (prevents false premature Lead wakeups).
    const rawSnippet = cleanText(extractTurnText(turn, ''), 700);
    const hadTools = Array.isArray(turn?.tools) ? turn.tools.length > 0 : Number(turn?.tools || 0) > 0;

    // Even when a worker has no active board task, if its reply leaves it in PENDING/ASKING/AUTH waiting for confirmation,
    // wake Supervisor proactively so Lead can unblock the worker instead of leaving it hanging.
    if (!activeTask || (activeTask.status !== 'in_progress' && activeTask.status !== 'blocked')) {
      const replyAttn = rawSnippet ? classifyReplyAttention(rawSnippet) : null;
      if (!replyAttn) return;
      const attnSummary = oneLine(replyAttn.summary || rawSnippet, 140);
      const sig = `${session.key}:pending:${attnSummary.slice(0, 60)}`;
      const prev = this.blockedNotified.get(session.key);
      if (prev && prev.sig === sig && Date.now() - prev.at < 30000) return;
      this.blockedNotified.set(session.key, { sig, at: Date.now() });
      this.pushFeed(team, {
        type: 'pending',
        from: session.name,
        to: this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false })?.name || team.supervisorId,
        taskId: activeTask?.id || '',
        text: `处于 ${replyAttn.label} 待处理: ${attnSummary}`,
        sessionKey: session.key,
      });
      this.changed(projectId);
      this.enqueueSupervisorEvent(projectId, {
        kind: 'worker_pending',
        workerName: session.name,
        taskId: activeTask?.id || '',
        status: replyAttn.kind,
        summary: `处于 ${replyAttn.label}（${attnSummary}）。请运行 \`fmuxctl team inspect ${session.name} --turns 2\` 查看并直接拍板回复/派单推进（仅重大决策时才 \`fmuxctl team ask-user\`）。`,
      });
      return;
    }

    if (!rawSnippet && !hadTools) return;

    const snippet = rawSnippet || '(该轮已完成工具调用，无附加文本输出)';
    activeTask.status = 'review';
    activeTask.summary = snippet;
    activeTask.updatedAt = Date.now();
    if (member.activeTaskId === activeTask.id) {
      member.activeTaskId = '';
      member.activeDispatchId = '';
    }
    member.lastSummary = cleanText(snippet, 420);
    member.lastReportedAt = Date.now();
    member.lastReportedTurnStartedAt = turnStartedAt;

    this.pushFeed(team, {
      type: 'turn_end',
      from: session.name,
      to: this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false })?.name || team.supervisorId,
      taskId: activeTask.id,
      text: `完成一轮回复，自动提交待审: ${oneLine(snippet, 130)}`,
      sessionKey: session.key,
    });
    this.changed(projectId);

    this.enqueueSupervisorEvent(projectId, {
      kind: 'turn_end',
      workerName: session.name,
      taskId: activeTask.id,
      status: 'review',
      summary: snippet,
      worktree: member.worktree || '',
    });
  }

  onWorkerBlocked(session) {
    if (!session) return;
    const found = this.resolveTeamForSession(session);
    if (!found) return;
    const { projectId, team, sid } = found;
    if (!team.supervisorId || sid === team.supervisorId) return;
    if (!team.autoDispatch) return;

    const member = this.ensureMemberRecord(team, session);
    if (member.humanTakeover) return;

    const dialogTitle = session.dialog?.question || session.dialog?.prompt || session.note || '等待终端交互确认';
    const sig = `${session.key}:${oneLine(dialogTitle, 80)}`;
    const prev = this.blockedNotified.get(session.key);
    if (prev && prev.sig === sig && Date.now() - prev.at < 30000) return;
    this.blockedNotified.set(session.key, { sig, at: Date.now() });

    const activeTask = (member.lastAssignedTaskId && team.tasks.find((t) => t.id === member.lastAssignedTaskId)) || null;
    if (activeTask && activeTask.status === 'in_progress') {
      activeTask.status = 'blocked';
      activeTask.updatedAt = Date.now();
    }

    const opts = Array.isArray(session.dialog?.options) && session.dialog.options.length
      ? ` 选项: ${session.dialog.options.slice(0, 4).map((o, i) => `${i + 1}.${o.label || o}`).join(' | ')}`
      : '';
    const text = `卡在交互确认框: ${oneLine(dialogTitle, 140)}${opts}`;

    this.pushFeed(team, {
      type: 'blocked',
      from: session.name,
      to: this.findLiveSessionByIdOrRef(team.supervisorId)?.name || team.supervisorId,
      taskId: activeTask?.id || '',
      text,
      sessionKey: session.key,
    });
    this.changed(projectId);

    this.enqueueSupervisorEvent(projectId, {
      kind: 'blocked',
      workerName: session.name,
      taskId: activeTask?.id || '',
      status: 'blocked',
      summary: `${text}。可运行 \`fmuxctl team inspect ${session.name} --screen\` 查看详情，必要时 \`fmuxctl keys\` 处理或 \`fmuxctl team ask-user\` 请人类拍板。`,
    });
  }

  recordSupervisorEvent(projectId, event) {
    const seq = (this.eventSeq.get(projectId) || 0) + 1;
    this.eventSeq.set(projectId, seq);
    const enriched = { seq, ...event, ts: Date.now() };
    let ring = this.recentEvents.get(projectId);
    if (!ring) {
      ring = [];
      this.recentEvents.set(projectId, ring);
    }
    ring.push(enriched);
    if (ring.length > 50) ring.splice(0, ring.length - 50);
    return enriched;
  }

  buildWaitSnapshot(projectId) {
    const team = this.data.teams[projectId];
    if (!team) return null;
    const members = this.buildMembersSnapshot(projectId);
    const openTasks = (team.tasks || [])
      .filter((t) => t.status !== 'done' && t.status !== 'cancelled')
      .map((t) => ({
        id: t.id,
        status: t.status,
        title: t.title,
        assignee: t.assigneeName || '',
        readyToDispatch: t.status === 'todo' && !this.getPendingDependencies(team, t).length && !this.findBlockingCouncil(team, t.id),
      }));
    const openCouncils = (team.councils || [])
      .filter((c) => c.status === 'open' || c.status === 'escalated')
      .map((c) => ({ id: c.id, status: c.status, phase: c.phase || 'general', round: c.round, maxRounds: c.maxRounds, waitingOn: c.waitingOn || '', topic: c.topic }));
    return {
      autoDispatch: team.autoDispatch !== false,
      activeProposition: team.activeProposition ? { id: team.activeProposition.id, stage: team.activeProposition.stage } : null,
      board: {
        openCount: openTasks.length,
        inProgressCount: openTasks.filter((t) => t.status === 'in_progress').length,
        reviewCount: openTasks.filter((t) => t.status === 'review').length,
        blockedCount: openTasks.filter((t) => t.status === 'blocked').length,
        readyIds: openTasks.filter((t) => t.readyToDispatch).map((t) => t.id),
        openTasks: openTasks.slice(0, 12),
      },
      members: members.map((m) => ({
        name: m.name,
        status: m.status,
        isSupervisor: m.isSupervisor,
        isReviewer: m.isReviewer,
        activeTaskId: m.activeTaskId || '',
        humanTakeover: m.humanTakeover,
      })),
      openCouncils,
      openEscalations: (team.escalations || []).filter((e) => !e.resolved).length,
      supervisorDrift: this.refreshSupervisorDriftState(projectId, team),
    };
  }

  getSupervisorObservations(projectId) {
    let obs = this.supervisorObservations.get(projectId);
    if (!obs) {
      obs = {
        inspectedWorkers: new Map(), // lowerName -> ts
        retiredWorkers: new Map(), // lowerName -> ts
        handledTasks: new Map(), // TASK_ID -> ts
        observedCouncils: new Map(), // councilId -> { ts, status, round }
        observedCouncilLsAt: 0,
      };
      this.supervisorObservations.set(projectId, obs);
    }
    return obs;
  }

  markSupervisorObserved(projectId, callerSession, action = {}) {
    if (!projectId || !callerSession || !action?.kind) return false;
    const team = this.data.teams[projectId];
    if (!team || !this.isCurrentProjectSupervisor(callerSession, team)) return false;
    return this._recordObservation(projectId, action);
  }

  _recordObservation(projectId, action = {}) {
    if (!projectId || !action?.kind) return false;
    const team = this.data.teams[projectId];
    if (!team) return false;
    const obs = this.getSupervisorObservations(projectId);
    const now = Number(action.ts) || Date.now();
    const kind = String(action.kind).trim();
    if (kind === 'inspect') {
      const lower = String(action.workerName || '').trim().toLowerCase();
      if (lower) obs.inspectedWorkers.set(lower, Math.max(obs.inspectedWorkers.get(lower) || 0, now));
    } else if (kind === 'retire') {
      const lower = String(action.workerName || '').trim().toLowerCase();
      if (lower) obs.retiredWorkers.set(lower, Math.max(obs.retiredWorkers.get(lower) || 0, now));
      for (const tidRaw of Array.isArray(action.taskIds) ? action.taskIds : []) {
        const tid = String(tidRaw || '').trim().toUpperCase();
        if (tid) obs.handledTasks.set(tid, Math.max(obs.handledTasks.get(tid) || 0, now));
      }
    } else if (kind === 'task_action') {
      const tid = String(action.taskId || '').trim().toUpperCase();
      if (tid) obs.handledTasks.set(tid, Math.max(obs.handledTasks.get(tid) || 0, now));
    } else if (kind === 'council_show') {
      const council = this.findCouncil(team, action.councilId);
      if (council) {
        const prev = obs.observedCouncils.get(council.id);
        obs.observedCouncils.set(council.id, {
          ts: Math.max(prev?.ts || 0, now),
          status: council.status,
          round: council.round,
        });
      }
    } else if (kind === 'council_ls') {
      obs.observedCouncilLsAt = Math.max(obs.observedCouncilLsAt || 0, now);
    } else if (kind === 'council_respond') {
      const cid = String(action.councilId || '').trim();
      if (cid) {
        const list = this.pendingNotices.get(projectId);
        if (list?.length) {
          const kept = list.filter((n) => !(n.councilId === cid && String(n.kind || '').toLowerCase() === 'council_revise' && (Number(n.ts) || 0) <= now));
          if (kept.length) this.pendingNotices.set(projectId, kept);
          else this.pendingNotices.delete(projectId);
        }
      }
    } else {
      return false;
    }
    this.pruneObservedSupervisorItems(projectId);
    return true;
  }

  pruneObservedSupervisorItems(projectId) {
    const obs = this.supervisorObservations.get(projectId);
    if (!obs) return { prunedEvents: 0, prunedNotices: 0 };
    const team = this.data.teams[projectId];
    let prunedEvents = 0;
    let prunedNotices = 0;

    const buf = this.wakeupBuffers.get(projectId);
    if (buf?.events?.length) {
      const kept = buf.events.filter((ev) => {
        if (!ev) return false;
        const lower = String(ev.workerName || '').trim().toLowerCase();
        const tid = String(ev.taskId || '').trim().toUpperCase();
        const kind = String(ev.kind || '').trim().toLowerCase();
        const evTs = Number(ev.ts) || 0;
        const inspectedAt = lower ? (obs.inspectedWorkers.get(lower) || 0) : 0;
        if (inspectedAt && evTs <= inspectedAt && (kind === 'report' || kind === 'turn_end' || kind === 'blocked')) {
          prunedEvents += 1;
          return false;
        }
        const retiredAt = lower ? (obs.retiredWorkers.get(lower) || 0) : 0;
        if (retiredAt && evTs <= retiredAt && (kind === 'report' || kind === 'turn_end' || kind === 'blocked' || kind === 'unblocked')) {
          prunedEvents += 1;
          return false;
        }
        const handledAt = tid ? (obs.handledTasks.get(tid) || 0) : 0;
        if (handledAt && evTs <= handledAt && (kind === 'report' || kind === 'turn_end')) {
          prunedEvents += 1;
          return false;
        }
        return true;
      });
      if (kept.length) {
        buf.events = kept;
      } else {
        if (buf.timer) clearTimeout(buf.timer);
        this.wakeupBuffers.delete(projectId);
      }
    }

    const notices = this.pendingNotices.get(projectId);
    if (notices?.length) {
      const kept = notices.filter((n) => {
        if (!n) return false;
        const cid = String(n.councilId || '').trim();
        const nKind = String(n.kind || '').trim().toLowerCase();
        const nTs = Number(n.ts) || 0;
        const rec = cid ? obs.observedCouncils.get(cid) : null;
        if (rec && nTs <= rec.ts) {
          if (nKind === 'council_approved' || nKind === 'council_accepted') {
            const recSt = String(rec.status || '').toLowerCase();
            if (!recSt || recSt === String(n.status || '').toLowerCase() || ['approved', 'accepted', 'rejected', 'cancelled'].includes(recSt)) {
              prunedNotices += 1;
              return false;
            }
          }
          if (nKind === 'council_revise') {
            if (n.round == null || rec.round == null || Number(n.round) <= Number(rec.round)) {
              prunedNotices += 1;
              return false;
            }
          }
        }
        // `council ls` truncates revise rationale, so it may ONLY prune closed approvals, NEVER unread revise!
        if (obs.observedCouncilLsAt && nTs <= obs.observedCouncilLsAt && (nKind === 'council_approved' || nKind === 'council_accepted')) {
          const c = cid && team ? this.findCouncil(team, cid) : null;
          if (c && ['approved', 'accepted', 'rejected', 'cancelled'].includes(String(c.status || '').toLowerCase())) {
            prunedNotices += 1;
            return false;
          }
        }
        return true;
      });
      if (kept.length) this.pendingNotices.set(projectId, kept);
      else this.pendingNotices.delete(projectId);
    }

    return { prunedEvents, prunedNotices };
  }

  scheduleIdleFlushRetry(projectId, team = this.data.teams[projectId]) {
    if (!team?.supervisorId) return;
    if (this.idleFlushTimers.has(projectId)) return;
    const baseDelay = Number.isFinite(Number(team.wakeupDebounceMs)) ? Math.max(0, Number(team.wakeupDebounceMs)) : this.defaultDebounceMs;
    const delayMs = Math.max(baseDelay, 15000);
    const timer = setTimeout(() => {
      this.idleFlushTimers.delete(projectId);
      this.flushSupervisorPendingOnIdle(projectId).catch((err) => log('warn', 'team.wakeup_idle_retry', { projectId, message: err.message }));
    }, delayMs);
    timer.unref?.();
    this.idleFlushTimers.set(projectId, timer);
  }

  async flushSupervisorPendingOnIdle(projectId) {
    if (this.flushingIdleProjects.has(projectId)) return { ok: false, skipped: true, busy: true };
    this.flushingIdleProjects.add(projectId);
    try {
      let noticesDelivered = 0;
      while (true) {
        this.pruneObservedSupervisorItems(projectId);
        const held = this.pendingNotices.get(projectId);
        if (!held?.length) break;

        const liveTeam = this.data.teams[projectId];
        if (!liveTeam || !liveTeam.supervisorId) return { ok: noticesDelivered > 0, skipped: noticesDelivered === 0, noticesDelivered };

        // Out-of-band priority: if an active verified current supervisor waiter is attached, hand off all remaining notices cleanly.
        const waiters = this.eventWaiters.get(projectId);
        const activeWaiters = waiters ? [...waiters].filter((w) => !w.signal?.aborted) : [];
        const supWaiters = activeWaiters.filter((w) => this.isActiveSupervisorWaiter(w, liveTeam));
        if (supWaiters.length > 0) {
          const sorted = [...held].sort((a, b) => (Number(a.ev?.seq) || 0) - (Number(b.ev?.seq) || 0));
          const project = this.projectStore?.get?.(projectId);
          const events = sorted.map((n) => n.ev).filter(Boolean);
          const lastSeq = events.at(-1)?.seq || this.eventSeq.get(projectId) || 0;
          const snapshot = this.buildWaitSnapshot(projectId);
          this.pendingNotices.delete(projectId);
          for (const w of activeWaiters) {
            w.cleanup();
            w.resolve({
              ok: true,
              projectId,
              projectName: project?.name || '',
              timeout: false,
              outOfBand: true,
              lastSeq,
              events,
              snapshot,
            });
          }
          noticesDelivered += sorted.length;
          break;
        }

        const liveSup = this.findLiveSessionByIdOrRef(liveTeam.supervisorId, { allowFuzzy: false });
        if (!liveSup || liveSup.status === 'working' || this.handoffGuard?.(liveSup)) {
          this.scheduleIdleFlushRetry(projectId, liveTeam);
          break;
        }

        // Pop ONLY the lowest-seq item so remaining notices stay in pendingNotices
        // for live pruning (markSupervisorObserved) or waiter handoff during await this.deliver().
        const sorted = [...held].sort((a, b) => (Number(a.ev?.seq) || 0) - (Number(b.ev?.seq) || 0));
        const nextItem = sorted.shift();
        if (sorted.length) this.pendingNotices.set(projectId, sorted);
        else this.pendingNotices.delete(projectId);

        const driftAdvice = this.consumeSupervisorDriftAdvice(projectId);
        const withAdvice = driftAdvice ? `${nextItem.fallbackText}\n${driftAdvice}` : nextItem.fallbackText;
        const taggedText = (nextItem.dispatchId && !String(withAdvice).includes(`[DISPATCH_ID: ${nextItem.dispatchId}]`))
          ? `[DISPATCH_ID: ${nextItem.dispatchId}]\n${withAdvice}`
          : withAdvice;

        let deliveredOk = false;
        try {
          const res = await this.deliver(liveSup, taggedText);
          deliveredOk = !(res === false || (res && typeof res === 'object' && res.ok === false));
        } catch {
          deliveredOk = false;
        }
        if (!deliveredOk) {
          const cur = this.pendingNotices.get(projectId) || [];
          this.pendingNotices.set(projectId, [nextItem, ...cur]);
          this.scheduleIdleFlushRetry(projectId, this.data.teams[projectId] || liveTeam);
          break;
        }
        noticesDelivered += 1;
      }

      let wakeRes = null;
      this.pruneObservedSupervisorItems(projectId);
      const finalTeam = this.data.teams[projectId];
      if (finalTeam?.autoDispatch && finalTeam.supervisorId) {
        const finalSup = this.findLiveSessionByIdOrRef(finalTeam.supervisorId, { allowFuzzy: false });
        if (finalSup && finalSup.status !== 'working' && !this.handoffGuard?.(finalSup)) {
          const buf = this.wakeupBuffers.get(projectId);
          if (buf?.events?.length) {
            wakeRes = await this.flushSupervisorWakeup(projectId);
          }
        }
      }
      return { ok: true, noticesDelivered, wakeup: wakeRes };
    } finally {
      this.flushingIdleProjects.delete(projectId);
    }
  }

  async deliverSupervisorNotice(projectId, supLive, { kind, workerName = '', taskId = '', status = '', summary = '', councilId = '', phase = '', dispatchId = '', fallbackText = '', round } = {}) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId] || null;
    const isTargetSupervisor = !supLive || this.isCurrentProjectSupervisor(supLive, team);
    const ev = this.recordSupervisorEvent(projectId, { kind, workerName, taskId, status, summary, councilId, phase, dispatchId });
    // During interactive handoff, buffer Supervisor notices instead of polluting old Leader draft/Q&A or dropping events.
    if (isTargetSupervisor && (this.isProjectHandingOff(projectId) || (supLive && this.handoffGuard?.(supLive)))) {
      this.deferHandoffEvent(projectId, { ...ev, fallbackText: fallbackText ? String(fallbackText).slice(0, 600) : '' });
      return { ok: true, deferredForHandoff: true };
    }
    if (isTargetSupervisor) {
      const waiters = this.eventWaiters.get(projectId);
      const active = waiters ? [...waiters].filter((w) => !w.signal?.aborted) : [];
      if (active.length > 0 && project) {
        const snapshot = this.buildWaitSnapshot(project.id);
        let supervisorNotified = false;
        for (const w of active) {
          if (this.isActiveSupervisorWaiter(w, team)) supervisorNotified = true;
          w.cleanup();
          w.resolve({
            ok: true,
            projectId: project.id,
            projectName: project.name,
            timeout: false,
            outOfBand: true,
            lastSeq: ev.seq,
            events: [ev],
            snapshot,
          });
        }
        if (supervisorNotified) return { ok: true, outOfBand: true };
      }
    }
    const isImmediateHumanNotice = kind === 'council_human_approved'
      || kind === 'council_human_rejected'
      || kind === 'autorun_started'
      || kind === 'autorun_updated'
      || kind === 'autorun_resumed';
    if (isTargetSupervisor && supLive && supLive.status === 'working' && fallbackText && !isImmediateHumanNotice) {
      const council = councilId && team ? this.findCouncil(team, councilId) : null;
      const evRound = round ?? (council ? council.round : undefined);
      let list = this.pendingNotices.get(projectId);
      if (!list) {
        list = [];
        this.pendingNotices.set(projectId, list);
      }
      if (councilId && kind) {
        const idx = list.findIndex((n) => n.councilId === councilId && n.kind === kind);
        if (idx >= 0) list.splice(idx, 1);
      }
      list.push({
        ev,
        fallbackText,
        dispatchId,
        councilId,
        kind,
        status: status || council?.status || '',
        round: evRound,
        ts: ev.ts || Date.now(),
      });
      this.scheduleIdleFlushRetry(projectId, team);
      return { ok: true, heldWhileWorking: true, seq: ev.seq };
    }
    if (supLive && fallbackText) {
      const driftAdvice = isTargetSupervisor ? this.consumeSupervisorDriftAdvice(projectId) : '';
      const withAdvice = driftAdvice ? `${fallbackText}\n${driftAdvice}` : fallbackText;
      const taggedText = (dispatchId && !String(withAdvice).includes(`[DISPATCH_ID: ${dispatchId}]`))
        ? `[DISPATCH_ID: ${dispatchId}]\n${withAdvice}`
        : withAdvice;
      return this.deliver(supLive, taggedText);
    }
    return { ok: false };
  }

  enqueueSupervisorEvent(projectId, event) {
    const team = this.data.teams[projectId];
    if (!team || !team.autoDispatch || !team.supervisorId) return;
    const enriched = this.recordSupervisorEvent(projectId, event);
    if (this.isProjectHandingOff(projectId)) {
      this.deferHandoffEvent(projectId, enriched);
      return;
    }
    let buf = this.wakeupBuffers.get(projectId);
    if (!buf) {
      buf = { batchId: uid('wb'), attempts: 0, events: [], timer: null };
      this.wakeupBuffers.set(projectId, buf);
    }
    if (!buf.batchId) buf.batchId = uid('wb');
    buf.events.push(enriched);
    if (buf.timer) clearTimeout(buf.timer);

    const hasActiveWaiter = Boolean(this.eventWaiters.get(projectId)?.size);
    const baseDelay = Number.isFinite(Number(team.wakeupDebounceMs)) ? Math.max(0, Number(team.wakeupDebounceMs)) : this.defaultDebounceMs;
    const sup = this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false });
    // Keep full coalesce window (e.g. 3000ms) even with an active waiter so parallel worker completions batch into 1 XHIGH turn!
    // If Lead is currently mid-turn (`working`) without a waiter, hold briefly so Lead can re-arm `team.wait` instead of getting spammed in tmux!
    let delay = baseDelay;
    if (!hasActiveWaiter && sup && sup.status === 'working') {
      const recentWait = (Date.now() - (this.lastWaitAt.get(projectId) || 0)) < 120_000;
      delay = recentWait ? Math.max(baseDelay, 30000) : Math.max(baseDelay, 8000);
    }
    buf.timer = setTimeout(() => {
      this.flushSupervisorWakeup(projectId).catch((err) => log('warn', 'team.wakeup', { projectId, message: err.message }));
    }, delay);
    buf.timer.unref?.();
  }

  // Out-of-band reactive event subscription (`fmuxctl team wait`):
  // Allows an agent (e.g. agy background run_command) to sleep and wake up natively when team events arrive,
  // with ZERO tmux keystroke injection and ZERO noise in the human chat transcript.
  waitSupervisorEvents(projectId, { timeoutMs = 1800000, since = 0, sessionRef = '', callerSession, signal = null } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const lastSeq = this.eventSeq.get(project.id) || 0;
    // Only a verified supervisor session of this project may consume unread events/notices or update lastWaitAt.
    const hasExplicitCallerSession = callerSession !== undefined;
    const resolvedCaller = hasExplicitCallerSession
      ? callerSession
      : (sessionRef ? this.findLiveSessionByIdOrRef(sessionRef, { allowFuzzy: false }) : null);
    const isVerifiedSupervisor = Boolean(resolvedCaller && this.isCurrentProjectSupervisor(resolvedCaller, team));
    const isObserverOnly = !isVerifiedSupervisor;
    if (isVerifiedSupervisor) {
      this.lastWaitAt.set(project.id, Date.now());
    }
    if (team.autoDispatch === false) {
      let minUnreadSeq = Infinity;
      const heldList = this.pendingNotices.get(project.id);
      if (heldList?.length) {
        for (const n of heldList) {
          const s = Number(n?.ev?.seq);
          if (Number.isFinite(s) && s > 0 && s < minUnreadSeq) minUnreadSeq = s;
        }
      }
      const existingBuf = this.wakeupBuffers.get(project.id);
      if (existingBuf?.events?.length) {
        for (const ev of existingBuf.events) {
          const s = Number(ev?.seq);
          if (Number.isFinite(s) && s > 0 && s < minUnreadSeq) minUnreadSeq = s;
        }
      }
      const pausedLastSeq = Number.isFinite(minUnreadSeq)
        ? Math.min(lastSeq, minUnreadSeq - 1)
        : lastSeq;
      return Promise.resolve({
        ok: true,
        projectId: project.id,
        projectName: project.name,
        paused: true,
        timeout: false,
        outOfBand: true,
        lastSeq: pausedLastSeq,
        events: [],
        snapshot: this.buildWaitSnapshot(project.id),
      });
    }
    // P1 #29: Merge buffered events and recent history (seq > sinceNum), deduplicate by seq, sort ascending,
    // and advance lastSeq ONLY to the last continuously delivered event (never jump over direct-delivered events!).
    const sinceNum = Number(since) || 0;
    if (isVerifiedSupervisor && sinceNum > 0) {
      const heldList = this.pendingNotices.get(project.id);
      if (heldList?.length) {
        const kept = heldList.filter((n) => {
          const s = Number(n.ev?.seq);
          return !Number.isFinite(s) || s > sinceNum;
        });
        if (kept.length) this.pendingNotices.set(project.id, kept);
        else this.pendingNotices.delete(project.id);
      }
    }
    const existing = this.wakeupBuffers.get(project.id);
    const bufferedEvents = existing?.events?.length ? [...existing.events] : [];
    const heldNotices = isVerifiedSupervisor ? (this.pendingNotices.get(project.id) || []) : [];
    const noticeEvents = heldNotices.map((n) => n.ev).filter(Boolean);
    const missedEvents = sinceNum > 0
      ? (this.recentEvents.get(project.id) || []).filter((e) => e && Number(e.seq) > sinceNum)
      : [];
    if (bufferedEvents.length || noticeEvents.length || missedEvents.length) {
      const bySeq = new Map();
      const unsequenced = [];
      for (const ev of [...missedEvents, ...noticeEvents, ...bufferedEvents]) {
        if (!ev) continue;
        const s = Number(ev.seq);
        if (Number.isFinite(s) && s > 0) {
          if (sinceNum <= 0 || s > sinceNum) {
            if (!bySeq.has(s)) bySeq.set(s, ev);
          }
        } else {
          unsequenced.push(ev);
        }
      }
      const merged = [...[...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, ev]) => ev), ...unsequenced];
      if (merged.length) {
        if (isVerifiedSupervisor) {
          if (existing) {
            clearTimeout(existing.timer);
            this.wakeupBuffers.delete(project.id);
          }
          if (heldNotices.length) {
            this.pendingNotices.delete(project.id);
          }
        }
        let contiguousSeq = sinceNum;
        for (const ev of merged) {
          const s = Number(ev.seq);
          if (!Number.isFinite(s) || s <= 0) continue;
          if (sinceNum > 0) {
            if (s === contiguousSeq + 1) contiguousSeq = s;
            else if (s > contiguousSeq + 1) break;
          } else {
            contiguousSeq = Math.max(contiguousSeq, s);
          }
        }
        const outSeq = sinceNum > 0 ? contiguousSeq : (merged.at(-1)?.seq || lastSeq);
        return Promise.resolve({
          ok: true,
          projectId: project.id,
          projectName: project.name,
          timeout: false,
          outOfBand: true,
          ...(missedEvents.length && !bufferedEvents.length ? { replayed: true } : {}),
          lastSeq: outSeq,
          events: merged,
          snapshot: this.buildWaitSnapshot(project.id),
        });
      }
    }
    const capMs = Math.max(500, Math.min(3600000, Number(timeoutMs) || 1800000));
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ ok: true, aborted: true, lastSeq, events: [] });
        return;
      }
      let set = this.eventWaiters.get(project.id);
      if (!set) {
        set = new Set();
        this.eventWaiters.set(project.id, set);
      }
      const onAbort = () => {
        entry.cleanup();
        resolve({ ok: true, aborted: true, lastSeq: this.eventSeq.get(project.id) || 0, events: [] });
      };
      const timer = setTimeout(() => {
        entry.cleanup();
        resolve({
          ok: true,
          projectId: project.id,
          projectName: project.name,
          timeout: true,
          outOfBand: true,
          lastSeq: sinceNum > 0 ? sinceNum : (this.eventSeq.get(project.id) || 0),
          events: [],
          snapshot: this.buildWaitSnapshot(project.id),
        });
      }, capMs);
      timer.unref?.();
      const entry = {
        resolve,
        timer,
        signal,
        observerOnly: isObserverOnly,
        callerSession: isVerifiedSupervisor ? resolvedCaller : null,
        callerSid: isVerifiedSupervisor ? sessionProjectIdentity(resolvedCaller) : '',
        cleanup: () => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener?.('abort', onAbort);
          set.delete(entry);
          if (!set.size) this.eventWaiters.delete(project.id);
        },
      };
      if (signal) signal.addEventListener?.('abort', onAbort, { once: true });
      set.add(entry);
    });
  }

  async flushSupervisorWakeup(projectId, opts = {}) {
    const buf = this.wakeupBuffers.get(projectId);
    if (!buf) return { ok: false, skipped: true };
    clearTimeout(buf.timer);
    buf.timer = null;
    if (!buf.batchId) buf.batchId = uid('wb');
    const batchId = buf.batchId;
    const events = [...buf.events];
    if (!events.length) {
      this.wakeupBuffers.delete(projectId);
      return { ok: true, count: 0 };
    }

    const team = this.data.teams[projectId];
    const project = this.projectStore?.get?.(projectId);
    if (!team || !project || !team.autoDispatch || !team.supervisorId) return { ok: false, skipped: true };

    const scheduleRetry = (reason) => {
      const curBuf = this.wakeupBuffers.get(projectId);
      if (!curBuf) return;
      curBuf.attempts = (curBuf.attempts || 0) + 1;
      const delayMs = Math.min(60000, 1000 * (2 ** Math.min(curBuf.attempts, 6)));
      if (curBuf.timer) clearTimeout(curBuf.timer);
      curBuf.timer = setTimeout(() => {
        this.flushSupervisorWakeup(projectId).catch((err) => log('warn', 'team.wakeup_retry', { projectId, batchId, message: err?.message || String(err) }));
      }, delayMs);
      curBuf.timer.unref?.();
      log('warn', 'team.wakeup_retry_scheduled', { projectId, batchId, attempt: curBuf.attempts, delayMs, reason });
    };

    // Prefer silent out-of-band delivery if Supervisor has an active `fmuxctl team wait` subscriber!
    // P1 #30: Observer-only waiters do NOT confirm Supervisor receipt and MUST NOT clear the batch!
    const waiters = this.eventWaiters.get(projectId);
    const activeWaiters = waiters ? [...waiters].filter((w) => !w.signal?.aborted) : [];
    if (activeWaiters.length > 0) {
      const snapshot = this.buildWaitSnapshot(project.id);
      const lastSeq = events.at(-1)?.seq || this.eventSeq.get(project.id) || 0;
      let supervisorNotified = false;
      for (const w of activeWaiters) {
        if (this.isActiveSupervisorWaiter(w, team)) supervisorNotified = true;
        w.cleanup();
        w.resolve({
          ok: true,
          projectId: project.id,
          projectName: project.name,
          timeout: false,
          outOfBand: true,
          batchId,
          lastSeq,
          events,
          snapshot,
        });
      }
      if (supervisorNotified) {
        this.wakeupBuffers.delete(projectId);
        return { ok: true, batchId, via: 'waiter', count: events.length };
      }
    }

    const sup = this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false });
    if (!sup) {
      log('warn', 'team.wakeup_offline', { projectId, batchId, supervisorId: team.supervisorId });
      scheduleRetry('supervisor_offline');
      return { ok: false, batchId, reason: 'supervisor_offline' };
    }

    if (sup.status === 'working' && !opts.forceWhileWorking) {
      const curBuf = this.wakeupBuffers.get(projectId);
      if (curBuf) {
        const baseDelay = Number.isFinite(Number(team.wakeupDebounceMs)) ? Math.max(0, Number(team.wakeupDebounceMs)) : this.defaultDebounceMs;
        const recheckMs = Math.max(baseDelay, 15000);
        if (curBuf.timer) clearTimeout(curBuf.timer);
        curBuf.timer = setTimeout(() => {
          this.flushSupervisorWakeup(projectId).catch((err) => log('warn', 'team.wakeup_recheck', { projectId, message: err.message }));
        }, recheckMs);
        curBuf.timer.unref?.();
      }
      return { ok: true, heldWhileWorking: true, count: events.length };
    }

    const lines = [
      `[TEAM EVENT | Project: ${project.name} | Batch: ${batchId} | ${events.length} 条新动态]`,
    ];
    for (const ev of events) {
      const tag = ev.kind === 'blocked'
        ? '⚠️ BLOCKED'
        : ev.kind === 'worker_pending'
          ? '⏳ PENDING'
          : ev.kind === 'report'
            ? `📣 REPORT(${String(ev.status || 'done').toUpperCase()})`
            : ev.kind === 'handback'
              ? '🤝 HANDBACK'
              : ev.kind === 'unblocked'
                ? '🔓 UNBLOCKED'
                : String(ev.kind || '').startsWith('stall_')
                  ? '⏱️ WATCHDOG'
                  : '✅ TURN_END';
      const artPart = Array.isArray(ev.artifacts) && ev.artifacts.length ? ` | Artifacts: ${ev.artifacts.join(', ')}` : '';
      const eviPart = ev.evidence ? ` | Evidence: ${oneLine(ev.evidence, 220)}` : '';
      const dispPart = ev.dispatchId ? ` [DISPATCH_ID: ${ev.dispatchId}]` : '';
      lines.push(`- ${tag}${dispPart} @${ev.workerName}${ev.taskId ? ` [${ev.taskId}]` : ''}: ${cleanText(`${ev.summary}${artPart}${eviPart}`, 560)}`);
    }
    const driftAdvice = this.consumeSupervisorDriftAdvice(projectId);
    if (driftAdvice) lines.push(driftAdvice);
    let delivered = false;
    try {
      const res = await this.deliver(sup, lines.join('\n'));
      delivered = !(res === false || (res && typeof res === 'object' && res.ok === false));
    } catch (err) {
      log('warn', 'team.wakeup_deliver_error', { projectId, batchId, message: err?.message || String(err) });
      scheduleRetry('deliver_error');
      return { ok: false, batchId, reason: 'deliver_error' };
    }
    if (!delivered) {
      scheduleRetry('deliver_failed');
      return { ok: false, batchId, reason: 'deliver_failed' };
    }
    // Remove only the delivered events; keep any new events appended while delivery was in-flight.
    const curBuf = this.wakeupBuffers.get(projectId);
    if (curBuf) {
      const sentSet = new Set(events);
      const sentSeqs = new Set(events.map((e) => e?.seq).filter((s) => s !== undefined && s !== null));
      curBuf.events = curBuf.events.filter((e) => !sentSet.has(e) && !(e?.seq !== undefined && e?.seq !== null && sentSeqs.has(e.seq)));
      if (!curBuf.events.length) {
        if (curBuf.timer) clearTimeout(curBuf.timer);
        this.wakeupBuffers.delete(projectId);
      } else {
        curBuf.batchId = uid('wb');
        curBuf.attempts = 0;
      }
    }
    return { ok: true, batchId, via: 'deliver', count: events.length };
  }

  // ---- Snapshots for WebMUX & CLI ----

  buildMembersSnapshot(projectId, liveOverride = null) {
    const team = this.data.teams[projectId];
    const liveAll = Array.isArray(liveOverride) ? liveOverride : this.liveSessions();
    const byId = new Map();

    // First include all live sessions belonging to this Project
    for (const s of liveAll) {
      const proj = this.projectStore?.resolveForSession?.(s);
      const sid = sessionProjectIdentity(s);
      if (proj?.projectId && proj.projectId !== projectId) continue;
      if (!proj?.projectId && this.isSessionExplicitlyDetached(sid)) continue;
      const inTeam = Boolean(team && (team.supervisorId === sid || team.members?.[sid]));
      if (proj?.projectId !== projectId && !inTeam) continue;
      if (team) {
        this.syncSupervisorIdIfDrifted(projectId, team, s, sid);
        this.syncMemberIdentityIfDrifted(team, s, { projectId });
      }
      const meta = team?.members?.[sid] || {};
      const liveConvId = extractSessionConversationId(s);
      if (team?.members?.[sid]) {
        let metaChanged = false;
        if (liveConvId && team.members[sid].conversationId !== liveConvId) {
          team.members[sid].conversationId = liveConvId;
          metaChanged = true;
        }
        if (s.kind && team.members[sid].agent !== s.kind) {
          team.members[sid].agent = s.kind;
          metaChanged = true;
        }
        if (s.cwd && team.members[sid].cwd !== s.cwd) {
          team.members[sid].cwd = s.cwd;
          metaChanged = true;
        }
        if (team.members[sid].retired) {
          team.members[sid].retired = false;
          metaChanged = true;
        }
        if (metaChanged) this.save();
      }
      const spawnedBy = meta.spawnedBy === 'supervisor' ? 'supervisor' : 'user';
      const activeTask = team
        ? (team.tasks.find((t) => t.id === meta.lastAssignedTaskId && t.status !== 'done' && t.status !== 'cancelled')
          || team.tasks.find((t) => t.assigneeId === sid && t.status !== 'done' && t.status !== 'cancelled')
          || null)
        : null;
      const isSup = Boolean(team && team.supervisorId === sid);
      const discussing = this.findActiveCouncilForSession(team, sid);
      const escalatedCouncil = this.findEscalatedCouncilForSession(team, sid);
      const pendingEscalation = this.findPendingEscalationForSession(team, sid, s.name, activeTask?.id || '');
      const memberBadge = {
        projectId,
        isSupervisor: isSup,
        isReviewer: Boolean(!isSup && meta.isReviewer),
        spawnedBy,
        discussing,
        escalatedCouncil,
        pendingEscalation,
        humanTakeover: Boolean(!isSup && meta.humanTakeover),
        supervisorKey: team?.supervisorId || '',
        activeTaskId: activeTask?.id || '',
        activeTaskStatus: activeTask?.status || '',
      };
      const attention = detectSessionAttention({
        session: s,
        dialog: s.dialog || null,
        teamBadge: memberBadge,
        lastText: s.lastText || '',
      });
      byId.set(sid, {
        id: sid,
        key: s.key,
        name: s.name,
        kind: s.kind,
        status: s.status,
        cwd: s.cwd,
        online: true,
        isSupervisor: isSup,
        isReviewer: Boolean(meta.isReviewer),
        discussing,
        attention,
        role: isSup ? 'Supervisor' : (meta.role || ''),
        spawnedBy,
        ephemeral: Boolean(spawnedBy === 'supervisor' && !isSup),
        conversationId: liveConvId || meta.conversationId || '',
        humanTakeover: Boolean(meta.humanTakeover),
        humanTakeoverAt: meta.humanTakeoverAt || 0,
        worktree: meta.worktree || '',
        activeTaskId: activeTask?.id || '',
        activeTaskTitle: activeTask?.title || '',
        activeTaskStatus: activeTask?.status || '',
        runningTasks: runningTasks(s).length || Number(s.runningTasks) || 0,
        lastText: cleanText(s.lastText || s.note || '', 180),
      });
    }

    // Keep supervisor first, then alphabetical workers
    return [...byId.values()].sort((a, b) => {
      if (a.isSupervisor !== b.isSupervisor) return a.isSupervisor ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  buildRetiredMembersSnapshot(projectId) {
    const team = this.data.teams[projectId];
    if (!team) return [];
    const liveIds = new Set(this.liveSessions().map((s) => sessionProjectIdentity(s)));
    const out = [];
    for (const m of Object.values(team.members || {})) {
      if (!m || !m.retired || m.spawnedBy !== 'supervisor') continue;
      if (liveIds.has(m.id)) continue;
      out.push({
        id: m.id,
        name: m.name,
        role: m.role || 'Worker',
        agent: m.agent || '',
        cwd: m.cwd || '',
        worktree: m.worktree || '',
        conversationId: m.conversationId || '',
        resumable: Boolean(m.conversationId && RESUMABLE_AGENTS.has(String(m.agent || '').toLowerCase())),
        retiredAt: m.retiredAt || 0,
        retireReason: m.retireReason || '',
        lastSummary: m.lastSummary || '',
      });
    }
    return out.sort((a, b) => (b.retiredAt || 0) - (a.retiredAt || 0));
  }

  buildDeliveryGraph(projectId, { team, members = [], retiredMembers = [], taskById: sharedTaskById = null } = {}) {
    const tasks = Array.isArray(team?.tasks) ? team.tasks : [];
    const nodeMap = new Map();
    const nameToId = new Map();

    const registerNode = (node) => {
      if (!node?.id) return;
      if (!nodeMap.has(node.id)) {
        nodeMap.set(node.id, {
          id: node.id,
          key: node.key || '',
          name: node.name || node.id,
          kind: node.kind || '',
          role: node.role || '',
          status: node.status || 'idle',
          online: Boolean(node.online),
          retired: Boolean(node.retired),
          resumable: Boolean(node.resumable),
          virtual: Boolean(node.virtual),
          isSupervisor: Boolean(node.isSupervisor),
          isReviewer: Boolean(node.isReviewer),
          discussing: node.discussing || null,
          attention: node.attention || null,
          ephemeral: Boolean(node.ephemeral),
          humanTakeover: Boolean(node.humanTakeover),
          openTasks: [],
          doneCount: 0,
          openCount: 0,
          blockedCount: 0,
          inCount: 0,
          outCount: 0,
        });
      }
      const lower = String(node.name || '').trim().toLowerCase();
      if (lower && !nameToId.has(lower)) nameToId.set(lower, node.id);
    };

    for (const m of members) registerNode({ ...m, online: true, retired: false, virtual: false });
    for (const r of retiredMembers) {
      registerNode({
        id: r.id,
        key: '',
        name: r.name,
        kind: r.agent || '',
        role: r.role || 'Worker',
        status: 'retired',
        online: false,
        retired: true,
        resumable: Boolean(r.resumable),
        isSupervisor: false,
        ephemeral: true,
      });
    }

    const supervisorId = team?.supervisorId || '';
    if (supervisorId && !nodeMap.has(supervisorId)) {
      const supMeta = team?.members?.[supervisorId];
      registerNode({
        id: supervisorId,
        key: '',
        name: supMeta?.name || supervisorId,
        kind: supMeta?.agent || '',
        role: 'Supervisor',
        status: 'offline',
        online: false,
        isSupervisor: true,
      });
    }

    const resolveEndpointId = (idHint, nameHint, { createNamed = true } = {}) => {
      const id = String(idHint || '').trim();
      if (id === '__user__') {
        registerNode({ id: '__user__', name: 'USER / 人类验收', role: 'Owner', status: 'idle', online: true, virtual: true });
        return '__user__';
      }
      if (id && nodeMap.has(id)) return id;
      const rawName = String(nameHint || '').trim();
      const lower = rawName.toLowerCase();
      if (lower && nameToId.has(lower)) return nameToId.get(lower);
      if (id && team?.members?.[id]) {
        const meta = team.members[id];
        registerNode({
          id,
          name: meta.name || rawName || id,
          kind: meta.agent || '',
          role: meta.role || 'Worker',
          status: meta.retired ? 'retired' : 'offline',
          online: false,
          retired: Boolean(meta.retired),
          ephemeral: meta.spawnedBy === 'supervisor',
          isSupervisor: id === supervisorId,
        });
        return id;
      }
      if (rawName && createNamed) {
        if (lower === 'user' || lower === 'human' || rawName === '人类') {
          registerNode({ id: '__user__', name: 'USER / 人类验收', role: 'Owner', status: 'idle', online: true, virtual: true });
          return '__user__';
        }
        const vid = `named:${lower}`;
        registerNode({ id: vid, name: rawName, role: 'Session', status: 'offline', online: false, virtual: true });
        return vid;
      }
      return '';
    };

    const isTaskOpen = (t) => t && t.status !== 'done' && t.status !== 'cancelled';
    const taskById = sharedTaskById instanceof Map ? sharedTaskById : this._buildTaskIndex(team);
    const downstreamByDep = new Map();
    for (const t of tasks) {
      if (t.status === 'cancelled') continue;
      for (const dep of t.dependsOn || []) {
        const key = String(dep || '').toUpperCase();
        if (!key) continue;
        if (!downstreamByDep.has(key)) downstreamByDep.set(key, []);
        downstreamByDep.get(key).push(t);
      }
    }

    const edges = [];
    const taskDeliveries = new Map();
    const taskDeps = new Map();

    for (const t of tasks) {
      const depList = (t.dependsOn || []).map((depId) => {
        const dep = taskById.get(String(depId || '').toUpperCase());
        return dep
          ? { id: dep.id, status: dep.status, assigneeName: dep.assigneeName || '', title: cleanText(dep.title, 60) }
          : { id: String(depId || '').toUpperCase(), status: 'unknown', assigneeName: '', title: '' };
      });
      taskDeps.set(t.id, depList);
      if (t.status === 'cancelled') continue;

      let fromId = resolveEndpointId(t.assigneeId, t.assigneeName, { createNamed: true });
      if (!fromId && isTaskOpen(t)) {
        registerNode({ id: '__unassigned__', name: '待认领 / UNASSIGNED', role: 'Queue', status: 'idle', online: false, virtual: true });
        fromId = '__unassigned__';
      }
      const fromNode = fromId ? nodeMap.get(fromId) : null;
      if (fromNode) {
        if (isTaskOpen(t)) {
          fromNode.openCount += 1;
          if (t.status === 'blocked') fromNode.blockedCount += 1;
          fromNode.openTasks.push({ id: t.id, status: t.status, title: cleanText(t.title, 64), deliverable: cleanText(t.deliverable || t.title, 48) });
        } else if (t.status === 'done') {
          fromNode.doneCount += 1;
        }
      }
      if (!fromId) continue;

      const targets = [];
      const seenTargets = new Set();
      const pushTarget = (toId, reason, downstreamTask = null) => {
        if (!toId || toId === fromId) return;
        const sig = `${toId}:${downstreamTask?.id || ''}:${reason}`;
        if (seenTargets.has(sig)) return;
        seenTargets.add(sig);
        targets.push({ toId, reason, downstreamTask });
      };

      // 1) Explicit deliverTo target
      if (t.deliverToId || t.deliverTo) {
        const explicitTo = resolveEndpointId(t.deliverToId, t.deliverTo, { createNamed: true });
        pushTarget(explicitTo, 'explicit', null);
      }

      // 2) Cross-session downstream dependency handoff (this task feeds another session's task)
      const consumers = downstreamByDep.get(String(t.id || '').toUpperCase()) || [];
      for (const dt of consumers) {
        const downId = resolveEndpointId(dt.assigneeId, dt.assigneeName, { createNamed: true });
        if (downId && downId !== fromId) {
          pushTarget(downId, 'handoff', dt);
        }
      }

      // 3) Default terminal deliverable return to Supervisor (or User when no supervisor)
      if (!targets.length) {
        if (supervisorId && fromId !== supervisorId) {
          pushTarget(supervisorId, 'report', null);
        } else if (!supervisorId && fromId !== '__unassigned__') {
          const userId = resolveEndpointId('__user__', 'USER');
          pushTarget(userId, 'report', null);
        }
      }

      const targetMeta = [];
      for (const { toId, reason, downstreamTask } of targets) {
        const toNode = nodeMap.get(toId);
        if (!toNode) continue;
        let state = 'pending';
        if (t.status === 'blocked') state = 'blocked';
        else if (t.status === 'in_progress' || t.status === 'review') state = 'active';
        else if (t.status === 'todo') state = 'pending';
        else if (t.status === 'done') {
          state = (downstreamTask && isTaskOpen(downstreamTask)) ? 'delivered' : 'done';
        }
        const open = state !== 'done';
        edges.push({
          id: `${fromId}->${toId}:${t.id}${downstreamTask ? `->${downstreamTask.id}` : ''}`,
          from: fromId,
          fromName: fromNode?.name || t.assigneeName || fromId,
          to: toId,
          toName: toNode.name,
          taskId: t.id,
          taskStatus: t.status,
          downstreamTaskId: downstreamTask?.id || '',
          downstreamTitle: downstreamTask ? cleanText(downstreamTask.title, 72) : '',
          reason,
          state,
          open,
          label: cleanText(t.deliverable || t.title, 44),
          title: t.title,
          summary: cleanText(t.summary || '', 160),
        });
        targetMeta.push({
          id: toId,
          name: toNode.name,
          isSupervisor: Boolean(toNode.isSupervisor),
          reason,
          downstreamTaskId: downstreamTask?.id || '',
          state,
        });
      }
      taskDeliveries.set(t.id, targetMeta);
    }

    // Surface active/escalated Dual-Leader Council links on the live delivery graph (including no-supervisor and dual-reviewer councils)
    for (const c of team?.councils || []) {
      if (c.status !== 'open' && c.status !== 'escalated') continue;
      const leadId = c.leadId || supervisorId;
      if (!leadId) continue;
      if (!nodeMap.has(leadId)) {
        const leadMeta = team?.members?.[leadId];
        registerNode({
          id: leadId,
          key: '',
          name: c.leadName || leadMeta?.name || leadId,
          kind: leadMeta?.agent || '',
          role: leadId === supervisorId ? 'Supervisor' : (leadMeta?.role || 'Lead'),
          status: 'offline',
          online: false,
          isSupervisor: leadId === supervisorId,
        });
      }
      for (const r of this.councilReviewerList(c)) {
        if (!r?.id) continue;
        const revNode = nodeMap.get(r.id);
        const revRole = `Reviewer · ${r.model || c.reviewerModel || DEFAULT_REVIEWER_MODEL}`;
        if (revNode) {
          revNode.isReviewer = true;
          revNode.role = revRole;
          revNode.councilId = c.id;
          revNode.councilRound = c.round;
          revNode.councilMaxRounds = c.maxRounds;
        } else {
          registerNode({
            id: r.id,
            key: r.key || '',
            name: r.name || `Reviewer ${c.id}`,
            kind: r.agent || 'agy',
            role: revRole,
            status: c.status === 'escalated' ? 'blocked' : 'idle',
            online: false,
            isReviewer: true,
          });
        }
        const fromId = c.waitingOn === 'lead' ? r.id : leadId;
        const toId = c.waitingOn === 'lead' ? leadId : r.id;
        const fn = nodeMap.get(fromId);
        const tn = nodeMap.get(toId);
        if (fn && tn) {
          edges.push({
            id: `council:${c.id}:${fromId}->${toId}`,
            from: fromId,
            fromName: fn.name,
            to: toId,
            toName: tn.name,
            taskId: c.id,
            taskStatus: c.status === 'escalated' ? 'blocked' : 'in_progress',
            downstreamTaskId: c.taskIds?.[0] || '',
            downstreamTitle: '',
            reason: 'council',
            state: c.status === 'escalated' ? 'blocked' : 'active',
            open: true,
            label: `商议 R${c.round}/${c.maxRounds} · ${cleanText(c.topic, 30)}`,
            title: `[双 Leader 商议 ${c.id} · R${c.round}/${c.maxRounds}] ${c.topic}`,
            summary: cleanText(c.turns?.at(-1)?.content || c.brief || '', 160),
          });
        }
      }
    }

    for (const e of edges) {
      const f = nodeMap.get(e.from);
      const t = nodeMap.get(e.to);
      if (f) f.outCount += 1;
      if (t) t.inCount += 1;
    }

    const nodes = [...nodeMap.values()].sort((a, b) => {
      if (a.isSupervisor !== b.isSupervisor) return a.isSupervisor ? 1 : -1;
      if (a.retired !== b.retired) return a.retired ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    return { nodes, edges, taskDeliveries, taskDeps };
  }

  snapshotProject(projectId, opts = {}) {
    return this._withProjectSnapshotContext(() => this._snapshotProjectInner(projectId, opts));
  }

  _snapshotProjectInner(projectId, opts = {}) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    const liveOpt = Array.isArray(opts?.liveSessions) ? opts.liveSessions : null;
    const members = this.buildMembersSnapshot(projectId, liveOpt);
    const retiredMembers = this.buildRetiredMembersSnapshot(projectId);
    const supervisor = members.find((m) => m.isSupervisor) || null;
    const rev = this._rev || 0;
    if (!team) {
      const graph = this.buildDeliveryGraph(projectId, { team: null, members, retiredMembers });
      return {
        projectId,
        projectName: project?.name || '',
        configured: false,
        summaryOnly: false,
        rev,
        supervisorId: '',
        supervisorKey: '',
        supervisorName: '',
        autoDispatch: true,
        autoCouncil: true,
        autoCouncilMode: DEFAULT_AUTO_COUNCIL_MODE,
        activeProposition: null,
        supervisorDrift: null,
        maxAutoRounds: DEFAULT_MAX_AUTO_ROUNDS,
        reviewerModel: DEFAULT_REVIEWER_MODEL,
        codexReviewerEnabled: this.defaultCodexReviewerEnabled,
        codexReviewerModel: DEFAULT_CODEX_REVIEWER_MODEL,
        councilMaxRounds: DEFAULT_COUNCIL_MAX_ROUNDS,
        reviewerModelChoices: REVIEWER_MODEL_CHOICES,
        openCouncilCount: 0,
        escalatedCouncilCount: 0,
        pendingEscalationCount: 0,
        taskCounts: { total: 0, todo: 0, inProgress: 0, review: 0, blocked: 0, done: 0 },
        members,
        retiredMembers,
        tasks: [],
        councils: [],
        ledger: [],
        graph: { nodes: graph.nodes, edges: graph.edges },
        feed: [],
        escalations: [],
        swarm: this.getSwarmSummary(projectId, liveOpt ? { liveSessions: liveOpt } : {}),
      };
    }
    const taskById = this._buildTaskIndex(team);
    const graph = this.buildDeliveryGraph(projectId, { team, members, retiredMembers, taskById });
    const taskCounts = { total: team.tasks.length, todo: 0, inProgress: 0, review: 0, blocked: 0, done: 0 };
    const enrichedTasks = team.tasks.map((t) => {
      if (t.status === 'todo') taskCounts.todo += 1;
      else if (t.status === 'in_progress') taskCounts.inProgress += 1;
      else if (t.status === 'review') taskCounts.review += 1;
      else if (t.status === 'blocked') taskCounts.blocked += 1;
      else if (t.status === 'done') taskCounts.done += 1;
      const blocking = this.findBlockingCouncil(team, t.id);
      const pendingDeps = this.getPendingDependencies(team, t, taskById);
      const isClosed = t.status === 'done' || t.status === 'cancelled';
      return {
        ...t,
        ...(isClosed && typeof t.description === 'string' && t.description.length > 220
          ? { description: `${t.description.slice(0, 210)}…` }
          : {}),
        deliverTargets: graph.taskDeliveries.get(t.id) || [],
        depStates: graph.taskDeps.get(t.id) || [],
        blockingCouncilId: blocking?.id || '',
        readyToDispatch: Boolean(t.status === 'todo' && !blocking && pendingDeps.length === 0 && (t.dependsOn || []).length > 0),
      };
    });
    let openCouncilCount = 0;
    let escalatedCouncilCount = 0;
    for (const c of (team.councils || [])) {
      if (c?.status === 'open') openCouncilCount += 1;
      else if (c?.status === 'escalated') escalatedCouncilCount += 1;
    }
    const pendingEscalations = team.escalations.filter((e) => !e.resolved);
    // P1 #34: ALWAYS include ALL unresolved (open / escalated) councils in full; cap only resolved history to recent 15.
    const allCouncils = Array.isArray(team.councils) ? team.councils : [];
    const unresolvedCouncils = [];
    const resolvedCouncils = [];
    for (const c of allCouncils) {
      if (!c) continue;
      if (c.status === 'open' || c.status === 'escalated') unresolvedCouncils.push(c);
      else resolvedCouncils.push(c);
    }
    const compactCouncils = [
      ...[...unresolvedCouncils].reverse(),
      ...[...resolvedCouncils].slice(-15).reverse().map((c) => ({
        ...c,
        brief: typeof c.brief === 'string' && c.brief.length > 320 ? `${c.brief.slice(0, 310)}…` : c.brief,
        turns: Array.isArray(c.turns)
          ? c.turns.map((tr) => {
            if (!tr) return tr;
            const out = { ...tr };
            if (typeof out.content === 'string' && out.content.length > 320) out.content = `${out.content.slice(0, 310)}…`;
            if (typeof out.text === 'string' && out.text.length > 320) out.text = `${out.text.slice(0, 310)}…`;
            return out;
          })
          : [],
      })),
    ];
    return {
      projectId,
      projectName: project?.name || '',
      configured: Boolean(team.supervisorId || team.tasks.length || team.feed.length || (team.councils || []).length),
      summaryOnly: false,
      rev,
      supervisorId: team.supervisorId || '',
      supervisorKey: supervisor?.key || '',
      supervisorName: supervisor?.name || team.supervisorId || '',
      autoDispatch: team.autoDispatch !== false,
      autoCouncil: (team.autoCouncilMode || DEFAULT_AUTO_COUNCIL_MODE) !== 'off',
      autoCouncilMode: VALID_AUTO_COUNCIL_MODES.has(team.autoCouncilMode) ? team.autoCouncilMode : DEFAULT_AUTO_COUNCIL_MODE,
      activeProposition: team.activeProposition || null,
      supervisorDrift: this.refreshSupervisorDriftState(projectId, team),
      autorun: normalizeAutorunState(team.autorun),
      maxAutoRounds: team.maxAutoRounds || DEFAULT_MAX_AUTO_ROUNDS,
      reviewerModel: team.reviewerModel || DEFAULT_REVIEWER_MODEL,
      codexReviewerEnabled: typeof team.codexReviewerEnabled === 'boolean' ? team.codexReviewerEnabled : this.defaultCodexReviewerEnabled,
      codexReviewerModel: team.codexReviewerModel || DEFAULT_CODEX_REVIEWER_MODEL,
      councilMaxRounds: team.councilMaxRounds || DEFAULT_COUNCIL_MAX_ROUNDS,
      reviewerModelChoices: REVIEWER_MODEL_CHOICES,
      openCouncilCount,
      escalatedCouncilCount,
      pendingEscalationCount: pendingEscalations.length,
      taskCounts,
      members,
      retiredMembers,
      tasks: enrichedTasks,
      councils: compactCouncils,
      ledger: [...(team.ledger || [])].slice(-40).reverse(),
      graph: { nodes: graph.nodes, edges: graph.edges },
      feed: team.feed.slice(-40),
      escalations: pendingEscalations,
      swarm: this.getSwarmSummary(projectId, liveOpt ? { liveSessions: liveOpt } : {}),
    };
  }

  snapshotProjectSummary(projectId, opts = {}) {
    return this._withProjectSnapshotContext(() => this._snapshotProjectSummaryInner(projectId, opts));
  }

  _snapshotProjectSummaryInner(projectId, opts = {}) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    const rev = this._rev || 0;
    const statsOpts = Array.isArray(opts?.liveSessions) ? { liveSessions: opts.liveSessions } : {};
    if (!team) {
      return {
        projectId,
        projectName: project?.name || '',
        configured: false,
        summaryOnly: true,
        rev,
        supervisorId: '',
        supervisorKey: '',
        supervisorName: '',
        autoDispatch: true,
        autoCouncil: true,
        autoCouncilMode: DEFAULT_AUTO_COUNCIL_MODE,
        reviewerModel: DEFAULT_REVIEWER_MODEL,
        codexReviewerEnabled: this.defaultCodexReviewerEnabled,
        codexReviewerModel: DEFAULT_CODEX_REVIEWER_MODEL,
        councilMaxRounds: DEFAULT_COUNCIL_MAX_ROUNDS,
        openCouncilCount: 0,
        escalatedCouncilCount: 0,
        pendingEscalationCount: 0,
        taskCounts: { total: 0, todo: 0, inProgress: 0, review: 0, blocked: 0, done: 0 },
        supervisorDrift: null,
        autorun: normalizeAutorunState(null),
        swarmStats: this.getSwarmStats(projectId, statsOpts),
      };
    }
    const liveScope = Array.isArray(opts?.liveSessions) ? opts.liveSessions : null;
    const supLive = team.supervisorId
      ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, ...(liveScope ? { sessions: liveScope } : {}) })
      : null;
    const councils = Array.isArray(team.councils) ? team.councils : [];
    let openCouncilCount = 0;
    let escalatedCouncilCount = 0;
    for (const c of councils) {
      if (c?.status === 'open') openCouncilCount += 1;
      else if (c?.status === 'escalated') escalatedCouncilCount += 1;
    }
    const escalations = Array.isArray(team.escalations) ? team.escalations : [];
    let pendingEscalationCount = 0;
    for (const e of escalations) {
      if (e && !e.resolved) pendingEscalationCount += 1;
    }
    const tasks = Array.isArray(team.tasks) ? team.tasks : [];
    const taskCounts = { total: tasks.length, todo: 0, inProgress: 0, review: 0, blocked: 0, done: 0 };
    for (const t of tasks) {
      if (!t) continue;
      if (t.status === 'todo') taskCounts.todo += 1;
      else if (t.status === 'in_progress') taskCounts.inProgress += 1;
      else if (t.status === 'review') taskCounts.review += 1;
      else if (t.status === 'blocked') taskCounts.blocked += 1;
      else if (t.status === 'done') taskCounts.done += 1;
    }
    return {
      projectId,
      projectName: project?.name || '',
      configured: Boolean(team.supervisorId || tasks.length || (team.feed || []).length || councils.length),
      summaryOnly: true,
      rev,
      supervisorId: team.supervisorId || '',
      supervisorKey: supLive?.key || '',
      supervisorName: supLive?.name || team.supervisorId || '',
      autoDispatch: team.autoDispatch !== false,
      autoCouncil: (team.autoCouncilMode || DEFAULT_AUTO_COUNCIL_MODE) !== 'off',
      autoCouncilMode: VALID_AUTO_COUNCIL_MODES.has(team.autoCouncilMode) ? team.autoCouncilMode : DEFAULT_AUTO_COUNCIL_MODE,
      reviewerModel: team.reviewerModel || DEFAULT_REVIEWER_MODEL,
      codexReviewerEnabled: typeof team.codexReviewerEnabled === 'boolean' ? team.codexReviewerEnabled : this.defaultCodexReviewerEnabled,
      codexReviewerModel: team.codexReviewerModel || DEFAULT_CODEX_REVIEWER_MODEL,
      councilMaxRounds: team.councilMaxRounds || DEFAULT_COUNCIL_MAX_ROUNDS,
      openCouncilCount,
      escalatedCouncilCount,
      pendingEscalationCount,
      taskCounts,
      supervisorDrift: this.refreshSupervisorDriftState(projectId, team),
      autorun: normalizeAutorunState(team.autorun),
      swarmStats: this.getSwarmStats(projectId, statsOpts),
    };
  }

  // ---- Project-Level ⚡ AUTORUN & Persistent Outbox Engine ----

  setGpuRegistry(gpuRegistry) {
    this.gpuRegistry = gpuRegistry || null;
  }

  setAutorunHandoffTrigger(fn) {
    this.autorunHandoffTrigger = typeof fn === 'function' ? fn : null;
  }

  recordAutorunHandoff(projectId, handoverId = '') {
    const team = this.data.teams[projectId];
    if (!team) return;
    team.autorun = normalizeAutorunState(team.autorun);
    if (team.autorun.state === 'running') {
      team.autorun.handoffCount = (team.autorun.handoffCount || 0) + 1;
      team.autorun.updatedAt = Date.now();
      this.pushFeed(team, { type: 'system', from: 'autorun', text: `AUTORUN 波次间隙自动交接完成 (${handoverId || 'handoff'} · ${team.autorun.handoffCount}/${team.autorun.maxAutoHandoffs})` });
      this.changed(projectId);
    }
  }

  // Unified fail-closed Council escalation resolver shared by all 3 entry points (L4220, L4295, L4315).
  async resolveCouncilEscalation(project, team, council, {
    source = 'reviewer_escalate',
    summary = '',
    escFrom = '',
    escQuestion = '',
    reviewerHardBlock = false,
    hitRoundCap = false,
    revName = 'Reviewer',
  } = {}) {
    const now = Date.now();
    const autorun = normalizeAutorunState(team.autorun);
    team.autorun = autorun;

    // Non-AUTORUN mode preserves existing human escalation flow verbatim.
    if (autorun.state !== 'running') {
      council.status = 'escalated';
      council.waitingOn = '';
      council.decisionNote = summary;
      council.updatedAt = now;
      const escRes = await this.askUser({
        projectId: project.id,
        from: escFrom || `${council.id} 双Leader商议`,
        taskId: council.taskIds[0] || '',
        question: escQuestion || summary,
        internal: true,
      });
      council.escalationId = escRes.escalation?.id || '';
      this.changed(project.id);
      this.scheduleReviewerRetire(project.id, council, `商议 ${council.id} 已升级人类拍板，自动回收 Reviewer`);
      return { ok: true, projectId: project.id, council, status: council.status, escalated: true, escalation: escRes.escalation, team: this.snapshotProject(project.id) };
    }

    // Idempotency guard: if this council already has an autorun resolution recorded, flush any pending outbox and return.
    if (council.autorunResolvedAt > 0) {
      await this.flushPendingDispatches(project.id);
      return { ok: true, projectId: project.id, council, status: council.status, idempotent: true, team: this.snapshotProject(project.id) };
    }

    // P1 #37: Check council's solidified triggerSource AND linked activeProposition.triggerReason.
    const linkedProp = (team.activeProposition && (
      (council.propositionId && team.activeProposition.id === council.propositionId)
      || team.activeProposition.planCouncilId === council.id
      || team.activeProposition.acceptCouncilId === council.id
    )) ? team.activeProposition : null;
    const isCommitPr = /commit|pr/i.test(String(council.triggerSource || council.triggerReason || linkedProp?.triggerReason || ''));
    const cls = classifyCouncilEscalation({ council, summary, reviewerHardBlock, isCommitPr });
    const isAccept = council.phase === 'accept' || (team.activeProposition?.acceptCouncilId && team.activeProposition.acceptCouncilId === council.id);

    // 1) Hard block (or empty/unexplained reason — Fail-Closed!) -> escalate to human AND atomically halt AUTORUN.
    if (cls.kind === 'hard_block') {
      council.status = 'escalated';
      council.escalationClass = 'hard_block';
      council.waitingOn = '';
      council.decisionNote = summary;
      council.updatedAt = now;
      const escRes = await this.askUser({
        projectId: project.id,
        from: escFrom || `${council.id} 双Leader商议`,
        taskId: council.taskIds[0] || '',
        question: escQuestion || summary,
        hardBlock: true,
        internal: true,
      });
      council.escalationId = escRes.escalation?.id || '';
      this.changed(project.id);
      this.scheduleReviewerRetire(project.id, council, `商议 ${council.id} 触发硬红线停机 (${cls.reason})`);
      await this.finalizeAutorun(project.id, 'hard_block', `Council ${council.id} (${cls.reason}): ${oneLine(summary, 200)}`);
      return { ok: true, projectId: project.id, council, status: council.status, escalated: true, hardBlock: true, escalation: escRes.escalation, team: this.snapshotProject(project.id) };
    }

    // 2) Independent Acceptance Council (`phase === 'accept'`) MUST NEVER be soft-approved!
    if (isAccept) {
      const hasBudget = (autorun.waveCount < autorun.maxWaves) && (!autorun.deadlineAt || now < autorun.deadlineAt);
      if (!hasBudget) {
        council.status = 'escalated';
        council.escalationClass = 'hard_block';
        council.waitingOn = '';
        council.decisionNote = summary;
        council.updatedAt = now;
        this.changed(project.id);
        this.scheduleReviewerRetire(project.id, council, `验收商议 ${council.id} 未达标且已达 AUTORUN 预算上限`);
        const stopState = (autorun.deadlineAt && now >= autorun.deadlineAt) ? 'deadline' : 'max_waves';
        await this.finalizeAutorun(project.id, stopState, `验收商议 ${council.id} 未通过且预算耗尽（严禁伪造验收通过）`);
        return { ok: true, projectId: project.id, council, status: council.status, escalated: true, team: this.snapshotProject(project.id) };
      }

      const dispatchId = `c_res:${council.id}:r${council.round}:rework`;
      council.status = 'rejected_autorun_rework';
      council.escalationClass = 'soft_dispute';
      council.waitingOn = '';
      council.decisionNote = summary;
      council.autorunResolvedAt = now;
      council.updatedAt = now;
      this.syncPropositionFromCouncil(team, council);
      autorun.autonomousDecisions.push({
        at: now,
        kind: 'accept_rework',
        councilId: council.id,
        source,
        summary: `验收未达标退回 executing 返工: ${oneLine(summary, 240)}`,
      });
      const supLive = this.resolveCouncilLead(team, council);
      const reworkText = `[DISPATCH_ID: ${dispatchId}]\n[COUNCIL ACCEPT REWORK ${council.id} | R${council.round}/${council.maxRounds}]\n独立验收未通过（AUTORUN 严禁伪造验收通过）。已退回 executing 阶段，请按以下缺陷清单创建返工任务（携带 \`--dispatch-id ${dispatchId}\` 保证幂等）并推进下一波：\n${summary}\n\n${DELEGATE_FIRST_REMINDER}`;
      this.enqueuePendingDispatchInMemory(team, {
        id: dispatchId,
        kind: 'council_accept_rework',
        councilId: council.id,
        targetSid: supLive ? sessionProjectIdentity(supLive) : (council.leadId || team.supervisorId || ''),
        summary: oneLine(summary, 260),
        text: reworkText,
      });
      this.pushFeed(team, {
        type: 'council',
        from: 'autorun',
        to: supLive?.name || team.supervisorId || 'Supervisor',
        text: `[AUTORUN ACCEPT REWORK] 验收商议 ${council.id} 未通过，已退回 executing 驱动下一波返工（已写 Outbox ${dispatchId}）`,
      });
      this.changed(project.id);
      this.scheduleReviewerRetire(project.id, council, `验收商议 ${council.id} 退回返工`);
      await this.flushPendingDispatches(project.id);
      return { ok: true, projectId: project.id, council, status: council.status, autorunRework: true, dispatchId, team: this.snapshotProject(project.id) };
    }

    // 3) Pre-execution soft dispute (`plan` / `general`) -> non-blocking `resolved_autorun` + atomic Outbox!
    const dispatchId = `c_res:${council.id}:r${council.round}`;
    council.status = 'resolved_autorun';
    council.escalationClass = 'soft_dispute';
    council.waitingOn = '';
    council.decidedBy = `autorun:${autorun.softCouncilPolicy}`;
    council.decisionNote = summary;
    council.autorunResolvedAt = now;
    council.updatedAt = now;
    this.syncPropositionFromCouncil(team, council);
    autorun.autonomousDecisions.push({
      at: now,
      kind: 'council_soft_dispute',
      councilId: council.id,
      source,
      policy: autorun.softCouncilPolicy,
      summary: oneLine(summary, 260),
    });
    if (autorun.autonomousDecisions.length > 50) autorun.autonomousDecisions.splice(0, autorun.autonomousDecisions.length - 50);
    // Record decision in LEDGER atomically in the same save
    if (!Array.isArray(team.ledger)) team.ledger = [];
    team.ledger.push({
      id: uid('ldg'),
      kind: 'decision',
      text: `[AUTORUN ${council.id} 软分歧放行 · ${autorun.softCouncilPolicy}] ${oneLine(summary, 240)}`,
      actor: 'autorun',
      ts: now,
    });
    const supLive = this.resolveCouncilLead(team, council);
    const dispatchText = `[DISPATCH_ID: ${dispatchId}]\n[COUNCIL AUTORUN RESOLVED ${council.id} | 软分歧按 ${autorun.softCouncilPolicy} 放行 | R${council.round}/${council.maxRounds}]\n议题: ${council.topic}\n分歧摘要:\n${summary}\n\n已记录至 LEDGER 与晨报待复核清单。请仅在已授权可逆范围内（实验分支/并行短验证）推进执行；创建/派发下游任务时请携带 \`--dispatch-id ${dispatchId}\` 保证崩溃幂等。\n\n${DELEGATE_FIRST_REMINDER}`;
    this.enqueuePendingDispatchInMemory(team, {
      id: dispatchId,
      kind: 'council_autorun_resolved',
      councilId: council.id,
      targetSid: supLive ? sessionProjectIdentity(supLive) : (council.leadId || team.supervisorId || ''),
      summary: oneLine(summary, 260),
      text: dispatchText,
    });
    this.pushFeed(team, {
      type: 'council',
      from: 'autorun',
      to: supLive?.name || team.supervisorId || 'Supervisor',
      text: `[AUTORUN RESOLVED] 商议 ${council.id} 软分歧已按 ${autorun.softCouncilPolicy} 放行（状态 resolved_autorun · Outbox ${dispatchId}）`,
    });
    this.changed(project.id);
    this.scheduleReviewerRetire(project.id, council, `商议 ${council.id} 已按 AUTORUN 软分歧策略放行`);
    await this.flushPendingDispatches(project.id);
    return { ok: true, projectId: project.id, council, status: council.status, autorunResolved: true, dispatchId, team: this.snapshotProject(project.id) };
  }

  enqueuePendingDispatchInMemory(team, { id, kind = 'dispatch', councilId = '', targetSid = '', summary = '', text = '' }) {
    if (!team || !id) return;
    if (!Array.isArray(team.pendingDispatches)) team.pendingDispatches = [];
    if (team.pendingDispatches.some((d) => d && d.id === id)) return;
    team.pendingDispatches.push({
      id: String(id),
      kind,
      councilId,
      targetSid: String(targetSid || ''),
      summary: String(summary || ''),
      text: String(text || ''),
      status: 'pending',
      createdAt: Date.now(),
      sentAt: 0,
    });
    if (team.pendingDispatches.length > 60) {
      team.pendingDispatches.splice(0, team.pendingDispatches.length - 60);
    }
  }

  async flushPendingDispatches(projectId, { skipMarkSentForTest = false } = {}) {
    const team = this.data.teams[projectId];
    if (!team || !Array.isArray(team.pendingDispatches) || !team.pendingDispatches.length) return { flushed: 0 };
    let flushed = 0;
    let mutated = false;
    for (const pd of team.pendingDispatches) {
      if (!pd || pd.status === 'sent') continue;
      const inflightKey = `${projectId}:${pd.id}`;
      if (this._inFlightDispatches.has(inflightKey)) continue;
      this._inFlightDispatches.add(inflightKey);
      try {
        // Consumer-side dedup check: if already delivered OR an actual task with this dispatchId already exists, mark sent without re-delivering!
        const alreadyDelivered = this.hasDeliveredDispatch(projectId, pd.id);
        const taskAlreadyCreated = (team.tasks || []).some((t) => t && t.dispatchId === pd.id);
        if (alreadyDelivered || taskAlreadyCreated) {
          pd.status = 'sent';
          pd.sentAt = pd.sentAt || Date.now();
          this.markDispatchConsumedInMemory(team, pd.id);
          mutated = true;
          continue;
        }
        const target = (pd.targetSid ? this.findLiveSessionByIdOrRef(pd.targetSid, { allowFuzzy: false, projectId }) : null)
          || (team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId }) : null);
        if (!target) continue;
        const res = await this.deliverSupervisorNotice(projectId, target, {
          kind: pd.kind || 'autorun_dispatch',
          workerName: 'autorun',
          taskId: pd.councilId || pd.id,
          councilId: pd.councilId || '',
          dispatchId: pd.id,
          summary: pd.summary || oneLine(pd.text, 200),
          fallbackText: pd.text,
        }).catch(() => ({ ok: false }));
        if (res && res.ok) {
          flushed += 1;
          if (!skipMarkSentForTest && !res.deferredForHandoff) {
            pd.status = 'sent';
            pd.sentAt = Date.now();
            this.markDispatchConsumedInMemory(team, pd.id);
            mutated = true;
          }
        }
      } finally {
        this._inFlightDispatches.delete(inflightKey);
      }
    }
    if (mutated) this.save();
    return { flushed };
  }

  async recoverPendingDispatches(projectId = '') {
    const pids = projectId ? [projectId] : Object.keys(this.data.teams || {});
    let total = 0;
    for (const pid of pids) {
      const r = await this.flushPendingDispatches(pid);
      total += r.flushed;
    }
    return { ok: true, flushed: total };
  }

  async startAutorun(projectId, {
    goal = '',
    hours = DEFAULT_AUTORUN_HOURS,
    maxWaves = DEFAULT_AUTORUN_MAX_WAVES,
    metricName = '',
    direction = 'min',
    targetValue = null,
    minDelta = 0.001,
    plateauPatience = 2,
    idleNudgeMs = null,
    maxConsecutiveNudges = null,
    trainingHeartbeatMs = null,
    maxAutoHandoffs = 3,
    allowCommit = true,
    allowPush = false,
    softCouncilPolicy = 'conservative_or_parallel',
  } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new TeamError(400, '启动 AUTORUN 必须提供收敛目标 (--goal)。');
    const cleanMetric = String(metricName || '').trim();
    const numHours = Math.max(0.1, Math.min(24, Number(hours) || DEFAULT_AUTORUN_HOURS));
    const numWaves = Math.max(1, Math.min(30, Math.floor(Number(maxWaves) || DEFAULT_AUTORUN_MAX_WAVES)));
    const numTarget = (targetValue !== null && targetValue !== undefined && targetValue !== '') ? Number(targetValue) : null;
    if (cleanMetric && (numTarget === null || !Number.isFinite(numTarget))) {
      throw new TeamError(400, '指标模式（指定了 --metric-name）必须同时提供数值型 --target。');
    }
    const now = Date.now();
    const autorun = defaultAutorunState();
    autorun.enabled = true;
    autorun.state = 'running';
    autorun.mode = cleanMetric ? 'metric' : 'engineering';
    autorun.goal = cleanGoal.slice(0, 1200);
    autorun.metricName = cleanMetric;
    autorun.metricDirection = (String(direction || '').toLowerCase() === 'max' || String(direction || '').toLowerCase() === 'higher') ? 'max' : 'min';
    autorun.targetValue = numTarget;
    autorun.minDelta = Math.max(0, Number(minDelta) || 0.001);
    autorun.plateauPatience = Math.max(1, Math.min(10, Math.floor(Number(plateauPatience) || 2)));
    autorun.startedAt = now;
    autorun.updatedAt = now;
    autorun.deadlineAt = now + Math.round(numHours * 3600 * 1000);
    autorun.maxWaves = numWaves;
    if (Number.isFinite(Number(idleNudgeMs)) && idleNudgeMs !== null) autorun.idleNudgeMs = Math.max(100, Number(idleNudgeMs));
    if (Number.isFinite(Number(maxConsecutiveNudges)) && maxConsecutiveNudges !== null) autorun.maxConsecutiveNudges = Math.max(1, Math.min(20, Math.floor(Number(maxConsecutiveNudges))));
    if (Number.isFinite(Number(trainingHeartbeatMs)) && trainingHeartbeatMs !== null) autorun.trainingHeartbeatMs = Math.max(100, Number(trainingHeartbeatMs));
    autorun.maxAutoHandoffs = Math.max(0, Math.min(10, Math.floor(Number(maxAutoHandoffs) ?? 3)));
    autorun.allowCommit = allowCommit !== false;
    autorun.allowPush = Boolean(allowPush);
    autorun.softCouncilPolicy = String(softCouncilPolicy || 'conservative_or_parallel').trim();
    team.autorun = autorun;

    this.pushFeed(team, {
      type: 'system',
      from: 'user',
      text: `⚡ 已开启 AUTORUN 模式（${autorun.mode} · 时限 ${numHours}h · 最多 ${numWaves} 波）：${oneLine(cleanGoal, 140)}`,
    });
    this.changed(project.id);

    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId: project.id }) : null;
    if (supLive) {
      const proto = buildAutorunProtocol(autorun, project);
      await this.deliverSupervisorNotice(project.id, supLive, {
        kind: 'autorun_started',
        workerName: 'user',
        summary: `AUTORUN 已开启: ${oneLine(cleanGoal, 160)}`,
        fallbackText: `${proto}\n\n请立即按上述 AUTORUN 协议评估当前项目状态并推进第 1 波执行。\n${DELEGATE_FIRST_REMINDER}`,
      }).catch(() => {});
    }
    return { ok: true, projectId: project.id, autorun: team.autorun, team: this.snapshotProject(project.id) };
  }

  pauseAutorun(projectId, reason = '手动暂停') {
    const { project, team } = this.ensureTeam(projectId);
    team.autorun = normalizeAutorunState(team.autorun);
    if (team.autorun.state !== 'running') {
      return { ok: true, projectId: project.id, autorun: team.autorun, team: this.snapshotProject(project.id) };
    }
    team.autorun.state = 'paused';
    team.autorun.enabled = false;
    team.autorun.updatedAt = Date.now();
    this.pushFeed(team, { type: 'system', from: 'user', text: `⏸ AUTORUN 已暂停（${reason}）` });
    this.changed(project.id);
    return { ok: true, projectId: project.id, autorun: team.autorun, team: this.snapshotProject(project.id) };
  }

  applyAutorunPatch(autorun, {
    goal,
    hours,
    extendHours,
    maxWaves,
    metricName,
    direction,
    targetValue,
    minDelta,
    plateauPatience,
  } = {}, now = Date.now()) {
    const changes = [];
    if (goal !== undefined) {
      const cleanGoal = String(goal || '').trim().slice(0, 1200);
      if (!cleanGoal) throw new TeamError(400, 'AUTORUN 目标 (--goal) 不能为空。');
      if (cleanGoal !== autorun.goal) {
        autorun.goal = cleanGoal;
        changes.push(`goal="${oneLine(cleanGoal, 80)}"`);
      }
    }
    if (maxWaves !== undefined && maxWaves !== null && maxWaves !== '') {
      const nextWaves = Math.max(1, Math.min(30, Math.floor(Number(maxWaves) || autorun.maxWaves || DEFAULT_AUTORUN_MAX_WAVES)));
      if (nextWaves !== autorun.maxWaves) {
        autorun.maxWaves = nextWaves;
        changes.push(`maxWaves=${nextWaves}`);
      }
    }
    if (plateauPatience !== undefined && plateauPatience !== null && plateauPatience !== '') {
      const nextPat = Math.max(1, Math.min(10, Math.floor(Number(plateauPatience) || autorun.plateauPatience || 2)));
      if (nextPat !== autorun.plateauPatience) {
        autorun.plateauPatience = nextPat;
        changes.push(`patience=${nextPat}`);
      }
    }
    const hrs = (hours !== undefined && hours !== null && hours !== '')
      ? Number(hours)
      : ((extendHours !== undefined && extendHours !== null && extendHours !== '') ? Number(extendHours) : NaN);
    if (Number.isFinite(hrs) && hrs > 0) {
      const clampedHrs = Math.max(0.1, Math.min(24, hrs));
      autorun.deadlineAt = now + Math.round(clampedHrs * 3600 * 1000);
      changes.push(`hours=${clampedHrs}h`);
    }
    if (metricName !== undefined) {
      const cleanMetric = String(metricName || '').trim();
      if (!cleanMetric) {
        if (autorun.mode !== 'engineering' || autorun.metricName) {
          autorun.mode = 'engineering';
          autorun.metricName = '';
          autorun.targetValue = null;
          changes.push('mode=engineering');
        }
      } else {
        const nextDir = direction !== undefined
          ? ((String(direction || '').toLowerCase() === 'max' || String(direction || '').toLowerCase() === 'higher') ? 'max' : 'min')
          : autorun.metricDirection;
        const nextTarget = (targetValue !== undefined && targetValue !== null && targetValue !== '')
          ? Number(targetValue)
          : autorun.targetValue;
        if (nextTarget === null || !Number.isFinite(nextTarget)) {
          throw new TeamError(400, '指标模式（指定了 --metric-name）必须同时提供数值型 --target。');
        }
        const metricSwitched = cleanMetric !== autorun.metricName || nextDir !== autorun.metricDirection;
        const targetChanged = nextTarget !== autorun.targetValue;
        autorun.mode = 'metric';
        autorun.metricName = cleanMetric;
        autorun.metricDirection = nextDir;
        autorun.targetValue = nextTarget;
        if (minDelta !== undefined && minDelta !== null && minDelta !== '') {
          autorun.minDelta = Math.max(0, Number(minDelta) || 0.001);
        }
        if (metricSwitched || targetChanged) {
          autorun.goalVersion = (Number(autorun.goalVersion) || 1) + 1;
        }
        if (metricSwitched) {
          autorun.bestVerifiedValue = null;
          autorun.noGainStreak = 0;
        }
        changes.push(`metric=${cleanMetric}(${nextDir} ${nextTarget})`);
      }
    }
    return changes;
  }

  async updateAutorun(projectId, patch = {}) {
    const { project, team } = this.ensureTeam(projectId);
    team.autorun = normalizeAutorunState(team.autorun);
    if (team.autorun.state !== 'running' && team.autorun.state !== 'paused') {
      throw new TeamError(409, `当前 AUTORUN 状态为 ${team.autorun.state}，仅 running / paused 状态可修改目标。`);
    }
    const now = Date.now();
    const changes = this.applyAutorunPatch(team.autorun, patch, now);
    team.autorun.updatedAt = now;
    this.pushFeed(team, {
      type: 'system',
      from: 'user',
      text: `✏️ 已更新 AUTORUN 目标/参数${changes.length ? `（${changes.join(' · ')}）` : ''}`,
    });
    this.changed(project.id);
    if (team.autorun.state === 'running') {
      const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId: project.id }) : null;
      if (supLive) {
        await this.deliverSupervisorNotice(project.id, supLive, {
          kind: 'autorun_updated',
          workerName: 'user',
          summary: `AUTORUN 目标/参数已更新：${oneLine(team.autorun.goal, 120)}`,
          fallbackText: `[AUTORUN UPDATED] 人类已在线更新本次 AUTORUN 的目标/参数（原有波次 ${team.autorun.waveCount}/${team.autorun.maxWaves} 完整保留）。请立刻按最新目标继续推进：\n${buildAutorunProtocol(team.autorun, project)}`,
        }).catch(() => {});
      }
    }
    return { ok: true, projectId: project.id, changes, autorun: team.autorun, team: this.snapshotProject(project.id) };
  }

  async resumeAutorun(projectId, patch = {}) {
    const { project, team } = this.ensureTeam(projectId);
    team.autorun = normalizeAutorunState(team.autorun);
    if (team.autorun.state !== 'paused') {
      throw new TeamError(409, `当前 AUTORUN 状态为 ${team.autorun.state}，仅 paused 状态可恢复。`);
    }
    const now = Date.now();
    const changes = this.applyAutorunPatch(team.autorun, patch, now);
    if (!team.autorun.deadlineAt || team.autorun.deadlineAt <= now) {
      team.autorun.deadlineAt = now + DEFAULT_AUTORUN_HOURS * 3600 * 1000;
    }
    team.autorun.state = 'running';
    team.autorun.enabled = true;
    team.autorun.stopReason = '';
    team.autorun.nudgeCount = 0;
    team.autorun.updatedAt = now;
    this.pushFeed(team, {
      type: 'system',
      from: 'user',
      text: `▶ AUTORUN 已恢复运行${changes.length ? `（已更新：${changes.join(' · ')}）` : ''}`,
    });
    this.changed(project.id);
    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId: project.id }) : null;
    if (supLive) {
      const changeNote = changes.length ? `（目标/参数已更新：${changes.join(' · ')}；原有波次进度已保留）` : '';
      await this.deliverSupervisorNotice(project.id, supLive, {
        kind: 'autorun_resumed',
        workerName: 'user',
        summary: `AUTORUN 已恢复运行${changeNote}，请继续推进`,
        fallbackText: `${buildAutorunProtocol(team.autorun, project)}\n\nAUTORUN 已恢复运行${changeNote}，请按上述最新目标继续推进。`,
      }).catch(() => {});
    }
    return { ok: true, projectId: project.id, changes, autorun: team.autorun, team: this.snapshotProject(project.id) };
  }

  async stopAutorun(projectId, reason = '用户手动关闭') {
    return this.finalizeAutorun(projectId, 'stopped', reason);
  }

  autorunStatus(projectId) {
    const { project, team } = this.ensureTeam(projectId);
    team.autorun = normalizeAutorunState(team.autorun);
    return { ok: true, projectId: project.id, projectName: project.name, autorun: team.autorun };
  }

  async recordAutorunWave(projectId, {
    waveId = '',
    evidence = '',
    metricValue = null,
    summary = '',
  } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const autorun = normalizeAutorunState(team.autorun);
    team.autorun = autorun;
    if (autorun.state !== 'running') {
      throw new TeamError(409, `项目当前未处于 AUTORUN running 状态 (state=${autorun.state})。`);
    }
    const cleanWaveId = String(waveId || '').trim();
    if (!cleanWaveId) throw new TeamError(400, '上报波次必须提供唯一 --wave-id。');
    const evCheck = validateProjectEvidencePath(project.rootCwd, evidence);

    let evalRecordId = '';
    let verifiedValue = null;
    if (autorun.mode === 'metric') {
      const parsed = extractEvalRecordAndMetric(evCheck.realPath, autorun.metricName);
      evalRecordId = parsed.evalRecordId;
      verifiedValue = parsed.verifiedValue;
      if (metricValue !== null && metricValue !== undefined && metricValue !== '') {
        const claimed = Number(metricValue);
        if (!Number.isFinite(claimed) || Math.abs(claimed - verifiedValue) > 1e-6) {
          throw new TeamError(400, `自报指标值 (${metricValue}) 与评测产物真实值 (${verifiedValue}) 不一致，已拒绝。`);
        }
      }
    }

    // 1) Same waveId idempotency / conflict check
    const existingByWave = autorun.waves.find((w) => w.waveId === cleanWaveId);
    if (existingByWave) {
      const sameRecord = autorun.mode === 'metric'
        ? (existingByWave.evalRecordId === evalRecordId && existingByWave.verifiedValue === verifiedValue)
        : (existingByWave.evidenceRealPath === evCheck.realPath);
      if (sameRecord) {
        return { ok: true, idempotent: true, wave: existingByWave, autorun, team: this.snapshotProject(project.id) };
      }
      throw new TeamError(409, `waveId "${cleanWaveId}" 已存在但记录身份/数值冲突，禁止篡改历史波次。`);
    }

    // 2) Same persisted evalRecordId under a DIFFERENT waveId -> reject 409 (immune to mtime/path copy!)
    if (autorun.mode === 'metric' && evalRecordId) {
      const dupRecord = autorun.waves.find((w) => w.evalRecordId === evalRecordId);
      if (dupRecord) {
        throw new TeamError(
          409,
          `评测记录 "${evalRecordId}" 已在波次 "${dupRecord.waveId}" 计入（刷新 mtime 或复制路径换 waveId 无效），请产出新的独立评测记录。`,
        );
      }
    }

    const now = Date.now();
    let improvement = null;
    if (autorun.mode === 'metric') {
      improvement = computeMetricImprovement(autorun.bestVerifiedValue, verifiedValue, autorun.metricDirection);
      const isBaseline = autorun.bestVerifiedValue === null;
      const hasGain = isBaseline || improvement >= autorun.minDelta;
      if (hasGain) {
        autorun.bestVerifiedValue = verifiedValue;
        autorun.noGainStreak = 0;
      } else {
        autorun.noGainStreak = (autorun.noGainStreak || 0) + 1;
      }
    }

    const waveEntry = {
      waveId: cleanWaveId,
      at: now,
      metricName: autorun.metricName || '',
      metricDirection: autorun.metricDirection || 'min',
      goalVersion: Number(autorun.goalVersion) || 1,
      evidenceRealPath: evCheck.realPath,
      evidenceRel: evCheck.relativePath,
      evalRecordId,
      verifiedValue,
      improvement: Number.isFinite(improvement) ? improvement : null,
      summary: String(summary || '').trim().slice(0, 600),
    };
    autorun.waves.push(waveEntry);
    autorun.waveCount = autorun.waves.length;
    autorun.updatedAt = now;
    this.pushFeed(team, {
      type: 'system',
      from: 'autorun',
      text: `⚡ 波次 ${cleanWaveId} (${autorun.waveCount}/${autorun.maxWaves}) 已核验${verifiedValue !== null ? ` · ${autorun.metricName}=${verifiedValue}` : ''} · 产物 ${evCheck.relativePath}`,
    });
    this.changed(project.id);

    // Programmatic Out-of-Band PLATEAU & MAX_WAVES enforcement
    if (autorun.mode === 'metric' && autorun.noGainStreak >= autorun.plateauPatience) {
      return this.finalizeAutorun(
        project.id,
        'plateau',
        `连续 ${autorun.noGainStreak} 个独立评测波次核心指标 "${autorun.metricName}" 改善小于 minDelta (${autorun.minDelta})，最佳已核验值=${autorun.bestVerifiedValue}`,
      );
    }
    if (autorun.waveCount >= autorun.maxWaves) {
      return this.finalizeAutorun(
        project.id,
        'max_waves',
        `已达到设定最大波次上限 (${autorun.waveCount}/${autorun.maxWaves})`,
      );
    }
    return { ok: true, wave: waveEntry, autorun, team: this.snapshotProject(project.id) };
  }

  async finishAutorun(projectId, { outcome = 'converged', evidence = '', waveId = '', summary = '' } = {}) {
    const { project, team } = this.ensureTeam(projectId);
    const autorun = normalizeAutorunState(team.autorun);
    team.autorun = autorun;
    const out = String(outcome || 'converged').trim().toLowerCase();
    if (!['converged', 'plateau', 'hard_block', 'stopped'].includes(out)) {
      throw new TeamError(400, `无效的 finish outcome: ${outcome}（可选 converged | plateau | hard_block | stopped）`);
    }

    if (out === 'converged') {
      if (autorun.mode === 'metric') {
        let verifiedVal = null;
        if (evidence) {
          const evCheck = validateProjectEvidencePath(project.rootCwd, evidence);
          const parsed = extractEvalRecordAndMetric(evCheck.realPath, autorun.metricName);
          verifiedVal = parsed.verifiedValue;
        } else if (waveId) {
          const w = autorun.waves.find((x) => x.waveId === String(waveId).trim());
          if (!w || w.verifiedValue === null) throw new TeamError(400, `找不到已核验波次 ${waveId}`);
          // P1 #49: Refuse stale-metric waves after metricName, metricDirection, or goalVersion changed.
          const curGoalVer = Number(autorun.goalVersion) || 1;
          const waveGoalVer = Number(w.goalVersion) || 1;
          if (
            (w.metricName && w.metricName !== autorun.metricName)
            || (w.metricDirection && w.metricDirection !== autorun.metricDirection)
            || waveGoalVer !== curGoalVer
            || (!w.metricName && curGoalVer > 1)
          ) {
            throw new TeamError(
              400,
              `波次 ${waveId} 的指标口径 (${w.metricName || 'legacy'}/${w.metricDirection || '-'} v${waveGoalVer}) 与当前目标 (${autorun.metricName}/${autorun.metricDirection} v${curGoalVer}) 不一致，拒绝用旧口径波次证明新目标达标。`,
            );
          }
          verifiedVal = w.verifiedValue;
        } else {
          throw new TeamError(400, '指标模式下宣称 converged 必须提供项目内评测产物 (--evidence) 或引用已核验 --wave-id。');
        }
        if (!isMetricTargetMet(verifiedVal, autorun.targetValue, autorun.metricDirection)) {
          throw new TeamError(
            400,
            `指标 "${autorun.metricName}" 核验值 (${verifiedVal}) 尚未满足目标 (${autorun.metricDirection === 'max' ? '>=' : '<='} ${autorun.targetValue})，拒绝宣称 converged。`,
          );
        }
        autorun.bestVerifiedValue = verifiedVal;
      } else {
        if (!evidence && !autorun.waves.length) {
          throw new TeamError(400, '工程模式下宣称 converged 必须提供项目内验收产物 (--evidence) 或至少完成 1 个已核验波次。');
        }
        if (evidence) validateProjectEvidencePath(project.rootCwd, evidence);
      }
    }

    if (out === 'plateau') {
      // Reuse the EXACT same hard plateau gate: verified independent waves >= plateauPatience AND noGainStreak >= plateauPatience!
      if (autorun.waves.length < autorun.plateauPatience || (autorun.noGainStreak || 0) < autorun.plateauPatience) {
        throw new TeamError(
          400,
          `拒绝提前宣称 plateau：需至少 ${autorun.plateauPatience} 个独立已核验波次且连续无改善 >= ${autorun.plateauPatience}（当前 waves=${autorun.waves.length}, noGainStreak=${autorun.noGainStreak || 0}）。`,
        );
      }
    }

    return this.finalizeAutorun(project.id, out, String(summary || '').trim() || `Lead 报告 ${out}`);
  }

  async finalizeAutorun(projectId, nextState, stopReason = '') {
    const { project, team } = this.ensureTeam(projectId);
    const autorun = normalizeAutorunState(team.autorun);
    team.autorun = autorun;
    const now = Date.now();
    autorun.state = AUTORUN_STATES.has(nextState) ? nextState : 'stopped';
    autorun.enabled = false;
    autorun.stopReason = String(stopReason || '').trim().slice(0, 600);
    autorun.stoppedAt = now;
    autorun.updatedAt = now;

    const gpuSnap = this.gpuRegistry?.snapshot?.() || null;
    const trainInfo = detectProjectTrainingStatus({
      projectId: project.id,
      team,
      liveSessions: this.liveSessions(),
      gpuSnapshot: gpuSnap,
      now,
    });
    const digest = writeMorningDigest({
      project,
      team,
      autorun,
      gpuLeases: [...trainInfo.activeLeases, ...trainInfo.staleLeases],
    });
    autorun.digestPath = digest.digestPath || '';
    this.pushFeed(team, {
      type: 'system',
      from: 'autorun',
      text: `🏁 AUTORUN 已结束 [${autorun.state}]：${oneLine(autorun.stopReason || autorun.state, 140)}${autorun.digestPath ? `（晨报：${autorun.digestPath}）` : ''}`,
    });
    this.changed(project.id);

    if ((nextState === 'hard_block' || nextState === 'converged') && this.router?.api?.notify && this.router?.chatId) {
      await this.router.api.notify({
        title: nextState === 'converged' ? `✅ [${project.name}] AUTORUN 已收敛` : `🚨 [${project.name}] AUTORUN 硬阻塞停机`,
        text: `${autorun.stopReason || nextState}${autorun.digestPath ? `\n晨报：${autorun.digestPath}` : ''}`,
      }).catch(() => {});
    }
    return { ok: true, projectId: project.id, autorun, digestPath: autorun.digestPath, team: this.snapshotProject(project.id) };
  }

  async runAutorunWatchdogForProject(projectId, { now = Date.now(), liveAll = null } = {}) {
    const project = this.projectStore?.get?.(projectId);
    const team = this.data.teams[projectId];
    if (!project || !team) return null;
    const autorun = normalizeAutorunState(team.autorun);
    team.autorun = autorun;
    if (autorun.state !== 'running') return null;

    // 1) Hard deadline / wave cap check (out-of-band, independent of LLM)
    if (autorun.deadlineAt > 0 && now >= autorun.deadlineAt) {
      await this.finalizeAutorun(projectId, 'deadline', `已到达设定截止时间 (${new Date(autorun.deadlineAt).toISOString()})`);
      return { action: 'deadline' };
    }
    if (autorun.waveCount >= autorun.maxWaves) {
      await this.finalizeAutorun(projectId, 'max_waves', `已达到最大波次上限 (${autorun.waveCount}/${autorun.maxWaves})`);
      return { action: 'max_waves' };
    }

    const sessions = liveAll || this.liveSessions();
    const sup = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId, { allowFuzzy: false, projectId }) : null;
    if (!sup) return null;
    if (this.isProjectHandingOff(projectId)) return { action: 'handing_off' };

    // 2) Detect BUSY_TRAINING (real active GPU leases/liveJobs or substantive non-wait background tasks; excludes stale >30m remote leases)
    const gpuSnap = this.gpuRegistry?.snapshot?.() || null;
    const trainInfo = detectProjectTrainingStatus({
      projectId,
      team,
      liveSessions: sessions,
      gpuSnapshot: gpuSnap,
      now,
    });

    const gitInfo = await readGitHeadSummary(project.rootCwd);
    const progressSig = computeObjectiveProgressSig({
      gitHeadSha: gitInfo.headSha,
      dirtyCount: gitInfo.dirtyCount,
      team,
      activeGpuJobIds: trainInfo.activeGpuJobIds,
    });
    const progressed = Boolean(autorun.lastProgressSig && progressSig !== autorun.lastProgressSig);
    if (!autorun.lastProgressSig || progressed) {
      autorun.lastProgressSig = progressSig;
      if (progressed) {
        autorun.nudgeCount = 0;
        autorun.lastProgressAt = now;
        autorun.lastTrainingHeartbeatAt = now;
        autorun.updatedAt = now;
        this.save();
      }
    }

    if (trainInfo.busyTraining) {
      // Never penalize nudgeCount / STUCK while real GPU training is active!
      // Send periodic non-punitive training supervision heartbeat every ~25min to guard zombie jobs & enforce GPU util >=85%.
      const hbInterval = Math.max(100, Number(autorun.trainingHeartbeatMs) || 25 * 60 * 1000);
      const lastHb = Number(autorun.lastTrainingHeartbeatAt || autorun.startedAt || 0);
      if (now - lastHb >= hbInterval) {
        autorun.lastTrainingHeartbeatAt = now;
        autorun.updatedAt = now;
        this.save();
        const staleWarn = trainInfo.staleLeases.length
          ? `\n⚠️ 检测到 ${trainInfo.staleLeases.length} 条疑似僵死远端租约（${trainInfo.staleLeases.map((l) => l.jobId || l.id).join(', ')}），请立即核查并 \`fmuxctl gpu release\`。`
          : '';
        await this.deliverSupervisorNotice(projectId, sup, {
          kind: 'autorun_training_heartbeat',
          workerName: 'autorun',
          summary: `训练监督心跳：当前 ${trainInfo.activeLeases.length} 条活跃 GPU 租约，请核查存活、GPU Util >=85%、收敛早停/中间 ckpt 先行并并行推进下游评测代码。`,
          fallbackText: `[TRAINING SUPERVISION HEARTBEAT] 项目处于 BUSY_TRAINING（活跃 GPU：${trainInfo.activeGpuJobIds.join(', ') || '后台计算'}）。本提醒不计入 STUCK 惩罚。请核查：① 远端作业真实存活（异常即 release）；② 实测 nvidia-smi 利用率 >=85% & VRAM 70–85%；③ 趁训练期间并行写好下游评测与下一波代码（训练-工程零空档流水线）；④ 遵循收敛早停、中间优质 ckpt 先行与动态调权。${staleWarn}`,
        }).catch(() => {});
        return { action: 'training_heartbeat' };
      }
      return { action: 'busy_training' };
    }

    // 3) Check PASSIVE_IDLE (includes agy Supervisor holding passive `fmuxctl team wait` with footerTaskCount=1!)
    if (!isSupervisorPassivelyIdle(sup, { team, liveSessions: sessions })) {
      return { action: 'active' };
    }

    // 4) Clean wave-gap critical token handoff hook (if configured & under maxAutoHandoffs)
    if (typeof this.autorunHandoffTrigger === 'function' && (autorun.handoffCount || 0) < (autorun.maxAutoHandoffs ?? 3)) {
      const hoRes = await this.autorunHandoffTrigger(sup).catch(() => null);
      if (hoRes) return { action: 'handoff_triggered' };
    }

    // 5) Idle Nudge & Out-of-Band StuckDetector
    const idleAnchor = Math.max(
      Number(sup.statusSince || 0),
      Number(autorun.lastNudgeAt || 0),
      Number(autorun.lastProgressAt || 0),
      Number(autorun.startedAt || 0),
    );
    const idleThreshold = Math.max(100, Number(autorun.idleNudgeMs) || 3 * 60 * 1000);
    if (now - idleAnchor < idleThreshold) return { action: progressed ? 'progressed' : 'waiting_idle' };

    autorun.nudgeCount = (autorun.nudgeCount || 0) + 1;
    autorun.lastNudgeAt = now;
    autorun.updatedAt = now;
    if (autorun.nudgeCount >= (autorun.maxConsecutiveNudges || 3)) {
      await this.finalizeAutorun(
        projectId,
        'stuck',
        `连续 ${autorun.nudgeCount} 次 AUTORUN NUDGE 后外部客观进展指纹无变化，触发防空转 StuckDetector 熔断停机`,
      );
      return { action: 'stuck' };
    }
    this.save();
    await this.deliverSupervisorNotice(projectId, sup, {
      kind: 'autorun_nudge',
      workerName: 'autorun',
      summary: `AUTORUN NUDGE #${autorun.nudgeCount}/${autorun.maxConsecutiveNudges}: 项目处于空闲且未收敛，请立即推进下一波或调用 autorun finish 收口`,
      fallbackText: `[AUTORUN NUDGE #${autorun.nudgeCount}/${autorun.maxConsecutiveNudges}] 检测到项目处于空闲（无在跑 GPU/任务）且尚未收敛（波次 ${autorun.waveCount}/${autorun.maxWaves}）。请立即检查最新进展并启动下一波实验/任务；若已满足收敛条件或达到平台期，请调用 \`fmuxctl team autorun finish --project ${projectId} --outcome converged|plateau --evidence <path> "<晨报摘要>"\` 优雅收口。\n${DELEGATE_FIRST_REMINDER}`,
    }).catch(() => {});
    return { action: 'nudged', nudgeCount: autorun.nudgeCount };
  }

  // ---- Standalone / Non-Lead Session AUTORUN (Universal Support for Any Non-Shell Session) ----

  resolveSessionForAutorun(sessionRef) {
    if (!sessionRef) throw new TeamError(400, '必须指定会话标识 (--session)。');
    const live = (typeof sessionRef === 'object' && sessionRef.key)
      ? sessionRef
      : this.findLiveSessionByIdOrRef(String(sessionRef), { allowFuzzy: true });
    if (!live) throw new TeamError(404, `找不到会话: ${sessionRef}`);
    if (live.kind === 'shell') throw new TeamError(400, 'Shell 会话不支持 AUTORUN 自治模式。');
    const sid = sessionProjectIdentity(live);
    const found = this.resolveTeamForSession(live);
    const isProjectSupervisor = Boolean(found?.team?.supervisorId && this.syncSupervisorIdIfDrifted(found.projectId, found.team, live, sid));
    return { live, sid, found, isProjectSupervisor };
  }

  getSessionAutorunState(session) {
    if (!session || session.kind === 'shell') return null;
    const sid = sessionProjectIdentity(session);
    const found = this.resolveTeamForSession(session);
    if (found?.team?.supervisorId && this.syncSupervisorIdIfDrifted(found.projectId, found.team, session, sid)) {
      return {
        scope: 'project',
        projectId: found.projectId,
        ...normalizeAutorunState(found.team.autorun),
      };
    }
    const raw = sid ? this.data.sessionAutoruns?.[sid] : null;
    if (!raw) return null;
    const norm = normalizeAutorunState(raw);
    if (norm.state === 'off' && !norm.stopReason && !norm.digestPath) return null;
    return {
      scope: 'session',
      sessionId: sid,
      sessionName: session.name || '',
      ...norm,
    };
  }

  sessionAutorunStatus(sessionRef) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (isProjectSupervisor && found?.projectId) {
      return { ...this.autorunStatus(found.projectId), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, autorun };
  }

  async startSessionAutorun(sessionRef, {
    goal = '',
    hours = DEFAULT_AUTORUN_HOURS,
    maxWaves = DEFAULT_AUTORUN_MAX_WAVES,
    metricName = '',
    direction = 'min',
    targetValue = null,
    minDelta = 0.001,
    plateauPatience = 2,
    idleNudgeMs = null,
    maxConsecutiveNudges = null,
    trainingHeartbeatMs = null,
    maxAutoHandoffs = 3,
    scope = 'auto',
  } = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (scope !== 'session' && isProjectSupervisor && found?.projectId) {
      const res = await this.startAutorun(found.projectId, {
        goal, hours, maxWaves, metricName, direction, targetValue, minDelta, plateauPatience,
        idleNudgeMs, maxConsecutiveNudges, trainingHeartbeatMs, maxAutoHandoffs,
      });
      return { ...res, scope: 'project' };
    }
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new TeamError(400, '启动 AUTORUN 必须提供收敛目标 (--goal)。');
    const cleanMetric = String(metricName || '').trim();
    const numHours = Math.max(0.1, Math.min(24, Number(hours) || DEFAULT_AUTORUN_HOURS));
    const numWaves = Math.max(1, Math.min(30, Math.floor(Number(maxWaves) || DEFAULT_AUTORUN_MAX_WAVES)));
    const numTarget = (targetValue !== null && targetValue !== undefined && targetValue !== '') ? Number(targetValue) : null;
    if (cleanMetric && (numTarget === null || !Number.isFinite(numTarget))) {
      throw new TeamError(400, '指标模式（指定了 --metric-name）必须同时提供数值型 --target。');
    }
    const now = Date.now();
    const autorun = defaultAutorunState();
    autorun.enabled = true;
    autorun.state = 'running';
    autorun.mode = cleanMetric ? 'metric' : 'engineering';
    autorun.goal = cleanGoal.slice(0, 1200);
    autorun.metricName = cleanMetric;
    autorun.metricDirection = (String(direction || '').toLowerCase() === 'max' || String(direction || '').toLowerCase() === 'higher') ? 'max' : 'min';
    autorun.targetValue = numTarget;
    autorun.minDelta = Math.max(0, Number(minDelta) || 0.001);
    autorun.plateauPatience = Math.max(1, Math.min(10, Math.floor(Number(plateauPatience) || 2)));
    autorun.startedAt = now;
    autorun.updatedAt = now;
    autorun.deadlineAt = now + Math.round(numHours * 3600 * 1000);
    autorun.maxWaves = numWaves;
    if (Number.isFinite(Number(idleNudgeMs)) && idleNudgeMs !== null) autorun.idleNudgeMs = Math.max(100, Number(idleNudgeMs));
    if (Number.isFinite(Number(maxConsecutiveNudges)) && maxConsecutiveNudges !== null) autorun.maxConsecutiveNudges = Math.max(1, Math.min(20, Math.floor(Number(maxConsecutiveNudges))));
    if (Number.isFinite(Number(trainingHeartbeatMs)) && trainingHeartbeatMs !== null) autorun.trainingHeartbeatMs = Math.max(100, Number(trainingHeartbeatMs));
    autorun.maxAutoHandoffs = Math.max(0, Math.min(10, Math.floor(Number(maxAutoHandoffs) ?? 3)));
    if (!this.data.sessionAutoruns || typeof this.data.sessionAutoruns !== 'object') this.data.sessionAutoruns = {};
    this.data.sessionAutoruns[sid] = autorun;
    this.changed(found?.projectId || '');

    const proto = buildSessionAutorunProtocol(autorun, live);
    if (proto) {
      await this.deliver(live, proto).catch(() => {});
    }
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, autorun };
  }

  pauseSessionAutorun(sessionRef, { reason = 'manual_pause', scope = 'auto' } = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...this.pauseAutorun(found.projectId, { reason }), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    if (autorun.state === 'running') {
      autorun.state = 'paused';
      autorun.enabled = false;
      autorun.stopReason = String(reason || 'manual_pause');
      autorun.updatedAt = Date.now();
      this.data.sessionAutoruns[sid] = autorun;
      this.changed(found?.projectId || '');
    }
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, autorun };
  }

  async updateSessionAutorun(sessionRef, patch = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (patch.scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...(await this.updateAutorun(found.projectId, patch)), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    if (autorun.state !== 'running' && autorun.state !== 'paused') {
      throw new TeamError(409, `会话 AUTORUN 当前状态为 ${autorun.state}，仅 running / paused 状态可修改目标。`);
    }
    const now = Date.now();
    const changes = this.applyAutorunPatch(autorun, patch, now);
    autorun.updatedAt = now;
    this.data.sessionAutoruns[sid] = autorun;
    this.changed(found?.projectId || '');
    if (autorun.state === 'running') {
      const proto = buildSessionAutorunProtocol(autorun, live);
      if (proto) {
        await this.deliver(live, `[AUTORUN UPDATED] 人类已更新本会话 AUTORUN 目标/参数（保留原波次 ${autorun.waveCount}/${autorun.maxWaves}）：\n${proto}`).catch(() => {});
      }
    }
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, changes, autorun };
  }

  async resumeSessionAutorun(sessionRef, patch = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (patch.scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...(await this.resumeAutorun(found.projectId, patch)), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    if (autorun.state !== 'paused') {
      throw new TeamError(409, `会话 AUTORUN 当前状态为 ${autorun.state}，仅 paused 状态可恢复。`);
    }
    const now = Date.now();
    const changes = this.applyAutorunPatch(autorun, patch, now);
    if (!autorun.deadlineAt || autorun.deadlineAt <= now) {
      autorun.deadlineAt = now + DEFAULT_AUTORUN_HOURS * 3600 * 1000;
    }
    autorun.state = 'running';
    autorun.enabled = true;
    autorun.stopReason = '';
    autorun.nudgeCount = 0;
    autorun.updatedAt = now;
    this.data.sessionAutoruns[sid] = autorun;
    this.changed(found?.projectId || '');

    const proto = buildSessionAutorunProtocol(autorun, live);
    if (proto) {
      const note = changes.length ? `（已更新：${changes.join(' · ')}；保留原波次进度）` : '';
      await this.deliver(live, `[AUTORUN RESUMED]${note}\n${proto}`).catch(() => {});
    }
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, changes, autorun };
  }

  async stopSessionAutorun(sessionRef, { reason = 'manual_stop', scope = 'auto' } = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...(await this.stopAutorun(found.projectId, { reason })), scope: 'project' };
    }
    return this.finalizeSessionAutorun(sid, 'stopped', String(reason || 'manual_stop'), { live, found });
  }

  async recordSessionAutorunWave(sessionRef, {
    waveId = '',
    summary = '',
    evidence = '',
    metricValue = null,
    scope = 'auto',
  } = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...(await this.recordAutorunWave(found.projectId, { waveId, summary, evidence, metricValue })), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    if (autorun.state !== 'running') {
      throw new TeamError(409, `会话 AUTORUN 当前未处于 running 状态 (${autorun.state})，无法上报波次。`);
    }
    const cleanWaveId = String(waveId || '').trim();
    if (!cleanWaveId) throw new TeamError(400, '上报波次必须提供 --wave-id <id>。');
    const rootDir = live.cwd || (found?.projectId ? this.projectStore?.get?.(found.projectId)?.rootCwd : '') || '';
    const evCheck = validateProjectEvidencePath(rootDir, evidence);

    let evalRecordId = '';
    let verifiedValue = null;
    if (autorun.mode === 'metric') {
      const parsed = extractEvalRecordAndMetric(evCheck.realPath, autorun.metricName);
      evalRecordId = parsed.evalRecordId;
      verifiedValue = parsed.verifiedValue;
      if (metricValue !== null && metricValue !== undefined && metricValue !== '') {
        const claimed = Number(metricValue);
        if (!Number.isFinite(claimed) || Math.abs(claimed - verifiedValue) > 1e-6) {
          throw new TeamError(400, `自报指标值 (${metricValue}) 与评测产物内真实值 (${verifiedValue}) 不一致，已拒绝。`);
        }
      }
    }

    const existingByWave = autorun.waves.find((w) => w && w.waveId === cleanWaveId);
    if (existingByWave) {
      const sameRecord = autorun.mode !== 'metric'
        || (existingByWave.evalRecordId === evalRecordId && Math.abs(Number(existingByWave.verifiedValue) - Number(verifiedValue)) <= 1e-6);
      if (sameRecord) {
        return { ok: true, idempotent: true, scope: 'session', sessionId: sid, wave: existingByWave, autorun };
      }
      throw new TeamError(409, `波次 ${cleanWaveId} 已存在且数值/记录身份冲突。`);
    }
    if (autorun.mode === 'metric' && evalRecordId) {
      const dupRec = autorun.waves.find((w) => w && w.evalRecordId === evalRecordId);
      if (dupRec) {
        throw new TeamError(409, `评测记录 ${evalRecordId} 已在波次 ${dupRec.waveId} 中记账，拒绝重复计波。`);
      }
    }

    const now = Date.now();
    let improved = false;
    if (autorun.mode === 'metric') {
      const delta = computeMetricImprovement(autorun.bestVerifiedValue, verifiedValue, autorun.metricDirection);
      if (autorun.bestVerifiedValue === null || delta >= autorun.minDelta) {
        autorun.bestVerifiedValue = verifiedValue;
        autorun.noGainStreak = 0;
        improved = true;
      } else {
        autorun.noGainStreak = (autorun.noGainStreak || 0) + 1;
      }
    }

    const waveRec = {
      waveId: cleanWaveId,
      evalRecordId,
      evidenceRel: evCheck.relativePath,
      evidencePath: evCheck.realPath,
      verifiedValue,
      improved,
      summary: String(summary || '').trim().slice(0, 600),
      ts: now,
    };
    autorun.waves.push(waveRec);
    autorun.waveCount = autorun.waves.length;
    autorun.updatedAt = now;
    this.data.sessionAutoruns[sid] = autorun;
    this.changed(found?.projectId || '');

    if (autorun.mode === 'metric' && isMetricTargetMet(verifiedValue, autorun.targetValue, autorun.metricDirection)) {
      const fin = await this.finalizeSessionAutorun(sid, 'converged', `指标 ${autorun.metricName}=${verifiedValue} 已达标 (目标 ${autorun.targetValue})`, { live, found });
      return { ...fin, wave: waveRec };
    }
    if (autorun.mode === 'metric' && autorun.waves.length >= autorun.plateauPatience && autorun.noGainStreak >= autorun.plateauPatience) {
      const fin = await this.finalizeSessionAutorun(sid, 'plateau', `连续 ${autorun.noGainStreak} 个独立已核验波次未达最小改善 (${autorun.minDelta})`, { live, found });
      return { ...fin, wave: waveRec };
    }
    if (autorun.waveCount >= autorun.maxWaves) {
      const fin = await this.finalizeSessionAutorun(sid, 'max_waves', `已达最大波次上限 (${autorun.waveCount}/${autorun.maxWaves})`, { live, found });
      return { ...fin, wave: waveRec };
    }
    return { ok: true, scope: 'session', sessionId: sid, sessionName: live.name, wave: waveRec, autorun };
  }

  async finishSessionAutorun(sessionRef, {
    outcome = 'converged',
    summary = '',
    evidence = '',
    metricValue = null,
    scope = 'auto',
  } = {}) {
    const { live, sid, found, isProjectSupervisor } = this.resolveSessionForAutorun(sessionRef);
    if (scope !== 'session' && isProjectSupervisor && found?.projectId) {
      return { ...(await this.finishAutorun(found.projectId, { outcome, summary, evidence, metricValue })), scope: 'project' };
    }
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    if (autorun.state !== 'running' && autorun.state !== 'paused') {
      throw new TeamError(409, `会话 AUTORUN 当前状态为 ${autorun.state}，无需重复结束。`);
    }
    const out = String(outcome || 'converged').trim().toLowerCase();
    if (!['converged', 'plateau', 'hard_block', 'stopped'].includes(out)) {
      throw new TeamError(400, `无效的 finish outcome: ${outcome}（可选 converged | plateau | hard_block | stopped）`);
    }
    const rootDir = live.cwd || (found?.projectId ? this.projectStore?.get?.(found.projectId)?.rootCwd : '') || '';
    if (out === 'converged') {
      const evCheck = validateProjectEvidencePath(rootDir, evidence);
      if (autorun.mode === 'metric') {
        const parsed = extractEvalRecordAndMetric(evCheck.realPath, autorun.metricName);
        if (metricValue !== null && metricValue !== undefined && metricValue !== '' && Math.abs(Number(metricValue) - parsed.verifiedValue) > 1e-6) {
          throw new TeamError(400, `finish 自报值 (${metricValue}) 与产物真值 (${parsed.verifiedValue}) 不一致。`);
        }
        if (!isMetricTargetMet(parsed.verifiedValue, autorun.targetValue, autorun.metricDirection)) {
          throw new TeamError(400, `指标 ${autorun.metricName}=${parsed.verifiedValue} 尚未达到收敛目标 (${autorun.metricDirection} ${autorun.targetValue})，拒绝宣称 converged。`);
        }
        autorun.bestVerifiedValue = parsed.verifiedValue;
      }
    } else if (out === 'plateau') {
      if (autorun.waves.length < autorun.plateauPatience || (autorun.noGainStreak || 0) < autorun.plateauPatience) {
        throw new TeamError(400, `拒绝提前宣称 plateau：需至少 ${autorun.plateauPatience} 个独立已核验波次且连续无改善 >= ${autorun.plateauPatience}。`);
      }
    }
    return this.finalizeSessionAutorun(sid, out, String(summary || '').trim() || `会话报告 ${out}`, { live, found });
  }

  async finalizeSessionAutorun(sid, nextState, stopReason = '', { live = null, found = null } = {}) {
    const sess = live || this.findLiveSessionByIdOrRef(sid, { allowFuzzy: false });
    const teamCtx = found || (sess ? this.resolveTeamForSession(sess) : null);
    const autorun = normalizeAutorunState(this.data.sessionAutoruns?.[sid]);
    const now = Date.now();
    autorun.state = AUTORUN_STATES.has(nextState) ? nextState : 'stopped';
    autorun.enabled = false;
    autorun.stopReason = String(stopReason || '').trim().slice(0, 600);
    autorun.stoppedAt = now;
    autorun.updatedAt = now;

    const gpuSnap = this.gpuRegistry?.snapshot?.() || null;
    const trainInfo = detectSessionTrainingStatus({ session: sess, gpuSnapshot: gpuSnap, now });
    const proj = teamCtx?.projectId ? this.projectStore?.get?.(teamCtx.projectId) : null;
    const digest = writeMorningDigest({
      project: proj,
      team: null,
      autorun,
      gpuLeases: [...trainInfo.activeLeases, ...trainInfo.staleLeases],
      sessionName: sess?.name || sid,
      digestRoot: sess?.cwd || proj?.rootCwd || '',
    });
    autorun.digestPath = digest.digestPath || '';
    if (!this.data.sessionAutoruns || typeof this.data.sessionAutoruns !== 'object') this.data.sessionAutoruns = {};
    this.data.sessionAutoruns[sid] = autorun;
    this.changed(teamCtx?.projectId || '');
    return { ok: true, scope: 'session', sessionId: sid, sessionName: sess?.name || sid, autorun, digestPath: autorun.digestPath };
  }

  async runSessionAutorunWatchdog(sid, { now = Date.now(), liveAll = null, filterProjectId = '' } = {}) {
    const rawAr = this.data.sessionAutoruns?.[sid];
    if (!rawAr) return null;
    const autorun = normalizeAutorunState(rawAr);
    this.data.sessionAutoruns[sid] = autorun;
    if (autorun.state !== 'running') return null;

    const sessions = liveAll || this.liveSessions();
    const sess = sessions.find((s) => s && sessionProjectIdentity(s) === sid) || this.findLiveSessionByIdOrRef(sid, { allowFuzzy: false });
    if (!sess) return null;
    const found = this.resolveTeamForSession(sess);
    if (filterProjectId && found?.projectId !== filterProjectId) return null;
    if (this.handoffGuard?.(sess)) return { action: 'handing_off' };

    if (autorun.deadlineAt > 0 && now >= autorun.deadlineAt) {
      await this.finalizeSessionAutorun(sid, 'deadline', `已到达设定截止时间 (${new Date(autorun.deadlineAt).toISOString()})`, { live: sess, found });
      return { action: 'deadline' };
    }
    if (autorun.waveCount >= autorun.maxWaves) {
      await this.finalizeSessionAutorun(sid, 'max_waves', `已达到最大波次上限 (${autorun.waveCount}/${autorun.maxWaves})`, { live: sess, found });
      return { action: 'max_waves' };
    }

    const gpuSnap = this.gpuRegistry?.snapshot?.() || null;
    const trainInfo = detectSessionTrainingStatus({ session: sess, gpuSnapshot: gpuSnap, now });
    const gitInfo = await readGitHeadSummary(sess.cwd || '');
    const progressSig = computeObjectiveProgressSig({
      gitHeadSha: gitInfo.headSha,
      dirtyCount: gitInfo.dirtyCount,
      autorun,
      activeGpuJobIds: trainInfo.activeGpuJobIds,
    });
    const progressed = Boolean(autorun.lastProgressSig && progressSig !== autorun.lastProgressSig);
    if (!autorun.lastProgressSig || progressed) {
      autorun.lastProgressSig = progressSig;
      if (progressed) {
        autorun.nudgeCount = 0;
        autorun.lastProgressAt = now;
        autorun.lastTrainingHeartbeatAt = now;
        autorun.updatedAt = now;
        this.save();
      }
    }

    if (trainInfo.busyTraining) {
      const hbInterval = Math.max(100, Number(autorun.trainingHeartbeatMs) || 25 * 60 * 1000);
      const lastHb = Number(autorun.lastTrainingHeartbeatAt || autorun.startedAt || 0);
      if (now - lastHb >= hbInterval) {
        autorun.lastTrainingHeartbeatAt = now;
        autorun.updatedAt = now;
        this.save();
        await this.deliver(
          sess,
          `[TRAINING SUPERVISION HEARTBEAT] 当前处于 BUSY_TRAINING（活跃 GPU：${trainInfo.activeGpuJobIds.join(', ') || '后台计算'}）。本提醒不计入 STUCK 惩罚，请核查作业存活、GPU Util ≥85%、收敛早停/中间 ckpt 先行并并行准备下一步评测代码。`,
        ).catch(() => {});
        return { action: 'training_heartbeat' };
      }
      return { action: 'busy_training' };
    }

    if (!isSupervisorPassivelyIdle(sess)) {
      return { action: 'active' };
    }

    if (typeof this.autorunHandoffTrigger === 'function' && (autorun.handoffCount || 0) < (autorun.maxAutoHandoffs ?? 3)) {
      const hoRes = await this.autorunHandoffTrigger(sess).catch(() => null);
      if (hoRes) return { action: 'handoff_triggered' };
    }

    const idleAnchor = Math.max(
      Number(sess.statusSince || 0),
      Number(autorun.lastNudgeAt || 0),
      Number(autorun.lastProgressAt || 0),
      Number(autorun.startedAt || 0),
    );
    const idleThreshold = Math.max(100, Number(autorun.idleNudgeMs) || 3 * 60 * 1000);
    if (now - idleAnchor < idleThreshold) return { action: progressed ? 'progressed' : 'waiting_idle' };

    autorun.nudgeCount = (autorun.nudgeCount || 0) + 1;
    autorun.lastNudgeAt = now;
    autorun.updatedAt = now;
    if (autorun.nudgeCount >= (autorun.maxConsecutiveNudges || 3)) {
      await this.finalizeSessionAutorun(
        sid,
        'stuck',
        `连续 ${autorun.nudgeCount} 次 AUTORUN NUDGE 后外部客观进展指纹无变化，触发防空转 StuckDetector 熔断停机`,
        { live: sess, found },
      );
      return { action: 'stuck' };
    }
    this.save();
    await this.deliver(
      sess,
      `[AUTORUN NUDGE #${autorun.nudgeCount}/${autorun.maxConsecutiveNudges}] 检测到当前会话处于空闲且尚未收口（波次 ${autorun.waveCount}/${autorun.maxWaves}，目标：${oneLine(autorun.goal, 140)}）。请继续推进下一阶段验证/实现；若已达成目标或进入平台期，请调用 \`fmuxctl autorun finish --session ${sess.name} --outcome converged|plateau --evidence <path> "<晨报摘要>"\` 优雅收口。`,
    ).catch(() => {});
    return { action: 'nudged', nudgeCount: autorun.nudgeCount };
  }

  async dispatchSessionAutorun(sessionRef, action = 'status', params = {}) {
    const op = String(action || 'status').trim().toLowerCase();
    if (op === 'status') return this.sessionAutorunStatus(sessionRef);
    if (op === 'start') return this.startSessionAutorun(sessionRef, params);
    if (op === 'pause') return this.pauseSessionAutorun(sessionRef, params);
    if (op === 'update') return this.updateSessionAutorun(sessionRef, params);
    if (op === 'resume') return this.resumeSessionAutorun(sessionRef, params);
    if (op === 'stop') return this.stopSessionAutorun(sessionRef, params);
    if (op === 'wave') return this.recordSessionAutorunWave(sessionRef, params);
    if (op === 'finish') return this.finishSessionAutorun(sessionRef, params);
    throw new TeamError(400, `unknown autorun action: ${op} (use status|start|pause|resume|stop|wave|finish)`);
  }

  _groupLiveSessionsByProject(liveList = null) {
    const all = Array.isArray(liveList) ? liveList : this.liveSessions();
    const grouped = new Map();
    for (const sess of all) {
      if (!sess || sess.kind === 'shell' || sess.dormant) continue;
      const sid = sessionProjectIdentity(sess);
      if (!sid) continue;
      let pid = '';
      if (!this.isSessionExplicitlyDetached(sid)) {
        if (this.projectStore?.resolveForSession) {
          pid = this.projectStore.resolveForSession(sess)?.projectId || '';
        }
        if (!pid) {
          for (const [teamId, team] of Object.entries(this.data.teams || {})) {
            if (team && (team.supervisorId === sid || team.members?.[sid])) {
              pid = teamId;
              break;
            }
          }
        }
      }
      if (!pid) continue;
      if (!grouped.has(pid)) grouped.set(pid, []);
      grouped.get(pid).push(sess);
    }
    return grouped;
  }

  snapshotAllSummary() {
    return this._withProjectSnapshotContext((ctx) => {
      const projects = this.allProjects();
      const liveAll = this.liveSessions();
      ctx.liveSessions = liveAll;
      const grouped = this._groupLiveSessionsByProject(liveAll);
      const out = {};
      for (const p of projects) {
        out[p.id] = this.snapshotProjectSummary(p.id, { liveSessions: grouped.get(p.id) || [] });
      }
      return out;
    });
  }

  snapshotAll() {
    return this._withProjectSnapshotContext((ctx) => {
      const projects = this.allProjects();
      const liveAll = this.liveSessions();
      ctx.liveSessions = liveAll;
      const grouped = this._groupLiveSessionsByProject(liveAll);
      const out = {};
      for (const p of projects) {
        out[p.id] = this.snapshotProject(p.id, { liveSessions: grouped.get(p.id) || [] });
      }
      return out;
    });
  }

  snapshotAllProjects() {
    return this.snapshotAll();
  }

  // Per-session lightweight metadata attached to every session in WebMUX `/api/state`
  sessionBadge(session) {
    const found = this.resolveTeamForSession(session);
    if (!found) return null;
    const { projectId, team, sid } = found;
    const isSupervisor = this.syncSupervisorIdIfDrifted(projectId, team, session, sid);
    const member = team.members?.[sid] || null;
    const supLive = team.supervisorId ? this.findLiveSessionByIdOrRef(team.supervisorId) : null;
    const activeTask = (!isSupervisor && team.tasks)
      ? (team.tasks.find((t) => t.id === member?.lastAssignedTaskId && t.status !== 'done' && t.status !== 'cancelled')
        || team.tasks.find((t) => t.assigneeId === sid && t.status !== 'done' && t.status !== 'cancelled')
        || null)
      : null;
    if (!team.supervisorId && !member && !activeTask) return null;
    const spawnedBy = member?.spawnedBy === 'supervisor' ? 'supervisor' : 'user';
    const discussing = this.findActiveCouncilForSession(team, sid);
    const escalatedCouncil = this.findEscalatedCouncilForSession(team, sid);
    const pendingEscalation = this.findPendingEscalationForSession(team, sid, session.name, activeTask?.id || '');
    return {
      projectId,
      isSupervisor,
      isReviewer: Boolean(!isSupervisor && member?.isReviewer),
      discussing,
      escalatedCouncil,
      pendingEscalation,
      role: isSupervisor ? 'Supervisor' : (member?.role || 'Worker'),
      spawnedBy,
      ephemeral: Boolean(!isSupervisor && spawnedBy === 'supervisor'),
      humanTakeover: Boolean(!isSupervisor && member?.humanTakeover),
      autoDispatch: team.autoDispatch !== false,
      supervisorKey: supLive?.key || '',
      supervisorName: supLive?.name || team.supervisorId || '',
      activeTaskId: activeTask?.id || '',
      activeTaskTitle: activeTask?.title || '',
      activeTaskStatus: activeTask?.status || '',
      openEscalations: (team.escalations || []).filter((e) => !e.resolved).length,
    };
  }
}
