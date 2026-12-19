// Heuristics over a captured pane. Used for agents that expose no status file, and to read
// the options of a dialog that is blocking an agent.

const FANCY_CURSOR = '[❯›▶→]';
const ANY_CURSOR = '[❯›▶→>]';
const CHECKBOX_RE = /^(?:\[([ xX✓✔])\]|([☐☑☒]))\s+/;
const NUMBERED_RE = new RegExp(`^\\s*(${ANY_CURSOR})?\\s*(?:(\\[[ xX✓✔]\\]|[☐☑☒])\\s+)?(\\d{1,2})[.)]\\s+(\\S.*)$`);
const CURSOR_RE = new RegExp(`^(\\s*)(${ANY_CURSOR})\\s+(\\S.*)$`);
const MENU_HINT_RE = /Enter to (confirm|select|continue|submit)|Esc to (cancel|exit|go back|skip)|enter\s+(?:Select|Submit|Confirm)|esc\s+(?:Skip|Cancel)|space\s+(?:Toggle|Select)|to navigate|to select|↑\s*\/?\s*↓/i;
const NAV_ENTER_RE = /Enter to (confirm|select|continue|submit)|enter\s+(?:Select|Submit|Confirm)|↑\s*\/?\s*↓\s*Navigate|space\s+Toggle/i;
const MULTI_HINT_RE = /space\s+(?:Toggle|to toggle|Select)|select all that apply|multi-?select/i;
const PROGRESS_RE = /^(Question\s+\d+\s*\/\s*\d+)\s*:?\s*(.*)$/i;
const WRITEIN_RE = /^(?:Write-in|Other|Type something|Custom|自定义)(?:\.{0,3}|…)?$/i;
const STATUS_FOOTER_RE = /^esc to (?:cancel|interrupt)\b|^\?\s+for shortcuts\b/i;

// Remove the side borders of a boxed dialog but keep the indentation inside it.
function stripBorder(line) {
  return line.replace(/^\s*[│┃|]\s?/, '').replace(/\s*[│┃|]\s*$/, '');
}

function parseCheckbox(text) {
  const m = text.match(CHECKBOX_RE);
  if (!m) return { hasBox: false, checked: false, label: text };
  const mark = m[1] ?? m[2] ?? '';
  const checked = /[xX✓✔☑☒]/.test(mark);
  return { hasBox: true, checked, label: text.slice(m[0].length).trim() };
}

function extractHeader(lines, first) {
  const slice = lines.slice(Math.max(0, first - 8), first);
  let startIdx = 0;
  for (let k = slice.length - 1; k >= 0; k--) {
    if (/^Question$/i.test(slice[k].trim())) {
      startIdx = k + 1;
      break;
    }
  }
  const raw = slice
    .slice(startIdx)
    .map((l) => l.trim())
    .filter((l) => l && !/^[─━═]+$/.test(l));
  let progress = '';
  const cleaned = [];
  for (const line of raw) {
    if (/^Question$/i.test(line)) continue;
    const pm = line.match(PROGRESS_RE);
    if (pm) {
      progress = pm[1];
      if (pm[2]?.trim()) cleaned.push(pm[2].trim());
      continue;
    }
    // Strip leading "? " banner from AGY ask_question header if duplicated with Question 1/1 line.
    const noQ = line.replace(/^\?\s+/, '');
    if (cleaned.includes(noQ)) continue;
    cleaned.push(line);
  }
  // If "? <text>" and "<text>" both appeared, keep only the clean <text>.
  const deduped = [];
  for (const l of cleaned) {
    const bare = l.replace(/^\?\s+/, '');
    if (l.startsWith('? ') && cleaned.some((o) => o !== l && o.includes(bare))) continue;
    deduped.push(l);
  }
  return { progress, question: deduped.slice(-3).join('\n') };
}

function findHintLine(lines, fromIdx) {
  const tail = lines.slice(fromIdx, fromIdx + 6);
  for (const raw of tail) {
    const t = raw.trim();
    if (!t || /^[─━═]+$/.test(t) || STATUS_FOOTER_RE.test(t)) continue;
    if (MENU_HINT_RE.test(t)) return t;
  }
  return '';
}

