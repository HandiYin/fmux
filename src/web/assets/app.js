// PRTS // WebMUX Console Core Application
const STATUS_LABEL = { working: 'RUNNING', background: 'ASYNC', blocked: 'PENDING', attention: 'PENDING', discussing: 'DISCUSSING', idle: 'READY', shell: 'SHELL' };
const KIND_LABEL = { agy: 'AGY', dsh: 'DSH', claude: 'CLAUDE', codex: 'CODEX', pi: 'PI', shell: 'SHELL' };
function getDisplayStatus(s) {
  if (!s) return 'idle';
  if (s.attention || s.status === 'blocked') return 'attention';
  if (s.team?.discussing) return 'discussing';
  return s.status || 'idle';
}
function getDisplayStatusLabel(s, { withRound = false, detailed = false } = {}) {
  const st = getDisplayStatus(s);
  if (st === 'attention') {
    const a = s?.attention;
    if (detailed) return a?.detailLabel || 'PENDING · 待确认';
    return a?.label || 'PENDING';
  }
  if (st === 'discussing') {
    const d = s?.team?.discussing;
    if (withRound && d?.round && d?.maxRounds) {
      const pTag = d.phase === 'accept' ? '验收 ' : (d.phase === 'plan' ? '实现 ' : '');
      return `DISCUSSING · ${pTag}R${d.round}/${d.maxRounds}`;
    }
    return 'DISCUSSING';
  }
  return STATUS_LABEL[st] || st;
}
function getAttentionTitle(a) {
  if (!a) return '';
  const head = a.detailLabel || a.label || 'PENDING · 待处理';
  const hint = a.source === 'council_escalated'
    ? '（点击跳转商议拍板）'
    : (a.source === 'escalation' ? '（点击查看升级请求）' : '（点击定位处理）');
  return a.summary ? `${head}：${a.summary}${hint}` : `${head}${hint}`;
}
function getDiscussingTitle(d) {
  if (!d) return '';
  const pTxt = d.phase === 'accept' ? '验收评审' : (d.phase === 'plan' ? '实现评审' : '双 Leader 商议');
  const waitTxt = d.waitingOn === 'lead' ? '等主 Leader 回应' : '等独立 Reviewer 审查';
  return `${pTxt} ${d.id}「${d.topic || ''}」· R${d.round}/${d.maxRounds} · ${waitTxt}（点击查看商议详情）`;
}
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const state = {
  sessions: [], projects: [], teams: {}, status: null, agents: [], user: null, authMode: 'local',
  ops: { heartbeats: [], goals: [] },
  gpu: { hostName: 'local', localGpus: [], leases: [], summary: {} },
  quota: null, quotaOpen: false,
  selectedKey: null, selectedProjectId: null, rosterFilter: '', mode: 'sessions', tab: 'chat', lastTab: 'chat', gpuClusterFilter: 'all', selectedTaskId: null,
  lastChatSig: '', lastChatKey: '', boostPollUntil: 0, pendingSend: null, stopNotice: null,
  stoppedKeys: new Map(), lastTurnCount: new Map(), sessionCache: new Map(), lastWsFetchAt: 0,
  killingKeys: new Set(), killTargetKey: null, renameTargetKey: null, knownUnitKeys: new Set(), recentlyCreated: new Map(), rosterSeeded: false,
  bootDone: false, viewEntryAnim: false, sseConnected: false,
  optimisticQueue: new Map(), queueCollapsed: false, drafts: new Map(), councilArmedKeys: new Set(), expandedSysTurns: new Set(),
  modelCatalog: null, switchingModel: false, modelFlash: '', modelFlashAt: 0,
  cornerCollapsed: true, cornerExpandedTaskId: null,
  theme: (() => { try { return localStorage.getItem('fmux_theme') || 'night'; } catch { return 'night'; } })(),
  wp: {
    version: 0,
    opacity: LS.get('fmux_wp_opacity', 45),
    blur: LS.get('fmux_wp_blur', 6),
  },
  hl: { on: LS.get('fmux_hl_on', true), fade: LS.get('fmux_hl_fade', false), tldr: LS.get('fmux_hl_tldr', false), cot: LS.get('fmux_hl_cot_v2', false), cache: new Map() },
  btw: {
    open: false,
    view: 'chat',
    widthPct: LS.get('fmux_btw_width', 40),
    drafts: new Map(),
    forking: new Set(),
    cache: new Map(), // branchKey -> { rev, turns, dialog, screen, sig }
    pendingPrompt: new Map(), // parentKey -> { text, at }
  },
};

const $ = (id) => document.getElementById(id);
const pad2 = (n) => String(n).padStart(2, '0');
const fmtSec = (sec) => {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m < 60 ? `${pad2(m)}:${pad2(s)}` : `${Math.floor(m / 60)}h${pad2(m % 60)}m`;
};
const fmtTime = (ms) => (ms ? new Date(ms).toTimeString().slice(0, 8) : '--:--:--');

function updateClock() { if ($('clock')) $('clock').textContent = new Date().toTimeString().slice(0, 8); }
updateClock();
if ($('clock')) setInterval(updateClock, 1000);

// ---- Day / Night Theme ----
function applyTheme(mode) {
  state.theme = mode === 'day' ? 'day' : 'night';
  document.documentElement.dataset.theme = state.theme;
  $('themeBtn').innerHTML = state.theme === 'day'
    ? '<span class="lbl-ico">☾</span><span class="lbl-full"> NIGHT</span>'
    : '<span class="lbl-ico">☀</span><span class="lbl-full"> DAY</span>';
  try { localStorage.setItem('fmux_theme', state.theme); } catch {}
}
applyTheme(state.theme);
$('themeBtn').onclick = () => applyTheme(state.theme === 'day' ? 'night' : 'day');

// ---- PRTS Boot Sequence + Tactical Motion Helpers ----
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function finishBoot() {
  if (state.bootDone) return;
  state.bootDone = true;
  const bootEl = $('prtsBoot');
  if (bootEl) bootEl.classList.add('boot-hidden');
  document.body.classList.remove('boot-reveal');
}

function noteBootSseReady() {
  if ($('bootStage')) $('bootStage').textContent = 'NEURAL LINK ESTABLISHED';
  if ($('bootPct')) $('bootPct').textContent = '100%';
}

(function initBootSequence() {
  const bootEl = $('prtsBoot');
  if (!bootEl) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    finishBoot();
    return;
  }
  setTimeout(() => { if ($('bootStage')) $('bootStage').textContent = 'MOUNTING TMUX MATRIX…'; }, 220);
  setTimeout(() => { if ($('bootPct')) $('bootPct').textContent = '100%'; }, 480);
  setTimeout(() => finishBoot(), 1060);
  window.addEventListener('keydown', () => { if (!state.bootDone) finishBoot(); }, { once: true });
})();

// Load KaTeX purely asynchronously post-boot so unreachable/slow CDNs NEVER block UI startup!
setTimeout(() => {
  try {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.css';
    css.crossOrigin = 'anonymous';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = 'https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.js';
    js.async = true;
    js.crossOrigin = 'anonymous';
    js.onload = () => { if (window.__onKatexReady) window.__onKatexReady(); };
    document.head.appendChild(js);
  } catch {}
}, 900);

const ANIM_CLASSES = ['anim-view-right', 'anim-view-left', 'anim-tab-right', 'anim-tab-left', 'anim-unit-down', 'anim-unit-up', 'anim-id', 'anim-wm', 'unit-lock-pulse'];
const animTimers = new WeakMap();
function triggerAnim(el, cls, ms = 280) {
  if (!el) return;
  const prev = animTimers.get(el);
  if (prev) clearTimeout(prev);
  el.classList.remove(...ANIM_CLASSES);
  void el.offsetWidth;
  el.classList.add(cls);
  animTimers.set(el, setTimeout(() => { el.classList.remove(cls); }, ms));
}

let scanFlashTimer = null;
function flashPanelScan() {
  const wrap = document.querySelector('.panel-wrap');
  if (!wrap) return;
  if (scanFlashTimer) clearTimeout(scanFlashTimer);
  wrap.classList.remove('scan-flash');
  void wrap.offsetWidth;
  wrap.classList.add('scan-flash');
  scanFlashTimer = setTimeout(() => wrap.classList.remove('scan-flash'), 340);
}

function syncSubtabGlider(container, immediate = false) {
  if (!container) return;
  let glider = container.querySelector(':scope > .subtab-glider');
  if (!glider) {
    glider = document.createElement('span');
    glider.className = 'subtab-glider';
    glider.setAttribute('aria-hidden', 'true');
    container.prepend(glider);
  }
  const active = container.querySelector(':scope > .subtab.active');
  if (!active || !active.offsetWidth || !active.offsetHeight) {
    container.classList.remove('has-glider');
    glider.style.opacity = '0';
    return;
  }
  if (immediate || !container.classList.contains('has-glider')) {
    container.classList.add('glider-instant');
  }
  container.classList.add('has-glider');
  glider.style.width = `${active.offsetWidth}px`;
  glider.style.height = `${active.offsetHeight}px`;
  glider.style.transform = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
  glider.style.opacity = '1';
  if (container.classList.contains('glider-instant')) {
    requestAnimationFrame(() => container.classList.remove('glider-instant'));
  }
}

function initSubtabGliders() {
  try {
    ['wsSubtabs', 'gpuClusterTabs'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      syncSubtabGlider(el, true);
      if (typeof window.ResizeObserver === 'function') {
        const ro = new window.ResizeObserver(() => syncSubtabGlider(el, true));
        ro.observe(el);
      }
    });
    window.addEventListener('resize', () => {
      syncSubtabGlider($('wsSubtabs'), true);
      syncSubtabGlider($('gpuClusterTabs'), true);
    });
  } catch {}
}
requestAnimationFrame(initSubtabGliders);


// ---- Highlight Controls ----
function syncHlClasses() {
  document.body.classList.toggle('hl-off', !state.hl.on);
  document.body.classList.toggle('hl-fade', state.hl.on && state.hl.fade);
  document.body.classList.toggle('tldr-off', !state.hl.tldr);
  document.body.classList.toggle('cot-off', !state.hl.cot);
  $('chkHl').checked = state.hl.on;
  $('chkFade').checked = state.hl.fade;
  $('chkFade').disabled = !state.hl.on;
  $('chkTldr').checked = state.hl.tldr;
  if ($('chkCot')) $('chkCot').checked = state.hl.cot;
}
syncHlClasses();
$('chkHl').onchange = () => { state.hl.on = $('chkHl').checked; LS.set('fmux_hl_on', state.hl.on); syncHlClasses(); applyAllHighlights(); };
$('chkFade').onchange = () => { state.hl.fade = $('chkFade').checked; LS.set('fmux_hl_fade', state.hl.fade); syncHlClasses(); };
$('chkTldr').onchange = () => { state.hl.tldr = $('chkTldr').checked; LS.set('fmux_hl_tldr', state.hl.tldr); syncHlClasses(); applyAllHighlights(); };
if ($('chkCot')) $('chkCot').onchange = () => { state.hl.cot = $('chkCot').checked; LS.set('fmux_hl_cot_v2', state.hl.cot); syncHlClasses(); applyAllThoughtSummaries(); };


// Throttled Highlight Scheduler (max concurrency = 2, latest 6 replies newest-first)
// Resets WeakSet cleanly on epoch change so tab/SSE updates NEVER strand wraps permanently un-highlighted.
let hlEpoch = 0;
let hlActive = 0;
let hlQueue = [];
let hlQueuedSet = new WeakSet();

function resetHighlightQueue() {
  hlEpoch++;
  hlQueue = [];
  hlQueuedSet = new WeakSet();
}

function pumpHighlightQueue(epoch) {
  while (hlActive < 2 && hlQueue.length && epoch === hlEpoch) {
    const item = hlQueue.shift();
    if (!item) continue;
    const { wrap, tries } = item;
    if (!wrap.isConnected || wrap.dataset.hlDone || (!state.hl.on && !state.hl.tldr)) {
      hlQueuedSet.delete(wrap);
      continue;
    }
    const raw = wrap.dataset.raw || '';
    if (raw.length < 40) {
      wrap.dataset.hlDone = '1';
      hlQueuedSet.delete(wrap);
      continue;
    }
    const cached = hlCacheGet(raw);
    if (cached) {
      hlQueuedSet.delete(wrap);
      paintHighlightOnto(wrap, cached);
      continue;
    }
    hlActive++;
    const badge = wrap.querySelector('.hl-status');
    (async () => {
      try {
        const res = await api('/api/highlight', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: raw }),
        });
        if (epoch !== hlEpoch || !wrap.isConnected) return;
        if (res.pending) {
          if (badge && badge.textContent !== '· DEEPSEEK HL…') badge.textContent = '· DEEPSEEK HL…';
          if (tries < 20) {
            const delay = tries === 0 ? 750 : 1200;
            setTimeout(() => {
              if (epoch === hlEpoch && wrap.isConnected && !wrap.dataset.hlDone) {
                hlQueue.push({ wrap, tries: tries + 1 });
                pumpHighlightQueue(epoch);
              } else {
                hlQueuedSet.delete(wrap);
              }
            }, delay);
          } else {
            hlQueuedSet.delete(wrap);
            if (badge) badge.textContent = '';
          }
          return;
        }
        hlQueuedSet.delete(wrap);
        hlCacheSet(raw, res);
        paintHighlightOnto(wrap, res);
      } catch {
        hlQueuedSet.delete(wrap);
        if (badge) badge.textContent = '';
      } finally {
        hlActive = Math.max(0, hlActive - 1);
        if (hlQueue.length) pumpHighlightQueue(hlEpoch);
      }
    })();
  }
}

function hlCacheKey(raw) {
  const s = String(raw || '');
  return s.length <= 140 ? s : `${s.length}:${s.slice(0, 64)}:${s.slice(-64)}`;
}
function hlCacheGet(raw) {
  const k = hlCacheKey(raw);
  const v = state.hl.cache.get(k);
  if (v !== undefined) {
    state.hl.cache.delete(k);
    state.hl.cache.set(k, v);
  }
  return v;
}
function hlCacheSet(raw, val) {
  const k = hlCacheKey(raw);
  state.hl.cache.delete(k);
  state.hl.cache.set(k, val);
  if (state.hl.cache.size > 150) state.hl.cache.delete(state.hl.cache.keys().next().value);
}

function applyAllHighlights() {
  if (!state.hl.on && !state.hl.tldr) return;
  const all = [...document.querySelectorAll('.msg-bot-wrap[data-raw]:not([data-hl-done]):not([data-streaming="1"])')];
  // Paint cached highlights immediately for every visible turn, and only network-fetch the latest 6 (newest first).
  const uncached = [];
  for (const w of all) {
    if (w.closest('details.sys-turn-fold:not([open])')) continue;
    const raw = w.dataset.raw || '';
    if (raw.length < 40) { w.dataset.hlDone = '1'; continue; }
    const cached = hlCacheGet(raw);
    if (cached) paintHighlightOnto(w, cached);
    else uncached.push(w);
  }
  const latest = uncached.slice(-6).reverse();
  const epoch = hlEpoch;
  for (const w of latest) {
    if (!hlQueuedSet.has(w)) {
      hlQueuedSet.add(w);
      hlQueue.push({ wrap: w, tries: 0 });
    }
  }
  if (hlQueue.length) pumpHighlightQueue(epoch);
}

// ---- DeepSeek CoT (Thought) Summary Client Cache & Throttled Scheduler ----
const COT_LIVE_MIN_LEN = 80;
const COT_LIVE_COOLDOWN_MS = 15000;
const COT_LIVE_MIN_DELTA = 800;
const COT_LIVE_MAX_ENTRIES = 60;

const COT_MANUAL_TURNS_MAX = 120;
const cotManualTurns = new Set();
function markCotManualTurn(turnId) {
  if (!turnId) return;
  cotManualTurns.delete(turnId);
  cotManualTurns.add(turnId);
  while (cotManualTurns.size > COT_MANUAL_TURNS_MAX) {
    cotManualTurns.delete(cotManualTurns.values().next().value);
  }
}
function isCotManualTurn(turnId) {
  return Boolean(turnId) && cotManualTurns.has(turnId);
}

const COT_MANUAL_PENDING_FINISH_MAX = 120;
const cotManualPendingFinish = new Set();
function markCotManualPendingFinish(turnId) {
  if (!turnId) return;
  cotManualPendingFinish.delete(turnId);
  cotManualPendingFinish.add(turnId);
  while (cotManualPendingFinish.size > COT_MANUAL_PENDING_FINISH_MAX) {
    cotManualPendingFinish.delete(cotManualPendingFinish.values().next().value);
  }
}

const cotClientCache = new Map();
const cotLiveState = new Map(); // turnId -> { data, rawLen, blocks, lastReqAt, lastReqLen, inFlight, retryTimer, deferTimer }
let cotEpoch = 0;
let cotActive = 0;
let cotQueue = [];
let cotQueuedSet = new WeakSet();

function cotCacheKey(raw) {
  const s = String(raw || '');
  return `${s.length}:${s.slice(0, 120)}:${s.slice(-80)}`;
}
function cotCacheGet(raw) {
  const k = cotCacheKey(raw);
  const v = cotClientCache.get(k);
  if (v !== undefined) {
    cotClientCache.delete(k);
    cotClientCache.set(k, v);
  }
  return v;
}
function cotCacheSet(raw, val) {
  const k = cotCacheKey(raw);
  cotClientCache.delete(k);
  cotClientCache.set(k, val);
  if (cotClientCache.size > 150) cotClientCache.delete(cotClientCache.keys().next().value);
}
function clearCotLiveTimers(rec) {
  if (!rec) return;
  if (rec.retryTimer) { clearTimeout(rec.retryTimer); rec.retryTimer = null; }
  if (rec.deferTimer) { clearTimeout(rec.deferTimer); rec.deferTimer = null; }
}
function cotLiveGet(turnId) {
  if (!turnId || !cotLiveState.has(turnId)) return null;
  const rec = cotLiveState.get(turnId);
  cotLiveState.delete(turnId);
  cotLiveState.set(turnId, rec);
  return rec;
}
function cotLiveTouch(turnId) {
  let rec = cotLiveGet(turnId);
  if (!rec) {
    rec = {
      data: null,
      rawLen: 0,
      blocks: 0,
      lastReqAt: 0,
      lastReqLen: 0,
      inFlight: false,
      retryTimer: null,
      deferTimer: null,
    };
    cotLiveState.set(turnId, rec);
    while (cotLiveState.size > COT_LIVE_MAX_ENTRIES) {
      const oldestKey = cotLiveState.keys().next().value;
      const oldest = cotLiveState.get(oldestKey);
      clearCotLiveTimers(oldest);
      cotLiveState.delete(oldestKey);
    }
  }
  return rec;
}
function findThoughtBoxByTurn(turnId) {
  if (!turnId) return null;
  const boxes = document.querySelectorAll('.thought-box[data-cot-turn]');
  for (const box of boxes) {
    if (box.dataset.cotTurn === turnId) return box;
  }
  return null;
}
function resetThoughtQueue() {
  cotEpoch++;
  cotQueue = [];
  cotQueuedSet = new WeakSet();
  for (const rec of cotLiveState.values()) {
    clearCotLiveTimers(rec);
    rec.inFlight = false;
  }
}
function thoughtRawOf(box) {
  return (box?.querySelector('.thought-body')?.textContent || '').trim();
}
function thoughtToolsOf(box) {
  const raw = box?.dataset?.cotTools || '';
  return raw ? raw.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) : [];
}
function setThoughtBtnState(box, mode) {
  const btn = box?.querySelector('[data-cot-trigger]');
  if (!btn) return;
  btn.classList.remove('is-loading', 'is-done', 'is-live');
  if (mode === 'loading') {
    btn.classList.add('is-loading');
    btn.disabled = true;
    btn.textContent = '✦ 总结中…';
    btn.title = 'DeepSeek 正在总结本轮思维链…';
  } else if (mode === 'live-updating') {
    btn.classList.add('is-live', 'is-loading');
    btn.disabled = false;
    btn.textContent = '✦ 实时更新…';
    btn.title = 'DeepSeek 正在刷新实时思维链总结…';
  } else if (mode === 'live') {
    btn.classList.add('is-live');
    btn.disabled = false;
    btn.textContent = '✦ 实时';
    btn.title = '思考中实时总结（点击立即刷新）';
  } else if (mode === 'done') {
    btn.classList.add('is-done');
    btn.disabled = false;
    btn.textContent = '✦ 已总结';
    btn.title = '已生成思维链总结（点击展开/收起）';
  } else {
    btn.disabled = false;
    btn.textContent = '✦ 总结思维链';
    btn.title = '使用 DeepSeek 总结本轮思维链';
  }
}
function paintThoughtSummaryOnto(box, data, { live = false, updating = false, final = !live } = {}) {
  if (!box || !data) return;
  if (isCotManualTurn(box.dataset.cotTurn || '')) box.classList.add('cot-manual');
  if (live) {
    delete box.dataset.cotDone;
    box.dataset.cotLive = '1';
    box.classList.add('is-cot-live');
  } else {
    delete box.dataset.cotLive;
    box.classList.remove('is-cot-live');
    if (final) box.dataset.cotDone = '1';
  }
  const headline = String(data.headline || '').trim();
  const steps = Array.isArray(data.steps) ? data.steps.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const src = String(data.source || 'local');
  const hlEl = box.querySelector('[data-cot-headline]');
  if (hlEl) {
    hlEl.textContent = headline ? `· ${headline}` : '';
    hlEl.title = headline;
  }
  const card = box.querySelector('[data-cot-card]');
  if (card) {
    if (headline || steps.length) {
      const title = live
        ? (src.startsWith('deepseek') ? '✦ DEEPSEEK 实时思维链' : '✦ 实时思维链速览')
        : (src.startsWith('deepseek') ? '✦ DEEPSEEK 思维链总结' : '✦ 思维链速览');
      const liveBadge = live
        ? `<span class="cot-live-badge"><span class="cot-live-dot" aria-hidden="true"></span>${updating ? '更新中' : '实时'}</span>`
        : '';
      const stepsHtml = steps.length
        ? `<ul class="cot-card-steps">${steps.map((st) => `<li>${esc(st)}</li>`).join('')}</ul>`
        : '';
      card.innerHTML = `<div class="cot-card-head"><span class="cot-card-title">${title}</span><span class="cot-card-meta">${liveBadge}<span class="cot-card-src">${esc(src)}</span></span></div>`
        + (headline ? `<div class="cot-card-headline">${esc(headline)}</div>` : '')
        + stepsHtml;
      card.style.display = '';
    } else {
      card.innerHTML = '';
      card.style.display = 'none';
    }
  }
  if (live) setThoughtBtnState(box, updating ? 'live-updating' : 'live');
  else setThoughtBtnState(box, final ? 'done' : 'idle');
}
function requestLiveThoughtSummary(turnId, { force = false, tries = 0, snapshot = null } = {}) {
  if (!turnId) return;
  const curBox = findThoughtBoxByTurn(turnId);
  if (!curBox || curBox.dataset.cotActive !== '1') return;
  if (!force && !state.hl.cot) return;

  const rec = cotLiveTouch(turnId);
  let snap = snapshot;
  if (!snap) {
    const raw = thoughtRawOf(curBox);
    if (!raw || (!force && raw.length < COT_LIVE_MIN_LEN)) return;
    snap = {
      raw,
      tools: thoughtToolsOf(curBox),
      blocks: Number(curBox.dataset.cotBlocks || 0) || 1,
    };
  }
  if (tries === 0) {
    if (rec.inFlight) return;
    if (rec.deferTimer) { clearTimeout(rec.deferTimer); rec.deferTimer = null; }
    rec.inFlight = true;
    rec.lastReqAt = Date.now();
    rec.lastReqLen = snap.raw.length;
    rec.blocks = Math.max(rec.blocks || 0, snap.blocks);
    if (rec.data) {
      paintThoughtSummaryOnto(curBox, rec.data, { live: true, updating: true, final: false });
    } else {
      curBox.classList.add('is-cot-live');
      setThoughtBtnState(curBox, 'live-updating');
    }
  }

  const epoch = cotEpoch;
  (async () => {
    try {
      const res = await api('/api/highlight/thought', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: snap.raw.slice(0, 24000), tools: snap.tools, live: true }),
      });
      if (epoch !== cotEpoch) {
        rec.inFlight = false;
        return;
      }
      if (res.pending) {
        if (tries < 6) {
          const delay = tries === 0 ? 550 : Math.min(1600, 650 + tries * 200);
          if (rec.retryTimer) clearTimeout(rec.retryTimer);
          rec.retryTimer = setTimeout(() => {
            rec.retryTimer = null;
            if (epoch !== cotEpoch) { rec.inFlight = false; return; }
            const latestBox = findThoughtBoxByTurn(turnId);
            if (!latestBox || latestBox.dataset.cotActive !== '1' || (!force && !state.hl.cot)) {
              rec.inFlight = false;
              return;
            }
            requestLiveThoughtSummary(turnId, { force, tries: tries + 1, snapshot: snap });
          }, delay);
          return;
        }
        rec.inFlight = false;
        const latestBox = findThoughtBoxByTurn(turnId);
        if (latestBox && latestBox.dataset.cotActive === '1') {
          if (rec.data) paintThoughtSummaryOnto(latestBox, rec.data, { live: true, updating: false, final: false });
          else setThoughtBtnState(latestBox, 'idle');
        }
        return;
      }

      rec.inFlight = false;
      rec.data = res;
      rec.rawLen = snap.raw.length;
      rec.blocks = Math.max(rec.blocks || 0, snap.blocks);
      const latestBox = findThoughtBoxByTurn(turnId);
      if (!latestBox) return;
      if (latestBox.dataset.cotActive === '1') {
        paintThoughtSummaryOnto(latestBox, res, { live: true, updating: false, final: false });
        const latestRaw = thoughtRawOf(latestBox);
        if (state.hl.cot && latestRaw.length - rec.lastReqLen >= COT_LIVE_MIN_DELTA) {
          maybeTriggerLiveThoughtSummary(latestBox, { force: false });
        }
      } else if (!latestBox.dataset.cotDone) {
        paintThoughtSummaryOnto(latestBox, res, { live: false, updating: false, final: false });
      }
    } catch {
      rec.inFlight = false;
      if (epoch !== cotEpoch) return;
      const latestBox = findThoughtBoxByTurn(turnId);
      if (latestBox && latestBox.dataset.cotActive === '1') {
        if (rec.data) paintThoughtSummaryOnto(latestBox, rec.data, { live: true, updating: false, final: false });
        else setThoughtBtnState(latestBox, 'idle');
      }
    }
  })();
}
function maybeTriggerLiveThoughtSummary(box, { force = false } = {}) {
  if (!box || !box.isConnected || box.dataset.cotActive !== '1') return;
  if (!force && !state.hl.cot) return;
  const turnId = box.dataset.cotTurn || '';
  if (!turnId) return;
  const raw = thoughtRawOf(box);
  if (!raw || (!force && raw.length < COT_LIVE_MIN_LEN)) return;
  const rec = cotLiveTouch(turnId);
  if (rec.inFlight) {
    if (rec.data) paintThoughtSummaryOnto(box, rec.data, { live: true, updating: true, final: false });
    else {
      box.classList.add('is-cot-live');
      setThoughtBtnState(box, 'live-updating');
    }
    return;
  }
  const deltaLen = raw.length - (rec.lastReqLen || 0);
  if (!force && rec.lastReqAt > 0 && deltaLen < COT_LIVE_MIN_DELTA) return;

  const now = Date.now();
  const elapsed = now - (rec.lastReqAt || 0);
  if (!force && rec.lastReqAt > 0 && elapsed < COT_LIVE_COOLDOWN_MS) {
    if (!rec.deferTimer) {
      const epoch = cotEpoch;
      rec.deferTimer = setTimeout(() => {
        rec.deferTimer = null;
        if (epoch !== cotEpoch || !state.hl.cot) return;
        const latestBox = findThoughtBoxByTurn(turnId);
        if (latestBox && latestBox.dataset.cotActive === '1') {
          maybeTriggerLiveThoughtSummary(latestBox, { force: false });
        }
      }, Math.max(50, COT_LIVE_COOLDOWN_MS - elapsed + 30));
    }
    return;
  }
  requestLiveThoughtSummary(turnId, { force, tries: 0 });
}
function pumpThoughtQueue(epoch) {
  while (cotActive < 2 && cotQueue.length && epoch === cotEpoch) {
    const item = cotQueue.shift();
    if (!item) continue;
    const { box, tries, manual } = item;
    const turnId = box?.dataset?.cotTurn || '';
    const liveBox = box?.isConnected ? box : findThoughtBoxByTurn(turnId);
    if (!liveBox || liveBox.dataset.cotDone || (!manual && !state.hl.cot)) {
      cotQueuedSet.delete(box);
      continue;
    }
    const raw = thoughtRawOf(liveBox);
    if (!raw || (!manual && raw.length < 60)) {
      cotQueuedSet.delete(box);
      continue;
    }
    const cached = cotCacheGet(raw);
    if (cached) {
      cotQueuedSet.delete(box);
      paintThoughtSummaryOnto(liveBox, cached, { live: false });
      continue;
    }
    cotActive++;
    setThoughtBtnState(liveBox, 'loading');
    const tools = thoughtToolsOf(liveBox);
    (async () => {
      try {
        const res = await api('/api/highlight/thought', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: raw.slice(0, 24000), tools }),
        });
        if (epoch !== cotEpoch) return;
        const targetBox = liveBox.isConnected ? liveBox : findThoughtBoxByTurn(turnId);
        if (!targetBox) return;
        if (res.pending) {
          if (tries < 8) {
            const delay = tries === 0 ? 600 : Math.min(1800, 700 + tries * 200);
            setTimeout(() => {
              const retryBox = targetBox.isConnected ? targetBox : findThoughtBoxByTurn(turnId);
              if (epoch === cotEpoch && retryBox && !retryBox.dataset.cotDone && (manual || state.hl.cot)) {
                cotQueue.push({ box: retryBox, tries: tries + 1, manual });
                pumpThoughtQueue(epoch);
              } else {
                cotQueuedSet.delete(box);
                if (retryBox && !retryBox.dataset.cotDone) setThoughtBtnState(retryBox, 'idle');
              }
            }, delay);
          } else {
            cotQueuedSet.delete(box);
            setThoughtBtnState(targetBox, 'idle');
          }
          return;
        }
        cotQueuedSet.delete(box);
        cotCacheSet(raw, res);
        paintThoughtSummaryOnto(targetBox, res, { live: false });
      } catch {
        cotQueuedSet.delete(box);
        const targetBox = liveBox.isConnected ? liveBox : findThoughtBoxByTurn(turnId);
        if (targetBox && !targetBox.dataset.cotDone) setThoughtBtnState(targetBox, 'idle');
      } finally {
        cotActive = Math.max(0, cotActive - 1);
        if (cotQueue.length) pumpThoughtQueue(cotEpoch);
      }
    })();
  }
}
function triggerThoughtSummary(box, { manual = true } = {}) {
  if (!box || !box.isConnected) return;
  if (manual) {
    markCotManualTurn(box.dataset.cotTurn || '');
    box.classList.add('cot-manual');
  }
  const raw = thoughtRawOf(box);
  if (!raw) return;
  const cached = cotCacheGet(raw);
  if (cached) {
    paintThoughtSummaryOnto(box, cached, { live: false });
    return;
  }
  if (cotQueuedSet.has(box)) return;
  cotQueuedSet.add(box);
  if (manual) cotQueue.unshift({ box, tries: 0, manual: true });
  else cotQueue.push({ box, tries: 0, manual: false });
  pumpThoughtQueue(cotEpoch);
}
function applyAllThoughtSummaries() {
  const all = [...document.querySelectorAll('.thought-box')];
  const uncached = [];
  for (const box of all) {
    const raw = thoughtRawOf(box);
    if (!raw) continue;
    const turnId = box.dataset.cotTurn || '';
    const isActive = box.dataset.cotActive === '1';
    if (!isActive && turnId && cotLiveState.has(turnId)) {
      const rec = cotLiveState.get(turnId);
      clearCotLiveTimers(rec);
      rec.inFlight = false;
    }
    const cached = cotCacheGet(raw);
    if (cached) {
      if (!box.dataset.cotDone) paintThoughtSummaryOnto(box, cached, { live: false });
      continue;
    }
    if (isActive) {
      if (state.hl.cot && !box.closest('details.sys-turn-fold:not([open])')) {
        maybeTriggerLiveThoughtSummary(box, { force: false });
      }
      continue;
    }
    if (!box.dataset.cotDone && turnId && cotManualPendingFinish.delete(turnId)) {
      if (!box.closest('details.sys-turn-fold:not([open])')) {
        triggerThoughtSummary(box, { manual: true });
      }
      continue;
    }
    if (!state.hl.cot || box.dataset.cotDone) continue;
    if (box.closest('details.sys-turn-fold:not([open])')) continue;
    if (raw.length < 60) continue;
    uncached.push(box);
  }
  if (!state.hl.cot) return;
  const latest = uncached.slice(-4).reverse();
  const epoch = cotEpoch;
  for (const box of latest) {
    if (!cotQueuedSet.has(box)) {
      cotQueuedSet.add(box);
      cotQueue.push({ box, tries: 0, manual: false });
    }
  }
  if (cotQueue.length) pumpThoughtQueue(epoch);
}

// Event delegation for manual on-demand CoT summary button inside the chat panel (and BTW panel if present).
[$('panel'), $('btwBody')].filter(Boolean).forEach((container) => {
  container.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('.thought-sum-btn[data-cot-trigger]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const box = btn.closest('.thought-box');
    if (!box) return;
    markCotManualTurn(box.dataset.cotTurn || '');
    box.classList.add('cot-manual');
    if (box.dataset.cotActive === '1') {
      markCotManualPendingFinish(box.dataset.cotTurn || '');
      box.open = true;
      maybeTriggerLiveThoughtSummary(box, { force: true });
      return;
    }
    const raw = thoughtRawOf(box);
    const cached = cotCacheGet(raw);
    if (box.dataset.cotDone === '1' || cached) {
      if (cached && !box.dataset.cotDone) paintThoughtSummaryOnto(box, cached, { live: false });
      box.open = !box.open;
      return;
    }
    box.open = true;
    triggerThoughtSummary(box, { manual: true });
  });
});

