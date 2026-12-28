import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agyTranscriptPath, defaultAgyHome } from './agent-files.mjs';
import { readFirstJsonLine, readTailSlice } from './jsonl.mjs';
import { openFiles, procArgs } from './procs.mjs';
import { oneLine } from './util.mjs';

const PRESENCE_RE = /[/\\]presence[/\\]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.lock$/i;
const CONV_DB_RE = /[/\\]conversations[/\\]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.db$/i;
const CLI_LOG_RE = /[/\\]log[/\\]cli-[^/\\]+\.log$/i;
const LOG_CONV_RE = /(?:(?:Resuming|Streaming|Starting conversation update stream for|Forwarding user message to|Sending user message to|Full redraw completed[^\n]*?for|Created)\s+conversation\s+|cascade_id:)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/gi;
const RESUME_FLAG_RE = /(?:^|\s)(?:-r|--resume)(?:=|\s+)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\s|$)/i;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Unwrap agy's JSON-encoded string values inside tool_calls[].args (e.g. "\"ls -la\"" -> "ls -la").
function unwrapArg(val) {
  if (typeof val !== 'string') return val;
  if (val.startsWith('"') || val.startsWith('{') || val.startsWith('[')) {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function agyToolSummary(name, rawArgs = {}) {
  const args = {};
  for (const [k, v] of Object.entries(rawArgs || {})) args[k] = unwrapArg(v);
  if (args.toolSummary) return oneLine(String(args.toolSummary), 90);
  if (args.CommandLine) return oneLine(String(args.CommandLine), 90);
  if (args.Description) return oneLine(String(args.Description), 90);
  if (args.Role) return oneLine(String(args.Role), 90);
  if (args.Path) return path.basename(String(args.Path));
  if (args.Prompt) return oneLine(String(args.Prompt), 90);
  if (args.CronExpression) return `cron ${args.CronExpression}`;
  if (args.DurationSeconds) return `timer ${args.DurationSeconds}s`;
  if (args.Action && args.TaskId) return `${args.Action} ${String(args.TaskId).split('/').pop()}`;
  if (args.query) return oneLine(String(args.query), 90);
  return '';
}

function extractUserRequest(content) {
  const raw = String(content || '');
  const matches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (matches.length) return matches.join('\n');
  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
  return stripped;
}

function classifyBackgroundKind(description, logFile) {
  if (/^(Timer|Cron):/i.test(description)) return 'schedule';
  if (/workflow/i.test(description) || /workflow/i.test(logFile)) return 'workflow';
  return 'command';
}

const PENDING_SUBAGENT_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_SUBAGENTS = 32;

function isInvokeSubagentTool(name) {
  return name === 'invoke_subagent' || String(name || '').endsWith(':invoke_subagent');
}

function isManageSubagentsTool(name) {
  return name === 'manage_subagents' || String(name || '').endsWith(':manage_subagents');
}

function extractInvokeSubagentMeta(tc) {
  const rawArgs = tc?.args || tc?.arguments || {};
  const args = {};
  for (const [k, v] of Object.entries(rawArgs)) args[k] = unwrapArg(v);
  return {
    typeName: oneLine(String(args.TypeName ?? args.typeName ?? ''), 48),
    role: oneLine(String(args.Role ?? args.role ?? ''), 80),
    model: oneLine(String(args.Model ?? args.model ?? ''), 64),
    promptPreview: oneLine(String(args.Prompt ?? args.prompt ?? ''), 120),
    callId: String(tc?.id || tc?.call_id || tc?.tool_call_id || ''),
    wallAt: Date.now(),
  };
}

function consumePendingSubagent(pending, d) {
  if (!Array.isArray(pending) || !pending.length) return null;
  const now = Date.now();
  while (pending.length && now - pending[0].wallAt > PENDING_SUBAGENT_TTL_MS) {
    pending.shift();
  }
  if (!pending.length) return null;
  const callId = String(d?.tool_call_id || d?.call_id || '');
  if (callId) {
    const idx = pending.findIndex((item) => item.callId && item.callId === callId);
    if (idx >= 0) return pending.splice(idx, 1)[0];
  }
  return pending.shift() || null;
}

function formatSubagentDescription(meta, taskId) {
  const typeName = meta?.typeName || '';
  const role = meta?.role || '';
  const promptPreview = meta?.promptPreview || '';
  if (typeName && role) return oneLine(`[${typeName}] ${role}`, 140);
  if (role) return oneLine(role, 140);
  if (typeName && promptPreview) return oneLine(`[${typeName}] ${promptPreview}`, 140);
  if (typeName) return oneLine(`[${typeName}] Subagent ${taskId.slice(0, 8)}`, 140);
  if (promptPreview) return oneLine(promptPreview, 140);
  return `Subagent ${taskId.slice(0, 8)}`;
}

function parseGenericTasks(d, pendingSubagents = null, pendingKills = null) {
  const content = String(d.content || '');
  const ts = Date.parse(d.created_at) || Date.now();
  const events = [];
  const callId = String(d?.tool_call_id || d?.call_id || '');

  // Check if this GENERIC result corresponds to a pending kill tool call.
  if (Array.isArray(pendingKills) && pendingKills.length) {
    let killIdx = -1;
    if (callId) {
      killIdx = pendingKills.findIndex((k) => k.callId && k.callId === callId);
    }
    if (killIdx < 0 && (d.status === 'ERROR' || d.status === 'FAILED' || d.error || /kill|terminat|stopped/i.test(content))) {
      killIdx = 0;
    }
    if (killIdx >= 0) {
      const pending = pendingKills.splice(killIdx, 1)[0];
      const errStr = String(d.error || '');
      const notRunning = `${errStr}\n${content}`.match(/cannot kill task "([^"]+)":\s*task is not running/i);
      if (notRunning) {
        events.push({ type: 'task_end', taskId: notRunning[1], status: 'done', summary: '已结束', endedAt: ts });
        return events;
      }
      const failed = d.status === 'ERROR' || d.status === 'FAILED' || Boolean(errStr.trim());
      if (failed) {
        for (const taskId of pending.taskIds) {
          events.push({ type: 'task_kill_failed', taskId, callId: pending.callId, summary: '终止失败，继续运行', at: ts });
        }
        return events;
      }
      for (const taskId of pending.taskIds) {
        events.push({ type: 'task_end', taskId, status: 'killed', summary: '已终止', endedAt: ts });
      }
      return events;
    }
  }

  // Background command, timer/cron schedule, or workflow:
  // Real background launches have status === 'RUNNING' and a clean "<uuid>/task-<N>" line.
  const bgMatch = d.status === 'RUNNING'
    && content.match(/^Tool is running as a background task with task id:\s*([0-9a-f-]+\/task-\d+)\s*$/m);
  if (bgMatch) {
    const taskId = bgMatch[1].trim();
    const shortId = taskId.split('/').pop();
    const descMatch = content.match(/^Task Description:\s*([^\n]+)/m);
    const logMatch = content.match(/^Task logs are available at:\s*file:\/\/([^\s\n]+)/m);
    const description = descMatch ? oneLine(descMatch[1], 140) : shortId;
    const logFile = logMatch ? logMatch[1].trim() : '';
    const kind = classifyBackgroundKind(description, logFile);
    events.push({ type: 'task_start', taskId, shortId, kind, description, logFile, startedAt: ts });
    return events;
  }

  // Subagent launched: "Created the following subagent:\n{ \"conversationId\": \"...\" }"
  if (/^Created the following subagent:\r?\n\{/m.test(content)) {
    const idMatch = content.match(/"conversationId"\s*:\s*"([0-9a-f-]+)"/i);
    const logMatch = content.match(/"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/);
    if (idMatch) {
      const taskId = idMatch[1];
      const meta = consumePendingSubagent(pendingSubagents, d);
      events.push({
        type: 'task_start',
        taskId,
        shortId: `sub-${taskId.slice(0, 6)}`,
        kind: 'subagent',
        description: formatSubagentDescription(meta, taskId),
        subagentType: meta?.typeName || '',
        subagentRole: meta?.role || '',
        subagentModel: meta?.model || '',
        promptPreview: meta?.promptPreview || '',
        logFile: logMatch ? logMatch[1] : '',
        startedAt: ts,
      });
    }
    return events;
  }

  // Reconcile from `manage_task` status checks ("Task: <id>\nStatus: RUNNING|COMPLETED|...").
  const statusMatch = content.match(/^Task:\s*([0-9a-f-]+\/task-\d+)\s*\r?\nStatus:\s*(\w+)/m);
  if (statusMatch) {
    const taskId = statusMatch[1].trim();
    const st = statusMatch[2].toUpperCase();
    const logMatch = content.match(/^Log:\s*file:\/\/([^\s\n]+)/m);
    const logFile = logMatch ? logMatch[1].trim() : '';
    if (st === 'RUNNING') {
      events.push({ type: 'task_tick', taskId, status: 'running', logFile, endedAt: ts });
    } else if (['COMPLETED', 'DONE', 'FAILED', 'CANCELED', 'CANCELLED', 'KILLED', 'ERROR'].includes(st)) {
      const norm = st === 'FAILED' || st === 'ERROR' ? 'error' : (st === 'COMPLETED' || st === 'DONE' ? 'done' : 'killed');
      events.push({ type: 'task_end', taskId, status: norm, endedAt: ts });
    }
    return events;
  }

  // Attempting to kill an already-finished task reconciles stale running status.
  const notRunning = String(d.error || content).match(/cannot kill task "([^"]+)":\s*task is not running/i);
  if (notRunning) {
    events.push({ type: 'task_end', taskId: notRunning[1], status: 'done', summary: '已结束', endedAt: ts });
  }
  return events;
}

function parseSystemMessage(d) {
  const content = String(d.content || '');
  const ts = Date.parse(d.created_at) || Date.now();
  const msgMatch = content.match(/\[Message\][^\n]*?sender=(\S+)[^\n]*?content=([\s\S]*)$/);
  if (!msgMatch) return [];
  const sender = msgMatch[1];
  const body = msgMatch[2].replace(/<\/SYSTEM_MESSAGE>\s*$/g, '').trim();

  // Server restart stops all prior subagents and background tasks in this conversation.
  if (/All your subagents and background tasks have been stopped/i.test(body)) {
    return [{ type: 'tasks_reset', summary: '会话重启已停止', endedAt: ts }];
  }

  // Background task finished (command, one-shot timer, workflow):
  const finished = body.match(/Task id "([^"]+)" finished with result:\s*([\s\S]*)/);
  if (finished) {
    const taskId = finished[1];
    const resultText = finished[2].trim();
    const exitMatch = resultText.match(/Command exited with code (\d+)/);
    const failed = (exitMatch && exitMatch[1] !== '0') || /\b(error|failed|exception)\b/i.test(resultText.slice(0, 200));
    const summary = exitMatch
      ? `exit ${exitMatch[1]}`
      : oneLine(resultText.split('\n').find((l) => l.trim() && !l.startsWith('The tool\'s output')) || '已完成', 100);
    return [{ type: 'task_end', taskId, status: failed ? 'error' : 'done', summary, endedAt: ts }];
  }

  // Background task explicitly canceled:
  const canceled = body.match(/Task id "([^"]+)" was canceled/i);
  if (canceled) {
    return [{ type: 'task_end', taskId: canceled[1], status: 'killed', summary: '已取消', endedAt: ts }];
  }

  // Notification from a task sender:
  // "Background command is still running after 900s" (NotificationTimeoutSeconds) and recurring crons MUST stay running!
  if (sender.includes('/task-')) {
    const stillRunning = /is still running|still running after|cron|recurring/i.test(body);
    return [{
      type: stillRunning ? 'task_tick' : 'task_end',
      taskId: sender,
      status: stillRunning ? 'running' : 'done',
      summary: oneLine(body, 100),
      endedAt: ts,
    }];
  }
  if (UUID_RE.test(sender)) {
    const stillRunning = /(?:is\s+still\s+running|still\s+running|still\s+working|in\s+progress|progress\s+update|running\s+step|正在运行|仍在执行|仍在运行|进行中|进度更新|尚未完成)/i.test(body);
    return [{
      type: stillRunning ? 'task_tick' : 'task_end',
      taskId: sender,
      status: stillRunning ? 'running' : 'done',
      summary: oneLine(body, 100),
      endedAt: ts,
    }];
  }
  return [];
}

