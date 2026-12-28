import { oneLine } from './util.mjs';

export const DEFAULT_REVIEWER_MODEL = 'codex:gpt-6.3-astra';
export const DEFAULT_CODEX_REVIEWER_MODEL = 'gpt-6.3-astra';
export const DEFAULT_CODEX_REVIEWER_EFFORT = 'high';
export const DEFAULT_COUNCIL_MAX_ROUNDS = 5;
export const MAX_COUNCIL_ROUNDS_CAP = 8;
export const REVIEWER_MODEL_CHOICES = [
  { id: 'codex:gpt-6.3-astra', label: 'Codex · gpt-6.3-astra · high (默认验收裁判)' },
  { id: 'gemini-4-carbon-high', label: 'Carbon · high' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Hydrogen · xhigh' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 · high' },
  { id: 'gemini-4-neon-xhigh', label: 'Neon · xhigh' },
  { id: 'codex:gpt-6.2-astra', label: 'Codex · gpt-6.2-astra (备选)' },
];

export const VALID_COUNCIL_VERDICTS = new Set(['approve', 'revise', 'escalate']);
export const VALID_COUNCIL_STATUS = new Set(['open', 'approved', 'escalated', 'rejected', 'closed', 'expired']);
export const VALID_COUNCIL_PHASES = new Set(['plan', 'accept', 'general']);
export const VALID_AUTO_COUNCIL_MODES = new Set(['commit_pr', 'all', 'off']);
export const DEFAULT_AUTO_COUNCIL_MODE = 'commit_pr';

