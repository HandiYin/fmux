import fs from 'node:fs';
import { runningTasks } from '../agy-tasks.mjs';
import { resolveDeepSeekKey } from '../highlight.mjs';
import { readTailSlice } from '../jsonl.mjs';
import { log, oneLine } from '../util.mjs';

const WARM_TURNS = 35;
const HIGH_TURNS = 65;
const CRITICAL_TURNS = 90;
const WARM_BYTES = 12 * 1024 * 1024;
const HIGH_BYTES = 32 * 1024 * 1024;
const HIGH_BYTES_MIN_TURNS = 25;

export const DEFAULT_SOFT_CONTEXT_CAP = 600_000;
export const DEFAULT_WARM_RATIO = 0.45;
export const DEFAULT_HIGH_RATIO = 0.65;
export const DEFAULT_CRITICAL_RATIO = 0.78;
const USAGE_STALE_MS = 30 * 60 * 1000;
const USAGE_STALE_GROWTH_BYTES = 256 * 1024;
const TAIL_USAGE_BYTES = 64 * 1024;

// Resolve effective context window per engine/model with soft degradation cap for 1M-window models.
export function resolveEffectiveWindow(kind = '', model = '', nativeWindow = 0, { softCap = DEFAULT_SOFT_CONTEXT_CAP } = {}) {
  const k = String(kind || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  const cap = Math.max(64_000, Number(softCap) || DEFAULT_SOFT_CONTEXT_CAP);
  if (nativeWindow && Number(nativeWindow) > 0) {
    return Math.min(Number(nativeWindow), cap);
  }
  if (k === 'agy' || /gemini/.test(m)) {
    return Math.min(1_000_000, cap);
  }
  if (k === 'claude' || /claude|opus|sonnet|haiku/.test(m)) {
    if (/\[1m\]|1m\b/.test(m)) return Math.min(1_000_000, cap);
    return 200_000;
  }
  if (k === 'codex' || /gpt-|codex|o3|o4/.test(m)) {
    return 200_000;
  }
  return 0;
}

// Parse the latest valid token usage entry from the tail 64KB of a transcript file.
// Strictly follows verified per-engine semantics (zero double-counting, zero under-counting):
//   - agy:    input_tokens + cache_read_tokens
//   - claude: input_tokens + cache_creation_input_tokens + cache_read_input_tokens
//   - codex:  last_token_usage.input_tokens (already includes cached_input_tokens)
export function readTailContextUsage(kind = '', transcriptFile = '', modelHint = '') {
  if (!transcriptFile) return null;
  const tail = readTailSlice(transcriptFile, TAIL_USAGE_BYTES);
  if (!tail) return null;
  const k = String(kind || '').toLowerCase();
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || raw[0] !== '{') continue;
    let d;
    try { d = JSON.parse(raw); } catch { continue; }
    if (!d || typeof d !== 'object') continue;
    if ((k === 'agy' || !k) && d.type === 'PLANNER_RESPONSE') {
      const inTok = Number(d.input_tokens) || 0;
      const crTok = Number(d.cache_read_tokens) || 0;
      if (inTok > 0 || crTok > 0) {
        return {
          engine: 'agy',
          model: d.model || modelHint || '',
          contextTokens: inTok + crTok,
          modelContextWindow: 0,
          source: 'tail',
        };
      }
    }
    if ((k === 'claude' || !k) && d.type === 'assistant' && d.message?.usage) {
      const u = d.message.usage;
      const total = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
      if (total > 0) {
        return {
          engine: 'claude',
          model: d.message?.model || modelHint || '',
          contextTokens: total,
          modelContextWindow: 0,
          source: 'tail',
        };
      }
    }
    if ((k === 'codex' || !k) && d.type === 'event_msg' && d.payload?.type === 'token_count' && d.payload?.info?.last_token_usage) {
      const ctxTok = Number(d.payload.info.last_token_usage.input_tokens) || 0;
      if (ctxTok > 0) {
        return {
          engine: 'codex',
          model: modelHint || '',
          contextTokens: ctxTok,
          modelContextWindow: Number(d.payload.info.model_context_window) || 0,
          source: 'tail',
        };
      }
    }
  }
  return null;
}