// Adapter factory for Antigravity CLI (`agy`) transcript_full.jsonl / transcript.jsonl lines.
// Each instance maintains its own pending `invoke_subagent` metadata queue so concurrent sessions never cross-talk.
export function createAgyAdapter() {
  const pendingSubagents = [];
  const pendingKills = [];

  return function adapt(d) {
    if (!d || typeof d !== 'object') return [];
    if (d.type === 'USER_INPUT') {
      pendingSubagents.length = 0;
      pendingKills.length = 0;
      const text = extractUserRequest(d.content);
      return text ? [{ type: 'user', text }] : [];
    }
    if (d.type === 'PLANNER_RESPONSE') {
      const out = [];
      if (d.model) out.push({ type: 'model', model: d.model });
      const inTok = Number(d.input_tokens) || 0;
      const cacheReadTok = Number(d.cache_read_tokens) || 0;
      const outTok = Number(d.output_tokens) || 0;
      if (inTok > 0 || cacheReadTok > 0) {
        // Verified on live agy transcript_full.jsonl: input_tokens is uncached delta, separate from cache_read_tokens.
        out.push({
          type: 'usage',
          engine: 'agy',
          model: d.model || '',
          contextTokens: inTok + cacheReadTok,
          inputTokens: inTok,
          cacheReadTokens: cacheReadTok,
          outputTokens: outTok,
        });
      }
      if (typeof d.thinking === 'string' && d.thinking.trim()) {
        out.push({ type: 'thinking', text: d.thinking.trim() });
      }
      const tools = Array.isArray(d.tool_calls) ? d.tool_calls : [];
      for (const tc of tools) {
        out.push({ type: 'tool', name: tc.name, summary: agyToolSummary(tc.name, tc.args || tc.arguments) });
        if (isInvokeSubagentTool(tc.name)) {
          pendingSubagents.push(extractInvokeSubagentMeta(tc));
          if (pendingSubagents.length > MAX_PENDING_SUBAGENTS) pendingSubagents.shift();
        }
        // Detect explicit task kill via manage_task: mark as `stopping` until tool result confirms.
        if (tc.name === 'manage_task') {
          const action = unwrapArg((tc.args || tc.arguments)?.Action);
          const taskId = unwrapArg((tc.args || tc.arguments)?.TaskId);
          if (action === 'kill' && taskId) {
            const callId = String(tc?.id || tc?.call_id || tc?.tool_call_id || '');
            const at = Date.parse(d.created_at) || Date.now();
            pendingKills.push({ callId, taskIds: [taskId], wallAt: at });
            out.push({ type: 'task_stopping', taskId, callId, summary: '正在终止', at });
          }
        }
        // Detect explicit subagent kill via manage_subagents: mark as `stopping` until tool result confirms.
        if (isManageSubagentsTool(tc.name)) {
          const raw = tc.args || tc.arguments || {};
          const action = unwrapArg(raw.Action);
          const ids = unwrapArg(raw.ConversationIds);
          if (action === 'kill' && Array.isArray(ids)) {
            const validIds = ids.filter((id) => typeof id === 'string' && id);
            if (validIds.length) {
              const callId = String(tc?.id || tc?.call_id || tc?.tool_call_id || '');
              const at = Date.parse(d.created_at) || Date.now();
              pendingKills.push({ callId, taskIds: validIds, wallAt: at });
              for (const id of validIds) {
                out.push({ type: 'task_stopping', taskId: id, callId, summary: '正在终止', at });
              }
            }
          }
        }
      }
      if (typeof d.content === 'string' && d.content.trim()) {
        out.push({ type: 'text', text: d.content.trim() });
      }
      if (d.status === 'DONE' && tools.length === 0) {
        out.push({ type: 'turn_end' });
      }
      return out;
    }
    if (d.type === 'GENERIC') return parseGenericTasks(d, pendingSubagents, pendingKills);
    if (d.type === 'SYSTEM_MESSAGE') {
      const evs = parseSystemMessage(d);
      if (evs.some((ev) => ev.type === 'tasks_reset')) {
        pendingSubagents.length = 0;
        pendingKills.length = 0;
      }
      return evs;
    }
    return [];
  };
}