function enrichOption(opt) {
  const label = opt.label.trim();
  const recommended = /\(Recommended\)|（推荐）/i.test(label);
  const writeIn = WRITEIN_RE.test(label);
  return {
    ...opt,
    label,
    recommended,
    writeIn,
  };
}

function hasDialogContinuationAhead(lines, fromIdx, expected) {
  const limit = Math.min(lines.length, fromIdx + 8);
  for (let k = fromIdx; k < limit; k++) {
    const t = lines[k].trim();
    if (!t || /^[─━═]+$/.test(t)) continue;
    if (STATUS_FOOTER_RE.test(t)) return false;
    if (MENU_HINT_RE.test(t)) return true;
    const nm = lines[k].match(NUMBERED_RE);
    if (nm && Number(nm[3]) === expected) return true;
  }
  return false;
}

// A numbered choice list with a cursor on one option:
//   Do you want to proceed?
//   ❯ 1. Yes
//     2. Yes, and don't ask again
//     3. No
// Also supports AGY ask_question (ASCII `>` cursor + optional checkboxes + `↑/↓ Navigate · enter Select` hint).
function findNumbered(lines, screen = lines.join('\n')) {
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i].match(NUMBERED_RE);
    if (!first || first[3] !== '1') continue;
    const options = [];
    let j = i;
    let expected = 1;
    let hasStrictPromptCursor = false;
    let hasFancyCursor = false;
    let hasAsciiCursor = false;
    let hasCheckboxes = false;
    while (j < lines.length) {
      const line = lines[j];
      const trimmed = line.trim();
      if (trimmed && (MENU_HINT_RE.test(trimmed) || STATUS_FOOTER_RE.test(trimmed))) break;
      const m = line.match(NUMBERED_RE);
      if (m && Number(m[3]) === expected) {
        const cur = m[1] || '';
        if (cur) {
          if (cur === '❯') { hasStrictPromptCursor = true; hasFancyCursor = true; }
          else if (new RegExp(FANCY_CURSOR).test(cur)) hasFancyCursor = true;
          else hasAsciiCursor = true;
        }
        const preBox = m[2] ? parseCheckbox(`${m[2]} `) : { hasBox: false, checked: false };
        const postBox = preBox.hasBox ? { hasBox: false, checked: false, label: m[4].trim() } : parseCheckbox(m[4].trim());
        const hasBox = preBox.hasBox || postBox.hasBox;
        const checked = preBox.hasBox ? preBox.checked : postBox.checked;
        if (hasBox) hasCheckboxes = true;
        options.push({
          key: m[3],
          label: postBox.label,
          description: '',
          selected: Boolean(cur),
          checked,
        });
        expected++;
      } else if (trimmed === '' || /^[\s─━═]+$/.test(line)) {
        // blank line or horizontal rule
      } else if (/^\s{3,}\S/.test(line) && options.length) {
        // indented description under the previous option
        const prev = options[options.length - 1];
        prev.description = prev.description ? `${prev.description} ${trimmed}` : trimmed;
      } else if (
        options.length
        && !PROGRESS_RE.test(trimmed)
        && !/^[●○◉❯>$?]\s/.test(trimmed)
        && hasDialogContinuationAhead(lines, j + 1, expected)
      ) {
        // Hard-wrapped option continuation at column 0 (e.g. long CJK AGY ask_question options on 80-col tmux panes)
        const prev = options[options.length - 1];
        if (prev.description) prev.description = `${prev.description} ${trimmed}`;
        else prev.label = `${prev.label} ${trimmed}`;
      } else {
        break;
      }
      j++;
    }
    const hint = findHintLine(lines, j);
    const { progress, question } = extractHeader(lines, i);
    const hasCursor = hasStrictPromptCursor
      || (hasFancyCursor && Boolean(hint || progress || hasCheckboxes))
      || (hasAsciiCursor && Boolean(hint || progress));
    if (options.length >= 2 && hasCursor) {
      const multiSelect = hasCheckboxes || MULTI_HINT_RE.test(hint);
      const navEnter = multiSelect || NAV_ENTER_RE.test(hint);
      const candidate = {
        numbered: true,
        navEnter,
        multiSelect,
        progress,
        hint,
        question,
        options: options.map(enrichOption),
      };
      if (isRecapPromo(candidate, screen)) continue;
      best = candidate;
    }
  }
  return best;
}

