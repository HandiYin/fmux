import { oneLine } from './util.mjs';

export const DEFAULT_REVIEWER_MODEL = 'gemini-4-carbon-high';
export const DEFAULT_COUNCIL_MAX_ROUNDS = 5;
export const MAX_COUNCIL_ROUNDS_CAP = 8;
export const REVIEWER_MODEL_CHOICES = [
  { id: 'gemini-4-carbon-high', label: 'Carbon · high (默认)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Hydrogen · xhigh' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 · high' },
  { id: 'gemini-4-neon-xhigh', label: 'Neon · xhigh' },
];

export const VALID_COUNCIL_VERDICTS = new Set(['approve', 'revise', 'escalate']);
export const VALID_COUNCIL_STATUS = new Set(['open', 'approved', 'escalated', 'rejected']);

const VERDICT_LINE_RE = /^(?:>\s*)?(?:\*{0,2})?\[VERDICT\s*:\s*(APPROVE|REVISE|ESCALATE)\](?:\*{0,2})?\s*$/gim;
const VERDICT_HEADER_RE = /^(?:>\s*)?(?:\*{0,2})?(?:VERDICT|裁决|结论)(?:\*{0,2})?\s*[:：]\s*(?:\*{0,2})?(APPROVE|REVISE|ESCALATE|通过|驳回修改|升级人类)(?:\*{0,2})?(?![A-Za-z0-9_])/gim;

export function parseVerdictFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  let lastBracket = '';
  VERDICT_LINE_RE.lastIndex = 0;
  for (let m = VERDICT_LINE_RE.exec(text); m; m = VERDICT_LINE_RE.exec(text)) {
    lastBracket = m[1].toLowerCase();
  }
  if (lastBracket) return lastBracket;
  let lastHeader = '';
  VERDICT_HEADER_RE.lastIndex = 0;
  for (let m = VERDICT_HEADER_RE.exec(text); m; m = VERDICT_HEADER_RE.exec(text)) {
    const v = m[1].toLowerCase();
    if (v === '通过') lastHeader = 'approve';
    else if (v === '驳回修改') lastHeader = 'revise';
    else if (v === '升级人类') lastHeader = 'escalate';
    else lastHeader = v;
  }
  return lastHeader;
}

export function buildReviewerCouncilPrompt({
  project,
  council,
  leadName = 'Supervisor',
  ledgerSummary = '',
  gatedTasks = [],
  includeInitialRound = true,
  priorTurns = [],
} = {}) {
  const pName = project?.name || 'Project';
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  const lines = [
    `<DUAL_LEADER_REVIEWER_PROTOCOL council="${council.id}" project="${pName}" max_rounds="${council.maxRounds}">`,
    `你是项目「${pName}」的 **独立联席审查 Leader（Adversarial Reviewer · Council ${council.id}）**。`,
    '你故意**不继承主 Leader 的历史对话上下文**，目的是从第一性原理与外部视角打破沉没成本、路径依赖与群体思维。',
    project?.rootCwd ? `项目根目录（仅限只读核查）: ${project.rootCwd}` : '',
    '',
    '### 审查铁律（反谄媚 · 证据锚定 · 严控噪音）',
    '1. **严格只读，绝不下场执行**：你可以按需快速只读抽查 1–3 个关键文件/日志/指标来核实主 Leader 的论据，**严禁修改任何代码、严禁启动实验、严禁拉起或指派 Worker**。',
    '2. **拒绝礼貌妥协与盲目附和（Anti-Sycophancy）**：不要因为主 Leader 语气自信或说了“已经考虑过”就妥协；也不要为了反对而吹毛求疵。',
    '3. **每轮最多指出 3 条 P0/P1 阻塞级问题**：重点检查 ① 隐含假设漏洞、② 实验对照/评测指标缺陷、③ 算力或工程范围浪费、④ 架构风险/回滚缺失、⑤ 验收标准过松。纯风格/措辞小事直接忽略。',
    '4. **必须给出可核验依据与明确通过条件**：每条 `REVISE` 意见必须写清楚「具体隐患（附文件/指标/逻辑依据）」+「满足什么具体修改条件即可通过」。',
    `5. **轮次约束（当前最多 ${council.maxRounds} 轮）**：前 1–2 轮力争把最核心的架构/实验漏洞谈透并收敛；若属于需要人类拍板的价值/产品/方向取舍，直接给 \`escalate\`，不要硬磨满 ${council.maxRounds} 轮；第 ${council.maxRounds} 轮若仍无法达成一致，系统会自动汇总双方核心分歧提交给人类拍板。`,
    '',
    '### 如何提交你的裁决（每轮必须执行）',
    `评审完毕后，运行下面命令将结构化结论发回双 Leader 商议流（**必须二选一或三选一**）：`,
    `- 同意放行执行：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict approve "<简明确认与关键关注点>"\``,
    `- 要求修订重议：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict revise "<最多3条P0/P1阻塞项及明确通过条件>"\``,
    `- 需人类拍板升级：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict escalate "<核心价值/方向分歧及备选方案>"\``,
    '（同时在最终回复单独一行写出 `[VERDICT: APPROVE]`、`[VERDICT: REVISE]` 或 `[VERDICT: ESCALATE]` 以便双保险解析。）',
    '</DUAL_LEADER_REVIEWER_PROTOCOL>',
  ];

  if (ledgerSummary) {
    lines.push('', '### 项目已验证事实与已否决路线（Project Ledger 摘要）', ledgerSummary);
  }
  if (gatedTasks.length) {
    lines.push('', '### 本议题关联的门控任务（通过后解锁执行）');
    for (const t of gatedTasks) {
      lines.push(`- ${t.id} [${t.status}] ${t.title}${t.assigneeName ? ` (@${t.assigneeName})` : ''}`);
    }
  }
  if (Array.isArray(priorTurns) && priorTurns.length) {
    lines.push('', '### 此前轮次商议纪要（断线重连上下文恢复）');
    for (const turn of priorTurns.slice(-8)) {
      const roleTag = turn.role === 'reviewer' ? 'Reviewer' : turn.role === 'user' ? 'User' : `Lead (${turn.actor || leadName})`;
      lines.push(`- R${turn.round || 1} [${roleTag} · ${String(turn.verdict || '').toUpperCase()}]: ${oneLine(turn.content || '', 320)}`);
    }
  }
  if (includeInitialRound) {
    lines.push(
      '',
      `### [COUNCIL ${council.id} | Round 1/${council.maxRounds}] 主 Leader (${leadName}) 提案`,
      `**议题**: ${council.topic}`,
      '',
      council.brief || '(未提供详细 Proposal Brief，请首先要求主 Leader 补齐目标、证据路径与验收标准)',
      '',
      `请独立审阅上述方案（必要时做轻量只读核查），并按协议提交 Round 1/${council.maxRounds} 裁决。`,
    );
  }
  return lines.filter((l) => l !== undefined && l !== null).join('\n');
}