export const agyAdapter = createAgyAdapter();

// Subagent conversations always start with a SYSTEM_MESSAGE prompt rather than a USER_INPUT.
// Cache classification per transcript path so repeated polls avoid redundant disk reads.
const subagentTranscriptCache = new Map();

export function isSubagentTranscript(file) {
  if (!file) return false;
  const cached = subagentTranscriptCache.get(file);
  if (cached !== undefined) return cached;
  const first = readFirstJsonLine(file);
  if (!first || typeof first !== 'object' || !first.type) return false;
  const isSub = first.type === 'SYSTEM_MESSAGE';
  subagentTranscriptCache.set(file, isSub);
  if (subagentTranscriptCache.size > 256) subagentTranscriptCache.delete(subagentTranscriptCache.keys().next().value);
  return isSub;
}

// Locate an active or idle `agy` process's exact conversation transcript via:
//   1. open presence/<uuid>.lock (only top-level interactive sessions hold a presence lock; authoritative!)
//   2. open log/cli-*.log FD (held open for the entire lifetime of agy), skipping subagents
//   3. cmdline `-r <uuid>` / `--resume <uuid>` fallback
//   4. open conversations/<uuid>.db FD (ONLY when not contradicted by a fresh cli.log that has
//      never created/resumed/streamed any conversation yet — prevents startup `ListConversations`
//      cache-miss DB opens from hijacking a brand-new session!)
export function createAgyLocator({ home = defaultAgyHome(), files = openFiles, argsOf = procArgs } = {}) {
  return async (pid) => {
    const opened = await files(pid);
    for (const file of opened) {
      const m = PRESENCE_RE.exec(file);
      if (m) {
        const root = path.dirname(path.dirname(file));
        return agyTranscriptPath(m[1], root);
      }
    }

    let resumeId = '';
    const getResumeId = async () => {
      if (resumeId !== '') return resumeId;
      try {
        const cmd = await argsOf(pid);
        const m = RESUME_FLAG_RE.exec(String(cmd || ''));
        resumeId = m ? m[1] : null;
      } catch {
        resumeId = null;
      }
      return resumeId;
    };

    const LOG_TAIL_BYTES = 256 * 1024;
    let sawCliLog = false;
    let cliLogComplete = false;
    const loggedConvIds = new Set();
    for (const file of opened) {
      if (!CLI_LOG_RE.test(file)) continue;
      sawCliLog = true;
      try {
        const st = fs.statSync(file);
        if (st.size <= LOG_TAIL_BYTES) cliLogComplete = true;
      } catch {
        // ignore stat errors
      }
      const tail = readTailSlice(file, LOG_TAIL_BYTES);
      if (!tail) continue;
      const ids = [...tail.matchAll(LOG_CONV_RE)].map((m) => m[1]);
      for (const id of ids) loggedConvIds.add(id.toLowerCase());
      const root = path.dirname(path.dirname(file));
      for (let i = ids.length - 1; i >= 0; i--) {
        const found = agyTranscriptPath(ids[i], root);
        if (found && !isSubagentTranscript(found)) return found;
      }
    }

    const rid = await getResumeId();
    if (rid) {
      const found = agyTranscriptPath(rid, home);
      if (found && !isSubagentTranscript(found)) return found;
    }

    // If we read the entire cli-*.log from byte 0 and agy has NEVER created, resumed, or streamed
    // any conversation yet, any open `conversations/*.db` FD is a startup `ListConversations` /
    // summary-reconciliation cache read, NOT this session's active conversation.
    if (sawCliLog && cliLogComplete && loggedConvIds.size === 0) {
      return null;
    }

    const dbCandidates = [];
    for (const file of opened) {
      const m = CONV_DB_RE.exec(file);
      if (!m) continue;
      const root = path.dirname(path.dirname(file));
      const found = agyTranscriptPath(m[1], root);
      if (found && !isSubagentTranscript(found)) {
        dbCandidates.push({ id: m[1], path: found });
      }
    }
    if (dbCandidates.length === 1) return dbCandidates[0].path;
    if (dbCandidates.length > 1) {
      const preferred = rid ? dbCandidates.find((c) => c.id.toLowerCase() === rid.toLowerCase()) : null;
      return (preferred || dbCandidates[0]).path;
    }

    return null;
  };
}

