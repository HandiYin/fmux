import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh, sleep } from './util.mjs';

// On Windows the `tmux` command is psmux, a tmux for Windows that takes the same commands.
// The few places where it differs are marked WINDOWS below.
const WINDOWS = process.platform === 'win32';
export const TMUX_BIN = process.env.FMUX_TMUX || 'tmux';

// -u: tmux writes UTF-8 whatever the locale of this process is. A service started by launchd has
// none. psmux always writes UTF-8 and does not know the flag.
const tmux = async (args, options) => (await sh(TMUX_BIN, WINDOWS ? args : ['-u', ...args], options)).replace(/\r\n/g, '\n');

// No "#": that character starts a format, and psmux may not read a lone one the way tmux does.
const SEP = '|~|';
const FIELDS = [
  'session_name', 'window_index', 'window_name', 'pane_index', 'pane_id', 'pane_pid',
  'pane_current_command', 'pane_current_path', 'pane_title', 'session_attached',
  'window_activity', 'pane_in_mode', 'pane_dead', 'session_windows', 'window_panes', 'pane_tty',
  '@fmux_hub_session_id', '@fmux_session_id', 'session_created',
];

// Keys a card button or fmuxctl may send. Anything else is rejected.
export const KEYS = {
  enter: 'Enter', esc: 'Escape', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  tab: 'Tab', btab: 'BTab', space: 'Space', bs: 'BSpace',
  'c-c': 'C-c', 'c-d': 'C-d', 'c-u': 'C-u', 'c-l': 'C-l', 'c-o': 'C-o', 'c-r': 'C-r',
  pgup: 'PPage', pgdn: 'NPage',
  y: 'y', n: 'n',
  0: '0', 1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
};

function noServer(err) {
  return /no server running|no sessions|No such file or directory|error connecting/i.test(`${err.stderr || ''} ${err.message || ''}`);
}

export async function listPanes() {
  let out;
  try {
    out = await tmux(['list-panes', '-a', '-F', FIELDS.map((f) => `#{${f}}`).join(SEP)]);
  } catch (err) {
    if (noServer(err)) return [];
    throw err;
  }
  const panes = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const v = line.split(SEP);
    if (v.length !== FIELDS.length) continue;
    const p = Object.fromEntries(FIELDS.map((f, i) => [f, v[i]]));
    if (p.pane_dead === '1') continue;
    const panePid = Number(p.pane_pid) || 0;
    const sessionCreated = Number(p.session_created) || 0;
    const paneInstanceId = p.pane_id ? `${p.pane_id}:${sessionCreated}:${panePid}` : '';
    panes.push({
      sessionName: p.session_name,
      windowIndex: Number(p.window_index),
      windowName: p.window_name,
      paneIndex: Number(p.pane_index),
      paneId: p.pane_id,
      panePid,
      sessionCreated,
      paneInstanceId,
      command: p.pane_current_command,
      cwd: p.pane_current_path,
      title: p.pane_title,
      tty: p.pane_tty,
      clients: Number(p.session_attached),
      activityAt: Number(p.window_activity) * 1000,
      inMode: p.pane_in_mode === '1',
      single: p.session_windows === '1' && p.window_panes === '1',
      hubLogicalId: p['@fmux_hub_session_id'] || null,
      legacyLogicalId: p['@fmux_session_id'] || null,
      logicalId: p['@fmux_hub_session_id'] || p['@fmux_session_id'] || null,
    });
  }
  return panes;
}

// Last time any tmux client received keyboard input, in ms. 0 when no client is attached.
export async function lastClientActivity() {
  // psmux drops the format of list-clients, so on Windows nobody counts as "at the keyboard".
  if (WINDOWS) return 0;
  try {
    const out = await tmux(['list-clients', '-F', '#{client_activity}']);
    return Math.max(0, ...out.split('\n').map((s) => Number(s) * 1000).filter(Number.isFinite));
  } catch (err) {
    if (noServer(err)) return 0;
    throw err;
  }
}

export async function capture(paneId, { history = 0 } = {}) {
  const args = ['capture-pane', '-p', '-J', '-t', paneId];
  if (history > 0) args.push('-S', `-${history}`);
  const out = await tmux(args);
  return out.replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
}

async function leaveCopyMode(paneId) {
  const inMode = (await tmux(['display-message', '-p', '-t', paneId, '#{pane_in_mode}'])).trim();
  if (inMode === '1') await tmux(['send-keys', '-t', paneId, '-X', 'cancel']);
}

// One line sent key by key. tmux reads a trailing ";" in an argument as a command separator, so it is escaped.
async function typeLine(paneId, line) {
  const clean = line.replace(/\t/g, '  ').replace(/[\u0000-\u001f\u007f]/g, '');
  if (!clean) return;
  await tmux(['send-keys', '-t', paneId, '-l', '--', clean.endsWith(';') ? `${clean.slice(0, -1)}\\;` : clean]);
}

// Ctrl+J as "new line" is known to work in the agents on a Unix terminal. On Windows only one
// line is typed, and several lines are pasted.
const MAX_TYPED_LINES = WINDOWS ? 1 : 40;
const MAX_TYPED_CHARS = 4000;
let pasteSeq = 0;

