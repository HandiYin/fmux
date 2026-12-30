import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readClaudeMeta } from './agent-files.mjs';
import { agyAdapter, createAgyLocator } from './agy.mjs';
import { createCodexLocator } from './codex-transcript.mjs';
import { createDshLocator, dshAdapter, readZstdText } from './dsh.mjs';
import { parseJsonLines, parseJsonLinesWithOffsets, readTailSlice, readTailSliceWithMeta } from './jsonl.mjs';
import { procCwd, procStartMs } from './procs.mjs';
import { log, oneLine } from './util.mjs';
export { readClaudeMeta };

// Each adapter turns one transcript line (parsed JSON) into zero or more events:
//   { type: 'text', text }           assistant prose
//   { type: 'tool', name, summary }  a tool call
//   { type: 'user', text }           a prompt typed by the user
//   { type: 'turn_end', durationMs } the agent handed control back

function toolSummary(input) {
  if (input == null) return '';
  if (typeof input === 'string') return oneLine(input, 90);
  if (Array.isArray(input.command)) return oneLine(input.command.join(' '), 90);
  const pick = input.description || input.command || input.cmd || input.pattern;
  if (pick) return oneLine(String(pick), 90);
  const file = input.file_path || input.path;
  if (typeof file === 'string') return path.basename(file);
  const other = input.query || input.url || input.prompt || input.skill;
  return other ? oneLine(String(other), 90) : '';
}