// Return the authoritative conversation UUID held by an interactive `agy` process's presence lock, if any.
export async function agyPresenceConversationId(pid, { files = openFiles } = {}) {
  if (!pid) return null;
  try {
    const opened = await files(pid);
    for (const file of opened) {
      const m = PRESENCE_RE.exec(file);
      if (m) return m[1];
    }
  } catch {
    // process exited or unreadable
  }
  return null;
}

// While an `agy` turn is actively executing (including long thinking pauses and tool calls),
// `agy` holds `conversations/<uuid>.db` open. Exclude native `/btw` child DBs when a primary
// presence lock exists so side-question activity never masquerades as primary turn activity.
export async function hasAgyActiveDb(pid, { files = openFiles } = {}) {
  if (!pid) return false;
  try {
    const opened = await files(pid);
    const primary = opened.map((file) => PRESENCE_RE.exec(file)?.[1]).find(Boolean);
    return opened.some((file) => {
      const id = CONV_DB_RE.exec(file)?.[1];
      return Boolean(id && (!primary || id.toLowerCase() === primary.toLowerCase()));
    });
  } catch {
    return false;
  }
}

const DEFAULT_AGY_MODEL_LINES = [
  ['gemini-helium-xhigh', 'Gemini Helium (XHigh)'],
  ['gemini-helium-high', 'Gemini Helium (High)'],
  ['gemini-helium-medium', 'Gemini Helium (Medium)'],
  ['gemini-helium-low', 'Gemini Helium (Low)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-argon-high', 'Gemini 4 Argon (High)'],
  ['gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'],
  ['gemini-4-argon-low', 'Gemini 4 Argon (Low)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
  ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
  ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
];

function buildAgyModelEntry(id, label) {
  const m = String(label || '').match(/^(.+?)\s+\((Low|Medium|High|XHigh|Max)\)$/i);
  if (m) {
    return { id, label: label.trim(), family: m[1].trim(), effort: m[2].toLowerCase() };
  }
  const idEff = String(id || '').match(/-(low|medium|high|xhigh|max)$/i);
  return { id, label: label.trim(), family: label.trim(), effort: idEff ? idEff[1].toLowerCase() : '' };
}

export function parseAgyModelsOutput(raw) {
  const clean = String(raw || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n');
  const seen = new Map();
  for (const line of clean.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /fetching available models/i.test(trimmed)) continue;
    const m = trimmed.match(/^([a-z0-9][a-z0-9._-]{2,})(?:[ \t]*\t[ \t]*| {2,})(.+?)\s*$/i);
    if (!m) continue;
    seen.set(m[1], buildAgyModelEntry(m[1], m[2]));
  }
  return [...seen.values()];
}

export const DEFAULT_AGY_MODELS = DEFAULT_AGY_MODEL_LINES.map(([id, label]) => buildAgyModelEntry(id, label));

let cachedAgyModels = null;
let cachedAgyModelsAt = 0;

export async function listAgyModels({ force = false, execImpl = execFile } = {}) {
  if (!force && cachedAgyModels && Date.now() - cachedAgyModelsAt < 10 * 60 * 1000) {
    return cachedAgyModels;
  }
  const parsed = await new Promise((resolve) => {
    execImpl('agy', ['models'], {
      timeout: 6000,
      env: { ...process.env, PATH: `${process.env.HOME || ''}/.local/bin:${process.env.PATH || ''}` },
    }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(parseAgyModelsOutput(stdout));
    });
  });
  cachedAgyModels = parsed.length ? parsed : DEFAULT_AGY_MODELS;
  cachedAgyModelsAt = Date.now();
  return cachedAgyModels;
}