export function computeSessionHealth(session, turnsEntry = null, {
  softCap = DEFAULT_SOFT_CONTEXT_CAP,
  warmRatio = DEFAULT_WARM_RATIO,
  highRatio = DEFAULT_HIGH_RATIO,
  criticalRatio = DEFAULT_CRITICAL_RATIO,
  now = Date.now(),
} = {}) {
  let fileBytes = 0;
  if (session?.transcript) {
    try { fileBytes = fs.statSync(session.transcript).size; } catch {}
  }
  const omittedTurns = Number(turnsEntry?.omittedTurns || 0);
  const visibleTurns = Array.isArray(turnsEntry?.turns) ? turnsEntry.turns.length : 0;
  const turnCount = visibleTurns + omittedTurns;

  // Prefer live monotonically-updated session.contextUsage if fresh and matching transcript path;
  // otherwise fall back to fast 64KB tail scan.
  let usage = null;
  let tokenSource = 'none';
  const liveUsage = session?.contextUsage;
  if (liveUsage && Number(liveUsage.contextTokens) > 0) {
    const pathMatches = !liveUsage.transcriptPath || !session?.transcript || liveUsage.transcriptPath === session.transcript;
    const ageMs = liveUsage.updatedAt ? Math.max(0, now - Number(liveUsage.updatedAt)) : 0;
    const grewBytes = fileBytes > 0 && Number(liveUsage.fileSizeAtRead) > 0
      ? Math.max(0, fileBytes - Number(liveUsage.fileSizeAtRead))
      : 0;
    const isStale = ageMs > USAGE_STALE_MS && grewBytes > USAGE_STALE_GROWTH_BYTES;
    if (pathMatches && !isStale) {
      usage = liveUsage;
      tokenSource = 'live';
    }
  }
  if (!usage && session?.transcript) {
    const tailed = readTailContextUsage(session.kind, session.transcript, session.model || '');
    if (tailed) {
      usage = tailed;
      tokenSource = 'tail';
    }
  }

  const contextTokens = usage ? Number(usage.contextTokens) || 0 : null;
  const effectiveWindow = usage
    ? resolveEffectiveWindow(usage.engine || session?.kind, usage.model || session?.model, usage.modelContextWindow || 0, { softCap })
    : 0;
  const ratio = (contextTokens !== null && effectiveWindow > 0) ? (contextTokens / effectiveWindow) : null;

  let pressure = 'ok';
  if (ratio !== null) {
    if (ratio >= criticalRatio) pressure = 'critical';
    else if (ratio >= highRatio) pressure = 'high';
    else if (ratio >= warmRatio) pressure = 'warm';
  } else {
    // Explicit fallback when engine does not expose token usage or window is unknown.
    if (turnCount >= CRITICAL_TURNS) {
      pressure = 'critical';
    } else if (turnCount >= HIGH_TURNS || (fileBytes >= HIGH_BYTES && turnCount >= HIGH_BYTES_MIN_TURNS)) {
      pressure = 'high';
    } else if (turnCount >= WARM_TURNS || fileBytes >= WARM_BYTES || omittedTurns > 0) {
      pressure = 'warm';
    }
  }

  return {
    turnCount,
    fileBytes,
    omittedTurns,
    contextTokens,
    effectiveWindow: effectiveWindow || null,
    ratio,
    tokenSource,
    pressure,
  };
}