async function api(path, opts) {
  const nextOpts = opts ? { ...opts } : {};
  const method = String(nextOpts.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    nextOpts.headers = { 'X-Fmux-Request': '1', ...(nextOpts.headers || {}) };
  }
  const res = await fetch(path, nextOpts);
  if (res.status === 401) { location.reload(); throw new Error('unauthorized'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function paneOrder(key) {
  const m = String(key || '').match(/^%(\d+)$/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}
function orderedSessions() {
  return [...state.sessions].sort((a, b) => (a.unitId || 0) - (b.unitId || 0) || paneOrder(a.key) - paneOrder(b.key));
}
function selectedSession() { return state.sessions.find((s) => s.key === state.selectedKey) || null; }

const MODE_ORDER = { sessions: 0, gpu: 1, papers: 2 };
const SUBTAB_ORDER = { chat: 0, tasks: 1, term: 2 };
const CLUSTER_ORDER = { all: 0, local: 1, hetao: 2, huawei: 3, gongji: 4, volc: 5 };

function setMode(mode) {
  const nextMode = mode === 'gpu' ? 'gpu' : (mode === 'papers' ? 'papers' : 'sessions');
  const prev = state.mode;
  const changed = prev !== nextMode;
  state.mode = nextMode;
  document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === nextMode));
  $('viewSessions').style.display = nextMode === 'sessions' ? 'grid' : 'none';
  $('viewGpu').style.display = nextMode === 'gpu' ? 'flex' : 'none';
  if ($('viewPapers')) $('viewPapers').style.display = nextMode === 'papers' ? 'grid' : 'none';

  const targetEl = nextMode === 'sessions' ? $('viewSessions') : (nextMode === 'gpu' ? $('viewGpu') : $('viewPapers'));

  if (changed) state.viewEntryAnim = true;
  if (nextMode === 'sessions') {
    renderSessions();
    renderWorkspace();
    requestAnimationFrame(() => syncSubtabGlider($('wsSubtabs'), !changed));
  }
  if (nextMode === 'gpu') {
    renderGpu();
    requestAnimationFrame(() => syncSubtabGlider($('gpuClusterTabs'), true));
  }
  if (nextMode === 'papers') {
    window.FMUX_PAPERS?.onEnter();
  }
  state.viewEntryAnim = false;

  if (changed && targetEl) {
    const dir = (MODE_ORDER[nextMode] ?? 0) >= (MODE_ORDER[prev] ?? 0) ? 'anim-view-right' : 'anim-view-left';
    triggerAnim(targetEl, dir, 290);
    if (nextMode === 'sessions') flashPanelScan();
  }
  syncHeaderRestoreNeed?.();
}
document.querySelectorAll('.mode-btn').forEach((b) => { b.onclick = () => { if (state.mode !== b.dataset.mode) setMode(b.dataset.mode); }; });

function getEffectiveQueue(s) {
  if (!s) return [];
  const serverList = (Array.isArray(s.pendingQueue) ? s.pendingQueue : []).filter((x) => x && x.humanOrigin !== false);
  const optList = state.optimisticQueue.get(s.key) || [];
  if (!optList.length) return serverList.map((x, i) => ({ ...x, rank: i + 1 }));
  const now = Date.now();
  const stillPending = optList.filter((o) => now - o.createdAt < 6000 && !serverList.some((sv) => sv.text === o.text && Math.abs(sv.createdAt - o.createdAt) < 5000));
  if (stillPending.length !== optList.length) {
    if (stillPending.length) state.optimisticQueue.set(s.key, stillPending);
    else state.optimisticQueue.delete(s.key);
  }
  return [...serverList, ...stillPending].map((x, i) => ({ ...x, rank: i + 1 }));
}

function resizeComposerInput(el = $('input')) {
  if (!el) return;
  el.style.height = 'auto';
  const nextH = el.value ? Math.min(130, el.scrollHeight) : 0;
  el.style.height = nextH ? `${nextH}px` : '';
  el.style.overflowY = el.scrollHeight > 130 ? 'auto' : 'hidden';
}

function saveSessionDraft(key = state.selectedKey) {
  if (!key) return;
  const el = $('input');
  if (!el) return;
  const val = el.value;
  if (val && val.trim()) state.drafts.set(key, val);
  else state.drafts.delete(key);
}

function loadSessionDraft(key = state.selectedKey) {
  const el = $('input');
  if (!el) return;
  const next = key ? (state.drafts.get(key) || '') : '';
  if (el.value !== next) el.value = next;
  resizeComposerInput(el);
}

function selectSessionKey(key, { animDir = '' } = {}) {
  const leavingHub = Boolean(state.selectedProjectId);
  if (!key || (!leavingHub && state.selectedKey === key) || state.killingKeys.has(key)) return;
  projectWs?.closeProjectHub();
  window.PRTSVoice?.stopTts();
  window.PRTSVoice?.cancelVoiceInput();
  closeOutlinePopover?.();
  saveSessionDraft(state.selectedKey);
  saveBtwDraft?.(state.selectedKey);
  const ordered = orderedSessions();
  const prevIdx = ordered.findIndex((x) => x.key === state.selectedKey);
  const nextIdx = ordered.findIndex((x) => x.key === key);
  state.selectedKey = key;
  state.selectedTaskId = null;
  state.cornerExpandedTaskId = null;
  state.lastChatSig = '';
  loadSessionDraft(key);
  loadBtwDraft?.(key);
  renderSessions();
  renderWorkspace({ forceScroll: true });
  renderBtwPane?.({ forceScroll: true });

  const card = $('sessionList')?.querySelector(`.unit-card[data-key="${CSS.escape(key)}"]`);
  if (card) {
    triggerAnim(card, 'unit-lock-pulse', 320);
    if (window.innerWidth <= 920) {
      card.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }
  const down = animDir ? animDir === 'down' : (nextIdx >= prevIdx);
  const isMobile = window.innerWidth <= 920;
  const panelCls = isMobile
    ? (down ? 'anim-tab-right' : 'anim-tab-left')
    : (down ? 'anim-unit-down' : 'anim-unit-up');
  triggerAnim($('panel'), panelCls, 250);
  triggerAnim(document.querySelector('.ws-identity'), 'anim-id', 250);
  triggerAnim($('wsWatermark'), 'anim-wm', 340);
  flashPanelScan();
}

function fmtResetDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (!sec) return '';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

function fmtResetClock(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function quotaTone(pct) {
  if (pct < 20) return 'low';
  if (pct < 50) return 'warn';
  return 'ok';
}

function fmtQuotaPct(bucket, { roundInt = false } = {}) {
  const n = Number(bucket?.remainingPct);
  if (!Number.isFinite(n)) return '--%';
  return roundInt ? `${Math.round(n)}%` : `${n.toFixed(1).replace(/\.0$/, '')}%`;
}

function renderQuota() {
  const q = state.quota;
  const wrap = $('quotaWrap');
  const rail = $('railQuota');
  if (!wrap) return;
  const agyWk = q?.geminiWeekly || null;
  const cdxWk = q?.codexWeekly || null;
  if (!agyWk && !cdxWk) {
    wrap.style.display = 'none';
    if (rail) rail.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  const weeklyPcts = [agyWk, cdxWk].filter(Boolean).map((b) => Number(b.remainingPct)).filter(Number.isFinite);
  const minPct = Number.isFinite(Number(q?.weekly?.minRemainingPct))
    ? Number(q.weekly.minRemainingPct)
    : (weeklyPcts.length ? Math.min(...weeklyPcts) : 0);
  const pctParts = [];
  if (agyWk) pctParts.push(`AGY ${fmtQuotaPct(agyWk)}`);
  if (cdxWk) pctParts.push(`CDX ${fmtQuotaPct(cdxWk)}`);
  const pctTxt = pctParts.join(' · ');
  const tone = quotaTone(minPct);
  const pill = $('quotaPill');
  pill.className = `quota-pill ${tone}`;
  if ($('quotaPct').textContent !== pctTxt) $('quotaPct').textContent = pctTxt;
  $('quotaBarFill').style.width = `${Math.max(0, Math.min(100, minPct))}%`;

  if (rail) {
    const railParts = [];
    if (agyWk) railParts.push(`AGY ${fmtQuotaPct(agyWk, { roundInt: true })}`);
    if (cdxWk) railParts.push(`CDX ${fmtQuotaPct(cdxWk, { roundInt: true })}`);
    const railTxt = `WK ${railParts.join(' · ')}`;
    rail.style.display = '';
    rail.className = `rail-quota ${tone === 'ok' ? '' : tone}`.trim();
    if (rail.textContent !== railTxt) rail.textContent = railTxt;
  }

  const syncBtn = $('quotaSyncBtn');
  if (syncBtn) {
    syncBtn.disabled = Boolean(q.refreshing);
    syncBtn.textContent = q.refreshing ? 'SYNCING…' : '↻ SYNC';
  }

  const pop = $('quotaPopover');
  pop.style.display = state.quotaOpen ? '' : 'none';
  if (!state.quotaOpen) return;
  positionQuotaPopover();

  const entries = [
    ['AGY WEEKLY (主额度)', q.geminiWeekly],
    ['AGY 5H 滚动窗口', q.gemini5h],
    ['CODEX WEEKLY', q.codexWeekly],
    ['CODEX 5H 滚动窗口', q.codex5h],
  ].filter(([, b]) => b);

  $('quotaRows').innerHTML = entries.map(([label, b]) => {
    const p = Number(b.remainingPct);
    const pStr = `${p.toFixed(1).replace(/\.0$/, '')}%`;
    const t = quotaTone(p);
    const resetSec = b.resetTime ? Math.max(0, Math.round((Date.parse(b.resetTime) - Date.now()) / 1000)) : b.resetInSec;
    const resetInfo = resetSec > 0
      ? `剩余 ${fmtResetDuration(resetSec)} 后重置${b.resetTime ? ` · ${fmtResetClock(b.resetTime)}` : ''}`
      : '满额 / 尚未开始计周期';
    return `<div class="qp-row">
      <div class="qp-row-top"><span class="qp-name">${esc(label)}</span><span class="qp-val ${t === 'ok' ? '' : t}">${pStr}</span></div>
      <div class="qp-bar"><div class="qp-bar-fill ${t === 'ok' ? '' : t}" style="width:${Math.max(0, Math.min(100, p))}%"></div></div>
      <div class="qp-sub">${esc(resetInfo)}</div>
    </div>`;
  }).join('');

  const agyLabel = q.email || (q.geminiWeekly || q.gemini5h ? 'AGY ACCOUNT' : '');
  const codexLabel = q.codexPlanTier
    ? `CODEX ${String(q.codexPlanTier).toUpperCase()}`
    : (q.codexWeekly || q.codex5h ? 'CODEX' : '');
  const footLeft = [agyLabel, codexLabel].filter(Boolean).join(' · ') || 'AGY + CODEX';
  $('quotaFoot').innerHTML = `<span>${esc(footLeft)}</span><span>SYNC ${fmtTime(q.updatedAt)}</span>`;
}

function positionQuotaPopover() {
  const pop = $('quotaPopover');
  const pill = $('quotaPill');
  if (!pop || !pill || !state.quotaOpen) return;
  const r = pill.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 160, Math.round(r.bottom + 8));
  const right = Math.max(10, Math.min(window.innerWidth - 290, Math.round(window.innerWidth - r.right)));
  pop.style.top = `${top}px`;
  pop.style.right = `${right}px`;
}

if ($('quotaPill')) {
  $('quotaPill').onclick = (e) => {
    e.stopPropagation();
    state.quotaOpen = !state.quotaOpen;
    renderQuota();
  };
}
window.addEventListener('resize', () => { if (state.quotaOpen) positionQuotaPopover(); });
if ($('quotaSyncBtn')) {
  $('quotaSyncBtn').onclick = async (e) => {
    e.stopPropagation();
    if (state.quota) state.quota.refreshing = true;
    renderQuota();
    try {
      const snap = await api('/api/quota/refresh', { method: 'POST' });
      if (snap) state.quota = snap;
    } catch (err) {
      alert(err.message);
    } finally {
      if (state.quota) state.quota.refreshing = false;
      renderQuota();
    }
  };
}
if ($('quotaRelaunchAgyBtn')) {
  $('quotaRelaunchAgyBtn').onclick = async (e) => {
    e.stopPropagation();
    if (!window.confirm('确认全量即刻切换全部在线 AGY 会话？将覆盖空闲、后台任务、等待确认与运行中的全部 AGY 会话（会中断当前进行中回合/内存定时器），保留历史对话与模型并立即刷新额度。')) return;
    const btn = $('quotaRelaunchAgyBtn');
    if (btn) btn.disabled = true;
    try {
      const out = await api('/api/sessions/relaunch-agy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeAll: true, force: true, refreshQuota: true }),
      });
      const n = Array.isArray(out?.restarted) ? out.restarted.length : 0;
      const sk = Array.isArray(out?.skipped) ? out.skipped.length : 0;
      alert(`已全量切换 ${n} 个 AGY 会话${sk ? `，跳过 ${sk} 个` : ''}，已触发额度刷新。`);
      if (state.quota) state.quotaOpen = false;
      renderQuota();
    } catch (err) {
      alert(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
}
document.addEventListener('click', (e) => {
  if (!state.quotaOpen) return;
  const inWrap = $('quotaWrap')?.contains(e.target);
  const inPop = $('quotaPopover')?.contains(e.target);
  if (!inWrap && !inPop) {
    state.quotaOpen = false;
    renderQuota();
  }
});

function renderHeader() {
  renderQuota();
  if (state.user) {
    const badgeEl = $('opBadge');
    badgeEl.style.display = '';
    const opSig = `${state.user.avatarUrl || ''}|${state.user.name || 'OPERATOR'}`;
    if (badgeEl.dataset.sig !== opSig) {
      badgeEl.dataset.sig = opSig;
      badgeEl.innerHTML = `${state.user.avatarUrl ? `<img class="op-avatar" src="${esc(state.user.avatarUrl)}" alt="" />` : '<span class="op-dot"></span>'}<span>${esc(state.user.name || 'OPERATOR')}</span>`;
    }
  }
  $('logoutBtn').style.display = state.authMode === 'oidc' ? '' : 'none';
  const g = state.gpu || {};
  const liveJobIds = new Set([
    ...(g.hetaoJobs || []).map((j) => String(j.jobId || '')).filter(Boolean),
    ...(g.huaweiJobs || []).map((j) => String(j.jobId || '')).filter(Boolean),
    ...(g.gongjiJobs || []).map((j) => String(j.taskId || '')).filter(Boolean),
    ...(g.volcJobs || []).map((j) => String(j.jobId || '')).filter(Boolean),
  ]);
  const unlinkedLeases = (g.leases || []).filter((l) => !l.expired && (!l.jobId || !liveJobIds.has(String(l.jobId)))).length;
  const gpuActive = (g.summary?.localBusy || 0)
    + (g.summary?.hetaoHandiJobs || 0)
    + (g.summary?.huaweiHandiJobs || 0)
    + (g.summary?.gongjiOwn || 0)
    + (g.summary?.volcHandiJobs || 0)
    + unlinkedLeases;
  const allVisible = orderedSessions().filter((s) => !s.hidden && !state.killingKeys.has(s.key));
  const attnList = allVisible.filter((s) => getDisplayStatus(s) === 'attention');
  if ($('navAttnCnt')) {
    $('navAttnCnt').textContent = `!${attnList.length}`;
    $('navAttnCnt').style.display = attnList.length ? '' : 'none';
    $('navAttnCnt').title = attnList.length
      ? `${attnList.length} 个会话待你处理：${attnList.map((s) => `${s.name} (${getDisplayStatusLabel(s, { detailed: true })})`).join('、')}`
      : '';
  }
  if ($('navGpuCnt')) {
    $('navGpuCnt').textContent = String(gpuActive);
    $('navGpuCnt').style.display = gpuActive ? '' : 'none';
  }
}

if ($('statAttnCell')) {
  $('statAttnCell').onclick = () => {
    const visible = orderedSessions().filter((s) => !s.hidden && !state.killingKeys.has(s.key));
    const attn = visible.filter((s) => getDisplayStatus(s) === 'attention');
    if (!attn.length) return;
    const curIdx = attn.findIndex((s) => s.key === state.selectedKey && !state.selectedProjectId);
    const next = attn[(curIdx + 1) % attn.length];
    if (next) {
      setMode('sessions');
      selectSessionKey(next.key);
    }
  };
}

function formatSubagentElapsed(startedAt, now = Date.now()) {
  const ts = Number(startedAt) || 0;
  if (!ts) return '';
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

function getSessionSubagentInfo(s) {
  if (!s) return { count: 0, list: [] };
  const rawList = Array.isArray(s.activeSubagents)
    ? s.activeSubagents
    : (Array.isArray(s.tasks)
      ? s.tasks
        .filter((t) => t && t.status === 'running' && t.kind === 'subagent')
        .map((t) => ({
          id: t.id,
          typeName: t.subagentType || '',
          role: t.subagentRole || t.description || t.shortId || '',
          model: t.subagentModel || '',
          startedAt: t.startedAt || 0,
        }))
      : []);
  const count = typeof s.activeSubagentCount === 'number'
    ? Math.max(0, s.activeSubagentCount)
    : rawList.length;
  return { count, list: rawList };
}

function formatSubagentTooltip(list, count, now = Date.now()) {
  const items = Array.isArray(list) ? list : [];
  const total = Math.max(Number(count) || 0, items.length);
  if (!total) return '';
  if (!items.length) return `运行中 Subagent (${total})`;
  const lines = items.map((sub) => {
    const typePart = sub.typeName ? `[${sub.typeName}]` : '';
    const rolePart = sub.role || (sub.id ? `Subagent ${String(sub.id).slice(0, 8)}` : 'Subagent');
    const modelPart = sub.model && sub.model !== 'inherit' ? `(${sub.model})` : (sub.model === 'inherit' ? '(inherit)' : '');
    const head = [typePart, rolePart, modelPart].filter(Boolean).join(' ');
    const elapsed = formatSubagentElapsed(sub.startedAt, now);
    return elapsed ? `${head} · ${elapsed}` : head;
  });
  return `运行中 Subagent (${total}):\n${lines.join('\n')}`;
}

function patchRosterBadges(list, sessions) {
  if (!list) return;
  const byKey = new Map((sessions || []).map((s) => [s.key, s]));
  const now = Date.now();
  list.querySelectorAll('.unit-card[data-key]').forEach((card) => {
    const s = byKey.get(card.dataset.key);
    const { count, list: subList } = getSessionSubagentInfo(s);
    const superEl = card.querySelector('.u-super-badge');
    if (superEl) {
      const showSuper = Boolean(s?.isSuperadmin);
      superEl.style.display = showSuper ? '' : 'none';
      superEl.title = showSuper ? '已授权超级管理员（可跨项目运维，需 /proc 祖先校验）' : '';
    }
    const stEl = card.querySelector('.u-st');
    const host = stEl?.parentElement || card.querySelector('.u-top');
    let subEl = card.querySelector('.u-sub');
    if (count > 0 && host) {
      if (!subEl) {
        subEl = document.createElement('span');
        subEl.className = 'u-chip u-sub';
        host.insertBefore(subEl, stEl || null);
      }
      const nextTxt = `SUB·${count}`;
      const nextTip = formatSubagentTooltip(subList, count, now);
      if (subEl.style.display !== '') subEl.style.display = '';
      if (subEl.textContent !== nextTxt) subEl.textContent = nextTxt;
      if (subEl.title !== nextTip) subEl.title = nextTip;
    } else if (subEl) {
      subEl.style.display = 'none';
    }
  });
  list.querySelectorAll('.proj-drift-badge').forEach((el) => el.remove());
}

function syncWorkspaceSubagentBadge(s) {
  const wsStEl = $('wsStatus');
  const titleRow = wsStEl?.parentElement;
  if (!titleRow) return;
  let badge = $('wsSubagentBadge');
  const { count, list: subList } = getSessionSubagentInfo(s);
  if (count > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'wsSubagentBadge';
      badge.className = 'u-chip ws-sub-badge';
      wsStEl.insertAdjacentElement('afterend', badge);
    }
    const nextTxt = `SUB·${count}`;
    const nextTip = formatSubagentTooltip(subList, count);
    if (badge.style.display !== '') badge.style.display = '';
    if (badge.textContent !== nextTxt) badge.textContent = nextTxt;
    if (badge.title !== nextTip) badge.title = nextTip;
  } else if (badge) {
    badge.style.display = 'none';
  }
}

function renderSessions() {
  renderHeader();
  const allLive = orderedSessions().filter((s) => !state.killingKeys.has(s.key));
  const hiddenProjects = (state.projects || []).filter((p) => p.hidden);
  const hiddenProjIds = new Set(hiddenProjects.map((p) => p.id));
  const visibleProjects = (state.projects || []).filter((p) => !p.hidden);
  const sessions = allLive.filter((s) => !s.hidden && !(s.projectId && hiddenProjIds.has(s.projectId)));
  const hiddenSessions = allLive.filter((s) => s.hidden && !(s.projectId && hiddenProjIds.has(s.projectId)));
  const totalHiddenCount = hiddenProjects.length + hiddenSessions.length;
  const total = sessions.length;
  const activeCount = sessions.filter((s) => s.status === 'working').length;
  const bgCount = sessions.reduce((sum, s) => sum + (s.runningTasks || 0), 0);
  const attnSessions = sessions.filter((s) => getDisplayStatus(s) === 'attention');
  $('statTotal').textContent = pad2(total);
  $('statActive').textContent = pad2(activeCount);
  $('statBg').textContent = pad2(bgCount);
  if ($('statAttn')) {
    $('statAttn').textContent = pad2(attnSessions.length);
    const cell = $('statAttnCell');
    if (cell) {
      cell.classList.toggle('has-attn', attnSessions.length > 0);
      cell.title = attnSessions.length
        ? `${attnSessions.length} 个待你处理（点击轮换跳转）：${attnSessions.map((s) => `${s.name} [${getDisplayStatusLabel(s)}]`).join('、')}`
        : '当前无待你授权 / 回复 / 接入的会话';
    }
  }

  const hiddenBar = $('hiddenBar');
  if (hiddenBar) {
    hiddenBar.style.display = totalHiddenCount ? '' : 'none';
    if ($('hiddenCount')) $('hiddenCount').textContent = String(totalHiddenCount);
  }
  if ($('hiddenPopover') && $('hiddenPopover').style.display !== 'none') {
    if (!totalHiddenCount) closeHiddenPopover();
    else renderHiddenList(hiddenSessions, hiddenProjects);
  }

  const list = $('sessionList');
  if (!total && !state.killingKeys.size) {
    if (state.selectedKey) {
      state.selectedKey = null;
      loadSessionDraft(null);
      loadBtwDraft?.(null);
    }
    if (!visibleProjects.length) {
      list.innerHTML = totalHiddenCount
        ? `<div class="empty"><strong>ALL HIDDEN (${totalHiddenCount})</strong>点击下方 HIDDEN 恢复显示（项目与会话仍在后台运行）</div>`
        : '<div class="empty"><strong>NO UNITS</strong>START A TMUX SESSION OR CLICK + DEPLOY</div>';
      return;
    }
  }
  if (total && (!state.selectedKey || !sessions.some((s) => s.key === state.selectedKey))) {
    const prevKey = state.selectedKey;
    if (prevKey && state.sessions.some((s) => s.key === prevKey)) saveSessionDraft(prevKey);
    state.selectedKey = sessions[0].key;
    loadSessionDraft(state.selectedKey);
    loadBtwDraft?.(state.selectedKey);
    closeOutlinePopover?.();
    closeWsMenu?.();
  }
  if (typeof projectWs !== 'undefined' && projectWs?.renderRoster) {
    projectWs.renderRoster(list, sessions, hiddenSessions, hiddenProjects);
    patchRosterBadges(list, sessions);
    return;
  }

  // Patch .unit-card DOM nodes in-place in fixed unitId order so cards never float, jump scroll, or drop clicks.
  const emptyEl = list.querySelector(':scope > .empty');
  if (emptyEl && (total || state.killingKeys.size)) emptyEl.remove();
  const existing = new Map();
  list.querySelectorAll(':scope > .unit-card').forEach((el) => existing.set(el.dataset.key, el));
  const keepKeys = new Set(sessions.map((s) => s.key));
  for (const [k, el] of existing) {
    if (!keepKeys.has(k) && !state.killingKeys.has(k)) el.remove();
  }

  const shouldAnimateDeploy = state.rosterSeeded;
  sessions.forEach((s, idx) => {
    let card = existing.get(s.key);
    const isBrandNew = !state.knownUnitKeys.has(s.key);
    state.knownUnitKeys.add(s.key);
    if (!card) {
      card = document.createElement('div');
      card.dataset.key = s.key;
      card.innerHTML = `<div class="u-top"><div class="u-name-wrap"><span class="u-idx"></span><span class="u-dot" aria-hidden="true"></span><span class="u-name"></span><span class="u-super-badge" style="display:none">${esc('🛡️ SUPER')}</span></div><span class="u-chip u-st"></span></div>`;
      card.onclick = () => selectSessionKey(s.key);
      if (isBrandNew && shouldAnimateDeploy) {
        card.classList.add('deploy-enter');
        setTimeout(() => card.classList.remove('deploy-enter'), 400);
      }
      list.insertBefore(card, list.children[idx] || null);
    } else if (!state.killingKeys.size && list.children[idx] !== card) {
      list.insertBefore(card, list.children[idx] || null);
    }
    card.style.setProperty('--u-idx', String(idx));
    const active = s.key === state.selectedKey ? ' active' : '';
    const keepExtra = ['unit-lock-pulse', 'deploy-enter'].filter((c) => card.classList.contains(c)).map((c) => ` ${c}`).join('');
    const dispSt = getDisplayStatus(s);
    const nextCls = `unit-card st-${dispSt}${active}${state.drafts.has(s.key) ? ' has-draft' : ''}${keepExtra}`;
    if (card.className !== nextCls) card.className = nextCls;
    const fixedId = pad2(idx + 1);
    const idxEl = card.querySelector('.u-idx');
    if (idxEl && idxEl.textContent !== fixedId) idxEl.textContent = fixedId;
    const nameEl = card.querySelector('.u-name');
    if (nameEl && nameEl.textContent !== s.name) nameEl.textContent = s.name;
    const superEl = card.querySelector('.u-super-badge');
    if (superEl) {
      const showSuper = Boolean(s.isSuperadmin);
      superEl.style.display = showSuper ? '' : 'none';
      superEl.title = showSuper ? '已授权超级管理员（可跨项目运维，需 /proc 祖先校验）' : '';
    }
    const stEl = card.querySelector('.u-st');
    const stText = getDisplayStatusLabel(s);
    const stCls = `u-chip u-st st-${dispSt}`;
    if (stEl.className !== stCls) stEl.className = stCls;
    if (stEl.textContent !== stText) stEl.textContent = stText;
    const discNote = s.team?.discussing ? `${s.team.discussing.id} R${s.team.discussing.round}/${s.team.discussing.maxRounds}` : '';
    const attnNote = s.attention?.summary ? `${s.attention.detailLabel || s.attention.label}: ${s.attention.summary}` : '';
    const tipText = [s.name, s.isSuperadmin ? '🛡️ SUPER' : '', stText, attnNote, discNote, KIND_LABEL[s.kind] || s.kind, s.model || ''].filter(Boolean).join(' · ');
    if (card.title !== tipText) card.title = tipText;
  });
  patchRosterBadges(list, sessions);
  if (total) state.rosterSeeded = true;
}

// ---- Top-Right Async Mini-HUD directly below Highlight bar (running tasks only, patched in-place) ----
let cornerBgSeq = 0;
async function renderCornerBg(s) {
  const seq = ++cornerBgSeq;
  const box = $('cornerBg');
  const tasks = (s?.tasks || [])
    .filter((t) => t.status === 'running')
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (state.tab !== 'chat' || !tasks.length) { box.style.display = 'none'; return; }
  box.style.display = '';
  box.classList.toggle('collapsed', state.cornerCollapsed);
  const togTxt = state.cornerCollapsed ? '+' : '−';
  if ($('cornerToggle').textContent !== togTxt) $('cornerToggle').textContent = togTxt;
  const titleTxt = `ASYNC // ${tasks.length} RUNNING`;
  if ($('cornerTitle').textContent !== titleTxt) $('cornerTitle').textContent = titleTxt;
  if (state.cornerExpandedTaskId && !tasks.some((t) => t.id === state.cornerExpandedTaskId)) {
    state.cornerExpandedTaskId = null;
  }

  let inlineLog = '';
  if (!state.cornerCollapsed && state.cornerExpandedTaskId) {
    try {
      const res = await api(`/api/session/${encodeURIComponent(s.key)}/tasks?lines=12&taskId=${encodeURIComponent(state.cornerExpandedTaskId)}`);
      inlineLog = res.log || '(no log output yet)';
    } catch { inlineLog = ''; }
    if (seq !== cornerBgSeq || state.tab !== 'chat' || state.selectedKey !== s.key) return;
  }

  const body = $('cornerBody');
  const visible = tasks.slice(0, 4);
  const existing = new Map();
  body.querySelectorAll(':scope > .corner-task').forEach((el) => existing.set(el.dataset.ctid, el));
  const keepIds = new Set(visible.map((t) => t.id));
  for (const [id, el] of existing) if (!keepIds.has(id)) el.remove();

  visible.forEach((t, idx) => {
    let el = existing.get(t.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'corner-task running';
      el.dataset.ctid = t.id;
      el.innerHTML = '<div class="corner-task-top"><span class="ct-id"></span><span class="ct-dur"></span></div><div class="corner-task-desc"></div>';
      el.onclick = () => {
        state.cornerExpandedTaskId = state.cornerExpandedTaskId === t.id ? null : t.id;
        renderCornerBg(selectedSession());
      };
      body.appendChild(el);
    } else if (body.children[idx] !== el) {
      body.insertBefore(el, body.children[idx] || null);
    }
    const idTxt = `${t.shortId} · ${t.kind.toUpperCase()}`;
    const durTxt = `RUNNING ${fmtSec((Date.now() - t.startedAt) / 1000)}`;
    const descTxt = `${t.description}${t.summary ? ` · ${t.summary}` : ''}`;
    const idEl = el.querySelector('.ct-id');
    const durEl = el.querySelector('.ct-dur');
    const descEl = el.querySelector('.corner-task-desc');
    if (idEl.textContent !== idTxt) idEl.textContent = idTxt;
    if (durEl.textContent !== durTxt) durEl.textContent = durTxt;
    if (descEl.textContent !== descTxt) descEl.textContent = descTxt;
    let pre = el.querySelector('.corner-task-log');
    if (state.cornerExpandedTaskId === t.id) {
      if (!pre) { pre = document.createElement('pre'); pre.className = 'corner-task-log'; el.appendChild(pre); }
      if (pre.textContent !== inlineLog) pre.textContent = inlineLog;
    } else if (pre) {
      pre.remove();
    }
  });
}
const toggleCornerBg = () => { state.cornerCollapsed = !state.cornerCollapsed; renderCornerBg(selectedSession()); };
$('cornerToggle').onclick = toggleCornerBg;
if ($('cornerHeadClick')) $('cornerHeadClick').onclick = toggleCornerBg;
$('cornerJump').onclick = () => {
  const prevTab = state.tab;
  state.tab = 'tasks';
  document.querySelectorAll('#wsSubtabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'tasks'));
  syncSubtabGlider($('wsSubtabs'));
  renderWorkspace({ forceScroll: true });
  const dir = (SUBTAB_ORDER.tasks ?? 1) >= (SUBTAB_ORDER[prevTab] ?? 0) ? 'anim-tab-right' : 'anim-tab-left';
  triggerAnim($('panel'), dir, 240);
  flashPanelScan();
};

function getSessionCache(key) {
  let c = state.sessionCache.get(key);
  if (c) {
    state.sessionCache.delete(key);
    state.sessionCache.set(key, c);
    return c;
  }
  c = { turns: null, dialog: null, tasksData: null, screenData: null };
  state.sessionCache.set(key, c);
  if (state.sessionCache.size > 12) state.sessionCache.delete(state.sessionCache.keys().next().value);
  return c;
}

function copyPlainText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => {});
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  } catch {}
  return Promise.resolve();
}

function wireTurnButtons(root) {
  root.querySelectorAll('.js-stop-turn').forEach((btn) => { btn.onclick = () => stopSession(); });
  root.querySelectorAll('.copy-msg-btn').forEach((btn) => {
    btn.onclick = () => {
      const wrap = btn.closest('.msg-bot-wrap');
      const raw = wrap?.dataset?.raw || '';
      if (!raw) return;
      copyPlainText(raw);
      btn.textContent = '✓';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = 'COPY'; btn.classList.remove('copied'); }, 1300);
    };
  });
  root.querySelectorAll('.tts-msg-btn').forEach((btn) => {
    btn.onclick = () => {
      const wrap = btn.closest('.msg-bot-wrap');
      const raw = wrap?.dataset?.raw || '';
      if (raw) window.PRTSVoice?.speakText(raw, btn);
    };
  });
  root.querySelectorAll('details.sys-turn-fold[data-syskey], details.sys-prompt-pill[data-syskey]').forEach((det) => {
    det.ontoggle = () => {
      const k = det.dataset.syskey;
      if (!k) return;
      if (det.open) {
        chatScroll.sticky = false;
        state.expandedSysTurns.add(k);
        if (det.classList.contains('sys-turn-fold')) { applyAllHighlights(); applyAllThoughtSummaries(); }
      } else {
        state.expandedSysTurns.delete(k);
      }
    };
  });
  root.querySelectorAll('details.commentary-box[data-comkey]').forEach((det) => {
    det.ontoggle = () => {
      const k = det.dataset.comkey;
      if (!k) return;
      if (det.open) {
        chatScroll.sticky = false;
        state.expandedSysTurns.add(k);
      } else {
        state.expandedSysTurns.delete(k);
      }
    };
  });
  root.querySelectorAll('.code-copy').forEach((btn) => {
    btn.onclick = () => {
      const pre = btn.closest('.code-frame')?.querySelector('pre');
      if (pre) copyPlainText(pre.textContent || '');
      btn.textContent = 'COPIED';
      setTimeout(() => { btn.textContent = 'COPY'; }, 1200);
    };
  });
}

async function submitDialogAnswer(session, payload, dlgWrap) {
  if (!session) return;
  const statusEl = dlgWrap?.querySelector('.ask-status');
  const controls = dlgWrap ? [...dlgWrap.querySelectorAll('button, input')] : [];
  controls.forEach((el) => { el.disabled = true; });
  if (statusEl) statusEl.textContent = '⏳ 正在向终端提交选择…';
  try {
    const res = await api(`/api/session/${encodeURIComponent(session.key)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (statusEl) {
      const label = String(res.answered || '').slice(0, 48);
      statusEl.textContent = `✓ 已提交${label ? `：${label}` : ''}，等待模型继续…`;
    }
    setTimeout(() => renderWorkspace({ forceFetch: true }), 420);
    setTimeout(() => renderWorkspace({ forceFetch: true }), 1200);
  } catch (err) {
    controls.forEach((el) => { el.disabled = false; });
    if (statusEl) statusEl.textContent = `✕ ${err.message}`;
    setTimeout(() => renderWorkspace({ forceFetch: true }), 300);
  }
}

function renderAskDialog(dlgWrap, session, dialog) {
  const dlgSig = dialog ? JSON.stringify(dialog) : '';
  if (dlgWrap.dataset.sig === dlgSig) return false;
  const hadPrev = Boolean(dlgWrap.dataset.sig);
  dlgWrap.dataset.sig = dlgSig;
  if (!dialog) {
    dlgWrap.innerHTML = '';
    return false;
  }

  const isMulti = Boolean(dialog.multiSelect);
  const badgeProgress = dialog.progress ? `<span class="ask-badge">${esc(dialog.progress)}</span>` : '';
  const badgeMode = `<span class="ask-badge mode">${isMulti ? 'MULTI-SELECT // 多选' : 'SINGLE // 单选'}</span>`;

  const optionsList = Array.isArray(dialog.options) ? dialog.options : [];
  const optionsHtml = optionsList.map((o, i) => {
    const num = esc(o.key || String(i + 1));
    if (o.writeIn) {
      return `<div class="ask-writein" data-idx="${i}">`
        + `<span class="ask-keycap">${num}</span>`
        + `<input type="text" class="ask-writein-input" placeholder="自定义回答（${esc(o.label)}），按 Enter 提交…" autocomplete="off" />`
        + `<button type="button" class="btn solid xs ask-writein-send">提交</button>`
        + '</div>';
    }
    const cleanLabel = o.recommended
      ? o.label.replace(/^\s*\(Recommended\)\s*|^\s*（推荐）\s*/i, '').trim() || o.label
      : o.label;
    const recBadge = o.recommended ? '<span class="ask-rec-pill">RECOMMENDED</span>' : '';
    const descHtml = o.description ? `<div class="ask-opt-desc">${esc(o.description)}</div>` : '';
    const leftMark = isMulti
      ? `<span class="ask-check" aria-hidden="true">${o.checked ? '☑' : '☐'}</span>`
      : `<span class="ask-keycap">${num}</span>`;
    const curTag = o.selected ? '<span class="ask-cur-tag">CUR</span>' : '';
    return `<button type="button" class="ask-opt${o.recommended ? ' recommended' : ''}${o.checked ? ' checked' : ''}" data-idx="${i}">`
      + leftMark
      + `<span class="ask-opt-body"><span class="ask-opt-line">${recBadge}<span class="ask-opt-text">${esc(cleanLabel)}</span></span>${descHtml}</span>`
      + `<span class="ask-opt-right">${curTag}<span class="ask-enter-hint">${isMulti ? 'TOGGLE' : '↵'}</span></span>`
      + '</button>';
  }).join('');

  const multiSubmitHtml = isMulti
    ? '<div class="ask-multi-bar"><button type="button" class="btn solid ask-multi-submit">确认提交所选选项</button></div>'
    : '';

  dlgWrap.innerHTML = `<div class="ask-card">`
    + `<div class="ask-head">`
    + `<div class="ask-head-left"><span class="ask-dot"></span><span class="ask-title">PRTS ALERT // ACTION REQUIRED</span>${badgeProgress}${badgeMode}</div>`
    + `<button type="button" class="btn ghost xs ask-skip-btn">跳过 / ESC</button>`
    + `</div>`
    + (dialog.question ? `<div class="ask-question">${esc(dialog.question)}</div>` : '')
    + `<div class="ask-options">${optionsHtml}</div>`
    + multiSubmitHtml
    + `<div class="ask-foot"><span class="ask-status">${isMulti ? '勾选需要的选项后点击下方按钮提交' : '点击选项直接向 Agent 作答'}</span>`
    + (dialog.hint ? `<span class="ask-hint">${esc(dialog.hint)}</span>` : '')
    + `</div>`
    + `</div>`;

  const skipBtn = dlgWrap.querySelector('.ask-skip-btn');
  if (skipBtn) skipBtn.onclick = () => submitDialogAnswer(session, { key: 'esc' }, dlgWrap);

  if (isMulti) {
    const picked = new Set(optionsList.map((o, i) => (o.checked ? i : -1)).filter((i) => i >= 0));
    const submitBtn = dlgWrap.querySelector('.ask-multi-submit');
    const syncMultiBtn = () => {
      if (submitBtn) submitBtn.textContent = picked.size ? `确认提交所选选项（已选 ${picked.size} 项）` : '确认提交（不选任何项）';
    };
    syncMultiBtn();
    dlgWrap.querySelectorAll('.ask-opt').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.idx);
        if (picked.has(idx)) picked.delete(idx);
        else picked.add(idx);
        const on = picked.has(idx);
        btn.classList.toggle('checked', on);
        const chk = btn.querySelector('.ask-check');
        if (chk) chk.textContent = on ? '☑' : '☐';
        syncMultiBtn();
      };
    });
    if (submitBtn) {
      submitBtn.onclick = () => submitDialogAnswer(session, { indices: [...picked] }, dlgWrap);
    }
  } else {
    dlgWrap.querySelectorAll('.ask-opt').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.idx);
        const opt = optionsList[idx];
        submitDialogAnswer(session, { index: idx, expectedLabel: opt?.label || '' }, dlgWrap);
      };
    });
  }

  dlgWrap.querySelectorAll('.ask-writein').forEach((row) => {
    const idx = Number(row.dataset.idx);
    const input = row.querySelector('.ask-writein-input');
    const sendBtn = row.querySelector('.ask-writein-send');
    const doSend = () => {
      const text = (input?.value || '').trim();
      if (!text) {
        input?.focus();
        return;
      }
      submitDialogAnswer(session, { index: idx, text }, dlgWrap);
    };
    if (sendBtn) sendBtn.onclick = doSend;
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          doSend();
        }
      });
    }
  });

  return !hadPrev;
}

