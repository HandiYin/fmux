/* Key Results (KR) Frontend Module — Session Strip, Project Hub Card & One-Click Bookmarking
 * Pure helpers are mounted on globalThis.FMUX_KR (window.FMUX_KR in browser) for Node unit testing.
 * Strictly zero SHA256 hashing anywhere in this module.
 */
(function initFmuxKeyResults(root) {
  'use strict';

  const KIND_META = {
    video: { icon: '▶', label: '视频' },
    doc: { icon: '📄', label: '文档' },
    image: { icon: '🖼', label: '图片' },
    link: { icon: '🔗', label: '链接' },
    other: { icon: '★', label: '成果' },
  };

  const VIDEO_RE = /\.(mp4|webm|mov|mkv|avi|m4v)(?:$|[?#:])/i;
  const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif|ico)(?:$|[?#:])/i;
  const DOC_RE = /\.(md|markdown|pdf|txt|html?|docx?|xlsx?|csv|json|ya?ml|py|js|mjs|ts|tsx|jsx|log|ipynb|pptx?)(?:$|[?#:])/i;

  function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => (
      c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
    ));
  }

  function normPlainHead(v, maxLen = 120) {
    return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  function getFirstTurnText(turn) {
    if (!turn || typeof turn !== 'object') return '';
    if (Array.isArray(turn.texts) && turn.texts.length) {
      const phases = Array.isArray(turn.textPhases) && turn.textPhases.length === turn.texts.length
        ? turn.textPhases
        : null;
      if (phases) {
        for (let i = turn.texts.length - 1; i >= 0; i--) {
          if (phases[i] !== 'commentary') return String(turn.texts[i] ?? '');
        }
      }
      return String(turn.texts[turn.texts.length - 1] ?? '');
    }
    if (typeof turn.text === 'string') return turn.text;
    return '';
  }

  function basename(p) {
    const clean = String(p || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (!clean) return '';
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function inferKrKind(target, explicitKind = '') {
    const k = String(explicitKind || '').toLowerCase();
    if (k && KIND_META[k]) return k;
    const t = String(target || '').trim();
    if (VIDEO_RE.test(t)) return 'video';
    if (IMAGE_RE.test(t)) return 'image';
    if (DOC_RE.test(t)) return 'doc';
    if (/^https?:\/\//i.test(t)) return 'link';
    return 'doc';
  }

  function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  }

  /**
   * Secondary frontend XSS validation for target URLs / paths.
   * For targetType 'url' (or any URL with a scheme), ONLY http:// and https:// are permitted.
   */
  function isSafeTargetUrl(target, targetType = '') {
    const raw = String(target ?? '').trim();
    if (!raw || /[\u0000-\u001f]/.test(raw)) return false;
    const tt = String(targetType || '').toLowerCase();
    if (tt === 'url' || tt === 'external') {
      try {
        const u = new URL(raw);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    }
    if (tt === 'local_url') {
      try {
        const u = new URL(raw);
        return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname);
      } catch {
        return false;
      }
    }
    // Reject dangerous URI schemes even if targetType is omitted or marked 'file'.
    if (/^(?:javascript|data|vbscript|blob|filesystem):/i.test(raw)) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
      try {
        const u = new URL(raw);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Build a stable sourceTurn anchor WITHOUT hashing (zero SHA256).
   * Priority: event_id > byte_offset > abs_turn (only when !truncatedByBytes) > none.
   */
  function buildSourceTurn(turn, { transcriptPath = '', truncatedByBytes = false } = {}) {
    const promptHead = normPlainHead(turn?.prompt, 120);
    const textHead = normPlainHead(getFirstTurnText(turn), 120);
    const tp = String(transcriptPath || '');

    const base = {
      anchorKind: 'none',
      promptHead,
      textHead,
      transcriptPath: tp,
    };

    if (!turn || typeof turn !== 'object') return base;

    const eventId = typeof turn.eventId === 'string' ? turn.eventId.trim() : '';
    if (eventId) {
      return {
        ...base,
        anchorKind: 'event_id',
        eventId,
      };
    }

    if (Number.isInteger(turn.byteOffset) && turn.byteOffset >= 0) {
      return {
        ...base,
        anchorKind: 'byte_offset',
        byteOffset: turn.byteOffset,
      };
    }

    if (!truncatedByBytes && Number.isInteger(turn.absTurnIndex) && turn.absTurnIndex >= 0) {
      return {
        ...base,
        anchorKind: 'abs_turn',
        absTurnIndex: turn.absTurnIndex,
      };
    }

    return base;
  }

  function headMatches(actualRaw, expectedHead) {
    const exp = normPlainHead(expectedHead, 120);
    if (!exp) return true;
    const act = normPlainHead(actualRaw, 120);
    if (!act) return false;
    return act === exp || act.startsWith(exp) || exp.startsWith(act);
  }

  /**
   * Strictly resolve a sourceTurn anchor against the currently loaded turns window.
   * Never jumps to a bare array index and never falls back to plain-text/link-only matching.
   */
  function resolveSourceTurnIndex(turns, sourceTurn, { transcriptPath = '', truncatedByBytes = false } = {}) {
    if (!sourceTurn || typeof sourceTurn !== 'object' || !sourceTurn.anchorKind || sourceTurn.anchorKind === 'none') {
      return { found: false, reason: 'no_anchor' };
    }
    const list = Array.isArray(turns) ? turns : [];
    const kind = sourceTurn.anchorKind;
    const srcTp = String(sourceTurn.transcriptPath || '');
    const curTp = String(transcriptPath || '');

    if (kind === 'event_id') {
      const targetId = typeof sourceTurn.eventId === 'string' ? sourceTurn.eventId.trim() : '';
      if (!targetId) return { found: false, reason: 'no_anchor' };
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && typeof t.eventId === 'string' && t.eventId.trim() === targetId) hits.push(i);
      }
      if (hits.length === 0) return { found: false, reason: 'expired' };
      if (hits.length > 1) return { found: false, reason: 'ambiguous' };
      return { found: true, index: hits[0] };
    }

    if (kind === 'byte_offset') {
      if (!Number.isInteger(sourceTurn.byteOffset) || sourceTurn.byteOffset < 0) {
        return { found: false, reason: 'no_anchor' };
      }
      if (srcTp && curTp && srcTp !== curTp) {
        return { found: false, reason: 'expired' };
      }
      const hasPromptHead = Boolean(normPlainHead(sourceTurn.promptHead, 120));
      const hasTextHead = Boolean(normPlainHead(sourceTurn.textHead, 120));
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !Number.isInteger(t.byteOffset) || t.byteOffset !== sourceTurn.byteOffset) continue;
        if (hasPromptHead && !headMatches(t.prompt, sourceTurn.promptHead)) continue;
        if (hasTextHead && !headMatches(getFirstTurnText(t), sourceTurn.textHead)) continue;
        hits.push(i);
      }
      if (hits.length === 0) return { found: false, reason: 'expired' };
      if (hits.length > 1) return { found: false, reason: 'ambiguous' };
      return { found: true, index: hits[0] };
    }

    if (kind === 'abs_turn') {
      if (truncatedByBytes) return { found: false, reason: 'truncated' };
      if (!Number.isInteger(sourceTurn.absTurnIndex) || sourceTurn.absTurnIndex < 0) {
        return { found: false, reason: 'no_anchor' };
      }
      if (srcTp && curTp && srcTp !== curTp) {
        return { found: false, reason: 'expired' };
      }
      const hasPromptHead = Boolean(normPlainHead(sourceTurn.promptHead, 120));
      const hasTextHead = Boolean(normPlainHead(sourceTurn.textHead, 120));
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !Number.isInteger(t.absTurnIndex) || t.absTurnIndex !== sourceTurn.absTurnIndex) continue;
        if (hasPromptHead && !headMatches(t.prompt, sourceTurn.promptHead)) continue;
        if (hasTextHead && !headMatches(getFirstTurnText(t), sourceTurn.textHead)) continue;
        hits.push(i);
      }
      if (hits.length === 0) return { found: false, reason: 'expired' };
      if (hits.length > 1) return { found: false, reason: 'ambiguous' };
      return { found: true, index: hits[0] };
    }

    return { found: false, reason: 'no_anchor' };
  }

  /**
   * Strict joint identity check: BOTH krSessionId AND projectId must match.
   * Never matches by mutable session name.
   */
  function canJumpToSourceSession(item, sessions) {
    if (!item || typeof item !== 'object' || !item.sessionId || !Array.isArray(sessions)) {
      return { ok: false, reason: 'moved_or_archived' };
    }
    const wantSid = String(item.sessionId);
    const wantPid = String(item.projectId || '');
    const found = sessions.find((s) => (
      s
      && String(s.krSessionId || '') === wantSid
      && String(s.projectId || '') === wantPid
    ));
    if (!found) return { ok: false, reason: 'moved_or_archived' };
    return { ok: true, session: found };
  }

  /**
   * Extract deduplicated bookmarkable candidates from a rendered turn DOM element.
   */
  function extractLinksFromTurnElement(turnEl, { cwd = '' } = {}) {
    if (!turnEl || typeof turnEl.querySelectorAll !== 'function') return [];
    const seen = new Set();
    const out = [];

    const pushItem = (candidate) => {
      const target = String(candidate?.target || '').trim();
      if (!target) return;
      if (!isSafeTargetUrl(target, candidate.targetType)) return;
      const dedupeKey = `${candidate.targetType}:${target}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      out.push({
        target,
        title: String(candidate.title || basename(target) || target).trim().slice(0, 120),
        kind: inferKrKind(target, candidate.kind),
        targetType: candidate.targetType,
        cwd: candidate.cwd || cwd || '',
        lineStart: Number(candidate.lineStart || 0) || 0,
        lineEnd: Number(candidate.lineEnd || 0) || 0,
      });
    };

    // 1. Local file links: a[data-file-path]
    turnEl.querySelectorAll('a[data-file-path]').forEach((a) => {
      const fp = a.getAttribute('data-file-path') || '';
      const txt = (a.textContent || '').trim();
      pushItem({
        target: fp,
        title: txt && txt.length <= 120 ? txt : basename(fp),
        kind: inferKrKind(fp),
        targetType: 'file',
        cwd: a.getAttribute('data-file-cwd') || cwd || '',
        lineStart: Number(a.getAttribute('data-line-start') || 0),
        lineEnd: Number(a.getAttribute('data-line-end') || 0),
      });
    });

    // 2. Images: img.clickable-img
    turnEl.querySelectorAll('img.clickable-img').forEach((img) => {
      const fp = img.getAttribute('data-file-path') || '';
      const src = img.getAttribute('data-img-src') || img.getAttribute('src') || '';
      const alt = (img.getAttribute('alt') || '').trim();
      if (fp) {
        pushItem({
          target: fp,
          title: alt || basename(fp),
          kind: 'image',
          targetType: 'file',
          cwd: img.getAttribute('data-file-cwd') || cwd || '',
        });
      } else if (src && isSafeTargetUrl(src, 'url')) {
        pushItem({
          target: src,
          title: alt || basename(src) || src,
          kind: 'image',
          targetType: 'url',
        });
      }
    });

    // 3. Loopback local URLs: a[data-local-url]
    turnEl.querySelectorAll('a[data-local-url]').forEach((a) => {
      const url = a.getAttribute('data-local-url') || '';
      if (!isSafeTargetUrl(url, 'local_url')) return;
      const txt = (a.textContent || '').trim();
      pushItem({
        target: url,
        title: txt || url,
        kind: 'link',
        targetType: 'local_url',
      });
    });

    // 4. External HTTP(S) links: a.md-link[href^="http"]
    turnEl.querySelectorAll('a.md-link[href^="http"]').forEach((a) => {
      if (a.hasAttribute('data-file-path') || a.hasAttribute('data-local-url')) return;
      const href = a.getAttribute('href') || '';
      if (!isSafeTargetUrl(href, 'url')) return;
      const txt = (a.textContent || '').trim();
      pushItem({
        target: href,
        title: txt && txt.length <= 120 ? txt : href,
        kind: inferKrKind(href, 'link'),
        targetType: 'url',
      });
    });

    return out;
  }

  // ===================== UI CONTROLLER =====================
  const JUMP_DISABLED_MSG = '原对话轮次已滑出当前显示窗口或来源会话已变更，无法跳转';

  const ui = {
    deps: null,
    version: null,
    sessionOpen: false,
    sessionScope: 'session', // 'session' | 'project'
    sessionKind: 'all',
    sessionAddOpen: false,
    sessionItems: [],
    sessionCounts: { session: 0, project: 0, total: 0 },
    sessionLoading: false,
    projOpen: false,
    projScope: 'all', // 'all' | 'project' | 'session'
    projKind: 'all',
    projSessionFilter: '',
    projQuery: '',
    projAddOpen: false,
    projItems: [],
    projCounts: { session: 0, project: 0, total: 0 },
    projLoading: false,
    editingId: '',
    toastTimer: null,
    pickerEl: null,
    lastSessCtx: '',
    lastProjId: '',
    sessionFetchSeq: 0,
    projFetchSeq: 0,
    jumpReqSeq: 0,
    projSearchTimer: null,
  };

  function getSessionCtx(s) {
    if (!s || !s.key) return '';
    return `${s.key}::${s.projectId || ''}::${s.krSessionId || ''}`;
  }

  function el(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function showToast(msg, isError = false) {
    if (typeof document === 'undefined') return;
    let node = el('krToast');
    if (!node) {
      node = document.createElement('div');
      node.id = 'krToast';
      node.className = 'kr-toast';
      document.body.appendChild(node);
    }
    node.textContent = String(msg || '');
    node.classList.toggle('is-error', Boolean(isError));
    node.classList.add('is-show');
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => node.classList.remove('is-show'), 2200);
  }

  async function apiReq(url, opts) {
    if (ui.deps?.api) return ui.deps.api(url, opts);
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function getState() {
    return ui.deps?.getState ? ui.deps.getState() : { sessions: [], projects: [], keyResultCounts: { byProject: {}, bySession: {} } };
  }

  function getSession() {
    return ui.deps?.getSelectedSession ? ui.deps.getSelectedSession() : null;
  }

  function getSessionCache(key) {
    return ui.deps?.getSessionCache ? ui.deps.getSessionCache(key) : null;
  }

  function getSessionKrCount(s) {
    if (!s) return 0;
    const st = getState();
    const bySession = st.keyResultCounts?.bySession || {};
    const key = `${s.projectId || ''}::${s.krSessionId || ''}`;
    if (s.krSessionId && typeof bySession[key] === 'number') return bySession[key];
    return 0;
  }

  function getProjectKrCount(projectId) {
    if (!projectId) return 0;
    const st = getState();
    const byProj = st.keyResultCounts?.byProject || {};
    return typeof byProj[projectId] === 'number' ? byProj[projectId] : 0;
  }

  function syncButtons() {
    const s = getSession();
    const btn = el('krToggleBtn');
    const cnt = el('krBtnCnt');
    if (btn) btn.classList.toggle('active', ui.sessionOpen);
    if (cnt) {
      const n = getSessionKrCount(s);
      cnt.textContent = n > 0 ? String(n) : '';
      cnt.style.display = n > 0 ? '' : 'none';
    }
    const wsmCnt = el('wsmKrCnt');
    if (wsmCnt) {
      const n = getSessionKrCount(s);
      wsmCnt.textContent = String(n);
    }
    const strip = el('krSessionStrip');
    if (strip && (!s || !ui.sessionOpen)) {
      strip.style.display = 'none';
    }
  }

  function parseTargetLocation(target) {
    const raw = String(target || '').trim();
    const m = raw.match(/^(.*?):(\d+)(?:-(\d+))?$/);
    if (m && !/^https?:\/\//i.test(raw) && !/^[a-zA-Z]:\\/.test(raw)) {
      return { filePath: m[1], lineStart: Number(m[2] || 0), lineEnd: Number(m[3] || m[2] || 0) };
    }
    return { filePath: raw, lineStart: 0, lineEnd: 0 };
  }

  function previewItem(item) {
    if (!item) return;
    const target = String(item.target || '').trim();
    const tt = String(item.targetType || ( /^https?:\/\//i.test(target) ? (isSafeTargetUrl(target, 'local_url') ? 'local_url' : 'url') : 'file'));
    if (!isSafeTargetUrl(target, tt)) {
      showToast('已拦截不安全的链接协议', true);
      return;
    }
    if (tt === 'local_url') {
      const openUrl = `/api/open-local?url=${encodeURIComponent(target)}`;
      window.open(openUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    if (tt === 'url') {
      window.open(target, '_blank', 'noopener,noreferrer');
      return;
    }
    const loc = parseTargetLocation(target);
    if (typeof ui.deps?.openFilePreview === 'function') {
      ui.deps.openFilePreview({
        filePath: loc.filePath,
        cwd: item.cwd || getSession()?.cwd || '',
        lineStart: loc.lineStart,
        lineEnd: loc.lineEnd,
        sourceTurn: item.sourceTurn || null,
      });
    }
  }

  function evaluateItemJump(item, { fromProject = false } = {}) {
    const st = getState();
    const sessions = st.sessions || [];
    const sessCheck = canJumpToSourceSession(item, sessions);
    if (!sessCheck.ok) {
      return { canJump: false, reason: JUMP_DISABLED_MSG, session: null, turnIndex: -1 };
    }
    const targetSess = sessCheck.session;
    // Regardless of Session or Project Hub, items without a valid anchor CANNOT jump (preview remains enabled).
    if (!item.sourceTurn || !item.sourceTurn.anchorKind || item.sourceTurn.anchorKind === 'none') {
      return { canJump: false, reason: JUMP_DISABLED_MSG, session: targetSess, turnIndex: -1 };
    }
    const sc = getSessionCache(targetSess.key);
    if (Array.isArray(sc?.turns)) {
      const res = resolveSourceTurnIndex(sc.turns, item.sourceTurn, {
        transcriptPath: sc.transcriptPath || '',
        truncatedByBytes: Boolean(sc.truncatedByBytes),
      });
      if (!res.found) {
        return { canJump: false, reason: JUMP_DISABLED_MSG, session: targetSess, turnIndex: -1 };
      }
      return { canJump: true, session: targetSess, turnIndex: res.index, reason: '' };
    }
    if (fromProject) {
      // Turns not cached yet in Project Hub: allow click to silently fetch & verify before jumping.
      return { canJump: true, needsFetchTurns: true, session: targetSess, turnIndex: -1, reason: '' };
    }
    return { canJump: false, reason: JUMP_DISABLED_MSG, session: targetSess, turnIndex: -1 };
  }

  async function jumpToItemSource(item, { fromProject = false } = {}) {
    const check = evaluateItemJump(item, { fromProject });
    if (!check.canJump || !check.session) {
      showToast(JUMP_DISABLED_MSG, true);
      return { jumped: false, reason: JUMP_DISABLED_MSG };
    }
    const jumpSeq = ++ui.jumpReqSeq;
    const expectedProjId = fromProject ? (getState().selectedProjectId || '') : '';
    const expectedSessCtx = getSessionCtx(getSession());
    const targetKey = check.session.key;
    const targetKrSessionId = String(check.session.krSessionId || '');
    const targetProjectId = String(check.session.projectId || '');
    let turnIndex = check.turnIndex;
    if (check.needsFetchTurns) {
      let turnsRes;
      try {
        turnsRes = await apiReq(`/api/session/${encodeURIComponent(targetKey)}/turns`);
      } catch (err) {
        if (jumpSeq !== ui.jumpReqSeq) return { jumped: false, stale: true };
        if (fromProject && (getState().selectedProjectId || '') !== expectedProjId) return { jumped: false, stale: true };
        if (fromProject) renderProjectCard();
        showToast(JUMP_DISABLED_MSG, true);
        return { jumped: false, reason: err?.message || JUMP_DISABLED_MSG };
      }

      // Strictly re-verify request sequence, active view context, and live target session identity
      if (jumpSeq !== ui.jumpReqSeq) return { jumped: false, stale: true };
      if (fromProject) {
        if ((getState().selectedProjectId || '') !== expectedProjId) return { jumped: false, stale: true };
      } else if (getSessionCtx(getSession()) !== expectedSessCtx) {
        return { jumped: false, stale: true };
      }
      const liveCheck = canJumpToSourceSession(item, getState().sessions || []);
      if (
        !liveCheck.ok
        || liveCheck.session.key !== targetKey
        || String(liveCheck.session.krSessionId || '') !== targetKrSessionId
        || String(liveCheck.session.projectId || '') !== targetProjectId
      ) {
        return { jumped: false, stale: true };
      }

      const turns = Array.isArray(turnsRes?.turns) ? turnsRes.turns : [];
      const transcriptPath = String(turnsRes?.transcriptPath || '');
      const truncatedByBytes = Boolean(turnsRes?.truncatedByBytes);
      const sc = getSessionCache(targetKey);
      if (sc && typeof sc === 'object') {
        sc.turns = turns;
        sc.omittedTurns = Number(turnsRes?.omittedTurns || 0);
        sc.truncatedByBytes = truncatedByBytes;
        sc.transcriptPath = transcriptPath;
        if (turnsRes?.rev !== undefined) sc.rev = turnsRes.rev;
      }
      const res = resolveSourceTurnIndex(turns, item.sourceTurn, { transcriptPath, truncatedByBytes });
      if (!res.found) {
        if (fromProject) renderProjectCard();
        showToast(JUMP_DISABLED_MSG, true);
        return { jumped: false, reason: JUMP_DISABLED_MSG };
      }
      turnIndex = res.index;
    }
    if (typeof ui.deps?.jumpToSessionTurn === 'function') {
      await ui.deps.jumpToSessionTurn(check.session, turnIndex, item.sourceTurn || null);
    }
    return { jumped: true, session: check.session, turnIndex };
  }

  async function saveKeyResult(payload) {
    const res = await apiReq('/api/key-results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res;
  }

  async function patchKeyResult(id, body) {
    return apiReq(`/api/key-results/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function deleteKeyResult(id) {
    return apiReq(`/api/key-results/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async function fetchSessionItems({ silent = false } = {}) {
    const s = getSession();
    if (!s || !ui.sessionOpen) return;
    if (!s.projectId && ui.sessionScope === 'project') ui.sessionScope = 'session';
    const reqSeq = ++ui.sessionFetchSeq;
    const expectedSessCtx = getSessionCtx(s);
    const expectedScope = ui.sessionScope;
    const expectedKind = ui.sessionKind;
    if (!silent) ui.sessionLoading = true;
    const params = new URLSearchParams();
    params.set('scope', expectedScope);
    if (s.projectId) params.set('projectId', s.projectId);
    if (s.krSessionId) params.set('sessionId', s.krSessionId);
    if (expectedKind && expectedKind !== 'all') params.set('kind', expectedKind);
    const isStale = () => (
      reqSeq !== ui.sessionFetchSeq
      || getSessionCtx(getSession()) !== expectedSessCtx
      || ui.sessionScope !== expectedScope
      || ui.sessionKind !== expectedKind
    );
    try {
      const data = await apiReq(`/api/key-results?${params.toString()}`);
      if (isStale()) return;
      ui.sessionItems = Array.isArray(data.items) ? data.items : [];
      ui.sessionCounts = data.counts || { session: ui.sessionItems.length, project: 0, total: ui.sessionItems.length };
    } catch (err) {
      if (isStale()) return;
      if (!silent) showToast(`加载 Key Results 失败: ${err.message}`, true);
    } finally {
      if (!isStale()) {
        ui.sessionLoading = false;
        renderSessionBar();
      }
    }
  }

  async function fetchProjectItems({ silent = false } = {}) {
    const st = getState();
    const projId = st.selectedProjectId;
    if (!projId) return;
    const reqSeq = ++ui.projFetchSeq;
    const expectedProjId = projId;
    const expectedScope = ui.projScope || 'all';
    const expectedKind = ui.projKind || 'all';
    const expectedSessFilter = ui.projSessionFilter || '';
    const expectedQuery = ui.projQuery.trim();
    if (!silent) ui.projLoading = true;
    const params = new URLSearchParams();
    params.set('projectId', expectedProjId);
    params.set('scope', expectedScope);
    if (expectedKind && expectedKind !== 'all') params.set('kind', expectedKind);
    if (expectedSessFilter) params.set('sessionId', expectedSessFilter);
    if (expectedQuery) params.set('q', expectedQuery);
    const isStale = () => (
      reqSeq !== ui.projFetchSeq
      || (getState().selectedProjectId || '') !== expectedProjId
      || (ui.projScope || 'all') !== expectedScope
      || (ui.projKind || 'all') !== expectedKind
      || (ui.projSessionFilter || '') !== expectedSessFilter
      || ui.projQuery.trim() !== expectedQuery
    );
    try {
      const data = await apiReq(`/api/key-results?${params.toString()}`);
      if (isStale()) return;
      ui.projItems = Array.isArray(data.items) ? data.items : [];
      ui.projCounts = data.counts || { session: 0, project: 0, total: ui.projItems.length };
    } catch (err) {
      if (isStale()) return;
      if (!silent) showToast(`加载项目 Key Results 失败: ${err.message}`, true);
    } finally {
      if (!isStale()) {
        ui.projLoading = false;
        renderProjectCard();
      }
    }
  }

  function renderKrItemCard(item, { fromProject = false, canPromote = false } = {}) {
    const km = KIND_META[item.kind] || KIND_META.other;
    const jump = evaluateItemJump(item, { fromProject });
    const isEditing = ui.editingId === item.id;
    const scopeLbl = item.scope === 'project' ? '项目级' : '会话级';
    const srcParts = [];
    if (item.sessionName) srcParts.push(item.sessionName);
    const srcTxt = srcParts.join(' · ');

    if (isEditing) {
      return `<div class="kr-card is-editing" data-kr-id="${escHtml(item.id)}">
        <form class="kr-edit-form" data-kr-edit-form="${escHtml(item.id)}">
          <input type="text" name="title" value="${escHtml(item.title || '')}" placeholder="标题" maxlength="140" required />
          <input type="text" name="note" value="${escHtml(item.note || '')}" placeholder="备注（可选）" maxlength="300" />
          <div class="kr-edit-actions">
            <button type="submit" class="btn xs solid">保存</button>
            <button type="button" class="btn xs ghost" data-kr-act="cancel-edit">取消</button>
          </div>
        </form>
      </div>`;
    }

    const promoteLabel = item.scope === 'project' ? '↓ 会话' : '↑ 项目';
    const promoteTitle = item.scope === 'project' ? '降回会话级' : '提升为项目级';
    const jumpTitle = jump.canJump
      ? (fromProject ? '跳转到来源会话' : '跳回原对话轮次')
      : JUMP_DISABLED_MSG;

    return `<div class="kr-card${item.pinned ? ' is-pinned' : ''}" data-kr-id="${escHtml(item.id)}">
      <button type="button" class="kr-card-main" data-kr-act="preview" title="${escHtml(item.target || '')}">
        <span class="kr-ico">${escHtml(km.icon)}</span>
        <span class="kr-card-info">
          <span class="kr-card-title-row">
            ${item.pinned ? '<span class="kr-pin-flag" title="已置顶">PIN</span>' : ''}
            <span class="kr-card-title">${escHtml(item.title || basename(item.target) || item.target)}</span>
            <span class="kr-badge kind-${escHtml(item.kind || 'other')}">${escHtml(km.label)}</span>
            <span class="kr-badge scope-${escHtml(item.scope || 'session')}">${escHtml(scopeLbl)}</span>
          </span>
          <span class="kr-card-meta">
            <span class="kr-target">${escHtml(item.target || '')}</span>
            ${srcTxt ? `<span class="kr-src">· ${escHtml(srcTxt)}</span>` : ''}
            ${item.note ? `<span class="kr-note">· ${escHtml(item.note)}</span>` : ''}
          </span>
        </span>
      </button>
      <div class="kr-card-actions">
        <button type="button" class="kr-act-btn${jump.canJump ? '' : ' is-disabled'}" data-kr-act="jump"${jump.canJump ? '' : ' disabled'} title="${escHtml(jumpTitle)}">↪</button>
        <button type="button" class="kr-act-btn${item.pinned ? ' is-on' : ''}" data-kr-act="pin" title="${item.pinned ? '取消置顶' : '置顶'}">★</button>
        ${canPromote ? `<button type="button" class="kr-act-btn kr-act-text" data-kr-act="scope" title="${escHtml(promoteTitle)}">${escHtml(promoteLabel)}</button>` : ''}
        <button type="button" class="kr-act-btn" data-kr-act="copy" title="复制路径 / 链接">⧉</button>
        <button type="button" class="kr-act-btn" data-kr-act="edit" title="编辑标题与备注">✎</button>
        <button type="button" class="kr-act-btn is-danger" data-kr-act="delete" title="删除">✕</button>
      </div>
    </div>`;
  }

  function wireCardActions(container, items, { fromProject = false, refresh } = {}) {
    const byId = new Map((items || []).map((it) => [it.id, it]));
    container.querySelectorAll('[data-kr-act]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const act = btn.dataset.krAct;
        if (act === 'cancel-edit') {
          ui.editingId = '';
          if (fromProject) renderProjectCard(); else renderSessionBar();
          return;
        }
        const card = btn.closest('[data-kr-id]');
        const id = card?.dataset?.krId || '';
        const item = byId.get(id);
        if (!item) return;
        if (act === 'preview') {
          previewItem(item);
        } else if (act === 'jump') {
          if (btn.disabled) {
            showToast(JUMP_DISABLED_MSG, true);
            return;
          }
          await jumpToItemSource(item, { fromProject });
        } else if (act === 'pin') {
          try {
            await patchKeyResult(item.id, { pinned: !item.pinned });
            await refresh();
          } catch (err) { showToast(err.message, true); }
        } else if (act === 'scope') {
          try {
            const nextScope = item.scope === 'project' ? 'session' : 'project';
            await patchKeyResult(item.id, { scope: nextScope });
            showToast(nextScope === 'project' ? '已提升为项目级成果' : '已降回会话级成果');
            await refresh();
          } catch (err) { showToast(err.message, true); }
        } else if (act === 'copy') {
          if (typeof ui.deps?.copyText === 'function') ui.deps.copyText(item.target || '');
          else if (navigator.clipboard) navigator.clipboard.writeText(item.target || '').catch(() => {});
          showToast('已复制路径 / 链接');
        } else if (act === 'edit') {
          ui.editingId = item.id;
          if (fromProject) renderProjectCard(); else renderSessionBar();
        } else if (act === 'delete') {
          try {
            await deleteKeyResult(item.id);
            showToast('已删除成果');
            await refresh();
          } catch (err) { showToast(err.message, true); }
        }
      };
    });

    container.querySelectorAll('[data-kr-edit-form]').forEach((form) => {
      form.onsubmit = async (e) => {
        e.preventDefault();
        const id = form.dataset.krEditForm;
        const title = form.querySelector('[name="title"]')?.value?.trim() || '';
        const note = form.querySelector('[name="note"]')?.value?.trim() || '';
        if (!title) return;
        try {
          await patchKeyResult(id, { title, note });
          ui.editingId = '';
          showToast('已更新成果');
          await refresh();
        } catch (err) { showToast(err.message, true); }
      };
    });
  }

  function renderSessionBar() {
    syncButtons();
    const strip = el('krSessionStrip');
    if (!strip) return;
    const s = getSession();
    if (!s || !ui.sessionOpen) {
      strip.style.display = 'none';
      return;
    }
    strip.style.display = 'flex';
    const hasProj = Boolean(s.projectId);
    if (!hasProj && ui.sessionScope === 'project') ui.sessionScope = 'session';

    const kinds = [
      { id: 'all', label: '全部' },
      { id: 'video', label: '视频' },
      { id: 'doc', label: '文档' },
      { id: 'image', label: '图片' },
      { id: 'link', label: '链接' },
    ];

    const scopeHtml = hasProj
      ? `<div class="kr-scope-seg">
          <button type="button" class="kr-seg-btn${ui.sessionScope === 'session' ? ' active' : ''}" data-kr-sscope="session">本会话</button>
          <button type="button" class="kr-seg-btn${ui.sessionScope === 'project' ? ' active' : ''}" data-kr-sscope="project">本项目</button>
        </div>`
      : `<div class="kr-scope-seg"><button type="button" class="kr-seg-btn active" data-kr-sscope="session">本会话</button></div>`;

    const kindHtml = kinds.map((k) => (
      `<button type="button" class="kr-chip${ui.sessionKind === k.id ? ' active' : ''}" data-kr-skind="${escHtml(k.id)}">${escHtml(k.label)}</button>`
    )).join('');

    const addFormHtml = ui.sessionAddOpen
      ? `<form id="krSessAddForm" class="kr-add-form">
          <input name="target" type="text" placeholder="文件路径或 https:// 链接…" required autocomplete="off" />
          <input name="title" type="text" placeholder="标题（可选）" maxlength="140" autocomplete="off" />
          <select name="kind">
            <option value="">自动类型</option>
            <option value="video">视频</option>
            <option value="doc">文档</option>
            <option value="image">图片</option>
            <option value="link">链接</option>
          </select>
          <input name="note" type="text" placeholder="备注（可选）" maxlength="200" autocomplete="off" />
          <button type="submit" class="btn xs solid">保存</button>
          <button type="button" class="btn xs ghost" id="krSessAddCancel">取消</button>
        </form>`
      : '';

    const listHtml = ui.sessionLoading && !ui.sessionItems.length
      ? '<div class="kr-empty">正在加载 Key Results…</div>'
      : ui.sessionItems.length
        ? ui.sessionItems.map((it) => renderKrItemCard(it, { fromProject: false, canPromote: hasProj })).join('')
        : '<div class="kr-empty">暂无关键成果 · 可点击右上「+ 添加」，或在文件预览/回复链接旁一键收藏</div>';

    strip.innerHTML = `
      <div class="kr-strip-head">
        <div class="kr-strip-left">
          <span class="kr-kicker">★ KEY RESULTS</span>
          ${scopeHtml}
          <div class="kr-chip-row">${kindHtml}</div>
        </div>
        <div class="kr-strip-right">
          <button type="button" class="btn xs solid" id="krSessAddToggle">${ui.sessionAddOpen ? '收起' : '+ 添加'}</button>
          <button type="button" class="btn xs ghost" id="krSessCloseBtn" title="收起成果条">✕</button>
        </div>
      </div>
      ${addFormHtml}
      <div class="kr-list" id="krSessList">${listHtml}</div>
    `;

    strip.querySelectorAll('[data-kr-sscope]').forEach((b) => {
      b.onclick = () => {
        ui.sessionScope = b.dataset.krSscope;
        fetchSessionItems();
      };
    });
    strip.querySelectorAll('[data-kr-skind]').forEach((b) => {
      b.onclick = () => {
        ui.sessionKind = b.dataset.krSkind;
        fetchSessionItems();
      };
    });
    const addBtn = el('krSessAddToggle');
    if (addBtn) addBtn.onclick = () => { ui.sessionAddOpen = !ui.sessionAddOpen; renderSessionBar(); };
    const cancelBtn = el('krSessAddCancel');
    if (cancelBtn) cancelBtn.onclick = () => { ui.sessionAddOpen = false; renderSessionBar(); };
    const closeBtn = el('krSessCloseBtn');
    if (closeBtn) closeBtn.onclick = () => { ui.sessionOpen = false; syncButtons(); };

    const addForm = el('krSessAddForm');
    if (addForm) {
      addForm.onsubmit = async (e) => {
        e.preventDefault();
        const target = addForm.target.value.trim();
        const title = addForm.title.value.trim() || basename(target) || target;
        const kind = addForm.kind.value || inferKrKind(target);
        const note = addForm.note.value.trim();
        if (!target) return;
        if (!isSafeTargetUrl(target, /^https?:\/\//i.test(target) ? 'url' : 'file')) {
          showToast('不支持的链接协议', true);
          return;
        }
        try {
          await saveKeyResult({
            title,
            target,
            scope: ui.sessionScope === 'project' && s.projectId ? 'project' : 'session',
            kind,
            note,
            pinned: false,
            projectId: s.projectId || '',
            sessionKey: s.key,
            sessionId: s.krSessionId || '',
            sessionName: s.name || '',
            cwd: s.cwd || '',
            sourceTurn: { anchorKind: 'none' },
          });
          ui.sessionAddOpen = false;
          showToast('已保存到 Key Results');
          await fetchSessionItems();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }

    const listEl = el('krSessList');
    if (listEl) wireCardActions(listEl, ui.sessionItems, { fromProject: false, refresh: () => fetchSessionItems({ silent: true }) });
  }

  function renderProjectCard() {
    const card = el('projKrCard');
    if (!card) return;
    const st = getState();
    const projId = st.selectedProjectId;
    if (!projId) {
      card.style.display = 'none';
      return;
    }
    card.style.display = '';
    card.classList.toggle('collapsed', !ui.projOpen);

    const totalCnt = getProjectKrCount(projId) || ui.projCounts.total || ui.projItems.length;
    const projSessions = (st.sessions || []).filter((s) => (s.projectId || '') === projId && s.krSessionId);

    const scopeOpts = [
      { id: 'all', label: '全部' },
      { id: 'project', label: '项目级' },
      { id: 'session', label: '会话级' },
    ];
    const kindOpts = [
      { id: 'all', label: '全部' },
      { id: 'video', label: '视频' },
      { id: 'doc', label: '文档' },
      { id: 'image', label: '图片' },
      { id: 'link', label: '链接' },
    ];

    const bodyHtml = ui.projOpen
      ? `<div class="kr-proj-body">
          <div class="kr-proj-filters">
            <div class="kr-scope-seg">${scopeOpts.map((o) => `<button type="button" class="kr-seg-btn${ui.projScope === o.id ? ' active' : ''}" data-kr-pscope="${escHtml(o.id)}">${escHtml(o.label)}</button>`).join('')}</div>
            <div class="kr-chip-row">${kindOpts.map((k) => `<button type="button" class="kr-chip${ui.projKind === k.id ? ' active' : ''}" data-kr-pkind="${escHtml(k.id)}">${escHtml(k.label)}</button>`).join('')}</div>
            <select id="krProjSessSel" class="kr-sess-filter" title="按来源会话筛选">
              <option value="">全部会话</option>
              ${projSessions.map((s) => `<option value="${escHtml(s.krSessionId)}"${ui.projSessionFilter === s.krSessionId ? ' selected' : ''}>${escHtml(s.name)}</option>`).join('')}
            </select>
            <input id="krProjSearch" class="kr-search" type="search" value="${escHtml(ui.projQuery)}" placeholder="搜索标题 / 路径 / 备注…" autocomplete="off" />
          </div>
          ${ui.projAddOpen
            ? `<form id="krProjAddForm" class="kr-add-form">
                <input name="target" type="text" placeholder="文件路径或 https:// 链接…" required autocomplete="off" />
                <input name="title" type="text" placeholder="标题（可选）" maxlength="140" autocomplete="off" />
                <select name="kind">
                  <option value="">自动类型</option>
                  <option value="video">视频</option>
                  <option value="doc">文档</option>
                  <option value="image">图片</option>
                  <option value="link">链接</option>
                </select>
                <input name="note" type="text" placeholder="备注（可选）" maxlength="200" autocomplete="off" />
                <button type="submit" class="btn xs solid">保存</button>
                <button type="button" class="btn xs ghost" id="krProjAddCancel">取消</button>
              </form>`
            : ''}
          <div class="kr-list" id="krProjList">
            ${ui.projLoading && !ui.projItems.length
              ? '<div class="kr-empty">正在加载项目 Key Results…</div>'
              : ui.projItems.length
                ? ui.projItems.map((it) => renderKrItemCard(it, { fromProject: true, canPromote: true })).join('')
                : '<div class="kr-empty">本项目暂无关键成果 · 可直接点击右上「+ 添加」（默认项目级）</div>'}
          </div>
        </div>`
      : '';

    card.innerHTML = `
      <div class="proj-kr-head" id="krProjHeadToggle">
        <div class="proj-kr-title">
          <span class="proj-kr-kicker">★ KEY RESULTS // 关键成果</span>
          <span class="u-chip">${escHtml(String(totalCnt))}</span>
        </div>
        <div class="proj-kr-actions">
          <button type="button" class="btn xs solid" id="krProjAddBtn">+ 添加</button>
          <button type="button" class="btn xs ghost" id="krProjExpandBtn">${ui.projOpen ? '收起' : '展开'}</button>
        </div>
      </div>
      ${bodyHtml}
    `;

    const headToggle = el('krProjHeadToggle');
    if (headToggle) {
      headToggle.onclick = (e) => {
        if (e.target.closest('button')) return;
        ui.projOpen = !ui.projOpen;
        if (ui.projOpen) fetchProjectItems();
        else renderProjectCard();
      };
    }
    const expandBtn = el('krProjExpandBtn');
    if (expandBtn) {
      expandBtn.onclick = (e) => {
        e.stopPropagation();
        ui.projOpen = !ui.projOpen;
        if (ui.projOpen) fetchProjectItems();
        else renderProjectCard();
      };
    }
    const addBtn = el('krProjAddBtn');
    if (addBtn) {
      addBtn.onclick = (e) => {
        e.stopPropagation();
        ui.projOpen = true;
        ui.projAddOpen = !ui.projAddOpen;
        if (ui.projAddOpen) fetchProjectItems({ silent: true });
        renderProjectCard();
      };
    }
    const addCancel = el('krProjAddCancel');
    if (addCancel) addCancel.onclick = () => { ui.projAddOpen = false; renderProjectCard(); };

    card.querySelectorAll('[data-kr-pscope]').forEach((b) => {
      b.onclick = () => { ui.projScope = b.dataset.krPscope; fetchProjectItems(); };
    });
    card.querySelectorAll('[data-kr-pkind]').forEach((b) => {
      b.onclick = () => { ui.projKind = b.dataset.krPkind; fetchProjectItems(); };
    });
    const sessSel = el('krProjSessSel');
    if (sessSel) {
      sessSel.onchange = () => { ui.projSessionFilter = sessSel.value; fetchProjectItems(); };
    }
    const searchEl = el('krProjSearch');
    if (searchEl) {
      searchEl.oninput = () => {
        ui.projQuery = searchEl.value;
        if (ui.projSearchTimer) clearTimeout(ui.projSearchTimer);
        ui.projSearchTimer = setTimeout(() => fetchProjectItems({ silent: true }), 180);
      };
    }
    const addForm = el('krProjAddForm');
    if (addForm) {
      addForm.onsubmit = async (e) => {
        e.preventDefault();
        const target = addForm.target.value.trim();
        const title = addForm.title.value.trim() || basename(target) || target;
        const kind = addForm.kind.value || inferKrKind(target);
        const note = addForm.note.value.trim();
        if (!target) return;
        if (!isSafeTargetUrl(target, /^https?:\/\//i.test(target) ? 'url' : 'file')) {
          showToast('不支持的链接协议', true);
          return;
        }
        try {
          await saveKeyResult({
            title,
            target,
            scope: 'project',
            kind,
            note,
            pinned: false,
            projectId: projId,
            sessionKey: '',
            sessionId: '',
            sessionName: '',
            cwd: '',
            sourceTurn: { anchorKind: 'none' },
          });
          ui.projAddOpen = false;
          showToast('已保存到项目 Key Results');
          await fetchProjectItems();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }
    const listEl = el('krProjList');
    if (listEl) wireCardActions(listEl, ui.projItems, { fromProject: true, refresh: () => fetchProjectItems({ silent: true }) });
  }

  function toggleSessionBar() {
    const s = getSession();
    if (!s) return;
    ui.sessionOpen = !ui.sessionOpen;
    if (ui.sessionOpen) {
      fetchSessionItems();
    } else {
      renderSessionBar();
    }
  }

  function closeLinkPicker() {
    if (ui.pickerEl) {
      ui.pickerEl.remove();
      ui.pickerEl = null;
    }
  }

  function openLinkPicker(anchorBtn, candidates, onConfirm) {
    closeLinkPicker();
    const pop = document.createElement('div');
    pop.className = 'kr-link-picker';
    pop.innerHTML = `
      <div class="kr-lp-head">
        <span>选择要收录到 KR 的条目</span>
        <button type="button" class="btn xs ghost" data-lp-close>✕</button>
      </div>
      <div class="kr-lp-list">
        ${candidates.map((c, idx) => {
          const km = KIND_META[c.kind] || KIND_META.other;
          return `<label class="kr-lp-item">
            <input type="checkbox" value="${idx}" checked />
            <span class="kr-ico">${escHtml(km.icon)}</span>
            <span class="kr-lp-meta">
              <span class="kr-lp-title">${escHtml(c.title)}</span>
              <span class="kr-lp-target">${escHtml(c.target)}</span>
            </span>
          </label>`;
        }).join('')}
      </div>
      <div class="kr-lp-foot">
        <button type="button" class="btn xs ghost" data-lp-close>取消</button>
        <button type="button" class="btn xs solid" data-lp-save>保存选中</button>
      </div>
    `;
    document.body.appendChild(pop);
    ui.pickerEl = pop;

    const r = anchorBtn.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 260, Math.max(8, Math.round(r.bottom + 6)));
    const left = Math.min(window.innerWidth - 340, Math.max(8, Math.round(r.left)));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;

    pop.querySelectorAll('[data-lp-close]').forEach((b) => { b.onclick = closeLinkPicker; });
    const saveBtn = pop.querySelector('[data-lp-save]');
    if (saveBtn) {
      saveBtn.onclick = async () => {
        const picked = [];
        pop.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
          const item = candidates[Number(cb.value)];
          if (item) picked.push(item);
        });
        if (!picked.length) {
          showToast('请至少选择一条', true);
          return;
        }
        closeLinkPicker();
        await onConfirm(picked);
      };
    }

    setTimeout(() => {
      const onDocClick = (e) => {
        if (!ui.pickerEl) { document.removeEventListener('click', onDocClick); return; }
        if (!ui.pickerEl.contains(e.target) && e.target !== anchorBtn) {
          closeLinkPicker();
          document.removeEventListener('click', onDocClick);
        }
      };
      document.addEventListener('click', onDocClick);
    }, 0);
  }

  /**
   * Mount "★ 收录链接" button at the bottom of a rendered reply bubble if it has >=1 links.
   */
  function attachTurnBookmarkButtons(turnBlock, session, turn, opts = {}) {
    if (!turnBlock || !session) return;
    const wraps = turnBlock.querySelectorAll('.msg-bot-wrap');
    if (!wraps.length) return;
    const targetWrap = wraps[wraps.length - 1];
    const bodyEl = targetWrap.querySelector('.msg-bot-body');
    if (!bodyEl) return;
    const candidates = extractLinksFromTurnElement(bodyEl, { cwd: session.cwd || '' });
    const oldFoot = targetWrap.querySelector('.kr-turn-foot');
    if (oldFoot) oldFoot.remove();
    if (!candidates.length) return;

    const foot = document.createElement('div');
    foot.className = 'kr-turn-foot';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kr-turn-save-btn';
    btn.textContent = candidates.length > 1 ? `★ 收录链接 (${candidates.length})` : '★ 收录链接';
    btn.title = '一键收藏本轮回复中的文件/图片/链接到 Key Results';
    btn.onclick = async (e) => {
      e.stopPropagation();
      const sc = getSessionCache(session.key);
      const sourceTurn = buildSourceTurn(turn, {
        transcriptPath: opts.transcriptPath || sc?.transcriptPath || '',
        truncatedByBytes: Boolean(opts.truncatedByBytes ?? sc?.truncatedByBytes),
      });
      const saveMany = async (list) => {
        let okCount = 0;
        for (const c of list) {
          try {
            await saveKeyResult({
              title: c.title,
              target: c.target,
              scope: 'session',
              kind: c.kind,
              note: '',
              pinned: false,
              projectId: session.projectId || '',
              sessionKey: session.key,
              sessionId: session.krSessionId || '',
              sessionName: session.name || '',
              cwd: c.cwd || session.cwd || '',
              sourceTurn,
            });
            okCount++;
          } catch (err) {
            showToast(`收藏失败: ${err.message}`, true);
          }
        }
        if (okCount > 0) {
          showToast(okCount === 1 ? '已收藏到 Key Results' : `已收藏 ${okCount} 条到 Key Results`);
          if (ui.sessionOpen) fetchSessionItems({ silent: true });
        }
      };

      if (candidates.length === 1) {
        await saveMany(candidates);
      } else {
        openLinkPicker(btn, candidates, saveMany);
      }
    };
    foot.appendChild(btn);
    targetWrap.appendChild(foot);
  }

  /**
   * Save the currently opened #fileModal item to the active session's Key Results.
   */
  async function saveFromFileModal(meta, sourceTurn = null) {
    const s = getSession();
    if (!s) {
      showToast('请先选择一个会话再收藏', true);
      return;
    }
    const target = meta?.path || meta?.rawUrl || '';
    if (!target) return;
    const isUrl = /^https?:\/\//i.test(target) && !meta?.path;
    if (!isSafeTargetUrl(target, isUrl ? 'url' : 'file')) {
      showToast('不支持的链接协议', true);
      return;
    }
    const kind = meta?.kind === 'video' ? 'video' : meta?.kind === 'image' ? 'image' : inferKrKind(target);
    try {
      await saveKeyResult({
        title: meta?.name || basename(target) || target,
        target,
        scope: 'session',
        kind,
        note: '',
        pinned: false,
        projectId: s.projectId || '',
        sessionKey: s.key,
        sessionId: s.krSessionId || '',
        sessionName: s.name || '',
        cwd: meta?.dir || s.cwd || '',
        sourceTurn: sourceTurn || { anchorKind: 'none' },
      });
      showToast('已保存到 Key Results');
      if (ui.sessionOpen) fetchSessionItems({ silent: true });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function syncState(st) {
    const nextVer = st?.keyResultsVersion;
    const curSess = getSession();
    const curSessCtx = getSessionCtx(curSess);
    const curProj = st?.selectedProjectId || '';

    const verChanged = ui.version !== null && nextVer !== undefined && nextVer !== ui.version;
    ui.version = nextVer ?? ui.version;

    if (curSessCtx !== ui.lastSessCtx) {
      ui.lastSessCtx = curSessCtx;
      ui.sessionFetchSeq++;
      ui.jumpReqSeq++;
      ui.sessionItems = [];
      ui.sessionCounts = { session: 0, project: 0, total: 0 };
      ui.editingId = '';
      if (!curSess?.projectId) ui.sessionScope = 'session';
      renderSessionBar();
      if (ui.sessionOpen && curSess) fetchSessionItems();
    } else if (verChanged && ui.sessionOpen && curSess) {
      fetchSessionItems({ silent: true });
    }

    if (curProj !== ui.lastProjId) {
      ui.lastProjId = curProj;
      ui.projFetchSeq++;
      ui.jumpReqSeq++;
      ui.projItems = [];
      ui.projCounts = { session: 0, project: 0, total: 0 };
      ui.projSessionFilter = '';
      ui.editingId = '';
      renderProjectCard();
      if (curProj && ui.projOpen) fetchProjectItems();
    } else if (verChanged && curProj && ui.projOpen) {
      fetchProjectItems({ silent: true });
    }

    syncButtons();
  }

  function init(deps) {
    ui.deps = deps || {};
    const toggleBtn = el('krToggleBtn');
    if (toggleBtn) toggleBtn.onclick = () => toggleSessionBar();
    const wsmKr = el('wsmKr');
    if (wsmKr) wsmKr.onclick = () => {
      if (typeof ui.deps?.closeWsMenu === 'function') ui.deps.closeWsMenu();
      toggleSessionBar();
    };
    syncButtons();
  }

  const api = {
    // Pure helpers (exported for Node unit tests)
    buildSourceTurn,
    resolveSourceTurnIndex,
    canJumpToSourceSession,
    isSafeTargetUrl,
    extractLinksFromTurnElement,
    inferKrKind,
    // UI bridge
    init,
    syncState,
    renderSessionBar,
    renderProjectCard,
    toggleSessionBar,
    attachTurnBookmarkButtons,
    saveFromFileModal,
    previewItem,
    evaluateItemJump,
    jumpToItemSource,
    fetchSessionItems,
    fetchProjectItems,
    getUiState: () => ({
      sessionOpen: ui.sessionOpen,
      sessionScope: ui.sessionScope,
      sessionItems: ui.sessionItems.slice(),
      sessionCounts: { ...ui.sessionCounts },
      sessionFetchSeq: ui.sessionFetchSeq,
      lastSessCtx: ui.lastSessCtx,
      projOpen: ui.projOpen,
      projItems: ui.projItems.slice(),
      projCounts: { ...ui.projCounts },
      projFetchSeq: ui.projFetchSeq,
      lastProjId: ui.lastProjId,
      projSessionFilter: ui.projSessionFilter,
    }),
  };

  root.FMUX_KR = api;
})(typeof window !== 'undefined' ? window : globalThis);