export function suggestSuccessorName(baseName, takenNames = new Set()) {
  const clean = String(baseName || 'unit').trim();
  const match = clean.match(/^(.+?)[-_]?v?(\d+)$/i);
  const stem = (match ? match[1] : clean).replace(/[-_]+$/, '').slice(0, 38) || 'unit';
  let ver = match ? Number(match[2]) + 1 : 2;
  for (let i = 0; i < 30; i++) {
    const cand = `${stem}-v${ver + i}`;
    if (!takenNames.has(cand)) return cand;
  }
  return `${stem.slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
}

function buildConversationDigest(session, turns = []) {
  const list = Array.isArray(turns) ? turns : [];
  const recent = list.slice(-14);
  const lines = [];
  lines.push(`Session: ${session?.name || 'unknown'} (${session?.kind || 'agent'})`);
  if (session?.cwd) lines.push(`CWD: ${session.cwd}`);
  if (session?.title) lines.push(`Title: ${session.title}`);
  const activeBg = runningTasks(session);
  if (activeBg.length) {
    lines.push(`Running background tasks: ${activeBg.map((t) => `${t.shortId} (${oneLine(t.description, 80)})`).join('; ')}`);
  }
  const toolFiles = new Set();
  for (const t of recent) {
    for (const tool of t.tools || []) {
      const sum = String(tool.summary || '').trim();
      if (sum && (tool.name?.includes('file') || tool.name?.includes('edit') || /\.[a-z0-9]{1,6}\b/i.test(sum))) {
        toolFiles.add(`${tool.name}: ${oneLine(sum, 70)}`);
      }
    }
  }
  if (toolFiles.size) {
    lines.push(`Recent touched files / actions:\n${[...toolFiles].slice(-12).map((x) => `- ${x}`).join('\n')}`);
  }
  lines.push('\nRecent turns:');
  for (let i = 0; i < recent.length; i++) {
    const t = recent[i];
    const prompt = oneLine(t.prompt || '', 260);
    const reply = (t.texts || []).join('\n').trim();
    const replyClip = reply.length > 900 ? `${reply.slice(0, 520)}\n...\n${reply.slice(-340)}` : reply;
    lines.push(`--- Turn ${i + 1} ---`);
    if (prompt) lines.push(`User: ${prompt}`);
    if (replyClip) lines.push(`Assistant: ${replyClip}`);
  }
  return lines.join('\n').slice(0, 18000);
}

export function buildLocalHandoffBrief(session, { project = null, turns = [], gitInfo = null } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const recent = list.slice(-8);
  const lastPrompts = recent.map((t) => oneLine(t.prompt || '', 140)).filter(Boolean);
  const lastReply = [...recent].reverse().find((t) => t.texts?.length)?.texts.at(-1)?.trim() || session?.lastText || '';
  const touched = [];
  const seen = new Set();
  for (const t of list.slice(-15)) {
    for (const tool of t.tools || []) {
      const s = oneLine(`${tool.name}${tool.summary ? ` · ${tool.summary}` : ''}`, 90);
      if (!seen.has(s)) { seen.add(s); touched.push(s); }
    }
  }
  const bg = runningTasks(session);
  const parts = [];
  parts.push(`## 交接来源`);
  parts.push(`- 原会话：\`${session?.name || ''}\`${project ? ` · 所属项目：**${project.name}**` : ''}`);
  if (session?.cwd) parts.push(`- 工作目录：\`${session.cwd}\`${gitInfo?.isGit && gitInfo.branch ? `（分支 \`${gitInfo.branch}\`${gitInfo.dirty ? `，${gitInfo.dirty} 处未提交变更` : ''}）` : ''}`);
  parts.push(`- 历史长度：共 ${list.length} 轮对话`);

  parts.push(`\n## 最近目标与任务脉络`);
  if (lastPrompts.length) {
    parts.push(lastPrompts.slice(-5).map((p, i) => `${i + 1}. ${p}`).join('\n'));
  } else {
    parts.push('- （无明确历史提问记录）');
  }

  parts.push(`\n## 最新阶段性结论 / 状态`);
  parts.push(lastReply ? lastReply.slice(0, 1400) : '（原会话暂无最终文本回复）');

  if (touched.length) {
    parts.push(`\n## 近期关键操作与涉及文件`);
    parts.push(touched.slice(-8).map((x) => `- ${x}`).join('\n'));
  }
  if (bg.length) {
    parts.push(`\n## 仍在后台运行的任务（注意勿重复启动）`);
    parts.push(bg.map((t) => `- ${t.shortId}: ${oneLine(t.description, 100)}`).join('\n'));
  }
  parts.push(`\n## 接力指令`);
  parts.push(`请基于以上交接状态继续推进，优先核对当前工作区实际文件状态与 git diff，避免重复已完成的工作。`);
  return parts.join('\n');
}