// Parse live status, model, reasoning effort, and background task/subagent counts from the bottom
// status line of an `agy` tmux pane, e.g.:
//   "? for shortcuts                                         Gemini 4 Carbon · high"
//   "? for shortcuts                       Gemini 4 Neon · high · 1 task(s) · /tasks"
//   "? for shortcuts                     Gemini Neon · high · 2 subagents · /agents"
//   "? for shortcuts   Gemini Neon · high · 1 task(s) · 2 subagents · /agents"
//   "esc to cancel                                           Gemini 4 Neon · xhigh"
//   "? for shortcuts                                         Orchestrator (Carbon)"
export function parseAgyStatusBar(screen) {
  const lines = String(screen || '').split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-6);
  const trailingTokenRe = /\s*·\s*(?:(\d+)\s+task\(s\)|(\d+)\s+subagents?|\/tasks|\/agents)\s*$/i;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const isReady = /^\s*\?\s+for\s+shortcuts\b/i.test(line);
    const isWorking = /^\s*esc\s+to\s+(?:cancel|interrupt)\b/i.test(line)
      || /\besc\s+to\s+(?:cancel|interrupt)\b/i.test(line);
    let stripped = line;
    let parsedTaskCount = null;
    let parsedSubagentCount = null;
    while (true) {
      const tok = stripped.match(trailingTokenRe);
      if (!tok) break;
      if (tok[1] !== undefined && parsedTaskCount === null) parsedTaskCount = Number(tok[1]);
      if (tok[2] !== undefined && parsedSubagentCount === null) parsedSubagentCount = Number(tok[2]);
      stripped = stripped.slice(0, tok.index).trimEnd();
    }
    const taskCount = parsedTaskCount !== null ? parsedTaskCount : ((isReady || isWorking) ? 0 : null);
    const subagentCount = parsedSubagentCount !== null ? parsedSubagentCount : ((isReady || isWorking) ? 0 : null);
    const m = stripped.match(/(?:(?:\?\s+for\s+shortcuts|esc\s+to\s+(?:cancel|interrupt)).*?\s{2,}|\s{6,})([A-Za-z][A-Za-z0-9 .()+-]{2,48}?)(?:\s*·\s*(low|medium|high|xhigh|max))?\s*$/i);
    if (m) {
      const family = m[1].trim();
      if (!/^(for shortcuts|to cancel|to interrupt|ctrl\+|shift\+)/i.test(family)) {
        const effort = m[2] ? m[2].toLowerCase() : '';
        return {
          family,
          effort,
          display: effort ? `${family} · ${effort}` : family,
          state: isWorking ? 'working' : (isReady ? 'ready' : ''),
          taskCount,
          subagentCount,
        };
      }
    }
    if (isReady || isWorking) {
      return {
        family: '',
        effort: '',
        display: '',
        state: isWorking ? 'working' : 'ready',
        taskCount,
        subagentCount,
      };
    }
  }
  return null;
}