// Can this text go in key by key, with Ctrl+J between lines? "@" opens a file picker in the
// agents' input box, where Enter would pick a file and not send the message.
export function canType(text) {
  return !text.includes('@') && text.length <= MAX_TYPED_CHARS && text.split('\n').length <= MAX_TYPED_LINES;
}

// Put text into a pane and press Enter.
//
// Pasted text (the default) goes through a tmux buffer and arrives as one block. An agent marks a
// multi-line paste as "pasted from somewhere else". `typed` is one line sent key by key before
// the paste: what the agent reads as written by its user. `keys: true` sends the whole text key
// by key, with `newline` (a tmux key name) between lines.
export async function sendText(paneId, text, { enter = true, typed = '', keys = false, newline = 'C-j' } = {}) {
  await leaveCopyMode(paneId);
  const lead = typed.replace(/\s+/g, ' ').trim();
  if (lead) {
    await typeLine(paneId, lead);
    if (text.length) await tmux(['send-keys', '-t', paneId, keys ? newline : 'Space']);
  }
  let pasted = false;
  if (keys && canType(text)) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await tmux(['send-keys', '-t', paneId, newline]);
      await typeLine(paneId, lines[i]);
    }
  } else if (WINDOWS && text.length > 0 && canType(text)) {
    // send-keys -l is the command psmux users lean on most. One line goes that way.
    await typeLine(paneId, text);
  } else if (text.length > 0) {
    // Not argv: tmux would read a trailing ";" as a command separator, and a long text may not fit.
    // Unique per-call buffer name prevents concurrent sends (e.g. main + BTW branch) from colliding.
    const cleanText = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const buffer = `fmux-${process.pid}-${++pasteSeq}`;
    if (WINDOWS) {
      // psmux loads a buffer from a file. It does not say that it reads "-" as standard input.
      const file = path.join(os.tmpdir(), `fmux-paste-${process.pid}-${Date.now()}-${pasteSeq}.txt`);
      fs.writeFileSync(file, cleanText, { mode: 0o600 });
      try {
        await tmux(['load-buffer', '-b', buffer, file]);
      } finally {
        fs.rmSync(file, { force: true });
      }
    } else {
      await tmux(['load-buffer', '-b', buffer, '-'], { input: cleanText });
    }
    await tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', paneId]);
    pasted = true;
  }
  if (enter) {
    // Give Ink/BubbleTea TUIs (agy/claude/codex/dsh) enough settle time after bracketed paste
    // (`\x1b[201~`) so Enter submits cleanly instead of being dropped or turned into a newline.
    const enterDelay = pasted
      ? (text.includes('\n') || text.length > 300 ? 520 : (text.length > 80 ? 360 : 260))
      : 160;
    await sleep(enterDelay);
    await tmux(['send-keys', '-t', paneId, 'Enter']);
  }
}

export async function sendKeys(paneId, keys) {
  const mapped = keys.map((k) => {
    const key = KEYS[String(k).toLowerCase()];
    if (!key) throw new Error(`key not allowed: ${k}`);
    return key;
  });
  await leaveCopyMode(paneId);
  for (const key of mapped) {
    await tmux(['send-keys', '-t', paneId, key]);
    if (mapped.length > 1) await sleep(60);
  }
}

export const SESSION_NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,47}$/u;

async function hasServer() {
  try {
    await tmux(['list-sessions', '-F', '#{session_name}']);
    return true;
  } catch {
    return false;
  }
}

export async function newSession({ name, cwd, command, logicalId }) {
  if (!SESSION_NAME_RE.test(name)) throw new Error('会话名只能用中英文、数字、_ 和 -（最长 48）');
  // -P -F: print the id of the new pane, which is the surest way to address it afterwards.
  const args = ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', name, '-x', '160', '-y', '48', '-c', cwd];
  // Under systemd, a tmux server started from here would live in the hub's control group and
  // die with every hub restart. So the session that starts the server gets a scope of its own.
  // With a server up, tmux only passes the request on and systemd has no part in it. A user
  // manager that does not answer must not stop a session from being made.
  let out = null;
  if (process.env.INVOCATION_ID && !(await hasServer())) {
    out = await sh('systemd-run', ['--user', '--scope', '--quiet', '--collect', TMUX_BIN, '-u', ...args]).catch(() => null);
  }
  out ??= await tmux(args);
  if (logicalId) await setSessionIdentity(out.trim(), logicalId);
  if (command) {
    await sleep(300);
    const paneId = /^%\d+$/.test(out.trim()) ? out.trim() : `=${name}:`;
    await sendText(paneId, command);
  }
}

export async function renameSession(oldName, newName) {
  if (!SESSION_NAME_RE.test(newName)) throw new Error('tmux 会话名只能用中英文、数字、_ 和 -（最长 48，不含空格或冒号）');
  await tmux(['rename-session', '-t', `=${oldName}`, newName]);
}

export async function setSessionIdentity(paneId, logicalId) {
  await tmux(['set-option', '-p', '-t', paneId, '@fmux_hub_session_id', logicalId]);
}

export async function killSession(name) {
  await tmux(['kill-session', '-t', `=${name}`]);
}