// Synthesize a structured, concise Handover Brief via DeepSeek fast model with instant local fallback.
export async function generateHandoffBrief(session, {
  project = null,
  projectContext = '',
  turns = [],
  gitInfo = null,
  cfg = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const localBrief = buildLocalHandoffBrief(session, { project, turns, gitInfo });
  const hlCfg = cfg?.highlight || {};
  const apiKey = resolveDeepSeekKey(hlCfg.apiKey || '');
  if (!apiKey || typeof fetchImpl !== 'function' || hlCfg.enabled === false) {
    return { brief: localBrief, source: 'local' };
  }
  const digest = buildConversationDigest(session, turns);
  const baseUrl = String(hlCfg.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const primaryModel = hlCfg.model || 'deepseek-flash';
  const tryModels = primaryModel === 'deepseek-flash' ? ['deepseek-flash', 'deepseek-chat'] : [primaryModel];
  const systemPrompt = [
    '你是一个资深工程交接助理。请把一个较长的 Coding Agent 会话提炼为一份极度紧凑、准确、可直接喂给全新接力会话的 Markdown 交接简报（Handover Brief）。',
    '要求：',
    '1. 严格基于提供的对话记录与目录信息，绝对不编造文件路径、commit、数字或命令。',
    '2. 使用清晰小节：## 当前目标与已完成进展 / ## 关键文件与变更 / ## 未完成待办与阻塞点 / ## 关键约束与避坑 / ## 下一步建议。',
    '3. 保持精炼高密度（500-1200 字内），保留确切路径、端口、报错信息、分支名与后台任务 ID。',
  ].join('\n');
  const userContent = [
    project ? `Project: ${project.name}${project.description ? ` — ${project.description}` : ''}` : '',
    gitInfo?.isGit ? `Git: branch=${gitInfo.branch}, dirty=${gitInfo.dirty}` : '',
    projectContext ? `Existing PROJECT.md excerpt:\n${projectContext.slice(0, 1500)}` : '',
    digest,
  ].filter(Boolean).join('\n\n');

  try {
    let lastErr = null;
    for (const m of tryModels) {
      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: m,
          temperature: 0.2,
          max_tokens: 2400,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
        }),
        signal: AbortSignal.timeout(18000),
      });
      if (res.ok) {
        const data = await res.json();
        const text = String(data?.choices?.[0]?.message?.content || '').trim();
        if (text.length >= 60) {
          return { brief: text, source: 'deepseek' };
        }
        break;
      }
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status !== 400 && res.status !== 404) break;
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    log('warn', 'web.handoff.deepseek_fallback', { session: session?.name, message: err.message });
  }
  return { brief: localBrief, source: 'local' };
}

export function buildHandoffLaunchPrompt({ sourceName, project, brief, projectInstructions = '', userNote = '' }) {
  const parts = [];
  parts.push(`这是一次来自长会话 \`${sourceName}\`${project ? `（项目 **${project.name}**）` : ''} 的上下文交接（Handoff）。`);
  if (projectInstructions?.trim()) {
    parts.push(`## Project Instructions\n${projectInstructions.trim()}`);
  }
  parts.push(String(brief || '').trim());
  if (String(userNote || '').trim()) {
    parts.push(`## 本轮优先指令\n${String(userNote).trim()}`);
  } else {
    parts.push('请先确认已消化上述交接简报（如需核对最新代码状态可快速检查），然后简短确认并等待或继续推进下一步。');
  }
  return parts.join('\n\n');
}