// A cursor menu without numbers, moved with the arrow keys:
//   ❯ No, exit
//     Yes, I trust this folder
//   Enter to confirm · Esc to cancel
// The hint line is required: an agent's own input box also starts with a cursor.
function findMenu(lines, screen = lines.join('\n')) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(CURSOR_RE);
    if (!m) continue;
    const col = lines[i].indexOf(m[3], m[1].length + m[2].length);
    const isOption = (line) => line.length > col && line.slice(0, col).trim() === '' && /\S/.test(line[col]) && !MENU_HINT_RE.test(line.trim()) && !STATUS_FOOTER_RE.test(line.trim());
    const isIndentedDesc = (line) => {
      const trimmed = line.trim();
      if (!trimmed || MENU_HINT_RE.test(trimmed) || STATUS_FOOTER_RE.test(trimmed) || /^[─━═]+$/.test(trimmed)) return false;
      return line.length > col && line.slice(0, col + 1).trim() === '';
    };
    const isBlank = (line) => line.trim() === '';
    let start = i;
    while (start > 0) {
      if (isOption(lines[start - 1])) {
        start--;
        continue;
      }
      let probe = start - 1;
      while (probe >= 0 && (isBlank(lines[probe]) || isIndentedDesc(lines[probe])) && start - probe <= 3) probe--;
      if (probe >= 0 && isOption(lines[probe])) {
        start = probe;
      } else {
        break;
      }
    }
    let end = i;
    while (end < lines.length - 1) {
      const next = lines[end + 1];
      if (isOption(next) || isIndentedDesc(next)) {
        end++;
        continue;
      }
      if (isBlank(next)) {
        let probe = end + 1;
        while (probe < lines.length && isBlank(lines[probe]) && probe - end <= 2) probe++;
        if (probe < lines.length && isOption(lines[probe])) {
          end = probe;
          continue;
        }
      }
      break;
    }
    const hint = findHintLine(lines, end + 1);
    if (!hint) continue;
    let hasCheckboxes = false;
    const options = [];
    for (let k = start; k <= end; k++) {
      const line = lines[k];
      if (k === i || isOption(line)) {
        const raw = line.slice(col).trim();
        const box = parseCheckbox(raw);
        if (box.hasBox) hasCheckboxes = true;
        options.push({
          label: box.label,
          description: '',
          selected: k === i,
          checked: box.checked,
        });
      } else if (isIndentedDesc(line) && options.length) {
        const prev = options[options.length - 1];
        const desc = line.trim();
        prev.description = prev.description ? `${prev.description} ${desc}` : desc;
      }
    }
    if (options.length < 2) continue;
    const { progress, question } = extractHeader(lines, start);
    const multiSelect = hasCheckboxes || MULTI_HINT_RE.test(hint);
    const candidate = { numbered: false, navEnter: true, multiSelect, progress, hint, question, options: options.map(enrichOption) };
    if (isRecapPromo(candidate, screen)) continue;
    return candidate;
  }
  return null;
}

