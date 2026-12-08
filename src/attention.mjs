import { oneLine } from './util.mjs';

export const ATTENTION_META = {
  auth: { kind: 'auth', label: 'AUTH', detailLabel: 'AUTH · 待授权' },
  ask: { kind: 'ask', label: 'ASKING', detailLabel: 'ASKING · 待回复' },
  intervene: { kind: 'intervene', label: 'INTERVENE', detailLabel: 'INTERVENE · 请接入' },
  pending: { kind: 'pending', label: 'PENDING', detailLabel: 'PENDING · 待确认' },
};

const AUTH_DIALOG_RE = /\b(?:allow|approve|approval|permit|permission|authorize|authorization|trust\s+this|proceed|execute|run\s+(?:this\s+)?(?:command|tool|bash|script)|sudo|delete|remove|overwrite|write\s+to)\b|(?:授权|允许|批准|审批|信任此|确认执行|是否执行|继续执行|放行)/i;
const AUTH_OPTION_RE = /\b(?:allow(?:\s+once|\s+always|\s+for\s+this\s+session)?|always\s+allow|yes,?\s*(?:and\s+)?don['’]?t\s+ask|approve|trust|grant)\b|(?:允许|始终允许|本次允许|授权|批准|信任)/i;
const ASK_DIALOG_RE = /(?:请问|请选择|选哪|哪一种|哪种|哪个|如何|怎么|希望|倾向|方案\s*[A-Z1-9]|\bwhich\b|\bchoose\b|\bselect\b|\bprefer\b|\bwhat\s+should\b|\bhow\s+would\s+you\b)/i;

const POLITE_CLOSER_RE = /^(?:[-*•>]\s*)?(?:如有(?:任何)?(?:需要|问题|疑问|改动|调整)|如果(?:你|您)?(?:需要|有(?:任何)?(?:问题|疑问|其他))|如需(?:进一步|调整|修改|我继续|查看|帮)|有(?:任何|什么)(?:问题|需要|想法)?随时(?:告诉我|联系|说)|欢迎(?:随时)?(?:反馈|提问|告诉我)|let\s+me\s+know\s+if\s+(?:you\s+)?(?:need|want|have)|feel\s+free\s+to\s+(?:ask|let\s+me\s+know)|if\s+you(?:'d|\s+would)\s+like\s+me\s+to\b)/i;

const REPLY_AUTH_RE = /(?<![不无免勿别])(?<!无需|不用|不必|不再)(?:需要|请)(?:你|您)?(?:先)?(?:授权|批准|审批|放行|完成(?:登录|扫码|认证|授权|人机验证|CAPTCHA)|在浏览器(?:中)?(?:完成|登录|验证|通过))|(?<![不无免勿别])(?:等待|待)(?:你|您)?(?:授权|批准|审批|放行)|(?:是否|能否|可否)(?:允许|授权|批准)我|\b(?:please|need\s+your)\s+(?:approve|approval|authorize|authorization|permission|sign\s+in|log\s+in|complete\s+(?:the\s+)?(?:captcha|verification|login|auth))\b|\b(?:awaiting|waiting\s+for)\s+(?:your\s+)?(?:approval|authorization|permission)\b/i;

const REPLY_INTERVENE_RE = /(?<![不无免勿别])(?<!无需|不用|不必|不再)(?:需要|请)(?:你|您)?(?:手动|亲自)?(?:介入|接入|接管|拍板|手动(?:处理|操作|完成|输入|登录|确认|执行)|协助处理|裁决)|(?<![不无免勿别])(?:等待|待)(?:你|您)?(?:介入|接入|拍板|裁决)|(?:已阻塞|被拦截|无法继续|卡住|权限不足|无权访问)[^。！!\n]{0,40}(?<![不无免勿别])(?:需要|请)(?:你|您)|\b(?:requires?|needs?)\s+(?:your\s+)?(?:manual\s+)?(?:intervention|decision|action)\b|\b(?:blocked|cannot\s+proceed)\b[^.!\n]{0,48}\b(?:please|need\s+your|waiting\s+for\s+your)\b/i;

const REPLY_PENDING_RE = /(?<![不无免勿别])(?<!无需|不用|不必|不再)(?:请|需要(?:你|您)?)(?:先)?(?:确认|回复确认|拍板确认|核对确认)|(?<![不无免勿别])(?<!无需|不用|不必|不再)(?:等待|待)(?:你|您)?(?:确认|回复|反馈|指示|输入|决定)|(?:是否|要不要|可否)(?:现在|直接|立即)?(?:继续|执行|开始|运行|提交|推送|合并|部署|删除|覆盖|修改|应用|启动)[^。！!\n]{0,30}[？?]|(?<![不无免勿别])(?<!无需|不用|不必|不再)(?:确认后|待(?:你|您)确认后|等(?:你|您)确认后|收到(?:你|您)的确认后)(?:我)?(?:再|将|就)|\b(?:please\s+confirm|waiting\s+for\s+your\s+(?:confirmation|reply|response|input|feedback|decision)|awaiting\s+your\s+(?:confirmation|reply|response|input|decision)|should\s+i\s+(?:proceed|continue|go\s+ahead|apply|run|commit|push|merge|deploy|delete)|would\s+you\s+like\s+me\s+to\s+(?:proceed|continue|run|apply|commit|push|merge|deploy|delete))\b/i;

const REPLY_ASK_IMPERATIVE_RE = /(?:请问|请告诉我|请告知|请选择|请选一个|请回复|please\s+let\s+me\s+know\s+(?:which|what|how|whether)|which\s+(?:option|approach|one|way)\s+(?:do\s+you\s+prefer|would\s+you\s+like))/i;
const REPLY_ASK_QUESTION_RE = /(?:请问|(?:你|您)(?:更)?(?:倾向于|希望|想要|打算|看)|选方案\s*[A-Z1-9]|方案\s*[A-Z1-9]\s*还是|还是(?:选|用|按|改|保留)|哪一种|哪种|哪一个|哪个方案|怎么处理|如何处理|要不要|是否需要|\bwhich\s+(?:option|approach|one|way|branch|model)\b|\bwhat\s+would\s+you\s+(?:prefer|like)\b|\bhow\s+would\s+you\s+like\b|\bdo\s+you\s+(?:want|prefer)\b)/i;

function makeAttention(kind, { source, summary, detailLabel, projectId = '', councilId = '', escalationId = '' } = {}) {
  const base = ATTENTION_META[kind] || ATTENTION_META.pending;
  return {
    kind: base.kind,
    label: base.label,
    detailLabel: detailLabel || base.detailLabel,
    source: source || 'dialog',
    summary: oneLine(summary || '', 140),
    ...(projectId ? { projectId } : {}),
    ...(councilId ? { councilId } : {}),
    ...(escalationId ? { escalationId } : {}),
  };
}

export function classifyDialogAttention(dialog, note = '') {
  const q = String(dialog?.question || note || '').trim();
  const opts = Array.isArray(dialog?.options) ? dialog.options : [];
  const optText = opts.map((o) => String(o?.label || o || '')).join(' | ');
  const isAskTool = Boolean(dialog?.multiSelect || dialog?.progress || opts.some((o) => o?.writeIn));
  const summary = q || (opts.length ? `选项: ${opts.slice(0, 3).map((o) => o?.label || o).join(' / ')}` : '等待终端确认或授权');

  if (isAskTool) {
    return makeAttention('ask', { source: 'dialog', summary });
  }
  if (AUTH_DIALOG_RE.test(q) || AUTH_OPTION_RE.test(optText)) {
    return makeAttention('auth', { source: 'dialog', summary });
  }
  if (ASK_DIALOG_RE.test(q)) {
    return makeAttention('ask', { source: 'dialog', summary });
  }
  return makeAttention('pending', { source: 'dialog', summary });
}

function stripNonProse(rawText) {
  return String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
}

export function classifyReplyAttention(rawText) {
  const stripped = stripNonProse(rawText).trim();
  if (!stripped) return null;

  const lines = stripped
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^[-|:=─━═]{3,}$/.test(l) && !/^\|.*\|$/.test(l));
  if (!lines.length) return null;

  // Drop non-blocking courtesy closing lines (unless the line is an explicit question ending in `?`/`？`)
  const filtered = [...lines];
  while (filtered.length) {
    const last = filtered[filtered.length - 1];
    if (!/[？?]\s*$/.test(last) && POLITE_CLOSER_RE.test(last)) {
      filtered.pop();
    } else {
      break;
    }
  }
  if (!filtered.length) return null;

  const tailLines = filtered.slice(-4);
  const tail = tailLines.join('\n').slice(-460);

  const pickMatchingLine = (re) => {
    for (let i = tailLines.length - 1; i >= 0; i--) {
      if (re.test(tailLines[i])) return tailLines[i];
    }
    return tailLines[tailLines.length - 1];
  };

  if (REPLY_AUTH_RE.test(tail)) {
    return makeAttention('auth', { source: 'reply', summary: pickMatchingLine(REPLY_AUTH_RE) });
  }
  if (REPLY_INTERVENE_RE.test(tail)) {
    return makeAttention('intervene', { source: 'reply', summary: pickMatchingLine(REPLY_INTERVENE_RE) });
  }
  if (REPLY_PENDING_RE.test(tail)) {
    return makeAttention('pending', { source: 'reply', summary: pickMatchingLine(REPLY_PENDING_RE) });
  }

  for (let i = tailLines.length - 1; i >= Math.max(0, tailLines.length - 2); i--) {
    const line = tailLines[i];
    if (REPLY_ASK_IMPERATIVE_RE.test(line)) {
      return makeAttention('ask', { source: 'reply', summary: line });
    }
    if (/[？?]\s*$/.test(line) && REPLY_ASK_QUESTION_RE.test(line)) {
      return makeAttention('ask', { source: 'reply', summary: line });
    }
  }
  return null;
}

// Compute unified human-attention state for any session across TUI dialogs, Team escalations,
// escalated Dual-Leader Councils, paused/failed queues, blocked tasks, and idle final replies.
export function detectSessionAttention({
  session,
  dialog = null,
  teamBadge = null,
  pendingQueue = [],
  queuePaused = false,
  lastText = '',
} = {}) {
  if (!session || session.kind === 'shell') return null;

  // 1) Live terminal permission / ask_question / confirmation dialog (highest urgency)
  const liveDialog = dialog || session.dialog || null;
  if (session.status === 'blocked' || liveDialog) {
    return classifyDialogAttention(liveDialog, session.note || '');
  }

  const isWorking = session.status === 'working';
  const hasBg = session.status === 'background' || (session.runningTasks || 0) > 0 || (session.footerTaskCount || 0) > 0;

  // 2) Dual-Leader Council escalated to human owner (waiting on human approve/reject)
  if (!isWorking && teamBadge?.escalatedCouncil) {
    const c = teamBadge.escalatedCouncil;
    return makeAttention('intervene', {
      source: 'council_escalated',
      detailLabel: 'INTERVENE · 待拍板',
      summary: `双 Leader 商议 ${c.id}「${oneLine(c.topic || '', 60)}」(R${c.round}/${c.maxRounds}) 待你拍板`,
      projectId: teamBadge.projectId || '',
      councilId: c.id || '',
    });
  }

  // 3) Explicit `fmuxctl team ask-user` escalation waiting on human intervention
  if (!isWorking && teamBadge?.pendingEscalation) {
    const esc = teamBadge.pendingEscalation;
    return makeAttention('intervene', {
      source: 'escalation',
      detailLabel: 'INTERVENE · 请接入',
      summary: esc.question || '请求人类介入决策',
      projectId: teamBadge.projectId || '',
      escalationId: esc.id || '',
    });
  }

  // 4) Candidate queue paused or has an unconfirmed delivery needing user action (human-origin items only)
  const humanQueue = Array.isArray(pendingQueue) ? pendingQueue.filter((x) => x && x.humanOrigin !== false) : [];
  const failedItem = humanQueue.find((x) => x?.failedNote) || null;
  const queuedCnt = humanQueue.filter((x) => x?.state === 'queued').length;
  if (!isWorking && (failedItem || (queuePaused && queuedCnt > 0))) {
    return makeAttention('pending', {
      source: 'queue',
      detailLabel: 'PENDING · 队列待处理',
      summary: failedItem?.failedNote || `候选队列已暂停（${queuedCnt} 条待发送），请确认或恢复`,
    });
  }

  // 5) Worker task marked `blocked` when under human takeover or without a supervisor
  if (!isWorking && !hasBg && teamBadge?.activeTaskStatus === 'blocked' && (teamBadge.humanTakeover || !teamBadge.supervisorKey)) {
    return makeAttention('intervene', {
      source: 'task_blocked',
      detailLabel: 'INTERVENE · 任务阻塞',
      summary: `任务 ${teamBadge.activeTaskId || ''} 已阻塞，等待你的指示或接入`,
      projectId: teamBadge.projectId || '',
    });
  }

  // 6) Idle reply text explicitly asking user for authorization / intervention / confirmation / answer
  // Skip Reviewers and Supervisor-dispatched Workers (unless under humanTakeover); keep user-created standalone sessions visible!
  const isSubordinateAuto = Boolean(
    teamBadge
    && !teamBadge.isSupervisor
    && (
      teamBadge.isReviewer
      || (!teamBadge.humanTakeover && (teamBadge.spawnedBy === 'supervisor' || Boolean(teamBadge.activeTaskId)))
    ),
  );
  if (session.status === 'idle' && !hasBg && !teamBadge?.discussing && !isSubordinateAuto) {
    const txt = String(lastText || session.lastText || '').trim();
    if (txt) return classifyReplyAttention(txt);
  }

  return null;
}