export function parseAgyFooter(screen) {
  const bar = parseAgyStatusBar(screen);
  if (!bar || !bar.family) return null;
  return { family: bar.family, effort: bar.effort, display: bar.display };
}

export function inferEffortFromModel(model) {
  const s = String(model || '').trim();
  const dot = s.match(/·\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i);
  if (dot) return dot[1].toLowerCase();
  const paren = s.match(/\((minimal|low|medium|high|xhigh|max|ultra|persistent)\)\s*$/i);
  if (paren) return paren[1].toLowerCase();
  const dash = s.match(/-(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i);
  if (dash) return dash[1].toLowerCase();
  return '';
}

let agyMetaCache = { mtimeMs: 0, titles: new Map() };

export const AGY_RELAUNCH_FLAGS = '--dangerously-skip-permissions';
const AGY_SESSION_BRAIN_CONV_RE = /[/\\]brain[/\\]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[/\\]/i;
const AGY_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

export function isValidAgyConversationId(id) {
  return UUID_RE.test(String(id || '').trim());
}

export function isValidAgyModelSlug(slug) {
  return AGY_MODEL_SLUG_RE.test(String(slug || '').trim());
}

export function resolveAgyConversationId(session) {
  if (!session) return '';
  for (const field of ['conversationId', 'conversation_id', 'agyConversationId', 'agy_conversation_id']) {
    const raw = String(session[field] || '').trim();
    if (raw && isValidAgyConversationId(raw)) return raw;
  }
  const transcript = String(session.transcript || '').trim();
  if (transcript) {
    const m = AGY_SESSION_BRAIN_CONV_RE.exec(transcript);
    if (m && isValidAgyConversationId(m[1])) return m[1].toLowerCase();
  }
  return '';
}

// Resolve the `--model` slug for a session when one is known; display-only model strings
// (e.g. "Gemini 4 Neon · high") are mapped back to the catalog slug when possible, else omitted.
export function resolveAgyModelSlug(session) {
  if (!session) return '';
  for (const field of ['modelSlug', 'model_slug', 'modelId', 'model_id']) {
    const raw = String(session[field] || '').trim();
    if (raw && isValidAgyModelSlug(raw)) return raw;
  }
  const rawModel = String(session.model || '').trim();
  if (rawModel && isValidAgyModelSlug(rawModel)) return rawModel;
  const display = rawModel || (session.modelFamily
    ? (session.effort ? `${session.modelFamily} · ${session.effort}` : String(session.modelFamily))
    : '');
  if (!display) return '';
  const exact = DEFAULT_AGY_MODELS.find((m) => m.id.toLowerCase() === display.toLowerCase() || m.label.toLowerCase() === display.toLowerCase());
  if (exact) return exact.id;
  const m = display.match(/^(.+?)\s*·\s*([a-z]+)$/i);
  const family = (m ? m[1] : display).trim().toLowerCase();
  const effort = (m ? m[2] : String(session.effort || '')).trim().toLowerCase();
  if (!effort) return '';
  const hit = DEFAULT_AGY_MODELS.find((entry) => entry.family.toLowerCase() === family && entry.effort === effort);
  return hit ? hit.id : '';
}

export function isAgyQuotaExhaustedScreen(screen) {
  return /\b(?:individual quota reached|quota exhausted|usage limit reached)\b/i.test(String(screen || ''));
}

export function buildAgyRelaunchCommand({
  conversationId = '',
  model = '',
  yolo = true,
  allowNoConversation = false,
  flags = null,
  bin = 'agy',
} = {}) {
  const id = String(conversationId || '').trim();
  const slug = String(model || '').trim();
  if (slug && !isValidAgyModelSlug(slug)) throw new Error(`invalid agy model slug: ${slug}`);
  const effFlags = flags !== null && flags !== undefined
    ? String(flags).trim()
    : (yolo ? AGY_RELAUNCH_FLAGS : '');
  const parts = [String(bin || 'agy').trim() || 'agy', effFlags];
  if (isValidAgyConversationId(id)) {
    parts.push('-r', id);
  } else if (!(allowNoConversation === true && !id)) {
    return '';
  }
  if (slug) parts.push('--model', slug);
  return parts.filter(Boolean).join(' ');
}

function isFreshEmptyAgySession(session) {
  return Boolean(
    session
    && !String(session.transcript || '').trim()
    && !String(session.conversationId || '').trim()
    && !String(session.conversation_id || '').trim()
    && !String(session.agyConversationId || '').trim()
    && !String(session.agy_conversation_id || '').trim()
    && !(Array.isArray(session.turns) && session.turns.length > 0)
    && !String(session.lastText || '').trim()
    && !String(session.lastPrompt || '').trim()
    && !String(session.title || '').trim()
    && !session.turn
    && !(Number(session.turnCount || 0) > 0),
  );
}

export function planAgyRelaunch(session, { force = false, allowNoConversation = false, yolo = true } = {}) {
  if (!session) return { ok: false, reason: 'session-not-found' };
  if (session.kind !== 'agy') return { ok: false, reason: 'not-agy' };
  if (session.dormant) return { ok: false, reason: 'dormant' };
  if (session.pending) return { ok: false, reason: 'pending' };
  if (session.status === 'working' && !force) return { ok: false, reason: 'working' };
  const conversationId = resolveAgyConversationId(session);
  const canSkipConv = !conversationId && allowNoConversation === true && isFreshEmptyAgySession(session);
  if (!conversationId && !canSkipConv) return { ok: false, reason: 'invalid-conversation-id' };
  const model = resolveAgyModelSlug(session);
  const command = buildAgyRelaunchCommand({
    conversationId,
    model,
    yolo,
    allowNoConversation: canSkipConv,
  });
  if (!command) return { ok: false, reason: 'invalid-conversation-id' };
  return {
    ok: true,
    conversationId,
    model,
    command,
  };
}

export function selectRelaunchableAgySessions(sessions, {
  minAgeSec = 0,
  includeAll = false,
  force = false,
  includeBackground = false,
  includeBlocked = false,
  includeNoConversation = false,
  excludeKeys = null,
  now = Date.now(),
} = {}) {
  const minAge = Math.max(0, Number(minAgeSec) || 0);
  const effIncludeBackground = Boolean(includeAll || includeBackground);
  const effIncludeBlocked = Boolean(includeAll || includeBlocked);
  const effIncludeNoConversation = Boolean(includeAll || includeNoConversation);
  const excluded = excludeKeys instanceof Set
    ? excludeKeys
    : (excludeKeys ? new Set(excludeKeys) : null);
  const restartable = [];
  const skipped = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session) continue;
    const base = { key: session.key || '', name: session.name || session.tmuxSession || '' };
    if (excluded && base.key && excluded.has(base.key)) {
      skipped.push({ ...base, reason: 'excluded' });
      continue;
    }
    if (session.kind !== 'agy') {
      skipped.push({ ...base, reason: 'not-agy' });
      continue;
    }
    if (session.dormant) {
      skipped.push({ ...base, reason: 'dormant' });
      continue;
    }
    if (session.pending) {
      skipped.push({ ...base, reason: 'pending' });
      continue;
    }
    if (session.status === 'working') {
      if (!force) {
        skipped.push({ ...base, reason: 'working' });
        continue;
      }
    } else if (session.status === 'background') {
      if (!effIncludeBackground) {
        skipped.push({ ...base, reason: 'not-idle:background' });
        continue;
      }
    } else if (session.status === 'blocked') {
      if (!effIncludeBlocked) {
        skipped.push({ ...base, reason: 'not-idle:blocked' });
        continue;
      }
    } else if (session.status !== 'idle') {
      skipped.push({ ...base, reason: `not-idle:${session.status || 'unknown'}` });
      continue;
    }
    const conversationId = resolveAgyConversationId(session);
    const canSkipConv = !conversationId && effIncludeNoConversation && isFreshEmptyAgySession(session);
    if (!conversationId && !canSkipConv) {
      skipped.push({ ...base, reason: 'no-conversation-id' });
      continue;
    }
    const since = Number(session.statusSince || 0);
    const ageSec = since > 0 ? Math.max(0, (now - since) / 1000) : Infinity;
    if (minAge > 0 && ageSec < minAge) {
      skipped.push({ ...base, reason: 'too-young' });
      continue;
    }
    const model = resolveAgyModelSlug(session);
    const command = buildAgyRelaunchCommand({
      conversationId,
      model,
      allowNoConversation: canSkipConv,
    });
    if (!command) {
      skipped.push({ ...base, reason: 'no-conversation-id' });
      continue;
    }
    restartable.push({
      ...base,
      session,
      conversationId,
      model,
      command,
    });
  }
  return { restartable, skipped };
}

export function readAgyConversationTitle(convId, home = defaultAgyHome()) {
  if (!convId) return '';
  const metaFile = path.join(home, 'cache', 'conversation_metadata.json');
  try {
    const st = fs.statSync(metaFile);
    if (st.mtimeMs !== agyMetaCache.mtimeMs) {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const titles = new Map();
      for (const [id, entry] of Object.entries(parsed?.conversations || {})) {
        const t = entry?.summary?.Title;
        if (typeof t === 'string' && t.trim()) titles.set(id.toLowerCase(), t.trim());
      }
      agyMetaCache = { mtimeMs: st.mtimeMs, titles };
    }
    return agyMetaCache.titles.get(String(convId).toLowerCase()) || '';
  } catch {
    return '';
  }
}