export function buildHandoffMilestoneEntry({ sourceName, successorName, brief }) {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const summaryLines = String(brief || '').trim().split('\n').slice(0, 18).join('\n');
  return `### [${stamp}] Handoff: \`${sourceName}\` → \`${successorName}\`\n\n${summaryLines}`;
}

// ---- Interactive Leader-to-Leader Handoff Protocol (Draft -> up to 2 Q&A rounds -> ACK -> Release) ----

export function buildOldLeaderDraftPrompt({ sourceName = '', project = null, gitInfo = null, hasMachineSnapshot = true } = {}) {
  const ctxLine = [
    project ? `项目：**${project.name}**` : '',
    gitInfo?.isGit && gitInfo.branch ? `当前分支：\`${gitInfo.branch}\`${gitInfo.dirty ? `（${gitInfo.dirty} 处未提交变更）` : ''}` : '',
  ].filter(Boolean).join(' · ');
  const snapNote = hasMachineSnapshot
    ? '系统已自动采集机器权威现场快照（Git 状态、未完成任务、活跃 GPU 租约与 LEDGER），**无需重复罗列客观清单**，请聚焦补充**尚未落盘的架构直觉、隐性踩坑、已否决思路与下一步判断**。'
    : '请基于你脑中完整的上下文与早期约定整理完整交接简报。';
  return [
    `[HANDOFF_DRAFT_REQUEST] 系统即将为长会话 \`${sourceName}\` 启动新旧 Leader 交互式交接。`,
    ctxLine,
    '你当前已进入**只读交接态**（严禁修改任何文件、执行写命令、提交 git 或向 Worker 派工）。',
    snapNote,
    '请在 `[HANDOFF_BRIEF_START]` 与 `[HANDOFF_BRIEF_END]` 之间输出高密度 Markdown 交接补充（400–1200 字）：',
    '1. `## 当前目标与阶段判断`',
    '2. `## 关键约束、红线与已否决路线`（重点写清容易踩的坑、禁止触碰的文件）',
    '3. `## 隐性上下文与下一步建议`',
    '输出完毕后等待新 Leader 核对（新 Leader 可能会向你发起最多 2 轮只读答疑，显式签收后系统才会释放本会话）。',
  ].filter(Boolean).join('\n\n');
}

export function extractOldLeaderBrief(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const m = raw.match(/\[HANDOFF_BRIEF_START\]([\s\S]*?)\[HANDOFF_BRIEF_END\]/i);
  if (m && m[1].trim().length >= 30) return m[1].trim();
  const stripped = raw
    .replace(/\[HANDOFF_BRIEF_START\]/gi, '')
    .replace(/\[HANDOFF_BRIEF_END\]/gi, '')
    .trim();
  return stripped.length >= 80 ? stripped : '';
}

export function buildInteractiveHandoffLaunchPrompt({
  handoverId = '',
  sourceName,
  project,
  brief,
  snapshotMarkdown = '',
  projectInstructions = '',
  userNote = '',
  maxQaRounds = 2,
} = {}) {
  const ackTag = handoverId ? `[HANDOFF_ACK ${handoverId}]` : '[HANDOFF_ACK]';
  const parts = [];
  parts.push(`这是一次来自长会话 \`${sourceName}\`${project ? `（项目 **${project.name}**）` : ''} 的**交互式上下文交接（Interactive Handoff · \`${handoverId || 'legacy'}\`）**。`);
  if (projectInstructions?.trim()) {
    parts.push(`## Project Instructions\n${projectInstructions.trim()}`);
  }
  if (String(snapshotMarkdown || '').trim()) {
    parts.push(String(snapshotMarkdown).trim());
  }
  parts.push(`## 旧 Leader 亲笔交接补充\n${String(brief || '').trim()}`);
  parts.push([
    `## 交接签收协议（最多与旧 Leader 交谈 ${maxQaRounds} 轮 · 必须显式绑定签收）`,
    `旧 Leader \`${sourceName}\` 当前仍处于**只读待命态**，直到你输出精确签收标签 \`${ackTag}\` 后系统才会原子切权并释放旧会话（普通回复或超时不会切权）。`,
    '请先快速核对当前工作区关键状态（只读检查，暂不执行破坏性操作）：',
    `- 如果交接快照与简报已清晰完整、没有盲区：直接在回复中包含 \`${ackTag}\` 完成签收接管；`,
    `- 如果存在关键疑点需要向旧 Leader 求证：在回复中使用 \`[HANDOFF_ASK]\` 后紧跟你的精准问题（最多 ${maxQaRounds} 轮），系统会自动转发给旧 Leader 只读答疑并将答复带回给你。`,
  ].join('\n'));
  if (String(userNote || '').trim()) {
    parts.push(`## 交接备注\n${String(userNote).trim()}`);
  }
  return parts.join('\n\n');
}