export function buildLeadCouncilFeedbackPrompt({ project, council, reviewerName, verdictText }) {
  const remaining = Math.max(0, (council.maxRounds || DEFAULT_COUNCIL_MAX_ROUNDS) - (council.round || 1));
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  return [
    `[COUNCIL ${council.id} | Round ${council.round}/${council.maxRounds} | 独立 Reviewer (${reviewerName}) 要求修订 (REVISE)]`,
    `项目: ${project?.name || ''} · 议题: ${council.topic}`,
    '',
    '### Reviewer 提出的阻塞项与修改条件',
    verdictText,
    '',
    `### 你的下一步（剩余 ${remaining} 轮商议额度；通过前关联任务处于门控锁定）`,
    '- 请逐条认真回应上述 P0/P1 问题：**认同则直接修订方案，不认同则拿出具体文件/代码/实验证据反驳**（禁止敷衍或绕过商议强行派单）。',
    `- 回应命令：\`fmuxctl team council respond ${council.id}${projFlag} "<修订后的关键变更与逐条回应>"\``,
    `- 若你认为分歧属于人类拍板事项，也可直接升级：\`fmuxctl team council escalate ${council.id}${projFlag} "<双方核心分歧与备选方案>"\``,
  ].join('\n');
}

export function buildReviewerNextRoundPrompt({ project, council, leadName, responseText, round = null }) {
  const r = Number.isFinite(Number(round)) && Number(round) >= 1 ? Number(round) : (council.round || 1);
  const isFinal = r >= council.maxRounds;
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  return [
    `[COUNCIL ${council.id} | Round ${r}/${council.maxRounds}${isFinal ? ' · 最终轮' : ''} | 主 Leader (${leadName}) 回应]`,
    `项目: ${project?.name || ''} · 议题: ${council.topic}`,
    '',
    responseText,
    '',
    isFinal
      ? `⚠️ 本轮为第 ${r}/${council.maxRounds} 轮（最终轮）：若核心 P0/P1 隐患已消除请给 \`approve\`；若仍存在未解阻塞，请给 \`revise\` 或 \`escalate\`，系统将自动整理双方分歧提交人类拍板。`
      : `请针对主 Leader 的修订与证据做独立复核：若隐患已闭环则立即 \`approve\` 解锁执行；仍有 P0/P1 未解则给 \`revise\`（限 3 条）；若属方向性取舍则给 \`escalate\`。`,
    `提交命令：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict approve|revise|escalate "<结论与依据>"\``,
    '（回复单独一行同步注明 `[VERDICT: APPROVE|REVISE|ESCALATE]`。）',
  ].join('\n');
}

export function buildCouncilEscalationSummary(council) {
  const leadLast = [...(council.turns || [])].reverse().find((t) => t.role === 'lead');
  const revLast = [...(council.turns || [])].reverse().find((t) => t.role === 'reviewer');
  const lines = [
    `双 Leader 商议 ${council.id}「${council.topic}」经 ${council.round}/${council.maxRounds} 轮仍未达成一致，已触发上限熔断请人类拍板：`,
    `- 主 Leader 最新立场: ${oneLine(leadLast?.content || council.brief || '(无)', 260)}`,
    `- Reviewer (${council.reviewerModel || DEFAULT_REVIEWER_MODEL}) 核心异议: ${oneLine(revLast?.content || '(无)', 260)}`,
  ];
  if (council.taskIds?.length) {
    lines.push(`- 当前受门控阻塞任务: ${council.taskIds.join(', ')}（可在项目看板一键「批准执行」或「驳回」）`);
  }
  return lines.join('\n');
}
