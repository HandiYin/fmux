import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALLOWED_MODELS = new Set(['deepseek-chat', 'deepseek-reasoner']);
const MAX_CONTEXT_TURNS = 6;
const MAX_CONTEXT_CHARS = 12000;
const MAX_HISTORY_MESSAGES = 24;

function resolveDeepSeekConfig({ apiKey = '', baseUrl = '' } = {}) {
  let key = String(apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  let url = String(baseUrl || '').trim();
  if (!key || !url) {
    try {
      const raw = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8');
      if (!key) {
        const m = raw.match(/api[_-]?key\s*:\s*['"]?([^\s'"]+)/i) || raw.match(/token\s*:\s*['"]?([^\s'"]+)/i);
        if (m) key = m[1].trim();
      }
      if (!url) {
        const u = raw.match(/base[_-]?url\s*:\s*['"]?(https?:\/\/[^\s'"]+)/i);
        if (u) url = u[1].trim();
      }
    } catch {
      // no local credentials
    }
  }
  const normalizedBase = (url || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const endpoint = normalizedBase.endsWith('/chat/completions')
    ? normalizedBase
    : `${normalizedBase}/chat/completions`;
  return { apiKey: key, endpoint };
}

export function buildSessionContextText(session, turns = []) {
  const headerLines = [
    `Active session: ${session?.name || 'unknown'} (${session?.kind || 'agent'})`,
    session?.cwd ? `Working directory: ${session.cwd}` : '',
    session?.model ? `Session model: ${session.model}` : '',
    session?.status ? `Session status: ${session.status}` : '',
  ].filter(Boolean);

  const recent = Array.isArray(turns) ? turns.slice(-MAX_CONTEXT_TURNS) : [];
  const blocks = [];
  let budget = MAX_CONTEXT_CHARS;
  for (let i = recent.length - 1; i >= 0 && budget > 200; i--) {
    const t = recent[i] || {};
    const prompt = String(t.prompt || '').trim();
    const reply = Array.isArray(t.texts) ? t.texts.join('\n\n').trim() : String(t.text || '').trim();
    const parts = [];
    if (prompt) parts.push(`User: ${prompt.slice(0, 1800)}`);
    if (reply) parts.push(`Agent: ${reply.slice(0, 2600)}`);
    const block = parts.join('\n');
    if (!block) continue;
    if (block.length > budget) {
      blocks.unshift(block.slice(0, budget) + '…');
      budget = 0;
      break;
    }
    blocks.unshift(block);
    budget -= block.length + 12;
  }

  if (!blocks.length && session?.lastText) {
    blocks.push(`Latest output:\n${String(session.lastText).slice(0, 2000)}`);
  }

  return {
    contextTurns: blocks.length,
    text: `${headerLines.join('\n')}${blocks.length ? `\n\nRecent conversation context:\n${blocks.join('\n\n---\n\n')}` : ''}`,
  };
}

export function createBtwEngine({ apiKey = '', baseUrl = '', fetchImpl = globalThis.fetch } = {}) {
  return {
    async streamReply({
      session,
      turns = [],
      messages = [],
      model = 'deepseek-chat',
      includeContext = true,
      signal,
      onEvent,
    }) {
      const { apiKey: resolvedKey, endpoint } = resolveDeepSeekConfig({ apiKey, baseUrl });
      if (!resolvedKey) {
        throw new Error('DeepSeek API key 未配置（请检查 ~/.dsh/.credentials.yaml 或 DEEPSEEK_API_KEY）');
      }

      const chosenModel = ALLOWED_MODELS.has(String(model || '').trim())
        ? String(model).trim()
        : 'deepseek-chat';

      const cleanHistory = (Array.isArray(messages) ? messages : [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-MAX_HISTORY_MESSAGES)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 16000) }));

      if (!cleanHistory.length || cleanHistory[cleanHistory.length - 1].role !== 'user') {
        throw new Error('BTW 消息不能为空');
      }

      const ctx = includeContext ? buildSessionContextText(session, turns) : { contextTurns: 0, text: '' };
      const systemPrompt = [
        'You are the Side Talk (BTW) assistant inside PRTS WebMUX.',
        'The user is chatting with you in a side split-pane alongside an active coding agent session so they can ask quick questions, verify concepts, inspect ideas, or draft follow-up prompts WITHOUT interrupting or polluting the main agent session.',
        'Reply concisely and clearly in the user\'s language using clean Markdown.',
        'You do not have direct shell/file execution tools in this side pane—do not claim you ran commands or edited files.',
        ctx.text ? `\n[Main Session Context Snapshot]\n${ctx.text}` : '',
      ].filter(Boolean).join('\n');

      onEvent?.({ type: 'meta', model: chosenModel, contextTurns: ctx.contextTurns, includeContext: Boolean(includeContext) });

      const payload = {
        model: chosenModel,
        stream: true,
        messages: [{ role: 'system', content: systemPrompt }, ...cleanHistory],
      };
      if (chosenModel === 'deepseek-chat') payload.temperature = 0.6;

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolvedKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`DeepSeek BTW API error (${res.status}): ${errText.slice(0, 240) || res.statusText}`);
      }
      if (!res.body) {
        throw new Error('DeepSeek BTW API returned empty stream');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let content = '';
      let reasoning = '';

      const processLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return false;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') return true;
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch {
          return false;
        }
        const delta = parsed?.choices?.[0]?.delta || {};
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          onEvent?.({ type: 'reasoning', delta: delta.reasoning_content });
        }
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onEvent?.({ type: 'content', delta: delta.content });
        }
        return false;
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            if (processLine(line)) {
              try { await reader.cancel(); } catch {}
              onEvent?.({ type: 'done' });
              return { model: chosenModel, content, reasoning, contextTurns: ctx.contextTurns };
            }
          }
        }
        buf += decoder.decode();
        if (buf.trim()) {
          for (const line of buf.split('\n')) processLine(line);
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }

      onEvent?.({ type: 'done' });
      return { model: chosenModel, content, reasoning, contextTurns: ctx.contextTurns };
    },
  };
}