export function buildOldLeaderQaPrompt({ newName = '', round = 1, maxRounds = 2, question = '' } = {}) {
  return [
    `[HANDOFF_QA R${round}/${maxRounds}] 新 Leader \`${newName}\` 在核对现场后向你提出只读交接问题：`,
    String(question || '').trim(),
    '请仅基于你的上下文与只读信息准确、简洁地作答（严禁修改文件、提交 git 或向 Worker 派工）。答复完毕后系统将自动回传给新 Leader。',
  ].join('\n\n');
}

export function buildNewLeaderQaReplyPrompt({ handoverId = '', sourceName = '', round = 1, maxRounds = 2, answer = '' } = {}) {
  const ackTag = handoverId ? `[HANDOFF_ACK ${handoverId}]` : '[HANDOFF_ACK]';
  const isLast = round >= maxRounds;
  const tail = isLast
    ? `已达到最多 ${maxRounds} 轮交接答疑上限。请消化上述答复并在本轮回复中显式包含 \`${ackTag}\` 以正式完成原子切权并释放旧 Leader（若不签收将中止交接并保留旧 Leader）。`
    : `若已完全清楚请回复 \`${ackTag}\` 完成接管；如仍有关键盲区可继续使用 \`[HANDOFF_ASK]\` 发起最后一轮追问（剩余 ${maxRounds - round} 轮）。`;
  return [
    `[HANDOFF_QA_REPLY R${round}/${maxRounds}] 旧 Leader \`${sourceName}\` 的答复：`,
    String(answer || '').trim(),
    tail,
  ].join('\n\n');
}

export function buildAckRequiredPrompt({ handoverId = '', sourceName = '' } = {}) {
  const ackTag = handoverId ? `[HANDOFF_ACK ${handoverId}]` : '[HANDOFF_ACK]';
  return [
    `[HANDOFF_ACK_REQUIRED ${handoverId}] 检测到你上一轮回复未包含绑定本次交接的显式签收标签 \`${ackTag}\`（普通回复不会触发切权）。`,
    `如已确认接管来自 \`${sourceName}\` 的工作，请在本轮回复中明确输出 \`${ackTag}\`；否则本次交接将中止并保留旧 Leader。`,
  ].join('\n\n');
}

// Strict directive parser: when expectedHandoverId is provided, ONLY `[HANDOFF_ACK <expectedHandoverId>]` counts as valid ACK.
export function parseHandoffDirective(text = '', expectedHandoverId = '') {
  const raw = String(text || '').trim();
  if (!raw) return { type: 'missing_ack', question: '' };
  const expected = String(expectedHandoverId || '').trim();
  const ackBoundRe = expected
    ? new RegExp(`\\[HANDOFF_ACK\\s+${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'i')
    : /\[HANDOFF_ACK(?:\s+[a-z0-9_-]+)?\]/i;
  const askRe = /\[HANDOFF_ASK\](?:\s*[:：-]?\s*)([\s\S]*)/i;
  const hasValidAck = ackBoundRe.test(raw);
  const askMatch = raw.match(askRe);
  if (hasValidAck) return { type: 'ack', question: '' };
  if (askMatch) {
    const q = askMatch[1].trim().slice(0, 2400);
    if (q) return { type: 'ask', question: q };
  }
  return { type: 'missing_ack', question: '' };
}