function parseArgs(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function codexToolSummary(rawArgs) {
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    const execCmdMatch = trimmed.match(/\bexec_command\s*\(\s*\{[\s\S]*?(?:^|[{,\s])cmd\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/);
    if (execCmdMatch) {
      const rawLit = execCmdMatch[1];
      let cmd = rawLit.slice(1, -1);
      if (rawLit[0] === '"') {
        try { cmd = JSON.parse(rawLit); } catch {}
      }
      if (cmd) return oneLine(cmd, 90);
    }
    const evalLoadMatch = trimmed.match(/\beval\s*\(\s*load\s*\(\s*["'`]([^"'`]+)["'`]\s*\)\s*\)/);
    if (evalLoadMatch) {
      return oneLine(`eval ${path.basename(evalLoadMatch[1])}`, 90);
    }
  }
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) && typeof rawArgs.cmd === 'string') {
    return oneLine(rawArgs.cmd, 90);
  }
  return toolSummary(rawArgs);
}

function extractCodexOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const parts = [];
    for (const item of output) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object') {
        if (typeof item.text === 'string') parts.push(item.text);
        else if (typeof item.output === 'string') parts.push(item.output);
      }
    }
    return parts.join('\n');
  }
  if (output && typeof output === 'object') {
    if (typeof output.text === 'string') return output.text;
    if (typeof output.output === 'string') return output.output;
  }
  return '';
}

function parseCodexToolResultJson(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  if (typeof val.exit_code === 'number') return val.exit_code !== 0;
  if (typeof val.metadata?.exit_code === 'number') return val.metadata.exit_code !== 0;
  if (typeof val.is_error === 'boolean') return val.is_error;
  return null;
}

function tryParseCodexToolJsonText(rawText) {
  const s = String(rawText || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try {
    return parseCodexToolResultJson(JSON.parse(s));
  } catch {
    return null;
  }
}

function detectCodexToolError(p) {
  if (p.is_error === true) return true;
  if (p.is_error === false) return false;
  const rawOutput = p.output;
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const direct = parseCodexToolResultJson(rawOutput);
    if (direct !== null) return direct;
  }
  if (Array.isArray(rawOutput)) {
    for (const item of rawOutput) {
      if (typeof item === 'string') {
        const res = tryParseCodexToolJsonText(item);
        if (res !== null) return res;
      } else if (item && typeof item === 'object') {
        const direct = parseCodexToolResultJson(item);
        if (direct !== null) return direct;
        if (typeof item.text === 'string') {
          const res = tryParseCodexToolJsonText(item.text);
          if (res !== null) return res;
        } else if (typeof item.output === 'string') {
          const res = tryParseCodexToolJsonText(item.output);
          if (res !== null) return res;
        }
      }
    }
  }
  const text = extractCodexOutputText(rawOutput).trim();
  if (!text) return false;
  const parsedRes = tryParseCodexToolJsonText(text);
  if (parsedRes !== null) return parsedRes;
  // Fallback only to line-anchored / standalone metadata patterns so stdout containing
  // `"exit_code": 1` in a successful command never triggers a false positive.
  const exitedMatch = text.match(/^(?:Process exited with code|Exit code:?)\s+(-?\d+)\b/im);
  if (exitedMatch) return Number(exitedMatch[1]) !== 0;
  if (/^\s*Script failed\b/im.test(text) || /\bScript failed\b/i.test(text)) return true;
  return false;
}

function parseCodexEventTs(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) return rawTs;
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const ms = Date.parse(rawTs);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

const CLAUDE_INTERNAL_TAG_RE = /^<(?:local-command-|command-name|command-message|command-args|command-stdout|command-stderr|system-reminder|task-notification|teammate-message|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)/i;
const CLAUDE_APP_WRAPPER_RE = /^<(?:PROJECT_CONTEXT|TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL|AUTO_COUNCIL_GATE)\b/i;

function extractClaudeUserText(rawContent) {
  let raw = '';
  if (typeof rawContent === 'string') {
    raw = rawContent;
  } else if (Array.isArray(rawContent)) {
    const textParts = [];
    for (const b of rawContent) {
      if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      }
    }
    raw = textParts.join('\n');
  } else {
    return '';
  }
  const pasted = [];
  let text = raw.replace(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g, (_, inner) => {
    pasted.push(inner.trim());
    return ' ';
  }).trim();
  if (!text) text = pasted.join('\n').trim();
  if (!text) return '';
  if (CLAUDE_INTERNAL_TAG_RE.test(text)) return '';
  if (text.startsWith('<') && !CLAUDE_APP_WRAPPER_RE.test(text)) return '';
  return text;
}

export const adapters = {
  claude(d) {
    if (!d || typeof d !== 'object') return [];
    if (d.isSidechain) return [];
    if (d.type === 'assistant') {
      const out = [];
      const u = d.message?.usage;
      if (u && typeof u === 'object') {
        const inTok = Number(u.input_tokens) || 0;
        const ccTok = Number(u.cache_creation_input_tokens) || 0;
        const crTok = Number(u.cache_read_input_tokens) || 0;
        const total = inTok + ccTok + crTok;
        if (total > 0) {
          // Verified on live Claude JSONL: total prompt context = input + cache_creation + cache_read.
          out.push({
            type: 'usage',
            engine: 'claude',
            model: d.message?.model || '',
            contextTokens: total,
            inputTokens: inTok,
            cacheCreationTokens: ccTok,
            cacheReadTokens: crTok,
            outputTokens: Number(u.output_tokens) || 0,
          });
        }
      }
      const content = Array.isArray(d.message?.content) ? d.message.content : [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) out.push({ type: 'thinking', text: b.thinking.trim() });
        else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push({ type: 'text', text: b.text.trim() });
        else if (b.type === 'tool_use') {
          const ev = { type: 'tool', name: b.name, summary: toolSummary(b.input) };
          if (typeof b.id === 'string' && b.id) ev.id = b.id;
          out.push(ev);
        }
      }
      return out;
    }
    if (d.type === 'user' && !d.isMeta) {
      const content = d.message?.content;
      const results = [];
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b && typeof b === 'object' && b.type === 'tool_result') {
            const hasId = typeof b.tool_use_id === 'string' && b.tool_use_id.length > 0;
            const hasErrFlag = typeof b.is_error === 'boolean';
            if (hasId || hasErrFlag) {
              results.push({
                type: 'tool_result',
                toolUseId: hasId ? b.tool_use_id : '',
                isError: b.is_error === true,
              });
            }
          }
        }
      }
      const text = extractClaudeUserText(content);
      if (text) return [{ type: 'user', text }, ...results];
      return results;
    }
    if (d.type === 'system' && d.subtype === 'turn_duration') return [{ type: 'turn_end', durationMs: d.durationMs }];
    return [];
  },

  codex(d) {
    if (!d || typeof d !== 'object') return [];
    const p = d.payload && typeof d.payload === 'object' ? d.payload : {};
    if (d.type === 'turn_context') {
      const model = String(p.model || '').trim();
      const effort = String(p.effort || p.reasoning_effort || p.collaboration_mode?.settings?.reasoning_effort || '').trim().toLowerCase();
      return (model || effort) ? [{ type: 'model', model, effort }] : [];
    }
    if (d.type === 'session_meta') {
      const model = String(p.model || '').trim();
      const effort = String(p.effort || p.reasoning_effort || '').trim().toLowerCase();
      return (model || effort) ? [{ type: 'model', model, effort }] : [];
    }
    if (d.type === 'response_item') {
      if (p.type === 'reasoning') {
        const parts = [];
        for (const s of Array.isArray(p.summary) ? p.summary : []) {
          if (typeof s?.text === 'string' && s.text.trim()) parts.push(s.text.trim());
        }
        if (!parts.length) {
          for (const c of Array.isArray(p.content) ? p.content : []) {
            if (typeof c?.text === 'string' && c.text.trim()) parts.push(c.text.trim());
          }
        }
        const text = parts.join('\n').trim();
        return text ? [{ type: 'thinking', text }] : [];
      }
      if (p.type === 'message' && p.role === 'assistant') {
        const content = Array.isArray(p.content) ? p.content : [];
        const text = content
          .filter((c) => c && typeof c === 'object' && c.type === 'output_text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('')
          .trim();
        if (!text) return [];
        const ev = { type: 'text', text };
        if (typeof p.phase === 'string' && p.phase) {
          Object.defineProperty(ev, 'phase', {
            value: p.phase,
            enumerable: false,
            configurable: true,
          });
        }
        return [ev];
      }
      if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        const args = parseArgs(p.arguments ?? p.input ?? p.action);
        const id = String(p.call_id || p.id || '').trim();
        const ev = { type: 'tool', name: p.name || 'shell', summary: codexToolSummary(args) };
        if (id) ev.id = id;
        return [ev];
      }
      if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output') {
        const callId = String(p.call_id || p.id || '').trim();
        if (!callId) return [];
        return [{ type: 'tool_result', toolUseId: callId, isError: detectCodexToolError(p) }];
      }
      return [];
    }
    if (d.type === 'event_msg') {
      if (p.type === 'token_count' && p.info?.last_token_usage) {
        const lu = p.info.last_token_usage;
        const ctxTok = Number(lu.input_tokens) || 0;
        if (ctxTok > 0) {
          // Verified on live Codex rollout JSONL: last_token_usage.input_tokens ALREADY includes cached_input_tokens.
          return [{
            type: 'usage',
            engine: 'codex',
            model: '',
            contextTokens: ctxTok,
            cachedInputTokens: Number(lu.cached_input_tokens) || 0,
            outputTokens: Number(lu.output_tokens) || 0,
            modelContextWindow: Number(p.info.model_context_window) || 0,
          }];
        }
        return [];
      }
      if (p.type === 'task_complete') {
        const errMsg = typeof p.error === 'string' ? p.error.trim() : String(p.error?.message || '').trim();
        const turnEnd = { type: 'turn_end', durationMs: Number(p.duration_ms) || undefined };
        if (errMsg) return [{ type: 'text', text: `⚠️ Codex Error: ${errMsg}` }, turnEnd];
        const lastMsg = typeof p.last_agent_message === 'string' ? p.last_agent_message.trim() : '';
        return lastMsg ? [{ type: 'text', text: lastMsg, fallback: true }, turnEnd] : [turnEnd];
      }
      if (p.type === 'error') {
        const errMsg = typeof p.message === 'string' ? p.message.trim() : String(p.error?.message || p.error || '').trim();
        return errMsg ? [{ type: 'text', text: `⚠️ Codex Error: ${errMsg}` }] : [];
      }
      if (p.type === 'agent_reasoning' && typeof p.text === 'string' && p.text.trim()) {
        return [{ type: 'thinking', text: p.text.trim() }];
      }
      if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) return [{ type: 'user', text: p.message.trim() }];
      // Paginated-history Codex writes UserMessage items instead of user_message events.
      if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        const content = Array.isArray(p.item.content) ? p.item.content : [];
        const text = content
          .filter((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('\n')
          .trim();
        return text ? [{ type: 'user', text }] : [];
      }
      if (p.type === 'item_completed' && p.item?.type === 'SubAgentActivity') {
        const item = p.item;
        const id = String(item.agent_thread_id || item.id || '').trim();
        if (!id) return [];
        const kind = String(item.kind || '').trim().toLowerCase();
        const rawPath = String(item.agent_path || '').trim();
        const seg = rawPath ? (rawPath.split('/').filter(Boolean).pop() || rawPath) : '';
        const model = String(item.model || '').trim();
        const effort = String(item.reasoning_effort || '').trim().toLowerCase();
        const modelHint = model ? (effort ? `${model} · ${effort}` : model) : '';
        const labelBase = seg || `Subagent ${id.slice(0, 8)}`;
        const label = modelHint ? `${labelBase} (${modelHint})` : labelBase;
        const ts = parseCodexEventTs(d.timestamp ?? d.ts ?? item.timestamp);
        if (kind === 'started') {
          return [{
            type: 'task_start',
            id,
            taskId: id,
            shortId: `sub-${id.slice(0, 6)}`,
            kind: 'subagent',
            label,
            description: label,
            subagentRole: seg,
            subagentModel: modelHint || model,
            ...(ts ? { startedAt: ts } : {}),
          }];
        }
        if (kind === 'completed' || kind === 'failed' || kind === 'cancelled' || kind === 'errored') {
          const status = (kind === 'failed' || kind === 'errored') ? 'error' : 'done';
          const summaryMap = {
            completed: seg ? `子代理完成：${seg}` : '子代理已完成',
            cancelled: seg ? `子代理取消：${seg}` : '子代理已取消',
            failed: seg ? `子代理失败：${seg}` : '子代理执行失败',
            errored: seg ? `子代理出错：${seg}` : '子代理执行出错',
          };
          return [{
            type: 'task_end',
            id,
            taskId: id,
            status,
            summary: summaryMap[kind] || summaryMap.completed,
            ...(ts ? { endedAt: ts } : {}),
          }];
        }
        return [];
      }
    }
    return [];
  },

  pi(d) {
    if (!d || typeof d !== 'object') return [];
    if (d.type !== 'message') return [];
    const m = d.message && typeof d.message === 'object' ? d.message : {};
    if (m.role === 'assistant') {
      const out = [];
      const content = Array.isArray(m.content) ? m.content : [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) out.push({ type: 'thinking', text: b.thinking.trim() });
        else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push({ type: 'text', text: b.text.trim() });
        else if (b.type === 'toolCall') out.push({ type: 'tool', name: b.name, summary: toolSummary(b.arguments) });
      }
      if (m.stopReason && m.stopReason !== 'toolUse') out.push({ type: 'turn_end' });
      return out;
    }
    if (m.role === 'user') {
      const text = (Array.isArray(m.content)
        ? m.content.filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
        : String(m.content || '')).trim();
      return text ? [{ type: 'user', text }] : [];
    }
    return [];
  },

  agy: agyAdapter,
  dsh: dshAdapter,
};

function extractEventId(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw.uuid ?? raw.event_id ?? raw.turn_id ?? raw.message_id ?? raw.id;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed || null;
}

const adaptEntries = (entries, adapter) => entries.flatMap(({ raw, byteOffset = null }) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  let rawEvents;
  try {
    rawEvents = adapter(raw);
  } catch (err) {
    log('warn', 'transcript.adapter_error', {
      byteOffset,
      type: typeof raw.type === 'string' ? raw.type : '',
      message: err?.message || String(err),
    });
    return [];
  }
  const events = Array.isArray(rawEvents) ? rawEvents : [];
  if (!events.length) return [];
  const rawTs = raw.ts ?? raw.timestamp ?? raw.created_at ?? raw.createdAt ?? raw.updatedAt ?? raw.time ?? null;
  const eventId = extractEventId(raw);
  return events.map((ev) => {
    if (!ev || typeof ev !== 'object') return ev;
    const next = { ...ev };
    if (typeof ev.phase === 'string' && ev.phase && !Object.prototype.hasOwnProperty.call(next, 'phase')) {
      Object.defineProperty(next, 'phase', {
        value: ev.phase,
        enumerable: false,
        configurable: true,
      });
    }
    if (rawTs != null && rawTs !== '' && next.ts == null && next.timestamp == null) next.ts = rawTs;
    if (eventId && !next.eventId) next.eventId = eventId;
    if (typeof byteOffset === 'number' && Number.isFinite(byteOffset) && next.byteOffset == null) {
      next.byteOffset = byteOffset;
    }
    return next;
  });
});

const adaptLines = (text, adapter) => adaptEntries(parseJsonLines(text).map((raw) => ({ raw, byteOffset: null })), adapter);

function readTranscriptText(file, maxBytes) {
  if (String(file || '').endsWith('.zstd')) {
    const full = readZstdText(file);
    return full === null ? null : (full.length > maxBytes ? full.slice(-maxBytes) : full);
  }
  return readTailSlice(file, maxBytes);
}

// Follows a JSONL (or multi-frame .zstd JSONL) transcript and returns events appended since the last read.
export class Tail {
  constructor(file, adapter, { fromStart = false, offset = null } = {}) {
    this.file = file;
    this.adapter = adapter;
    this.isZstd = String(file || '').endsWith('.zstd');
    this.partial = '';
    this.partialBuf = Buffer.alloc(0);
    this.readOffset = 0;
    this.deliveredOffset = 0;
    this.offset = 0;
    this.lineCount = 0;
    if (fromStart) return;
    if (this.isZstd) {
      try {
        this.offset = fs.statSync(file).size;
        this.readOffset = this.offset;
        this.deliveredOffset = this.offset;
        const text = readZstdText(file);
        this.lineCount = text ? text.split('\n').filter(Boolean).length : 0;
      } catch {
        this.offset = 0;
        this.readOffset = 0;
        this.deliveredOffset = 0;
        this.lineCount = 0;
      }
      return;
    }
    if (Number.isFinite(offset) && offset >= 0) {
      this.offset = offset;
      this.readOffset = offset;
      this.deliveredOffset = offset;
      return;
    }
    try {
      const size = fs.statSync(file).size;
      this.offset = size;
      this.readOffset = size;
      this.deliveredOffset = size;
    } catch {
      this.offset = 0;
      this.readOffset = 0;
      this.deliveredOffset = 0;
    }
  }

  read() {
    let size;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return [];
    }
    if (this.isZstd) {
      if (size === this.offset) return [];
      const text = readZstdText(this.file);
      if (text === null) return [];
      const lines = text.split('\n').filter(Boolean);
      if (lines.length < this.lineCount) this.lineCount = 0;
      const fresh = lines.slice(this.lineCount);
      this.lineCount = lines.length;
      this.offset = size;
      this.readOffset = size;
      this.deliveredOffset = size;
      return fresh.length ? adaptLines(fresh.join('\n'), this.adapter) : [];
    }
    if (size < this.readOffset) {
      this.readOffset = 0;
      this.deliveredOffset = 0;
      this.offset = 0;
      this.partial = '';
      this.partialBuf = Buffer.alloc(0);
    }
    if (size === this.readOffset) return [];
    const fd = fs.openSync(this.file, 'r');
    try {
      const toRead = size - this.readOffset;
      const buf = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, this.readOffset);
      if (bytesRead <= 0) return [];
      this.readOffset += bytesRead;
      const chunk = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      const combined = this.partialBuf.length ? Buffer.concat([this.partialBuf, chunk]) : chunk;
      const cut = combined.lastIndexOf(0x0a);
      if (cut < 0) {
        this.partialBuf = Buffer.from(combined);
        this.partial = this.partialBuf.toString('utf8');
        return [];
      }
      const completeBuf = combined.subarray(0, cut);
      const remainder = combined.subarray(cut + 1);
      this.partialBuf = remainder.length ? Buffer.from(remainder) : Buffer.alloc(0);
      this.partial = this.partialBuf.toString('utf8');
      this.deliveredOffset = this.readOffset - this.partialBuf.length;
      this.offset = this.deliveredOffset;
      return adaptLines(completeBuf.toString('utf8'), this.adapter);
    } finally {
      fs.closeSync(fd);
    }
  }
}

// Last assistant prose, model, and last user prompt near the end of a transcript, for the dashboard preview.
export function lastExchange(file, adapter, maxBytes = 768 * 1024) {
  const text = readTranscriptText(file, maxBytes);
  if (text === null) return {};
  const result = {};
  for (const ev of adaptLines(text, adapter)) {
    if (ev.type === 'text') {
      if (ev.fallback && result.text) continue;
      result.text = ev.text;
    } else if (ev.type === 'user') {
      result.prompt = ev.text;
      result.text = '';
    } else if (ev.type === 'model') {
      if (ev.model) result.model = ev.model;
      if (ev.effort) result.effort = ev.effort;
    }
  }
  return result;
}

// The turns near the end of a transcript with stable anchor metadata (eventId, byteOffset, truncatedByBytes, fileSize).
export function lastTurnsWithMeta(file, adapter, maxBytes = 2 * 1024 * 1024) {
  let events = [];
  let truncatedByBytes = false;
  let fileSize = 0;

  if (String(file || '').endsWith('.zstd')) {
    const full = readZstdText(file);
    if (full === null) return { turns: [], truncatedByBytes: false, fileSize: 0 };
    try { fileSize = fs.statSync(file).size; } catch {}
    truncatedByBytes = full.length > maxBytes;
    const startIdx = truncatedByBytes ? full.length - maxBytes : 0;
    const prevIsLf = startIdx > 0 && full.charCodeAt(startIdx - 1) === 10;
    const slice = truncatedByBytes ? full.slice(startIdx) : full;
    const nlIdx = slice.indexOf('\n');
    const bodyText = (truncatedByBytes && !prevIsLf) ? (nlIdx >= 0 ? slice.slice(nlIdx + 1) : '') : slice;
    events = adaptEntries(parseJsonLines(bodyText).map((raw) => ({ raw, byteOffset: null })), adapter);
  } else {
    const meta = readTailSliceWithMeta(file, maxBytes);
    if (!meta) return { turns: [], truncatedByBytes: false, fileSize: 0 };
    truncatedByBytes = meta.truncatedByBytes;
    fileSize = meta.fileSize;
    events = adaptEntries(parseJsonLinesWithOffsets(meta.bodyBuf, meta.baseByteOffset), adapter);
  }

  const turns = [];
  let current = null;
  const eventTs = (ev) => {
    if (!ev || typeof ev !== 'object') return null;
    if (ev.ts != null && ev.ts !== '') return ev.ts;
    if (ev.timestamp != null && ev.timestamp !== '') return ev.timestamp;
    return null;
  };
  const touchTurnMeta = (turn, ev, ts) => {
    if (!turn) return;
    if (ts != null && ts !== '') {
      if (turn.ts == null) turn.ts = ts;
      turn.updatedAt = ts;
    }
    if (turn.eventId == null && typeof ev?.eventId === 'string' && ev.eventId) {
      turn.eventId = ev.eventId;
    }
    if (turn.byteOffset == null && typeof ev?.byteOffset === 'number' && Number.isFinite(ev.byteOffset)) {
      turn.byteOffset = ev.byteOffset;
    }
  };
  const ensure = () => {
    if (!current || current.done) {
      current = { prompt: '', texts: [], thoughts: [], tools: [], done: false, eventId: null, byteOffset: null };
      turns.push(current);
    }
    return current;
  };
  const toolsById = new Map();
  for (const ev of events) {
    const ts = eventTs(ev);
    if (ev.type === 'user') {
      if (current) current.done = true;
      toolsById.clear();
      current = { prompt: ev.text, texts: [], thoughts: [], tools: [], done: false, eventId: null, byteOffset: null };
      touchTurnMeta(current, ev, ts);
      turns.push(current);
    } else if (ev.type === 'thinking') {
      const t = ensure();
      t.thoughts.push(ev.text.slice(0, 2000));
      if (t.thoughts.length > 8) t.thoughts.shift();
      touchTurnMeta(t, ev, ts);
    } else if (ev.type === 'tool') {
      const t = ensure();
      t.toolCount = (Number(t.toolCount) || 0) + 1;
      const tool = { name: ev.name || 'tool', summary: ev.summary || '' };
      if (ts != null) tool.ts = ts;
      if (typeof ev.id === 'string' && ev.id) toolsById.set(ev.id, tool);
      t.tools.push(tool);
      if (t.tools.length > 20) t.tools.shift();
      touchTurnMeta(t, ev, ts);
    } else if (ev.type === 'tool_result') {
      const target = (ev.toolUseId && toolsById.get(ev.toolUseId)) || null;
      if (target) target.isError = Boolean(ev.isError);
    } else if (ev.type === 'text') {
      const t = ensure();
      if (ev.fallback && t.texts.length > 0) {
        touchTurnMeta(t, ev, ts);
        continue;
      }
      const phase = typeof ev.phase === 'string' && ev.phase ? ev.phase : '';
      if (phase) {
        if (!Array.isArray(t.textPhases)) {
          t.textPhases = t.texts.map(() => '');
        }
        t.textPhases.push(phase);
      } else if (Array.isArray(t.textPhases)) {
        t.textPhases.push('');
      }
      t.texts.push(ev.text);
      touchTurnMeta(t, ev, ts);
    } else if (ev.type === 'turn_end' && current) {
      current.done = true;
      touchTurnMeta(current, ev, ts);
    }
  }
  return { turns, truncatedByBytes, fileSize };
}

// The turns near the end of a transcript, oldest first: { prompt, texts, thoughts, tools, done }.
// A turn starts at a prompt typed by the user. `done` is false for a turn the agent is still working on.
export function lastTurns(file, adapter, maxBytes = 2 * 1024 * 1024) {
  return lastTurnsWithMeta(file, adapter, maxBytes).turns;
}

// ---- locating the transcript of a running agent process ----

const HOME = os.homedir();
const claudeTranscripts = new Map();

function claudeTranscript(sessionId) {
  if (!sessionId) return null;
  if (claudeTranscripts.has(sessionId)) return claudeTranscripts.get(sessionId);
  const root = path.join(HOME, '.claude', 'projects');
  let found = null;
  try {
    for (const dir of fs.readdirSync(root)) {
      const candidate = path.join(root, dir, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
  } catch {
    // no projects directory yet
  }
  if (found) claudeTranscripts.set(sessionId, found);
  return found;
}

function newestSince(files, sinceMs) {
  let best = null;
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs >= sinceMs && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
    } catch {
      // removed meanwhile
    }
  }
  return best?.file || null;
}

// pi names the session directory of a working directory: "/home/u/proj" gives "--home-u-proj--",
// "C:\\Users\\u\\proj" gives "--C--Users-u-proj--".
export function piSessionDir(cwd) {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

// `hint.cwd` is the directory tmux reports for the pane. It stands in where the system does not
// give the working directory of a process (Windows).
const codexTranscript = createCodexLocator();
const agyTranscript = createAgyLocator();
const dshTranscript = createDshLocator();

async function piTranscript(pid, hint) {
  const cwd = (await procCwd(pid)) || hint.cwd;
  if (!cwd) return null;
  const dir = path.join(HOME, '.pi', 'agent', 'sessions', piSessionDir(cwd));
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
    return newestSince(files, (await procStartMs(pid)) - 5000);
  } catch {
    return null;
  }
}

export async function locateTranscriptDetail(kind, pid, meta, hint = {}) {
  if (kind === 'codex') {
    if (typeof codexTranscript.resolve === 'function') {
      return codexTranscript.resolve(pid, hint);
    }
    const file = await codexTranscript(pid, hint);
    return { file, reason: file ? 'matched' : 'title_unmatched', lockId: null };
  }
  const file = await locateTranscript(kind, pid, meta, hint);
  return { file, reason: file ? 'matched' : 'unmatched', lockId: null };
}

export async function locateTranscript(kind, pid, meta, hint = {}) {
  if (kind === 'claude') return claudeTranscript(meta?.sessionId);
  if (kind === 'codex') return codexTranscript(pid, hint);
  if (kind === 'pi') return piTranscript(pid, hint);
  if (kind === 'agy') return agyTranscript(pid, hint);
  if (kind === 'dsh') return dshTranscript(pid, hint);
  return null;
}