const VERDICT_LINE_RE = /^(?:\*{0,2})?\[VERDICT\s*:\s*(APPROVE|REVISE|ESCALATE)\](?:\*{0,2})?\s*$/gim;
const VERDICT_HEADER_RE = /^(?:\*{0,2})?(?:VERDICT|裁决|结论)(?:\*{0,2})?\s*[:：]\s*(?:\*{0,2})?(APPROVE|REVISE|ESCALATE|通过|驳回修改|升级人类)(?:\*{0,2})?(?:(\s*$)|(\s*[（(—\-·。.,，!！:：][^\n]*))/gim;
const QUALIFIED_APPROVE_RE = /(?:前提|但是?|不过|条件|需(?:先|要)?(?:修|改|补|解决)|尚需|待修|暂不|不通过|驳回|修改|整改|revise|escalate|conditional|provided|pending|except|after\s+fix|if\s+fix|\bbut\b|\bhowever\b)/i;

const SYSTEM_PREFIX_RE = /^(?:\[(?:TEAM|COUNCIL|WATCHDOG|AUTO_COUNCIL|SYSTEM|RESUMED)[\s:|]|<(?:PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE))/i;
const TRIVIAL_ACK_RE = /^(?:好|好的|行|可以|收到|明白|了解|知道了|ok|okay|yes|no|y|n|嗯|哦|继续|暂停|停止|停一下|谢谢|感谢|thanks|thx|hi|hello|hey|ping|在吗|状态|进度|进展|看看进度|汇报进度|汇报一下|现状|现在怎么样|当前状态|查一下状态|什么情况|status|ls)[？?！!。.,，\s]*$/i;
const ACTION_VERB_RE = /(?:实现|开发|重构|修复|修一下|修理|修改|新增|添加|加上|接入|跑|运行|训练|实验|消融|评测|测试|部署|优化|改进|改成|改一下|做|写|建|搭建|升级|迁移|清理|合并|验收|排查|定位|解决|设计|规划|梳理|对比|分析|implement|build|fix|refactor|train|eval|deploy|add|create|design|migrate|optimize|debug|verify)/i;
const PURE_QUESTION_RE = /(?:吗|么|怎么样|是什么|为什么|多少|哪个|哪里|几个|有没有|是否|啥情况|在哪|what|why|how|which|where)\s*[？?]*$/i;
const COMMIT_PR_NEGATION_RE = /(?:不要|别|先别|不用|不必|暂不|暂缓|勿|禁止|don['’]?t|do\s+not|never|avoid|without|skip|no)\s*(?:执行|做|进行|去|创建|新建|发起|打开|开个?|提个?|发个?|提交|合并|推送|合入|create|open|submit|merge|push)?\s*(?:一个|这个|该|a|the|this)?\s*(?:git\s+)?(?:commit|commits|committing|pr|pull\s+request|merge\s+request|提交|合并)/i;
const COMMIT_PR_ML_METRIC_RE = /\b(?:pr[\s_-]?(?:curve|auc|ap|metric|score|plot)|precision[\s/-]*recall)\b|pr\s*曲线/i;
const COMMIT_PR_ACTION_EN_RE = /\b(?:git\s+commit|commit\s+(?:this|these|the|all|changes?|files?|code|it|now|and|to|with)|(?:please|plz|help(?:\s+me)?|ready\s+to|go\s+ahead\s+and|let'?s|now|then|and)\s+commit|create\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|open\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|submit\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|merge\s+(?:the\s+|this\s+)?(?:pr|pull\s+request|merge\s+request)|gh\s+pr\s+(?:create|merge|submit|ready)|pull\s+request|merge\s+request)\b/i;
const COMMIT_PR_BARE_EN_RE = /^(?:(?:please|plz|帮我|请|现在|直接|顺便|先|再|去)\s*)*(?:git\s+)?(?:commit|pr)\b/i;
const COMMIT_PR_ZH_RE = /(?:提交代码|代码提交|提交改动|提交更改|提交修改|提交变更|提交(?:一下)?(?:代码|改动|更改|修改|变更|commit|pr)|帮我提交(?:代码|改动|更改|修改|变更|commit|pr|到)|做个提交|顺便提交(?:代码|改动|更改|修改|一下)?|提交到(?:远端|仓库|github|gitlab|main|master|origin|分支)|提交并推送|推送并提交|commit\s*并|并\s*commit|提个?\s*pr|提一个\s*pr|开个?\s*pr|发个?\s*pr|创建\s*pr|合并\s*pr|提交\s*pr|提审\s*pr|合入\s*pr|提\s*pull\s*request)/i;
const COMMIT_PR_READONLY_RE = /(?:看一下|看下|看看|查一下|查下|查看|列出|对比|解释|分析|回顾|审阅|review|inspect|check|show|list|explain|read|git\s+log|git\s+show|git\s+diff)\s*(?:最近|刚才|上一个|这个|这些|下|一下|一下最近)?[^，。,\n]{0,24}\b(?:commit|commits|pr)\b/i;

export function isCommitOrPrRequest(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  if (/\[no-council\]|#quick\b/i.test(text)) return false;
  if (text.startsWith('/') || SYSTEM_PREFIX_RE.test(text)) return false;
  // Strip ML precision-recall mentions so "画 PR 曲线" / "PR-AUC" never triggers code PR council
  const scrubbed = text.replace(COMMIT_PR_ML_METRIC_RE, ' ');
  // Split on punctuation and contrastive conjunctions so local negation only suppresses its own sub-clause
  // e.g. "请先不要合并但要提交代码" -> ["请先不要合并", "要提交代码"] => true
  // e.g. "先运行测试然后 commit" -> positive mid-sentence commit => true
  const rawClauses = scrubbed.split(/[，,。.;；!！?\n]+/).map((s) => s.trim()).filter(Boolean);
  const clauses = [];
  for (const rc of (rawClauses.length ? rawClauses : [scrubbed])) {
    const subParts = rc
      .split(/(?:但是?|不过|然而|却|而是|而要|\bbut\b|\bhowever\b|\binstead\b|\byet\b)/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (subParts.length > 1) clauses.push(...subParts);
    else clauses.push(rc);
  }
  const hasMidClauseCommitOrPr = (clause) => (
    /(?:commit\s*(?:一下|上去|掉|吧)|(?:打个|做个|来个|执行|跑一下|帮忙|帮我|请|然后|再|并|接着|随后|完后|之后|完)\s*(?:git\s+)?commit\b)/i.test(clause)
    || /(?:(?:然后|再|并|接着|随后|完后|之后|要|去|帮我|请)\s*(?:提交(?:一下)?(?:代码|改动|更改|修改|变更|commit|pr)|提个?\s*pr|开个?\s*pr|创建\s*pr|发个?\s*pr|合并\s*pr|发起\s*pr))/i.test(clause)
    || /\b(?:then|and|after(?:wards)?|now|please|to)\s+(?:git\s+)?commit\b/i.test(clause)
    || /\b(?:then|and|after(?:wards)?|now|please|to)\s+(?:create|open|submit|merge)\s+(?:a\s+|the\s+|this\s+)?(?:pr|pull\s+request|merge\s+request)\b/i.test(clause)
  );
  for (const clause of clauses) {
    if (COMMIT_PR_NEGATION_RE.test(clause)) continue;
    const isReadonly = COMMIT_PR_READONLY_RE.test(clause) || /^\s*(?:git\s+(?:log|show|diff|status|blame)|gh\s+pr\s+(?:list|view|diff|status|checks))\b/i.test(clause);
    const hasExplicitAction = COMMIT_PR_ACTION_EN_RE.test(clause)
      || COMMIT_PR_BARE_EN_RE.test(clause)
      || COMMIT_PR_ZH_RE.test(clause)
      || hasMidClauseCommitOrPr(clause);
    if (!hasExplicitAction) continue;
    if (isReadonly && !/(?:create|open|merge|submit|push|创建|发起|合并|推送|提个|开个|提交代码|提交改动|git\s+commit|然后\s*commit|再\s*commit|并\s*commit)/i.test(clause)) {
      continue;
    }
    return true;
  }
  return false;
}

export function shouldTriggerAutoCouncil(rawText, { mode = DEFAULT_AUTO_COUNCIL_MODE, explicitCouncil = false } = {}) {
  const text = String(rawText || '').trim();
  if (!text || text.startsWith('/') || SYSTEM_PREFIX_RE.test(text)) {
    return { trigger: false, reason: '' };
  }
  if (/\[no-council\]|#quick\b/i.test(text)) {
    return { trigger: false, reason: '' };
  }
  if (explicitCouncil) {
    return { trigger: true, reason: 'button' };
  }
  if (/\[council\]/i.test(text)) {
    return { trigger: true, reason: 'tag' };
  }
  const normMode = VALID_AUTO_COUNCIL_MODES.has(mode) ? mode : DEFAULT_AUTO_COUNCIL_MODE;
  if (normMode === 'off') return { trigger: false, reason: '' };
  if (isCommitOrPrRequest(text)) {
    return { trigger: true, reason: 'commit_pr' };
  }
  if (normMode === 'all' && isSubstantiveProposition(text)) {
    return { trigger: true, reason: 'auto' };
  }
  return { trigger: false, reason: '' };
}

export function isSubstantiveProposition(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  if (/\[no-council\]|#quick\b/i.test(text)) return false;
  if (/\[council\]/i.test(text)) return true;
  if (text.startsWith('/') || SYSTEM_PREFIX_RE.test(text)) return false;
  if (TRIVIAL_ACK_RE.test(text)) return false;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 6) return false;
  if (compact.length < 40 && /[？?]$/.test(text) && PURE_QUESTION_RE.test(text) && !ACTION_VERB_RE.test(text)) {
    return false;
  }
  return true;
}

export function isLeadClarifyingQuestion(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return true;
  if (text.length < 30) return true;
  if (text.length < 220 && /[？?]\s*$/.test(text) && /(?:请问|请确认|需要您确认|您希望|还是|哪一种|是否需要|要不要)/.test(text)) {
    return true;
  }
  return false;
}

export function isWaitingForBackgroundStub(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return true;
  // Long substantive proposals (even when a background monitor / team-wait is active) should open Council immediately.
  if (text.length >= 600) return false;
  const hasSubstantiveStructure = /^#{1,3}\s/m.test(text)
    || (/^\s*1\.\s+/m.test(text) && /^\s*2\.\s+/m.test(text));
  if (hasSubstantiveStructure) return false;
  return /(?:正在后台|后台(?:正在|运行|执行|跑|监控|等待)|已(?:在)?后台(?:启动|运行|挂起)|已启动[^\n]{0,30}(?:并行|后台)|已派出[^\n]{0,30}(?:后台|并行)|稍后(?:继续|汇报|同步|汇总|返回)|等待[^\n]{0,36}(?:后台|任务|结果|回传|完成|返回)|running in (?:the )?background|waiting for (?:the )?background|will report back)/i.test(text);
}

export function buildAutoCouncilPlanDirective({ project, proposition }) {
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  const isCommitPr = proposition?.triggerReason === 'commit_pr';
  const triggerDesc = isCommitPr
    ? '检测到本指令涉及 **Commit / PR**，已自动开启 **双 Leader 强制评审门控**'
    : '已通过 Council 开关开启 **双 Leader 两阶段商议门控（实现方案评审 → 最终验收评审）**';
  const step1 = isCommitPr
    ? '1. **当前阶段 — Commit / PR 预审方案（已锁定执行）**：请先检查 `git status` / `git diff` / 测试与验证证据，列出拟提交文件范围、核心变更说明、潜在风险与回归验证结果（**在评审通过前不要执行 `git commit` 或创建/合并 PR**）。'
    : '1. **当前阶段 — 实现方案制定（已锁定 Worker 派发）**：请先基于现状给出清晰、可执行的实现方案（目标拆解、关键文件/接口/实验设计、并行分工、风险与验收标准）。';
  return [
    `<AUTO_COUNCIL_GATE proposition="${proposition.id}" phase="plan" trigger="${proposition?.triggerReason || 'button'}" project="${project?.name || ''}">`,
    `本命题 (${proposition.id}) ${triggerDesc}：`,
    step1,
    `2. 本轮你输出方案结束后，系统将**自动拉起独立低上下文 Reviewer** 进入评审（你也可以主动运行 \`fmuxctl team council open${projFlag} --gate-project --brief "<方案>" "<议题>"\`）；最多商议 ${project?.councilMaxRounds || DEFAULT_COUNCIL_MAX_ROUNDS} 轮，一致通过后自动解锁执行。`,
    '3. 执行/提交完成后，系统将**自动拉起独立验收 Reviewer** 对照原始命题逐项审计产物与验证证据，验收通过后方为闭环。',
    '</AUTO_COUNCIL_GATE>',
  ].join('\n');
}

export function buildAcceptanceBrief({ proposition, planCouncil = null, tasks = [], supervisorSummary = '' } = {}) {
  const lines = [
    '### 1. 用户原始命题（必须逐项核对达成情况）',
    String(proposition?.prompt || '(无)').trim().slice(0, 1400),
  ];
  if (planCouncil) {
    const approvedNote = planCouncil.decisionNote || [...(planCouncil.turns || [])].reverse().find((t) => t.role === 'lead')?.content || planCouncil.brief || '';
    lines.push('', `### 2. 已通过的实现方案（${planCouncil.id} · ${String(planCouncil.status || '').toUpperCase()}）`, oneLine(approvedNote, 800));
  }
  lines.push('', '### 3. 已完成任务、交付物与验证证据');
  if (!tasks.length) {
    lines.push('- *(无独立子任务卡片，由主 Leader 直接完成并提交以下总结)*');
  } else {
    const taskLines = [];
    for (const t of tasks) {
      taskLines.push(`- **${t.id}** [${String(t.status || '').toUpperCase()}] ${t.title}${t.assigneeName ? ` (@${t.assigneeName})` : ''}`);
      if (t.deliverable && t.deliverable !== t.title) taskLines.push(`  - 交付物: ${t.deliverable}`);
      if (Array.isArray(t.artifacts) && t.artifacts.length) taskLines.push(`  - Artifacts: ${t.artifacts.join(' , ')}`);
      if (t.evidence) taskLines.push(`  - 验证证据: ${oneLine(t.evidence, 280)}`);
      if (t.summary) taskLines.push(`  - 完工摘要: ${oneLine(t.summary, 280)}`);
    }
    lines.push(taskLines.join('\n').slice(0, 2200));
  }
  if (supervisorSummary) {
    lines.push('', '### 4. 主 Leader 完工与验收说明', String(supervisorSummary).trim().slice(0, 1400));
  }
  return lines.join('\n').slice(0, 6000);
}

export function parseVerdictFromText(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return '';
  // Strip fenced code blocks (closed or unclosed) and Markdown blockquote lines so quoted examples never auto-approve!
  const unfenced = raw.replace(/```[\s\S]*?```/g, '').replace(/```[\s\S]*$/g, '');
  const text = unfenced
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .trim();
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
    const trailing = m[3] || '';
    let mapped = v;
    if (v === '通过') mapped = 'approve';
    else if (v === '驳回修改') mapped = 'revise';
    else if (v === '升级人类') mapped = 'escalate';
    if (mapped === 'approve' && trailing && QUALIFIED_APPROVE_RE.test(trailing)) continue;
    lastHeader = mapped;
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
  autorunPolicy = '',
} = {}) {
  const pName = project?.name || 'Project';
  const projFlag = project?.id ? ` --project ${project.id}` : '';
  const phase = council.phase === 'accept' ? 'accept' : (council.phase === 'plan' ? 'plan' : 'general');
  const phaseTitle = phase === 'accept' ? '最终验收审查（Acceptance Audit）' : phase === 'plan' ? '实现方案审查（Implementation Plan Review）' : '双 Leader 联合审查';
  const reviewFocus = phase === 'accept'
    ? '3. **验收审查重点（每轮最多指出 3 条 P0/P1 阻塞级缺陷）**：① 是否逐项满足用户原始命题、有无偷工减料或遗漏边界条件；② 验证证据/测试日志/实验指标是否真实运行且可复核（请按需只读抽查关键改动、Artifact 或测试输出）；③ 是否引入明显回归、死代码、安全/稳定性隐患。纯风格小事直接忽略。'
    : '3. **每轮最多指出 3 条 P0/P1 阻塞级问题**：重点检查 ① 隐含假设漏洞、② 实验对照/评测指标缺陷、③ 无效工程范围膨胀或低效串行排队（切勿替用户省 `gongji` 算力）、④ 架构风险/回滚缺失、⑤ 验收标准过松。纯风格/措辞小事直接忽略。';
  const approveDesc = phase === 'accept' ? '验收通过闭环' : '同意放行执行';
  const lines = [
    `<DUAL_LEADER_REVIEWER_PROTOCOL council="${council.id}" phase="${phase}" project="${pName}" max_rounds="${council.maxRounds}">`,
    `你是项目「${pName}」的 **独立联席审查 Leader（Adversarial Reviewer · Council ${council.id} · ${phaseTitle}）**。`,
    '你故意**不继承主 Leader 的历史对话上下文**，目的是从第一性原理与外部视角打破沉没成本、路径依赖与群体思维。',
    project?.rootCwd ? `项目根目录（仅限只读核查）: ${project.rootCwd}` : '',
    '',
    '### 审查铁律（反谄媚 · 证据锚定 · 严控噪音）',
    '1. **严格只读与项目隔离，绝不下场执行**：仅限只读抽查当前项目根目录（`rootCwd`）内的 1–3 个关键文件/日志/指标来核实主 Leader 论据；**严禁读取或混用任何其他项目的代码/报告/会话，严禁修改代码、严禁启动实验、严禁拉起或指派 Worker**。',
    '2. **拒绝礼貌妥协与盲目附和（Anti-Sycophancy）**：不要因为主 Leader 语气自信或说了“已经考虑过”就妥协；也不要为了反对而吹毛求疵。',
    reviewFocus,
    '4. **必须给出可核验依据与明确通过条件**：每条 `REVISE` 意见必须写清楚「具体隐患（附文件/指标/逻辑依据）」+「满足什么具体修改条件即可通过」。',
    `5. **轮次约束（当前最多 ${council.maxRounds} 轮）**：前 1–2 轮力争把最核心的问题谈透并收敛；若属于需要人类拍板的价值/产品/方向取舍，直接给 \`escalate\`，不要硬磨满 ${council.maxRounds} 轮；第 ${council.maxRounds} 轮若仍无法达成一致，系统会自动汇总双方核心分歧提交给人类拍板。`,
    '6. **算力、集群与训练规范审查口径（禁止建议退回本机单卡省卡）**：用户已永久预批在**共绩（`gongji`）集群**使用多卡/多作业并行训练与评测（**无预算上限、免审批**），且宿主机内存 >60% 严禁跑重任务。审查实验/训练/消融/批量评测方案与验收时，**严禁以“先省卡/先小跑”为由要求在本机单卡 4090 串行试跑或强迫本机独占测速**；相反，必须重点严查以下 4 类低效空转与等待，发现明显空转直接要求修订：① **单卡 GPU 利用率拉满硬门控**（要求方案明确拉满手段并验收实测 `nvidia-smi` 指标：目标 **GPU Util ≥ 85% / 力争 90%+ 且显存 70%–85%**；对 `< 70%` 空转、未做本地缓存/高 `num_workers`/`bf16`/`torch.compile`/异步 eval 或小模型未做同卡多进程打包直接打 `REVISE`）；② **默认 `4×5090` DDP 起步**（预计单卡 >20min 且大 batch 友好时质疑无理由 `1×5090` 慢磨，大模型可利用火山空闲 `8×A100`）；③ **同波次多假设横向并发 + ASHA 10–15 分钟级早停淘汰**（质疑不必要的串行波次等待）；④ **训练-工程零空档流水线**（要求训练期间并行准备下游评测与下阶段代码，禁干等进度条）；**同时必须同步把关三项训练纪律**：① **收敛早停与过程监督**（是否持续监控 loss/val 曲线并配置 Early Stopping，收敛平台化即停训而非傻等超长固定步数）；② **下游中间 ckpt 先行并行**（下游依赖实验是否及时截取上游中间优质 checkpoint 先行并行推进，而非串行干等上游训完）；③ **动态权重/采样配比**（是否在合适阶段按分项指标动态调整 loss 权重或采样配比）。',
    '',
    '### 如何提交你的裁决（每轮必须执行）',
    `评审完毕后，运行下面命令将结构化结论发回双 Leader 商议流（**必须二选一或三选一**）：`,
    `- ${approveDesc}：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict approve "<简明确认与关键关注点>"\``,
    `- 要求修订重议：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict revise "<最多3条P0/P1阻塞项及明确通过条件>"\``,
    `- 需人类拍板升级：\`fmuxctl team council verdict ${council.id}${projFlag} --verdict escalate "<核心价值/方向分歧及备选方案>"\``,
    '（同时在最终回复单独一行写出 `[VERDICT: APPROVE]`、`[VERDICT: REVISE]` 或 `[VERDICT: ESCALATE]` 以便双保险解析。）',
    '</DUAL_LEADER_REVIEWER_PROTOCOL>',
  ];

  if (autorunPolicy) {
    lines.push('', autorunPolicy);
  }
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
  const isAccept = council.phase === 'accept';
  const gateHint = isAccept
    ? `剩余 ${remaining} 轮验收复议额度；当前允许你派发 Worker 修复验收缺陷并补齐验证证据后再回应复核`
    : `剩余 ${remaining} 轮商议额度；通过前关联任务处于门控锁定`;
  return [
    `[COUNCIL ${council.id}${isAccept ? ' · 验收评审' : council.phase === 'plan' ? ' · 实现评审' : ''} | Round ${council.round}/${council.maxRounds} | 独立 Reviewer (${reviewerName}) 要求修订 (REVISE)]`,
    `项目: ${project?.name || ''} · 议题: ${council.topic}`,
    '',
    '### Reviewer 提出的阻塞项与修改条件',
    verdictText,
    '',
    `### 你的下一步（${gateHint}）`,
    isAccept
      ? '- 请逐条闭环上述验收缺陷：**如需返工可直接派发 Worker 修复并补跑验证，完成后将新的验证证据与修改摘要发回 Reviewer 复审**；如不认同则拿出具体文件/日志证据反驳。'
      : '- 请逐条认真回应上述 P0/P1 问题：**认同则直接修订方案，不认同则拿出具体文件/代码/实验证据反驳**（禁止敷衍或绕过商议强行派单）。',
    `- 回应命令：\`fmuxctl team council respond ${council.id}${projFlag} "<修订后的关键变更、验证证据与逐条回应>"\``,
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