// Codex 0.179.0's seasonal recap promo is a non-blocking banner, not a confirmation dialog.
// Its "❯ 1. Watch now" option list and "esc dismiss · type to continue" footer otherwise
// look like a numbered menu and would mark the pane BLOCKED, stalling queue delivery.
const RECAP_BANNER_RE = /\b(?:Your \d{4} Codex Recap|Codex Recap|Based on sessions saved on this device)\b/i;
const RECAP_OPTION_RE = /^(?:Watch now|Watch \d{4} recap|Don[’']t ask again for \d{4})$/i;
function isRecapPromo(dialog, screen) {
  const labels = (dialog?.options || []).map((o) => String(o.label || '').trim()).filter(Boolean);
  if (!labels.some((label) => RECAP_OPTION_RE.test(label))) return false;
  const recapContext = RECAP_BANNER_RE.test(screen) || /\besc dismiss\s*[·•]\s*type to continue\b/i.test(screen);
  return recapContext;
}

export function findDialog(screen, window = 36) {
  const lines = screen.split('\n').slice(-window).map(stripBorder);
  return findNumbered(lines, screen) || findMenu(lines, screen);
}

// Keys that choose option `index`: its digit (for hotkey-numbered dialogs),
// or cursor moves from the selected option plus Enter (for arrow-navigated dialogs like AGY ask_question).
export function keysFor(dialog, index) {
  const option = dialog.options[index];
  if (!option) throw new Error('no such option');
  if (dialog.numbered && !dialog.navEnter && !dialog.multiSelect) return [option.key];
  const selected = Math.max(0, dialog.options.findIndex((o) => o.selected));
  const delta = index - selected;
  return [...Array(Math.abs(delta)).fill(delta > 0 ? 'down' : 'up'), 'enter'];
}

// Keys that toggle checkboxes in a multi-select dialog to match `targetIndices`, then press Enter to submit.
export function keysForMulti(dialog, targetIndices) {
  const wanted = new Set(targetIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < dialog.options.length));
  let cur = Math.max(0, dialog.options.findIndex((o) => o.selected));
  const keys = [];
  for (let i = 0; i < dialog.options.length; i++) {
    const opt = dialog.options[i];
    if (opt.writeIn) continue;
    const isChecked = Boolean(opt.checked);
    const shouldCheck = wanted.has(i);
    if (isChecked !== shouldCheck) {
      const delta = i - cur;
      if (delta !== 0) keys.push(...Array(Math.abs(delta)).fill(delta > 0 ? 'down' : 'up'));
      keys.push('space');
      cur = i;
    }
  }
  keys.push('enter');
  return keys;
}

// Claude, Codex, agy and dsh print interrupt hints or Braille spinners while running.
// Check footer hints only near the very bottom so finished assistant replies mentioning
// words like "执行中" or "esc to cancel" never cause a false permanent RUNNING lock.
export function looksWorking(screen) {
  const lines = String(screen || '').split('\n');
  const tail16 = lines.slice(-16).join('\n');
  const tail6 = lines.slice(-6).join('\n');
  const hasFooterHint = /\b(?:esc to (?:interrupt|cancel)|ctrl\+c to (?:interrupt|cancel)|esc\s*(?:中断|取消))/im.test(tail6);
  const hasZhStatusBar = /(?:[\u2801-\u28ff]|⏳|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏)\s*(?:思考中|执行中)|^\s*(?:思考中|执行中)[.…·\s]*$/m.test(tail6);
  const hasSpinner = /[\u2801-\u28ff]\s*(?:Working|Thinking|Compacting|Retrying|Running)/i.test(tail16)
    || /^\s*[\u2801-\u28ff]\s+\S/m.test(tail6);
  return hasFooterHint || hasZhStatusBar || hasSpinner;
}

// Trim a capture for a phone: drop blank runs, shorten rules, keep the last `maxLines`.
export function compactScreen(screen, maxLines = 34, maxCols = 110) {
  const out = [];
  let blank = 0;
  for (let line of screen.split('\n')) {
    // Long rules and the padding a terminal UI puts between left and right parts waste a phone line.
    line = line.replace(/[─━═]{12,}/g, '────────').replace(/(\S) {4,}(?=\S)/g, '$1  ').replace(/\s+$/, '');
    if (!line.trim()) {
      if (++blank > 1) continue;
    } else {
      blank = 0;
    }
    const cps = Array.from(line);
    out.push(cps.length > maxCols ? cps.slice(0, maxCols).join('') + '…' : line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.slice(-maxLines).join('\n');
}