function classifyChatPrompt(rawPrompt, { isReviewer = false } = {}) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) return { kind: 'empty', cleanPrompt: '', tags: [], foldWholeTurn: false, foldPromptOnly: false };

  const firstLine = (txt) => String(txt || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  const fmtBracketHeader = (line) => line.replace(/^\[([^\]]+)\]\s*/, (_, h) => `${h} · `).replace(/\s*·\s*$/, '').trim();

  if (/^\[TEAM EVENT\b/i.test(raw)) {
    const bullet = raw.split('\n').map((x) => x.trim()).find((x) => x.startsWith('- ')) || firstLine(raw);
    const shortSum = bullet.replace(/^-\s*/, '').replace(/(?:✅|📣|⚠️?|🤝|🔓|⏱️?)\s*/gu, '').slice(0, 96);
    return { kind: 'team_event', badge: '后台协同', tone: 'sys', summary: shortSum, cleanPrompt: raw, tags: [], foldWholeTurn: true, foldPromptOnly: false };
  }
  if (/^\[WATCHDOG\b/i.test(raw)) {
    const sum = (raw.split('\n').slice(1).map((x) => x.trim()).find(Boolean) || firstLine(raw)).slice(0, 96);
    return { kind: 'watchdog', badge: '看门狗巡检', tone: 'sys', summary: sum, cleanPrompt: raw, tags: [], foldWholeTurn: true, foldPromptOnly: false };
  }
  if (/^\[TEAM PEER QUESTION\b/i.test(raw)) {
    return { kind: 'peer', badge: '点对点协作', tone: 'sys', summary: fmtBracketHeader(firstLine(raw)).slice(0, 96), cleanPrompt: raw, tags: [], foldWholeTurn: true, foldPromptOnly: false };
  }
  if (/^\[COUNCIL\s+(?:HUMAN\s+)?(?:ACCEPTED|APPROVED|REJECTED)\b/i.test(raw)) {
    const isAccept = /ACCEPTED/i.test(firstLine(raw));
    const isReject = /REJECTED/i.test(firstLine(raw));
    const badge = isAccept ? '◎ 验收商议已通过' : (isReject ? '◎ 商议已驳回' : '◎ 方案商议已通过');
    return { kind: 'council_final', badge, tone: 'violet', summary: fmtBracketHeader(firstLine(raw)).slice(0, 96), cleanPrompt: raw, tags: [], foldWholeTurn: false, foldPromptOnly: true };
  }
  if (/^\[COUNCIL(?:\s+(?:C-\d+|VERDICT)|[\s|])/i.test(raw)) {
    return {
      kind: 'council_sync',
      badge: '◎ 双 Leader 商议',
      tone: 'violet',
      summary: fmtBracketHeader(firstLine(raw)).slice(0, 96),
      cleanPrompt: raw,
      tags: [],
      foldWholeTurn: !isReviewer,
      foldPromptOnly: isReviewer,
    };
  }

  // Peel leading <PROJECT_CONTEXT> and [RESUMED TEMPORARY WORKER] wrappers before checking protocol / team task / human goal
  let body = raw;
  const tags = [];
  if (/<PROJECT_CONTEXT\b[\s\S]*?<\/PROJECT_CONTEXT>/i.test(body)) {
    tags.push({ cls: '', text: 'PROJECT CTX' });
    body = body.replace(/\n*<PROJECT_CONTEXT\b[\s\S]*?<\/PROJECT_CONTEXT>\n*/gi, '\n').trim();
    body = body.replace(/^已进入项目[^\n]*?待命。?\s*/u, '').trim();
  }
  if (/^\[RESUMED TEMPORARY WORKER\b/i.test(body)) {
    tags.push({ cls: '', text: 'RESUMED' });
    body = body.replace(/^\[RESUMED TEMPORARY WORKER[^\n]*\](?:\n上次工作摘要:[\s\S]*?)?(?=\n\n|$)/i, '').trim();
  }

  if (/^<(?:TEAM_SUPERVISOR_PROTOCOL|DUAL_LEADER_REVIEWER_PROTOCOL)\b/i.test(body)) {
    const isRev = /^<DUAL_LEADER_REVIEWER_PROTOCOL\b/i.test(body);
    if (!isRev) {
      const afterProto = body.replace(/^<TEAM_SUPERVISOR_PROTOCOL\b[\s\S]*?<\/TEAM_SUPERVISOR_PROTOCOL>\s*/i, '').trim();
      const goalMatch = afterProto.match(/^###\s*人类下达的初始(?:目标|命题)[^\n]*\n+([\s\S]+)$/);
      if (goalMatch) {
        let userGoal = goalMatch[1]
          .replace(/\n*<AUTO_COUNCIL_GATE\b[\s\S]*?<\/AUTO_COUNCIL_GATE>\n*/gi, '\n')
          .replace(/\n*执行要求（务必遵守）：[\s\S]*$/m, '')
          .trim();
        const initTags = [{ cls: '', text: '⚙ SUPERVISOR INIT' }, ...tags];
        if (/<AUTO_COUNCIL_GATE\b/i.test(afterProto)) {
          initTags.unshift({ cls: 'st-council', text: /trigger="commit_pr"/i.test(afterProto) ? '◎ COMMIT/PR COUNCIL' : '◎ COUNCIL' });
        }
        return { kind: 'user', cleanPrompt: userGoal || afterProto, tags: initTags, foldWholeTurn: false, foldPromptOnly: false };
      }
    }
    return {
      kind: 'protocol',
      badge: isRev ? '◎ 独立评审协议' : '⚙ 主管协议初始化',
      tone: isRev ? 'violet' : 'sys',
      summary: isRev ? '已注入独立低上下文审查协议' : '已加载项目上下文与主管调度协议',
      cleanPrompt: raw,
      tags: [],
      foldWholeTurn: !isRev || !isReviewer,
      foldPromptOnly: isRev && isReviewer,
    };
  }
  if (/^\[TEAM TASK\b/i.test(body)) {
    const cleaned = body.replace(/\n+>\s*(?:完成后运行|协作提示:)[\s\S]*$/m, '').trim();
    const hdr = firstLine(body).replace(/^\[TEAM TASK\s*/i, '').replace(/\]$/, '');
    return { kind: 'team_task', badge: `◆ SUPERVISOR TASK ${hdr ? `// ${hdr}` : ''}`.trim(), tone: 'lead', summary: hdr, cleanPrompt: cleaned || body, tags, foldWholeTurn: false, foldPromptOnly: false };
  }

  // Real human message: strip internal system envelopes (`<AUTO_COUNCIL_GATE>`) & `[council]` tag cleanly
  let clean = body;
  if (/<AUTO_COUNCIL_GATE\b[\s\S]*?<\/AUTO_COUNCIL_GATE>/i.test(clean)) {
    const isPr = /trigger="commit_pr"/i.test(clean);
    tags.unshift({ cls: 'st-council', text: isPr ? '◎ COMMIT/PR COUNCIL' : '◎ COUNCIL' });
    clean = clean.replace(/\n*<AUTO_COUNCIL_GATE\b[\s\S]*?<\/AUTO_COUNCIL_GATE>\n*/gi, '\n').trim();
  } else if (/\[council\]/i.test(clean)) {
    tags.unshift({ cls: 'st-council', text: '◎ COUNCIL' });
    clean = clean.replace(/\[council\]/ig, '').trim();
  }
  return { kind: 'user', cleanPrompt: clean || raw, tags, foldWholeTurn: false, foldPromptOnly: false };
}

function hasTurnReplyText(t) {
  return Boolean(t?.texts?.some((x) => String(x || '').trim()));
}

function resolveTurnFold(info, turn) {
  const foldableSys = info.kind === 'team_event'
    || info.kind === 'watchdog'
    || info.kind === 'peer'
    || info.kind === 'council_sync'
    || info.kind === 'protocol';
  if (foldableSys && info.foldWholeTurn && hasTurnReplyText(turn)) {
    return { foldWholeTurn: false, foldPromptOnly: true };
  }
  return { foldWholeTurn: Boolean(info.foldWholeTurn), foldPromptOnly: Boolean(info.foldPromptOnly) };
}

function splitTurnTexts(turn, { isStreaming = false } = {}) {
  const texts = Array.isArray(turn?.texts) ? turn.texts : [];
  const phases = turn?.textPhases;
  if (!Array.isArray(phases) || phases.length !== texts.length || !phases.some((p) => p === 'commentary')) {
    return { commentaries: [], mainTexts: texts };
  }
  const commentaries = [];
  const finals = [];
  for (let idx = 0; idx < texts.length; idx++) {
    if (phases[idx] === 'commentary') commentaries.push(texts[idx]);
    else finals.push(texts[idx]);
  }
  if (finals.length > 0) {
    return { commentaries, mainTexts: finals };
  }
  return { commentaries: commentaries.slice(0, -1), mainTexts: commentaries.slice(-1) };
}

function buildTurnHtml(s, t, i, isLast, isTurnActive, pend, stopNote, omittedTurns = 0) {
  const isReviewer = Boolean(s?.team?.isReviewer);
  const rawInfo = classifyChatPrompt(t.prompt, { isReviewer });
  const fold = resolveTurnFold(rawInfo, t);
  const info = (fold.foldWholeTurn !== rawInfo.foldWholeTurn || fold.foldPromptOnly !== rawInfo.foldPromptOnly)
    ? { ...rawInfo, ...fold }
    : rawInfo;
  const absIdx = omittedTurns + i;
  const sysKey = `${s.key}:${absIdx}:${String(t.prompt || '').slice(0, 32)}`;
  const chunks = [];
  if (t.prompt) {
    if (info.foldWholeTurn) {
      chunks.push(`<div class="sys-raw-prompt">${esc(info.cleanPrompt)}</div>`);
    } else if (info.foldPromptOnly) {
      const pillOpen = state.expandedSysTurns.has(sysKey);
      chunks.push(`<details class="sys-prompt-pill tone-${esc(info.tone || 'sys')}" data-syskey="${esc(sysKey)}"${pillOpen ? ' open' : ''}><summary><span class="sp-badge">${esc(info.badge)}</span><span class="sp-sum">${esc(info.summary)}</span><span class="sp-hint">详情 ▾</span></summary><div class="sys-raw-prompt">${esc(info.cleanPrompt)}</div></details>`);
    } else if (info.kind === 'team_task') {
      chunks.push(`<div class="msg-user-label is-dispatch">${esc(info.badge)}</div><div class="msg-user is-dispatch">${esc(info.cleanPrompt)}</div>`);
    } else {
      const tagHtml = (info.tags || []).map((tg) => `<span class="u-chip ${esc(tg.cls)}">${esc(tg.text)}</span>`).join('');
      chunks.push(`<div class="msg-user-label">OPERATOR // T-${pad2(absIdx + 1)} · RECEIVED ✓${tagHtml ? ` ${tagHtml}` : ''}</div><div class="msg-user">${esc(info.cleanPrompt)}</div>`);
    }
  }
  const traceParts = [];
  if (t.thoughts?.length) {
    const combined = t.thoughts.join('\n\n---\n\n');
    const openAttr = (!info.foldWholeTurn && isLast && isTurnActive && !t.texts?.length) ? ' open' : '';
    const toolNames = (t.tools || []).map((tl) => tl?.name).filter(Boolean).slice(0, 20).join(',');
    const cotActive = (isLast && isTurnActive) ? '1' : '0';
    const cotManualCls = isCotManualTurn(`${s.key}:${absIdx}`) ? ' cot-manual' : '';
    traceParts.push(
      `<details class="thought-box${cotManualCls}"${openAttr} data-cot-active="${cotActive}" data-cot-turn="${esc(s.key)}:${absIdx}" data-cot-blocks="${t.thoughts.length}" data-cot-tools="${esc(toolNames)}">`
      + `<summary><span class="thought-label">▸ THOUGHT · ${t.thoughts.length} BLOCK${t.thoughts.length > 1 ? 'S' : ''}</span><span class="thought-headline" data-cot-headline></span><button type="button" class="thought-sum-btn" data-cot-trigger title="使用 DeepSeek 总结本轮思维链">✦ 总结思维链</button></summary>`
      + `<div class="thought-summary-card" data-cot-card style="display:none"></div>`
      + `<div class="thought-body">${esc(combined)}</div>`
      + `</details>`
    );
  }
  if (t.tools?.length) {
    const rows = t.tools.slice(-8).map((tl) =>
      `<div class="tool-row"><span class="tool-name">⚙ ${esc(tl.name)}</span><span class="tool-sum">${esc(tl.summary)}</span></div>`).join('');
    traceParts.push(`<div class="tools-list">${rows}</div>`);
  }
  const isStreamingTurn = !t.done && isLast && isTurnActive;
  const { commentaries, mainTexts } = splitTurnTexts(t, { isStreaming: isStreamingTurn });
  if (commentaries.length > 0) {
    const comKey = `com:${sysKey}`;
    const comOpen = state.expandedSysTurns.has(comKey);
    const lastCom = String(commentaries[commentaries.length - 1] || '').replace(/\s+/g, ' ').trim();
    const preview = lastCom.length > 96 ? `${lastCom.slice(0, 96)}…` : lastCom;
    const bodyHtml = commentaries.map((txt) => `<div class="commentary-item">${renderMarkdown(txt, 0, { cwd: s.cwd || '' })}</div>`).join('');
    traceParts.push(
      `<details class="commentary-box" data-comkey="${esc(comKey)}"${comOpen ? ' open' : ''}>`
      + `<summary><span class="commentary-label">▸ 过程播报 · ${commentaries.length} 段</span>`
      + (preview ? `<span class="commentary-preview">${esc(preview)}</span>` : '')
      + `</summary>`
      + `<div class="commentary-body">${bodyHtml}</div>`
      + `</details>`
    );
  }
  if (traceParts.length) chunks.push(`<div class="trace-wrap">${traceParts.join('')}</div>`);
  if (mainTexts.length) {
    const fullText = mainTexts.join('\n\n');
    const turnBadge = t.done ? 'DONE' : (isLast && isTurnActive ? 'STREAMING' : 'STOPPED');
    const speakerSvg = '<svg class="v-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2zM11.6 5.4a3.6 3.6 0 0 1 0 5.2M13.5 3.6a6.2 6.2 0 0 1 0 8.8"/></svg>';
    chunks.push(`<div class="msg-bot-wrap" data-raw="${esc(fullText)}"${isStreamingTurn ? ' data-streaming="1"' : ''}><div class="msg-bot-head"><span>${esc((KIND_LABEL[s.kind] || s.kind).toUpperCase())} // ${esc(s.model || 'RESPONSE')}<span class="hl-status"></span></span><span class="msg-bot-head-right"><button type="button" class="copy-msg-btn" title="复制本条回复 Markdown">COPY</button><button type="button" class="tts-msg-btn" title="朗读此条回复（DeepSeek 官方 TTS）">${speakerSvg}</button><span>${turnBadge}</span></span></div><div class="msg-bot-body">${renderMarkdown(fullText, 0, { cwd: s.cwd || '' })}</div></div>`);
  }
  if (isLast && isTurnActive && !pend && !stopNote) {
    const lastTool = t.tools?.at(-1);
    const actText = lastTool ? `RUNNING · ${lastTool.name}${lastTool.summary ? ` — ${lastTool.summary.slice(0, 60)}` : ''}` : 'AGENT THINKING / STREAMING…';
    chunks.push(`<div class="live-pulse"><span class="dot"></span><span>${esc(actText)}</span></div>`);
  } else if (isLast && !t.done && !isTurnActive && !stopNote) {
    chunks.push(`<div class="stop-ack" style="border-color:var(--line-strong);background:var(--bg-rail);color:var(--muted)">⏹ TURN INTERRUPTED // 当前回合已停止</div>`);
  }
  if (info.foldWholeTurn) {
    const isLive = Boolean(isLast && isTurnActive && !pend && !stopNote);
    const isOpen = state.expandedSysTurns.has(sysKey);
    const statusTxt = isLive ? '处理中…' : (t.texts?.length ? '已静默处理 · 展开' : '展开');
    return `<details class="sys-turn-fold tone-${esc(info.tone || 'sys')}${isLive ? ' is-live' : ''}" data-syskey="${esc(sysKey)}"${isOpen ? ' open' : ''}>
      <summary><span class="stf-dot" aria-hidden="true"></span><span class="stf-badge">${esc(info.badge)}</span><span class="stf-sum">${esc(info.summary)}</span><span class="stf-state">${esc(statusTxt)} ▾</span></summary>
      <div class="sys-turn-inner">${chunks.join('')}</div>
    </details>`;
  }
  return chunks.join('');
}

function looksLikeCommitOrPr(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt || txt.startsWith('/') || /\[no-council\]|#quick\b/i.test(txt)) return false;
  const scrubbed = txt.replace(/\b(?:pr[\s_-]?(?:curve|auc|ap|metric|score|plot)|precision[\s/-]*recall)\b|pr\s*曲线/gi, ' ');
  const negationRe = /(?:不要|别|先别|不用|不必|暂不|暂缓|勿|禁止|don['’]?t|do\s+not|never|avoid|without|skip|no)\s*(?:执行|做|进行|去|创建|发起|提个?|开个?|打个?)?\s*(?:git\s+)?(?:commit|commits|committing|pr|pull\s+request|merge\s+request|提交|合并)/i;
  const readonlyRe = /(?:看一下|看下|看看|查一下|查下|查看|列出|对比|解释|分析|回顾|审阅|review|inspect|check|show|list|explain|read|git\s+log|git\s+show|git\s+diff)\s*(?:最近|刚才|上一个|这个|这些|下|一下|一下最近)?[^，。,\n]{0,24}\b(?:commit|commits|pr)\b/i;
  const actionEnRe = /\b(?:git\s+commit|commit\s+(?:this|these|the|all|changes?|files?|code|it|now|and|to|with)|(?:please|plz|help(?:\s+me)?|ready\s+to|go\s+ahead\s+and|let'?s|now|then|and)\s+commit|create\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|open\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|submit\s+(?:a\s+)?(?:pr|pull\s+request|merge\s+request)|merge\s+(?:the\s+|this\s+)?(?:pr|pull\s+request|merge\s+request)|gh\s+pr\s+(?:create|merge|submit|ready)|pull\s+request|merge\s+request)\b/i;
  const bareEnRe = /^(?:(?:please|plz|帮我|请|现在|直接|顺便|先|再|去)\s*)*(?:git\s+)?(?:commit|pr)\b/i;
  const zhRe = /(?:提交代码|代码提交|提交改动|提交更改|提交修改|提交变更|提交(?:一下)?(?:代码|改动|更改|修改|变更|commit|pr)|帮我提交(?:代码|改动|更改|修改|变更|commit|pr|到)|做个提交|顺便提交(?:代码|改动|更改|修改|一下)?|提交到(?:远端|仓库|github|gitlab|main|master|origin|分支)|提交并推送|推送并提交|commit\s*并|并\s*commit|提个?\s*pr|提一个\s*pr|开个?\s*pr|发个?\s*pr|创建\s*pr|合并\s*pr|提交\s*pr|提审\s*pr|合入\s*pr|提\s*pull\s*request)/i;
  const clauses = scrubbed.split(/[，,。.;；!！?\n]+|\s*(?:但是?|不过|却|而要|而是|然后|再)\s*/).map((s) => s.trim()).filter(Boolean);
  for (const clause of (clauses.length ? clauses : [scrubbed])) {
    if (negationRe.test(clause)) continue;
    const hasExplicitAction = actionEnRe.test(clause) || bareEnRe.test(clause) || zhRe.test(clause);
    if (!hasExplicitAction) {
      if (/(?:commit\s*(?:一下|上去|掉|吧)|(?:打个|做个|来个|执行|跑一下|帮忙|帮我|请|要)\s*commit)/i.test(clause)) {
        if (!readonlyRe.test(clause)) return true;
      }
      continue;
    }
    if (readonlyRe.test(clause) && !/(?:create|open|merge|submit|push|创建|发起|合并|推送|提个|开个|提交代码|提交改动|git\s+commit)/i.test(clause)) {
      continue;
    }
    return true;
  }
  return false;
}

function canUseCouncilButton(s) {
  return Boolean(s && s.kind !== 'shell' && !s.team?.isReviewer && (s.team?.isSupervisor || s.projectId));
}

function syncCouncilButton(s) {
  const cBtn = $('councilSendBtn');
  if (!cBtn) return;
  const canCouncil = canUseCouncilButton(s);
  cBtn.style.display = canCouncil ? '' : 'none';
  if (!canCouncil) {
    cBtn.classList.remove('armed', 'auto-pr');
    return;
  }
  const isLead = Boolean(s.team?.isSupervisor);
  const projId = s.team?.projectId || s.projectId || '';
  const team = projId ? ((state.teams || {})[projId] || null) : null;
  const mode = team?.autoCouncilMode || 'commit_pr';
  const hasOpenCouncil = (typeof team?.openCouncilCount === 'number' || typeof team?.escalatedCouncilCount === 'number')
    ? ((team.openCouncilCount || 0) + (team.escalatedCouncilCount || 0)) > 0
    : (team?.councils || []).some((c) => c.status === 'open' || c.status === 'escalated');
  const draftTxt = ($('input')?.value || '').trim();
  const suppressed = /\[no-council\]|#quick\b/i.test(draftTxt) || draftTxt.startsWith('/');
  const armed = !suppressed && state.councilArmedKeys.has(s.key);
  const byTag = !armed && !suppressed && /\[council\]/i.test(draftTxt);
  const autoPr = isLead && !armed && !byTag && !suppressed && !hasOpenCouncil && mode !== 'off' && looksLikeCommitOrPr(draftTxt);
  const autoAll = isLead && !armed && !byTag && !autoPr && !suppressed && !hasOpenCouncil && mode === 'all' && draftTxt.length >= 6;
  const isMob = window.innerWidth <= 920;
  cBtn.classList.toggle('armed', armed || byTag);
  cBtn.classList.toggle('auto-pr', autoPr || autoAll);
  cBtn.setAttribute('aria-pressed', armed ? 'true' : 'false');
  cBtn.textContent = armed
    ? (isMob ? '◎ ON' : '◎ COUNCIL ON')
    : (byTag
      ? (isMob ? '◎ TAG' : '◎ TAG·ON')
      : (autoPr
        ? (isMob ? '◎ PR' : '◎ AUTO·PR')
        : (autoAll ? (isMob ? '◎ AUTO' : '◎ AUTO') : (isMob ? '◎' : '◎ COUNCIL'))));
  cBtn.title = armed
    ? '已开启本次独立评审（发送后拉起 Reviewer 审查，再次点击取消）'
    : (!isLead
      ? '点击为本次消息开启独立评审（Gemini Carbon + Codex Astra）；仅手动触发，不自动拦截'
      : (hasOpenCouncil
        ? '当前项目已有进行中的商议（可先完成或批准现有商议）'
        : (autoPr
          ? '检测到涉及 Commit/PR，本次发送将自动触发双 Leader 商议（加 [no-council] 可跳过）'
          : (mode === 'off'
            ? '当前项目自动商议已关闭；点击可手动为本次消息开启双 Leader 商议'
            : (mode === 'all'
              ? '当前项目已设为全自动双 Leader 商议模式（加 [no-council] 可跳过）'
              : '点击开启本次双 Leader 商议（实现评审 + 验收评审）；不按为正常发送，涉及 commit/PR 自动触发')))));
}

function syncStopButton(s) {
  const q = getEffectiveQueue(s);
  const hasInjected = Boolean(s && s.kind !== 'shell' && q.some((x) => x.state === 'injected'));
  const stoppedHere = s ? (Boolean(s.stoppedAt) || state.stoppedKeys.has(s.key)) : false;
  const active = Boolean(s && !stoppedHere && (s.status === 'working' || hasInjected));
  const btn = $('stopBtn');
  btn.disabled = !active;
  btn.classList.toggle('active-run', active);
  btn.textContent = '■ STOP';

  // Sync composer send button, council button & placeholder with queue/council state
  syncCouncilButton(s);
  const sendBtn = $('sendBtn');
  const inp = $('input');
  if (s && sendBtn && inp) {
    const willQueue = s.status === 'working' || s.status === 'blocked' || q.some((x) => x.state === 'queued');
    const isMob = window.innerWidth <= 920;
    const nextLbl = willQueue ? (isMob ? 'QUEUE' : 'QUEUE +') : (isMob ? 'SEND' : 'TRANSMIT');
    if (sendBtn.textContent !== nextLbl) sendBtn.textContent = nextLbl;
    sendBtn.classList.toggle('cyan', willQueue);
    sendBtn.classList.toggle('solid', !willQueue);
    const nextPh = state.councilArmedKeys.has(s.key) && canUseCouncilButton(s)
      ? (isMob ? '◎ 双 Leader 商议已开启，输入命题后发送…' : '◎ 双 Leader 商议模式已激活 — 发送后将自动执行「实现方案评审 + 最终验收评审」')
      : (willQueue
        ? (isMob ? '运行中，点 QUEUE 加入候选队列…' : '当前运行中，点击 QUEUE + 自动排入上方候选队列（支持插队 / 调序 / 撤回重编）')
        : (isMob ? '输入指令后点 SEND 发送…' : '输入指令后点击右侧 TRANSMIT 发送（Enter 换行，空输入按 Esc 停止）'));
    if (inp.placeholder !== nextPh) inp.placeholder = nextPh;
  }
  return active;
}

async function queueAction(sessionKey, payload, { restoreToInput = false } = {}) {
  if (!sessionKey) return;
  try {
    const res = await api(`/api/session/${encodeURIComponent(sessionKey)}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const target = state.sessions.find((x) => x.key === sessionKey);
    if (payload.action === 'resume' || payload.action === 'flush') {
      state.stoppedKeys.delete(sessionKey);
      if (target) target.stoppedAt = 0;
    }
    if (target && Array.isArray(res.pendingQueue)) {
      target.pendingQueue = res.pendingQueue;
      target.queuePaused = Boolean(res.queuePaused);
    }
    if (restoreToInput && res.removed?.text) {
      if (state.selectedKey === sessionKey) {
        const inp = $('input');
        inp.value = inp.value.trim() ? `${inp.value.trim()}\n${res.removed.text}` : res.removed.text;
        saveSessionDraft(sessionKey);
        resizeComposerInput(inp);
        inp.focus();
      } else {
        const prev = (state.drafts.get(sessionKey) || '').trim();
        state.drafts.set(sessionKey, prev ? `${prev}\n${res.removed.text}` : res.removed.text);
      }
    }
    renderSessions();
    const cur = selectedSession();
    renderQueueTray(cur);
    syncStopButton(cur);
    if (cur && cur.key === sessionKey && state.tab === 'chat') {
      const c = getSessionCache(cur.key);
      if (c.turns) paintChat(cur, c.turns, c.dialog, { forceScroll: payload.action === 'flush' || payload.action === 'resume' });
    }
  } catch (err) {
    alert(err.message);
  }
}

function renderQueueTray(s) {
  const tray = $('queueTray');
  if (!tray) return;
  // Only show the Candidate Queue tray when there are actually queued items waiting to enter the session.
  // Messages sent immediately to an idle session (state === 'injected') render directly up in the chat stream!
  const queuedItems = getEffectiveQueue(s).filter((x) => x.state === 'queued');
  if (!s || !queuedItems.length) {
    tray.style.display = 'none';
    return;
  }
  tray.style.display = 'flex';
  const paused = Boolean(s.queuePaused);
  tray.classList.toggle('paused', paused);
  tray.classList.toggle('collapsed', state.queueCollapsed);
  const togTxt = state.queueCollapsed ? '+' : '−';
  if ($('queueToggleBtn').textContent !== togTxt) $('queueToggleBtn').textContent = togTxt;

  const titleTxt = paused
    ? `CANDIDATE QUEUE // ${queuedItems.length} (PAUSED)`
    : `CANDIDATE QUEUE // ${queuedItems.length} QUEUED`;
  if ($('queueTitle').textContent !== titleTxt) $('queueTitle').textContent = titleTxt;

  const hasFailed = queuedItems.some((x) => Boolean(x.failedNote));
  const hintTxt = hasFailed
    ? '部分消息未能确认送达终端，已自动保留在队列中 · 可点 INJECT ↗ 重发或 ✎ 撤回编辑'
    : (paused
      ? '因手动 STOP 已暂停自动派发 · 点击 RESUME 恢复或逐条撤回/编辑'
      : '尚未进入会话的候选消息按序排队 · 当前回合结束后自动依序送入对话流');
  if ($('queueHint').textContent !== hintTxt) $('queueHint').textContent = hintTxt;

  $('queueResumeBtn').style.display = paused ? '' : 'none';
  $('queueFlushBtn').style.display = (!paused && queuedItems.length && s.status !== 'blocked') ? '' : 'none';
  $('queueClearBtn').style.display = queuedItems.length > 1 ? '' : 'none';

  const listEl = $('queueList');
  const existing = new Map();
  listEl.querySelectorAll(':scope > .queue-item').forEach((el) => existing.set(el.dataset.qid, el));
  const keepIds = new Set(queuedItems.map((x) => x.id));
  for (const [id, el] of existing) if (!keepIds.has(id)) el.remove();

  const firstQueuedId = queuedItems[0]?.id || '';
  const lastQueuedId = queuedItems.at(-1)?.id || '';

  queuedItems.forEach((item, idx) => {
    let row = existing.get(item.id);
    if (!row) {
      row = document.createElement('div');
      row.dataset.qid = item.id;
      row.innerHTML = '<div class="q-left"><span class="q-rank"></span><span class="q-chip"></span><span class="q-text"></span><span class="q-age"></span></div><div class="q-actions"></div>';
      listEl.appendChild(row);
    } else if (listEl.children[idx] !== row) {
      listEl.insertBefore(row, listEl.children[idx] || null);
    }
    const rowCls = 'queue-item';
    if (row.className !== rowCls) row.className = rowCls;

    const rankEl = row.querySelector('.q-rank');
    const rankTxt = `#${pad2(idx + 1)}`;
    if (rankEl.textContent !== rankTxt) rankEl.textContent = rankTxt;

    const chipEl = row.querySelector('.q-chip');
    const isCouncilQueued = Boolean(item.council || (s?.team?.isSupervisor && looksLikeCommitOrPr(item.text)));
    const chipCls = `q-chip ${(paused || item.failedNote) ? 'paused' : (isCouncilQueued ? 'st-council' : '')}`.trim();
    const chipTxt = item.failedNote
      ? 'RETRY · 未确认送达'
      : (paused
        ? 'PAUSED · 已暂停'
        : (isCouncilQueued ? '◎ COUNCIL · 排队待发' : 'QUEUED · 排队待发'));
    if (chipEl.className !== chipCls) chipEl.className = chipCls;
    if (chipEl.textContent !== chipTxt) chipEl.textContent = chipTxt;
    if (item.failedNote) chipEl.title = item.failedNote;
    else chipEl.removeAttribute('title');

    const textEl = row.querySelector('.q-text');
    const oneLineTxt = item.text.replace(/\s+/g, ' ');
    if (textEl.textContent !== oneLineTxt) {
      textEl.textContent = oneLineTxt;
      textEl.title = item.text;
    }

    const ageEl = row.querySelector('.q-age');
    const ageTxt = fmtSec((Date.now() - (item.createdAt || Date.now())) / 1000);
    if (ageEl.textContent !== ageTxt) ageEl.textContent = ageTxt;

    const actEl = row.querySelector('.q-actions');
    const isOptimistic = String(item.id).startsWith('opt-');
    const canMoveUp = !isOptimistic && item.id !== firstQueuedId && queuedItems.length > 1;
    const canMoveDown = !isOptimistic && item.id !== lastQueuedId && queuedItems.length > 1;
    const actSig = `${s.key}|${isOptimistic}|${canMoveUp}|${canMoveDown}|${s.status === 'blocked'}`;
    if (actEl.dataset.sig !== actSig) {
      actEl.dataset.sig = actSig;
      if (isOptimistic) {
        actEl.innerHTML = '<span class="q-age">SYNC…</span>';
      } else {
        const injectBtn = s.status !== 'blocked'
          ? '<button type="button" class="btn xs cyan" data-qact="flush" title="立即注入终端会话（不等当前回合结束）">INJECT ↗</button>'
          : '';
        const upBtn = canMoveUp ? '<button type="button" class="btn xs ghost" data-qact="up" title="上移顺位">↑</button>' : '';
        const dnBtn = canMoveDown ? '<button type="button" class="btn xs ghost" data-qact="down" title="下移顺位">↓</button>' : '';
        actEl.innerHTML = `${injectBtn}${upBtn}${dnBtn}<button type="button" class="btn xs ghost" data-qact="edit" title="撤回至输入框重新编辑">✎</button><button type="button" class="btn xs danger" data-qact="remove" title="取消并移除该候选消息">✕</button>`;
      }
      actEl.querySelectorAll('[data-qact]').forEach((b) => {
        b.onclick = () => {
          const act = b.dataset.qact;
          if (act === 'flush') queueAction(s.key, { action: 'flush', id: item.id });
          else if (act === 'up' || act === 'down') queueAction(s.key, { action: 'move', id: item.id, dir: act });
          else if (act === 'edit') queueAction(s.key, { action: 'remove', id: item.id }, { restoreToInput: true });
          else if (act === 'remove') queueAction(s.key, { action: 'remove', id: item.id });
        };
      });
    }
  });
}
$('queueToggleBtn').onclick = () => { state.queueCollapsed = !state.queueCollapsed; renderQueueTray(selectedSession()); };
$('queueResumeBtn').onclick = () => { const s = selectedSession(); if (s) queueAction(s.key, { action: 'resume' }); };
$('queueFlushBtn').onclick = () => { const s = selectedSession(); if (s) queueAction(s.key, { action: 'flush' }); };
$('queueClearBtn').onclick = () => { const s = selectedSession(); if (s) queueAction(s.key, { action: 'clear' }); };

function latestTurnMarker(turns) {
  const list = Array.isArray(turns) ? turns : [];
  const last = list.length ? list[list.length - 1] : null;
  return {
    len: list.length,
    anchor: last ? String(last.eventId || last.startedAt || last.ts || last.byteOffset || '') : '',
  };
}

function paintChat(s, turns, dialog, { forceScroll = false } = {}) {
  const panel = $('panel');
  $('hlBar').style.display = 'flex';
  state.lastTurnCount.set(s.key, turns.length);
  const stoppedMeta = state.stoppedKeys.get(s.key);
  if (stoppedMeta !== undefined) {
    const prevLen = typeof stoppedMeta === 'number' ? stoppedMeta : stoppedMeta.len;
    const prevAnchor = typeof stoppedMeta === 'number' ? '' : (stoppedMeta.anchor || '');
    const curMarker = latestTurnMarker(turns);
    const advancedByAnchor = Boolean(curMarker.anchor && curMarker.anchor !== prevAnchor);
    if (turns.length > prevLen || advancedByAnchor) state.stoppedKeys.delete(s.key);
  }
  const enteringItems = getEffectiveQueue(s).filter((x) => x.state === 'injected');
  const pend = enteringItems.length ? enteringItems : null;
  if (state.stopNotice && Date.now() - state.stopNotice.at > 4000) state.stopNotice = null;
  const stopNote = state.stopNotice && state.stopNotice.key === s.key ? state.stopNotice : null;
  const isTurnActive = syncStopButton(s);
  renderQueueTray(s);

  const viewId = `chat:${s.key}`;
  const switched = panel.dataset.view !== viewId;
  const wasAtBottom = switched || chatScroll.sticky || (panel.scrollHeight - panel.scrollTop - panel.clientHeight) < 90;

  if (switched) {
    panel.dataset.view = viewId;
    panel.innerHTML = '<div id="chatTrimBanner" style="display:none"></div><div id="chatTurns" style="display:flex;flex-direction:column;gap:16px"></div><div id="chatTail" style="display:flex;flex-direction:column;gap:10px"></div><div id="chatDialog"></div>';
    chatScroll.sticky = true;
    observeChatTurnsResize();
  }
  const trimEl = $('chatTrimBanner');
  if (trimEl) {
    const sc = getSessionCache(s.key);
    const omitted = Number(sc.omittedTurns || 0);
    const trunc = Boolean(sc.truncatedByBytes);
    if (turns.length && (omitted > 0 || trunc)) {
      const msg = trunc
        ? `ARCHIVE WINDOW // 已仅加载最近 ${turns.length} 轮（更早历史超过 12MB 窗口已省略，完整记录保留在磁盘）`
        : `ARCHIVE WINDOW // 已省略更早的 ${omitted} 轮历史 · 当前展示最近 ${turns.length} 轮`;
      if (trimEl.textContent !== msg) trimEl.textContent = msg;
      trimEl.style.cssText = 'display:block;margin-bottom:10px;padding:6px 10px;border:1px dashed var(--line-strong);background:var(--bg-rail);font-family:var(--mono);font-size:10.5px;color:var(--muted);letter-spacing:0.06em;';
    } else {
      trimEl.style.display = 'none';
    }
  }
  state.lastTab = 'chat';
  state.lastChatKey = s.key;

  // 1) Incremental per-turn DOM diffing (finished turns never re-mount or blink!)
  const turnsWrap = $('chatTurns');
  if (!turns.length && !pend) {
    const emptySig = `empty:${s.kind}`;
    if (turnsWrap.dataset.sig !== emptySig) {
      turnsWrap.dataset.sig = emptySig;
      turnsWrap.innerHTML = `<div class="empty"><strong>${s.kind === 'shell' ? 'SHELL UNIT' : 'NO RECORDS'}</strong>${s.kind === 'shell' ? 'SHELL 会话无对话记录，请切换至 TTY 终端查看实时输出' : 'SEND A DIRECTIVE BELOW TO BEGIN'}</div>`;
    }
  } else {
    if (turnsWrap.dataset.sig?.startsWith('empty:')) {
      turnsWrap.dataset.sig = '';
      turnsWrap.innerHTML = '';
    }
    const omittedTurns = Number(getSessionCache(s.key)?.omittedTurns || 0);
    while (turnsWrap.children.length > turns.length) turnsWrap.lastElementChild.remove();
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      const isLast = i === turns.length - 1;
      const tSig = JSON.stringify([
        omittedTurns + i,
        t.prompt || '',
        t.thoughts || [],
        (t.tools || []).map((tl) => [tl?.name || '', tl?.summary || '']),
        t.texts || [],
        Boolean(t.done),
        isLast ? (isTurnActive ? 2 : 1) : 0,
        isLast && Boolean(pend),
        isLast && Boolean(stopNote),
        s.model || '',
        Boolean(s.team?.isReviewer),
      ]);
      let block = turnsWrap.children[i];
      if (!block) {
        block = document.createElement('div');
        block.className = 'turn-block';
        turnsWrap.appendChild(block);
      }
      if (block.dataset.sig !== tSig) {
        block.dataset.sig = tSig;
        block.innerHTML = buildTurnHtml(s, t, i, isLast, isTurnActive, pend, stopNote, omittedTurns);
        // Apply cached DeepSeek highlights & TL;DR synchronously BEFORE paint so zero layout jump!
        block.querySelectorAll('.msg-bot-wrap[data-raw]').forEach((w) => {
          const cached = (state.hl.on || state.hl.tldr) ? hlCacheGet(w.dataset.raw || '') : null;
          if (cached) paintHighlightOnto(w, cached);
        });
        block.querySelectorAll('.thought-box').forEach((tb) => {
          const cached = cotCacheGet(thoughtRawOf(tb));
          if (cached) {
            paintThoughtSummaryOnto(tb, cached, { live: false });
            return;
          }
          const turnId = tb.dataset.cotTurn || '';
          const liveRec = turnId ? cotLiveState.get(turnId) : null;
          if (liveRec?.data) {
            const isLive = tb.dataset.cotActive === '1';
            paintThoughtSummaryOnto(tb, liveRec.data, { live: isLive, updating: isLive && Boolean(liveRec.inFlight), final: false });
          } else if (liveRec?.inFlight && tb.dataset.cotActive === '1') {
            tb.classList.add('is-cot-live');
            setThoughtBtnState(tb, 'live-updating');
          }
        });
        wireTurnButtons(block);
        const krSc = getSessionCache(s.key);
        window.FMUX_KR?.attachTurnBookmarkButtons?.(block, s, t, {
          transcriptPath: krSc?.transcriptPath || '',
          truncatedByBytes: Boolean(krSc?.truncatedByBytes),
        });
      }
    }
  }

  // 3) Tail notices (direct-sent messages entering session + stop notice)
  const tailWrap = $('chatTail');
  const tailSig = JSON.stringify([enteringItems.map((x) => [x.id, x.text, Boolean(x.council)]), stopNote?.at || 0, Boolean(s.team?.isReviewer)]);
  if (tailWrap.dataset.sig !== tailSig) {
    tailWrap.dataset.sig = tailSig;
    const tailParts = [];
    const isReviewer = Boolean(s?.team?.isReviewer);
    for (const item of enteringItems) {
      const canDismiss = !String(item.id || '').startsWith('opt-');
      const dismissBtn = canDismiss
        ? `<button type="button" class="btn xs ghost" data-qdismiss="${esc(item.id)}" style="margin-left:auto" title="手动关闭此发送提示">✕</button>`
        : '';
      const info = classifyChatPrompt(item.text, { isReviewer });
      if (info.foldWholeTurn) {
        tailParts.push(`<div class="sys-tail-pill tone-${esc(info.tone || 'sys')}"><span class="stf-dot" aria-hidden="true"></span><span class="stf-badge">${esc(info.badge)}</span><span class="stf-sum">${esc(info.summary)}</span>${dismissBtn}</div>`);
      } else if (info.foldPromptOnly) {
        tailParts.push(`<div class="sys-tail-pill tone-${esc(info.tone || 'violet')}"><span class="stf-dot" aria-hidden="true"></span><span class="stf-badge">${esc(info.badge)}</span><span class="stf-sum">${esc(info.summary)}</span>${dismissBtn}</div>`);
      } else if (info.kind === 'team_task') {
        tailParts.push(`<div class="turn-block"><div class="msg-user-label is-dispatch">${esc(info.badge)}</div><div class="msg-user is-dispatch">${esc(info.cleanPrompt)}</div><div class="pending-ack"><span>⏳ 已送入会话（${esc(s.name)}），等待模型响应…</span>${dismissBtn}</div></div>`);
      } else {
        const extraTags = [...(info.tags || [])];
        if (item.council && !extraTags.some((tg) => tg.cls === 'st-council')) {
          extraTags.unshift({ cls: 'st-council', text: '◎ COUNCIL' });
        }
        const tagHtml = extraTags.map((tg) => `<span class="u-chip ${esc(tg.cls)}">${esc(tg.text)}</span>`).join('');
        tailParts.push(`<div class="turn-block"><div class="msg-user-label">OPERATOR // SENT TO SESSION${tagHtml ? ` ${tagHtml}` : ''}</div><div class="msg-user">${esc(info.cleanPrompt)}</div><div class="pending-ack"><span>⏳ 已送入会话（${esc(s.name)}），等待模型响应…</span>${dismissBtn}</div></div>`);
      }
    }
    if (stopNote) {
      tailParts.push(`<div class="stop-ack">■ 已向 ${esc(s.name)} 发送中断指令（${esc(stopNote.keyHint)}）</div>`);
    }
    tailWrap.innerHTML = tailParts.join('');
    tailWrap.querySelectorAll('[data-qdismiss]').forEach((b) => {
      b.onclick = () => queueAction(s.key, { action: 'remove', id: b.dataset.qdismiss });
    });
    wireTurnButtons(tailWrap);
  }

  // 3) Interactive ask_question / confirmation card at the bottom of the chat stream
  const activeDialog = dialog || s.dialog || null;
  const dialogAppeared = renderAskDialog($('chatDialog'), s, activeDialog);

  applyAllHighlights();
  applyAllThoughtSummaries();
  renderCornerBg(s);
  if (switched) {
    window.PRTSVoice?.seedSpokenTurns(s.key, turns);
  } else {
    const lastTurn = turns.at(-1);
    const lastSilent = lastTurn
      ? resolveTurnFold(classifyChatPrompt(lastTurn.prompt, { isReviewer: Boolean(s?.team?.isReviewer) }), lastTurn).foldWholeTurn
      : false;
    if (lastSilent) window.PRTSVoice?.seedSpokenTurns(s.key, turns);
    else window.PRTSVoice?.maybeAutoSpeak(s.key, turns);
  }
  if (forceScroll || switched || wasAtBottom || dialogAppeared) {
    chatScroll.sticky = true;
    panel.scrollTop = panel.scrollHeight;
    chatScroll.lastTop = panel.scrollTop;
  }
  syncScrollBottomBtn();
}

function paintTasks(s, data) {
  const panel = $('panel');
  $('hlBar').style.display = 'none';
  $('cornerBg').style.display = 'none';
  state.lastTab = 'tasks';
  const runningTasks = (data.tasks || [])
    .filter((t) => t.status === 'running')
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (!runningTasks.length) {
    state.selectedTaskId = null;
    const emptyView = `tasks:${s.key}:empty`;
    if (panel.dataset.view !== emptyView) {
      panel.dataset.view = emptyView;
      panel.innerHTML = '<div class="empty"><strong>NO RUNNING ASYNC OPERATIONS</strong>当前无运行中的后台任务</div>';
    }
    return;
  }
  const activeId = runningTasks.some((t) => t.id === data.selectedTaskId) ? data.selectedTaskId : runningTasks[0].id;
  state.selectedTaskId = activeId;
  const viewId = `tasks:${s.key}:${runningTasks.map((t) => t.id).join(',')}`;
  if (panel.dataset.view !== viewId) {
    panel.dataset.view = viewId;
    const tiles = runningTasks.map((t, idx) => `<div class="op-card clickable running" data-tid="${esc(t.id)}">
        <div class="op-top"><span class="op-code">OP-${pad2(idx + 1)} // ${esc(t.shortId)}</span><span class="u-chip st-background">running</span></div>
        <div class="op-desc">${esc(t.description)}</div>
        <div class="op-foot"><span class="op-kind"></span><span class="op-dur"></span></div>
      </div>`).join('');
    const logBox = `<div class="console-frame"><div class="console-bar"><span id="taskLogTitle"></span><button id="refreshTasks" class="btn xs ghost">SYNC</button></div><pre class="terminal-box"></pre></div>`;
    panel.innerHTML = `<div class="ops-grid">${tiles}</div>${logBox}`;
    panel.querySelectorAll('.op-card').forEach((el) => { el.onclick = () => { state.selectedTaskId = el.dataset.tid; renderWorkspace(); }; });
    const rt = $('refreshTasks');
    if (rt) rt.onclick = () => renderWorkspace();
  }
  runningTasks.forEach((t) => {
    const card = panel.querySelector(`.op-card[data-tid="${CSS.escape(t.id)}"]`);
    if (!card) return;
    card.classList.toggle('selected', t.id === activeId);
    const kindTxt = `${t.kind.toUpperCase()}${t.summary ? ` · ${t.summary}` : ''}`;
    const durTxt = `ELAPSED ${fmtSec((Date.now() - t.startedAt) / 1000)}`;
    const kEl = card.querySelector('.op-kind');
    const dEl = card.querySelector('.op-dur');
    if (kEl && kEl.textContent !== kindTxt) kEl.textContent = kindTxt;
    if (dEl && dEl.textContent !== durTxt) dEl.textContent = durTxt;
  });
  const titleEl = $('taskLogTitle');
  const titleTxt = `LIVE STREAM // ${activeId}`;
  if (titleEl && titleEl.textContent !== titleTxt) titleEl.textContent = titleTxt;
  const term = panel.querySelector('.terminal-box');
  const nextLog = data.log || '(awaiting log output...)';
  if (term && term.textContent !== nextLog) {
    const atBottom = !term.textContent || (term.scrollHeight - term.scrollTop - term.clientHeight) < 40;
    term.textContent = nextLog;
    if (atBottom) term.scrollTop = term.scrollHeight;
  }
}

function paintTerm(s, data, { forceScroll = false } = {}) {
  const panel = $('panel');
  $('hlBar').style.display = 'none';
  $('cornerBg').style.display = 'none';
  state.lastTab = 'term';
  const viewId = `term:${s.key}`;
  let created = false;
  if (panel.dataset.view !== viewId) {
    panel.dataset.view = viewId;
    created = true;
    const keys = ['enter', 'esc', 'up', 'down', 'tab', 'c-c', '1', '2', '3', 'y', 'n'];
    panel.innerHTML = `
      <div class="console-frame">
        <div class="console-bar"><span>TTY CAPTURE // ${esc(s.name)} (${esc(s.key)})</span><button id="refreshTerm" class="btn xs ghost">SYNC</button></div>
        <pre class="terminal-box"></pre>
        <div class="keybar">${keys.map((k) => `<button class="btn ghost" data-k="${k}">${k.toUpperCase()}</button>`).join('')}</div>
      </div>`;
    panel.querySelectorAll('[data-k]').forEach((b) => { b.onclick = () => sendKeys([b.dataset.k]); });
    $('refreshTerm').onclick = () => renderWorkspace();
  }
  const term = panel.querySelector('.terminal-box');
  const nextScreen = data.screen || '(empty screen)';
  if (term && term.textContent !== nextScreen) {
    const atBottom = created || forceScroll || (term.scrollHeight - term.scrollTop - term.clientHeight) < 40;
    term.textContent = nextScreen;
    if (atBottom) term.scrollTop = term.scrollHeight;
  }
}

let wsRenderSeq = 0;

async function ensureModelCatalog(force = false) {
  if (state.modelCatalog && !force) return state.modelCatalog;
  try {
    state.modelCatalog = await api(`/api/models${force ? '?refresh=1' : ''}`);
  } catch {
    state.modelCatalog = { agy: [], presets: {}, efforts: ['low', 'medium', 'high', 'xhigh'] };
  }
  return state.modelCatalog;
}

function groupAgyFamilies(list = []) {
  const map = new Map();
  for (const item of list) {
    let g = map.get(item.family);
    if (!g) { g = { family: item.family, variants: new Map(), rawId: item.id }; map.set(item.family, g); }
    if (item.effort) g.variants.set(item.effort, item.id);
    else g.rawId = item.id;
  }
  return [...map.values()];
}

function resolveCurrentAgyFamily(s) {
  const agyList = state.modelCatalog?.agy || [];
  if (!agyList.length || !s) return null;
  const raw = String(s.model || '').toLowerCase();
  const fam = String(s.modelFamily || '').toLowerCase();
  const exact = agyList.find((m) => m.id.toLowerCase() === raw || m.label.toLowerCase() === raw);
  if (exact) return groupAgyFamilies(agyList).find((g) => g.family === exact.family) || null;
  if (fam) {
    const byFam = groupAgyFamilies(agyList).find((g) => g.family.toLowerCase() === fam);
    if (byFam) return byFam;
  }
  const stripped = raw.replace(/\s*·\s*(low|medium|high|xhigh|max)\s*$/i, '').trim();
  if (stripped) {
    return groupAgyFamilies(agyList).find((g) => g.family.toLowerCase() === stripped) || null;
  }
  return null;
}

function resolveCurrentCodexModel(s) {
  const codexList = state.modelCatalog?.codex || [];
  if (!codexList.length || !s) return null;
  const fam = String(s.modelFamily || '').trim().toLowerCase();
  const raw = String(s.model || '').replace(/\s*·\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '').trim().toLowerCase();
  const target = fam || raw;
  if (!target) return null;
  return codexList.find((m) => String(m.slug || '').toLowerCase() === target || String(m.displayName || '').toLowerCase() === target) || null;
}

function renderModelBar(s) {
  const bar = $('modelBar');
  if (!s || s.kind === 'shell') {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  const busy = s.status === 'working' || state.switchingModel;
  bar.classList.toggle('busy', busy);
  $('modelPickBtn').disabled = busy;

  const agyFam = s.kind === 'agy' ? resolveCurrentAgyFamily(s) : null;
  const codexModel = s.kind === 'codex' ? resolveCurrentCodexModel(s) : null;
  const inferredEff = (String(s.model || '').match(/(?:·\s*|-|\()(minimal|low|medium|high|xhigh|max|ultra|persistent)\)?\s*$/i)?.[1] || '').toLowerCase();
  const curEffort = String(s.effort || inferredEff).toLowerCase();
  const displayModel = agyFam?.family || codexModel?.slug || s.modelFamily || (s.model ? s.model.replace(/\s*·\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '') : '') || `${(KIND_LABEL[s.kind] || s.kind).toUpperCase()} MODEL`;
  if ($('modelPickText').textContent !== displayModel) $('modelPickText').textContent = displayModel;

  const supportsEffort = s.kind === 'agy' || s.kind === 'dsh' || s.kind === 'claude' || s.kind === 'codex';
  $('effortWrap').style.display = supportsEffort ? 'inline-flex' : 'none';
  if (supportsEffort) {
    $('effortGroup').querySelectorAll('.eff-btn').forEach((btn) => {
      const eff = btn.dataset.eff;
      const allowed = agyFam
        ? agyFam.variants.has(eff)
        : (codexModel && Array.isArray(codexModel.efforts) && codexModel.efforts.length
          ? codexModel.efforts.includes(eff)
          : true);
      btn.disabled = busy || !allowed;
      btn.classList.toggle('active', curEffort === eff);
    });
  }

  if (state.modelFlash && Date.now() - state.modelFlashAt > 3500) state.modelFlash = '';
  $('modelSwitchMsg').textContent = state.switchingModel ? 'SWITCHING…' : state.modelFlash;
}

async function applyModelSwitch({ model = '', effort = '', label = '' } = {}) {
  const s = selectedSession();
  if (!s || state.switchingModel) return;
  if (s.status === 'working') {
    alert('当前会话正在思考/生成中，请先等待结束或点击 STOP 后再切换模型与思考强度。');
    return;
  }
  state.switchingModel = true;
  renderModelBar(s);
  try {
    const res = await api(`/api/session/${encodeURIComponent(s.key)}/model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, effort }),
    });
    if (res.model) s.model = res.model;
    if (res.modelFamily !== undefined) s.modelFamily = res.modelFamily;
    if (res.effort !== undefined) s.effort = res.effort;
    state.modelFlash = `✓ ${label || res.model || effort.toUpperCase()}`;
    state.modelFlashAt = Date.now();
    setTimeout(() => renderModelBar(selectedSession()), 3600);
  } catch (err) {
    alert(err.message);
  } finally {
    state.switchingModel = false;
    renderSessions();
    renderModelBar(selectedSession());
  }
}

async function openModelDialog(forceRefresh = false) {
  const s = selectedSession();
  if (!s || s.kind === 'shell') return;
  $('modelDialogTitle').textContent = `切换模型与思考强度 // ${s.name}`;
  const listEl = $('modelList');
  listEl.innerHTML = '<div class="empty" style="padding:18px">LOADING MODELS…</div>';
  if (!$('modelDialog').open) $('modelDialog').showModal();
  const cat = await ensureModelCatalog(forceRefresh);
  const inferredEff = (String(s.model || '').match(/(?:·\s*|-|\()(minimal|low|medium|high|xhigh|max|ultra|persistent)\)?\s*$/i)?.[1] || '').toLowerCase();
  const curEffort = String(s.effort || inferredEff).toLowerCase();
  const EFF_LABEL = { minimal: 'MIN', low: 'LOW', medium: 'MED', high: 'HIGH', xhigh: 'XHIGH', max: 'MAX', ultra: 'ULTRA', persistent: 'PERSIST' };

  if (s.kind === 'agy') {
    const curFam = resolveCurrentAgyFamily(s)?.family || '';
    const groups = groupAgyFamilies(cat.agy || []);
    listEl.innerHTML = groups.map((g) => {
      const isCur = g.family === curFam || String(s.model || '').toLowerCase() === g.rawId.toLowerCase();
      let btns = '';
      if (g.variants.size) {
        const effOrder = Array.isArray(cat.efforts) && cat.efforts.length ? cat.efforts : ['low', 'medium', 'high', 'xhigh', 'max'];
        btns = effOrder.filter((e) => g.variants.has(e)).map((e) => {
          const vid = g.variants.get(e);
          const act = isCur && curEffort === e;
          return `<button type="button" class="btn xs ${act ? 'cyan' : 'ghost'}" data-mid="${esc(vid)}" data-mlbl="${esc(`${g.family} · ${e}`)}">${EFF_LABEL[e] || e.toUpperCase()}</button>`;
        }).join('');
      } else {
        btns = `<button type="button" class="btn xs ${isCur ? 'cyan' : 'ghost'}" data-mid="${esc(g.rawId)}" data-mlbl="${esc(g.family)}">${isCur ? 'ACTIVE' : 'SELECT'}</button>`;
      }
      return `<div class="model-row${isCur ? ' current' : ''}"><span class="model-fam">${esc(g.family)}</span><div class="model-variants">${btns}</div></div>`;
    }).join('');
  } else if (s.kind === 'codex') {
    const codexModels = Array.isArray(cat.codex) && cat.codex.length
      ? cat.codex
      : (cat.presets?.codex || []).map((slug) => ({ slug, displayName: slug, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }));
    const curSlug = String(s.modelFamily || s.model || '').replace(/\s*·\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)\s*$/i, '').trim().toLowerCase();
    listEl.innerHTML = codexModels.length
      ? codexModels.map((m) => {
          const slug = String(m.slug || '').trim();
          const isCur = Boolean(curSlug && slug.toLowerCase() === curSlug);
          const efforts = Array.isArray(m.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high', 'xhigh', 'max'];
          const btns = efforts.map((e) => {
            const eff = String(e || '').toLowerCase();
            const act = isCur && curEffort === eff;
            return `<button type="button" class="btn xs ${act ? 'cyan' : 'ghost'}" data-mid="${esc(slug)}" data-eff="${esc(eff)}" data-mlbl="${esc(`${slug} · ${eff}`)}">${EFF_LABEL[eff] || eff.toUpperCase()}</button>`;
          }).join('');
          const title = m.isDefault ? `${slug} ★` : slug;
          return `<div class="model-row${isCur ? ' current' : ''}"><span class="model-fam" title="${esc(m.displayName || slug)}">${esc(title)}</span><div class="model-variants">${btns}</div></div>`;
        }).join('')
      : '<div class="empty" style="padding:14px">在下方输入要切换的模型名称</div>';
  } else {
    const presets = cat.presets?.[s.kind] || [];
    listEl.innerHTML = presets.length
      ? presets.map((id) => {
          const isCur = String(s.model || '').toLowerCase() === id.toLowerCase();
          return `<div class="model-row${isCur ? ' current' : ''}"><span class="model-fam">${esc(id)}</span><div class="model-variants"><button type="button" class="btn xs ${isCur ? 'cyan' : 'ghost'}" data-mid="${esc(id)}" data-mlbl="${esc(id)}">${isCur ? 'ACTIVE' : 'SELECT'}</button></div></div>`;
        }).join('')
      : '<div class="empty" style="padding:14px">在下方输入要切换的模型名称</div>';
  }
  $('customEffortWrap').style.display = (s.kind === 'agy' || s.kind === 'dsh' || s.kind === 'claude' || s.kind === 'codex') ? '' : 'none';
  listEl.querySelectorAll('[data-mid]').forEach((btn) => {
    btn.onclick = async () => {
      $('modelDialog').close();
      await applyModelSwitch({ model: btn.dataset.mid, effort: btn.dataset.eff || '', label: btn.dataset.mlbl });
    };
  });
}

let wsFetchCtrl = null;
let prefetchTimer = null;
const sessionReqSeq = new Map(); // session.key -> monotonic request generation shared by prefetch & foreground
const wsTargetRev = new Map(); // session.key -> latest transcriptRev seen while a load is in flight
const wsCatchupRetries = new Map(); // session.key -> coalesced retry count

function nextSessionReqGen(key) {
  const next = (sessionReqSeq.get(key) || 0) + 1;
  sessionReqSeq.set(key, next);
  return next;
}

function applyTurnsSnapshot(cache, res, baseRev, reqGen, key) {
  if (reqGen !== sessionReqSeq.get(key)) return false;
  if (res.unchanged) {
    // Unchanged is valid ONLY when local cache rev still matches the baseline sent in this request.
    return Boolean(baseRev && cache.rev === baseRev);
  }
  if (Array.isArray(res.turns)) {
    const next = {
      turns: res.turns,
      omittedTurns: Number(res.omittedTurns || 0),
      truncatedByBytes: Boolean(res.truncatedByBytes),
      transcriptPath: String(res.transcriptPath || ''),
      rev: res.rev !== undefined ? res.rev : (cache.rev || ''),
    };
    cache.turns = next.turns;
    cache.omittedTurns = next.omittedTurns;
    cache.truncatedByBytes = next.truncatedByBytes;
    cache.transcriptPath = next.transcriptPath;
    cache.rev = next.rev;
    return true;
  }
  return false;
}
let prefetchRunning = false;

function scheduleSessionPrefetch() {
  if (prefetchTimer || prefetchRunning || state.mode !== 'sessions') return;
  prefetchTimer = setTimeout(async () => {
    prefetchTimer = null;
    if (prefetchRunning || state.mode !== 'sessions') return;
    const candidates = orderedSessions()
      .filter((x) => x.key !== state.selectedKey && x.kind !== 'shell' && !state.killingKeys.has(x.key))
      .filter((x) => {
        const c = getSessionCache(x.key);
        return !c.turns || (x.transcriptRev && c.rev !== x.transcriptRev);
      })
      .slice(0, 6);
    if (!candidates.length) return;
    prefetchRunning = true;
    try {
      for (const s of candidates) {
        if (state.mode !== 'sessions' || s.key === state.selectedKey) break;
        const c = getSessionCache(s.key);
        const baseRev = c.turns && c.rev ? c.rev : '';
        const reqGen = nextSessionReqGen(s.key);
        const sinceQ = baseRev ? `?since=${encodeURIComponent(baseRev)}` : '';
        try {
          const res = await api(`/api/session/${encodeURIComponent(s.key)}/turns${sinceQ}`);
          if (state.mode !== 'sessions' || s.key === state.selectedKey) break;
          applyTurnsSnapshot(c, res, baseRev, reqGen, s.key);
        } catch {
          // ignore transient background prefetch failures
        }
        await sleepMs(120);
      }
    } finally {
      prefetchRunning = false;
    }
  }, 350);
}

async function renderWorkspace({ forceScroll = false, forceFetch = false } = {}) {
  if (state.mode !== 'sessions') return;
  if (state.selectedProjectId && (state.projects || []).some((p) => p.id === state.selectedProjectId && !p.hidden)) {
    $('wsBar').style.display = 'none';
    if ($('wsSplit')) $('wsSplit').style.display = 'none';
    $('composer').style.display = 'none';
    $('queueTray').style.display = 'none';
    $('modelBar').style.display = 'none';
    $('hlBar').style.display = 'none';
    if ($('krSessionStrip')) $('krSessionStrip').style.display = 'none';
    $('cornerBg').style.display = 'none';
    projectWs?.renderProjectHub();
    syncHeaderRestoreNeed?.();
    return;
  }
  if (state.selectedProjectId) state.selectedProjectId = null;
  if ($('projectHub')) $('projectHub').style.display = 'none';
  if ($('wsSplit')) $('wsSplit').style.display = '';
  const s = selectedSession();
  $('wsBar').style.display = s ? '' : 'none';
  $('composer').style.display = s ? '' : 'none';
  syncHeaderRestoreNeed?.();
  if (!s) {
    $('queueTray').style.display = 'none';
    $('modelBar').style.display = 'none';
    $('hlBar').style.display = 'none';
    if ($('krSessionStrip')) $('krSessionStrip').style.display = 'none';
    $('wsWatermark').textContent = 'PRTS';
    $('cornerBg').style.display = 'none';
    $('panel').dataset.view = 'empty';
    $('panel').innerHTML = '<div class="empty"><strong>PRTS TERMINAL READY</strong>SELECT AN AGENT UNIT FROM THE ROSTER</div>';
    renderBtwPane?.({ syncOnly: true });
    return;
  }
  projectWs?.syncSessionProjectControls(s);
  window.FMUX_KR?.renderSessionBar?.();
  renderBtwPane?.({ syncOnly: true });
  $('wsWatermark').textContent = (KIND_LABEL[s.kind] || s.kind).toUpperCase();
  if ($('wsTitle').textContent !== s.name) $('wsTitle').textContent = s.name;
  if ($('wsKind').textContent !== (KIND_LABEL[s.kind] || s.kind)) $('wsKind').textContent = KIND_LABEL[s.kind] || s.kind;
  const wsStEl = $('wsStatus');
  const dispSt = getDisplayStatus(s);
  const stTxt = getDisplayStatusLabel(s, { withRound: true, detailed: true });
  if (wsStEl.textContent !== stTxt) wsStEl.textContent = stTxt;
  if (wsStEl.className !== `u-chip st-${dispSt}`) wsStEl.className = `u-chip st-${dispSt}`;
  if (dispSt === 'attention' && s.attention) {
    wsStEl.title = getAttentionTitle(s.attention);
    wsStEl.style.cursor = 'pointer';
    wsStEl.onclick = () => {
      const a = s.attention;
      if (a.source === 'council_escalated' && a.projectId) {
        projectWs?.openProjectCouncil?.(a.projectId);
      } else if (a.source === 'escalation' && a.projectId) {
        projectWs?.openProjectHub?.(a.projectId);
      } else if (a.source === 'queue') {
        state.queueCollapsed = false;
        renderQueueTray(s);
      } else {
        if (state.tab !== 'chat') {
          state.tab = 'chat';
          document.querySelectorAll('#wsSubtabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'chat'));
          syncSubtabGlider($('wsSubtabs'));
          renderWorkspace({ forceScroll: true });
        } else {
          const panel = $('panel');
          if (panel) panel.scrollTop = panel.scrollHeight;
        }
        $('input')?.focus();
      }
    };
  } else if (dispSt === 'discussing' && s.team?.discussing) {
    wsStEl.title = getDiscussingTitle(s.team.discussing);
    wsStEl.style.cursor = 'pointer';
    wsStEl.onclick = () => projectWs?.openProjectCouncil?.(s.team.projectId);
  } else {
    wsStEl.title = '';
    wsStEl.style.cursor = '';
    wsStEl.onclick = null;
  }
  const shortModel = String(s.model || '').replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '');
  syncWorkspaceSubagentBadge(s);
  $('wsModel').textContent = shortModel;
  $('wsModel').title = s.model || '';
  $('wsModel').style.display = shortModel ? '' : 'none';
  const subTxt = s.title || '';
  if ($('wsSub').textContent !== subTxt) $('wsSub').textContent = subTxt;
  $('wsSub').style.display = subTxt ? '' : 'none';
  $('wsSub').title = s.cwd || '';
  const count = s.runningTasks || 0;
  $('taskBadge').textContent = String(count);
  $('taskBadge').style.display = count ? '' : 'none';
  syncStopButton(s);
  renderQueueTray(s);
  renderModelBar(s);
  if ((s.kind === 'agy' || s.kind === 'codex') && !state.modelCatalog) ensureModelCatalog().then(() => renderModelBar(selectedSession()));
  document.querySelectorAll('#wsSubtabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  syncSubtabGlider($('wsSubtabs'));

  // Instant 0ms paint from sessionCache on tab/session switch; on cache miss, IMMEDIATELY clear stale
  // previous session view and show a PRTS loading bar so the right pane NEVER stays stuck on the old unit!
  const cache = getSessionCache(s.key);
  const tabAtStart = state.tab;
  const keyAtStart = s.key;
  const panelView = $('panel').dataset.view || '';
  const targetPrefix = tabAtStart === 'term' ? `term:${s.key}` : `${tabAtStart}:${s.key}`;
  const isLoadingSame = panelView === `loading:${tabAtStart}:${s.key}`;
  const isSwitchingView = tabAtStart === 'term' ? panelView !== targetPrefix : !panelView.startsWith(targetPrefix);

  if (s.status !== 'blocked') cache.dialog = null;
  else if (s.dialog) cache.dialog = s.dialog;

  if (isLoadingSame && wsFetchCtrl && !forceFetch) {
    if (s.transcriptRev) wsTargetRev.set(s.key, s.transcriptRev);
    return;
  }

  if (isSwitchingView) {
    resetHighlightQueue();
    resetThoughtQueue();
    if (tabAtStart === 'chat' && cache.turns) {
      paintChat(s, cache.turns, cache.dialog, { forceScroll });
    } else if (tabAtStart === 'tasks' && cache.tasksData) {
      paintTasks(s, cache.tasksData);
    } else if (tabAtStart === 'term' && cache.screenData) {
      paintTerm(s, cache.screenData, { forceScroll });
    } else {
      $('hlBar').style.display = tabAtStart === 'chat' ? 'flex' : 'none';
      $('cornerBg').style.display = 'none';
      $('panel').dataset.view = `loading:${tabAtStart}:${s.key}`;
      $('panel').innerHTML = `<div class="ws-loading"><strong>SYNCING TELEMETRY // ${esc(s.name)}</strong><span>LOADING ${tabAtStart === 'chat' ? 'CONVERSATION STREAM' : tabAtStart === 'tasks' ? 'ASYNC OPERATIONS' : 'TERMINAL CAPTURE'}…</span><div class="ws-loading-bar"></div></div>`;
    }
  }

  // Skip redundant /turns HTTP fetch if transcriptRev is unchanged, turns are cached, SSE is connected, and session is not blocked/entering!
  const hasEntering = getEffectiveQueue(s).some((x) => x.state === 'injected');
  if (
    tabAtStart === 'chat'
    && !forceFetch
    && !isSwitchingView
    && state.sseConnected
    && cache.turns
    && s.status !== 'blocked'
    && !hasEntering
    && s.transcriptRev
    && cache.rev === s.transcriptRev
  ) {
    paintChat(s, cache.turns, cache.dialog, { forceScroll });
    scheduleSessionPrefetch();
    return;
  }

  // Abort previous in-flight workspace fetch when switching tabs/sessions so stale requests never pile up!
  if (isSwitchingView && wsFetchCtrl) {
    try { wsFetchCtrl.abort(); } catch {}
    wsFetchCtrl = null;
  }
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  wsFetchCtrl = ctrl;
  const fetchOpts = ctrl ? { signal: ctrl.signal } : undefined;

  const keyEnc = encodeURIComponent(s.key);
  const seq = ++wsRenderSeq;
  if (s.transcriptRev) wsTargetRev.set(s.key, s.transcriptRev);
  state.lastWsFetchAt = Date.now();
  try {
    if (tabAtStart === 'chat') {
      const baseRev = (!forceFetch && cache.turns && cache.rev) ? cache.rev : '';
      const reqGen = nextSessionReqGen(s.key);
      const turnsQuery = forceFetch
        ? '?force=1'
        : (baseRev ? `?since=${encodeURIComponent(baseRev)}` : '');
      const [turnsRes, screenData] = await Promise.all([
        api(`/api/session/${keyEnc}/turns${turnsQuery}`, fetchOpts),
        s.status === 'blocked' ? api(`/api/session/${keyEnc}/screen?lines=40`, fetchOpts) : Promise.resolve(null),
      ]);
      if (seq !== wsRenderSeq || state.tab !== 'chat' || state.selectedKey !== keyAtStart) return;
      const live = state.sessions.find((x) => x.key === keyAtStart) || s;
      if (Array.isArray(turnsRes.pendingQueue)) {
        live.pendingQueue = turnsRes.pendingQueue;
        live.queuePaused = Boolean(turnsRes.queuePaused);
      }
      if (turnsRes.health) {
        live.health = turnsRes.health;
        projectWs?.syncSessionProjectControls(live);
      }
      applyTurnsSnapshot(cache, turnsRes, baseRev, reqGen, keyAtStart);
      cache.dialog = screenData?.dialog || (live.status === 'blocked' ? (live.dialog || null) : null);
      renderSessions();
      paintChat(live, cache.turns || [], cache.dialog, { forceScroll });
      scheduleSessionPrefetch();
      const targetRev = wsTargetRev.get(keyAtStart) || live.transcriptRev || '';
      if (targetRev && cache.rev !== targetRev) {
        const retries = (wsCatchupRetries.get(keyAtStart) || 0) + 1;
        if (retries <= 2) {
          wsCatchupRetries.set(keyAtStart, retries);
          setTimeout(() => {
            if (state.selectedKey === keyAtStart && state.tab === 'chat') {
              renderWorkspace({ forceFetch: true });
            }
          }, 50);
        } else {
          wsCatchupRetries.delete(keyAtStart);
        }
      } else {
        wsCatchupRetries.delete(keyAtStart);
      }
    } else if (tabAtStart === 'tasks') {
      const validSel = state.selectedTaskId && (s.tasks || []).some((t) => t.id === state.selectedTaskId && t.status === 'running');
      const q = validSel ? `&taskId=${encodeURIComponent(state.selectedTaskId)}` : '';
      const data = await api(`/api/session/${keyEnc}/tasks?lines=120${q}`, fetchOpts);
      if (seq !== wsRenderSeq || state.tab !== 'tasks' || state.selectedKey !== keyAtStart) return;
      cache.tasksData = data;
      paintTasks(state.sessions.find((x) => x.key === keyAtStart) || s, data);
    } else {
      const data = await api(`/api/session/${keyEnc}/screen?lines=100`, fetchOpts);
      if (seq !== wsRenderSeq || state.tab !== 'term' || state.selectedKey !== keyAtStart) return;
      cache.screenData = data;
      paintTerm(state.sessions.find((x) => x.key === keyAtStart) || s, data, { forceScroll });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== wsRenderSeq) return;
    $('panel').dataset.view = 'error';
    $('panel').innerHTML = `<div class="empty"><strong>TELEMETRY ERROR</strong>${esc(err.message)}</div>`;
  } finally {
    if (wsFetchCtrl === ctrl) wsFetchCtrl = null;
  }
}

// ---- 02 // GPU RING-GAUGE DASHBOARD (本机 / 共绩 / 火山 A100 & A800) ----
function buildGpuRingSvg({ rings = [], centerVal = '0', centerSub = '', centerCls = '' }) {
  const ringEls = rings.map(({ r = 46, sw = 8.5, segments = [] }) => {
    const circ = 2 * Math.PI * r;
    const valid = segments.filter((s) => Number(s.frac) > 0.002);
    const totalFrac = valid.reduce((a, s) => a + s.frac, 0);
    const gap = valid.length > 1 ? 2.6 : 0;
    let offset = 0;
    const arcs = valid.map((seg) => {
      const normFrac = totalFrac > 1 ? seg.frac / totalFrac : seg.frac;
      const rawLen = normFrac * circ;
      const dashLen = Math.max(2, rawLen - gap);
      const html = `<circle class="gr-arc ${esc(seg.cls || '')}" cx="60" cy="60" r="${r}" stroke-width="${sw}" stroke-dasharray="${dashLen.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 60 60)"/>`;
      offset += rawLen;
      return html;
    }).join('');
    return `<circle class="gr-track" cx="60" cy="60" r="${r}" stroke-width="${sw}"/>${arcs}`;
  }).join('');
  return `<div class="gr-svg-wrap">
    <svg class="gr-svg" viewBox="0 0 120 120" aria-hidden="true">${ringEls}</svg>
    <div class="gr-center">
      <div class="gr-val ${esc(centerCls)}">${esc(centerVal)}</div>
      <div class="gr-sub">${esc(centerSub)}</div>
    </div>
  </div>`;
}

function shortGpuName(raw) {
  return String(raw || 'GPU')
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .trim();
}

function gpuIsQueuedStatus(status) {
  const s = String(status ?? '').trim();
  return Boolean(s) && /queue|queueing|queued|pending|staging|waiting|submitted|creating|scheduling|init|initializing/i.test(s);
}

function gpuIsRunningStatus(status) {
  const s = String(status ?? '').trim();
  if (!s) return true;
  if (gpuIsQueuedStatus(s)) return false;
  return /running|busy|active|killing/i.test(s);
}

function gpuJobState(status) {
  if (gpuIsQueuedStatus(status)) return 'queued';
  if (gpuIsRunningStatus(status)) return 'running';
  return 'unknown';
}

function gpuLeaseState(lease) {
  if (lease?.effectiveStatus) return lease.effectiveStatus === 'queued' ? 'queued' : 'running';
  return gpuIsQueuedStatus(lease?.status) ? 'queued' : 'running';
}

function renderGpu() {
  const g = state.gpu || { localGpus: [], hetaoPools: [], hetaoJobs: [], huaweiPools: [], huaweiJobs: [], gongjiJobs: [], volcQueues: [], volcJobs: [], leases: [], clusters: {}, summary: {} };
  const cl = g.clusters || {};
  const allLeases = Array.isArray(g.leases) ? g.leases : [];
  const localLeases = cl.local?.leases || allLeases.filter((l) => (l.cluster || 'local') === 'local');
  const hetaoLeases = cl.hetao?.leases || allLeases.filter((l) => l.cluster === 'hetao');
  const huaweiLeases = cl.huawei?.leases || allLeases.filter((l) => l.cluster === 'huawei');
  const gongjiLeases = cl.gongji?.leases || allLeases.filter((l) => l.cluster === 'gongji');
  const volcLeases = cl.volc?.leases || allLeases.filter((l) => l.cluster === 'volc');
  const hetaoPools = g.hetaoPools || cl.hetao?.pools || [];
  const hetaoLive = g.hetaoJobs || cl.hetao?.liveJobs || [];
  const huaweiPools = g.huaweiPools || cl.huawei?.pools || [];
  const huaweiLive = g.huaweiJobs || cl.huawei?.liveJobs || [];
  const gongjiLive = g.gongjiJobs || cl.gongji?.liveJobs || [];
  const volcQueues = g.volcQueues || cl.volc?.queues || [];
  const volcLive = g.volcJobs || cl.volc?.liveJobs || [];

  const f = state.gpuClusterFilter || 'all';
  $('gpuClusterTabs')?.querySelectorAll('[data-cluster]').forEach((b) => b.classList.toggle('active', b.dataset.cluster === f));
  syncSubtabGlider($('gpuClusterTabs'));

  const syncTs = Math.max(Number(g.lastPolledAt || 0), Number(g.hetaoPolledAt || 0), Number(g.huaweiPolledAt || 0), Number(g.gongjiPolledAt || 0), Number(g.volcPolledAt || 0));
  if ($('gpuSyncMeta')) $('gpuSyncMeta').textContent = syncTs ? `SYNC ${fmtTime(syncTs)}` : '';

  const errs = [
    g.hetaoError ? `河套: ${g.hetaoError}` : '',
    g.huaweiError ? `华为: ${g.huaweiError}` : '',
    g.gongjiError ? `共绩: ${g.gongjiError}` : '',
    g.volcError ? `火山: ${g.volcError}` : '',
  ].filter(Boolean);
  const errEl = $('gpuErrBadge');
  if (errEl) {
    errEl.style.display = errs.length ? '' : 'none';
    errEl.textContent = errs.join(' · ');
  }

  const cardFilterCls = (cluster) => (f === cluster ? ' is-active' : (f !== 'all' ? ' is-dim' : ''));
  const animCls = state.viewEntryAnim ? ' ops-stagger-item' : '';

  // 1) Local GPU Ring Cards
  const localWrap = $('gpuLocalList');
  if (localWrap) {
    const gpus = g.localGpus || [];
    const localSig = JSON.stringify([f, animCls, gpus.map((c) => [c.index, c.name, c.utilization, c.memoryUsedMb, c.memoryTotalMb, c.temperatureC, Math.round(c.powerW || 0), (c.processes || []).length])]);
    if (localWrap.dataset.sig !== localSig) {
      localWrap.dataset.sig = localSig;
      if (!gpus.length) {
        localWrap.innerHTML = `<div class="gpu-ring-card cl-local${cardFilterCls('local')}${animCls}" data-gcluster="local" style="--card-i:0">
          <div class="gr-head"><span class="gr-badge cl-local">本机</span><span class="gr-title">LOCAL</span><span class="gr-pill">NONE</span></div>
          ${buildGpuRingSvg({ rings: [{ r: 46, sw: 8.5, segments: [] }], centerVal: '--', centerSub: 'NO GPU', centerCls: 'muted' })}
          <div class="gr-foot"><span>未检测到 NVIDIA GPU</span><span></span></div>
        </div>`;
      } else {
        localWrap.innerHTML = gpus.map((card, i) => {
          const util = Math.max(0, Math.min(100, Number(card.utilization) || 0));
          const memPct = card.memoryTotalMb ? Math.max(0, Math.min(100, Math.round((card.memoryUsedMb / card.memoryTotalMb) * 100))) : 0;
          const utilCls = util >= 85 ? 'warn' : util > 0 ? 'free' : '';
          const memCls = memPct >= 85 ? 'danger' : 'mine';
          const usedGb = (card.memoryUsedMb / 1024).toFixed(1);
          const totGb = Math.round(card.memoryTotalMb / 1024);
          const isBusy = util >= 10 || memPct >= 15 || (card.processes || []).length > 0;
          const pillText = isBusy ? 'BUSY' : 'IDLE';
          const pillCls = isBusy ? 'st-working' : 'st-idle';
          return `<div class="gpu-ring-card cl-local${cardFilterCls('local')}${animCls}" data-gcluster="local" style="--card-i:${i}">
            <div class="gr-head">
              <span class="gr-badge cl-local">本机</span>
              <span class="gr-title" title="${esc(card.name)}">${esc(shortGpuName(card.name))}</span>
              <span class="gr-pill ${pillCls}">${pillText}</span>
            </div>
            ${buildGpuRingSvg({
              rings: [
                { r: 47, sw: 8.5, segments: [{ frac: util / 100, cls: utilCls }] },
                { r: 35.5, sw: 5.5, segments: [{ frac: memPct / 100, cls: memCls }] },
              ],
              centerVal: `${util}%`,
              centerSub: 'UTIL',
              centerCls: util >= 85 ? 'warn' : (isBusy ? 'free' : 'muted'),
            })}
            <div class="gr-foot">
              <span>显存 <strong>${usedGb}/${totGb}G</strong></span>
              <span><strong>${card.temperatureC}°C</strong> · ${Math.round(card.powerW)}W</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  }

  // 1.5) Hetao SenseCore p18-eacv Standard Quota Ring Card (H100 + RTX 5090 combined <= 80 GPUs)
  const hetaoWrap = $('gpuHetaoList');
  if (hetaoWrap) {
    const hErr = g.hetaoError || cl.hetao?.error || '';
    const hetaoSig = JSON.stringify([f, animCls, hErr, hetaoPools.map((p) => [p.id, p.gpuTotal, p.gpuAllocated, p.gpuFree, p.h100Used, p.g5090Used, p.spotUsed, p.queueingGpus, p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus])]);
    if (hetaoWrap.dataset.sig !== hetaoSig) {
      hetaoWrap.dataset.sig = hetaoSig;
      if (!hetaoPools.length) {
        const offline = Boolean(hErr);
        hetaoWrap.innerHTML = `<div class="gpu-ring-card cl-hetao${cardFilterCls('hetao')}${animCls}" data-gcluster="hetao" style="--card-i:1">
          <div class="gr-head"><span class="gr-badge cl-hetao">河套</span><span class="gr-title">H100 + 5090</span><span class="gr-pill ${offline ? 'st-error' : 'st-idle'}">${offline ? 'OFFLINE' : 'SYNC'}</span></div>
          ${buildGpuRingSvg({ rings: [{ r: 47, sw: 8.5, segments: [] }], centerVal: '--', centerSub: offline ? 'OFFLINE' : 'PENDING', centerCls: offline ? 'danger' : 'muted' })}
          <div class="gr-foot"><span title="${esc(hErr)}">${esc(hErr ? hErr.slice(0, 26) : '点 SYNC 同步河套额度')}</span><span>p18-eacv</span></div>
        </div>`;
      } else {
        hetaoWrap.innerHTML = hetaoPools.map((p, idx) => {
          const tot = Math.max(1, Number(p.gpuTotal) || 80);
          const alloc = Math.max(0, Number(p.gpuAllocated) || 0);
          const free = Math.max(0, Number(p.gpuFree) ?? Math.max(0, tot - alloc));
          const mine = Math.max(0, Math.min(alloc, Number(p.handiGpus) || 0));
          const handiQueue = Math.max(0, Number(p.handiQueueingGpus) || 0);
          const other = Math.max(0, alloc - mine);
          const h100 = Math.max(0, Number(p.h100Used) || 0);
          const g5090 = Math.max(0, Number(p.g5090Used) || 0);
          const availCls = free >= 8 ? 'st-working' : free > 0 ? 'st-blocked' : 'st-error';
          const pillTxt = free > 0 ? (p.freeWorkers8 > 0 ? `${p.freeWorkers8}×8卡` : `${free}卡`) : 'FULL';
          const centerCls = free > 0 ? 'free' : 'danger';
          return `<div class="gpu-ring-card cl-hetao${cardFilterCls('hetao')}${animCls}" data-gcluster="hetao" style="--card-i:${idx + 1}">
            <div class="gr-head">
              <span class="gr-badge cl-hetao">河套</span>
              <span class="gr-title" title="p18-eacv 标准任务限额（H100 与 5090 均按 1 卡计，上限 ${tot} 卡）">H100 + 5090 · 标准</span>
              <span class="gr-pill ${availCls}">${pillTxt}</span>
            </div>
            ${buildGpuRingSvg({
              rings: [{
                r: 47,
                sw: 8.5,
                segments: [
                  { frac: free / tot, cls: 'free' },
                  { frac: mine / tot, cls: 'mine' },
                  { frac: other / tot, cls: 'used' },
                ],
              }],
              centerVal: String(free),
              centerSub: `FREE / ${tot}`,
              centerCls,
            })}
            <div class="gr-foot">
              <span>H100 <strong>${h100}</strong> · 5090 <strong>${g5090}</strong> (${alloc}/${tot})</span>
              <span>handi 运行 <strong>${mine}G</strong>${handiQueue ? ` · 排队 ${handiQueue}G` : ''}</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  }

  // 1.75) Huawei Ascend 910C Cluster Ring Card (sched API)
  const huaweiWrap = $('gpuHuaweiList');
  if (huaweiWrap) {
    const hwErr = g.huaweiError || cl.huawei?.error || '';
    const huaweiSig = JSON.stringify([f, animCls, hwErr, huaweiPools.map((p) => [p.id, p.gpuTotal, p.gpuAllocated, p.gpuFree, p.queueingGpus, p.handiJobs, p.handiGpus, p.handiQueueingJobs, p.handiQueueingGpus, p.admissionFrozen, p.freezeReason])]);
    if (huaweiWrap.dataset.sig !== huaweiSig) {
      huaweiWrap.dataset.sig = huaweiSig;
      if (!huaweiPools.length) {
        const offline = Boolean(hwErr);
        huaweiWrap.innerHTML = `<div class="gpu-ring-card cl-huawei${cardFilterCls('huawei')}${animCls}" data-gcluster="huawei" style="--card-i:2">
          <div class="gr-head"><span class="gr-badge cl-huawei">华为</span><span class="gr-title">Ascend 910C</span><span class="gr-pill ${offline ? 'st-error' : 'st-idle'}">${offline ? 'OFFLINE' : 'SYNC'}</span></div>
          ${buildGpuRingSvg({ rings: [{ r: 47, sw: 8.5, segments: [] }], centerVal: '--', centerSub: offline ? 'OFFLINE' : 'PENDING', centerCls: offline ? 'danger' : 'muted' })}
          <div class="gr-foot"><span title="${esc(hwErr)}">${esc(hwErr ? hwErr.slice(0, 26) : '点 SYNC 同步华为集群')}</span><span>huawei-eacv</span></div>
        </div>`;
      } else {
        huaweiWrap.innerHTML = huaweiPools.map((p, idx) => {
          const tot = Math.max(1, Number(p.gpuTotal) || 0);
          const alloc = Math.max(0, Number(p.gpuAllocated) || 0);
          const free = Math.max(0, Number(p.gpuFree) ?? Math.max(0, tot - alloc));
          const mine = Math.max(0, Math.min(alloc, Number(p.handiGpus) || 0));
          const handiQueue = Math.max(0, Number(p.handiQueueingGpus) || 0);
          const other = Math.max(0, alloc - mine);
          const queueGpus = Math.max(0, Number(p.queueingGpus) || 0);
          const frozen = Boolean(p.admissionFrozen);
          const availCls = frozen ? 'st-error' : (free >= 8 ? 'st-working' : free > 0 ? 'st-blocked' : 'st-error');
          const pillTxt = frozen ? 'FROZEN' : (free > 0 ? (p.freeWorkers8 > 0 ? `${p.freeWorkers8}×8卡` : `${free}卡`) : 'FULL');
          const centerCls = frozen ? 'danger' : (free > 0 ? 'free' : 'danger');
          const titleTxt = huaweiPools.length > 1 && p.billingMode && p.billingMode !== 'regular'
            ? `Ascend 910C · ${p.billingMode}`
            : 'Ascend 910C';
          const titleTip = `${p.domainId || 'huawei-eacv'} (${alloc}/${tot}${frozen ? ` · 冻结${p.freezeReason ? `: ${p.freezeReason}` : ''}` : ''}${queueGpus > 0 ? ` · 排队 ${queueGpus} 卡` : ''})`;
          const footLeft = frozen
            ? `已占 <strong>${alloc}/${tot}</strong> · 冻结`
            : (queueGpus > 0
              ? `已占 <strong>${alloc}/${tot}</strong> · 排队 <strong>${queueGpus}</strong>`
              : `已占 <strong>${alloc}/${tot}</strong> (${Math.round((alloc / tot) * 100)}%)`);
          return `<div class="gpu-ring-card cl-huawei${cardFilterCls('huawei')}${animCls}" data-gcluster="huawei" style="--card-i:${idx + 2}">
            <div class="gr-head">
              <span class="gr-badge cl-huawei">华为</span>
              <span class="gr-title" title="${esc(titleTip)}">${esc(titleTxt)}</span>
              <span class="gr-pill ${availCls}">${pillTxt}</span>
            </div>
            ${buildGpuRingSvg({
              rings: [{
                r: 47,
                sw: 8.5,
                segments: [
                  { frac: free / tot, cls: 'free' },
                  { frac: mine / tot, cls: 'mine' },
                  { frac: other / tot, cls: 'used' },
                ],
              }],
              centerVal: String(free),
              centerSub: `FREE / ${tot}`,
              centerCls,
            })}
            <div class="gr-foot">
              <span>${footLeft}</span>
              <span>handi 运行 <strong>${mine}G</strong>${handiQueue ? ` · 排队 ${handiQueue}G` : ''}</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  }

  // 2) Gongji Elastic Pool Ring Card (strictly handi*, merging unlinked manual leases)
  const gjWrap = $('gpuGongjiRing');
  if (gjWrap) {
    let runGpus = 0;
    let pendGpus = 0;
    let totalCost = 0;
    const modelCounts = new Map();
    const liveTaskIds = new Set();
    for (const j of gongjiLive) {
      if (j.taskId) liveTaskIds.add(String(j.taskId));
      const cnt = Math.max(1, Number(j.gpuCount) || 1);
      totalCost += Number(j.costYuan || 0);
      if (gpuJobState(j.status) === 'running') runGpus += cnt;
      else pendGpus += cnt;
      const m = String(j.model || 'GPU').trim();
      modelCounts.set(m, (modelCounts.get(m) || 0) + cnt);
    }
    let extraLeaseJobs = 0;
    for (const l of gongjiLeases) {
      if (l.expired || (l.matchedJobId && liveTaskIds.has(String(l.matchedJobId))) || (l.jobId && liveTaskIds.has(String(l.jobId)))) continue;
      extraLeaseJobs += 1;
      const cnt = Math.max(1, Number(l.gpus?.[0]) || (Array.isArray(l.gpus) ? l.gpus.length : 1));
      if (gpuLeaseState(l) === 'queued') pendGpus += cnt;
      else runGpus += cnt;
      const m = String(l.model || 'GPU').trim();
      modelCounts.set(m, (modelCounts.get(m) || 0) + cnt);
    }
    const totGpus = runGpus + pendGpus;
    const totJobs = gongjiLive.length + extraLeaseJobs;
    const specTxt = [...modelCounts.entries()].map(([m, c]) => `${c}×${m}`).join(' · ') || '弹性按需';
    const gjSig = JSON.stringify([f, animCls, runGpus, pendGpus, totJobs, totalCost.toFixed(2), specTxt]);
    if (gjWrap.dataset.sig !== gjSig) {
      gjWrap.dataset.sig = gjSig;
      const segs = totGpus > 0
        ? [
            ...(runGpus ? [{ frac: runGpus / totGpus, cls: 'mine' }] : []),
            ...(pendGpus ? [{ frac: pendGpus / totGpus, cls: 'warn' }] : []),
          ]
        : [];
      gjWrap.innerHTML = `<div class="gpu-ring-card cl-gongji${cardFilterCls('gongji')}${animCls}" data-gcluster="gongji" style="--card-i:1">
        <div class="gr-head">
          <span class="gr-badge cl-gongji">共绩</span>
          <span class="gr-title" title="${esc(specTxt)}">${esc(specTxt)}</span>
          <span class="gr-pill ${totGpus > 0 ? 'st-background' : 'st-idle'}">${totJobs ? `${totJobs} 作业` : 'IDLE'}</span>
        </div>
        ${buildGpuRingSvg({
          rings: [{ r: 47, sw: 8.5, segments: segs }],
          centerVal: String(runGpus),
          centerSub: pendGpus ? `RUN · +${pendGpus}Q` : (totGpus > 0 ? 'GPUs' : 'IDLE'),
          centerCls: runGpus > 0 ? 'mine' : (pendGpus > 0 ? 'warn' : 'muted'),
        })}
        <div class="gr-foot">
          <span>${pendGpus ? `运行 ${runGpus} 卡 · 排队 ${pendGpus} 卡` : (runGpus ? `运行中 ${runGpus} 卡` : 'handi* 空闲')}</span>
          <span>${totalCost > 0 ? `<strong>¥${totalCost.toFixed(2)}</strong>` : 'suanli.cn'}</span>
        </div>
      </div>`;
    }
  }

  // 3) Volcano A100 & A800 Ring Cards
  const vqWrap = $('gpuVolcQueues');
  if (vqWrap) {
    const vqSig = JSON.stringify([f, animCls, volcQueues.map((q) => [q.name, q.model, q.gpuTotal, q.gpuFree, q.gpuAllocated, q.handiJobs, q.handiGpus, q.handiQueueingJobs, q.handiQueueingGpus, q.freeWorkers8])]);
    if (vqWrap.dataset.sig !== vqSig) {
      vqWrap.dataset.sig = vqSig;
      if (!volcQueues.length) {
        vqWrap.innerHTML = `<div class="gpu-ring-card cl-volc${cardFilterCls('volc')}${animCls}" data-gcluster="volc" style="--card-i:2">
          <div class="gr-head"><span class="gr-badge cl-volc">火山</span><span class="gr-title">A100 / A800</span><span class="gr-pill">SYNC</span></div>
          ${buildGpuRingSvg({ rings: [{ r: 47, sw: 8.5, segments: [] }], centerVal: '--', centerSub: 'PENDING', centerCls: 'muted' })}
          <div class="gr-foot"><span>点 SYNC 同步队列</span><span>MLP</span></div>
        </div>`;
      } else {
        vqWrap.innerHTML = volcQueues.map((q, idx) => {
          const tot = Math.max(1, Number(q.gpuTotal) || 0);
          const free = Math.max(0, Number(q.gpuFree) || 0);
          const alloc = Math.max(0, Number(q.gpuAllocated) || 0);
          const mine = Math.max(0, Math.min(alloc, Number(q.handiGpus) || 0));
          const handiQueue = Math.max(0, Number(q.handiQueueingGpus) || 0);
          const other = Math.max(0, alloc - mine);
          const allocPct = Math.round((alloc / tot) * 100);
          const availCls = free >= 8 ? 'st-working' : free > 0 ? 'st-blocked' : 'st-error';
          const pillTxt = free > 0 ? (q.freeWorkers8 > 0 ? `${q.freeWorkers8}×8卡` : `${free}卡`) : 'FULL';
          const centerCls = free > 0 ? 'free' : 'danger';
          return `<div class="gpu-ring-card cl-volc${cardFilterCls('volc')}${animCls}" data-gcluster="volc" style="--card-i:${idx + 2}">
            <div class="gr-head">
              <span class="gr-badge cl-volc">火山</span>
              <span class="gr-title">${esc(q.name)} · ${esc(q.model || q.name)}</span>
              <span class="gr-pill ${availCls}">${pillTxt}</span>
            </div>
            ${buildGpuRingSvg({
              rings: [{
                r: 47,
                sw: 8.5,
                segments: [
                  { frac: free / tot, cls: 'free' },
                  { frac: mine / tot, cls: 'mine' },
                  { frac: other / tot, cls: 'used' },
                ],
              }],
              centerVal: String(free),
              centerSub: `FREE / ${tot}`,
              centerCls,
            })}
            <div class="gr-foot">
              <span>已占 <strong>${alloc}/${tot}</strong> (${allocPct}%)</span>
              <span>handi 运行 <strong>${mine}G</strong>${handiQueue ? ` · 排队 ${handiQueue}G` : ''}</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  }

  // Click any ring card to filter active tasks by cluster (click again to reset to ALL)
  $('gpuRingDeck')?.querySelectorAll('.gpu-ring-card[data-gcluster]').forEach((card) => {
    card.onclick = () => {
      const target = card.dataset.gcluster;
      state.gpuClusterFilter = state.gpuClusterFilter === target ? 'all' : target;
      renderGpu();
    };
  });

  // 4) Deduplicated Unified Active Tasks List (merging live jobs + registered leases + local PIDs)
  const rows = [];
  const usedLeaseIds = new Set();

  // Local active processes
  for (const card of g.localGpus || []) {
    for (const p of card.processes || []) {
      rows.push({
        cluster: 'local',
        clusterLabel: `本机 G${card.index}`,
        status: 'BUSY',
        statusCls: 'st-working',
        name: `${p.processName} (PID ${p.pid})`,
        subId: `GPU ${card.index}`,
        spec: `${(p.usedMemoryMb / 1024).toFixed(1)} GiB`,
        session: p.session || '',
        meta: `${card.utilization}%`,
        leaseId: '',
        state: 'running',
      });
    }
  }
  for (const l of localLeases) {
    const lState = gpuLeaseState(l);
    rows.push({
      cluster: 'local',
      clusterLabel: '本机',
      status: l.expired ? 'EXPIRED' : lState.toUpperCase(),
      statusCls: l.expired ? 'st-error' : (lState === 'queued' ? 'st-blocked' : 'st-working'),
      name: l.task || l.jobId || l.id,
      subId: l.jobId || l.id,
      spec: `GPU ${l.gpus.join(',')}${l.model ? ` · ${l.model}` : ''}`,
      session: l.session || '',
      meta: l.memoryGb ? `${l.memoryGb}GB` : (l.host || 'local'),
      leaseId: l.id,
      state: lState,
    });
  }

  // Hetao SenseCore live handi* jobs merged with registered leases by jobId
  for (const j of hetaoLive) {
    const matchLease = hetaoLeases.find((l) => (l.matchedJobId && String(l.matchedJobId) === String(j.jobId || j.taskId)) || (l.jobId && String(l.jobId) === String(j.jobId || j.taskId)));
    if (matchLease) usedLeaseIds.add(matchLease.id);
    const jState = gpuJobState(j.status) === 'running' ? 'running' : 'queued';
    rows.push({
      cluster: 'hetao',
      clusterLabel: `河套 ${j.poolKind === '5090' ? '5090' : 'H100'}`,
      status: String(j.status || 'Running').toUpperCase(),
      statusCls: jState === 'running' ? 'st-working' : 'st-blocked',
      name: j.name || j.jobId,
      subId: j.jobId,
      spec: `${j.gpuCount || 1}× ${j.model || 'GPU'}`,
      session: matchLease?.session || '',
      meta: j.elapsedSec > 0 ? fmtSec(j.elapsedSec) : (j.pool || 'p18-eacv'),
      leaseId: matchLease?.id || '',
      state: jState,
    });
  }
  for (const l of hetaoLeases) {
    if (usedLeaseIds.has(l.id)) continue;
    const lState = gpuLeaseState(l);
    rows.push({
      cluster: 'hetao',
      clusterLabel: '河套',
      status: l.expired ? 'EXPIRED' : lState.toUpperCase(),
      statusCls: l.expired ? 'st-error' : (lState === 'queued' ? 'st-blocked' : 'st-working'),
      name: l.task || l.jobId || l.id,
      subId: l.jobId || l.id,
      spec: `${l.gpus.join(',')}× ${l.model || 'GPU'}`,
      session: l.session || '',
      meta: l.host || 'p18-eacv',
      leaseId: l.id,
      state: lState,
    });
  }

  // Huawei Ascend 910C live handi* jobs merged with registered leases by jobId
  for (const j of huaweiLive) {
    const matchLease = huaweiLeases.find((l) => (l.matchedJobId && String(l.matchedJobId) === String(j.jobId || j.taskId)) || (l.jobId && String(l.jobId) === String(j.jobId || j.taskId)));
    if (matchLease) usedLeaseIds.add(matchLease.id);
    const jState = gpuJobState(j.status) === 'running' ? 'running' : 'queued';
    rows.push({
      cluster: 'huawei',
      clusterLabel: '华为 910C',
      status: String(j.status || 'RUNNING').toUpperCase(),
      statusCls: jState === 'running' ? 'st-working' : 'st-blocked',
      name: j.name || j.displayName || j.jobId,
      subId: j.jobId,
      spec: `${j.gpuCount || 1}× ${j.model || 'Ascend 910C'}`,
      session: matchLease?.session || '',
      meta: j.elapsedSec > 0 ? fmtSec(j.elapsedSec) : (j.domainId || 'huawei-eacv'),
      leaseId: matchLease?.id || '',
      state: jState,
    });
  }
  for (const l of huaweiLeases) {
    if (usedLeaseIds.has(l.id)) continue;
    const lState = gpuLeaseState(l);
    rows.push({
      cluster: 'huawei',
      clusterLabel: '华为',
      status: l.expired ? 'EXPIRED' : lState.toUpperCase(),
      statusCls: l.expired ? 'st-error' : (lState === 'queued' ? 'st-blocked' : 'st-working'),
      name: l.task || l.jobId || l.id,
      subId: l.jobId || l.id,
      spec: `${l.gpus.join(',')}× ${l.model || 'Ascend 910C'}`,
      session: l.session || '',
      meta: l.host || 'huawei-eacv',
      leaseId: l.id,
      state: lState,
    });
  }

  // Gongji live jobs merged with registered leases by jobId
  for (const j of gongjiLive) {
    const matchLease = gongjiLeases.find((l) => (l.matchedJobId && String(l.matchedJobId) === String(j.jobId || j.taskId)) || (l.jobId && String(l.jobId) === String(j.jobId || j.taskId)));
    if (matchLease) usedLeaseIds.add(matchLease.id);
    const jState = gpuJobState(j.status) === 'running' ? 'running' : 'queued';
    rows.push({
      cluster: 'gongji',
      clusterLabel: '共绩',
      status: String(j.status || 'Running').toUpperCase(),
      statusCls: jState === 'running' ? 'st-working' : 'st-blocked',
      name: j.name || `#${j.taskId}`,
      subId: `#${j.taskId}${matchLease?.task && matchLease.task !== j.name ? ` · ${matchLease.task}` : ''}`,
      spec: `${j.gpuCount || 1}× ${j.model || 'GPU'}`,
      session: matchLease?.session || '',
      meta: `¥${Number(j.costYuan || 0).toFixed(2)}`,
      leaseId: matchLease?.id || '',
      state: jState,
    });
  }
  for (const l of gongjiLeases) {
    if (usedLeaseIds.has(l.id)) continue;
    const lState = gpuLeaseState(l);
    rows.push({
      cluster: 'gongji',
      clusterLabel: '共绩',
      status: l.expired ? 'EXPIRED' : lState.toUpperCase(),
      statusCls: l.expired ? 'st-error' : (lState === 'queued' ? 'st-blocked' : 'st-working'),
      name: l.task || l.jobId || l.id,
      subId: l.jobId || l.id,
      spec: `${l.gpus.join(',')}× ${l.model || 'GPU'}`,
      session: l.session || '',
      meta: l.host || 'gongji',
      leaseId: l.id,
      state: lState,
    });
  }

  // Volcano live jobs merged with registered leases by jobId
  for (const j of volcLive) {
    const matchLease = volcLeases.find((l) => (l.matchedJobId && String(l.matchedJobId) === String(j.jobId || j.taskId)) || (l.jobId && String(l.jobId) === String(j.jobId || j.taskId)));
    if (matchLease) usedLeaseIds.add(matchLease.id);
    const jState = gpuJobState(j.status) === 'running' ? 'running' : 'queued';
    rows.push({
      cluster: 'volc',
      clusterLabel: `火山 ${j.queueName || 'MLP'}`,
      status: String(j.status || 'Running').toUpperCase(),
      statusCls: jState === 'running' ? 'st-working' : 'st-blocked',
      name: j.name || j.jobId,
      subId: j.jobId,
      spec: `${j.gpuCount || 8}× ${j.model || 'GPU'}`,
      session: matchLease?.session || '',
      meta: j.elapsedSec > 0 ? fmtSec(j.elapsedSec) : (j.createTime || '-'),
      leaseId: matchLease?.id || '',
      state: jState,
    });
  }
  for (const l of volcLeases) {
    if (usedLeaseIds.has(l.id)) continue;
    const lState = gpuLeaseState(l);
    rows.push({
      cluster: 'volc',
      clusterLabel: '火山',
      status: l.expired ? 'EXPIRED' : lState.toUpperCase(),
      statusCls: l.expired ? 'st-error' : (lState === 'queued' ? 'st-blocked' : 'st-working'),
      name: l.task || l.jobId || l.id,
      subId: l.jobId || l.id,
      spec: `${l.gpus.join(',')}× ${l.model || 'GPU'}`,
      session: l.session || '',
      meta: l.host || 'cn-beijing',
      leaseId: l.id,
      state: lState,
    });
  }

  const visibleRows = f === 'all' ? rows : rows.filter((r) => r.cluster === f);
  const visibleRunning = visibleRows.filter((r) => r.state !== 'queued').length;
  const visibleQueued = visibleRows.length - visibleRunning;
  if ($('gpuJobsCount')) $('gpuJobsCount').textContent = `运行 ${visibleRunning} · 排队 ${visibleQueued}`;

  const jobsEl = $('gpuVolcLive');
  if (jobsEl) {
    const liveByName = new Map((state.sessions || []).map((s) => [String(s.name || '').toLowerCase(), s.key]));
    const jobsSig = JSON.stringify([f, visibleRows.map((r) => [r.cluster, r.status, r.name, r.subId, r.spec, r.session, r.session ? (liveByName.get(r.session.toLowerCase()) || '') : '', r.meta, r.leaseId])]);
    if (jobsEl.dataset.sig !== jobsSig) {
      jobsEl.dataset.sig = jobsSig;
      if (!visibleRows.length) {
        jobsEl.innerHTML = `<div class="gpu-jobs-empty">当前${f === 'all' ? '全集群' : (f === 'local' ? '本机' : f === 'hetao' ? '河套' : f === 'huawei' ? '华为' : f === 'gongji' ? '共绩' : '火山')}无活跃 GPU 任务</div>`;
      } else {
        jobsEl.innerHTML = visibleRows.map((r) => {
          const sKey = r.session ? (liveByName.get(r.session.toLowerCase()) || '') : '';
          const sessHtml = r.session
            ? (sKey
              ? `<button type="button" class="gpu-sess-link" data-gjjump="${esc(sKey)}">@${esc(r.session)}</button>`
              : `<span class="gpu-sess-txt">@${esc(r.session)}</span>`)
            : '<span class="gpu-sess-txt muted">—</span>';
          return `<div class="gpu-job-row">
            <span class="gr-badge cl-${esc(r.cluster)}">${esc(r.clusterLabel)}</span>
            <span class="u-chip ${esc(r.statusCls)}">${esc(r.status)}</span>
            <div class="gjr-main">
              <span class="gjr-name" title="${esc(r.name)}">${esc(r.name)}</span>
              ${r.subId ? `<span class="gjr-sub" title="${esc(r.subId)}">${esc(r.subId)}</span>` : ''}
            </div>
            <span class="gjr-spec">${esc(r.spec)}</span>
            <div class="gjr-sess">${sessHtml}</div>
            <span class="gjr-meta">${esc(r.meta)}</span>
            ${r.leaseId ? `<button type="button" class="btn xs ghost gjr-rel" data-gpurel="${esc(r.leaseId)}" title="释放登记租约">释放</button>` : '<span class="gjr-rel-pad"></span>'}
          </div>`;
        }).join('');
        jobsEl.querySelectorAll('[data-gpurel]').forEach((b) => {
          b.onclick = async () => {
            b.disabled = true;
            try {
              await api('/api/gpu/release', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: b.dataset.gpurel }),
              });
            } catch (err) {
              b.disabled = false;
              alert(err.message);
            }
          };
        });
        jobsEl.querySelectorAll('[data-gjjump]').forEach((b) => {
          b.onclick = () => {
            setMode('sessions');
            selectSessionKey(b.dataset.gjjump);
          };
        });
      }
    }
  }
}

// ---- Actions & Dialog Wiring ----
function fillSessionSelect(el, allowEmpty = true) {
  const opts = state.sessions.map((s) => `<option value="${esc(s.name)}">${esc(s.name)} (${esc((KIND_LABEL[s.kind] || s.kind).toUpperCase())})</option>`).join('');
  el.innerHTML = (allowEmpty ? '<option value="">（未指定）</option>' : '') + opts;
}

async function sendKeys(keys) {
  const s = selectedSession();
  if (!s) return;
  await api(`/api/session/${encodeURIComponent(s.key)}/keys`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }) });
  setTimeout(renderWorkspace, 350);
}

async function stopSession() {
  const s = selectedSession();
  if (!s) return;
  if (state.pendingSend?.key === s.key) state.pendingSend = null;
  const curMarker = latestTurnMarker(getSessionCache(s.key)?.turns || []);
  state.stoppedKeys.set(s.key, { len: state.lastTurnCount.get(s.key) ?? curMarker.len, anchor: curMarker.anchor });
  s.stoppedAt = Date.now();
  if (s.status === 'working') s.status = s.runningTasks > 0 ? 'background' : 'idle';
  state.stopNotice = { key: s.key, at: Date.now(), keyHint: s.kind === 'shell' ? 'Ctrl+C' : 'ESC' };
  state.boostPollUntil = Date.now() + 10000;
  state.lastChatSig = '';
  renderSessions();
  renderWorkspace({ forceScroll: true });
  try {
    await api(`/api/session/${encodeURIComponent(s.key)}/stop`, { method: 'POST' });
    setTimeout(() => renderWorkspace(), 450);
    setTimeout(() => { state.lastChatSig = ''; renderWorkspace(); }, 4100);
  } catch (err) {
    alert(err.message);
  }
}

document.querySelectorAll('#wsSubtabs .subtab').forEach((b) => {
  b.onclick = () => {
    const nextTab = b.dataset.tab;
    if (state.tab === nextTab) return;
    const prevTab = state.tab;
    state.tab = nextTab;
    state.lastChatSig = '';
    document.querySelectorAll('#wsSubtabs .subtab').forEach((x) => x.classList.toggle('active', x === b));
    syncSubtabGlider($('wsSubtabs'));
    renderWorkspace({ forceScroll: true });
    const dir = (SUBTAB_ORDER[nextTab] ?? 0) >= (SUBTAB_ORDER[prevTab] ?? 0) ? 'anim-tab-right' : 'anim-tab-left';
    triggerAnim($('panel'), dir, 240);
    flashPanelScan();
  };
});
$('escBtn').onclick = () => sendKeys(['esc']);
$('stopBtn').onclick = () => { if (!$('stopBtn').disabled) stopSession(); };

function openRenameDialog() {
  const s = selectedSession();
  if (!s) return;
  state.renameTargetKey = s.key;
  $('rnTmux').value = s.tmuxSession || s.name || '';
  const canAgentRename = ['agy', 'dsh', 'claude', 'codex'].includes(s.kind);
  $('rnAgentWrap').style.display = canAgentRename ? '' : 'none';
  $('rnTitle').value = canAgentRename ? (s.title || '') : '';
  $('rnTitle').disabled = s.status === 'working';
  $('rnSyncBtn').disabled = s.status === 'working';
  $('rnBusyHint').style.display = (canAgentRename && s.status === 'working') ? '' : 'none';
  $('renameDialog').showModal();
  setTimeout(() => { $('rnTmux').focus(); $('rnTmux').select(); }, 30);
}
$('renameBtn').onclick = () => openRenameDialog();
$('wsTitle').style.cursor = 'pointer';
$('wsTitle').title = '点击重命名 tmux 会话与内部对话标题';
$('wsTitle').onclick = () => openRenameDialog();
$('rnSyncBtn').onclick = () => { $('rnTitle').value = $('rnTmux').value.trim(); };
$('renameForm').onsubmit = async (e) => {
  e.preventDefault();
  const key = state.renameTargetKey;
  const s = key ? state.sessions.find((x) => x.key === key) : null;
  if (!s) {
    $('renameDialog').close();
    return;
  }
  const tmuxName = $('rnTmux').value.trim();
  const canAgentRename = ['agy', 'dsh', 'claude', 'codex'].includes(s.kind) && s.status !== 'working';
  const rawTitle = canAgentRename ? $('rnTitle').value.trim() : '';
  const curTmux = s.tmuxSession || s.name;
  const sendTmux = tmuxName && tmuxName !== curTmux ? tmuxName : '';
  const sendTitle = rawTitle && rawTitle !== (s.title || '') ? rawTitle : '';
  if (!sendTmux && !sendTitle) {
    $('renameDialog').close();
    return;
  }
  $('rnSubmitBtn').disabled = true;
  $('rnSubmitBtn').textContent = 'SAVING...';
  try {
    const res = await api(`/api/session/${encodeURIComponent(s.key)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmuxName: sendTmux, sessionTitle: sendTitle }),
    });
    if (res.name) s.name = res.name;
    if (res.tmuxSession) s.tmuxSession = res.tmuxSession;
    if (res.title !== undefined) s.title = res.title;
    $('renameDialog').close();
    if (res.warning) alert(res.warning);
    renderSessions();
    renderWorkspace();
  } catch (err) {
    alert(err.message);
  } finally {
    $('rnSubmitBtn').disabled = false;
    $('rnSubmitBtn').textContent = 'SAVE RENAME';
  }
};
$('modelPickBtn').onclick = () => openModelDialog(false);
$('wsModel').style.cursor = 'pointer';
$('wsModel').title = '点击切换模型与思考强度';
$('wsModel').onclick = () => openModelDialog(false);
$('refreshModelsBtn').onclick = () => openModelDialog(true);
$('effortGroup').onclick = (e) => {
  const btn = e.target.closest('.eff-btn');
  if (!btn || btn.disabled) return;
  const s = selectedSession();
  if (!s) return;
  const eff = btn.dataset.eff;
  const agyFam = s.kind === 'agy' ? resolveCurrentAgyFamily(s) : null;
  const variantId = agyFam?.variants.get(eff) || '';
  if (variantId) applyModelSwitch({ model: variantId, label: `${agyFam.family} · ${eff}` });
  else applyModelSwitch({ effort: eff, label: `EFFORT · ${eff.toUpperCase()}` });
};
$('customModelForm').onsubmit = async (e) => {
  e.preventDefault();
  const model = $('customModelInput').value.trim();
  const effort = $('customEffortSelect').value;
  if (!model && !effort) return;
  $('customModelInput').value = '';
  $('modelDialog').close();
  await applyModelSwitch({ model, effort, label: [model, effort].filter(Boolean).join(' · ') });
};
function openKillDialog() {
  const s = selectedSession();
  if (!s || state.killingKeys.has(s.key)) return;
  state.killTargetKey = s.key;
  const fixedId = s.unitId ? `${pad2(s.unitId)} // ` : '';
  $('killTargetName').textContent = `${fixedId}${s.name}`;
  $('killTargetKind').textContent = KIND_LABEL[s.kind] || s.kind;
  $('killTargetKind').className = 'u-chip';
  const dispSt = getDisplayStatus(s);
  $('killTargetStatus').textContent = getDisplayStatusLabel(s);
  $('killTargetStatus').className = `u-chip st-${dispSt}`;
  $('killTargetSub').textContent = [s.cwd, s.title].filter(Boolean).join('  //  ') || `PANE ${s.key}`;
  const isBusy = s.status === 'working' || (s.runningTasks || 0) > 0;
  $('killBusyWarn').style.display = isBusy ? '' : 'none';
  $('killDialog').showModal();
  setTimeout(() => $('confirmKillBtn')?.focus(), 30);
}

async function executeKillSession(s) {
  if (!s || state.killingKeys.has(s.key)) return;
  const orderedBefore = orderedSessions().filter((x) => !state.killingKeys.has(x.key));
  const killedIdx = orderedBefore.findIndex((x) => x.key === s.key);
  const neighbor = orderedBefore[killedIdx + 1] || orderedBefore[killedIdx - 1] || null;
  const wasSelected = state.selectedKey === s.key;

  state.killingKeys.add(s.key);
  const card = $('sessionList')?.querySelector(`.unit-card[data-key="${CSS.escape(s.key)}"]`);
  if (card) {
    if (window.innerWidth <= 920) card.style.maxWidth = `${card.offsetWidth}px`;
    else card.style.maxHeight = `${card.offsetHeight}px`;
    const stEl = card.querySelector('.u-st');
    if (stEl) stEl.textContent = 'OFFLINE';
    void card.offsetWidth;
    card.classList.add('killing');
  }

  const wsEl = $('workspaceEl');
  const fxEl = $('killFxOverlay');
  if (wasSelected && state.mode === 'sessions') {
    const fixedId = s.unitId ? `${pad2(s.unitId)} // ` : '';
    $('killFxSub').textContent = `${fixedId}${s.name} · TMUX SESSION TERMINATED`;
    wsEl?.classList.add('ws-killing');
    fxEl?.classList.add('active');
  }

  try {
    await Promise.all([
      api(`/api/session/${encodeURIComponent(s.key)}/kill`, { method: 'POST' }),
      sleepMs(430),
    ]);
    state.recentlyCreated.delete(s.key);
    state.killingKeys.delete(s.key);
    state.knownUnitKeys.delete(s.key);
    state.sessionCache.delete(s.key);
    state.optimisticQueue.delete(s.key);
    state.drafts.delete(s.key);
    state.councilArmedKeys.delete(s.key);
    const sysPrefix = `${s.key}:`;
    const comPrefix = `com:${sysPrefix}`;
    for (const k of [...state.expandedSysTurns]) {
      if (k.startsWith(sysPrefix) || k.startsWith(comPrefix)) state.expandedSysTurns.delete(k);
    }
    state.stoppedKeys.delete(s.key);
    state.lastTurnCount.delete(s.key);
    state.btw.drafts.delete(s.key);
    state.btw.pendingPrompt.delete(s.key);
    state.sessions = state.sessions.filter((x) => x.key !== s.key);
    if (card?.isConnected) card.remove();
    wsEl?.classList.remove('ws-killing');
    fxEl?.classList.remove('active');

    if (state.selectedKey === s.key) {
      window.PRTSVoice?.stopTts();
      window.PRTSVoice?.cancelVoiceInput();
      closeOutlinePopover?.();
      closeWsMenu?.();
      const nextSel = neighbor && state.sessions.some((x) => x.key === neighbor.key && !x.hidden && !x.isBtwBranch)
        ? neighbor.key
        : (orderedSessions().find((x) => !x.hidden && !x.isBtwBranch)?.key || null);
      state.selectedKey = nextSel;
      state.lastChatSig = '';
      loadSessionDraft(nextSel);
      loadBtwDraft?.(nextSel);
      renderSessions();
      await renderWorkspace({ forceScroll: true });
      renderBtwPane?.({ forceScroll: true });
      if (nextSel) {
        triggerAnim($('panel'), 'anim-unit-up', 250);
        triggerAnim(document.querySelector('.ws-identity'), 'anim-id', 250);
        flashPanelScan();
      }
    } else {
      renderSessions();
    }
  } catch (err) {
    state.recentlyCreated.delete(s.key);
    state.killingKeys.delete(s.key);
    if (card) {
      card.classList.remove('killing');
      card.style.maxHeight = '';
      card.style.maxWidth = '';
    }
    wsEl?.classList.remove('ws-killing');
    fxEl?.classList.remove('active');
    renderSessions();
    alert(err.message);
  }
}

$('killBtn').onclick = () => openKillDialog();
$('killForm').onsubmit = async (e) => {
  e.preventDefault();
  const key = state.killTargetKey;
  state.killTargetKey = null;
  const target = key ? state.sessions.find((x) => x.key === key) : null;
  $('killDialog').close();
  if (target) await executeKillSession(target);
};
$('logoutBtn').onclick = async () => { await fetch('/auth/logout', { method: 'POST' }); location.reload(); };

$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const s = selectedSession();
  const text = $('input').value.trim();
  if (!s || !text) return;
  // Local /btw or /fork slash shortcut: fork a native branch session directly into the same Project (no split-screen)!
  const btwCmd = text.match(/^\/(?:btw|fork)(?:\s+([\s\S]*))?$/i);
  if (btwCmd) {
    state.drafts.delete(s.key);
    state.councilArmedKeys.delete(s.key);
    $('input').value = '';
    resizeComposerInput($('input'));
    syncCouncilButton(s);
    const q = (btwCmd[1] || '').trim();
    forkSessionInProject(s, { prompt: q });
    return;
  }
  // Local /handoff slash shortcut: open Long-Session Handoff modal without polluting main transcript!
  if (/^\/handoff(?:\s|$)/i.test(text)) {
    state.drafts.delete(s.key);
    state.councilArmedKeys.delete(s.key);
    $('input').value = '';
    resizeComposerInput($('input'));
    syncCouncilButton(s);
    projectWs?.openHandoffDialog(s);
    return;
  }
  const useCouncil = Boolean(state.councilArmedKeys.has(s.key) && canUseCouncilButton(s));
  state.councilArmedKeys.delete(s.key);
  window.PRTSVoice?.stopTts();
  window.PRTSVoice?.cancelVoiceInput();
  state.drafts.delete(s.key);
  $('input').value = '';
  resizeComposerInput($('input'));
  state.stoppedKeys.delete(s.key);
  state.stopNotice = null;
  s.stoppedAt = 0;

  // Instant 0ms optimistic Candidate Queue entry until server /send responds
  const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const willWait = s.status === 'working' || s.status === 'blocked' || getEffectiveQueue(s).some((x) => x.state === 'queued');
  const optList = state.optimisticQueue.get(s.key) || [];
  optList.push({ id: optId, text, council: useCouncil, state: willWait ? 'queued' : 'injected', createdAt: Date.now(), injectedAt: willWait ? 0 : Date.now() });
  state.optimisticQueue.set(s.key, optList);

  renderSessions();
  renderQueueTray(s);
  syncStopButton(s);
  if (!willWait && state.tab === 'chat') {
    const c = getSessionCache(s.key);
    if (c.turns) paintChat(s, c.turns, c.dialog, { forceScroll: true });
  }

  try {
    const res = await api(`/api/session/${encodeURIComponent(s.key)}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(useCouncil ? { text, council: true } : { text }),
    });
    const rem = (state.optimisticQueue.get(s.key) || []).filter((x) => x.id !== optId);
    if (rem.length) state.optimisticQueue.set(s.key, rem);
    else state.optimisticQueue.delete(s.key);
    const liveSess = state.sessions.find((x) => x.key === s.key) || s;
    if (Array.isArray(res.pendingQueue)) {
      liveSess.pendingQueue = res.pendingQueue;
      liveSess.queuePaused = Boolean(res.queuePaused);
    }
    state.boostPollUntil = Date.now() + 60000;
    renderSessions();
    const cur = selectedSession();
    renderQueueTray(cur);
    syncStopButton(cur);
    if (cur && cur.key === s.key && state.tab === 'chat') {
      const c = getSessionCache(cur.key);
      if (c.turns) paintChat(cur, c.turns, c.dialog, { forceScroll: !res.queued });
    }
    setTimeout(() => renderWorkspace({ forceScroll: !res.queued }), 650);
  } catch (err) {
    const rem = (state.optimisticQueue.get(s.key) || []).filter((x) => x.id !== optId);
    if (rem.length) state.optimisticQueue.set(s.key, rem);
    else state.optimisticQueue.delete(s.key);
    // Restore unsent text to the session's draft so a transient error never loses user input.
    if (useCouncil) state.councilArmedKeys.add(s.key);
    if (state.selectedKey === s.key) {
      const inp = $('input');
      if (inp && !inp.value.trim()) {
        inp.value = text;
        saveSessionDraft(s.key);
        resizeComposerInput(inp);
      }
    } else if (!state.drafts.has(s.key)) {
      state.drafts.set(s.key, text);
    }
    renderSessions();
    const cur = selectedSession();
    renderQueueTray(cur);
    syncStopButton(cur);
    if (cur && cur.key === s.key && state.tab === 'chat') {
      const c = getSessionCache(cur.key);
      if (c.turns) paintChat(cur, c.turns, c.dialog);
    }
    alert(err.message);
  }
};
if ($('councilSendBtn')) {
  $('councilSendBtn').onclick = () => {
    const s = selectedSession();
    if (!canUseCouncilButton(s)) return;
    if (state.councilArmedKeys.has(s.key)) state.councilArmedKeys.delete(s.key);
    else state.councilArmedKeys.add(s.key);
    syncStopButton(s);
    $('input')?.focus();
  };
}
$('input').addEventListener('input', () => {
  const el = $('input');
  const key = state.selectedKey;
  const hadDraft = key ? state.drafts.has(key) : false;
  saveSessionDraft(key);
  resizeComposerInput(el);
  syncCouncilButton(selectedSession());
  const hasDraft = key ? state.drafts.has(key) : false;
  if (hadDraft !== hasDraft) renderSessions();
});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('input').value && !$('stopBtn').disabled) {
    const anyPopover = state.quotaOpen
      || ($('outlinePopover') && $('outlinePopover').style.display !== 'none')
      || ($('hiddenPopover') && $('hiddenPopover').style.display !== 'none')
      || ($('wsMenuPopover') && $('wsMenuPopover').style.display !== 'none');
    if (anyPopover) return;
    e.preventDefault();
    stopSession();
  }
});

// ---- Mobile Workspace Action Popover (⋯) ----
function closeWsMenu() {
  const pop = $('wsMenuPopover');
  if (pop) pop.style.display = 'none';
}

function positionWsMenu() {
  const pop = $('wsMenuPopover');
  const btn = $('wsMenuBtn');
  if (!pop || !btn || pop.style.display === 'none') return;
  const r = btn.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 220, Math.round(r.bottom + 6));
  const right = Math.max(8, Math.round(window.innerWidth - r.right));
  pop.style.top = `${Math.max(8, top)}px`;
  pop.style.right = `${right}px`;
}

function syncWsMenuMeta() {
  const s = selectedSession();
  if (!s) return;
  const fixedId = s.unitId ? `${pad2(s.unitId)} // ` : '';
  $('wsmTitle').textContent = `${fixedId}${s.name} · ${(KIND_LABEL[s.kind] || s.kind).toUpperCase()}`;
  $('wsmSub').textContent = [s.model, s.cwd, s.title].filter(Boolean).join(' · ');
  const hlOpen = document.documentElement.classList.contains('mobile-hl-open');
  const stEl = $('wsmHlState');
  if (stEl) {
    stEl.textContent = hlOpen ? 'ON' : 'OFF';
    stEl.classList.toggle('on', hlOpen);
  }
  const hlRow = $('wsmHlToggle');
  if (hlRow) hlRow.style.display = state.tab === 'chat' ? '' : 'none';
  const olCnt = $('wsmOutlineCnt');
  const turnsLen = getSessionCache(s.key)?.turns?.length || 0;
  if (olCnt) olCnt.textContent = String(turnsLen);
  const olRow = $('wsmOutline');
  if (olRow) olRow.style.display = state.tab === 'chat' ? '' : 'none';
  const superLabel = $('wsmSuperadminLabel');
  if (superLabel) superLabel.textContent = s.isSuperadmin ? 'SUPER // 取消超管' : 'SUPER // 设为超管';
}

if ($('wsMenuBtn')) {
  $('wsMenuBtn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('wsMenuPopover');
    const willOpen = pop.style.display === 'none';
    if (willOpen) {
      syncWsMenuMeta();
      pop.style.display = '';
      positionWsMenu();
    } else {
      closeWsMenu();
    }
  };
  if ($('wsmHandoff')) $('wsmHandoff').onclick = () => { closeWsMenu(); const s = selectedSession(); if (s) projectWs?.openHandoffDialog(s); };
  if ($('wsmMoveProject')) $('wsmMoveProject').onclick = () => { closeWsMenu(); const s = selectedSession(); if (s) projectWs?.openMoveProjectDialog(s); };
  if ($('wsmSuperadmin')) $('wsmSuperadmin').onclick = async () => {
    closeWsMenu();
    const s = selectedSession();
    if (!s) return;
    const next = !s.isSuperadmin;
    const tip = next
      ? `确认将会话「${s.name}」设为超级管理员？\n\n超管可跨项目执行 ls --all / team.* / peek / send / keys / gpu.* 等运维操作，但必须通过 /proc 祖先进程校验，普通会话无法伪造。`
      : `确认取消会话「${s.name}」的超级管理员授权？取消后立即恢复严格项目隔离。`;
    if (!window.confirm(tip)) return;
    try {
      const out = await api(`/api/session/${encodeURIComponent(s.key)}/superadmin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      s.isSuperadmin = Boolean(out?.isSuperadmin ?? next);
      renderSessions();
      renderWorkspace();
      syncWsMenuMeta();
    } catch (err) {
      alert(err.message || String(err));
    }
  };
  if ($('wsmOutline')) $('wsmOutline').onclick = (e) => { e.stopPropagation(); closeWsMenu(); openOutlinePopover($('wsMenuBtn')); };
  $('wsmHlToggle').onclick = () => {
    document.documentElement.classList.toggle('mobile-hl-open');
    syncWsMenuMeta();
    closeWsMenu();
  };
  $('wsmRename').onclick = () => { closeWsMenu(); $('renameBtn')?.click(); };
  if ($('wsmHide')) $('wsmHide').onclick = () => { closeWsMenu(); hideCurrentSession(); };
  $('wsmEsc').onclick = () => { closeWsMenu(); $('escBtn')?.click(); };
  $('wsmKill').onclick = () => { closeWsMenu(); $('killBtn')?.click(); };
  document.addEventListener('click', (e) => {
    const pop = $('wsMenuPopover');
    if (!pop || pop.style.display === 'none') return;
    if (!pop.contains(e.target) && e.target !== $('wsMenuBtn')) closeWsMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWsMenu();
  });
  window.addEventListener('resize', () => {
    positionWsMenu();
    syncStopButton(selectedSession());
  });
}

const DEPLOY_HISTORY_AGENTS = new Set(['agy', 'codex', 'claude', 'dsh']);
const DEPLOY_CONTINUE_AGENTS = new Set(['agy', 'codex', 'claude', 'dsh', 'pi']);
const DEPLOY_PAGE_SIZE = 50;

const deployState = {
  agent: 'agy',
  mode: 'new', // 'new' | 'last' | 'resume'
  selected: null, // conversation object
  items: [],
  total: 0,
  hasMore: false,
  loading: false,
  q: '',
  reqSeq: 0,
  customCwd: '~',
  searchTimer: null,
};

function shortDeployPath(p) {
  const s = String(p || '');
  return s.replace(/^\/home\/[^/]+/, '~').replace(/^\/Users\/[^/]+/, '~') || '~';
}

function fmtDeployTime(ms) {
  const ts = Number(ms) || 0;
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d前`;
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function syncDeployControls() {
  const { agent, mode, selected, total } = deployState;
  const hasHistory = DEPLOY_HISTORY_AGENTS.has(agent);
  const hasContinue = DEPLOY_CONTINUE_AGENTS.has(agent);

  $('fAgent').value = agent;
  $('fResume').value = mode === 'resume' && selected
    ? `${selected.agent}:${selected.id}`
    : (mode === 'last' && hasContinue ? 'last' : 'new');

  $('deployAgentBar').querySelectorAll('.deploy-agent-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.agent === agent);
  });

  $('deployModeSection').style.display = (hasHistory || hasContinue) ? '' : 'none';
  $('deployArchiveWrap').style.display = hasHistory ? '' : 'none';

  $('deployModeBar').querySelectorAll('.deploy-mode-btn').forEach((btn) => {
    const m = btn.dataset.mode;
    if (m === 'last') btn.style.display = hasContinue ? '' : 'none';
    if (m === 'resume') {
      btn.style.display = hasHistory ? '' : 'none';
      btn.textContent = total > 0 ? `ARCHIVE // 历史恢复 (${total})` : 'ARCHIVE // 历史恢复';
    }
    btn.classList.toggle('active', m === mode);
  });

  const banner = $('deploySelectedBanner');
  if (mode === 'resume' && selected) {
    banner.style.display = '';
    banner.innerHTML = `<span class="deploy-selected-text">RESUME // <strong>${esc(selected.title)}</strong> · ${esc(shortDeployPath(selected.cwd))}</span>`
      + '<button type="button" class="btn ghost xs" id="deployClearSel">取消选择</button>';
    const clr = $('deployClearSel');
    if (clr) clr.onclick = () => {
      deployState.selected = null;
      deployState.mode = 'new';
      $('fCwd').value = deployState.customCwd || '~';
      syncDeployControls();
      renderDeployArchiveList();
    };
    $('fCwd').value = selected.cwd || '~';
    $('fCwd').readOnly = true;
    $('fCwdHint').textContent = '由所选历史自动锁定';
  } else {
    banner.style.display = 'none';
    banner.innerHTML = '';
    if ($('fCwd').readOnly) $('fCwd').value = deployState.customCwd || '~';
    $('fCwd').readOnly = false;
    $('fCwdHint').textContent = mode === 'last' ? '将恢复此目录最近对话' : '';
  }

  const submitBtn = $('deploySubmitBtn');
  if (mode === 'resume') {
    submitBtn.disabled = !selected;
    submitBtn.textContent = selected ? 'RESUME ARCHIVE & LINK' : '请先选择历史对话';
  } else if (mode === 'last') {
    submitBtn.disabled = false;
    submitBtn.textContent = 'CONTINUE LAST & LINK';
  } else {
    submitBtn.disabled = false;
    submitBtn.textContent = 'DEPLOY & LINK';
  }
}

function renderDeployArchiveList() {
  const listEl = $('deployArchiveList');
  const countEl = $('deployArchiveCount');
  const { agent, items, total, hasMore, loading, selected, q } = deployState;

  if (!DEPLOY_HISTORY_AGENTS.has(agent)) {
    countEl.textContent = '';
    listEl.innerHTML = '';
    return;
  }

  if (loading && !items.length) {
    countEl.textContent = 'LOADING...';
    listEl.innerHTML = `<div class="deploy-archive-empty">正在读取 ${(KIND_LABEL[agent] || agent).toUpperCase()} 历史对话...</div>`;
    return;
  }

  countEl.textContent = q
    ? `匹配 ${items.length} / ${total} 条`
    : `已显示 ${items.length} / 共 ${total} 条`;

  if (!items.length) {
    listEl.innerHTML = `<div class="deploy-archive-empty">${q ? '没有匹配的历史对话' : `暂无可恢复的 ${(KIND_LABEL[agent] || agent).toUpperCase()} 历史对话`}</div>`;
    return;
  }

  const selId = selected && selected.agent === agent ? selected.id : '';
  const rowsHtml = items.map((c, idx) => {
    const isSel = selId === c.id;
    const title = String(c.title || '(未命名)').trim();
    const preview = String(c.lastPrompt || '').replace(/\s+/g, ' ').trim();
    const showPreview = preview && preview !== title && !title.startsWith(preview.slice(0, 24));
    const stepUnit = c.agent === 'dsh' ? '轮' : 'steps';
    const stepBadge = c.steps > 0 ? `<span class="deploy-item-steps">${c.steps} ${stepUnit}</span>` : '';
    const ago = fmtDeployTime(c.updatedAt);
    return `<button type="button" class="deploy-archive-item${isSel ? ' selected' : ''}" data-idx="${idx}" title="${esc(title)}\n${esc(c.cwd || '')}">`
      + `<div class="deploy-item-top"><span class="deploy-item-title">${esc(title)}</span><span class="deploy-item-right">${stepBadge}<span>${esc(ago)}</span></span></div>`
      + (showPreview ? `<div class="deploy-item-preview">${esc(preview.slice(0, 110))}</div>` : '')
      + `<div class="deploy-item-meta"><span class="deploy-item-cwd">${esc(shortDeployPath(c.cwd))}</span><span class="deploy-item-id">${esc(c.id.slice(0, 10))}</span></div>`
      + '</button>';
  }).join('');

  const remaining = Math.max(0, total - items.length);
  const moreHtml = hasMore
    ? `<button type="button" class="deploy-load-more" id="deployLoadMore" ${loading ? 'disabled' : ''}>${loading ? 'LOADING...' : `LOAD MORE (+${Math.min(DEPLOY_PAGE_SIZE, remaining)} · 剩余 ${remaining} 条)`}</button>`
    : '';

  listEl.innerHTML = rowsHtml + moreHtml;

  listEl.querySelectorAll('.deploy-archive-item').forEach((btn) => {
    btn.onclick = () => {
      const item = deployState.items[Number(btn.dataset.idx)];
      if (!item) return;
      if (deployState.selected?.id === item.id && deployState.mode === 'resume') {
        deployState.selected = null;
        deployState.mode = 'new';
      } else {
        if (!$('fCwd').readOnly) deployState.customCwd = $('fCwd').value.trim() || '~';
        deployState.selected = item;
        deployState.mode = 'resume';
      }
      syncDeployControls();
      renderDeployArchiveList();
    };
  });

  const moreBtn = $('deployLoadMore');
  if (moreBtn) moreBtn.onclick = () => loadDeployHistory({ append: true });
}

async function loadDeployHistory({ append = false } = {}) {
  const { agent, q } = deployState;
  if (!DEPLOY_HISTORY_AGENTS.has(agent)) {
    deployState.items = [];
    deployState.total = 0;
    deployState.hasMore = false;
    deployState.loading = false;
    syncDeployControls();
    renderDeployArchiveList();
    return;
  }
  const offset = append ? deployState.items.length : 0;
  const seq = ++deployState.reqSeq;
  deployState.loading = true;
  if (!append) deployState.items = [];
  renderDeployArchiveList();
  try {
    const params = new URLSearchParams({
      agent,
      limit: String(DEPLOY_PAGE_SIZE),
      offset: String(offset),
    });
    if (q) params.set('q', q);
    const data = await api(`/api/history?${params.toString()}`);
    if (seq !== deployState.reqSeq) return;
    const list = Array.isArray(data.conversations) ? data.conversations : [];
    deployState.items = append ? [...deployState.items, ...list] : list;
    deployState.total = typeof data.total === 'number' ? data.total : deployState.items.length;
    deployState.hasMore = Boolean(data.hasMore);
  } catch (err) {
    if (seq !== deployState.reqSeq) return;
    if (!append) {
      deployState.items = [];
      deployState.total = 0;
      deployState.hasMore = false;
    }
    $('deployArchiveList').innerHTML = `<div class="deploy-archive-empty">加载历史失败：${esc(err.message)}</div>`;
    deployState.loading = false;
    syncDeployControls();
    return;
  }
  deployState.loading = false;
  syncDeployControls();
  renderDeployArchiveList();
}

function selectDeployAgent(agent) {
  clearTimeout(deployState.searchTimer);
  deployState.agent = agent;
  try { localStorage.setItem('fmux_deploy_agent', agent); } catch {}
  deployState.mode = 'new';
  deployState.selected = null;
  deployState.items = [];
  deployState.total = 0;
  deployState.hasMore = false;
  deployState.q = '';
  $('deploySearch').value = '';
  syncDeployControls();
  loadDeployHistory({ append: false });
}

$('deployModeBar').querySelectorAll('.deploy-mode-btn').forEach((btn) => {
  btn.onclick = () => {
    const m = btn.dataset.mode;
    if (m === 'last' && !DEPLOY_CONTINUE_AGENTS.has(deployState.agent)) return;
    if (m === 'resume' && !DEPLOY_HISTORY_AGENTS.has(deployState.agent)) return;
    deployState.mode = m;
    if (m !== 'resume') deployState.selected = null;
    syncDeployControls();
    renderDeployArchiveList();
    if (m === 'resume') $('deploySearch').focus();
  };
});

$('deploySearch').addEventListener('input', () => {
  const val = $('deploySearch').value.trim();
  clearTimeout(deployState.searchTimer);
  deployState.searchTimer = setTimeout(() => {
    deployState.q = val;
    loadDeployHistory({ append: false });
  }, 180);
});

$('deployHistoryRefresh').onclick = () => loadDeployHistory({ append: false });

$('fCwd').addEventListener('input', () => {
  if (!$('fCwd').readOnly) deployState.customCwd = $('fCwd').value.trim() || '~';
});

$('newBtn').onclick = () => {
  const agentList = state.agents.length ? state.agents : ['agy', 'codex', 'claude', 'dsh', 'pi', 'shell'];
  let initialAgent = 'agy';
  try {
    const saved = localStorage.getItem('fmux_deploy_agent');
    if (saved && agentList.includes(saved)) initialAgent = saved;
    else if (!agentList.includes(initialAgent)) initialAgent = agentList[0];
  } catch {
    if (!agentList.includes(initialAgent)) initialAgent = agentList[0];
  }

  $('deployAgentBar').innerHTML = agentList
    .map((a) => `<button type="button" class="deploy-agent-btn" data-agent="${esc(a)}">${esc((KIND_LABEL[a] || a).toUpperCase())}</button>`)
    .join('');
  $('deployAgentBar').querySelectorAll('.deploy-agent-btn').forEach((btn) => {
    btn.onclick = () => selectDeployAgent(btn.dataset.agent);
  });

  deployState.customCwd = '~';
  $('fCwd').readOnly = false;
  $('fCwd').value = '~';
  $('fName').value = '';
  $('fPrompt').value = '';

  $('newDialog').showModal();
  selectDeployAgent(initialAgent);
};

$('newForm').onsubmit = async (e) => {
  e.preventDefault();
  if (deployState.mode === 'resume' && !deployState.selected) return;
  const submitBtn = $('deploySubmitBtn');
  submitBtn.disabled = true;
  try {
    const created = await api('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resume: $('fResume').value,
        agent: $('fAgent').value,
        cwd: $('fCwd').value.trim() || '~',
        name: $('fName').value.trim(),
        prompt: $('fPrompt').value.trim(),
        yolo: true,
        attach: false,
      }),
    });
    // Immediately upsert the newly created session into state.sessions and guard it against
    // any stale in-flight SSE state frame so renderSessions() NEVER drops selection back to #01.
    if (created && created.key) {
      state.killingKeys.delete(created.key);
      state.recentlyCreated.set(created.key, { session: created, until: Date.now() + 5000 });
      const idx = state.sessions.findIndex((x) => x.key === created.key);
      if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...created };
      else state.sessions = [...state.sessions, created];
    }
    saveSessionDraft(state.selectedKey);
    saveBtwDraft?.(state.selectedKey);
    projectWs?.closeProjectHub();
    state.selectedKey = created.key;
    state.lastChatSig = '';
    loadSessionDraft(created.key);
    loadBtwDraft?.(created.key);
    $('newDialog').close();
    if (state.mode !== 'sessions') {
      setMode('sessions');
    } else {
      renderSessions();
      renderWorkspace({ forceScroll: true });
    }
    renderBtwPane?.({ forceScroll: true });
    const newCard = $('sessionList')?.querySelector(`.unit-card[data-key="${CSS.escape(created.key)}"]`);
    if (newCard) newCard.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  } catch (err) {
    alert(err.message);
  } finally {
    syncDeployControls();
  }
};

$('pollGpuBtn').onclick = () => api('/api/gpu/poll', { method: 'POST' });
$('gpuClusterTabs')?.querySelectorAll('[data-cluster]').forEach((b) => {
  b.onclick = () => {
    const next = b.dataset.cluster;
    if (state.gpuClusterFilter === next) return;
    const prev = state.gpuClusterFilter;
    state.gpuClusterFilter = next;
    renderGpu();
    const dir = (CLUSTER_ORDER[next] ?? 0) >= (CLUSTER_ORDER[prev] ?? 0) ? 'anim-tab-right' : 'anim-tab-left';
    const panel = $('gpuJobsPanel');
    if (panel) triggerAnim(panel, dir, 200);
  };
});
$('gpuCluster').onchange = () => {
  const c = $('gpuCluster').value;
  $('gpuHost').value = c === 'gongji' ? 'tj1q' : c === 'volc' ? 'cn-beijing' : c === 'hetao' ? 'p18-eacv' : c === 'huawei' ? 'huawei-eacv' : 'local';
  $('gpuIds').value = c === 'local' ? '0' : '8';
  if (c === 'huawei') {
    $('gpuModel').value = 'Ascend 910C';
  } else if ($('gpuModel').value === 'Ascend 910C') {
    $('gpuModel').value = '';
  }
};
if ($('copyGpuCli')) {
  $('copyGpuCli').onclick = () => {
    copyPlainText('fmuxctl gpu register --cluster local --gpus 0 --session <session> --task "<task>"');
    $('copyGpuCli').textContent = 'COPIED';
    setTimeout(() => { $('copyGpuCli').textContent = 'COPY CLI'; }, 1200);
  };
}
$('addGpuBtn').onclick = () => { fillSessionSelect($('gpuSess'), true); $('gpuDialog').showModal(); };
$('gpuForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('/api/gpu/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cluster: $('gpuCluster').value,
        jobId: $('gpuJobId').value.trim(),
        host: $('gpuHost').value.trim(),
        gpus: $('gpuIds').value.trim(),
        session: $('gpuSess').value,
        model: $('gpuModel').value.trim(),
        task: $('gpuTask').value.trim(),
        memoryGb: $('gpuMem').value ? Number($('gpuMem').value) : null,
        ttlMinutes: Number($('gpuTtl').value || 0),
      }),
    });
    $('gpuForm').reset();
    $('gpuDialog').close();
  } catch (err) { alert(err.message); }
};

let sseSource = null;
let sseReconnectTimer = null;
let sseBackoffMs = 1500;

function scheduleSseReconnect() {
  if (sseReconnectTimer) return;
  const delay = sseBackoffMs;
  sseBackoffMs = Math.min(15000, Math.round(sseBackoffMs * 1.8));
  sseReconnectTimer = setTimeout(async () => {
    sseReconnectTimer = null;
    try {
      const r = await fetch('/auth/me', { cache: 'no-store' });
      if (r.status === 401) { location.reload(); return; }
      if (!r.ok) { scheduleSseReconnect(); return; }
    } catch {
      scheduleSseReconnect();
      return;
    }
    connectSSE();
  }, delay);
}

function connectSSE() {
  if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
  if (sseSource) { try { sseSource.close(); } catch {} sseSource = null; }
  const es = new EventSource('/api/events');
  sseSource = es;
  es.onopen = () => {
    if (sseSource !== es) return;
    sseBackoffMs = 1500;
    state.sseConnected = true;
    $('sseDot')?.classList.add('ok');
    $('headerLinkDot')?.classList.add('ok');
    if ($('linkText')) $('linkText').textContent = 'ONLINE';
  };
  es.onerror = () => {
    if (sseSource !== es) return;
    state.sseConnected = false;
    $('sseDot')?.classList.remove('ok');
    $('headerLinkDot')?.classList.remove('ok');
    if ($('linkText')) $('linkText').textContent = 'RECONNECTING';
    if (es.readyState === EventSource.CLOSED) {
      try { es.close(); } catch {}
      sseSource = null;
      scheduleSseReconnect();
    }
  };
  es.addEventListener('state', (e) => {
    if (sseSource !== es) return;
    sseBackoffMs = 1500;
    state.sseConnected = true;
    const data = JSON.parse(e.data);
    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    const now = Date.now();
    const merged = [...incoming];
    for (const [k, entry] of state.recentlyCreated) {
      if (incoming.some((x) => x.key === k) || now >= entry.until || state.killingKeys.has(k)) {
        state.recentlyCreated.delete(k);
      } else {
        merged.push(entry.session);
      }
    }
    state.sessions = merged;
    if (Array.isArray(data.projects)) state.projects = data.projects;
    if (data.teams && typeof data.teams === 'object') {
      const prevTeams = state.teams || {};
      const nextTeams = {};
      for (const [pid, incomingTeam] of Object.entries(data.teams)) {
        const prev = prevTeams[pid];
        if (incomingTeam?.summaryOnly && prev && !prev.summaryOnly) {
          nextTeams[pid] = {
            ...prev,
            configured: incomingTeam.configured,
            supervisorId: incomingTeam.supervisorId,
            supervisorKey: incomingTeam.supervisorKey,
            supervisorName: incomingTeam.supervisorName,
            autoDispatch: incomingTeam.autoDispatch,
            autoCouncil: incomingTeam.autoCouncil,
            autoCouncilMode: incomingTeam.autoCouncilMode,
            reviewerModel: incomingTeam.reviewerModel,
            codexReviewerEnabled: incomingTeam.codexReviewerEnabled,
            codexReviewerModel: incomingTeam.codexReviewerModel,
            councilMaxRounds: incomingTeam.councilMaxRounds,
            openCouncilCount: incomingTeam.openCouncilCount,
            escalatedCouncilCount: incomingTeam.escalatedCouncilCount,
            pendingEscalationCount: incomingTeam.pendingEscalationCount,
            taskCounts: incomingTeam.taskCounts,
            supervisorDrift: incomingTeam.supervisorDrift ?? null,
            autorun: incomingTeam.autorun ?? prev.autorun,
            _summaryRev: incomingTeam.rev,
          };
        } else {
          nextTeams[pid] = incomingTeam;
        }
      }
      state.teams = nextTeams;
    }
    state.status = data.status || null;
    state.agents = data.agents || [];
    if (data.ops) state.ops = data.ops;
    if (data.gpu) state.gpu = data.gpu;
    if (data.quota) state.quota = data.quota;
    if (typeof data.keyResultsVersion === 'number') state.keyResultsVersion = data.keyResultsVersion;
    if (data.keyResultCounts) state.keyResultCounts = data.keyResultCounts;
    if (data.voice) window.PRTSVoice?.setStatus(data.voice);
    if (data.user) state.user = data.user;
    if (data.authMode) state.authMode = data.authMode;
    if (data.wallpaperVersion !== undefined && data.wallpaperVersion !== state.wp.version) {
      applyWallpaper(data.wallpaperVersion);
    }
    window.FMUX_KR?.syncState?.(state);
    renderSessions();
    if (state.mode === 'sessions') renderWorkspace();
    else if (state.mode === 'gpu') renderGpu();
    noteBootSseReady();
  });
}

setInterval(() => {
  if (state.mode === 'sessions') {
    if (Date.now() - state.lastWsFetchAt < 1800) return;
    const s = selectedSession();
    if (!s) return;
    if (state.tab === 'term' || (state.tab === 'tasks' && s.runningTasks > 0)) renderWorkspace();
    else if (state.tab === 'chat' && (!state.sseConnected || s.status === 'working' || Date.now() < state.boostPollUntil)) renderWorkspace();
  }
}, 2500);

// ---- In-App PRTS File, Media, Image Lightbox & Directory Viewer ----
let fileModalState = null;

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderCodeLines(text, lineStart = 0, lineEnd = 0) {
  const lines = String(text || '').split('\n');
  const html = lines.map((ln, idx) => {
    const num = idx + 1;
    const isHl = lineStart > 0 && num >= lineStart && num <= (lineEnd || lineStart);
    return `<div class="fm-line${isHl ? ' hl' : ''}" data-ln="${num}"><span class="fm-ln">${num}</span><span class="fm-lc">${esc(ln)}</span></div>`;
  }).join('');
  return `<div class="fm-code">${html}</div>`;
}

function renderFileModalContent(meta, { mode = 'rendered' } = {}) {
  const body = $('fileModalBody');
  const modeBtn = $('fmModeBtn');
  modeBtn.style.display = (meta.kind === 'markdown' || meta.kind === 'html') ? '' : 'none';
  if (meta.kind === 'markdown') modeBtn.textContent = mode === 'source' ? 'RENDERED' : 'SOURCE';
  else if (meta.kind === 'html') modeBtn.textContent = mode === 'source' ? 'PREVIEW' : 'SOURCE';

  if (meta.kind === 'image') {
    body.innerHTML = `<div class="fm-media-stage"><img id="fmImgEl" class="fm-img" src="${esc(meta.rawUrl)}" alt="${esc(meta.name)}" title="点击切换原始尺寸缩放" /><div class="fm-meta">点击图片切换 100% 缩放 · 右上角可新标签打开或下载</div></div>`;
    const img = $('fmImgEl');
    if (img) img.onclick = () => img.classList.toggle('zoomed');
    return;
  }
  if (meta.kind === 'video') {
    body.innerHTML = `<div class="fm-media-stage"><video class="fm-video" controls autoplay playsinline preload="metadata" src="${esc(meta.rawUrl)}"></video></div>`;
    return;
  }
  if (meta.kind === 'audio') {
    body.innerHTML = `<div class="fm-media-stage"><audio controls autoplay src="${esc(meta.rawUrl)}" style="width:min(520px,95%)"></audio></div>`;
    return;
  }
  if (meta.kind === 'pdf') {
    body.innerHTML = `<iframe class="fm-pdf" src="${esc(meta.rawUrl)}" title="${esc(meta.name)}"></iframe>`;
    return;
  }
  if (meta.kind === 'dir') {
    const rows = [];
    if (meta.parent) {
      rows.push(`<button type="button" class="fm-dir-row" data-dir-open="${esc(meta.parent)}"><span class="fm-dir-name">📁 .. (上级目录)</span><span class="fm-dir-size">DIR</span></button>`);
    }
    for (const ent of meta.entries || []) {
      const ico = ent.isDir ? '📁' : ent.kind === 'image' ? '🖼' : ent.kind === 'video' ? '▶' : ent.kind === 'pdf' ? '📕' : '📄';
      rows.push(`<button type="button" class="fm-dir-row" data-dir-open="${esc(ent.path)}"><span class="fm-dir-name">${ico} ${esc(ent.name)}</span><span class="fm-dir-size">${ent.isDir ? 'DIR' : fmtBytes(ent.size)}</span></button>`);
    }
    body.innerHTML = `<div class="fm-dir-list">${rows.join('') || '<div class="empty"><strong>EMPTY DIRECTORY</strong></div>'}</div>`;
    body.querySelectorAll('[data-dir-open]').forEach((btn) => {
      btn.onclick = () => openFilePreview({ filePath: btn.dataset.dirOpen });
    });
    return;
  }
  if (meta.kind === 'html' && mode !== 'source') {
    body.innerHTML = `<div class="fm-banner"><span>HTML 页面预览（支持沙箱预览或右上角新标签完整打开）</span><a class="btn xs cyan" href="${esc(meta.rawUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">OPEN FULL PAGE ↗</a></div><iframe class="fm-pdf" sandbox="allow-scripts allow-forms" src="${esc(meta.rawUrl)}" title="${esc(meta.name)}"></iframe>`;
    return;
  }
  if (meta.kind === 'markdown' && mode !== 'source') {
    const trunc = meta.truncated ? '<div class="fm-banner"><span>文件较大，仅展示前 512 KB；点右上角 OPEN TAB / DOWNLOAD 查看完整文件</span></div>' : '';
    body.innerHTML = `${trunc}<div class="fm-md msg-bot-body">${renderMarkdown(meta.text || '', 0, { cwd: meta.dir || '' })}</div>`;
    wireTurnButtons(body);
    return;
  }
  if (meta.kind === 'markdown' || meta.kind === 'text' || meta.kind === 'html') {
    const trunc = meta.truncated ? '<div class="fm-banner"><span>文件较大，仅展示前 512 KB；点右上角 OPEN TAB / DOWNLOAD 查看完整文件</span></div>' : '';
    body.innerHTML = `${trunc}${renderCodeLines(meta.text || '', meta.lineStart || 0, meta.lineEnd || 0)}`;
    if (meta.lineStart > 0) {
      const targetLine = body.querySelector(`.fm-line[data-ln="${meta.lineStart}"]`);
      if (targetLine) targetLine.scrollIntoView({ block: 'center' });
    }
    return;
  }
  body.innerHTML = `<div class="empty"><strong>BINARY FILE // ${esc(meta.name)}</strong>${fmtBytes(meta.size)} · ${esc(meta.mime || 'application/octet-stream')}<div style="margin-top:14px"><a class="btn cyan" href="${esc(meta.downloadUrl || meta.rawUrl)}" style="text-decoration:none">DOWNLOAD FILE ⬇</a></div></div>`;
}

let fileReqSeq = 0;
async function openFilePreview({ filePath = '', cwd = '', lineStart = 0, lineEnd = 0, imgSrc = '', alt = '', sourceTurn = null } = {}) {
  const dlg = $('fileModal');
  if (!dlg) return;
  const reqId = ++fileReqSeq;
  if (!dlg.open) dlg.showModal();
  $('fmModeBtn').style.display = 'none';
  if ($('fmSaveKrBtn')) {
    const hasSess = Boolean(selectedSession());
    $('fmSaveKrBtn').style.display = hasSess ? '' : 'none';
    $('fmSaveKrBtn').disabled = true;
  }

  // External remote image lightbox (no server fetch needed)
  if (!filePath && imgSrc) {
    const name = alt || imgSrc.split('/').pop()?.split('?')[0] || 'IMAGE';
    $('fmTitle').textContent = `🖼 ${name}`;
    $('fmMeta').textContent = imgSrc;
    $('fmCopyBtn').style.display = 'none';
    $('fmOpenTab').style.display = '';
    $('fmOpenTab').href = imgSrc;
    $('fmDownload').style.display = 'none';
    fileModalState = { meta: { kind: 'image', name, rawUrl: imgSrc }, mode: 'rendered', sourceTurn };
    if ($('fmSaveKrBtn')) $('fmSaveKrBtn').disabled = false;
    renderFileModalContent(fileModalState.meta);
    return;
  }

  $('fmTitle').textContent = filePath;
  $('fmMeta').textContent = 'LOADING…';
  $('fmCopyBtn').style.display = '';
  $('fmOpenTab').style.display = 'none';
  $('fmDownload').style.display = 'none';
  $('fileModalBody').innerHTML = '<div class="ws-loading"><strong>READING FILE</strong><span>FETCHING FROM HOST…</span><div class="ws-loading-bar"></div></div>';

  try {
    const q = `path=${encodeURIComponent(filePath)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`;
    const meta = await api(`/api/file-meta?${q}`);
    if (reqId !== fileReqSeq || !dlg.open) return;
    if (lineStart && !meta.lineStart) { meta.lineStart = lineStart; meta.lineEnd = lineEnd || lineStart; }
    const ico = meta.kind === 'dir' ? '📁' : meta.kind === 'image' ? '🖼' : meta.kind === 'video' ? '▶' : meta.kind === 'pdf' ? '📕' : '📄';
    $('fmTitle').textContent = `${ico} ${meta.name}`;
    const lineTag = meta.lineStart ? ` · L${meta.lineStart}${meta.lineEnd && meta.lineEnd !== meta.lineStart ? `-L${meta.lineEnd}` : ''}` : '';
    $('fmMeta').textContent = `${meta.path}${meta.kind === 'dir' ? ` · ${(meta.entries || []).length} items` : ` · ${fmtBytes(meta.size)}`}${lineTag}`;
    if (meta.kind !== 'dir') {
      $('fmOpenTab').style.display = '';
      $('fmOpenTab').href = meta.rawUrl;
      $('fmDownload').style.display = '';
      $('fmDownload').href = meta.downloadUrl || `${meta.rawUrl}&download=1`;
    }
    const defaultMode = (meta.kind === 'markdown' && meta.lineStart > 0) ? 'source' : 'rendered';
    fileModalState = { meta, mode: defaultMode, sourceTurn };
    if ($('fmSaveKrBtn')) $('fmSaveKrBtn').disabled = false;
    renderFileModalContent(meta, { mode: defaultMode });
  } catch (err) {
    if (reqId !== fileReqSeq || !dlg.open) return;
    $('fmMeta').textContent = 'ERROR';
    $('fileModalBody').innerHTML = `<div class="empty"><strong>UNABLE TO OPEN FILE</strong>${esc(err.message)}</div>`;
  }
}

if ($('fmCloseBtn')) $('fmCloseBtn').onclick = () => $('fileModal')?.close();
if ($('fmModeBtn')) {
  $('fmModeBtn').onclick = () => {
    if (!fileModalState?.meta) return;
    fileModalState.mode = fileModalState.mode === 'source' ? 'rendered' : 'source';
    renderFileModalContent(fileModalState.meta, { mode: fileModalState.mode });
  };
}
if ($('fmCopyBtn')) {
  $('fmCopyBtn').onclick = () => {
    const p = fileModalState?.meta?.path || $('fmTitle').textContent;
    if (p) copyPlainText(p);
    $('fmCopyBtn').textContent = 'COPIED';
    setTimeout(() => { $('fmCopyBtn').textContent = 'COPY PATH'; }, 1200);
  };
}
if ($('fmSaveKrBtn')) {
  $('fmSaveKrBtn').onclick = () => {
    window.FMUX_KR?.saveFromFileModal?.(fileModalState?.meta, fileModalState?.sourceTurn || null);
  };
}
if ($('fileModal')) {
  $('fileModal').addEventListener('click', (e) => {
    if (e.target === $('fileModal')) $('fileModal').close();
  });
  $('fileModal').addEventListener('close', () => {
    fileReqSeq++;
    fileModalState = null;
    if ($('fileModalBody')) $('fileModalBody').innerHTML = '';
  });
}

function resolveClickSourceTurn(targetEl) {
  const s = selectedSession();
  const block = targetEl?.closest?.('.turn-block');
  const wrap = $('chatTurns');
  if (!s || !block || !wrap || !window.FMUX_KR?.buildSourceTurn) return null;
  const idx = Array.prototype.indexOf.call(wrap.children, block);
  const sc = getSessionCache(s.key);
  const turn = idx >= 0 && Array.isArray(sc?.turns) ? sc.turns[idx] : null;
  if (!turn) return null;
  return window.FMUX_KR.buildSourceTurn(turn, {
    transcriptPath: sc?.transcriptPath || '',
    truncatedByBytes: Boolean(sc?.truncatedByBytes),
  });
}

function handleRichMediaClick(e) {
  // Respect Ctrl/Cmd/Shift/middle-click for native open-in-new-tab
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return;
  const img = e.target.closest('img.clickable-img');
  if (img) {
    e.preventDefault();
    openFilePreview({
      filePath: img.dataset.filePath || '',
      cwd: img.dataset.fileCwd || selectedSession()?.cwd || '',
      imgSrc: img.dataset.imgSrc || img.getAttribute('src') || '',
      alt: img.getAttribute('alt') || '',
      sourceTurn: resolveClickSourceTurn(img),
    });
    return;
  }
  const link = e.target.closest('a[data-file-path]');
  if (link) {
    e.preventDefault();
    openFilePreview({
      filePath: link.dataset.filePath,
      cwd: link.dataset.fileCwd || selectedSession()?.cwd || '',
      lineStart: Number(link.dataset.lineStart || 0),
      lineEnd: Number(link.dataset.lineEnd || 0),
      sourceTurn: resolveClickSourceTurn(link),
    });
  }
}
$('panel')?.addEventListener('click', handleRichMediaClick);
$('fileModalBody')?.addEventListener('click', handleRichMediaClick);
$('btwList')?.addEventListener('click', handleRichMediaClick);
$('projCtxPreview')?.addEventListener('click', handleRichMediaClick);
$('viewPapers')?.addEventListener('click', handleRichMediaClick);

// Initialize Key Results UI module (Session strip + Project Hub card + one-click bookmarking)
window.FMUX_KR?.init?.({
  api,
  getState: () => state,
  getSelectedSession: () => selectedSession(),
  getSessionCache: (key) => getSessionCache(key),
  openFilePreview,
  copyText: copyPlainText,
  closeWsMenu,
  jumpToSessionTurn: async (targetSess, turnIndex) => {
    if (!targetSess) return;
    if (state.selectedProjectId || state.selectedKey !== targetSess.key) {
      state.selectedProjectId = null;
      state.selectedKey = targetSess.key;
      state.tab = 'chat';
      renderSessions();
      await renderWorkspace({ forceScroll: false });
    } else if (state.tab !== 'chat') {
      state.tab = 'chat';
      await renderWorkspace({ forceScroll: false });
    }
    if (Number.isInteger(turnIndex) && turnIndex >= 0) {
      const block = $('chatTurns')?.children[turnIndex];
      if (block) {
        const det = block.querySelector('details.sys-turn-fold');
        if (det && !det.open) {
          det.open = true;
          if (det.dataset.syskey) state.expandedSysTurns.add(det.dataset.syskey);
          applyAllHighlights();
          applyAllThoughtSummaries();
        }
        chatScroll.sticky = false;
        block.scrollIntoView({ behavior: 'smooth', block: 'start' });
        triggerAnim(block, 'turn-jump-flash', 900);
        setTimeout(syncScrollBottomBtn, 320);
      }
    }
  },
});

// ---- Smart Sticky-Scroll + ResizeObserver + Floating Jump-to-Bottom (from chat-demo MessageList.tsx) ----
const chatScroll = { sticky: true, lastTop: 0, observer: null };

function syncScrollBottomBtn() {
  const btn = $('scrollBottomBtn');
  const panel = $('panel');
  if (!btn || !panel) return;
  if (state.tab !== 'chat') {
    btn.style.display = 'none';
    return;
  }
  const dist = panel.scrollHeight - panel.scrollTop - panel.clientHeight;
  const show = dist > 140;
  btn.style.display = show ? 'inline-flex' : 'none';
  const s = selectedSession();
  btn.classList.toggle('streaming', Boolean(show && s && s.status === 'working'));
}

function observeChatTurnsResize() {
  const panel = $('panel');
  const turns = $('chatTurns');
  if (!panel || typeof ResizeObserver !== 'function') return;
  try { chatScroll.observer?.disconnect(); } catch {}
  chatScroll.observer = new ResizeObserver(() => {
    if (state.tab !== 'chat') return;
    if (chatScroll.sticky) {
      panel.scrollTop = panel.scrollHeight;
      chatScroll.lastTop = panel.scrollTop;
    }
    syncScrollBottomBtn();
  });
  chatScroll.observer.observe(panel);
  if (turns) chatScroll.observer.observe(turns);
}

$('panel')?.addEventListener('scroll', () => {
  const panel = $('panel');
  if (!panel || state.tab !== 'chat') return;
  const nearBottom = (panel.scrollHeight - panel.scrollTop - panel.clientHeight) < 48;
  // Only unstick when the user actively scrolls UP, never when content grows taller!
  if (nearBottom) {
    chatScroll.sticky = true;
  } else if (panel.scrollTop < chatScroll.lastTop - 2) {
    chatScroll.sticky = false;
  }
  chatScroll.lastTop = panel.scrollTop;
  syncScrollBottomBtn();
}, { passive: true });

if ($('scrollBottomBtn')) {
  $('scrollBottomBtn').onclick = () => {
    const panel = $('panel');
    if (!panel) return;
    chatScroll.sticky = true;
    const dist = panel.scrollHeight - panel.scrollTop - panel.clientHeight;
    if (dist > 1800) panel.scrollTop = panel.scrollHeight;
    else panel.scrollTo({ top: panel.scrollHeight, behavior: 'smooth' });
    chatScroll.lastTop = panel.scrollTop;
    syncScrollBottomBtn();
    setTimeout(syncScrollBottomBtn, 300);
  };
}

// ---- Turn Outline Quick-Jump Popover (inspired by dsh-session-turn-outline) ----
function closeOutlinePopover() {
  const pop = $('outlinePopover');
  if (pop) pop.style.display = 'none';
}

function openOutlinePopover(anchorEl) {
  const pop = $('outlinePopover');
  const listEl = $('outlineList');
  const s = selectedSession();
  if (!pop || !listEl || !s) return;
  const turns = getSessionCache(s.key)?.turns || [];
  if (!turns.length) {
    listEl.innerHTML = '<div class="ol-empty">当前会话暂无历史轮次</div>';
  } else {
    const isReviewer = Boolean(s?.team?.isReviewer);
    const omitted = Number(getSessionCache(s.key)?.omittedTurns || 0);
    listEl.innerHTML = turns.map((t, i) => {
      const rawInfo = classifyChatPrompt(t.prompt, { isReviewer });
      const info = { ...rawInfo, ...resolveTurnFold(rawInfo, t) };
      const isSysPromptOnly = info.foldPromptOnly && (
        info.kind === 'team_event'
        || info.kind === 'watchdog'
        || info.kind === 'peer'
        || info.kind === 'council_sync'
        || info.kind === 'protocol'
      );
      const rawDisp = (info.foldWholeTurn || isSysPromptOnly) ? `[${info.badge}] ${info.summary}` : (info.cleanPrompt || '(无用户输入)');
      const prompt = String(rawDisp).replace(/\s+/g, ' ').trim();
      const reply = String((t.texts || []).at(-1) || '').replace(/[#*`>\n]+/g, ' ').trim();
      return `<button type="button" class="ol-item${info.foldWholeTurn ? ' is-sys' : ''}" data-turn-idx="${i}">`
        + `<span class="ol-idx">T-${pad2(omitted + i + 1)}</span>`
        + `<span class="ol-body"><span class="ol-prompt">${esc(prompt.slice(0, 72))}</span>`
        + (reply ? `<span class="ol-reply">${esc(reply.slice(0, 64))}</span>` : '')
        + '</span></button>';
    }).join('');
    listEl.querySelectorAll('.ol-item').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.turnIdx);
        closeOutlinePopover();
        const jump = () => {
          const block = $('chatTurns')?.children[idx];
          if (block) {
            const det = block.querySelector('details.sys-turn-fold');
            if (det && !det.open) {
              det.open = true;
              if (det.dataset.syskey) state.expandedSysTurns.add(det.dataset.syskey);
              applyAllHighlights();
              applyAllThoughtSummaries();
            }
            chatScroll.sticky = false;
            block.scrollIntoView({ behavior: 'smooth', block: 'start' });
            triggerAnim(block, 'turn-jump-flash', 900);
            setTimeout(syncScrollBottomBtn, 320);
          }
        };
        if (state.tab !== 'chat') {
          state.tab = 'chat';
          state.lastChatSig = '';
          renderWorkspace().then(jump);
        } else {
          jump();
        }
      };
    });
  }
  pop.style.display = 'flex';
  if (anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    pop.style.top = `${Math.max(8, Math.min(window.innerHeight - 260, Math.round(r.bottom + 6)))}px`;
    pop.style.right = `${Math.max(10, Math.round(window.innerWidth - r.right))}px`;
  }
}

if ($('outlineBtn')) {
  $('outlineBtn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('outlinePopover');
    if (pop.style.display !== 'none') closeOutlinePopover();
    else openOutlinePopover($('outlineBtn'));
  };
}
if ($('outlineCloseBtn')) $('outlineCloseBtn').onclick = () => closeOutlinePopover();
document.addEventListener('click', (e) => {
  const pop = $('outlinePopover');
  if (!pop || pop.style.display === 'none') return;
  if (!pop.contains(e.target) && !$('outlineBtn')?.contains(e.target) && !$('wsmOutline')?.contains(e.target)) closeOutlinePopover();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeOutlinePopover();
    closeHiddenPopover();
  }
});

// ---- Hide / Unhide tmux sessions (keep running in background without taking sidebar space) ----
function closeHiddenPopover() {
  const pop = $('hiddenPopover');
  if (pop) pop.style.display = 'none';
  $('hiddenToggleBtn')?.classList.remove('open');
}

function hiddenProjectColorVar(color) {
  const map = {
    cyan: 'var(--cyan)',
    amber: 'var(--amber)',
    green: 'var(--green)',
    violet: '#a78bfa',
    rose: '#fb7185',
    slate: 'var(--muted)',
  };
  return map[color] || 'var(--cyan)';
}

function renderHiddenList(hiddenSessions, hiddenProjects) {
  const listEl = $('hiddenList');
  if (!listEl) return;
  const hProjs = Array.isArray(hiddenProjects)
    ? hiddenProjects
    : (state.projects || []).filter((p) => p.hidden);
  const hSess = Array.isArray(hiddenSessions) ? hiddenSessions : [];
  if (!hProjs.length && !hSess.length) {
    listEl.innerHTML = '<div class="ol-empty">暂无已隐藏的项目或会话</div>';
    return;
  }
  const allLive = orderedSessions().filter((s) => !state.killingKeys.has(s.key));
  const parts = [];
  if (hProjs.length) {
    parts.push(`<div class="hidden-section-head"><span>HIDDEN PROJECTS</span><span class="hidden-section-cnt">${hProjs.length}</span></div>`);
    parts.push(hProjs.map((p) => {
      const runningCnt = allLive.filter((s) => s.projectId === p.id).length;
      const dotColor = hiddenProjectColorVar(p.color);
      return `<div class="hidden-row hidden-proj-row" data-hide-proj="${esc(p.id)}" title="点击恢复显示该项目">`
        + `<div class="hidden-row-main">`
        + `<div class="hidden-row-name"><span class="proj-dot" style="background:${dotColor}"></span><span class="hidden-proj-title">${esc(p.name)}</span></div>`
        + `<div class="hidden-row-meta"><span class="u-chip">${runningCnt} 个会话运行中</span></div>`
        + `</div>`
        + `<button type="button" class="btn xs cyan hidden-show-btn" data-show-proj="${esc(p.id)}">SHOW ↗</button>`
        + `</div>`;
    }).join(''));
  }
  if (hSess.length) {
    parts.push(`<div class="hidden-section-head"><span>HIDDEN UNITS</span><span class="hidden-section-cnt">${hSess.length}</span></div>`);
    parts.push(hSess.map((s) => {
      const kind = (KIND_LABEL[s.kind] || s.kind || 'SHELL').toUpperCase();
      const dispSt = getDisplayStatus(s);
      const st = getDisplayStatusLabel(s);
      return `<div class="hidden-row hidden-unit-row" data-hide-key="${esc(s.key)}" title="点击恢复显示并切换到该会话">`
        + `<div class="hidden-row-main">`
        + `<div class="hidden-row-name">${esc(s.name)}</div>`
        + `<div class="hidden-row-meta"><span class="u-chip">${esc(kind)}</span><span class="u-chip st-${esc(dispSt)}">${esc(st)}</span></div>`
        + `</div>`
        + `<button type="button" class="btn xs cyan hidden-show-btn" data-show-key="${esc(s.key)}">SHOW ↗</button>`
        + `</div>`;
    }).join(''));
  }
  listEl.innerHTML = parts.join('');
  listEl.querySelectorAll('.hidden-proj-row').forEach((row) => {
    row.onclick = () => {
      const pid = row.dataset.hideProj;
      if (pid) unhideProjectById(pid);
    };
  });
  listEl.querySelectorAll('.hidden-unit-row').forEach((row) => {
    row.onclick = () => {
      const target = state.sessions.find((x) => x.key === row.dataset.hideKey);
      if (target) unhideSession(target);
    };
  });
}

function openHiddenPopover() {
  const pop = $('hiddenPopover');
  const btn = $('hiddenToggleBtn');
  if (!pop || !btn) return;
  const hiddenProjects = (state.projects || []).filter((p) => p.hidden);
  const hiddenProjIds = new Set(hiddenProjects.map((p) => p.id));
  const hiddenSessions = orderedSessions().filter((s) => s.hidden && !(s.projectId && hiddenProjIds.has(s.projectId)) && !state.killingKeys.has(s.key));
  renderHiddenList(hiddenSessions, hiddenProjects);
  pop.style.display = 'flex';
  btn.classList.add('open');
  const r = btn.getBoundingClientRect();
  if (window.innerWidth <= 920) {
    pop.style.left = '';
    pop.style.right = '10px';
    pop.style.top = `${Math.max(8, Math.round(r.bottom + 6))}px`;
    pop.style.bottom = '';
  } else {
    pop.style.left = `${Math.max(10, Math.round(r.left))}px`;
    pop.style.right = '';
    pop.style.top = '';
    pop.style.bottom = `${Math.max(10, Math.round(window.innerHeight - r.top + 8))}px`;
  }
}

async function hideProjectById(projId) {
  const p = (state.projects || []).find((x) => x.id === projId);
  if (!p) return;
  const prevSelectedKey = state.selectedKey;
  const prevSelectedProj = state.selectedProjectId;
  const curSess = selectedSession();
  if (curSess) {
    saveSessionDraft(curSess.key);
    saveBtwDraft?.(curSess.key);
  }
  window.PRTSVoice?.stopTts();
  window.PRTSVoice?.cancelVoiceInput();
  closeOutlinePopover();
  closeWsMenu();
  p.hidden = true;
  if (state.selectedProjectId === projId) projectWs?.closeProjectHub();
  if (curSess && curSess.projectId === projId) {
    const hiddenProjIds = new Set((state.projects || []).filter((x) => x.hidden).map((x) => x.id));
    const remaining = orderedSessions().filter((x) => !x.hidden && !(x.projectId && hiddenProjIds.has(x.projectId)) && !state.killingKeys.has(x.key));
    state.selectedKey = remaining[0]?.key || null;
    state.lastChatSig = '';
    loadSessionDraft(state.selectedKey);
    loadBtwDraft?.(state.selectedKey);
  }
  renderSessions();
  renderWorkspace({ forceScroll: true });
  renderBtwPane?.({ forceScroll: true });
  try {
    await api(`/api/projects/${encodeURIComponent(projId)}/hide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: true }),
    });
  } catch (err) {
    p.hidden = false;
    state.selectedKey = prevSelectedKey;
    state.selectedProjectId = prevSelectedProj;
    renderSessions();
    renderWorkspace();
    alert(err.message);
  }
}

async function unhideProjectById(projId) {
  const p = (state.projects || []).find((x) => x.id === projId);
  if (!p) return;
  closeHiddenPopover();
  p.hidden = false;
  renderSessions();
  renderWorkspace();
  try {
    await api(`/api/projects/${encodeURIComponent(projId)}/hide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: false }),
    });
  } catch (err) {
    p.hidden = true;
    renderSessions();
    renderWorkspace();
    alert(err.message);
  }
}

async function hideCurrentSession() {
  const s = selectedSession();
  if (!s) return;
  const hiddenProjIds = new Set((state.projects || []).filter((p) => p.hidden).map((p) => p.id));
  const visible = orderedSessions().filter((x) => !x.hidden && !(x.projectId && hiddenProjIds.has(x.projectId)) && !state.killingKeys.has(x.key));
  const curIdx = visible.findIndex((x) => x.key === s.key);
  const neighbor = visible[curIdx + 1] || visible[curIdx - 1] || null;
  saveSessionDraft(s.key);
  saveBtwDraft?.(s.key);
  window.PRTSVoice?.stopTts();
  window.PRTSVoice?.cancelVoiceInput();
  closeOutlinePopover();
  closeWsMenu();
  s.hidden = true;
  state.selectedKey = neighbor ? neighbor.key : null;
  state.lastChatSig = '';
  loadSessionDraft(state.selectedKey);
  loadBtwDraft?.(state.selectedKey);
  renderSessions();
  renderWorkspace({ forceScroll: true });
  renderBtwPane?.({ forceScroll: true });
  try {
    await api(`/api/session/${encodeURIComponent(s.key)}/hide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: true }),
    });
  } catch (err) {
    s.hidden = false;
    state.selectedKey = s.key;
    renderSessions();
    renderWorkspace();
    alert(err.message);
  }
}

async function unhideSession(s) {
  if (!s) return;
  closeHiddenPopover();
  projectWs?.closeProjectHub();
  saveSessionDraft(state.selectedKey);
  saveBtwDraft?.(state.selectedKey);
  s.hidden = false;
  state.selectedKey = s.key;
  state.lastChatSig = '';
  loadSessionDraft(s.key);
  loadBtwDraft?.(s.key);
  renderSessions();
  renderWorkspace({ forceScroll: true });
  renderBtwPane?.({ forceScroll: true });
  const card = $('sessionList')?.querySelector(`.unit-card[data-key="${CSS.escape(s.key)}"]`);
  if (card) card.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  try {
    await api(`/api/session/${encodeURIComponent(s.key)}/hide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: false }),
    });
  } catch (err) {
    alert(err.message);
  }
}

if ($('hideBtn')) $('hideBtn').onclick = () => hideCurrentSession();
if ($('hiddenToggleBtn')) {
  $('hiddenToggleBtn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('hiddenPopover');
    if (pop && pop.style.display !== 'none') closeHiddenPopover();
    else openHiddenPopover();
  };
}
if ($('hiddenCloseBtn')) $('hiddenCloseBtn').onclick = () => closeHiddenPopover();
if ($('unhideAllBtn')) {
  $('unhideAllBtn').onclick = async () => {
    closeHiddenPopover();
    for (const s of state.sessions) s.hidden = false;
    for (const p of (state.projects || [])) p.hidden = false;
    renderSessions();
    renderWorkspace();
    try {
      await Promise.all([
        api('/api/projects/unhide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
        api('/api/sessions/unhide', { method: 'POST' }),
      ]);
    } catch (err) {
      alert(err.message);
    }
  };
}
document.addEventListener('click', (e) => {
  const pop = $('hiddenPopover');
  if (!pop || pop.style.display === 'none') return;
  if (!pop.contains(e.target) && !$('hiddenToggleBtn')?.contains(e.target)) closeHiddenPopover();
});

// ---- Clipboard Image Paste, Drag-and-Drop, & File Attachment Upload (from chat-demo ChatInput + DragMask) ----
let uploadBarTimer = null;
async function uploadAndInsertFile(file) {
  if (!file) return;
  const s = selectedSession();
  if (!s) return;
  const targetKey = s.key;
  const name = file.name || `paste-${Date.now()}.${(file.type || 'image/png').split('/')[1] || 'png'}`;
  const bar = $('voiceRecBar');
  const msgEl = $('voiceRecMsg');
  if (bar && msgEl && !window.PRTSVoice?.state?.recording && !window.PRTSVoice?.state?.transcribing) {
    if (uploadBarTimer) { clearTimeout(uploadBarTimer); uploadBarTimer = null; }
    if ($('voiceMeters')) $('voiceMeters').style.display = 'none';
    if ($('voiceRecActions')) $('voiceRecActions').style.display = 'none';
    if ($('voiceHttpsLink')) $('voiceHttpsLink').style.display = 'none';
    if ($('voiceCaLink')) $('voiceCaLink').style.display = 'none';
    if ($('voiceUploadBtn')) $('voiceUploadBtn').style.display = 'none';
    bar.style.display = 'flex';
    bar.dataset.mode = 'busy';
    msgEl.textContent = `⏳ 正在上传 ${name}…`;
  }
  try {
    const res = await fetch(`/api/upload?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.path) throw new Error(data.error || `HTTP ${res.status}`);
    if (state.selectedKey === targetKey) {
      const inp = $('input');
      if (inp) {
        const prefix = inp.value && !/\s$/.test(inp.value) ? ' ' : '';
        inp.value = `${inp.value}${prefix}${data.path} `;
        saveSessionDraft(targetKey);
        resizeComposerInput(inp);
        syncCouncilButton(selectedSession());
        inp.focus();
      }
    } else {
      const prev = state.drafts.get(targetKey) || '';
      const prefix = prev && !/\s$/.test(prev) ? ' ' : '';
      state.drafts.set(targetKey, `${prev}${prefix}${data.path} `);
    }
    renderSessions();
    if (bar && msgEl && !window.PRTSVoice?.state?.recording && !window.PRTSVoice?.state?.transcribing) {
      if (uploadBarTimer) { clearTimeout(uploadBarTimer); uploadBarTimer = null; }
      bar.dataset.mode = 'info';
      msgEl.textContent = `✓ 已上传 ${data.name}，路径已插入草稿`;
      uploadBarTimer = setTimeout(() => {
        uploadBarTimer = null;
        if (!window.PRTSVoice?.state?.recording && !window.PRTSVoice?.state?.transcribing) bar.style.display = 'none';
      }, 2400);
    }
  } catch (err) {
    if (bar && msgEl && !window.PRTSVoice?.state?.recording && !window.PRTSVoice?.state?.transcribing) {
      if (uploadBarTimer) { clearTimeout(uploadBarTimer); uploadBarTimer = null; }
      bar.dataset.mode = 'error';
      msgEl.textContent = `上传失败：${err.message}`;
      uploadBarTimer = setTimeout(() => {
        uploadBarTimer = null;
        if (!window.PRTSVoice?.state?.recording && !window.PRTSVoice?.state?.transcribing) bar.style.display = 'none';
      }, 3500);
    }
  }
}

if ($('attachBtn') && $('attachFileInput')) {
  $('attachBtn').onclick = () => $('attachFileInput').click();
  $('attachFileInput').onchange = async () => {
    const file = $('attachFileInput').files?.[0];
    $('attachFileInput').value = '';
    if (file) await uploadAndInsertFile(file);
  };
}

$('input')?.addEventListener('paste', (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const fileItem = items.find((it) => it.kind === 'file');
  if (!fileItem) return;
  const file = fileItem.getAsFile();
  if (!file) return;
  e.preventDefault();
  uploadAndInsertFile(file);
});

(() => {
  const ws = $('workspaceEl');
  const mask = $('dragMask');
  if (!ws || !mask) return;
  let depth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  ws.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    mask.style.display = 'flex';
  });
  ws.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
  });
  ws.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) mask.style.display = 'none';
  });
  ws.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    mask.style.display = 'none';
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadAndInsertFile(file);
  });
})();

// ---- Mobile visualViewport Keyboard Lock & Outer Page Bounce Prevention (from chat-demo viewport.ts) ----
(() => {
  const vp = window.visualViewport;
  const inputSel = 'textarea, input:not([type="file"]):not([type="checkbox"]):not([type="radio"])';
  let raf = 0;

  const resetVp = () => {
    document.body.style.removeProperty('--app-viewport-height');
    document.body.style.removeProperty('--app-viewport-top');
    document.body.classList.remove('mob-kb-open');
  };

  const updateVp = () => {
    if (window.innerWidth > 920 || !vp) { resetVp(); return; }
    if (vp.scale && vp.scale !== 1) return;
    if (!document.activeElement?.matches?.(inputSel)) { resetVp(); return; }
    document.body.style.setProperty('--app-viewport-height', `${Math.round(vp.height)}px`);
    document.body.style.setProperty('--app-viewport-top', `${Math.round(vp.offsetTop)}px`);
    document.body.classList.add('mob-kb-open');
    if (chatScroll.sticky && state.tab === 'chat') {
      const panel = $('panel');
      if (panel) panel.scrollTop = panel.scrollHeight;
    }
  };

  const scheduleVp = () => {
    updateVp();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(updateVp);
  };

  vp?.addEventListener('resize', scheduleVp);
  vp?.addEventListener('scroll', scheduleVp);
  document.addEventListener('focusin', (e) => {
    if (e.target?.matches?.(inputSel)) scheduleVp();
  });
  document.addEventListener('focusout', () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(updateVp);
  });

  // Prevent outer single-finger rubber-band page scroll on mobile while preserving inner scrollers & pinch-zoom
  document.addEventListener('touchmove', (event) => {
    if (window.innerWidth > 920 || event.touches.length !== 1) return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select')) return;
    for (let el = event.target instanceof Element ? event.target : null; el && el !== document.body; el = el.parentElement) {
      const st = getComputedStyle(el);
      const scrollsY = /auto|scroll/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const scrollsX = /auto|scroll/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (scrollsY || scrollsX) return;
    }
    event.preventDefault();
  }, { passive: false });
})();

// ---- Collapsible Desktop Left Sidebar Rail (Ctrl+B) ----
function setSidebarCollapsed(collapsed) {
  const on = Boolean(collapsed);
  document.documentElement.classList.toggle('sidebar-collapsed', on);
  LS.set('fmux_sidebar_collapsed', on);
  const btn = $('sidebarToggleBtn');
  if (btn) {
    btn.title = on ? '展开左侧会话栏 (Ctrl+B)' : '折叠左侧会话栏 (Ctrl+B)';
    btn.setAttribute('aria-label', btn.title);
  }
  if (typeof renderSessions === 'function' && state.sessions.length) renderSessions();
}
setSidebarCollapsed(LS.get('fmux_sidebar_collapsed', false));
if ($('sidebarToggleBtn')) {
  $('sidebarToggleBtn').onclick = () => {
    setSidebarCollapsed(!document.documentElement.classList.contains('sidebar-collapsed'));
  };
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    setSidebarCollapsed(!document.documentElement.classList.contains('sidebar-collapsed'));
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'h') {
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    setHeaderCollapsed(!document.documentElement.classList.contains('header-collapsed'));
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '\\') {
    if (document.querySelector('dialog[open]')) return;
    if (state.mode !== 'sessions' || !selectedSession()) return;
    e.preventDefault();
    forkSessionInProject(selectedSession());
  }
});

// ---- Collapsible Top Header (Ctrl+Shift+H) ----
function syncHeaderRestoreNeed() {}

function setHeaderCollapsed(collapsed) {
  const on = Boolean(collapsed);
  document.documentElement.classList.toggle('header-collapsed', on);
  LS.set('fmux_header_collapsed', on);
  if (on && state.quotaOpen) {
    state.quotaOpen = false;
    renderQuota();
  }
  const btn = $('headerToggleBtn');
  if (btn) {
    btn.title = on ? '展开顶层菜单 (Ctrl+Shift+H)' : '折叠顶层菜单 (Ctrl+Shift+H)';
    btn.setAttribute('aria-label', btn.title);
  }
}
setHeaderCollapsed(LS.get('fmux_header_collapsed', false));
if ($('headerToggleBtn')) {
  $('headerToggleBtn').onclick = () => {
    setHeaderCollapsed(!document.documentElement.classList.contains('header-collapsed'));
  };
}

// ---- Real Harness BTW Branch Session Split-Screen (Ctrl+\ or /btw) ----
const BTW_SPEAKER_SVG = '<svg class="v-ico" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2zM11.6 5.4a3.6 3.6 0 0 1 0 5.2"/></svg>';

function getBtwBranch(parent = selectedSession()) {
  if (!parent) return null;
  if (parent.btwBranchKey) {
    const direct = state.sessions.find((x) => x.key === parent.btwBranchKey);
    if (direct) return direct;
  }
  return state.sessions.find((x) => x.isBtwBranch && x.btwParentKey === parent.key) || null;
}

function getBtwCache(branchKey) {
  let c = state.btw.cache.get(branchKey);
  if (c) {
    state.btw.cache.delete(branchKey);
    state.btw.cache.set(branchKey, c);
    return c;
  }
  c = { rev: '', turns: null, dialog: null, screen: '', sig: '' };
  state.btw.cache.set(branchKey, c);
  if (state.btw.cache.size > 6) state.btw.cache.delete(state.btw.cache.keys().next().value);
  return c;
}

function resizeBtwInput(el = $('btwInput')) {
  if (!el) return;
  el.style.height = 'auto';
  const nextH = el.value ? Math.min(120, el.scrollHeight) : 0;
  el.style.height = nextH ? `${nextH}px` : '';
  el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
}

function saveBtwDraft(key = state.selectedKey) {
  if (!key) return;
  const el = $('btwInput');
  if (!el) return;
  if (el.value && el.value.trim()) state.btw.drafts.set(key, el.value);
  else state.btw.drafts.delete(key);
}

function loadBtwDraft(key = state.selectedKey) {
  const el = $('btwInput');
  if (!el) return;
  const next = key ? (state.btw.drafts.get(key) || '') : '';
  if (el.value !== next) el.value = next;
  resizeBtwInput(el);
}

function applyBtwWidth(pct) {
  const clamped = Math.max(26, Math.min(66, Number(pct) || 40));
  state.btw.widthPct = clamped;
  const pane = $('btwPane');
  if (pane) pane.style.setProperty('--btw-width', `${clamped}%`);
}

function syncBtwControls() {
  const s = selectedSession();
  const br = getBtwBranch(s);
  const forking = Boolean(s && state.btw.forking.has(s.key));
  const split = $('wsSplit');
  const open = Boolean(state.btw.open && s);
  if (split) split.classList.toggle('btw-open', open);

  const toggleBtn = $('btwToggleBtn');
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', open);
    toggleBtn.classList.toggle('has-branch', Boolean(br));
    toggleBtn.classList.toggle('is-working', Boolean(br && br.status === 'working'));
  }
  const promBtn = $('promoteBranchBtn');
  if (promBtn) {
    promBtn.style.display = Boolean(s && (s.isBtwBranch || s.btwParentKey)) ? '' : 'none';
  }

  const tag = $('btwSessionTag');
  if (tag) tag.textContent = s ? `// ${s.name}` : '';

  const stChip = $('btwStatusChip');
  if (stChip) {
    if (br) {
      stChip.style.display = '';
      stChip.textContent = STATUS_LABEL[br.status] || br.status || 'READY';
      stChip.className = `u-chip st-${br.status || 'idle'}`;
    } else if (forking) {
      stChip.style.display = '';
      stChip.textContent = 'FORKING…';
      stChip.className = 'u-chip st-working';
    } else {
      stChip.style.display = 'none';
    }
  }

  const viewBtn = $('btwViewBtn');
  if (viewBtn) {
    viewBtn.style.display = br ? '' : 'none';
    viewBtn.textContent = state.btw.view === 'term' ? 'COMM' : 'TTY';
    viewBtn.classList.toggle('active', state.btw.view === 'term');
  }
  if ($('btwReforkBtn')) $('btwReforkBtn').style.display = br && !forking ? '' : 'none';
  if ($('btwPromoteBtn')) $('btwPromoteBtn').style.display = br && !forking ? '' : 'none';
  if ($('btwKillBtn')) $('btwKillBtn').style.display = br && !forking ? '' : 'none';

  const brWorking = Boolean(br && (br.status === 'working' || (br.pendingQueue || []).some((x) => x.state === 'injected')));
  if ($('btwStopBtn')) $('btwStopBtn').style.display = brWorking ? '' : 'none';
  const sendBtn = $('btwSendBtn');
  if (sendBtn) {
    sendBtn.disabled = forking || !s || s.kind === 'shell';
    sendBtn.textContent = forking ? 'FORKING…' : (brWorking ? 'QUEUE +' : 'ASK BTW');
  }

  const meta = $('btwMeta');
  if (meta) {
    if (!s) meta.textContent = 'HARNESS BRANCH SESSION';
    else if (s.kind === 'shell') meta.textContent = 'SHELL 会话不支持分叉 Agent 分支';
    else if (forking) meta.textContent = `正在分叉 ${(KIND_LABEL[s.kind] || s.kind).toUpperCase()} 分支会话…`;
    else if (br) {
      const k = (KIND_LABEL[br.kind] || br.kind || '').toUpperCase();
      const modeTag = br.btwForked ? 'FORKED FULL CTX' : 'FRESH BRANCH';
      meta.textContent = `${k}${br.model ? ` · ${br.model}` : ''} · ${modeTag}`;
    } else {
      const k = (KIND_LABEL[s.kind] || s.kind).toUpperCase();
      meta.textContent = `${k} NATIVE BRANCH · 首次提问自动分叉`;
    }
  }
}

function setBtwOpen(open) {
  state.btw.open = Boolean(open);
  LS.set('fmux_btw_open', state.btw.open);
  applyBtwWidth(state.btw.widthPct);
  syncBtwControls();
  if (state.btw.open) {
    loadBtwDraft(state.selectedKey);
    renderBtwPane({ forceScroll: true, forceFetch: true });
    requestAnimationFrame(() => $('btwInput')?.focus());
  }
}

function computeBtwInheritedCut(br, turns, cacheMeta = {}) {
  if (!Array.isArray(turns) || !turns.length) return 0;
  const omittedTurns = Math.max(0, Number(cacheMeta.omittedTurns || 0));
  const baseEventId = String(br?.btwBaseEventId || '').trim();
  if (baseEventId) {
    const idx = turns.findIndex((t) => t && t.eventId === baseEventId);
    if (idx >= 0) return idx + 1;
  }
  const baseByteOffset = Number(br?.btwBaseByteOffset);
  if (br?.btwBaseByteOffset !== null && br?.btwBaseByteOffset !== undefined && Number.isFinite(baseByteOffset) && baseByteOffset >= 0) {
    let lastInherited = -1;
    for (let i = 0; i < turns.length; i++) {
      const off = turns[i]?.byteOffset;
      if (typeof off === 'number' && Number.isFinite(off) && off <= baseByteOffset) {
        lastInherited = i;
      }
    }
    if (lastInherited >= 0) return lastInherited + 1;
  }
  if (!cacheMeta.truncatedByBytes && br?.btwBaseAbsTurnCount !== null && br?.btwBaseAbsTurnCount !== undefined && Number.isFinite(Number(br.btwBaseAbsTurnCount))) {
    return Math.max(0, Math.min(turns.length, Number(br.btwBaseAbsTurnCount) - omittedTurns));
  }
  const baseTurnCount = Math.max(0, Number(br?.btwBaseTurnCount || 0));
  if (baseTurnCount <= 0) return 0;
  // When the parent transcript window already omitted earlier turns (>=80 turns), deduct omittedTurns
  // so newly appended branch replies are never misclassified as inherited parent history.
  if (cacheMeta.truncatedByBytes) return 0;
  return Math.max(0, Math.min(turns.length, baseTurnCount - omittedTurns));
}

function paintBtwTurns(parent, br, turns, dialog, { forceScroll = false } = {}) {
  const list = $('btwList');
  if (!list) return;
  const cache = getBtwCache(br.key);
  const baseCut = computeBtwInheritedCut(br, turns, cache);
  const inherited = baseCut > 0 ? turns.slice(0, Math.min(baseCut, turns.length)) : [];
  const branchTurns = baseCut > 0 ? turns.slice(Math.min(baseCut, turns.length)) : turns;
  const pending = state.btw.pendingPrompt.get(parent.key);
  const showPending = pending && Date.now() - pending.at < 15000 && !branchTurns.some((t) => t.prompt && t.prompt.includes(pending.text.slice(0, 24)));
  const isWorking = br.status === 'working';
  const brQueue = (br.pendingQueue || []).filter((x) => x.state === 'queued');

  const sig = JSON.stringify([
    'chat', br.key, br.status, br.model || '', inherited.length,
    branchTurns.map((t) => [
      t.prompt || '',
      t.thoughts || [],
      (t.tools || []).map((tl) => [tl?.name || '', tl?.summary || '']),
      t.texts || [],
      Boolean(t.done),
    ]),
    showPending ? pending.text : '',
    brQueue.map((x) => x.text),
    dialog ? JSON.stringify(dialog) : '',
  ]);
  if (cache.sig === sig && list.dataset.view === `btw:${br.key}`) return;
  cache.sig = sig;
  const switched = list.dataset.view !== `btw:${br.key}`;
  const wasNearBottom = switched || forceScroll || (list.scrollHeight - list.scrollTop - list.clientHeight < 72);
  list.dataset.view = `btw:${br.key}`;

  const parts = [];
  const kindLbl = (KIND_LABEL[br.kind] || br.kind || 'AGENT').toUpperCase();
  parts.push(`<div class="btw-branch-banner">${br.btwForked ? `BRANCHED FROM ${esc(parent.name)} · 完整上下文已继承（${esc(kindLbl)} · 独立工具/权限）` : `${esc(kindLbl)} BRANCH READY · 独立分支会话（不打断左侧主会话）`}</div>`);

  if (inherited.length) {
    const rows = inherited.slice(-12).map((t, i) => `<div class="btw-inherited-row">T-${pad2(i + 1)}: ${esc(String(t.prompt || '(context)').slice(0, 90))}</div>`).join('');
    parts.push(`<details class="btw-inherited"><summary>▸ INHERITED FROM PARENT · ${inherited.length} TURNS IN CONTEXT</summary><div class="btw-inherited-list">${rows}</div></details>`);
  }

  if (!branchTurns.length && !showPending) {
    parts.push(`<div class="btw-empty"><strong>${esc(kindLbl)} BRANCH LIVE</strong><p>分支会话已就绪，拥有主会话全部历史与完整工具权限。直接在下方提问即可。</p></div>`);
  } else {
    const cwd = br.cwd || parent.cwd || '';
    branchTurns.forEach((t, i) => {
      const isLast = i === branchTurns.length - 1;
      if (t.prompt) {
        parts.push(`<div class="btw-msg"><div class="btw-msg-user">${esc(t.prompt)}</div></div>`);
      }
      const trace = [];
      if (t.thoughts?.length) {
        const openAttr = isLast && isWorking && !t.texts?.length ? ' open' : '';
        trace.push(`<details class="btw-think"${openAttr}><summary>▸ THOUGHT · ${t.thoughts.length} BLOCK${t.thoughts.length > 1 ? 'S' : ''}</summary><div class="btw-think-body">${esc(t.thoughts.join('\n\n---\n\n'))}</div></details>`);
      }
      if (t.tools?.length) {
        const rows = t.tools.slice(-8).map((tl) => `<div class="tool-row"><span class="tool-name">⚙ ${esc(tl.name)}</span><span class="tool-sum">${esc(tl.summary)}</span></div>`).join('');
        trace.push(`<div class="tools-list">${rows}</div>`);
      }
      const fullText = (t.texts || []).join('\n\n');
      const livePulse = (isLast && isWorking)
        ? `<div class="live-pulse"><span class="dot"></span><span>${esc(t.tools?.at(-1) ? `RUNNING · ${t.tools.at(-1).name}` : 'BRANCH AGENT WORKING…')}</span></div>`
        : '';
      if (trace.length || fullText || livePulse) {
        const actions = fullText
          ? `<span class="btw-msg-actions">
              <button type="button" class="btw-act-btn btw-copy" title="复制 Markdown">COPY</button>
              <button type="button" class="btw-act-btn btw-tts" title="DeepSeek 官方 TTS 朗读">${BTW_SPEAKER_SVG}</button>
              <button type="button" class="btw-act-btn btw-to-main" title="填入左侧主会话草稿">→ MAIN</button>
            </span>`
          : '';
        parts.push(`<div class="btw-msg">
          <div class="btw-msg-bot" data-raw="${esc(fullText)}">
            <div class="btw-msg-head"><span>${esc(kindLbl)}${br.model ? ` // ${esc(br.model)}` : ''} · B-${pad2(i + 1)}</span>${actions}</div>
            ${trace.join('')}
            ${fullText ? `<div class="btw-msg-body msg-bot-body">${renderMarkdown(fullText, 0, { cwd })}</div>` : ''}
            ${livePulse}
          </div>
        </div>`);
      }
    });
    if (showPending) {
      parts.push(`<div class="btw-msg"><div class="btw-msg-user">${esc(pending.text)}</div></div>`);
      parts.push(`<div class="live-pulse"><span class="dot"></span><span>LAUNCHING ${esc(kindLbl)} BRANCH & EXECUTING…</span></div>`);
    }
  }

  if (brQueue.length) {
    parts.push(`<div class="btw-branch-banner">QUEUED IN BRANCH (${brQueue.length}): ${esc(brQueue[0].text.slice(0, 70))}</div>`);
  }
  parts.push('<div id="btwDialogWrap"></div>');
  list.innerHTML = parts.join('');
  if (dialog && $('btwDialogWrap')) {
    renderAskDialog($('btwDialogWrap'), br, dialog);
  }
  if (wasNearBottom) list.scrollTop = list.scrollHeight;
}

let btwFetchSeq = 0;
async function renderBtwPane({ forceScroll = false, forceFetch = false, syncOnly = false } = {}) {
  syncBtwControls();
  const s = selectedSession();
  const list = $('btwList');
  if (!list) return;
  if (!s || !state.btw.open) return;

  const br = getBtwBranch(s);
  const forking = state.btw.forking.has(s.key);
  if (!br) {
    const emptyView = `btw-empty:${s.key}:${forking ? '1' : '0'}`;
    if (list.dataset.view === emptyView && syncOnly) return;
    list.dataset.view = emptyView;
    const kindLbl = (KIND_LABEL[s.kind] || s.kind || 'AGENT').toUpperCase();
    if (forking) {
      list.innerHTML = `<div class="ws-loading"><strong>FORKING ${esc(kindLbl)} BRANCH</strong><span>正在克隆 ${esc(s.name)} 对话状态并启动独立分支…</span><div class="ws-loading-bar"></div></div>`;
      return;
    }
    if (s.kind === 'shell') {
      list.innerHTML = '<div class="btw-empty"><strong>SHELL UNIT</strong><p>Shell 会话没有 Agent 对话上下文，请切换到 AGY / CLAUDE / CODEX / DSH 会话使用 BTW 分支。</p></div>';
      return;
    }
    list.innerHTML = `
      <div class="btw-empty">
        <strong>BTW // ${esc(kindLbl)} BRANCH SESSION</strong>
        <p>一键从 <strong>${esc(s.name)}</strong> 分叉一个<strong>真正的独立 ${esc(kindLbl)} 分支会话</strong>：继承完整对话上下文，拥有全部读文件 / 搜代码 / 跑命令能力，<strong>完全不打断左侧主会话</strong>。</p>
        <p><button id="btwForkNowBtn" type="button" class="btn xs cyan">+ FORK ${esc(kindLbl)} BRANCH</button></p>
        <p>或直接在下方输入问题（或在左侧输入 <code>/btw 问题</code>）自动分叉并提问。</p>
      </div>`;
    if ($('btwForkNowBtn')) $('btwForkNowBtn').onclick = () => openOrForkBtw({ fresh: false });
    return;
  }

  const cache = getBtwCache(br.key);
  if (state.btw.view === 'term') {
    const seq = ++btwFetchSeq;
    try {
      const data = await api(`/api/session/${encodeURIComponent(br.key)}/screen?lines=80`);
      if (seq !== btwFetchSeq || state.selectedKey !== s.key || state.btw.view !== 'term') return;
      cache.screen = data.screen || '';
      list.dataset.view = `btw-term:${br.key}`;
      list.innerHTML = `<pre class="btw-term">${esc(cache.screen || '(empty branch terminal)')}</pre>`;
      const pre = list.querySelector('.btw-term');
      if (pre) pre.scrollTop = pre.scrollHeight;
    } catch {}
    return;
  }

  // Paint cached turns immediately if available
  if (cache.turns) {
    paintBtwTurns(s, br, cache.turns, cache.dialog, { forceScroll });
  }
  const hasPending = state.btw.pendingPrompt.has(s.key);
  if (!forceFetch && cache.turns && br.status !== 'blocked' && !hasPending && br.transcriptRev && cache.rev === br.transcriptRev) {
    return;
  }

  const seq = ++btwFetchSeq;
  try {
    const sinceQ = (!forceFetch && cache.turns && cache.rev) ? `?since=${encodeURIComponent(cache.rev)}` : (forceFetch ? '?force=1' : '');
    const [turnsRes, screenRes] = await Promise.all([
      api(`/api/session/${encodeURIComponent(br.key)}/turns${sinceQ}`),
      br.status === 'blocked' ? api(`/api/session/${encodeURIComponent(br.key)}/screen?lines=40`) : Promise.resolve(null),
    ]);
    if (seq !== btwFetchSeq || state.selectedKey !== s.key || !state.btw.open || state.btw.view !== 'chat') return;
    if (!turnsRes.unchanged && Array.isArray(turnsRes.turns)) {
      cache.turns = turnsRes.turns;
      cache.omittedTurns = Number(turnsRes.omittedTurns || 0);
      cache.truncatedByBytes = Boolean(turnsRes.truncatedByBytes);
      cache.transcriptPath = String(turnsRes.transcriptPath || '');
      const pend = state.btw.pendingPrompt.get(s.key);
      if (pend) {
        const lastTurn = turnsRes.turns[turnsRes.turns.length - 1];
        const minLen = Number.isFinite(pend.baseLen) ? pend.baseLen : Number(br.btwBaseTurnCount || 0);
        if (turnsRes.turns.length > minLen || (lastTurn && String(lastTurn.prompt || '').trim() === pend.text)) {
          state.btw.pendingPrompt.delete(s.key);
        }
      }
    }
    const stalePend = state.btw.pendingPrompt.get(s.key);
    if (stalePend && br.status !== 'working' && Date.now() - stalePend.at > 45000) {
      state.btw.pendingPrompt.delete(s.key);
    }
    if (turnsRes.rev !== undefined) cache.rev = turnsRes.rev;
    cache.dialog = screenRes?.dialog || (br.status === 'blocked' ? (br.dialog || null) : null);
    const liveParent = state.sessions.find((x) => x.key === s.key) || s;
    const liveBr = getBtwBranch(liveParent) || br;
    paintBtwTurns(liveParent, liveBr, cache.turns || [], cache.dialog, { forceScroll });
  } catch {}
}

async function openOrForkBtw({ fresh = false, prompt = '' } = {}) {
  const s = selectedSession();
  if (!s || s.kind === 'shell') return null;
  if (state.btw.forking.has(s.key)) return null;
  state.btw.forking.add(s.key);
  if (prompt) state.btw.pendingPrompt.set(s.key, { text: prompt, at: Date.now() });
  renderBtwPane({ forceScroll: true });
  try {
    const res = await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: fresh ? 'fork' : 'open', fresh, prompt }),
    });
    if (res.branch?.key) {
      const idx = state.sessions.findIndex((x) => x.key === res.branch.key);
      if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...res.branch };
      else state.sessions = [...state.sessions, res.branch];
      const p = state.sessions.find((x) => x.key === s.key);
      if (p) { p.btwBranchKey = res.branch.key; p.btwForked = Boolean(res.meta?.forked); }
      state.btw.cache.delete(res.branch.key);
    }
    state.btw.view = 'chat';
    return res.branch || null;
  } catch (err) {
    state.btw.pendingPrompt.delete(s.key);
    alert(err.message);
    return null;
  } finally {
    state.btw.forking.delete(s.key);
    renderBtwPane({ forceScroll: true, forceFetch: true });
  }
}

async function sendBtwQuestion(rawQuestion) {
  const s = selectedSession();
  const text = String(rawQuestion || '').trim();
  if (!s || !text || s.kind === 'shell') return;
  const parentKey = s.key;
  state.btw.drafts.delete(parentKey);
  if (state.selectedKey === parentKey && $('btwInput')) {
    $('btwInput').value = '';
    resizeBtwInput($('btwInput'));
  }

  const existingBr = getBtwBranch(s);
  if (!existingBr) {
    await openOrForkBtw({ fresh: false, prompt: text });
    return;
  }

  const baseLen = Array.isArray(getBtwCache(existingBr.key)?.turns)
    ? getBtwCache(existingBr.key).turns.length
    : Number(existingBr.btwBaseTurnCount || 0);
  state.btw.pendingPrompt.set(parentKey, { text, at: Date.now(), baseLen });
  renderBtwPane({ forceScroll: true });
  try {
    await api(`/api/session/${encodeURIComponent(parentKey)}/btw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', text }),
    });
    setTimeout(() => renderBtwPane({ forceScroll: true, forceFetch: true }), 650);
  } catch (err) {
    state.btw.pendingPrompt.delete(parentKey);
    if (state.selectedKey === parentKey && $('btwInput') && !$('btwInput').value.trim()) {
      $('btwInput').value = text;
      saveBtwDraft(parentKey);
      resizeBtwInput($('btwInput'));
    }
    alert(err.message);
  }
}

applyBtwWidth(state.btw.widthPct);
syncBtwControls();

// Background live poll for active BTW branch pane (thoughts, tool calls, terminal)
setInterval(() => {
  if (!state.btw.open || state.mode !== 'sessions') return;
  const s = selectedSession();
  const br = getBtwBranch(s);
  if (!br) return;
  if (state.btw.view === 'term' || br.status === 'working' || br.status === 'blocked' || state.btw.pendingPrompt.has(s.key)) {
    renderBtwPane({ forceFetch: true });
  }
}, 1800);

// Fork a real native branch session directly into the same Project (full main-screen view, no split pane!).
async function forkSessionInProject(sourceSession, { prompt = '' } = {}) {
  const s = sourceSession || selectedSession();
  if (!s) return null;
  if (s.kind === 'shell') {
    alert('Shell 会话没有 Agent 对话上下文，无法分叉分支会话。');
    return null;
  }
  if (state.btw.forking.has(s.key)) return null;
  state.btw.forking.add(s.key);
  const btn = $('btwToggleBtn');
  if (btn) { btn.disabled = true; btn.classList.add('is-working'); }
  try {
    const res = await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'fork', fresh: true, keepExisting: true, prompt }),
    });
    if (res.branch?.key) {
      state.recentlyCreated.set(res.branch.key, { session: res.branch, until: Date.now() + 5000 });
      const idx = state.sessions.findIndex((x) => x.key === res.branch.key);
      if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...res.branch };
      else state.sessions = [...state.sessions, res.branch];
      state.btw.open = false;
      renderSessions();
      selectSessionKey(res.branch.key);
      return res.branch;
    }
    return null;
  } catch (err) {
    alert(err.message);
    return null;
  } finally {
    state.btw.forking.delete(s.key);
    if (btn) { btn.disabled = false; btn.classList.remove('is-working'); }
  }
}

if ($('btwToggleBtn')) {
  $('btwToggleBtn').onclick = () => forkSessionInProject(selectedSession());
}
if ($('promoteBranchBtn')) {
  $('promoteBranchBtn').onclick = async () => {
    const s = selectedSession();
    if (!s || (!s.isBtwBranch && !s.btwParentKey)) return;
    const btn = $('promoteBranchBtn');
    btn.disabled = true;
    try {
      await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'promote' }),
      });
      s.isBtwBranch = false;
      s.btwParentKey = '';
      s.btwParentName = '';
      if (/^btw-/i.test(s.name || '')) {
        const suggested = s.name.replace(/^btw-/i, '').replace(/-[0-9a-f]{4}$/i, '');
        const nextName = prompt('已转为独立正常会话！可顺手重命名（点取消或留空保持原名）：', suggested);
        if (nextName && nextName.trim() && nextName.trim() !== s.name) {
          await api(`/api/session/${encodeURIComponent(s.key)}/rename`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tmuxName: nextName.trim() }),
          }).catch((e) => alert(e.message));
        }
      }
      renderSessions();
      renderWorkspace();
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
    }
  };
}
if ($('btwCloseBtn')) {
  $('btwCloseBtn').onclick = () => setBtwOpen(false);
}
if ($('btwViewBtn')) {
  $('btwViewBtn').onclick = () => {
    state.btw.view = state.btw.view === 'term' ? 'chat' : 'term';
    const br = getBtwBranch();
    if (br) getBtwCache(br.key).sig = '';
    renderBtwPane({ forceScroll: true, forceFetch: true });
  };
}
if ($('btwReforkBtn')) {
  $('btwReforkBtn').onclick = () => openOrForkBtw({ fresh: true });
}
if ($('btwPromoteBtn')) {
  $('btwPromoteBtn').onclick = async () => {
    const s = selectedSession();
    if (!s) return;
    try {
      const res = await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'promote' }),
      });
      setBtwOpen(false);
      if (res.branchKey) {
        const br = state.sessions.find((x) => x.key === res.branchKey);
        if (br) { br.isBtwBranch = false; br.btwParentKey = ''; }
        s.btwBranchKey = '';
        renderSessions();
        selectSessionKey(res.branchKey);
      }
    } catch (err) {
      alert(err.message);
    }
  };
}
if ($('btwKillBtn')) {
  $('btwKillBtn').onclick = async () => {
    const s = selectedSession();
    if (!s) return;
    try {
      await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'close' }),
      });
      state.btw.pendingPrompt.delete(s.key);
      s.btwBranchKey = '';
      state.sessions = state.sessions.filter((x) => !(x.isBtwBranch && x.btwParentKey === s.key));
      renderBtwPane({ forceScroll: true });
    } catch (err) {
      alert(err.message);
    }
  };
}
if ($('btwStopBtn')) {
  $('btwStopBtn').onclick = async () => {
    const s = selectedSession();
    if (!s) return;
    try {
      await api(`/api/session/${encodeURIComponent(s.key)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
      });
      setTimeout(() => renderBtwPane({ forceFetch: true }), 400);
    } catch {}
  };
}
if ($('btwInput')) {
  $('btwInput').addEventListener('input', () => {
    resizeBtwInput($('btwInput'));
    saveBtwDraft(state.selectedKey);
  });
  $('btwInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      $('btwForm')?.requestSubmit();
    }
  });
}
if ($('btwForm')) {
  $('btwForm').onsubmit = (e) => {
    e.preventDefault();
    const val = $('btwInput')?.value.trim() || '';
    if (val) sendBtwQuestion(val);
  };
}
if ($('btwList')) {
  $('btwList').addEventListener('click', (e) => {
    const codeCopy = e.target.closest('.code-copy');
    if (codeCopy) {
      e.preventDefault();
      const pre = codeCopy.closest('.code-frame')?.querySelector('pre');
      if (pre) copyPlainText(pre.textContent || '');
      codeCopy.textContent = 'COPIED';
      setTimeout(() => { codeCopy.textContent = 'COPY'; }, 1200);
      return;
    }
    const bot = e.target.closest('.btw-msg-bot');
    const raw = bot?.dataset.raw || '';
    if (!raw) return;
    const copyBtn = e.target.closest('.btw-copy');
    if (copyBtn) {
      e.preventDefault();
      copyPlainText(raw);
      copyBtn.textContent = 'COPIED';
      copyBtn.classList.add('copied');
      setTimeout(() => { copyBtn.textContent = 'COPY'; copyBtn.classList.remove('copied'); }, 1400);
      return;
    }
    const ttsBtn = e.target.closest('.btw-tts');
    if (ttsBtn) {
      e.preventDefault();
      window.PRTSVoice?.speakText(raw, ttsBtn);
      return;
    }
    const toMainBtn = e.target.closest('.btw-to-main');
    if (toMainBtn) {
      e.preventDefault();
      const inputEl = $('input');
      if (inputEl) {
        inputEl.value = inputEl.value.trim() ? `${inputEl.value.trim()}\n\n${raw}` : raw;
        resizeComposerInput(inputEl);
        saveSessionDraft(state.selectedKey);
        syncCouncilButton(selectedSession());
        if (window.innerWidth <= 920) setBtwOpen(false);
        inputEl.focus();
      }
    }
  });
}
if ($('btwResizer')) {
  $('btwResizer').addEventListener('pointerdown', (e) => {
    if (window.innerWidth <= 920) return;
    e.preventDefault();
    const split = $('wsSplit');
    if (!split) return;
    const resizer = $('btwResizer');
    resizer.classList.add('dragging');
    resizer.setPointerCapture?.(e.pointerId);
    const onMove = (ev) => {
      const rect = split.getBoundingClientRect();
      if (!rect.width) return;
      const pct = ((rect.right - ev.clientX) / rect.width) * 100;
      applyBtwWidth(pct);
    };
    const onUp = () => {
      resizer.classList.remove('dragging');
      LS.set('fmux_btw_width', state.btw.widthPct);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

const { applyWallpaper } = window.initWallpaperControls({ state, $, LS, api });
const projectWs = typeof window.initProjectWorkspace === 'function' ? window.initProjectWorkspace({
  state, $, LS, api, esc, pad2, STATUS_LABEL, KIND_LABEL, getDisplayStatus, getDisplayStatusLabel, getDiscussingTitle, getAttentionTitle,
  getEffectiveQueue, selectSessionKey, renderSessions, renderWorkspace,
  openBtwWithQuestion: (q) => forkSessionInProject(selectedSession(), { prompt: q }),
  forkSessionInProject,
  openRenameDialog,
  openModelDialog,
  hideProjectById,
  unhideProjectById,
  hideSessionByKey: async (key) => {
    const s = state.sessions.find((x) => x.key === key);
    if (!s) return;
    s.hidden = true;
    renderSessions();
    renderWorkspace();
    try {
      await api(`/api/session/${encodeURIComponent(key)}/hide`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: true }),
      });
    } catch (err) { s.hidden = false; renderSessions(); renderWorkspace(); alert(err.message); }
  },
  unhideSessionByKey: async (key, { openAfter = false } = {}) => {
    const s = state.sessions.find((x) => x.key === key);
    if (!s) return;
    if (openAfter) {
      projectWs?.closeProjectHub();
      await unhideSession(s);
    } else {
      s.hidden = false;
      renderSessions();
      renderWorkspace();
      try {
        await api(`/api/session/${encodeURIComponent(key)}/hide`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: false }),
        });
      } catch (err) { alert(err.message); }
    }
  },
  registerRecentlyCreated: (sess) => {
    if (!sess?.key) return;
    state.recentlyCreated.set(sess.key, { session: sess, until: Date.now() + 5000 });
    const idx = state.sessions.findIndex((x) => x.key === sess.key);
    if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...sess };
    else state.sessions = [...state.sessions, sess];
  },
}) : null;
window.FMUX_PAPERS?.init({
  state,
  $,
  api,
  esc,
  setMode,
  selectSessionKey,
  registerRecentlyCreated: (sess) => {
    if (!sess?.key) return;
    state.recentlyCreated.set(sess.key, { session: sess, until: Date.now() + 5000 });
    const idx = state.sessions.findIndex((x) => x.key === sess.key);
    if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...sess };
    else state.sessions = [...state.sessions, sess];
  },
});
window.PRTSVoice?.init();
connectSSE();
