// Project-Based WebMUX Workspace Controller:
// - ChatGPT Projects inspired: Collapsible Project groups, Project Hub (Overview + Quick Launch + Shared PROJECT.md + Git/Worktrees)
// - DeepSeek inspired: Instant roster filter (Ctrl+K), @ file mentions & / command palette, Long-session HANDOFF ↪
window.initProjectWorkspace = function initProjectWorkspace(ctx) {
  const {
    state, $, LS, api, esc, pad2, STATUS_LABEL, KIND_LABEL,
    getDisplayStatus = (s) => ((s && (s.attention || s.status === 'blocked')) ? 'attention' : ((s && s.team?.discussing) ? 'discussing' : (s?.status || 'idle'))),
    getDisplayStatusLabel = (s) => STATUS_LABEL[s?.status] || s?.status || 'READY',
    getDiscussingTitle = () => '',
    getAttentionTitle = () => '',
    getEffectiveQueue, selectSessionKey, renderSessions, renderWorkspace,
    openBtwWithQuestion, forkSessionInProject, openRenameDialog, openModelDialog,
    hideProjectById, unhideProjectById,
    hideSessionByKey, unhideSessionByKey, registerRecentlyCreated,
  } = ctx;

  const COLLAPSE_KEY = 'fmux_proj_collapsed';
  const savedCollapsed = LS.get(COLLAPSE_KEY, []);
  const collapsedProjects = new Set(Array.isArray(savedCollapsed) ? savedCollapsed : []);
  const hubCache = new Map(); // projectId -> { content, path, updatedAt, gitInfo, fetchedAt }
  const hubRefreshNotices = new Map(); // projectId -> short status text shown beside AI refresh button
  let hubEditMode = false;
  let hubAgent = LS.get('fmux_deploy_agent', 'agy') || 'agy';
  let hubFetchSeq = 0;
  let teamFetchSeq = 0;
  const teamFetchInflight = new Map();
  const teamFetchMeta = new Map(); // projectId -> { fetchedAt, sessSig, rev }
  let projLaunchBusy = false;
  let teamTab = 'tasks'; // 'tasks' | 'council' | 'ledger' | 'feed' | 'swarm'
  const swarmCache = new Map(); // projectId -> { swarm, fetchedAt, error, teamSwarmRef }
  const swarmInflight = new Map(); // projectId -> Promise
  const swarmSequence = new Map(); // projectId -> monotonic snapshot/fetch sequence
  const swarmEvidenceCache = new Map(); // `${projId}:${eid}` -> { detail, expanded, loading, error }
  const swarmLatestVerification = new Map(); // `${projId}:${eid}` -> newest verification by verifiedAt (max 200)
  const SWARM_LATEST_VERIFICATION_MAX = 200;

  function readVerifyVersion(obj) {
    if (!obj || typeof obj !== 'object') return -1;
    const direct = obj.verifyVersion;
    const nested = obj.verification && typeof obj.verification === 'object' ? obj.verification.verifyVersion : undefined;
    const raw = direct !== undefined && direct !== null ? direct : nested;
    if (raw === undefined || raw === null || raw === '') return -1;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : -1;
  }

  function withVerifyVersion(verification, version) {
    const v = verification && typeof verification === 'object' ? { ...verification } : {};
    const ver = Number(version);
    if (Number.isInteger(ver) && ver >= 0) {
      v.verifyVersion = ver;
    }
    return v;
  }

  // Pick the newest verification record primarily by monotonic verifyVersion; when versions are
  // missing or tied, fall back to verifiedAt and then prefer a non-unverified record, otherwise incoming.
  function pickNewerVerification(a, b) {
    const va = a && typeof a === 'object' ? a : null;
    const vb = b && typeof b === 'object' ? b : null;
    if (!va && !vb) return null;
    if (!va) return vb;
    if (!vb) return va;
    const verA = readVerifyVersion(va);
    const verB = readVerifyVersion(vb);
    if (verA >= 0 && verB >= 0 && verA !== verB) {
      return verA > verB ? va : vb;
    }
    const atA = Number(va.verifiedAt || 0);
    const atB = Number(vb.verifiedAt || 0);
    if (atA > atB) return va;
    if (atB > atA) return vb;
    if (verA >= 0 && verB < 0) return va;
    if (verB >= 0 && verA < 0) return vb;
    const aResolved = String(va.status || 'unverified') !== 'unverified';
    const bResolved = String(vb.status || 'unverified') !== 'unverified';
    if (aResolved && !bResolved) return va;
    if (bResolved && !aResolved) return vb;
    return vb;
  }

  // Merge an incoming evidence entry into a previously cached detail without letting an older
  // verification response roll back a newer verifyVersion (or verifiedAt when unversioned).
  function mergeEvidenceEntry(prev, incoming) {
    const base = prev && typeof prev === 'object' ? prev : {};
    const next = incoming && typeof incoming === 'object' ? incoming : {};
    const merged = { ...base, ...next };
    const prevVer = readVerifyVersion(base);
    const nextVer = readVerifyVersion(next);
    const prevV = base.verification && typeof base.verification === 'object'
      ? withVerifyVersion(base.verification, prevVer)
      : null;
    const nextV = next.verification && typeof next.verification === 'object'
      ? withVerifyVersion(next.verification, nextVer)
      : null;
    const winner = pickNewerVerification(prevV, nextV);
    if (winner) {
      merged.verification = { ...winner };
      const winVer = readVerifyVersion(winner);
      if (winVer >= 0) merged.verifyVersion = winVer;
    } else if (prevVer >= 0 || nextVer >= 0) {
      merged.verifyVersion = Math.max(prevVer, nextVer);
    }
    return merged;
  }

  function rememberSwarmVerification(key, candidate, versionHint = -1) {
    if (!key) return null;
    const cand = candidate && typeof candidate === 'object'
      ? (versionHint >= 0 ? withVerifyVersion(candidate, versionHint) : { ...candidate })
      : null;
    const prev = swarmLatestVerification.get(key) || null;
    const winner = pickNewerVerification(prev, cand);
    if (!winner) return null;
    const stored = { ...winner };
    if (swarmLatestVerification.has(key)) swarmLatestVerification.delete(key);
    swarmLatestVerification.set(key, stored);
    while (swarmLatestVerification.size > SWARM_LATEST_VERIFICATION_MAX) {
      const oldestKey = swarmLatestVerification.keys().next().value;
      swarmLatestVerification.delete(oldestKey);
    }
    return stored;
  }

  // Resolve the newest verification for an evidence id across all three sources: the expanded/cached
  // detail, the bounded global map, and the current snapshot entry. The winner is written back to
  // all three so list badges and expanded details stay consistent even if the 200-entry map evicts
  // an entry that is still unfolded.
  function reconcileSwarmVerification(key, snapshotEntry) {
    if (!key) return {};
    const cachedEv = swarmEvidenceCache.get(key) || null;
    const unfoldedEntry = cachedEv?.detail && typeof cachedEv.detail === 'object' ? cachedEv.detail : null;
    const unfoldedV = unfoldedEntry?.verification && typeof unfoldedEntry.verification === 'object'
      ? withVerifyVersion(unfoldedEntry.verification, readVerifyVersion(unfoldedEntry))
      : null;
    const latestV = swarmLatestVerification.get(key) || null;
    const snapshot = snapshotEntry && typeof snapshotEntry === 'object' ? snapshotEntry : null;
    const snapshotV = snapshot?.verification && typeof snapshot.verification === 'object'
      ? withVerifyVersion(snapshot.verification, readVerifyVersion(snapshot))
      : null;
    const winner = pickNewerVerification(pickNewerVerification(unfoldedV, latestV), snapshotV);
    if (!winner) return {};
    const stored = rememberSwarmVerification(key, winner) || winner;
    const winVer = readVerifyVersion(stored);
    if (unfoldedEntry) {
      cachedEv.detail = {
        ...unfoldedEntry,
        ...(winVer >= 0 ? { verifyVersion: winVer } : {}),
        verification: { ...stored },
      };
    }
    if (snapshot) {
      snapshot.verification = { ...stored };
      if (winVer >= 0) snapshot.verifyVersion = winVer;
    }
    return stored;
  }

  const swarmBroadcastDraft = new Map(); // projectId -> text
  const swarmBroadcastTargets = new Map(); // projectId -> explicitly selected target ('' = all teammates, non-empty = specific member)
  const FLOW_POS_KEY = 'fmux_flow_pos_v1';
  const flowState = {
    projectId: '',
    scope: 'open', // 'open' | 'all'
    userChoseScope: false,
    selectedNodeId: '',
    selectedEdgeId: '',
    hoverEdgeId: '',
    dragging: false,
    positions: new Map(), // nodeId -> { x, y }
    lastModel: null, // { projId, nodes, bundles, nodeById, stageW, stageH, team }
  };
  const loadFlowCustomPos = (projId) => {
    const all = LS.get(FLOW_POS_KEY, {}) || {};
    const entry = all[projId];
    return (entry && typeof entry === 'object') ? entry : {};
  };
  const saveFlowCustomPos = (projId, posObj) => {
    const all = LS.get(FLOW_POS_KEY, {}) || {};
    if (!posObj || !Object.keys(posObj).length) delete all[projId];
    else all[projId] = posObj;
    LS.set(FLOW_POS_KEY, all);
  };
  const shortModelName = (m) => String(m || '').replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '');
  const projHist = {
    mode: 'new', // 'new' | 'history'
    scope: 'folder', // 'folder' | 'all'
    projectId: '',
    agent: 'all', // 'all' | 'agy' | 'claude' | 'codex' | 'dsh'
    q: '',
    items: [],
    total: 0,
    folderTotal: 0,
    hasMore: false,
    loading: false,
    error: '',
    selected: null,
    reqSeq: 0,
    searchTimer: null,
  };

  function saveCollapsed() {
    LS.set(COLLAPSE_KEY, [...collapsedProjects]);
  }

  function toggleProjectCollapsed(projectId) {
    if (collapsedProjects.has(projectId)) collapsedProjects.delete(projectId);
    else collapsedProjects.add(projectId);
    saveCollapsed();
    renderSessions();
  }

  function fmtBytesShort(n) {
    n = Number(n) || 0;
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
    return `${(n / (1024 * 1024)).toFixed(1)}MB`;
  }

  function projectColorVar(color) {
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

  // ---- Sidebar Resize (Desktop, compact tree default 220px, compatible with 54px collapsed rail) ----
  const ROSTER_WIDTH_KEY = 'fmux_roster_width_v2';
  const ROSTER_MIN_W = 176;
  const ROSTER_MAX_W = 380;
  function initSidebarResize() {
    const handle = $('rosterResizeHandle');
    const roster = $('sessionRoster');
    const view = $('viewSessions');
    if (!handle || !roster || !view) return;
    const saved = LS.get(ROSTER_WIDTH_KEY, null);
    if (Number.isFinite(saved) && saved >= ROSTER_MIN_W && saved <= ROSTER_MAX_W) {
      view.style.setProperty('--roster-width', `${Math.round(saved)}px`);
    }
    let drag = null;
    handle.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 920 || document.documentElement.classList.contains('sidebar-collapsed')) return;
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      drag = { id: e.pointerId, startX: e.clientX, startW: roster.offsetWidth };
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add('dragging');
    });
    handle.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const next = Math.max(ROSTER_MIN_W, Math.min(ROSTER_MAX_W, Math.round(drag.startW + (e.clientX - drag.startX))));
      view.style.setProperty('--roster-width', `${next}px`);
    });
    const finish = (e) => {
      if (!drag || (e && drag.id !== e.pointerId && e.pointerId !== undefined)) return;
      drag = null;
      handle.classList.remove('dragging');
      const w = roster.offsetWidth;
      if (w >= ROSTER_MIN_W && w <= ROSTER_MAX_W) LS.set(ROSTER_WIDTH_KEY, w);
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('lostpointercapture', finish);
  }

  // ---- Sidebar Quick Search (DeepSeek-style Ctrl+K filter) ----
  function setRosterSearchOpen(open) {
    const wrap = $('rosterSearchWrap');
    const btn = $('rosterSearchBtn');
    const inp = $('rosterSearchInput');
    if (!wrap || !inp) return;
    wrap.style.display = open ? '' : 'none';
    if (btn) btn.classList.toggle('active', open);
    if (open) {
      inp.focus();
      inp.select();
    } else if (state.rosterFilter) {
      state.rosterFilter = '';
      inp.value = '';
      renderSessions();
    }
  }
  if ($('rosterSearchBtn')) {
    $('rosterSearchBtn').onclick = () => {
      const isOpen = $('rosterSearchWrap')?.style.display !== 'none';
      setRosterSearchOpen(!isOpen);
    };
  }
  if ($('rosterSearchInput')) {
    $('rosterSearchInput').addEventListener('input', () => {
      state.rosterFilter = $('rosterSearchInput').value.trim().toLowerCase();
      renderSessions();
    });
    $('rosterSearchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setRosterSearchOpen(false);
      }
    });
  }
  if ($('rosterSearchClear')) {
    $('rosterSearchClear').onclick = () => setRosterSearchOpen(false);
  }
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !e.shiftKey) {
      if (state.mode === 'sessions') {
        e.preventDefault();
        if (document.documentElement.classList.contains('sidebar-collapsed')) {
          $('sidebarToggleBtn')?.click();
        }
        setRosterSearchOpen(true);
      }
    }
  });

  // ---- Hierarchical Tree Ordering (Project -> Lead -> Worker -> Fork) ----
  function buildTreeOrder(items, supervisorKey = '') {
    if (!items || !items.length) return [];
    const byKey = new Map(items.map((s) => [s.key, s]));
    const isSup = (s) => Boolean(s.team?.isSupervisor || (supervisorKey && s.key === supervisorKey));
    const forksByParent = new Map();
    const forkChildKeys = new Set();
    for (const s of items) {
      if (s.btwParentKey && s.btwParentKey !== s.key && byKey.has(s.btwParentKey) && !isSup(s)) {
        if (!forksByParent.has(s.btwParentKey)) forksByParent.set(s.btwParentKey, []);
        forksByParent.get(s.btwParentKey).push(s);
        forkChildKeys.add(s.key);
      }
    }
    const supervisors = items.filter((s) => isSup(s));
    const hasLead = supervisors.length > 0;
    const out = [];
    const visited = new Set();

    const visit = (s, depth, branch) => {
      if (!s || visited.has(s.key)) return;
      visited.add(s.key);
      out.push({
        session: s,
        depth,
        branch,
        isLead: isSup(s),
        isFork: branch === 'fork' || Boolean(s.btwParentName),
      });
      const children = forksByParent.get(s.key) || [];
      for (const ch of children) {
        visit(ch, Math.min(2, depth + 1), 'fork');
      }
    };

    for (const sup of supervisors) visit(sup, 0, 'lead');
    for (const s of items) {
      if (visited.has(s.key) || forkChildKeys.has(s.key)) continue;
      visit(s, hasLead ? 1 : 0, hasLead ? 'worker' : 'direct');
    }
    for (const s of items) {
      if (!visited.has(s.key)) visit(s, hasLead ? 1 : 0, hasLead ? 'worker' : 'direct');
    }

    for (let i = 0; i < out.length; i++) {
      const d = out[i].depth;
      let isLast = true;
      for (let j = i + 1; j < out.length; j++) {
        if (out[j].depth < d) break;
        if (out[j].depth === d) { isLast = false; break; }
      }
      out[i].isBranchLast = isLast;
      // Check if an outer depth=0 sibling still follows below this indented node
      let hasOuterRail0 = false;
      if (d >= 1) {
        for (let j = i + 1; j < out.length; j++) {
          if (out[j].depth === 0) { hasOuterRail0 = true; break; }
        }
      }
      out[i].hasOuterRail0 = hasOuterRail0;
    }
    return out;
  }

  // ---- Unit Card Builder / Patcher (minimal tree row: status + name only) ----
  function upsertUnitCard(parentEl, position, existingCards, s, globalIdx, shouldAnimateDeploy, hasProjects, treeMeta = null) {
    let card = existingCards.get(s.key);
    const isBrandNew = !state.knownUnitKeys.has(s.key);
    state.knownUnitKeys.add(s.key);
    if (!card) {
      card = document.createElement('div');
      card.dataset.key = s.key;
      card.innerHTML = `<span class="u-rail-0" aria-hidden="true"></span><div class="u-top"><div class="u-name-wrap"><span class="u-idx"></span><span class="u-dot" aria-hidden="true"></span><span class="u-branch" aria-hidden="true"></span><span class="u-name"></span><span class="u-super-badge" style="display:none">${esc('🛡️ SUPER')}</span></div><div class="u-top-right"><span class="u-ar" style="display:none"></span><span class="u-chip u-st"></span><button type="button" class="u-move-btn" title="归属 / 移动至项目" aria-label="移动至项目"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M1.5 3.5h5l1.5 2h6.5v7.5h-13z"/></svg></button></div></div>`;
      card.onclick = () => selectSessionKey(s.key);
      card.querySelector('.u-move-btn').onclick = (ev) => {
        ev.stopPropagation();
        const live = state.sessions.find((x) => x.key === s.key) || s;
        openMoveProjectDialog(live);
      };
      if (isBrandNew && shouldAnimateDeploy) {
        card.classList.add('deploy-enter');
        setTimeout(() => card.classList.remove('deploy-enter'), 400);
      }
    }
    if (card.parentElement !== parentEl || (!state.killingKeys.size && parentEl.children[position] !== card)) {
      parentEl.insertBefore(card, state.killingKeys.size ? null : parentEl.children[position] || null);
    }
    card.style.setProperty('--u-idx', String(globalIdx));
    const depth = treeMeta ? Number(treeMeta.depth || 0) : 0;
    const branch = treeMeta ? (treeMeta.branch || 'direct') : 'direct';
    const isLead = Boolean(treeMeta?.isLead || s.team?.isSupervisor);
    const isReviewer = Boolean(!isLead && s.team?.isReviewer);
    const isFork = Boolean(treeMeta?.isFork || s.btwParentName);
    const isBranchLast = Boolean(treeMeta?.isBranchLast);
    const hasOuterRail0 = Boolean(treeMeta?.hasOuterRail0);
    if (card.dataset.depth !== String(depth)) card.dataset.depth = String(depth);
    if (card.dataset.branch !== branch) card.dataset.branch = branch;

    const ar = s.autorun || (isLead && s.projectId ? state.teams?.[s.projectId]?.autorun : null);
    const arState = String(ar?.state || 'off');
    const isAutorunOn = arState === 'running';
    const isAutorunPaused = arState === 'paused';
    const dispSt = getDisplayStatus(s);
    const isActive = !state.selectedProjectId && s.key === state.selectedKey;
    const active = isActive ? ' active' : '';
    const extraFlags = [
      isLead ? 'is-lead' : '',
      isReviewer ? 'is-reviewer' : '',
      isFork ? 'is-fork' : '',
      isAutorunOn ? 'is-autorun' : '',
      isBranchLast ? 'is-branch-last' : '',
      hasOuterRail0 ? 'has-outer-rail-0' : '',
      state.drafts.has(s.key) ? 'has-draft' : '',
      ...['unit-lock-pulse', 'deploy-enter'].filter((c) => card.classList.contains(c)),
    ].filter(Boolean).map((c) => ` ${c}`).join('');
    const nextCls = `unit-card st-${dispSt}${active}${extraFlags}`;
    if (card.className !== nextCls) card.className = nextCls;

    const arEl = card.querySelector('.u-ar');
    if (arEl) {
      if (isAutorunOn) {
        arEl.style.display = '';
        arEl.className = 'u-ar running';
        arEl.textContent = '⚡';
        arEl.title = `AUTORUN 运行中 · ${ar.waveCount || 0}/${ar.maxWaves || 6}W · 剩余 ${fmtAutorunRemain(ar.deadlineAt)}`;
      } else if (isAutorunPaused) {
        arEl.style.display = '';
        arEl.className = 'u-ar paused';
        arEl.textContent = '⚡‖';
        arEl.title = 'AUTORUN 已暂停';
      } else {
        arEl.style.display = 'none';
      }
    }

    const fixedId = pad2(globalIdx + 1);
    const idxEl = card.querySelector('.u-idx');
    if (idxEl && idxEl.textContent !== fixedId) idxEl.textContent = fixedId;

    const branchEl = card.querySelector('.u-branch');
    if (branchEl) {
      const bTxt = isLead ? '◆' : (isReviewer ? '◎' : (isFork ? '↳' : ''));
      const bCls = isLead ? 'u-branch is-lead' : (isReviewer ? 'u-branch is-reviewer' : (isFork ? 'u-branch is-fork' : 'u-branch'));
      if (branchEl.textContent !== bTxt) branchEl.textContent = bTxt;
      if (branchEl.className !== bCls) branchEl.className = bCls;
    }

    const nameEl = card.querySelector('.u-name');
    if (nameEl && nameEl.textContent !== s.name) nameEl.textContent = s.name;

    const superEl = card.querySelector('.u-super-badge');
    if (superEl) {
      const showSuper = Boolean(s.isSuperadmin);
      superEl.style.display = showSuper ? '' : 'none';
      superEl.title = showSuper ? '已授权超级管理员（可跨项目运维，需 /proc 祖先校验）' : '';
    }

    const moveBtn = card.querySelector('.u-move-btn');
    if (moveBtn) moveBtn.dataset.enabled = hasProjects ? '1' : '0';

    const stEl = card.querySelector('.u-st');
    const stText = getDisplayStatusLabel(s);
    const stCls = `u-chip u-st st-${dispSt}`;
    if (stEl.className !== stCls) stEl.className = stCls;
    if (stEl.textContent !== stText) stEl.textContent = stText;

    const tipParts = [s.name, stText];
    if (s.attention?.summary) tipParts.push(`${s.attention.detailLabel || s.attention.label}: ${s.attention.summary}`);
    if (s.team?.discussing) tipParts.push(`${s.team.discussing.id} R${s.team.discussing.round}/${s.team.discussing.maxRounds}`);
    if (isLead) tipParts.push('LEAD');
    if (isAutorunOn) tipParts.push(`⚡ AUTORUN ${ar.waveCount || 0}/${ar.maxWaves || 6}W`);
    else if (isAutorunPaused) tipParts.push('⚡ AUTORUN PAUSED');
    if (isReviewer) tipParts.push('REVIEWER');
    if (s.isSuperadmin) tipParts.push('SUPER');
    if (s.team?.humanTakeover) tipParts.push('MANUAL');
    if (s.kind) tipParts.push(KIND_LABEL[s.kind] || s.kind);
    const mShort = shortModelName(s.model);
    if (mShort) tipParts.push(mShort);
    if (s.btwParentName) tipParts.push(`↳ ${s.btwParentName}`);
    if (s.team?.activeTaskId) tipParts.push(s.team.activeTaskId);
    const tipText = tipParts.join(' · ');
    if (card.title !== tipText) card.title = tipText;
  }

  // ---- Project-Grouped Left Roster Renderer ----
  function renderRoster(list, sessions, hiddenSessions = [], hiddenProjects = []) {
    const allProjects = Array.isArray(state.projects) ? state.projects : [];
    const projects = allProjects.filter((p) => !p.hidden);
    const totalHidden = (hiddenSessions?.length || 0) + (hiddenProjects?.length || 0);
    const q = (state.rosterFilter || '').trim().toLowerCase();
    const matchesQuery = (s, projName = '') => {
      if (!q) return true;
      const hay = `${s.name || ''} ${s.title || ''} ${s.cwd || ''} ${s.kind || ''} ${projName}`.toLowerCase();
      return hay.includes(q);
    };
    const filtered = q
      ? sessions.filter((s) => {
        const p = projects.find((x) => x.id === s.projectId);
        return matchesQuery(s, p?.name || '');
      })
      : sessions;

    const existingCards = new Map([...list.querySelectorAll('.unit-card')].map((el) => [el.dataset.key, el]));
    const keepKeys = new Set(filtered.map((s) => s.key));
    for (const [k, el] of existingCards) {
      if (!keepKeys.has(k) && !state.killingKeys.has(k)) {
        el.remove();
        existingCards.delete(k);
      }
    }

    const emptyEl = list.querySelector(':scope > .empty');
    if (!filtered.length && !projects.length && !state.killingKeys.size) {
      list.querySelectorAll(':scope > .proj-group, :scope > .proj-ungrouped').forEach((el) => el.remove());
      const msg = q
        ? `<div class="empty"><strong>NO MATCHES</strong>未找到匹配「${esc(q)}」的会话或项目</div>`
        : (totalHidden
          ? `<div class="empty"><strong>ALL HIDDEN (${totalHidden})</strong>点击下方 HIDDEN 恢复显示（项目与会话仍在后台运行）</div>`
          : '<div class="empty"><strong>NO UNITS</strong>START A TMUX SESSION OR CLICK + DEPLOY</div>');
      if (!emptyEl || emptyEl.outerHTML !== msg) list.innerHTML = msg;
      return;
    }
    if (emptyEl) emptyEl.remove();

    // Collapsed 54px rail: keep flat unit cards directly in list so vertical rail stays super compact!
    const isCollapsedRail = window.innerWidth > 920 && document.documentElement.classList.contains('sidebar-collapsed');
    if (!projects.length || isCollapsedRail) {
      list.querySelectorAll(':scope > .proj-group, :scope > .proj-ungrouped').forEach((el) => el.remove());
      const shouldAnimateDeploy = state.rosterSeeded;
      const ordered = isCollapsedRail
        ? filtered.map((s) => ({ session: s, depth: 0, branch: 'direct', isFork: false, isBranchLast: false }))
        : buildTreeOrder(filtered);
      ordered.forEach((entry, idx) => {
        const s = entry.session;
        const globalIdx = sessions.indexOf(s);
        upsertUnitCard(list, idx, existingCards, s, globalIdx >= 0 ? globalIdx : idx, shouldAnimateDeploy, projects.length > 0, entry);
      });
      if (sessions.length) state.rosterSeeded = true;
      return;
    }

    // Remove stray top-level cards before placing into project groups / ungrouped container
    const oldGroups = new Map([...list.querySelectorAll(':scope > .proj-group')].map((el) => [el.dataset.pid, el]));
    let ungroupedWrap = list.querySelector(':scope > .proj-ungrouped');
    if (!ungroupedWrap) {
      ungroupedWrap = document.createElement('div');
      ungroupedWrap.className = 'proj-ungrouped';
      ungroupedWrap.innerHTML = '<div class="proj-ungrouped-head"><span>UNASSIGNED</span><span class="proj-u-cnt">0</span></div><div class="proj-group-items"></div>';
      list.appendChild(ungroupedWrap);
    }

    const byProject = new Map();
    const ungrouped = [];
    for (const s of filtered) {
      if (s.projectId && projects.some((p) => p.id === s.projectId)) {
        if (!byProject.has(s.projectId)) byProject.set(s.projectId, []);
        byProject.get(s.projectId).push(s);
      } else {
        ungrouped.push(s);
      }
    }

    const shouldAnimateDeploy = state.rosterSeeded;
    const activeProjIds = new Set();

    let grpIdx = 0;
    for (const p of projects) {
      const pSessions = byProject.get(p.id) || [];
      if (q && !pSessions.length && !p.name.toLowerCase().includes(q) && !(p.description || '').toLowerCase().includes(q)) {
        continue;
      }
      activeProjIds.add(p.id);
      let grp = oldGroups.get(p.id);
      oldGroups.delete(p.id);
      if (!grp) {
        grp = document.createElement('div');
        grp.className = 'proj-group';
        grp.dataset.pid = p.id;
        grp.innerHTML = `<div class="proj-head">
          <button type="button" class="proj-caret-btn" title="展开 / 收起项目会话" aria-label="展开或收起"><span class="proj-caret">▸</span></button>
          <button type="button" class="proj-title-btn" title="打开项目总览 (Project Hub)">
            <span class="proj-dot"></span>
            <span class="proj-name"></span>
          </button>
          <span class="proj-pills"></span>
          <div class="proj-actions">
            <button type="button" class="proj-act-btn proj-add-btn" title="在此项目下新建会话">+</button>
            <button type="button" class="proj-act-btn proj-hide-btn" title="隐藏该项目（会话仍在后台运行，可在下方 HIDDEN 恢复）" aria-label="隐藏项目"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2l12 12"/><path d="M6.5 6.6A2 2 0 0 0 9.4 9.5"/><path d="M9.9 4.2A7 7 0 0 1 14.5 8c-.8 1.4-2 2.6-3.4 3.3"/><path d="M6.1 11.8A7 7 0 0 1 1.5 8c.7-1.2 1.7-2.2 2.9-2.9"/></svg></button>
            <button type="button" class="proj-act-btn proj-edit-btn" title="编辑 / 删除项目">⋯</button>
          </div>
        </div>
        <div class="proj-group-items"></div>`;
        grp.querySelector('.proj-caret-btn').onclick = (e) => {
          e.stopPropagation();
          toggleProjectCollapsed(p.id);
        };
        grp.querySelector('.proj-title-btn').onclick = () => openProjectHub(p.id);
        grp.querySelector('.proj-add-btn').onclick = (e) => {
          e.stopPropagation();
          openProjectHub(p.id, { focusLaunch: true });
        };
        grp.querySelector('.proj-hide-btn').onclick = (e) => {
          e.stopPropagation();
          hideProjectById?.(p.id);
        };
        grp.querySelector('.proj-edit-btn').onclick = (e) => {
          e.stopPropagation();
          const liveP = (state.projects || []).find((x) => x.id === p.id) || p;
          openProjectDialog(liveP);
        };
      }
      const expectedAnchor = list.children[grpIdx] || ungroupedWrap;
      if (expectedAnchor !== grp) {
        list.insertBefore(grp, expectedAnchor);
      }
      grpIdx++;

      const isCollapsed = !q && collapsedProjects.has(p.id);
      const isHubActive = state.selectedProjectId === p.id;
      const hasSelectedSess = !state.selectedProjectId && pSessions.some((x) => x.key === state.selectedKey);
      grp.classList.toggle('collapsed', isCollapsed);
      grp.classList.toggle('hub-active', isHubActive);
      grp.classList.toggle('has-active', hasSelectedSess);

      const dot = grp.querySelector('.proj-dot');
      if (dot) dot.style.background = projectColorVar(p.color);
      const nameEl = grp.querySelector('.proj-name');
      if (nameEl && nameEl.textContent !== p.name) nameEl.textContent = p.name;

      // Compact aggregate counter (shows attention/council/active indicator only when needed)
      const attnSess = pSessions.filter((x) => getDisplayStatus(x) === 'attention');
      const nRun = pSessions.filter((x) => x.status === 'working').length;
      const pTeam = state.teams?.[p.id];
      const pCouncils = pTeam?.councils || [];
      const nEsc = typeof pTeam?.escalatedCouncilCount === 'number'
        ? pTeam.escalatedCouncilCount
        : pCouncils.filter((c) => c.status === 'escalated').length;
      const nDisc = typeof pTeam?.openCouncilCount === 'number'
        ? pTeam.openCouncilCount
        : pCouncils.filter((c) => c.status === 'open').length;
      const pillParts = [];
      const projArRunning = pTeam?.autorun?.state === 'running' || pSessions.some((x) => x.autorun?.state === 'running');
      const projArPaused = !projArRunning && (pTeam?.autorun?.state === 'paused' || pSessions.some((x) => x.autorun?.state === 'paused'));
      if (projArRunning) {
        pillParts.push('<span class="proj-pill autorun" title="⚡ AUTORUN 过夜自治运行中">⚡</span>');
      } else if (projArPaused) {
        pillParts.push('<span class="proj-pill autorun-paused" title="⚡ AUTORUN 已暂停">⚡‖</span>');
      }
      if (attnSess.length) {
        const tip = attnSess.map((x) => `${x.name} (${getDisplayStatusLabel(x, { detailed: true })})`).join('、');
        pillParts.push(`<span class="proj-pill attn" title="${attnSess.length} 个待你处理：${esc(tip)}">!${attnSess.length}</span>`);
      } else if (nEsc) {
        pillParts.push(`<span class="proj-pill attn" title="${nEsc} 个双 Leader 商议待人类拍板">!◎</span>`);
      } else if (nDisc) {
        pillParts.push(`<span class="proj-pill disc" title="${nDisc} 个双 Leader 商议进行中">◎</span>`);
      } else if (nRun) {
        pillParts.push(`<span class="proj-pill run" title="${nRun} 个运行中">${nRun}</span>`);
      }
      pillParts.push(`<span class="proj-pill cnt">${pSessions.length}</span>`);
      const pillsHtml = pillParts.join('');
      const pillsEl = grp.querySelector('.proj-pills');
      if (pillsEl && pillsEl.dataset.sig !== pillsHtml) {
        pillsEl.dataset.sig = pillsHtml;
        pillsEl.innerHTML = pillsHtml;
      }

      const itemsEl = grp.querySelector('.proj-group-items');
      itemsEl.style.display = isCollapsed ? 'none' : '';
      const emptyHint = itemsEl.querySelector(':scope > .proj-empty-hint');
      if (!pSessions.length) {
        if (!emptyHint) {
          const hint = document.createElement('div');
          hint.className = 'proj-empty-hint';
          hint.textContent = '暂无会话 · + 新建';
          hint.onclick = () => openProjectHub(p.id, { focusLaunch: true });
          itemsEl.appendChild(hint);
        }
      } else {
        if (emptyHint) emptyHint.remove();
        const supKey = state.teams?.[p.id]?.supervisorKey || '';
        const ordered = buildTreeOrder(pSessions, supKey);
        ordered.forEach((entry, idx) => {
          const s = entry.session;
          const globalIdx = sessions.indexOf(s);
          upsertUnitCard(itemsEl, idx, existingCards, s, globalIdx >= 0 ? globalIdx : idx, shouldAnimateDeploy, true, entry);
        });
      }
    }

    for (const stale of oldGroups.values()) stale.remove();

    const unItemsEl = ungroupedWrap.querySelector('.proj-group-items');
    ungroupedWrap.style.display = ungrouped.length ? '' : 'none';
    const uCnt = ungroupedWrap.querySelector('.proj-u-cnt');
    if (uCnt) uCnt.textContent = String(ungrouped.length);
    const orderedUngrouped = buildTreeOrder(ungrouped);
    orderedUngrouped.forEach((entry, idx) => {
      const s = entry.session;
      const globalIdx = sessions.indexOf(s);
      upsertUnitCard(unItemsEl, idx, existingCards, s, globalIdx >= 0 ? globalIdx : idx, shouldAnimateDeploy, true, entry);
    });
    if (sessions.length) state.rosterSeeded = true;
  }

  // ---- ChatGPT Projects-style Right-Hand Project Hub ----
  function fmtAgoShort(ms) {
    const ts = Number(ms) || 0;
    if (!ts) return '';
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)}m前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h前`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d前`;
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  async function launchProjectResume(projId, conv, { name = '' } = {}) {
    if (!projId || !conv || projLaunchBusy) return;
    projLaunchBusy = true;
    const btn = $('projLaunchSubmit');
    if (btn) { btn.disabled = true; btn.textContent = 'RESUMING…'; }
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: String(name || '').trim(),
          agent: conv.agent,
          cwd: conv.cwd || '',
          resume: `${conv.agent}:${conv.id}`,
          injectContext: false,
        }),
      });
      projHist.selected = null;
      if ($('projLaunchName')) $('projLaunchName').value = '';
      if (res.session?.key) {
        registerRecentlyCreated?.(res.session);
        selectSessionKey(res.session.key);
      }
    } catch (err) {
      alert(err.message);
    } finally {
      projLaunchBusy = false;
      renderProjectHistoryUI();
    }
  }

  function renderProjectHistoryUI() {
    const projId = state.selectedProjectId;
    const project = projId ? (state.projects || []).find((p) => p.id === projId) : null;
    const isHist = projHist.mode === 'history';
    $('projModeNew')?.classList.toggle('active', !isHist);
    $('projModeHist')?.classList.toggle('active', isHist);
    if ($('projNewPanel')) $('projNewPanel').style.display = isHist ? 'none' : '';
    if ($('projHistPanel')) $('projHistPanel').style.display = isHist ? 'flex' : 'none';
    if ($('projLaunchInjectWrap')) $('projLaunchInjectWrap').style.display = isHist ? 'none' : '';
    if ($('projLaunchWtWrap')) {
      const git = projId ? hubCache.get(projId)?.gitInfo : null;
      $('projLaunchWtWrap').style.display = (!isHist && git?.isGit) ? '' : 'none';
    }
    const badge = $('projHistBadge');
    if (badge) {
      const cnt = projHist.projectId === projId ? projHist.folderTotal : 0;
      badge.textContent = String(cnt);
      badge.style.display = cnt > 0 ? '' : 'none';
    }
    const submitBtn = $('projLaunchSubmit');
    if (submitBtn && !projLaunchBusy) {
      if (isHist) {
        submitBtn.textContent = projHist.selected ? 'RESUME SELECTED ↗' : '请先点选历史对话';
        submitBtn.disabled = !projHist.selected;
      } else {
        submitBtn.textContent = 'LAUNCH SESSION ↗';
        submitBtn.disabled = false;
      }
    }

    if (!isHist) return;

    const inFolder = Boolean(project?.rootCwd) && projHist.scope !== 'all';
    const scopeBtn = $('projHistScopeBtn');
    if (scopeBtn) {
      scopeBtn.style.display = project?.rootCwd ? '' : 'none';
      scopeBtn.textContent = inFolder ? '📁 本目录内' : '🌐 全部目录';
      scopeBtn.classList.toggle('cyan', inFolder);
      scopeBtn.classList.toggle('ghost', !inFolder);
    }
    const countEl = $('projHistCount');
    const selEl = $('projHistSelected');
    const listEl = $('projHistList');
    if (countEl) {
      if (projHist.loading && !projHist.items.length) countEl.textContent = '检索中…';
      else if (inFolder) countEl.textContent = `目录内 ${projHist.items.length} / ${projHist.total} 条`;
      else countEl.textContent = `全部目录 ${projHist.items.length} / ${projHist.total} 条`;
    }
    if (selEl) {
      if (projHist.selected) {
        const c = projHist.selected;
        selEl.style.display = '';
        selEl.innerHTML = `<span>已选：<strong>${esc(c.title || c.id)}</strong> · ${esc((KIND_LABEL[c.agent] || c.agent).toUpperCase())}</span><button type="button" class="btn xs ghost" id="projHistClearSel">取消</button>`;
        if ($('projHistClearSel')) $('projHistClearSel').onclick = () => { projHist.selected = null; renderProjectHistoryUI(); };
      } else {
        selEl.style.display = 'none';
        selEl.innerHTML = '';
      }
    }
    if (!listEl) return;
    if (projHist.loading && !projHist.items.length) {
      listEl.innerHTML = `<div class="proj-hist-empty">${inFolder ? '正在检索项目文件夹内的历史对话…' : '正在检索全部目录的历史对话…'}</div>`;
      return;
    }
    if (projHist.error && !projHist.items.length) {
      listEl.innerHTML = `<div class="proj-hist-empty" style="color:var(--red)">检索历史失败：${esc(projHist.error)}</div>`;
      return;
    }
    if (!projHist.items.length) {
      const msg = projHist.q
        ? `未在${inFolder ? '本项目目录' : '全部目录'}找到包含「${esc(projHist.q)}」的历史对话`
        : (inFolder ? `目录 ${esc(shortHome(project.rootCwd))} 下暂无可恢复的历史对话` : '暂无可恢复的历史对话');
      const switchHtml = inFolder
        ? `<div style="margin-top:8px"><button type="button" class="btn xs cyan" id="projHistFallbackAll">🌐 改为检索全部目录（如 ~ 下的旧会话）</button></div>`
        : '';
      listEl.innerHTML = `<div class="proj-hist-empty">${msg}${switchHtml}</div>`;
      if ($('projHistFallbackAll')) {
        $('projHistFallbackAll').onclick = () => {
          projHist.scope = 'all';
          loadProjectHistory({ append: false });
        };
      }
      return;
    }
    const selKey = projHist.selected ? `${projHist.selected.agent}:${projHist.selected.id}` : '';
    const rowsHtml = projHist.items.map((c, idx) => {
      const key = `${c.agent}:${c.id}`;
      const isSel = selKey === key;
      const title = String(c.title || '(未命名对话)').trim();
      const prev = String(c.lastPrompt || '').replace(/\s+/g, ' ').trim();
      const showPrev = prev && prev !== title && !title.startsWith(prev.slice(0, 24));
      const relCwd = project?.rootCwd && c.cwd?.startsWith(project.rootCwd)
        ? (c.cwd.slice(project.rootCwd.length).replace(/^\/+/, '') || '.')
        : shortHome(c.cwd || '');
      const stepTag = c.steps > 0 ? `<span class="proj-hist-steps">${c.steps}${c.agent === 'dsh' ? '轮' : ' steps'}</span>` : '';
      return `<div class="proj-hist-row${isSel ? ' selected' : ''}" data-phidx="${idx}">
        <div class="proj-hist-main">
          <div class="proj-hist-top">
            <span class="u-chip">${esc((KIND_LABEL[c.agent] || c.agent).toUpperCase())}</span>
            <span class="proj-hist-title">${esc(title)}</span>
            ${stepTag}
            <span class="proj-hist-ago">${esc(fmtAgoShort(c.updatedAt))}</span>
          </div>
          ${showPrev ? `<div class="proj-hist-prev">${esc(prev.slice(0, 120))}</div>` : ''}
          <div class="proj-hist-meta"><span>📁 ${esc(relCwd)}</span><span>${esc(String(c.id || '').slice(0, 10))}</span></div>
        </div>
        <button type="button" class="btn xs cyan proj-hist-resume" data-phres="${idx}" title="立即恢复该历史对话到此 Project">RESUME ↗</button>
      </div>`;
    }).join('');
    const rem = Math.max(0, projHist.total - projHist.items.length);
    const errHtml = projHist.error
      ? `<div class="proj-hist-empty" style="color:var(--red)">检索历史失败：${esc(projHist.error)}</div>`
      : '';
    const moreHtml = projHist.hasMore
      ? `<button type="button" class="deploy-load-more" id="projHistMore" ${projHist.loading ? 'disabled' : ''}>${projHist.loading ? 'LOADING…' : `LOAD MORE (+${Math.min(30, rem)} · 剩余 ${rem} 条)`}</button>`
      : '';
    listEl.innerHTML = rowsHtml + errHtml + moreHtml;
    listEl.querySelectorAll('.proj-hist-row').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('.proj-hist-resume')) return;
        const item = projHist.items[Number(row.dataset.phidx)];
        if (!item) return;
        const k = `${item.agent}:${item.id}`;
        projHist.selected = (projHist.selected && `${projHist.selected.agent}:${projHist.selected.id}` === k) ? null : item;
        renderProjectHistoryUI();
      };
    });
    listEl.querySelectorAll('.proj-hist-resume').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const item = projHist.items[Number(b.dataset.phres)];
        if (item && projId) launchProjectResume(projId, item, { name: $('projLaunchName')?.value.trim() || '' });
      };
    });
    if ($('projHistMore')) $('projHistMore').onclick = () => loadProjectHistory({ append: true });
  }

  async function loadProjectHistory({ append = false, silentCountOnly = false } = {}) {
    const projId = state.selectedProjectId;
    const project = projId ? (state.projects || []).find((p) => p.id === projId) : null;
    if (!project) return;
    const offset = append ? projHist.items.length : 0;
    const seq = ++projHist.reqSeq;
    projHist.projectId = projId;
    if (!silentCountOnly) {
      projHist.loading = true;
      projHist.error = '';
      if (!append) projHist.items = [];
      renderProjectHistoryUI();
    }
    try {
      const params = new URLSearchParams({
        agent: projHist.agent || 'all',
        limit: '30',
        offset: String(offset),
      });
      const useFolderScope = Boolean(project.rootCwd) && (silentCountOnly || projHist.scope !== 'all');
      if (useFolderScope) params.set('cwd', project.rootCwd);
      if (!silentCountOnly && projHist.q) params.set('q', projHist.q);
      const data = await api(`/api/history?${params.toString()}`);
      if (seq !== projHist.reqSeq || state.selectedProjectId !== projId) return;
      const list = Array.isArray(data.conversations) ? data.conversations : [];
      const total = typeof data.total === 'number' ? data.total : list.length;
      if (useFolderScope && !projHist.q && (projHist.agent === 'all' || silentCountOnly)) {
        projHist.folderTotal = total;
      }
      if (!silentCountOnly) {
        projHist.items = append ? [...projHist.items, ...list] : list;
        projHist.total = total;
        projHist.hasMore = Boolean(data.hasMore);
      }
    } catch (err) {
      if (seq !== projHist.reqSeq) return;
      if (!silentCountOnly) {
        projHist.error = err?.message || '未知错误';
      }
    } finally {
      if (seq === projHist.reqSeq) {
        projHist.loading = false;
        renderProjectHistoryUI();
      }
    }
  }

  function openProjectHub(projectId, { focusLaunch = false, tab = '' } = {}) {
    if (!projectId) return;
    const changed = state.selectedProjectId !== projectId;
    state.selectedProjectId = projectId;
    hubEditMode = false;
    if (tab) teamTab = tab;
    else if (changed) teamTab = 'tasks';
    if (changed) {
      projHist.mode = 'new';
      projHist.scope = 'folder';
      projHist.agent = 'all';
      projHist.q = '';
      projHist.selected = null;
      projHist.items = [];
      projHist.total = 0;
      projHist.folderTotal = 0;
      projHist.error = '';
      if ($('projHistSearch')) $('projHistSearch').value = '';
      flowState.projectId = projectId;
      flowState.selectedNodeId = '';
      flowState.selectedEdgeId = '';
      flowState.hoverEdgeId = '';
      flowState.userChoseScope = false;
      flowState.scope = 'open';
    }
    renderSessions();
    renderWorkspace();
    fetchProjectHubContext(projectId, { force: true });
    fetchProjectTeam(projectId, { force: true });
    loadProjectHistory({ append: false, silentCountOnly: projHist.mode !== 'history' });
    if (focusLaunch) {
      setTimeout(() => {
        $('projLaunchForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('projLaunchPrompt')?.focus();
      }, 40);
    }
  }

  function closeProjectHub() {
    if (!state.selectedProjectId) return;
    state.selectedProjectId = null;
    hubEditMode = false;
  }

  async function fetchProjectHubContext(projectId, { force = false } = {}) {
    if (!projectId) return;
    const cached = hubCache.get(projectId);
    if (!force && cached && Date.now() - cached.fetchedAt < 10000) return;
    const seq = ++hubFetchSeq;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(projectId)}/context`);
      if (seq !== hubFetchSeq) return;
      hubCache.set(projectId, {
        content: data.content || '',
        path: data.path || '',
        updatedAt: data.updatedAt || 0,
        gitInfo: data.gitInfo || null,
        fetchedAt: Date.now(),
      });
      if (state.selectedProjectId === projectId) renderProjectHub();
    } catch {}
  }

  async function fetchProjectTeam(projectId, { force = false, sessSig = '' } = {}) {
    if (!projectId) return;
    const existing = state.teams?.[projectId];
    const meta = teamFetchMeta.get(projectId);
    const now = Date.now();
    const needsForSummary = !existing || existing.summaryOnly;
    const needsForRev = Boolean(existing && !existing.summaryOnly && existing._summaryRev !== undefined && existing._summaryRev !== existing.rev);
    const needsForSess = Boolean(sessSig && meta?.sessSig && meta.sessSig !== sessSig && (now - (meta.fetchedAt || 0) > 1200));
    if (!force && !needsForSummary && !needsForRev && !needsForSess) return;
    if (teamFetchInflight.has(projectId)) return teamFetchInflight.get(projectId);
    const seq = ++teamFetchSeq;
    const req = (async () => {
      let ok = false;
      try {
        const data = await api(`/api/projects/${encodeURIComponent(projectId)}/team`);
        if (!data?.team) return;
        const curSummaryRev = state.teams?.[projectId]?._summaryRev;
        state.teams = {
          ...(state.teams || {}),
          [projectId]: {
            ...data.team,
            _summaryRev: typeof curSummaryRev === 'number' && curSummaryRev > (data.team.rev || 0) ? curSummaryRev : data.team.rev,
          },
        };
        teamFetchMeta.set(projectId, { fetchedAt: Date.now(), sessSig: sessSig || meta?.sessSig || '', rev: data.team.rev || 0 });
        ok = true;
        if (state.selectedProjectId === projectId && seq === teamFetchSeq) renderProjectHub();
      } catch {}
      finally {
        teamFetchInflight.delete(projectId);
        const latest = state.teams?.[projectId];
        if (ok && state.selectedProjectId === projectId && latest && !latest.summaryOnly && typeof latest._summaryRev === 'number' && latest._summaryRev > (latest.rev || 0)) {
          fetchProjectTeam(projectId, { force: true, sessSig });
        }
      }
    })();
    teamFetchInflight.set(projectId, req);
    return req;
  }

  function renderProjectHub() {
    const hub = $('projectHub');
    if (!hub) return;
    const projId = state.selectedProjectId;
    const project = projId ? (state.projects || []).find((p) => p.id === projId) : null;
    if (!project) {
      hub.style.display = 'none';
      return;
    }
    hub.style.display = 'flex';
    window.FMUX_KR?.renderProjectCard?.();
    const ctxData = hubCache.get(projId) || null;
    if (!ctxData) fetchProjectHubContext(projId);

    const allSessions = (state.sessions || []).filter((s) => s.projectId === projId);
    const activeSessions = allSessions.filter((s) => !s.hidden);
    const teamSessSig = activeSessions.map((s) => `${s.key}:${s.status}:${s.attention?.kind || ''}:${s.team?.activeTaskId || ''}:${s.team?.discussing?.round || 0}`).join('|');
    fetchProjectTeam(projId, { sessSig: teamSessSig });
    const archivedSessions = allSessions.filter((s) => s.hidden);
    const git = ctxData?.gitInfo;

    const agents = (state.agents || ['agy', 'claude', 'codex', 'dsh']).filter((a) => a !== 'shell');
    if (!agents.includes(hubAgent) && agents.length) hubAgent = agents[0];

    const headDot = $('projHubDot');
    if (headDot) headDot.style.background = projectColorVar(project.color);
    if ($('projHubName')) $('projHubName').textContent = project.name;
    const descEl = $('projHubDesc');
    if (descEl) {
      const desc = String(project.description || '').trim();
      descEl.textContent = desc;
      descEl.style.display = desc ? '' : 'none';
    }

    const metaChips = [];
    if (project.rootCwd) metaChips.push(`<span class="u-chip" title="${esc(project.rootCwd)}">${esc(project.rootCwd.replace(/^\/home\/[^/]+/, '~'))}</span>`);
    if (git?.isGit && git.branch) {
      metaChips.push(`<span class="u-chip st-background">⎇ ${esc(git.branch)}${git.dirty ? ` · ${git.dirty}` : ''}</span>`);
      if ((git.worktrees || []).length > 1) {
        metaChips.push(`<span class="u-chip">WT:${git.worktrees.length}</span>`);
      }
    }
    metaChips.push(`<span class="u-chip">${activeSessions.length} LIVE${archivedSessions.length ? ` · ${archivedSessions.length} HIDDEN` : ''}</span>`);
    const metaEl = $('projHubMeta');
    const metaHtml = metaChips.join('');
    if (metaEl && metaEl.dataset.sig !== metaHtml) {
      metaEl.dataset.sig = metaHtml;
      metaEl.innerHTML = metaHtml;
    }

    // Agent selector bar inside Quick Launch (adds ALL filter in History mode)
    const agentBar = $('projLaunchAgents');
    if (agentBar) {
      const isHist = projHist.mode === 'history';
      const opts = isHist ? ['all', ...agents.filter((a) => ['agy', 'claude', 'codex', 'dsh'].includes(a))] : agents;
      const curA = isHist ? projHist.agent : hubAgent;
      const aHtml = opts.map((a) => `<button type="button" class="proj-agent-pill${a === curA ? ' active' : ''}" data-pa="${esc(a)}">${esc(a === 'all' ? 'ALL' : (KIND_LABEL[a] || a).toUpperCase())}</button>`).join('');
      if (agentBar.dataset.sig !== aHtml) {
        agentBar.dataset.sig = aHtml;
        agentBar.innerHTML = aHtml;
        agentBar.querySelectorAll('[data-pa]').forEach((b) => {
          b.onclick = () => {
            if (projHist.mode === 'history') {
              projHist.agent = b.dataset.pa;
              projHist.selected = null;
              renderProjectHub();
              loadProjectHistory({ append: false });
            } else {
              hubAgent = b.dataset.pa;
              renderProjectHub();
            }
          };
        });
      }
    }
    renderProjectHistoryUI();
    renderProjectTeam(projId, project, activeSessions);

    // Active sessions grid
    const sessWrap = $('projHubSessions');
    if (sessWrap) {
      const teamInfo = (state.teams || {})[projId] || null;
      const orderedActive = [...activeSessions].sort((a, b) => Number(Boolean(b.team?.isSupervisor)) - Number(Boolean(a.team?.isSupervisor)));
      const sessSig = JSON.stringify([
        teamInfo?.supervisorId || '',
        orderedActive.map((s) => [s.key, s.name, s.status, s.model, s.title, s.note, s.lastText, s.health?.turnCount, s.health?.fileBytes, s.runningTasks, s.attention?.kind || '', s.attention?.label || '', s.attention?.source || '', s.attention?.summary || '', s.team?.isSupervisor, s.team?.isReviewer, s.team?.discussing?.id, s.team?.discussing?.phase, s.team?.discussing?.round, s.team?.discussing?.maxRounds, s.team?.discussing?.waitingOn, s.team?.humanTakeover, s.team?.activeTaskId, s.team?.role]),
      ]);
      if (sessWrap.dataset.sig !== sessSig) {
        sessWrap.dataset.sig = sessSig;
        if (!orderedActive.length) {
          sessWrap.innerHTML = '<div class="proj-hub-empty">该项目暂无活跃会话。直接在上方输入任务，或将已有会话移入此项目。</div>';
        } else {
          sessWrap.innerHTML = orderedActive.map((s) => {
            const dispSt = getDisplayStatus(s);
            const stLbl = getDisplayStatusLabel(s, { withRound: true, detailed: true });
            const chipTip = dispSt === 'attention' && s.attention
              ? getAttentionTitle(s.attention)
              : (s.team?.discussing ? getDiscussingTitle(s.team.discussing) : '');
            const isCouncilJump = dispSt === 'discussing' || s.attention?.source === 'council_escalated';
            const isLead = Boolean(s.team?.isSupervisor);
            const isReviewer = Boolean(!isLead && s.team?.isReviewer);
            const isHuman = Boolean(s.team?.humanTakeover);
            const hasLead = Boolean(teamInfo?.supervisorId);
            const isLong = s.health?.pressure === 'high';
            const prev = s.note || s.lastText || s.title || '';
            const mShort = shortModelName(s.model);
            return `<div class="proj-sess-card st-${esc(dispSt)}${isLead ? ' is-lead' : ''}${isReviewer ? ' is-reviewer' : ''}" data-pskey="${esc(s.key)}">
              <div class="proj-sess-top">
                <div class="proj-sess-name-wrap">
                  ${isLead ? '<span class="u-chip st-lead">◆ LEAD</span>' : ''}
                  ${isReviewer ? '<span class="u-chip st-council">◎ REV</span>' : ''}
                  <span class="proj-sess-name">${esc(s.name)}</span>
                  <span class="u-chip">${esc(KIND_LABEL[s.kind] || s.kind)}</span>
                  ${mShort ? `<span class="u-chip chip-model" title="${esc(s.model)}">${esc(mShort)}</span>` : ''}
                  ${!isLead && !isReviewer && s.team?.role && s.team.role !== 'Worker' ? `<span class="u-chip">${esc(s.team.role)}</span>` : ''}
                  ${!isLead && s.team?.activeTaskId ? `<span class="u-chip st-background" title="${esc(s.team.activeTaskTitle || '')}">${esc(s.team.activeTaskId)}</span>` : ''}
                  ${isHuman ? '<span class="u-chip st-human">MANUAL</span>' : ''}
                  ${s.btwParentName ? `<span class="u-chip st-background">↳ ${esc(s.btwParentName)}</span>` : ''}
                  ${isLong ? '<span class="u-chip st-blocked" title="长会话建议 HANDOFF">LONG</span>' : ''}
                </div>
                <span class="u-chip st-${esc(dispSt)}"${isCouncilJump ? ' data-discjump="1"' : ''}${chipTip ? ` title="${esc(chipTip)}"` : ''}>${esc(stLbl)}</span>
              </div>
              ${prev ? `<div class="proj-sess-prev">${esc(prev.slice(0, 120))}</div>` : ''}
              <div class="proj-sess-foot">
                <span class="proj-sess-cwd">${esc((s.cwd || '').replace(/^\/home\/[^/]+/, '~'))}</span>
                <div class="proj-sess-btns">
                  ${s.kind !== 'shell' ? `<button type="button" class="btn xs ${isLead ? 'btn-lead active' : 'ghost'}" data-psact="${isLead ? 'unset-lead' : 'set-lead'}" data-key="${esc(s.key)}" title="${isLead ? '取消主管指定' : '设为项目主管 (Supervisor)'}">${isLead ? '◆ LEAD' : '设主管'}</button>` : ''}
                  ${!isLead && hasLead && s.kind !== 'shell' ? `<button type="button" class="btn xs ${isHuman ? 'btn-lead' : 'ghost'}" data-psact="${isHuman ? 'handback' : 'takeover'}" data-key="${esc(s.key)}" title="${isHuman ? '结束人工接管，交回主管' : '人工接管，暂缓主管派单'}">${isHuman ? '交回主管' : '接管'}</button>` : ''}
                  ${s.kind !== 'shell' ? `<button type="button" class="btn xs ghost" data-psact="fork" data-key="${esc(s.key)}" title="分叉新会话">FORK</button>` : ''}
                  ${s.kind !== 'shell' ? `<button type="button" class="btn xs ghost" data-psact="handoff" data-key="${esc(s.key)}" title="长会话交接">HANDOFF</button>` : ''}
                  <button type="button" class="btn xs ghost" data-psact="hide" data-key="${esc(s.key)}" title="隐藏到归档区">HIDE</button>
                </div>
              </div>
            </div>`;
          }).join('');
          sessWrap.querySelectorAll('.proj-sess-card').forEach((card) => {
            card.onclick = (e) => {
              if (e.target.closest('button, [data-discjump]')) return;
              selectSessionKey(card.dataset.pskey);
            };
          });
          sessWrap.querySelectorAll('[data-discjump]').forEach((chip) => {
            chip.onclick = (e) => {
              e.stopPropagation();
              teamTab = 'council';
              renderProjectHub();
              $('projTeamCouncils')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            };
          });
          sessWrap.querySelectorAll('[data-psact]').forEach((btn) => {
            btn.onclick = (e) => {
              e.stopPropagation();
              const k = btn.dataset.key;
              const act = btn.dataset.psact;
              if (act === 'open') selectSessionKey(k);
              else if (act === 'hide') hideSessionByKey(k);
              else if (act === 'set-lead') setProjectSupervisor(projId, k, true);
              else if (act === 'unset-lead') setProjectSupervisor(projId, '', false);
              else if (act === 'takeover') toggleWorkerTakeover(projId, k, true);
              else if (act === 'handback') toggleWorkerTakeover(projId, k, false);
              else if (act === 'fork') {
                const sess = state.sessions.find((x) => x.key === k);
                if (sess) forkSessionInProject?.(sess);
              } else if (act === 'handoff') {
                const sess = state.sessions.find((x) => x.key === k);
                if (sess) openHandoffDialog(sess);
              }
            };
          });
        }
      }
    }

    // Archived / Hidden sessions belonging to this Project
    const archSection = $('projHubArchivedWrap');
    const archList = $('projHubArchived');
    if (archSection && archList) {
      archSection.style.display = archivedSessions.length ? '' : 'none';
      const archSig = JSON.stringify(archivedSessions.map((s) => [s.key, s.name, s.status, s.title]));
      if (archList.dataset.sig !== archSig) {
        archList.dataset.sig = archSig;
        archList.innerHTML = archivedSessions.map((s) => `<div class="proj-arch-row">
          <div class="proj-arch-info">
            <strong>${esc(s.name)}</strong>
            <span>${esc(KIND_LABEL[s.kind] || s.kind)} · ${esc(STATUS_LABEL[s.status] || s.status)}${s.title ? ` · ${esc(s.title)}` : ''}</span>
          </div>
          <button type="button" class="btn xs cyan" data-prestore="${esc(s.key)}">RESTORE ↗</button>
        </div>`).join('');
        archList.querySelectorAll('[data-prestore]').forEach((b) => {
          b.onclick = () => unhideSessionByKey(b.dataset.prestore, { openAfter: true });
        });
      }
    }

    // Shared Project Context (`PROJECT.md`) Viewer / Editor
    const ctxPathEl = $('projCtxPath');
    if (ctxPathEl) {
      ctxPathEl.textContent = (ctxData?.path || project.contextPath || 'PROJECT.md').replace(/^\/home\/[^/]+/, '~');
    }
    const refreshNoteEl = $('projCtxRefreshStatus');
    if (refreshNoteEl) refreshNoteEl.textContent = hubRefreshNotices.get(projId) || '';
    const viewEl = $('projCtxPreview');
    const editWrap = $('projCtxEditWrap');
    const editBtn = $('projCtxEditBtn');
    if (viewEl && editWrap && editBtn) {
      viewEl.style.display = hubEditMode ? 'none' : '';
      editWrap.style.display = hubEditMode ? 'flex' : 'none';
      editBtn.textContent = hubEditMode ? 'PREVIEW' : 'EDIT';
      if (!hubEditMode) {
        const md = ctxData?.content || '';
        const mdSig = `${projId}:${ctxData?.updatedAt || 0}:${md.length}`;
        if (viewEl.dataset.sig !== mdSig) {
          viewEl.dataset.sig = mdSig;
          viewEl.innerHTML = md.trim()
            ? (typeof renderMarkdown === 'function' ? renderMarkdown(md, 0, { cwd: project.rootCwd || '' }) : `<pre>${esc(md)}</pre>`)
            : '<div class="proj-ctx-empty"><strong>PROJECT.md 尚未创建</strong><p>点击右上角 <code>EDIT</code> 记录项目目标、关键架构决策、当前分工或避坑记录；或对任意长会话执行 <code>HANDOFF ↪</code> 时自动沉淀交接里程碑。</p></div>';
        }
      }
    }
  }

  // Wire Project Hub buttons
  if ($('projCtxPreview')) {
    $('projCtxPreview').addEventListener('click', (e) => {
      const btn = e.target.closest('.code-copy');
      if (!btn) return;
      e.preventDefault();
      const pre = btn.closest('.code-frame')?.querySelector('pre');
      if (!pre) return;
      const txt = pre.textContent || '';
      if (typeof copyPlainText === 'function') copyPlainText(txt);
      else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(txt).catch(() => {});
      btn.textContent = 'COPIED';
      setTimeout(() => { btn.textContent = 'COPY'; }, 1200);
    });
  }
  if ($('projHubHideBtn')) {
    $('projHubHideBtn').onclick = () => {
      const projId = state.selectedProjectId;
      if (projId) hideProjectById?.(projId);
    };
  }
  if ($('projHubEditBtn')) {
    $('projHubEditBtn').onclick = () => {
      const p = (state.projects || []).find((x) => x.id === state.selectedProjectId);
      if (p) openProjectDialog(p);
    };
  }
  if ($('projCtxEditBtn')) {
    $('projCtxEditBtn').onclick = () => {
      const projId = state.selectedProjectId;
      if (!projId) return;
      hubEditMode = !hubEditMode;
      if (hubEditMode && $('projCtxTextarea')) {
        $('projCtxTextarea').value = hubCache.get(projId)?.content || '';
        setTimeout(() => $('projCtxTextarea')?.focus(), 20);
      }
      renderProjectHub();
    };
  }
  async function saveProjectContext() {
    const projId = state.selectedProjectId;
    if (!projId || !$('projCtxTextarea')) return;
    const btn = $('projCtxSaveBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'SAVING…'; }
    try {
      const content = $('projCtxTextarea').value;
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/context`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const prev = hubCache.get(projId) || {};
      hubCache.set(projId, { ...prev, content: res.content, path: res.path, updatedAt: res.updatedAt, fetchedAt: Date.now() });
      hubEditMode = false;
      renderProjectHub();
    } catch (err) {
      alert(err.message);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'SAVE PROJECT.md'; }
    }
  }
  if ($('projCtxSaveBtn')) $('projCtxSaveBtn').onclick = saveProjectContext;
  async function refreshProjectContextByAI() {
    const projId = state.selectedProjectId;
    if (!projId) return;
    const btn = $('projCtxRefreshBtn');
    if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/context/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const prev = hubCache.get(projId) || {};
      const content = res.content || '';
      hubCache.set(projId, {
        ...prev,
        content,
        path: res.path || prev.path || '',
        updatedAt: res.updatedAt || Date.now(),
        fetchedAt: Date.now(),
      });
      if ($('projCtxTextarea')) $('projCtxTextarea').value = content;
      const timeText = res.updatedAt ? ` · ${new Date(res.updatedAt).toLocaleTimeString()}` : '';
      hubRefreshNotices.set(projId, `已刷新 ${fmtBytesShort(res.bytes)}${timeText}`);
      if (state.selectedProjectId === projId) renderProjectHub();
    } catch (err) {
      alert(err.message || 'PROJECT.md 刷新失败');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '⚡ AI 刷新'; }
    }
  }
  if ($('projCtxRefreshBtn')) $('projCtxRefreshBtn').onclick = refreshProjectContextByAI;
  if ($('projCtxTextarea')) {
    $('projCtxTextarea').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveProjectContext();
      }
    });
  }
  if ($('projModeNew')) {
    $('projModeNew').onclick = () => {
      projHist.mode = 'new';
      renderProjectHub();
    };
  }
  if ($('projModeHist')) {
    $('projModeHist').onclick = () => {
      projHist.mode = 'history';
      renderProjectHub();
      loadProjectHistory({ append: false });
      setTimeout(() => $('projHistSearch')?.focus(), 30);
    };
  }
  if ($('projHistScopeBtn')) {
    $('projHistScopeBtn').onclick = () => {
      projHist.scope = projHist.scope === 'all' ? 'folder' : 'all';
      projHist.selected = null;
      loadProjectHistory({ append: false });
    };
  }
  if ($('projHistSearch')) {
    $('projHistSearch').addEventListener('input', () => {
      clearTimeout(projHist.searchTimer);
      projHist.searchTimer = setTimeout(() => {
        projHist.q = $('projHistSearch').value.trim();
        loadProjectHistory({ append: false });
      }, 160);
    });
  }
  if ($('projLaunchForm')) {
    $('projLaunchForm').onsubmit = async (e) => {
      e.preventDefault();
      const projId = state.selectedProjectId;
      if (!projId) return;
      if (projHist.mode === 'history') {
        if (!projHist.selected) return;
        await launchProjectResume(projId, projHist.selected, { name: $('projLaunchName')?.value.trim() || '' });
        return;
      }
      const btn = $('projLaunchSubmit');
      const promptEl = $('projLaunchPrompt');
      const nameEl = $('projLaunchName');
      const injectEl = $('projLaunchInject');
      const wtEl = $('projLaunchWt');
      if (projLaunchBusy) return;
      projLaunchBusy = true;
      if (btn) { btn.disabled = true; btn.textContent = 'LAUNCHING…'; }
      try {
        const res = await api(`/api/projects/${encodeURIComponent(projId)}/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: nameEl?.value.trim() || '',
            agent: hubAgent,
            prompt: promptEl?.value.trim() || '',
            injectContext: injectEl ? injectEl.checked : true,
            useWorktree: wtEl ? wtEl.checked : false,
          }),
        });
        if (promptEl) promptEl.value = '';
        if (nameEl) nameEl.value = '';
        if (wtEl) wtEl.checked = false;
        if (res.session?.key) {
          registerRecentlyCreated?.(res.session);
          selectSessionKey(res.session.key);
        }
      } catch (err) {
        alert(err.message);
      } finally {
        projLaunchBusy = false;
        renderProjectHistoryUI();
      }
    };
  }
  if ($('projLaunchPrompt')) {
    $('projLaunchPrompt').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        $('projLaunchForm')?.requestSubmit();
      }
    });
  }

  // ---- Interactive Server-Side Directory Picker (Click-to-Browse, zero manual typing) ----
  let dirPickerState = { current: '', parent: '', home: '', entries: [], onPick: null, reqSeq: 0 };

  function shortHome(p) {
    return String(p || '').replace(/^\/home\/[^/]+/, '~').replace(/^\/Users\/[^/]+/, '~') || '~';
  }

  function renderDirPicker() {
    const listEl = $('dirPickerList');
    const crumbsEl = $('dirBreadcrumbs');
    const curEl = $('dirCurrentPath');
    const upBtn = $('dirUpBtn');
    const filter = ($('dirFilterInput')?.value || '').trim().toLowerCase();
    const { current, parent, home, entries } = dirPickerState;

    if (curEl) curEl.textContent = current || '~';
    if (upBtn) upBtn.disabled = !parent;

    if (crumbsEl) {
      const parts = [];
      if (current) {
        const isUnderHome = home && (current === home || current.startsWith(`${home}/`));
        if (isUnderHome) {
          parts.push({ label: '~', path: home });
          const rel = current.slice(home.length).replace(/^\/+/, '');
          let acc = home;
          for (const seg of rel ? rel.split('/') : []) {
            acc = `${acc}/${seg}`;
            parts.push({ label: seg, path: acc });
          }
        } else {
          parts.push({ label: '/', path: '/' });
          let acc = '';
          for (const seg of current.split('/').filter(Boolean)) {
            acc = `${acc}/${seg}`;
            parts.push({ label: seg, path: acc });
          }
        }
      }
      crumbsEl.innerHTML = parts.map((p, i) => `${i > 0 ? '<span class="dir-sep">/</span>' : ''}<button type="button" class="dir-crumb${i === parts.length - 1 ? ' active' : ''}" data-dpath="${esc(p.path)}">${esc(p.label)}</button>`).join('');
      crumbsEl.querySelectorAll('[data-dpath]').forEach((b) => {
        b.onclick = () => loadDirPicker(b.dataset.dpath);
      });
    }

    if (!listEl) return;
    const shown = filter
      ? entries.filter((e) => e.name.toLowerCase().includes(filter))
      : entries;
    if (!shown.length) {
      listEl.innerHTML = `<div class="dir-empty">${filter ? `当前目录没有匹配「${esc(filter)}」的子文件夹` : '此目录下没有更多子文件夹 — 可直接点右下角「✓ 选择当前目录」'}</div>`;
      return;
    }
    listEl.innerHTML = shown.map((ent) => `<div class="dir-row" data-enter="${esc(ent.path)}">
      <div class="dir-row-main">
        <span class="dir-ico" aria-hidden="true">📁</span>
        <span class="dir-name">${esc(ent.name)}</span>
        ${ent.isGit ? '<span class="u-chip st-background dir-git-chip">GIT</span>' : ''}
      </div>
      <button type="button" class="btn xs cyan dir-pick-one" data-pick="${esc(ent.path)}" title="直接选中此文件夹">选择</button>
    </div>`).join('');
    listEl.querySelectorAll('.dir-row').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('.dir-pick-one')) return;
        loadDirPicker(row.dataset.enter);
      };
    });
    listEl.querySelectorAll('.dir-pick-one').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        confirmDirPick(btn.dataset.pick);
      };
    });
  }

  function confirmDirPick(pickedPath) {
    const dlg = $('dirPickerDialog');
    const cb = dirPickerState.onPick;
    if (dlg?.open) dlg.close();
    if (pickedPath && typeof cb === 'function') cb(pickedPath);
  }

  async function loadDirPicker(targetPath) {
    const seq = ++dirPickerState.reqSeq;
    const showHidden = $('dirShowHidden')?.checked ? '1' : '0';
    if ($('dirPickerList')) {
      $('dirPickerList').innerHTML = '<div class="dir-empty">正在读取目录…</div>';
    }
    try {
      const data = await api(`/api/dirs?path=${encodeURIComponent(targetPath || '~')}&hidden=${showHidden}`);
      if (seq !== dirPickerState.reqSeq) return;
      dirPickerState.current = data.current || '';
      dirPickerState.parent = data.parent || '';
      dirPickerState.home = data.home || '';
      dirPickerState.entries = Array.isArray(data.entries) ? data.entries : [];
      if ($('dirFilterInput')) $('dirFilterInput').value = '';
      renderDirPicker();
    } catch (err) {
      if (seq !== dirPickerState.reqSeq) return;
      if ($('dirPickerList')) $('dirPickerList').innerHTML = `<div class="dir-empty" style="color:var(--red)">${esc(err.message)}</div>`;
    }
  }

  function openDirPicker({ initialPath = '~', onPick } = {}) {
    const dlg = $('dirPickerDialog');
    if (!dlg) return;
    dirPickerState.onPick = onPick || null;
    if ($('dirFilterInput')) $('dirFilterInput').value = '';
    if (!dlg.open) dlg.showModal();
    loadDirPicker(initialPath || '~');
  }

  if ($('dirPickCloseBtn')) $('dirPickCloseBtn').onclick = () => $('dirPickerDialog')?.close();
  if ($('dirUpBtn')) $('dirUpBtn').onclick = () => { if (dirPickerState.parent) loadDirPicker(dirPickerState.parent); };
  if ($('dirHomeBtn')) $('dirHomeBtn').onclick = () => loadDirPicker(dirPickerState.home || '~');
  if ($('dirNewBtn')) $('dirNewBtn').onclick = async () => {
    const parent = dirPickerState.current;
    if (!parent) return;
    const raw = window.prompt('在当前目录新建文件夹名：');
    if (raw == null) return;
    const name = String(raw).trim();
    if (!name) return;
    try {
      const res = await api('/api/dirs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent, name }),
      });
      await loadDirPicker(res.path);
    } catch (err) {
      alert(err.message);
    }
  };
  if ($('dirShowHidden')) $('dirShowHidden').onchange = () => loadDirPicker(dirPickerState.current || '~');
  if ($('dirFilterInput')) $('dirFilterInput').addEventListener('input', renderDirPicker);
  if ($('dirPickConfirmBtn')) $('dirPickConfirmBtn').onclick = () => confirmDirPick(dirPickerState.current);

  function applyPickedProjectCwd(pickedPath) {
    if (!pickedPath) return;
    const cwdInput = $('projCwdInput');
    const nameInput = $('projNameInput');
    if (cwdInput) cwdInput.value = pickedPath;
    if (nameInput && !nameInput.value.trim()) {
      const base = pickedPath.replace(/\/+$/, '').split('/').pop() || '';
      if (base && base !== 'ubuntu' && base !== 'home') nameInput.value = base;
    }
    renderProjectQuickCwds();
  }

  function renderProjectQuickCwds() {
    const wrap = $('projQuickCwds');
    if (!wrap) return;
    const curVal = ($('projCwdInput')?.value || '').trim();
    const seen = new Set();
    const cwds = [];
    for (const s of state.sessions || []) {
      if (s.isBtwBranch || !s.cwd) continue;
      if (seen.has(s.cwd)) continue;
      seen.add(s.cwd);
      cwds.push(s.cwd);
    }
    if (!cwds.length) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = '';
    wrap.innerHTML = `<span class="proj-qc-lbl">活跃目录快选：</span>${cwds.slice(0, 8).map((c) => {
      const active = curVal === c ? ' active' : '';
      return `<button type="button" class="proj-qc-chip${active}" data-qc="${esc(c)}" title="${esc(c)}">📁 ${esc(shortHome(c))}</button>`;
    }).join('')}`;
    wrap.querySelectorAll('[data-qc]').forEach((b) => {
      b.onclick = () => applyPickedProjectCwd(b.dataset.qc);
    });
  }

  if ($('projBrowseCwdBtn')) {
    $('projBrowseCwdBtn').onclick = () => openDirPicker({
      initialPath: $('projCwdInput')?.value.trim() || '~',
      onPick: applyPickedProjectCwd,
    });
  }
  if ($('deployBrowseCwdBtn')) {
    $('deployBrowseCwdBtn').onclick = () => {
      const inp = $('fCwd');
      if (inp?.readOnly) return;
      openDirPicker({
        initialPath: inp?.value.trim() || '~',
        onPick: (p) => {
          if (inp) {
            inp.value = p;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
          }
        },
      });
    };
  }

  // ---- Project CRUD Dialog ----
  function openProjectDialog(project = null) {
    const dlg = $('projectDialog');
    if (!dlg) return;
    dlg.dataset.projId = project?.id || '';
    $('projDlgTitle').textContent = project ? `EDIT PROJECT // ${project.name}` : 'NEW PROJECT // 新建协同项目';
    $('projNameInput').value = project?.name || '';
    $('projCwdInput').value = project?.rootCwd || '';
    $('projDescInput').value = project?.description || '';
    $('projInstInput').value = project?.instructions || '';
    const color = project?.color || 'cyan';
    $('projColorInput').value = color;
    dlg.querySelectorAll('.proj-color-swatch').forEach((sw) => {
      sw.classList.toggle('active', sw.dataset.color === color);
    });
    $('projDelBtn').style.display = project ? '' : 'none';
    $('projDlgErr').style.display = 'none';
    renderProjectQuickCwds();
    dlg.showModal();
    setTimeout(() => { $('projNameInput')?.focus(); $('projNameInput')?.select(); }, 30);
  }
  if ($('newProjectBtn')) $('newProjectBtn').onclick = () => openProjectDialog(null);
  $('projectDialog')?.querySelectorAll('.proj-color-swatch').forEach((sw) => {
    sw.onclick = () => {
      $('projColorInput').value = sw.dataset.color;
      $('projectDialog').querySelectorAll('.proj-color-swatch').forEach((x) => x.classList.toggle('active', x === sw));
    };
  });
  if ($('projForm')) {
    $('projForm').onsubmit = async (e) => {
      e.preventDefault();
      const dlg = $('projectDialog');
      const id = dlg.dataset.projId || '';
      const errEl = $('projDlgErr');
      const btn = $('projSaveBtn');
      errEl.style.display = 'none';
      btn.disabled = true;
      try {
        const payload = {
          name: $('projNameInput').value.trim(),
          rootCwd: $('projCwdInput').value.trim(),
          description: $('projDescInput').value.trim(),
          color: $('projColorInput').value || 'cyan',
          instructions: $('projInstInput').value.trim(),
        };
        const res = await api(id ? `/api/projects/${encodeURIComponent(id)}` : '/api/projects', {
          method: id ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        dlg.close();
        if (res.project?.id) {
          const list = Array.isArray(state.projects) ? [...state.projects] : [];
          const idx = list.findIndex((p) => p.id === res.project.id);
          if (idx >= 0) list[idx] = { ...list[idx], ...res.project };
          else list.push(res.project);
          state.projects = list;
          hubCache.delete(res.project.id);
          if (!id) openProjectHub(res.project.id);
          else {
            renderSessions();
            if (state.selectedProjectId === res.project.id) renderProjectHub();
          }
        }
      } catch (err) {
        errEl.textContent = err.message;
        errEl.style.display = '';
      } finally {
        btn.disabled = false;
      }
    };
  }
  if ($('projDelBtn')) {
    $('projDelBtn').onclick = async () => {
      const dlg = $('projectDialog');
      const id = dlg.dataset.projId || '';
      if (!id || !confirm('确认删除该项目分组？（不会关闭任何 tmux 会话，仅解除项目归属）')) return;
      try {
        await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.selectedProjectId === id) closeProjectHub();
        hubCache.delete(id);
        dlg.close();
      } catch (err) {
        $('projDlgErr').textContent = err.message;
        $('projDlgErr').style.display = '';
      }
    };
  }

  // ---- Move Session to Project Dialog ----
  function openMoveProjectDialog(session) {
    const dlg = $('moveProjectDialog');
    if (!dlg || !session) return;
    dlg.dataset.sessionKey = session.key;
    $('moveProjSessionName').textContent = `${session.name} (${(KIND_LABEL[session.kind] || session.kind).toUpperCase()})`;
    const sel = $('moveProjSelect');
    sel.replaceChildren(
      new Option('未分组（独立会话）', ''),
      ...(state.projects || []).map((p) => new Option(`${p.name}${p.rootCwd ? ` · ${p.rootCwd.replace(/^\/home\/[^/]+/, '~')}` : ''}`, p.id)),
    );
    sel.value = session.projectId || '';
    $('moveProjErr').style.display = 'none';
    dlg.showModal();
    sel.focus();
  }
  if ($('moveProjectForm')) {
    $('moveProjectForm').onsubmit = async (e) => {
      e.preventDefault();
      const dlg = $('moveProjectDialog');
      const key = dlg.dataset.sessionKey;
      const projectId = $('moveProjSelect').value || null;
      try {
        await api(`/api/session/${encodeURIComponent(key)}/project`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        });
        if (projectId && collapsedProjects.has(projectId)) {
          collapsedProjects.delete(projectId);
          saveCollapsed();
        }
        dlg.close();
      } catch (err) {
        $('moveProjErr').textContent = err.message;
        $('moveProjErr').style.display = '';
      }
    };
  }

  // ---- Long-Session One-Click HANDOFF ↪ Dialog ----
  let handoffTargetKey = '';
  let handoffDraftSeq = 0;

  async function openHandoffDialog(session) {
    const dlg = $('handoffDialog');
    if (!dlg || !session) return;
    if (session.kind === 'shell') {
      alert('Shell 会话没有 Agent 对话上下文，不支持交接。');
      return;
    }
    handoffTargetKey = session.key;
    const seq = ++handoffDraftSeq;
    $('handoffSourceTitle').textContent = `HANDOFF // ${session.name} → 新干净会话`;
    $('handoffStatus').textContent = '正在提纯长会话核心进度与关键文件（DeepSeek / 本地摘要）…';
    $('handoffStatus').className = 'handoff-status loading';
    $('handoffBrief').value = '';
    $('handoffBrief').disabled = true;
    $('handoffName').value = '';
    $('handoffUserNote').value = '';
    $('handoffLaunchBtn').disabled = true;
    $('handoffErr').style.display = 'none';

    const projSel = $('handoffProject');
    projSel.replaceChildren(
      new Option('不绑定项目', ''),
      ...(state.projects || []).map((p) => new Option(p.name, p.id)),
    );
    projSel.value = session.projectId || '';
    $('handoffSaveCtxWrap').style.display = session.projectId ? '' : 'none';
    projSel.onchange = () => { $('handoffSaveCtxWrap').style.display = projSel.value ? '' : 'none'; };

    const agentSel = $('handoffAgent');
    const agents = (state.agents || ['agy', 'claude', 'codex', 'dsh']).filter((a) => a !== 'shell');
    agentSel.replaceChildren(...agents.map((a) => new Option((KIND_LABEL[a] || a).toUpperCase(), a)));
    agentSel.value = agents.includes(session.kind) ? session.kind : (agents[0] || 'agy');
    $('handoffArchiveOld').checked = false;
    $('handoffKillOld').checked = true;
    $('handoffUseWt').checked = false;
    const isSupInit = Boolean(session.team?.isSupervisor);
    if ($('handoffInteractiveWrap')) $('handoffInteractiveWrap').style.display = isSupInit ? '' : 'none';
    if ($('handoffInteractive')) $('handoffInteractive').checked = isSupInit;

    dlg.showModal();
    try {
      const res = await api(`/api/session/${encodeURIComponent(session.key)}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'draft' }),
      });
      if (seq !== handoffDraftSeq || !dlg.open) return;
      $('handoffBrief').value = res.brief || '';
      $('handoffBrief').disabled = false;
      $('handoffName').value = res.suggestedName || '';
      if (res.projectId) {
        projSel.value = res.projectId;
        $('handoffSaveCtxWrap').style.display = '';
      }
      const isSup = Boolean(res.isSupervisor || session.team?.isSupervisor);
      if ($('handoffInteractiveWrap')) $('handoffInteractiveWrap').style.display = isSup ? '' : 'none';
      if ($('handoffInteractive')) $('handoffInteractive').checked = isSup;
      $('handoffWtWrap').style.display = res.isGit ? '' : 'none';
      const srcTag = res.source === 'deepseek' ? 'DeepSeek 提纯完成' : '本地结构化摘要完成';
      const tokPart = res.health?.contextTokens > 0
        ? `${Math.round(res.health.contextTokens / 1000)}k/${Math.round((res.health.effectiveWindow || 600000) / 1000)}k (${Math.round((res.health.ratio || 0) * 100)}%)`
        : '';
      const hTxt = [tokPart, res.health?.turnCount ? `${res.health.turnCount} 轮` : '', res.health?.fileBytes ? fmtBytesShort(res.health.fileBytes) : ''].filter(Boolean).join(' · ');
      $('handoffStatus').textContent = `${srcTag}${hTxt ? `（原会话 ${hTxt}）` : ''} — 可在下方直接微调后再启动接力会话`;
      $('handoffStatus').className = 'handoff-status ready';
      $('handoffLaunchBtn').disabled = false;
    } catch (err) {
      if (seq !== handoffDraftSeq) return;
      $('handoffStatus').textContent = '生成摘要失败，请手动输入交接要点或重试';
      $('handoffStatus').className = 'handoff-status error';
      $('handoffBrief').disabled = false;
      $('handoffLaunchBtn').disabled = false;
      $('handoffErr').textContent = err.message;
      $('handoffErr').style.display = '';
    }
  }
  if ($('handoffKillOld')) {
    $('handoffKillOld').onchange = () => {
      if ($('handoffKillOld').checked) $('handoffArchiveOld').checked = false;
    };
  }
  if ($('handoffForm')) {
    $('handoffForm').onsubmit = async (e) => {
      e.preventDefault();
      const dlg = $('handoffDialog');
      const brief = $('handoffBrief').value.trim();
      if (!brief) return;
      const btn = $('handoffLaunchBtn');
      const errEl = $('handoffErr');
      errEl.style.display = 'none';
      btn.disabled = true;
      btn.textContent = 'LAUNCHING…';
      try {
        const res = await api(`/api/session/${encodeURIComponent(handoffTargetKey)}/handoff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'launch',
            brief,
            name: $('handoffName').value.trim(),
            agent: $('handoffAgent').value,
            projectId: $('handoffProject').value || null,
            userNote: $('handoffUserNote').value.trim(),
            saveToProjectContext: $('handoffSaveCtx').checked,
            archiveOld: $('handoffArchiveOld').checked,
            killOld: $('handoffKillOld').checked,
            interactive: Boolean($('handoffInteractive')?.checked && $('handoffInteractiveWrap')?.style.display !== 'none'),
            useWorktree: $('handoffUseWt').checked,
          }),
        });
        dlg.close();
        if (res.session?.projectId) hubCache.delete(res.session.projectId);
        if (res.session?.key) {
          registerRecentlyCreated?.(res.session);
          selectSessionKey(res.session.key);
        }
      } catch (err) {
        errEl.textContent = err.message;
        errEl.style.display = '';
      } finally {
        btn.disabled = false;
        btn.textContent = 'LAUNCH HANDOFF ↪';
      }
    };
  }

  // ---- Composer `@` File Mentions & `/` Slash Command Autocomplete ----
  function initComposerAutocomplete() {
    const input = $('input');
    const menu = $('mentionMenu');
    if (!input || !menu) return;

    const SLASH_COMMANDS = [
      { cmd: 'fork', desc: '从当前会话原生分叉上下文到当前项目新会话', immediate: true },
      { cmd: 'btw', desc: '同 /fork：克隆上下文在当前项目开新分支会话', immediate: false },
      { cmd: 'handoff', desc: '提纯当前长会话上下文并无缝开启干净接力会话', immediate: true },
      { cmd: 'compact', desc: '让当前 Agent 压缩上下文窗口', immediate: false },
      { cmd: 'model', desc: '打开模型与思考强度选择器', immediate: true },
      { cmd: 'rename', desc: '重命名当前会话与内部标题', immediate: true },
      { cmd: 'tasks', desc: '查看后台异步任务与实时日志', immediate: true },
    ];

    let items = [];
    let activeIdx = 0;
    let tokenRange = null;
    let reqSeq = 0;
    let debounceTimer = null;
    let fetchCtrl = null;

    function close() {
      clearTimeout(debounceTimer);
      fetchCtrl?.abort();
      reqSeq++;
      menu.style.display = 'none';
      menu.innerHTML = '';
      items = [];
      tokenRange = null;
    }

    function paintSelection() {
      menu.querySelectorAll('.mention-row').forEach((row, i) => {
        row.classList.toggle('active', i === activeIdx);
        if (i === activeIdx) row.scrollIntoView({ block: 'nearest' });
      });
    }

    function paint(nextItems, emptyMsg = '') {
      items = nextItems;
      activeIdx = 0;
      if (!items.length) {
        menu.innerHTML = emptyMsg ? `<div class="mention-empty">${esc(emptyMsg)}</div>` : '';
        menu.style.display = emptyMsg ? '' : 'none';
        return;
      }
      menu.innerHTML = items.map((it, i) => `<div class="mention-row${i === 0 ? ' active' : ''}" data-mi="${i}">
        <span class="mention-label">${esc(it.label)}</span>
        <span class="mention-desc">${esc(it.desc || '')}</span>
      </div>`).join('');
      menu.style.display = '';
      menu.querySelectorAll('.mention-row').forEach((row) => {
        row.addEventListener('mousedown', (ev) => ev.preventDefault());
        row.addEventListener('click', () => pick(Number(row.dataset.mi)));
      });
    }

    function pick(index) {
      const entry = items[index];
      if (!entry || !tokenRange) return;
      const { start, end } = tokenRange;
      close();
      if (entry.action) {
        input.setRangeText('', start, end, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        entry.action();
        return;
      }
      input.setRangeText(entry.insert, start, end, 'end');
      input.focus();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function refresh() {
      const s = state.sessions.find((x) => x.key === state.selectedKey);
      if (!s || s.kind === 'shell' || document.activeElement !== input || input.selectionStart !== input.selectionEnd) {
        close();
        return;
      }
      const pos = input.selectionStart;
      const before = input.value.slice(0, pos);
      const after = input.value.slice(pos);

      // 1) Leading `/` command palette
      const slash = /^\s*\/([a-z][\w-]*)?$/i.exec(before);
      if (slash && !after.trim()) {
        const pfx = (slash[1] || '').toLowerCase();
        const hits = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(pfx)).map((c) => {
          let action = null;
          if (c.cmd === 'handoff') action = () => openHandoffDialog(s);
          else if (c.cmd === 'fork') action = () => forkSessionInProject?.(s);
          else if (c.cmd === 'model') action = () => openModelDialog?.(false);
          else if (c.cmd === 'rename') action = () => openRenameDialog?.();
          else if (c.cmd === 'tasks') action = () => document.querySelector('#wsSubtabs [data-tab="tasks"]')?.click();
          else if (c.cmd === 'btw') action = () => openBtwWithQuestion?.('');
          return {
            label: `/${c.cmd}`,
            desc: c.desc,
            insert: `/${c.cmd} `,
            action: c.immediate ? action : (c.cmd === 'btw' ? action : null),
          };
        });
        if (!hits.length) { close(); return; }
        tokenRange = { start: before.indexOf('/'), end: input.value.length };
        paint(hits);
        return;
      }

      // 2) `@` workspace file & directory mention search
      const mention = /(?:^|\s)@([^\s@"']*)$/.exec(before);
      if (!mention) { close(); return; }
      const q = mention[1];
      const end = pos + (/^[^\s@"']*/.exec(after)?.[0].length || 0);
      tokenRange = { start: pos - q.length - 1, end };
      const seq = ++reqSeq;
      clearTimeout(debounceTimer);
      fetchCtrl?.abort();
      paint([], '搜索工作区文件…');
      debounceTimer = setTimeout(async () => {
        fetchCtrl = new AbortController();
        try {
          const data = await api(`/api/session/${encodeURIComponent(s.key)}/mentions?q=${encodeURIComponent(q)}`, { signal: fetchCtrl.signal });
          if (seq !== reqSeq) return;
          const matches = Array.isArray(data.matches) ? data.matches : [];
          paint(matches.map((m) => ({
            label: `${m.directory ? '📁 ' : '📄 '}${m.path}${m.directory ? '/' : ''}`,
            desc: m.directory ? '目录' : '文件',
            insert: `@${/[\s"'\\]/.test(m.absolute) ? JSON.stringify(m.absolute) : m.absolute} `,
          })), '当前工作目录无匹配文件');
        } catch (err) {
          if (seq === reqSeq && err?.name !== 'AbortError') paint([], err.message);
        }
      }, 110);
    }

    input.addEventListener('input', (e) => { if (!e.isComposing) refresh(); });
    input.addEventListener('compositionend', refresh);
    input.addEventListener('click', refresh);
    input.addEventListener('blur', () => setTimeout(close, 120));
    input.addEventListener('keydown', (e) => {
      if (menu.style.display === 'none' || !items.length || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = (activeIdx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        paintSelection();
      } else if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        pick(activeIdx);
      }
    });
  }

  // ---- Sync Session Header Project Pill & Context Health / Handoff Badge ----
  function syncSessionProjectControls(s) {
    const projPill = $('wsProjectPill');
    const healthPill = $('wsHealthPill');
    const handoffBtn = $('handoffBtn');
    const wsmHandoff = $('wsmHandoff');
    const wsmMove = $('wsmMoveProject');
    if (!s) return;

    if (projPill) {
      const proj = s.projectId ? (state.projects || []).find((p) => p.id === s.projectId) : null;
      if (proj) {
        projPill.style.display = '';
        projPill.innerHTML = `<span class="ws-proj-dot" style="background:${projectColorVar(proj.color)}"></span><span>${esc(proj.name)}</span>`;
        projPill.title = `点击打开「${proj.name}」项目总览 (Project Hub)`;
        projPill.onclick = () => openProjectHub(proj.id);
      } else if ((state.projects || []).length) {
        projPill.style.display = '';
        projPill.innerHTML = '<span>+ PROJECT</span>';
        projPill.title = '将该会话归入某个项目';
        projPill.onclick = () => openMoveProjectDialog(s);
      } else {
        projPill.style.display = 'none';
      }
    }

    if (healthPill) {
      const h = s.health;
      const hasRealTok = Boolean(h && h.contextTokens > 0 && h.effectiveWindow > 0);
      const showPill = s.kind !== 'shell' && h && (
        hasRealTok
        || h.pressure === 'critical'
        || h.pressure === 'high'
        || h.pressure === 'warm'
        || h.turnCount >= 10
        || h.fileBytes >= 2 * 1024 * 1024
      );
      if (showPill) {
        const lbl = hasRealTok
          ? `${Math.round(h.contextTokens / 1000)}k/${Math.round(h.effectiveWindow / 1000)}k`
          : (h.turnCount ? `${h.turnCount}T · ${fmtBytesShort(h.fileBytes)}` : fmtBytesShort(h.fileBytes));
        healthPill.textContent = (h.pressure === 'critical' || h.pressure === 'high') ? `${lbl} · 建议交接` : lbl;
        const pCls = h.pressure === 'critical'
          ? ' st-critical'
          : (h.pressure === 'high' ? ' st-blocked' : (h.pressure === 'warm' ? ' st-background' : ''));
        healthPill.className = `u-chip ws-health-pill${pCls}`;
        healthPill.style.display = '';
        healthPill.title = hasRealTok
          ? `真实上下文占用 ${Math.round((h.ratio || 0) * 100)}% (${h.contextTokens.toLocaleString()} / ${h.effectiveWindow.toLocaleString()} tokens) · 点击发起一键交接`
          : '点击发起一键长会话交接 (HANDOFF ↪)';
        healthPill.onclick = () => openHandoffDialog(s);
      } else {
        healthPill.style.display = 'none';
      }
    }

    if (handoffBtn) {
      handoffBtn.style.display = s.kind === 'shell' ? 'none' : '';
      handoffBtn.classList.toggle('handoff-warn', s.health?.pressure === 'high' || s.health?.pressure === 'critical');
    }
    if (wsmHandoff) wsmHandoff.style.display = s.kind === 'shell' ? 'none' : '';
    if (wsmMove) wsmMove.style.display = (state.projects || []).length ? '' : 'none';

    // Team Supervisor / Worker controls in Session Header (PRTS tactical style, zero emoji)
    const teamBadge = $('wsTeamBadge');
    const teamActBtn = $('wsTeamActionBtn');
    const wsAutorunBtn = $('wsAutorunBtn');
    const leadJumpBtn = $('wsTeamLeadJump');
    const tb = s.team || null;
    if (wsAutorunBtn) {
      const arProjId = tb?.projectId || s.projectId || '';
      const arTeam = arProjId ? (state.teams || {})[arProjId] : null;
      const arProj = arProjId ? (state.projects || []).find((p) => p.id === arProjId) : null;
      const isLeadSess = Boolean(tb?.isSupervisor && arProjId);
      const canAutorun = s.kind !== 'shell' && !tb?.isReviewer;
      if (canAutorun) {
        const ar = isLeadSess ? (arTeam?.autorun || s.autorun || null) : (s.autorun || null);
        const st = String(ar?.state || 'off');
        wsAutorunBtn.style.display = '';
        if (st === 'running') {
          wsAutorunBtn.textContent = `⚡ ${ar.waveCount || 0}/${ar.maxWaves || 6}W · ${fmtAutorunRemain(ar.deadlineAt)}`;
          wsAutorunBtn.className = 'btn xs btn-autorun-on ws-team-btn';
          wsAutorunBtn.title = isLeadSess ? '本项目 AUTORUN 运行中 · 点击管理或调整' : '本会话 AUTORUN 运行中 · 点击管理或调整';
        } else if (st === 'paused') {
          wsAutorunBtn.textContent = '⚡ PAUSED';
          wsAutorunBtn.className = 'btn xs btn-autorun-paused ws-team-btn';
          wsAutorunBtn.title = 'AUTORUN 已暂停 · 点击恢复或重设';
        } else {
          wsAutorunBtn.textContent = '⚡ AUTORUN';
          wsAutorunBtn.className = 'btn xs ghost ws-team-btn';
          wsAutorunBtn.title = isLeadSess ? '开启本项目过夜无人值守自治模式 (AUTORUN)' : '开启本会话过夜无人值守自治模式 (AUTORUN)';
        }
        wsAutorunBtn.onclick = () => {
          if (isLeadSess) openAutorunDialog(arProjId, arProj, arTeam);
          else openSessionAutorunDialog(s);
        };
      } else {
        wsAutorunBtn.style.display = 'none';
      }
    }
    if (teamBadge && teamActBtn && leadJumpBtn) {
      if (tb?.isSupervisor) {
        teamBadge.style.display = '';
        teamBadge.className = 'u-chip ws-team-pill st-lead';
        teamBadge.textContent = tb.openEscalations ? `◆ LEAD · !${tb.openEscalations}` : '◆ LEAD';
        teamBadge.title = '当前会话是该项目的 Supervisor 主管';
        teamActBtn.style.display = '';
        teamActBtn.textContent = tb.autoDispatch ? 'PAUSE' : 'RESUME';
        teamActBtn.className = `btn xs ${tb.autoDispatch ? 'ghost' : 'btn-lead'} ws-team-btn`;
        teamActBtn.title = tb.autoDispatch ? '暂停主管自动调度与事件唤醒' : '恢复主管自动调度';
        teamActBtn.onclick = () => toggleProjectAutoDispatch(tb.projectId, !tb.autoDispatch);
        leadJumpBtn.style.display = 'none';
      } else if (tb && tb.supervisorName) {
        teamBadge.style.display = '';
        if (tb.humanTakeover) {
          teamBadge.className = 'u-chip ws-team-pill st-human';
          teamBadge.textContent = tb.activeTaskId ? `MANUAL · ${tb.activeTaskId}` : 'MANUAL';
          teamBadge.title = '人工接管中，主管已暂缓自动派单';
          teamActBtn.style.display = '';
          teamActBtn.textContent = '交回主管';
          teamActBtn.className = 'btn xs btn-lead ws-team-btn';
          teamActBtn.title = '结束人工接管，交回主管继续统筹';
          teamActBtn.onclick = () => toggleWorkerTakeover(tb.projectId, s.key, false);
        } else {
          teamBadge.className = 'u-chip ws-team-pill st-background';
          teamBadge.textContent = tb.activeTaskId ? `${tb.activeTaskId}` : (tb.role || 'WORKER');
          teamBadge.title = `由主管 ${tb.supervisorName} 协同调度中`;
          teamActBtn.style.display = '';
          teamActBtn.textContent = '接管';
          teamActBtn.className = 'btn xs ghost ws-team-btn';
          teamActBtn.title = '锁定该 Worker 由你直接接管，暂缓主管自动派单';
          teamActBtn.onclick = () => toggleWorkerTakeover(tb.projectId, s.key, true);
        }
        if (tb.supervisorKey) {
          leadJumpBtn.style.display = '';
          leadJumpBtn.textContent = `◆ ${tb.supervisorName}`;
          leadJumpBtn.title = `切换到项目主管 ${tb.supervisorName}`;
          leadJumpBtn.onclick = () => selectSessionKey(tb.supervisorKey);
        } else {
          leadJumpBtn.style.display = 'none';
        }
      } else {
        teamBadge.style.display = 'none';
        teamActBtn.style.display = 'none';
        leadJumpBtn.style.display = 'none';
      }
    }
  }

  // ---- Project Team (Supervisor + Worker Agent Group) Hub Controller ----
  async function setProjectSupervisor(projId, sessionRef, injectProtocol = true) {
    if (!projId) return;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/supervisor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionRef, injectProtocol }),
      });
      if (res.team) {
        state.teams = { ...(state.teams || {}), [projId]: res.team };
        renderProjectHub();
      }
    } catch (err) {
      alert(err.message);
    }
  }

  async function toggleWorkerTakeover(projId, sessionRef, active) {
    if (!projId || !sessionRef) return;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/takeover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionRef, active, notifySupervisor: !active }),
      });
      if (res.team) {
        state.teams = { ...(state.teams || {}), [projId]: res.team };
        renderProjectHub();
      }
    } catch (err) {
      alert(err.message);
    }
  }

  async function toggleProjectAutoDispatch(projId, enabled) {
    if (!projId) return;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoDispatch: enabled }),
      });
      if (res.team) {
        state.teams = { ...(state.teams || {}), [projId]: res.team };
        renderProjectHub();
        const cur = state.sessions.find((x) => x.key === state.selectedKey);
        if (cur) syncSessionProjectControls(cur);
      }
    } catch (err) {
      alert(err.message);
    }
  }

  let autorunDialogCtx = { scope: 'project', projId: '', sessionKey: '' };
  const dismissedAutorunDigests = new Map();

  function fmtAutorunRemain(deadlineAt) {
    const ms = Math.max(0, Number(deadlineAt || 0) - Date.now());
    const mins = Math.floor(ms / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
  }

  async function callProjectAutorun(projId, payload) {
    const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/autorun`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.team) {
      state.teams = { ...(state.teams || {}), [projId]: res.team };
      renderProjectHub();
      renderSessions();
      const cur = state.sessions.find((x) => x.key === state.selectedKey);
      if (cur) syncSessionProjectControls(cur);
    }
    return res;
  }

  async function callSessionAutorun(sessionKey, payload) {
    const res = await api(`/api/session/${encodeURIComponent(sessionKey)}/autorun`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'session', ...payload }),
    });
    const target = state.sessions.find((x) => x.key === sessionKey);
    if (target && res.autorun) {
      target.autorun = { scope: 'session', ...res.autorun };
      renderSessions();
      if (state.selectedKey === sessionKey) syncSessionProjectControls(target);
    }
    return res;
  }

  function buildAutorunFormPayload(action) {
    const goal = $('autorunGoal').value.trim();
    const metricName = $('autorunMetricName').value.trim();
    const targetRaw = $('autorunTarget').value.trim();
    return {
      action,
      goal,
      hours: Number($('autorunHours').value) || 8,
      maxWaves: Number($('autorunMaxWaves').value) || 6,
      plateauPatience: Number($('autorunPatience').value) || 2,
      metricName,
      ...(metricName ? {
        direction: $('autorunDirection').value || 'min',
        ...(targetRaw !== '' ? { targetValue: Number(targetRaw) } : {}),
        minDelta: Number($('autorunMinDelta').value) || 0.001,
      } : {}),
    };
  }

  async function submitAutorunAction(action, btnEl, busyLabel, idleLabel) {
    const dlg = $('autorunDialog');
    const errEl = $('autorunErr');
    errEl.style.display = 'none';
    const payload = buildAutorunFormPayload(action);
    if (!payload.goal) {
      errEl.textContent = '目标不能为空';
      errEl.style.display = '';
      return;
    }
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = busyLabel;
    }
    try {
      if (autorunDialogCtx.scope === 'session') {
        await callSessionAutorun(autorunDialogCtx.sessionKey, payload);
      } else {
        await callProjectAutorun(autorunDialogCtx.projId, payload);
        dismissedAutorunDigests.delete(autorunDialogCtx.projId);
      }
      dlg.close();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = '';
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = idleLabel;
      }
    }
  }

  function populateAutorunDialog({ scope = 'project', projId = '', sessionKey = '', title = '', ar = {} } = {}) {
    const dlg = $('autorunDialog');
    if (!dlg) return;
    const st = String(ar.state || 'off');
    autorunDialogCtx = { scope, projId, sessionKey, state: st };
    $('autorunDlgTitle').textContent = title || '⚡ AUTORUN // 过夜无人值守自治模式';
    $('autorunGoal').value = ar.goal || '';
    const remainHrs = (st === 'running' || st === 'paused') && ar.deadlineAt > Date.now()
      ? Math.max(0.5, Math.round(((ar.deadlineAt - Date.now()) / 3600000) * 2) / 2)
      : 8;
    $('autorunHours').value = String(remainHrs);
    $('autorunMaxWaves').value = String(ar.maxWaves || 6);
    $('autorunPatience').value = String(ar.plateauPatience || 2);
    $('autorunMetricName').value = ar.metricName || '';
    $('autorunDirection').value = ar.metricDirection === 'max' ? 'max' : 'min';
    $('autorunTarget').value = ar.targetValue != null ? String(ar.targetValue) : '';
    $('autorunMinDelta').value = ar.minDelta != null ? String(ar.minDelta) : '0.001';
    $('autorunErr').style.display = 'none';

    const startBtn = $('autorunStartBtn');
    const restartBtn = $('autorunRestartBtn');
    if (startBtn) {
      startBtn.textContent = st === 'paused'
        ? '▶ 保存修改并 RESUME'
        : (st === 'running' ? '💾 更新当前目标' : '⚡ START AUTORUN');
    }
    if (restartBtn) {
      restartBtn.style.display = (st === 'running' || st === 'paused') ? '' : 'none';
      restartBtn.onclick = () => submitAutorunAction('start', restartBtn, 'RESTARTING…', '重置重开');
    }

    const liveCtl = $('autorunLiveControls');
    if (liveCtl) {
      const terminalStates = new Set(['converged', 'plateau', 'stuck', 'deadline', 'max_waves', 'hard_block', 'stopped']);
      if (st === 'running' || st === 'paused') {
        liveCtl.style.display = '';
        liveCtl.className = `team-autorun-banner${st === 'paused' ? ' st-paused' : ''}`;
        liveCtl.innerHTML = `
          <div class="autorun-row">
            <div class="autorun-meta">
              <strong>当前状态: ${esc(st.toUpperCase())}</strong>
              <span>波次 ${ar.waveCount || 0}/${ar.maxWaves || 6}</span>
              ${st === 'running' ? `<span>剩余 ${esc(fmtAutorunRemain(ar.deadlineAt))}</span>` : '<span>可修改下方目标后无损恢复</span>'}
            </div>
            <div class="autorun-actions">
              ${st === 'running'
                ? '<button type="button" class="btn xs ghost" data-dlg-ar="pause">PAUSE</button>'
                : '<button type="button" class="btn xs btn-lead" data-dlg-ar="resume">RESUME</button>'}
              <button type="button" class="btn xs danger" data-dlg-ar="stop">STOP</button>
            </div>
          </div>
        `;
        liveCtl.querySelectorAll('[data-dlg-ar]').forEach((b) => {
          b.onclick = async () => {
            const act = b.dataset.dlgAr;
            if (act === 'resume') {
              await submitAutorunAction('resume', startBtn, 'RESUMING…', '▶ 保存修改并 RESUME');
              return;
            }
            try {
              if (scope === 'session') await callSessionAutorun(sessionKey, { action: act });
              else await callProjectAutorun(projId, { action: act });
              dlg.close();
            } catch (err) {
              $('autorunErr').textContent = err.message;
              $('autorunErr').style.display = '';
            }
          };
        });
      } else if (terminalStates.has(st) && (ar.stopReason || ar.digestPath)) {
        liveCtl.style.display = '';
        liveCtl.className = `team-autorun-banner${st === 'converged' || st === 'plateau' ? ' st-done' : (st === 'hard_block' || st === 'stuck' ? ' st-alert' : '')}`;
        liveCtl.innerHTML = `
          <div class="autorun-row">
            <div class="autorun-meta">
              <strong>上次晨报 [${esc(st.toUpperCase())}]</strong>
              <span>完成 ${ar.waveCount || 0}/${ar.maxWaves || 6} 波</span>
            </div>
          </div>
          ${ar.stopReason ? `<div class="autorun-goal">原因：${esc(ar.stopReason)}</div>` : ''}
          ${ar.digestPath ? `<div class="autorun-meta">晨报路径：<code>${esc(ar.digestPath)}</code></div>` : ''}
        `;
      } else {
        liveCtl.style.display = 'none';
      }
    }
    dlg.showModal();
  }

  function openAutorunDialog(projId, project, team) {
    if (!projId) return;
    populateAutorunDialog({
      scope: 'project',
      projId,
      title: `⚡ AUTORUN // 项目: ${project?.name || projId}`,
      ar: team?.autorun || {},
    });
  }

  function openSessionAutorunDialog(session) {
    if (!session) return;
    populateAutorunDialog({
      scope: 'session',
      sessionKey: session.key,
      title: `⚡ AUTORUN // 会话: ${session.name || session.key}`,
      ar: session.autorun || {},
    });
  }

  if ($('autorunForm')) {
    $('autorunForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('autorunStartBtn');
      const st = autorunDialogCtx.state || 'off';
      if (st === 'paused') {
        await submitAutorunAction('resume', btn, 'RESUMING…', '▶ 保存修改并 RESUME');
      } else if (st === 'running') {
        await submitAutorunAction('update', btn, 'SAVING…', '💾 更新当前目标');
      } else {
        await submitAutorunAction('start', btn, 'STARTING…', '⚡ START AUTORUN');
      }
    };
  }

  function renderProjectAutorun(projId, project, team) {
    const btn = $('projTeamAutorunBtn');
    const banner = $('projTeamAutorunBanner');
    const ar = team?.autorun || null;
    const st = String(ar?.state || 'off');
    const hasLead = Boolean(team?.supervisorId);

    if (btn) {
      btn.style.display = hasLead ? '' : 'none';
      if (st === 'running') {
        btn.textContent = `⚡ ${ar.waveCount || 0}/${ar.maxWaves || 6}W · ${fmtAutorunRemain(ar.deadlineAt)}`;
        btn.className = 'btn xs btn-autorun-on';
        btn.title = 'AUTORUN 正在运行 · 点击可暂停或重设';
        btn.onclick = () => openAutorunDialog(projId, project, team);
      } else if (st === 'paused') {
        btn.textContent = '⚡ PAUSED';
        btn.className = 'btn xs btn-autorun-paused';
        btn.title = 'AUTORUN 已暂停 · 点击配置或使用下方按钮恢复';
        btn.onclick = () => openAutorunDialog(projId, project, team);
      } else {
        btn.textContent = '⚡ AUTORUN';
        btn.className = 'btn xs ghost';
        btn.title = '开启过夜无人值守自治模式 (AUTORUN)';
        btn.onclick = () => openAutorunDialog(projId, project, team);
      }
    }

    if (!banner) return;
    if (!ar || st === 'off') {
      banner.style.display = 'none';
      return;
    }

    const terminalStates = new Set(['converged', 'plateau', 'stuck', 'deadline', 'max_waves', 'hard_block', 'stopped']);
    const isTerminal = terminalStates.has(st);
    const digestSig = `${st}:${ar.stoppedAt || ar.updatedAt || 0}`;
    if (isTerminal && dismissedAutorunDigests.get(projId) === digestSig) {
      banner.style.display = 'none';
      return;
    }

    banner.style.display = '';
    banner.className = `team-autorun-banner${st === 'paused' ? ' st-paused' : (st === 'converged' || st === 'plateau' ? ' st-done' : (st === 'hard_block' || st === 'stuck' ? ' st-alert' : ''))}`;
    const metricPart = ar.metricName
      ? `<span>指标: ${esc(ar.metricName)} (${esc(ar.metricDirection || 'min')}) best=${ar.bestVerifiedValue != null ? esc(String(ar.bestVerifiedValue)) : '—'} target=${ar.targetValue != null ? esc(String(ar.targetValue)) : '—'}</span>`
      : '<span>模式: Engineering</span>';
    const remPart = st === 'running' ? `<span>剩余 ${esc(fmtAutorunRemain(ar.deadlineAt))}</span>` : '';
    const decCnt = Array.isArray(ar.autonomousDecisions) ? ar.autonomousDecisions.length : 0;

    if (!isTerminal) {
      banner.innerHTML = `
        <div class="autorun-row">
          <div class="autorun-meta">
            <strong>⚡ AUTORUN [${esc(st.toUpperCase())}]</strong>
            <span>波次 ${ar.waveCount || 0}/${ar.maxWaves || 6}</span>
            ${metricPart}
            ${remPart}
            ${decCnt ? `<span>自主决策 ${decCnt} 项</span>` : ''}
          </div>
          <div class="autorun-actions">
            ${st === 'running'
              ? '<button type="button" class="btn xs ghost" data-ar-act="pause">PAUSE</button>'
              : '<button type="button" class="btn xs btn-lead" data-ar-act="resume">RESUME</button>'}
            <button type="button" class="btn xs ghost" data-ar-act="stop">STOP</button>
          </div>
        </div>
        ${ar.goal ? `<div class="autorun-goal">目标：${esc(ar.goal)}</div>` : ''}
      `;
    } else {
      const wavesList = (Array.isArray(ar.waves) ? ar.waves : []).slice(-6).map((w) =>
        `<li><code>${esc(w.waveId || '?')}</code> ${w.verifiedValue != null ? `<strong>${esc(String(w.verifiedValue))}</strong> · ` : ''}${esc(w.summary || '')}</li>`,
      ).join('');
      banner.innerHTML = `
        <div class="autorun-row">
          <div class="autorun-meta">
            <strong>🏁 AUTORUN 晨报 [${esc(st.toUpperCase())}]</strong>
            <span>完成 ${ar.waveCount || 0}/${ar.maxWaves || 6} 波</span>
            ${metricPart}
            ${decCnt ? `<span>自主决策 ${decCnt} 项</span>` : ''}
          </div>
          <div class="autorun-actions">
            <button type="button" class="btn xs btn-lead" data-ar-act="restart">重新开启</button>
            <button type="button" class="btn xs ghost" data-ar-act="dismiss">关闭</button>
          </div>
        </div>
        ${ar.stopReason ? `<div class="autorun-goal">原因：${esc(ar.stopReason)}</div>` : ''}
        ${(wavesList || ar.digestPath) ? `<details style="font-size:11px;color:var(--ink-2)"><summary style="cursor:pointer">查看晨报摘要${ar.digestPath ? ` (${esc(ar.digestPath)})` : ''}</summary>${wavesList ? `<ul style="margin:4px 0 0 16px;padding:0">${wavesList}</ul>` : ''}</details>` : ''}
      `;
    }

    banner.querySelectorAll('[data-ar-act]').forEach((el) => {
      el.onclick = async () => {
        const act = el.dataset.arAct;
        if (act === 'dismiss') {
          dismissedAutorunDigests.set(projId, digestSig);
          banner.style.display = 'none';
          return;
        }
        if (act === 'restart') {
          openAutorunDialog(projId, project, team);
          return;
        }
        try {
          await callProjectAutorun(projId, { action: act });
        } catch (err) {
          alert(err.message);
        }
      };
    });
  }

  // ---- Dynamic Delivery Topology Node Graph (Who Delivers What To Whom) ----
  const FLOW_NODE_W = 198;
  const FLOW_NODE_H = 86;
  const FLOW_COL_GAP = 156;
  const FLOW_ROW_GAP = 22;
  const FLOW_PAD_X = 24;
  const FLOW_PAD_Y = 20;
  const EDGE_STATE_RANK = { blocked: 4, active: 3, pending: 2, delivered: 1, done: 0 };
  const EDGE_STATE_LABEL = {
    active: '交付中',
    pending: '待交付',
    blocked: '阻塞',
    delivered: '已交付下游',
    done: '已完成交付',
  };
  const TASK_STATUS_ORDER = { blocked: 0, in_progress: 1, review: 2, todo: 3, done: 4, cancelled: 5 };
  const TASK_STATUS_LABEL = {
    blocked: '阻塞',
    in_progress: '进行中',
    review: '待审',
    todo: '待办',
    done: '已完成',
    cancelled: '已取消',
  };

  function bundleFlowEdges(edges) {
    const map = new Map();
    for (const e of edges) {
      const k = `${e.from}=>${e.to}`;
      if (!map.has(k)) {
        map.set(k, {
          id: k,
          from: e.from,
          fromName: e.fromName,
          to: e.to,
          toName: e.toName,
          items: [],
          state: e.state || 'pending',
        });
      }
      const b = map.get(k);
      b.items.push(e);
      if ((EDGE_STATE_RANK[e.state] ?? 0) > (EDGE_STATE_RANK[b.state] ?? 0)) {
        b.state = e.state;
      }
    }
    const bundles = [...map.values()];
    const pairKeys = new Set(bundles.map((b) => b.id));
    for (const b of bundles) {
      b.items.sort((a, c) => (EDGE_STATE_RANK[c.state] ?? 0) - (EDGE_STATE_RANK[a.state] ?? 0));
      b.primary = b.items[0];
      b.hasReverse = pairKeys.has(`${b.to}=>${b.from}`);
      if (b.items.length === 1) {
        const txt = String(b.primary.label || b.primary.title || '').trim();
        b.pillText = `${b.primary.taskId} · ${txt.length > 18 ? `${txt.slice(0, 17)}…` : txt}`;
      } else {
        const ids = b.items.slice(0, 2).map((x) => x.taskId).join('·');
        const extra = b.items.length > 2 ? ` +${b.items.length - 2}` : '';
        const ptxt = String(b.primary.label || '').trim();
        b.pillText = `${ids}${extra}${ptxt ? ` · ${ptxt.length > 11 ? `${ptxt.slice(0, 10)}…` : ptxt}` : ''}`;
      }
    }
    return bundles;
  }

  function computeFlowAutoLayout(nodes, bundles) {
    const outMap = new Map(nodes.map((n) => [n.id, []]));
    const inDeg = new Map(nodes.map((n) => [n.id, 0]));
    const connected = new Set();
    for (const b of bundles) {
      if (!outMap.has(b.from) || !outMap.has(b.to) || b.from === b.to) continue;
      outMap.get(b.from).push(b.to);
      inDeg.set(b.to, (inDeg.get(b.to) || 0) + 1);
      connected.add(b.from);
      connected.add(b.to);
    }

    const activeNodes = nodes.filter((n) => connected.has(n.id) || n.isSupervisor);
    const standbyNodes = nodes.filter((n) => !connected.has(n.id) && !n.isSupervisor);

    // Longest-path layering (cycle-safe) so deliveries flow cleanly Left -> Right toward Lead
    const layer = new Map();
    const sources = activeNodes.filter((n) => (inDeg.get(n.id) || 0) === 0);
    const seeds = sources.length ? sources : activeNodes.slice(0, 1);
    const maxCap = Math.max(1, activeNodes.length + 1);
    const queue = [];
    for (const s of seeds) {
      layer.set(s.id, 0);
      queue.push(s.id);
    }
    let guard = 0;
    while (queue.length && guard < maxCap * maxCap * 2) {
      guard += 1;
      const u = queue.shift();
      const lu = layer.get(u) || 0;
      for (const v of outMap.get(u) || []) {
        const nextL = Math.min(maxCap, lu + 1);
        if ((layer.get(v) ?? -1) < nextL) {
          layer.set(v, nextL);
          queue.push(v);
        }
      }
    }
    for (const n of activeNodes) {
      if (!layer.has(n.id)) layer.set(n.id, 0);
    }
    // Keep Supervisor pinned to the rightmost worker convergence column, and place Council Reviewers to its right (`Workers -> Lead <-> Reviewer`)
    const maxNonSup = Math.max(0, ...activeNodes.filter((n) => !n.isSupervisor && !n.isReviewer).map((n) => layer.get(n.id) || 0));
    let supLayer = 0;
    for (const n of activeNodes) {
      if (n.isSupervisor) {
        const cur = layer.get(n.id) || 0;
        const target = activeNodes.length > 1 ? Math.max(cur, maxNonSup + (connected.has(n.id) ? 1 : 0)) : 0;
        layer.set(n.id, target);
        supLayer = Math.max(supLayer, target);
      }
    }
    for (const n of activeNodes) {
      if (n.isReviewer) {
        layer.set(n.id, Math.max(supLayer, maxNonSup) + 1);
      }
    }

    const cols = new Map();
    for (const n of activeNodes) {
      const c = layer.get(n.id) || 0;
      if (!cols.has(c)) cols.set(c, []);
      cols.get(c).push(n);
    }
    const sortedCols = [...cols.keys()].sort((a, b) => a - b);
    const colIndex = new Map(sortedCols.map((c, idx) => [c, idx]));

    let maxRows = 1;
    for (const arr of cols.values()) {
      arr.sort((a, b) => (b.openCount - a.openCount) || a.name.localeCompare(b.name));
      maxRows = Math.max(maxRows, arr.length);
    }

    const mainH = maxRows * FLOW_NODE_H + Math.max(0, maxRows - 1) * FLOW_ROW_GAP;
    const pos = new Map();
    for (const c of sortedCols) {
      const arr = cols.get(c);
      const ci = colIndex.get(c);
      const colH = arr.length * FLOW_NODE_H + Math.max(0, arr.length - 1) * FLOW_ROW_GAP;
      const startY = FLOW_PAD_Y + Math.round((mainH - colH) / 2);
      arr.forEach((n, rowIdx) => {
        pos.set(n.id, {
          x: FLOW_PAD_X + ci * (FLOW_NODE_W + FLOW_COL_GAP),
          y: startY + rowIdx * (FLOW_NODE_H + FLOW_ROW_GAP),
        });
      });
    }

    // Arrange standby sessions neatly in a bottom row
    let standbyBottom = FLOW_PAD_Y + mainH;
    if (standbyNodes.length) {
      const startY = activeNodes.length ? (FLOW_PAD_Y + mainH + 26) : FLOW_PAD_Y;
      const perRow = Math.max(2, sortedCols.length || 3);
      standbyNodes.forEach((n, idx) => {
        const r = Math.floor(idx / perRow);
        const c = idx % perRow;
        const y = startY + r * (FLOW_NODE_H + 16);
        pos.set(n.id, {
          x: FLOW_PAD_X + c * (FLOW_NODE_W + 24),
          y,
        });
        standbyBottom = Math.max(standbyBottom, y + FLOW_NODE_H);
      });
    }

    let maxX = FLOW_PAD_X + FLOW_NODE_W;
    let maxY = standbyBottom;
    for (const p of pos.values()) {
      maxX = Math.max(maxX, p.x + FLOW_NODE_W);
      maxY = Math.max(maxY, p.y + FLOW_NODE_H);
    }
    return {
      pos,
      stageW: Math.max(560, maxX + FLOW_PAD_X),
      stageH: Math.max(176, maxY + FLOW_PAD_Y),
    };
  }

  function updateFlowInspector() {
    const el = $('projFlowInspector');
    const model = flowState.lastModel;
    if (!el || !model) return;
    const { projId, bundles, nodeById, team } = model;
    const activeEdgeId = flowState.hoverEdgeId || flowState.selectedEdgeId;
    const edge = activeEdgeId ? bundles.find((b) => b.id === activeEdgeId) : null;
    if (edge) {
      const fromNode = nodeById.get(edge.from);
      const toNode = nodeById.get(edge.to);
      const stLbl = EDGE_STATE_LABEL[edge.state] || edge.state;
      const details = edge.items.map((it) => `${it.taskId} [${TASK_STATUS_LABEL[it.taskStatus] || it.taskStatus}] ${it.title}${it.downstreamTaskId ? ` → 支撑 ${it.downstreamTaskId}` : ''}`).join(' ｜ ');
      const hasCouncilItem = edge.items.some((it) => it.reason === 'council');
      const primaryOpen = edge.items.find((it) => it.reason !== 'council' && it.taskStatus !== 'done' && it.taskStatus !== 'cancelled');
      el.innerHTML = `<div class="pfi-main">
        <span class="pfi-tag st-${esc(edge.state)}">${esc(stLbl)}</span>
        <strong class="pfi-route">${esc(edge.fromName)} ──▶ ${esc(edge.toName)}</strong>
        <span class="pfi-text" title="${esc(details)}">${esc(details)}</span>
      </div>
      <div class="pfi-acts">
        ${fromNode?.key ? `<button type="button" class="btn xs ghost" data-pfjump="${esc(fromNode.key)}">交付方 ↗</button>` : ''}
        ${toNode?.key ? `<button type="button" class="btn xs ghost" data-pfjump="${esc(toNode.key)}">接收方 ↗</button>` : ''}
        ${hasCouncilItem ? '<button type="button" class="btn xs cyan" id="pfiViewCouncil">查看商议</button>' : ''}
        ${primaryOpen ? `<button type="button" class="btn xs cyan" data-pfdone="${esc(primaryOpen.taskId)}">✓ 完成 ${esc(primaryOpen.taskId)}</button>` : ''}
        ${flowState.selectedEdgeId ? '<button type="button" class="btn xs ghost" id="pfiClear">×</button>' : ''}
      </div>`;
      el.querySelectorAll('[data-pfjump]').forEach((b) => { b.onclick = () => selectSessionKey(b.dataset.pfjump); });
      if ($('pfiViewCouncil')) $('pfiViewCouncil').onclick = () => { teamTab = 'council'; renderProjectHub(); };
      el.querySelectorAll('[data-pfdone]').forEach((b) => {
        b.onclick = async () => {
          try {
            const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/tasks/${encodeURIComponent(b.dataset.pfdone)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: 'done' }),
            });
            if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
          } catch (err) { alert(err.message); }
        };
      });
      if ($('pfiClear')) $('pfiClear').onclick = () => { flowState.selectedEdgeId = ''; renderFlowVisualHighlight(); updateFlowInspector(); };
      return;
    }

    const selNode = flowState.selectedNodeId ? nodeById.get(flowState.selectedNodeId) : null;
    if (selNode) {
      const outEdges = bundles.filter((b) => b.from === selNode.id);
      const inEdges = bundles.filter((b) => b.to === selNode.id);
      const outDesc = outEdges.length
        ? `交付 → ${outEdges.map((b) => `${b.toName}(${b.items.map((x) => x.taskId).join(',')})`).join('、')}`
        : '暂无对外交付';
      const inDesc = inEdges.length
        ? `接收 ← ${inEdges.map((b) => `${b.fromName}(${b.items.map((x) => x.taskId).join(',')})`).join('、')}`
        : '';
      const isAttnNode = Boolean(!selNode.retired && (selNode.attention || selNode.status === 'blocked'));
      const isDiscNode = Boolean(!selNode.retired && !isAttnNode && selNode.discussing);
      const tagCls = isAttnNode
        ? 'st-attention'
        : (isDiscNode || selNode.isReviewer
          ? 'st-council'
          : (selNode.isSupervisor ? 'st-lead' : (selNode.status === 'working' ? 'st-active' : 'st-pending')));
      const tagLbl = isAttnNode
        ? `! ${selNode.attention?.detailLabel || selNode.attention?.label || 'PENDING'}`
        : (isDiscNode
          ? `◎ DISCUSSING R${selNode.discussing.round}/${selNode.discussing.maxRounds}`
          : (selNode.isSupervisor ? '◆ LEAD' : (selNode.isReviewer ? '◎ REV' : (selNode.role || 'WORKER'))));
      const attnDesc = isAttnNode && selNode.attention?.summary ? selNode.attention.summary : '';
      el.innerHTML = `<div class="pfi-main">
        <span class="pfi-tag ${tagCls}">${esc(tagLbl)}</span>
        <strong class="pfi-route">${esc(selNode.name)}</strong>
        <span class="pfi-text">${esc([attnDesc, outDesc, inDesc].filter(Boolean).join(' ｜ '))}</span>
      </div>
      <div class="pfi-acts">
        ${(isDiscNode || selNode.isReviewer || selNode.attention?.source === 'council_escalated') ? '<button type="button" class="btn xs ghost" id="pfiViewCouncil">◎ 查看商议</button>' : ''}
        ${selNode.key ? `<button type="button" class="btn xs cyan" data-pfjump="${esc(selNode.key)}">打开会话 ↗</button>` : ''}
        ${selNode.retired && selNode.resumable ? `<button type="button" class="btn xs cyan" data-pfrevive="${esc(selNode.name)}">↻ 恢复历史</button>` : ''}
        <button type="button" class="btn xs ghost" id="pfiClearNode">清除筛选 ×</button>
      </div>`;
      if ($('pfiViewCouncil')) {
        $('pfiViewCouncil').onclick = () => {
          teamTab = 'council';
          renderProjectHub();
          $('projTeamCouncils')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        };
      }
      el.querySelectorAll('[data-pfjump]').forEach((b) => { b.onclick = () => selectSessionKey(b.dataset.pfjump); });
      el.querySelectorAll('[data-pfrevive]').forEach((b) => {
        b.onclick = async () => {
          try {
            const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/revive`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ workerRef: b.dataset.pfrevive }),
            });
            if (r.team) state.teams = { ...(state.teams || {}), [projId]: r.team };
            if (r.session?.key) { registerRecentlyCreated?.(r.session); selectSessionKey(r.session.key); }
            else renderProjectHub();
          } catch (err) { alert(err.message); }
        };
      });
      if ($('pfiClearNode')) $('pfiClearNode').onclick = () => { flowState.selectedNodeId = ''; renderProjectHub(); };
      return;
    }

    const activeCnt = bundles.filter((b) => b.state === 'active').length;
    const blockedCnt = bundles.filter((b) => b.state === 'blocked').length;
    const pendingCnt = bundles.filter((b) => b.state === 'pending' || b.state === 'delivered').length;
    const totalEdges = (team?.graph?.edges || []).length;
    const summaryParts = [];
    if (activeCnt) summaryParts.push(`正在交付 ${activeCnt} 条`);
    if (blockedCnt) summaryParts.push(`阻塞 ${blockedCnt} 条`);
    if (pendingCnt) summaryParts.push(`待交付 ${pendingCnt} 条`);
    const hint = totalEdges
      ? `${summaryParts.length ? `${summaryParts.join(' · ')} · ` : ''}拖动节点调整拓扑，点击节点筛选下方任务，双击节点进入会话`
      : '添加带执行者/交付目标或前置依赖的任务后，将在此实时绘制各 Session 间的动态交付流';
    el.innerHTML = `<div class="pfi-main"><span class="pfi-text">${esc(hint)}</span></div>`;
  }

  function renderFlowVisualHighlight() {
    const svg = $('projFlowSvg');
    const edgeLayer = $('projFlowEdges');
    const nodeLayer = $('projFlowNodes');
    if (!svg || !edgeLayer || !nodeLayer) return;
    const focusNode = flowState.selectedNodeId;
    const focusEdge = flowState.hoverEdgeId || flowState.selectedEdgeId;
    const model = flowState.lastModel;
    const connectedNodes = new Set();
    if (focusEdge && model) {
      const b = model.bundles.find((x) => x.id === focusEdge);
      if (b) { connectedNodes.add(b.from); connectedNodes.add(b.to); }
    } else if (focusNode && model) {
      connectedNodes.add(focusNode);
      for (const b of model.bundles) {
        if (b.from === focusNode || b.to === focusNode) {
          connectedNodes.add(b.from);
          connectedNodes.add(b.to);
        }
      }
    }
    const dimming = Boolean(focusNode || focusEdge);
    nodeLayer.querySelectorAll('.pflow-node').forEach((el) => {
      const id = el.dataset.nid;
      el.classList.toggle('is-selected', id === focusNode);
      el.classList.toggle('is-dim', dimming && !connectedNodes.has(id));
    });
    svg.querySelectorAll('.pflow-wire-grp').forEach((g) => {
      const eid = g.dataset.eid;
      const b = model?.bundles.find((x) => x.id === eid);
      const hit = focusEdge ? eid === focusEdge : (focusNode && b && (b.from === focusNode || b.to === focusNode));
      g.classList.toggle('is-selected', Boolean(hit));
      g.classList.toggle('is-dim', dimming && !hit);
    });
    edgeLayer.querySelectorAll('.pflow-edge-pill').forEach((pill) => {
      const eid = pill.dataset.eid;
      const b = model?.bundles.find((x) => x.id === eid);
      const hit = focusEdge ? eid === focusEdge : (focusNode && b && (b.from === focusNode || b.to === focusNode));
      pill.classList.toggle('is-selected', Boolean(hit));
      pill.classList.toggle('is-dim', dimming && !hit);
    });
  }

  function drawFlowWires() {
    const svg = $('projFlowSvg');
    const edgeLayer = $('projFlowEdges');
    const stage = $('projFlowStage');
    const model = flowState.lastModel;
    if (!svg || !edgeLayer || !stage || !model) return;
    const { bundles, nodes } = model;

    // Dynamically expand stage bounds if user dragged a node further out
    let stageW = model.stageW;
    let stageH = model.stageH;
    for (const n of nodes) {
      const p = flowState.positions.get(n.id);
      if (!p) continue;
      stageW = Math.max(stageW, p.x + FLOW_NODE_W + FLOW_PAD_X);
      stageH = Math.max(stageH, p.y + FLOW_NODE_H + FLOW_PAD_Y);
    }
    stage.style.width = `${Math.round(stageW)}px`;
    stage.style.height = `${Math.round(stageH)}px`;
    svg.setAttribute('viewBox', `0 0 ${Math.round(stageW)} ${Math.round(stageH)}`);
    svg.setAttribute('width', String(Math.round(stageW)));
    svg.setAttribute('height', String(Math.round(stageH)));

    const markerDefs = [
      ['active', 'var(--cyan)'],
      ['pending', 'var(--amber)'],
      ['blocked', 'var(--red)'],
      ['delivered', 'var(--green)'],
      ['done', 'var(--muted)'],
    ].map(([st, col]) => `<marker id="pf-arrow-${st}" viewBox="0 0 10 10" refX="8.4" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${col}"/></marker>`).join('');

    const svgParts = [`<defs>${markerDefs}</defs>`];
    const pillPositions = new Map();

    for (const b of bundles) {
      const pf = flowState.positions.get(b.from);
      const pt = flowState.positions.get(b.to);
      if (!pf || !pt) continue;
      const cfX = pf.x + FLOW_NODE_W / 2;
      const cfY = pf.y + FLOW_NODE_H / 2;
      const ctX = pt.x + FLOW_NODE_W / 2;
      const ctY = pt.y + FLOW_NODE_H / 2;
      const dx = ctX - cfX;
      const dy = ctY - cfY;

      let x1; let y1; let x2; let y2; let c1x; let c1y; let c2x; let c2y;
      const revSign = b.hasReverse ? (b.from < b.to ? -1 : 1) : 0;
      const revOffset = revSign * 26;

      if (Math.abs(dx) >= Math.abs(dy) * 0.65) {
        const goRight = dx >= 0;
        x1 = goRight ? (pf.x + FLOW_NODE_W) : pf.x;
        y1 = cfY + revOffset * 0.35;
        x2 = goRight ? pt.x : (pt.x + FLOW_NODE_W);
        y2 = ctY + revOffset * 0.35;
        const bend = Math.max(48, Math.min(180, Math.abs(x2 - x1) * 0.45));
        c1x = x1 + (goRight ? bend : -bend);
        c1y = y1 + revOffset;
        c2x = x2 + (goRight ? -bend : bend);
        c2y = y2 + revOffset;
      } else {
        const goDown = dy >= 0;
        x1 = cfX + revOffset * 0.35;
        y1 = goDown ? (pf.y + FLOW_NODE_H) : pf.y;
        x2 = ctX + revOffset * 0.35;
        y2 = goDown ? pt.y : (pt.y + FLOW_NODE_H);
        const bend = Math.max(42, Math.min(140, Math.abs(y2 - y1) * 0.45));
        c1x = x1 + revOffset;
        c1y = y1 + (goDown ? bend : -bend);
        c2x = x2 + revOffset;
        c2y = y2 + (goDown ? -bend : bend);
      }

      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const midX = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
      const midY = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2;
      pillPositions.set(b.id, { x: midX, y: midY });

      const flowOverlay = b.state === 'active'
        ? `<path class="pflow-wire-pulse" d="${d}" fill="none"/>`
        : '';
      svgParts.push(`<g class="pflow-wire-grp st-${esc(b.state)}" data-eid="${esc(b.id)}">
        <path class="pflow-wire-hit" d="${d}" fill="none"/>
        <path class="pflow-wire-base" d="${d}" fill="none" marker-end="url(#pf-arrow-${esc(b.state)})"/>
        ${flowOverlay}
      </g>`);
    }
    svg.innerHTML = svgParts.join('');

    svg.querySelectorAll('.pflow-wire-grp').forEach((g) => {
      g.onmouseenter = () => { flowState.hoverEdgeId = g.dataset.eid; renderFlowVisualHighlight(); updateFlowInspector(); };
      g.onmouseleave = () => { if (flowState.hoverEdgeId === g.dataset.eid) { flowState.hoverEdgeId = ''; renderFlowVisualHighlight(); updateFlowInspector(); } };
      g.onclick = (e) => {
        e.stopPropagation();
        flowState.selectedEdgeId = flowState.selectedEdgeId === g.dataset.eid ? '' : g.dataset.eid;
        renderFlowVisualHighlight();
        updateFlowInspector();
      };
    });

    edgeLayer.querySelectorAll('.pflow-edge-pill').forEach((pill) => {
      const p = pillPositions.get(pill.dataset.eid);
      if (p) {
        pill.style.left = `${Math.round(p.x)}px`;
        pill.style.top = `${Math.round(p.y)}px`;
      }
    });
    renderFlowVisualHighlight();
  }

  function renderProjectFlowGraph(projId, team) {
    const card = $('projFlowCard');
    const nodeLayer = $('projFlowNodes');
    const edgeLayer = $('projFlowEdges');
    const stage = $('projFlowStage');
    if (!card || !nodeLayer || !edgeLayer || !stage) return;
    if (flowState.dragging) return;

    const rawGraph = team?.graph || { nodes: [], edges: [] };
    const allNodes = Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
    const allEdges = Array.isArray(rawGraph.edges) ? rawGraph.edges : [];
    const openEdges = allEdges.filter((e) => e.open);

    if (!flowState.userChoseScope) {
      flowState.scope = (openEdges.length > 0 || !allEdges.length) ? 'open' : 'all';
    }
    const useOpen = flowState.scope === 'open';
    const openBtn = $('projFlowScopeOpen');
    const allBtn = $('projFlowScopeAll');
    if (openBtn) {
      openBtn.classList.toggle('active', useOpen);
      openBtn.textContent = `OPEN 未完成 (${openEdges.length})`;
      openBtn.onclick = () => { flowState.scope = 'open'; flowState.userChoseScope = true; renderProjectHub(); };
    }
    if (allBtn) {
      allBtn.classList.toggle('active', !useOpen);
      allBtn.textContent = `ALL 全部 (${allEdges.length})`;
      allBtn.onclick = () => { flowState.scope = 'all'; flowState.userChoseScope = true; renderProjectHub(); };
    }
    if ($('projFlowReset')) {
      $('projFlowReset').onclick = () => {
        saveFlowCustomPos(projId, null);
        flowState.positions.clear();
        flowState.selectedNodeId = '';
        flowState.selectedEdgeId = '';
        if (nodeLayer) nodeLayer.dataset.sig = '';
        renderProjectHub();
      };
    }

    const visibleEdges = useOpen ? openEdges : allEdges;
    const edgeNodeIds = new Set();
    for (const e of visibleEdges) { edgeNodeIds.add(e.from); edgeNodeIds.add(e.to); }
    const visibleNodes = allNodes.filter((n) => {
      if (!useOpen) return true;
      if (edgeNodeIds.has(n.id) || n.isSupervisor) return true;
      return !n.retired && !n.virtual;
    });

    if (!visibleNodes.length) {
      nodeLayer.dataset.sig = '';
      nodeLayer.innerHTML = '<div class="pflow-empty">暂无项目会话节点 · 点击上方「+ SUPERVISOR」或下方「+ NEW」启动会话</div>';
      edgeLayer.innerHTML = '';
      if ($('projFlowSvg')) $('projFlowSvg').innerHTML = '';
      stage.style.width = '100%';
      stage.style.height = '130px';
      flowState.lastModel = { projId, nodes: [], bundles: [], nodeById: new Map(), stageW: 560, stageH: 130, team };
      updateFlowInspector();
      return;
    }

    const bundles = bundleFlowEdges(visibleEdges);
    const nodeById = new Map(visibleNodes.map((n) => [n.id, n]));
    if (flowState.selectedNodeId && !nodeById.has(flowState.selectedNodeId)) flowState.selectedNodeId = '';
    if (flowState.selectedEdgeId && !bundles.some((b) => b.id === flowState.selectedEdgeId)) flowState.selectedEdgeId = '';

    const sig = JSON.stringify({
      projId,
      scope: flowState.scope,
      nodes: visibleNodes.map((n) => [n.id, n.name, n.status, n.isSupervisor, n.isReviewer, n.attention?.kind || '', n.attention?.label || '', n.discussing?.id || '', n.discussing?.phase || '', n.discussing?.round || 0, n.discussing?.maxRounds || 0, n.role, n.key, n.retired, n.humanTakeover, n.openCount, n.doneCount, n.inCount || 0, n.openTasks?.[0]?.id || '', n.openTasks?.[0]?.title || '', n.openTasks?.[0]?.deliverable || '']),
      bundles: bundles.map((b) => [b.id, b.state, b.pillText, b.items.length]),
    });
    const selSig = `${flowState.selectedNodeId}|${flowState.selectedEdgeId}`;
    if (nodeLayer.dataset.sig === sig && nodeLayer.dataset.selSig === selSig) {
      return;
    }

    const layout = computeFlowAutoLayout(visibleNodes, bundles);
    const customPos = loadFlowCustomPos(projId);
    const nextPos = new Map();
    for (const n of visibleNodes) {
      const saved = customPos[n.id];
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        nextPos.set(n.id, { x: saved.x, y: saved.y });
      } else {
        nextPos.set(n.id, layout.pos.get(n.id) || { x: FLOW_PAD_X, y: FLOW_PAD_Y });
      }
    }
    flowState.positions = nextPos;
    flowState.lastModel = { projId, nodes: visibleNodes, bundles, nodeById, stageW: layout.stageW, stageH: layout.stageH, team };
    nodeLayer.dataset.selSig = selSig;

    if (nodeLayer.dataset.sig !== sig) {
      nodeLayer.dataset.sig = sig;
      nodeLayer.innerHTML = visibleNodes.map((n) => {
        const p = nextPos.get(n.id) || { x: FLOW_PAD_X, y: FLOW_PAD_Y };
        const isAttention = Boolean(!n.retired && (n.attention || n.status === 'blocked'));
        const isDiscussing = Boolean(!n.retired && !isAttention && n.discussing);
        const stCls = n.retired ? 'st-retired' : (isAttention ? 'st-attention' : (isDiscussing ? 'st-discussing' : `st-${n.status || 'idle'}`));
        const stLabel = n.retired
          ? (n.resumable ? 'RETIRED' : 'OFFLINE')
          : (n.virtual
            ? 'QUEUE'
            : (isAttention
              ? (n.attention?.label || 'PENDING')
              : (isDiscussing
                ? `DISC ${n.discussing.phase === 'accept' ? '验收 ' : (n.discussing.phase === 'plan' ? '方案 ' : '')}R${n.discussing.round}/${n.discussing.maxRounds}`
                : (STATUS_LABEL[n.status] || n.status || 'READY'))));
        const topTask = n.openTasks?.[0] || null;
        const bodyTxt = topTask
          ? `<span class="pfn-tid">${esc(topTask.id)}</span> ${esc(topTask.deliverable || topTask.title)}`
          : (n.isSupervisor
            ? `统筹调度 · ${n.inCount ? `接收 ${n.inCount} 条交付` : '待派发'}`
            : (n.doneCount ? `已完成 ${n.doneCount} 项交付` : esc(n.role || '待命')));
        const badgeHtml = n.isSupervisor
          ? '<span class="pfn-tag lead">◆ LEAD</span>'
          : (n.isReviewer
            ? '<span class="pfn-tag rev">◎ REV</span>'
            : (n.humanTakeover
              ? '<span class="pfn-tag human">MANUAL</span>'
              : (n.ephemeral ? '<span class="pfn-tag tmp">TMP</span>' : '')));
        const openBtnHtml = n.key
          ? `<button type="button" class="pfn-open-btn" data-nopen="${esc(n.key)}" title="进入 ${esc(n.name)} 会话">↗</button>`
          : (n.retired && n.resumable
            ? `<button type="button" class="pfn-open-btn" data-nrevive="${esc(n.name)}" title="从历史对话恢复 ${esc(n.name)}">↻</button>`
            : '');
        return `<div class="pflow-node ${stCls}${n.isSupervisor ? ' is-lead' : ''}${n.isReviewer ? ' is-reviewer' : ''}${n.retired ? ' is-retired' : ''}${n.virtual ? ' is-virtual' : ''}" data-nid="${esc(n.id)}" style="left:${Math.round(p.x)}px;top:${Math.round(p.y)}px">
          <div class="pfn-head">
            <span class="pfn-dot" aria-hidden="true"></span>
            <span class="pfn-name" title="${esc(n.name)}">${esc(n.name)}</span>
            ${badgeHtml}
            ${openBtnHtml}
          </div>
          <div class="pfn-body" title="${esc(topTask ? `${topTask.id}: ${topTask.title}` : (n.role || n.name))}">${bodyTxt}</div>
          <div class="pfn-foot">
            <span class="pfn-st">${esc(stLabel)}</span>
            <span class="pfn-cnt">${n.openCount ? `待办 ${n.openCount}` : ''}${n.openCount && n.doneCount ? ' · ' : ''}${n.doneCount ? `✓${n.doneCount}` : (!n.openCount ? (n.kind ? esc(String(n.kind).toUpperCase()) : '') : '')}</span>
          </div>
        </div>`;
      }).join('');

      edgeLayer.innerHTML = bundles.map((b) => {
        const tip = b.items.map((it) => `${it.taskId} [${TASK_STATUS_LABEL[it.taskStatus] || it.taskStatus}] ${it.title}`).join('\n');
        return `<button type="button" class="pflow-edge-pill st-${esc(b.state)}" data-eid="${esc(b.id)}" title="${esc(tip)}">
          <span class="pfp-dot" aria-hidden="true"></span>
          <span class="pfp-txt">${esc(b.pillText)}</span>
        </button>`;
      }).join('');

      edgeLayer.querySelectorAll('.pflow-edge-pill').forEach((pill) => {
        pill.onmouseenter = () => { flowState.hoverEdgeId = pill.dataset.eid; renderFlowVisualHighlight(); updateFlowInspector(); };
        pill.onmouseleave = () => { if (flowState.hoverEdgeId === pill.dataset.eid) { flowState.hoverEdgeId = ''; renderFlowVisualHighlight(); updateFlowInspector(); } };
        pill.onclick = (e) => {
          e.stopPropagation();
          flowState.selectedEdgeId = flowState.selectedEdgeId === pill.dataset.eid ? '' : pill.dataset.eid;
          renderFlowVisualHighlight();
          updateFlowInspector();
        };
      });

      nodeLayer.querySelectorAll('[data-nopen]').forEach((b) => {
        b.onclick = (e) => { e.stopPropagation(); selectSessionKey(b.dataset.nopen); };
      });
      nodeLayer.querySelectorAll('[data-nrevive]').forEach((b) => {
        b.onclick = async (e) => {
          e.stopPropagation();
          try {
            const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/revive`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ workerRef: b.dataset.nrevive }),
            });
            if (r.team) state.teams = { ...(state.teams || {}), [projId]: r.team };
            if (r.session?.key) { registerRecentlyCreated?.(r.session); selectSessionKey(r.session.key); }
            else renderProjectHub();
          } catch (err) { alert(err.message); }
        };
      });

      // Drag & click handling on each session node
      nodeLayer.querySelectorAll('.pflow-node').forEach((el) => {
        const nid = el.dataset.nid;
        const nodeObj = nodeById.get(nid);
        el.ondblclick = (e) => {
          if (e.target.closest('button')) return;
          if (nodeObj?.key) selectSessionKey(nodeObj.key);
        };
        el.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || e.target.closest('button')) return;
          e.preventDefault();
          const startPos = flowState.positions.get(nid) || { x: 0, y: 0 };
          const drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: startPos.x, oy: startPos.y, moved: false, rafId: 0 };
          el.setPointerCapture?.(e.pointerId);
          const onMove = (me) => {
            if (me.pointerId !== drag.id) return;
            const ddx = me.clientX - drag.sx;
            const ddy = me.clientY - drag.sy;
            if (!drag.moved && Math.hypot(ddx, ddy) >= 4) {
              drag.moved = true;
              flowState.dragging = true;
              el.classList.add('is-dragging');
            }
            if (!drag.moved) return;
            const nx = Math.max(8, Math.round(drag.ox + ddx));
            const ny = Math.max(8, Math.round(drag.oy + ddy));
            flowState.positions.set(nid, { x: nx, y: ny });
            el.style.left = `${nx}px`;
            el.style.top = `${ny}px`;
            if (!drag.rafId) {
              drag.rafId = requestAnimationFrame(() => {
                drag.rafId = 0;
                drawFlowWires();
              });
            }
          };
          const onUp = (ue) => {
            if (ue && ue.pointerId !== undefined && ue.pointerId !== drag.id) return;
            el.removeEventListener('pointermove', onMove);
            el.removeEventListener('pointerup', onUp);
            el.removeEventListener('pointercancel', onUp);
            el.removeEventListener('lostpointercapture', onUp);
            el.classList.remove('is-dragging');
            if (drag.rafId) {
              cancelAnimationFrame(drag.rafId);
              drag.rafId = 0;
              drawFlowWires();
            }
            if (drag.moved) {
              flowState.dragging = false;
              const cur = loadFlowCustomPos(projId);
              const latest = flowState.positions.get(nid);
              if (latest) cur[nid] = latest;
              saveFlowCustomPos(projId, cur);
            } else if (ue?.type !== 'lostpointercapture') {
              flowState.selectedEdgeId = '';
              flowState.selectedNodeId = flowState.selectedNodeId === nid ? '' : nid;
              renderProjectHub();
            }
          };
          el.addEventListener('pointermove', onMove);
          el.addEventListener('pointerup', onUp);
          el.addEventListener('pointercancel', onUp);
          el.addEventListener('lostpointercapture', onUp);
        });
      });

      stage.onclick = (e) => {
        if (e.target.closest('.pflow-node, .pflow-edge-pill, .pflow-wire-grp')) return;
        if (flowState.selectedNodeId || flowState.selectedEdgeId) {
          flowState.selectedNodeId = '';
          flowState.selectedEdgeId = '';
          renderProjectHub();
        }
      };
    }
    drawFlowWires();
    updateFlowInspector();
  }

  // ---- SWARM Tab (Wave 2): Model Switch / Shared Evidence / Live Broadcast / Worktrees / Timeline ----
  const SWARM_EVENT_LABEL = {
    evidence_admitted: '证据入库',
    evidence_verified: '证据核验',
    broadcast: '广播',
    model_switch: '切模型',
    stall_detected: '卡死告警',
    stall_cleared: '清除告警',
    worktree_spawned: '建立分支',
    task_assigned: '派发任务',
    task_reported: '任务回传',
  };
  const SWARM_STALL_LABEL = {
    repeated_failure: '重复失败',
    invalid_actions: '无效操作',
    repeated_action: '重复操作',
    no_progress: '无进展',
  };
  const SWARM_WORKTREE_STATUS = {
    active: '活跃',
    running: '运行中',
    working: '运行中',
    in_progress: '进行中',
    idle: '空闲',
    retired: '已回收',
    human_takeover: '人工接管',
    todo: '待办',
    review: '待验收',
    blocked: '阻塞',
    done: '已完成',
    error: '异常',
  };

  function swarmSessionDisplayName(sessionKey) {
    const key = String(sessionKey || '').trim();
    if (!key) return '';
    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    const hit = sessions.find((s) => s && (String(s.key || '') === key || String(s.id || '') === key));
    const name = hit && String(hit.name || '').trim();
    return name || key;
  }

  function fmtSwarmTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const hms = d.toTimeString().slice(0, 8);
    if (d.toDateString() === now.toDateString()) return hms;
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms.slice(0, 5)}`;
  }

  function normalizeSwarm(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const ev = src.evidence && typeof src.evidence === 'object' ? src.evidence : {};
    const recentEv = Array.isArray(ev.recent) ? ev.recent.filter((x) => x && typeof x === 'object') : [];
    const inbox = src.inbox && typeof src.inbox === 'object' ? src.inbox : {};
    const recentInbox = Array.isArray(inbox.recent) ? inbox.recent.filter((x) => x && typeof x === 'object') : [];
    const worktrees = Array.isArray(src.worktrees) ? src.worktrees.filter((x) => x && typeof x === 'object') : [];
    const timeline = Array.isArray(src.timeline) ? src.timeline.filter((x) => x && typeof x === 'object') : [];
    const roleStats = src.roleStats && typeof src.roleStats === 'object' ? src.roleStats : {};
    const msRaw = src.modelSwitch && typeof src.modelSwitch === 'object' ? src.modelSwitch : {};
    const sessions = msRaw.sessions && typeof msRaw.sessions === 'object' ? msRaw.sessions : {};
    let stalls = [];
    if (Array.isArray(msRaw.activeStalls)) {
      stalls = msRaw.activeStalls.filter((x) => x && typeof x === 'object');
    } else {
      for (const [sessionKey, sess] of Object.entries(sessions)) {
        const st = sess && typeof sess === 'object' ? (sess.lastStall || null) : null;
        if (st) {
          stalls.push({
            sessionKey,
            signal: st.signal || '',
            detail: st.detail || '',
            severity: st.severity || '',
            detectedAt: st.detectedAt || st.at || 0,
          });
        }
      }
      const stallCount = Number(msRaw.activeStalls);
      if (!stalls.length && Number.isFinite(stallCount) && stallCount > 0) {
        stalls = [{ sessionKey: '', signal: 'stalled', detail: `当前有 ${stallCount} 个会话触发卡死告警`, severity: 'warn', detectedAt: 0 }];
      }
    }
    const recentSwitches = Array.isArray(msRaw.recentSwitches)
      ? msRaw.recentSwitches.filter((x) => x && typeof x === 'object')
      : [];
    const numOr = (v, fb) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fb;
    };
    const judgeEvery = (Number.isFinite(Number(msRaw.judgeEvery)) && Number(msRaw.judgeEvery) > 0)
      ? Number(msRaw.judgeEvery)
      : 10;
    return {
      evidence: {
        total: numOr(ev.total, recentEv.length),
        verified: numOr(ev.verified, 0),
        unverified: numOr(ev.unverified, 0),
        rejected: numOr(ev.rejected, 0),
        citations: numOr(ev.citations, 0),
        recent: recentEv,
      },
      inbox: {
        total: numOr(inbox.total, recentInbox.length),
        recent: recentInbox,
      },
      worktrees,
      roleStats: {
        supervisorCount: numOr(roleStats.supervisorCount, 0),
        workerCount: numOr(roleStats.workerCount, 0),
        reviewerCount: numOr(roleStats.reviewerCount, 0),
        activeWorkers: numOr(roleStats.activeWorkers, 0),
        doneTasks: numOr(roleStats.doneTasks, 0),
        openTasks: numOr(roleStats.openTasks, 0),
      },
      modelSwitch: {
        enabled: msRaw.enabled === true,
        mode: msRaw.mode === 'bidirectional' ? 'bidirectional' : 'one_way',
        judgeEvery,
        totalDownshifts: numOr(msRaw.totalDownshifts, 0),
        totalUpshifts: numOr(msRaw.totalUpshifts, 0),
        activeStalls: stalls,
        estimatedSavedCalls: numOr(msRaw.estimatedSavedCalls, 0),
        recentSwitches,
        sessions,
      },
      timeline,
    };
  }

  function collectSwarmBroadcastTargetNames(projId) {
    const names = [];
    const seen = new Set();
    const addName = (n) => {
      const str = String(n || '').trim();
      if (!str) return;
      const key = str.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      names.push(str);
    };
    // Strict realtime online membership: derive targets only from current project live sessions,
    // never from stale team.members rows (offline/removed members must not be selectable or pass submit validation).
    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    for (const s of sessions) {
      if (!s || s.projectId !== projId || s.hidden || s.dormant) continue;
      if (s.kind === 'shell') continue;
      addName(s.name);
    }
    return names;
  }

  function bumpSwarmSequence(projId) {
    const next = (swarmSequence.get(projId) || 0) + 1;
    swarmSequence.set(projId, next);
    return next;
  }

  // Before replacing a cached swarm snapshot, keep the newest verification per evidence id across
  // the old snapshot cache, the bounded global map, and any expanded detail. This protects users
  // from an older snapshot rolling back rejected(30) to verified(20) after the 200-entry map evicts.
  function mergeSwarmSnapshotVerifications(projId, swarm) {
    if (!projId || !swarm || typeof swarm !== 'object') return swarm;
    const recent = swarm.evidence && Array.isArray(swarm.evidence.recent) ? swarm.evidence.recent : null;
    if (!recent || !recent.length) return swarm;
    const prevSwarm = swarmCache.get(projId)?.swarm;
    const oldById = new Map();
    if (prevSwarm && prevSwarm !== swarm) {
      const oldRecent = prevSwarm.evidence && Array.isArray(prevSwarm.evidence.recent)
        ? prevSwarm.evidence.recent
        : [];
      for (const oldEntry of oldRecent) {
        if (!oldEntry || typeof oldEntry !== 'object') continue;
        const oldId = String(oldEntry.id || '');
        if (!oldId) continue;
        const oldV = oldEntry.verification && typeof oldEntry.verification === 'object'
          ? oldEntry.verification
          : null;
        if (oldV) oldById.set(oldId, oldV);
      }
    }
    for (const entry of recent) {
      if (!entry || typeof entry !== 'object') continue;
      const eid = String(entry.id || '');
      if (!eid) continue;
      const key = `${projId}:${eid}`;
      const cachedEv = swarmEvidenceCache.get(key) || null;
      const unfoldedEntry = cachedEv?.detail && typeof cachedEv.detail === 'object' ? cachedEv.detail : null;
      const unfoldedV = unfoldedEntry?.verification && typeof unfoldedEntry.verification === 'object'
        ? unfoldedEntry.verification
        : null;
      const latestV = swarmLatestVerification.get(key) || null;
      const prevV = oldById.get(eid) || null;
      const snapshotV = entry.verification && typeof entry.verification === 'object'
        ? entry.verification
        : null;
      const winner = pickNewerVerification(
        pickNewerVerification(pickNewerVerification(prevV, latestV), unfoldedV),
        snapshotV,
      );
      if (!winner) continue;
      entry.verification = { ...winner };
      rememberSwarmVerification(key, winner);
    }
    return swarm;
  }

  function setSwarmCache(projId, swarm, { fromTeam = false } = {}) {
    if (!projId || !swarm || typeof swarm !== 'object') return;
    mergeSwarmSnapshotVerifications(projId, swarm);
    bumpSwarmSequence(projId);
    const prev = swarmCache.get(projId) || {};
    swarmCache.set(projId, {
      swarm,
      fetchedAt: Date.now(),
      error: '',
      teamSwarmRef: fromTeam ? swarm : prev.teamSwarmRef,
    });
  }

  function getProjectSwarmNorm(projId) {
    const team = state.teams?.[projId];
    const teamSwarm = team?.swarm && typeof team.swarm === 'object' ? team.swarm : null;
    const cached = swarmCache.get(projId);
    return normalizeSwarm(cached?.swarm || teamSwarm || null);
  }

  async function fetchProjectSwarm(projId, { force = false } = {}) {
    if (!projId) return null;
    const cached = swarmCache.get(projId);
    if (!force && cached && Date.now() - (cached.fetchedAt || 0) < 8000) return cached.swarm || null;
    if (swarmInflight.has(projId)) return swarmInflight.get(projId);
    const seq = bumpSwarmSequence(projId);
    let req = null;
    req = (async () => {
      try {
        const data = await api(`/api/projects/${encodeURIComponent(projId)}/team/swarm`);
        // Drop stale late responses if a newer snapshot/fetch superseded this request.
        if (seq !== (swarmSequence.get(projId) || 0)) return null;
        const swarm = data?.swarm && typeof data.swarm === 'object' ? data.swarm : null;
        if (swarm) {
          // Some /team/swarm snapshots omit modelSwitch.judgeEvery; keep the last value
          // confirmed by a mutation response so user-configured intervals are not overwritten by 10.
          const prevSwarm = swarmCache.get(projId)?.swarm || state.teams?.[projId]?.swarm || null;
          const prevMs = prevSwarm?.modelSwitch && typeof prevSwarm.modelSwitch === 'object' ? prevSwarm.modelSwitch : null;
          const nextMs = swarm.modelSwitch && typeof swarm.modelSwitch === 'object' ? swarm.modelSwitch : null;
          const nextJudge = nextMs ? Number(nextMs.judgeEvery) : NaN;
          const prevJudge = prevMs ? Number(prevMs.judgeEvery) : NaN;
          if (!(Number.isFinite(nextJudge) && nextJudge > 0) && Number.isFinite(prevJudge) && prevJudge > 0) {
            setSwarmCache(projId, { ...swarm, modelSwitch: { ...(nextMs || {}), judgeEvery: prevJudge } });
          } else {
            setSwarmCache(projId, swarm);
          }
        } else {
          const prev = swarmCache.get(projId) || {};
          swarmCache.set(projId, { ...prev, error: '响应中缺少 swarm 数据', fetchedAt: Date.now() });
        }
        if (state.selectedProjectId === projId) renderProjectHub();
        return swarm;
      } catch (err) {
        if (seq !== (swarmSequence.get(projId) || 0)) return null;
        const prev = swarmCache.get(projId) || {};
        swarmCache.set(projId, { ...prev, error: err?.message || '加载失败', fetchedAt: Date.now() });
        if (state.selectedProjectId === projId) renderProjectHub();
        return null;
      } finally {
        if (swarmInflight.get(projId) === req) swarmInflight.delete(projId);
      }
    })();
    swarmInflight.set(projId, req);
    return req;
  }

  async function runSwarmAction(btn, fn) {
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      alert(err?.message || String(err));
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function applySwarmMutationResult(projId, res) {
    if (!res || typeof res !== 'object') return;
    if (res.team && typeof res.team === 'object') {
      const curSummaryRev = state.teams?.[projId]?._summaryRev;
      state.teams = {
        ...(state.teams || {}),
        [projId]: {
          ...res.team,
          _summaryRev: typeof curSummaryRev === 'number' && curSummaryRev > (res.team.rev || 0) ? curSummaryRev : res.team.rev,
        },
      };
      if (res.team.swarm && typeof res.team.swarm === 'object') {
        setSwarmCache(projId, res.team.swarm, { fromTeam: true });
      }
    }
    if (res.swarm && typeof res.swarm === 'object') {
      setSwarmCache(projId, res.swarm);
    }
    if (res.modelSwitch && typeof res.modelSwitch === 'object') {
      const cached = swarmCache.get(projId);
      const prevSwarm = cached?.swarm && typeof cached.swarm === 'object'
        ? cached.swarm
        : (state.teams?.[projId]?.swarm && typeof state.teams[projId].swarm === 'object' ? state.teams[projId].swarm : {});
      const prevMs = prevSwarm.modelSwitch && typeof prevSwarm.modelSwitch === 'object' ? prevSwarm.modelSwitch : {};
      setSwarmCache(projId, {
        ...prevSwarm,
        modelSwitch: { ...prevMs, ...res.modelSwitch },
      });
    }
  }

  async function refreshSwarmAfterAction(projId, res) {
    applySwarmMutationResult(projId, res);
    const hasSwarm = Boolean(res?.swarm || res?.team?.swarm);
    if (!hasSwarm) await fetchProjectSwarm(projId, { force: true });
    if (state.selectedProjectId === projId) renderProjectHub();
  }

  function handleSwarmEvidenceToggle(projId, eid) {
    if (!projId || !eid) return;
    const key = `${projId}:${eid}`;
    const cur = swarmEvidenceCache.get(key);
    if (cur?.detail) {
      cur.expanded = !cur.expanded;
      if (state.selectedProjectId === projId) renderProjectHub();
      return;
    }
    if (cur?.loading) return;
    swarmEvidenceCache.set(key, { ...(cur || {}), loading: true, expanded: true, error: '' });
    if (state.selectedProjectId === projId) renderProjectHub();
    void (async () => {
      try {
        const data = await api(`/api/projects/${encodeURIComponent(projId)}/team/evidence?id=${encodeURIComponent(eid)}&actor=user`);
        let detail = data?.entry || data?.evidence || null;
        if (Array.isArray(detail)) detail = detail[0] || null;
        if (!detail && Array.isArray(data?.entries)) detail = data.entries[0] || null;
        if (!detail && Array.isArray(data?.result?.entries)) detail = data.result.entries[0] || null;
        // Re-read the cache after the await: a verify action may have landed in the meantime.
        const curNow = swarmEvidenceCache.get(key) || cur || {};
        const prevDetail = curNow.detail && typeof curNow.detail === 'object' ? curNow.detail : null;
        const incomingDetail = detail && typeof detail === 'object' ? detail : null;
        const mergedDetail = incomingDetail ? mergeEvidenceEntry(prevDetail, incomingDetail) : prevDetail;
        if (mergedDetail) {
          const latestV = rememberSwarmVerification(key, mergedDetail.verification);
          if (latestV) mergedDetail.verification = { ...latestV };
        }
        swarmEvidenceCache.set(key, {
          ...curNow,
          detail: mergedDetail || {},
          loading: false,
          expanded: true,
          error: incomingDetail || mergedDetail ? '' : '未找到该证据的详情',
        });
      } catch (err) {
        const curNow = swarmEvidenceCache.get(key) || cur || {};
        swarmEvidenceCache.set(key, {
          ...curNow,
          detail: curNow?.detail || null,
          loading: false,
          expanded: true,
          error: err?.message || '展开失败',
        });
      }
      if (state.selectedProjectId === projId) renderProjectHub();
    })();
  }

  function getKnownEvidenceVersion(projId, eid) {
    const key = `${projId}:${eid}`;
    const cachedEv = swarmEvidenceCache.get(key);
    const vCache = readVerifyVersion(cachedEv?.detail);
    const vLatest = readVerifyVersion(swarmLatestVerification.get(key));
    const sw = getProjectSwarmNorm(projId);
    const snapEntry = (sw.evidence.recent || []).find((ev) => String(ev?.id || '') === String(eid));
    const vSnap = readVerifyVersion(snapEntry);
    return Math.max(vCache, vLatest, vSnap);
  }

  async function handleSwarmEvidenceVerify(projId, eid, verdict, btn) {
    if (!projId || !eid || !['verified', 'rejected'].includes(verdict)) return;
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    const expectedVersion = getKnownEvidenceVersion(projId, eid);
    const payload = { verdict, note: '', verifiedBy: 'user' };
    if (expectedVersion >= 0) payload.expectedVersion = expectedVersion;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/evidence/${encodeURIComponent(eid)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const key = `${projId}:${eid}`;
      const cur = swarmEvidenceCache.get(key) || {};
      const updatedEntry = res?.entry && typeof res.entry === 'object'
        ? res.entry
        : (res?.evidence && typeof res.evidence === 'object' ? res.evidence : null);
      const prevDetail = cur.detail && typeof cur.detail === 'object' ? cur.detail : null;
      let nextDetail = prevDetail;
      if (updatedEntry) {
        nextDetail = mergeEvidenceEntry(prevDetail, updatedEntry);
      } else if (prevDetail) {
        nextDetail = { ...prevDetail };
      }
      const returnedVersion = readVerifyVersion(updatedEntry);
      const fallbackVerification = {
        status: verdict,
        verifiedBy: 'user',
        verifiedAt: Date.now(),
        verificationSource: 'manual',
        ...(returnedVersion >= 0 ? { verifyVersion: returnedVersion } : {}),
      };
      const returnedV = updatedEntry?.verification && typeof updatedEntry.verification === 'object'
        ? withVerifyVersion(updatedEntry.verification, returnedVersion)
        : null;
      const candidateV = returnedV || fallbackVerification;
      const latestV = rememberSwarmVerification(key, candidateV, returnedVersion);
      if (nextDetail) {
        const winner = pickNewerVerification(
          withVerifyVersion(nextDetail.verification, readVerifyVersion(nextDetail)),
          latestV,
        );
        if (winner) {
          const winVer = readVerifyVersion(winner);
          nextDetail = {
            ...nextDetail,
            ...(winVer >= 0 ? { verifyVersion: winVer } : {}),
            verification: { ...winner },
          };
        }
        swarmEvidenceCache.set(key, {
          ...cur,
          detail: nextDetail,
          loading: false,
          error: '',
        });
      }
      await refreshSwarmAfterAction(projId, res);
    } catch (err) {
      const isConflict = Number(err?.statusCode || err?.status) === 409
        || /409|conflict|版本冲突/i.test(String(err?.message || ''));
      if (isConflict) {
        alert('该证据已被其他操作更新（409 版本冲突），正在刷新最新状态。');
        await fetchProjectSwarm(projId, { force: true });
        if (state.selectedProjectId === projId) renderProjectHub();
      } else {
        alert(err?.message || String(err));
      }
      if (btn?.isConnected) btn.disabled = false;
    }
  }

  function bindSwarmSkeleton(pane, projId) {
    const q = (sel) => pane.querySelector(sel);

    const toggleBtn = q('#swarmMsToggle');
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        if (toggleBtn.disabled) return;
        const nextEnabled = !getProjectSwarmNorm(projId).modelSwitch.enabled;
        void runSwarmAction(toggleBtn, async () => {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: nextEnabled, action: 'config' }),
          });
          await refreshSwarmAfterAction(projId, res);
        });
      };
    }

    const modeSel = q('#swarmMsMode');
    if (modeSel) {
      modeSel.onchange = async () => {
        if (modeSel.disabled) return;
        const mode = modeSel.value === 'bidirectional' ? 'bidirectional' : 'one_way';
        modeSel.disabled = true;
        try {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode, action: 'config' }),
          });
          await refreshSwarmAfterAction(projId, res);
        } catch (err) {
          alert(err?.message || String(err));
        } finally {
          modeSel.disabled = false;
          if (modeSel.isConnected) modeSel.value = getProjectSwarmNorm(projId).modelSwitch.mode;
        }
      };
    }

    const judgeSel = q('#swarmMsJudgeEvery');
    if (judgeSel) {
      judgeSel.onchange = async () => {
        if (judgeSel.disabled) return;
        const judgeEvery = Math.max(1, Math.floor(Number(judgeSel.value) || 10));
        judgeSel.disabled = true;
        try {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ judgeEvery, action: 'config' }),
          });
          await refreshSwarmAfterAction(projId, res);
        } catch (err) {
          alert(err?.message || String(err));
        } finally {
          judgeSel.disabled = false;
          if (judgeSel.isConnected) judgeSel.value = String(getProjectSwarmNorm(projId).modelSwitch.judgeEvery);
        }
      };
    }

    const checkBtn = q('#swarmMsCheckStalls');
    if (checkBtn) {
      checkBtn.onclick = () => {
        if (checkBtn.disabled) return;
        void runSwarmAction(checkBtn, async () => {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'check' }),
          });
          await refreshSwarmAfterAction(projId, res);
        });
      };
    }

    const evalBtn = q('#swarmMsEvaluate');
    if (evalBtn) {
      evalBtn.onclick = () => {
        if (evalBtn.disabled) return;
        void runSwarmAction(evalBtn, async () => {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'evaluate' }),
          });
          await refreshSwarmAfterAction(projId, res);
        });
      };
    }

    const form = q('#swarmBroadcastForm');
    if (form) {
      const textEl = q('#swarmBroadcastText');
      const targetEl = q('#swarmBroadcastTarget');
      const errEl = q('#swarmBroadcastError');
      const clearFormError = () => {
        if (errEl) {
          errEl.textContent = '';
          errEl.style.display = 'none';
        }
      };
      const showFormError = (msg) => {
        if (errEl) {
          errEl.textContent = msg;
          errEl.style.display = '';
        } else {
          alert(msg);
        }
      };
      if (textEl) {
        textEl.value = swarmBroadcastDraft.get(projId) || '';
        textEl.oninput = () => {
          swarmBroadcastDraft.set(projId, textEl.value);
          clearFormError();
        };
      }
      if (targetEl) {
        targetEl.onchange = () => {
          // Explicitly persist '' for "all teammates" instead of treating it as "no choice".
          swarmBroadcastTargets.set(projId, String(targetEl.value || ''));
          clearFormError();
        };
      }
      form.onsubmit = async (e) => {
        e.preventDefault();
        const text = String(textEl?.value || '').trim();
        if (!text) { textEl?.focus(); return; }
        clearFormError();
        let target = swarmBroadcastTargets.has(projId)
          ? String(swarmBroadcastTargets.get(projId) || '')
          : String(targetEl?.value || '');
        if (target) {
          // Always validate against current realtime online sessions (fail closed, no stale roster fallback).
          const liveNames = collectSwarmBroadcastTargetNames(projId);
          const liveMatch = liveNames.find((n) => n.toLowerCase() === target.toLowerCase());
          if (!liveMatch) {
            // Never silently downgrade a missing specific target to an all-teammates broadcast.
            swarmBroadcastTargets.set(projId, target);
            showFormError(`目标成员已离线或移出项目，请重新选择后再发送（@${target}）`);
            return;
          }
          target = liveMatch;
        }
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn?.disabled) return;
        await runSwarmAction(submitBtn, async () => {
          const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/broadcast`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: 'user', text, target, kind: 'note', push: true }),
          });
          if (res && res.targetMissing) {
            const missingRaw = typeof res.targetMissing === 'string' ? res.targetMissing.trim() : '';
            const missingName = missingRaw || target || '';
            if (missingName) swarmBroadcastTargets.set(projId, missingName);
            showFormError(`目标成员已离线或移出项目，请重新选择后再发送${missingName ? `（@${missingName}）` : ''}`);
            return;
          }
          swarmBroadcastDraft.set(projId, '');
          if (textEl) textEl.value = '';
          clearFormError();
          await refreshSwarmAfterAction(projId, res);
        });
      };
    }

    const evList = q('#swarmEvidenceList');
    if (evList) {
      evList.onclick = (e) => {
        const t = e.target && typeof e.target.closest === 'function' ? e.target : null;
        if (!t) return;
        const toggle = t.closest('[data-swev-toggle]');
        if (toggle) {
          handleSwarmEvidenceToggle(projId, toggle.dataset.swevToggle);
          return;
        }
        const verdict = t.closest('[data-swev-verdict]');
        if (verdict) {
          void handleSwarmEvidenceVerify(projId, verdict.dataset.swevId, verdict.dataset.swevVerdict, verdict);
        }
      };
    }
  }

  function ensureSwarmSkeleton(pane, projId) {
    if (pane.dataset.swarmProj === projId && pane.querySelector('.swarm-root')) return;
    pane.dataset.swarmProj = projId;
    pane.innerHTML = `<div class="swarm-root">
      <div id="swarmLoadNotice" class="swarm-notice" style="display:none"></div>
      <div class="swarm-grid">
        <section class="swarm-card swarm-card-ms">
          <div class="swarm-card-head">
            <div class="swarm-card-title">
              <span class="swarm-kicker">MODEL SWITCH // 智能省额切模型</span>
              <span id="swarmMsStatus" class="u-chip">未加载</span>
            </div>
            <span class="swarm-muted">常规执行降档省额（强模型 → 轻量模型），卡死回切强模（轻量模型 → 强模型）</span>
          </div>
          <div class="swarm-ms-bar">
            <button id="swarmMsToggle" type="button" class="btn xs solid">开启</button>
            <label class="swarm-field">模式
              <select id="swarmMsMode">
                <option value="one_way">Worker 单向降档</option>
                <option value="bidirectional">会话双向切换</option>
              </select>
            </label>
            <label class="swarm-field">评估间隔
              <select id="swarmMsJudgeEvery"></select>
            </label>
            <button id="swarmMsCheckStalls" type="button" class="btn xs ghost" title="纯只读卡死检查：不调用裁判、不切换模型">仅检查卡死</button>
            <button id="swarmMsEvaluate" type="button" class="btn xs cyan" title="按当前开关与评估间隔运行裁判，可能触发实际切模型">运行切模评估</button>
          </div>
          <div id="swarmMsKpis" class="swarm-kpis"></div>
          <div id="swarmMsStalls" class="swarm-stalls"></div>
          <div id="swarmMsRecent" class="swarm-sw-list"></div>
        </section>
        <section class="swarm-card swarm-card-ev">
          <div class="swarm-card-head">
            <div class="swarm-card-title"><span class="swarm-kicker">SHARED EVIDENCE // 共享证据库</span></div>
            <div id="swarmEvidenceStats" class="swarm-badges"></div>
          </div>
          <div id="swarmEvidenceList" class="swarm-ev-list"></div>
        </section>
        <section class="swarm-card swarm-card-bc">
          <div class="swarm-card-head">
            <div class="swarm-card-title"><span class="swarm-kicker">LIVE BROADCAST // 队友实时广播</span></div>
            <span class="swarm-muted">广播会进入项目内队友的收件箱</span>
          </div>
          <form id="swarmBroadcastForm" class="swarm-bc-form">
            <input id="swarmBroadcastText" type="text" maxlength="600" placeholder="向队友广播一条进展、提醒或决策…" autocomplete="off" />
            <select id="swarmBroadcastTarget" title="广播目标"><option value="">全体队友</option></select>
            <button type="submit" class="btn xs solid">发送广播</button>
          </form>
          <div id="swarmBroadcastError" class="swarm-bc-err swarm-ev-err" role="alert" style="display:none;margin-top:4px"></div>
          <div id="swarmBroadcastList" class="swarm-bc-list"></div>
        </section>
      </div>
      <div class="swarm-lower">
        <section class="swarm-card swarm-card-wt">
          <div class="swarm-card-head">
            <div class="swarm-card-title"><span class="swarm-kicker">WORKTREES // 隔离分支</span></div>
            <span class="swarm-muted">按成员展示独立工作分支与当前任务</span>
          </div>
          <div id="swarmWorktrees" class="swarm-table-wrap"></div>
        </section>
        <section class="swarm-card swarm-card-tl">
          <div class="swarm-card-head">
            <div class="swarm-card-title"><span class="swarm-kicker">TIMELINE // 统一事件时间轴</span></div>
            <span class="swarm-muted">最近 20 条 SWARM 事件</span>
          </div>
          <div id="swarmTimeline" class="swarm-tl-list"></div>
        </section>
      </div>
    </div>`;
    bindSwarmSkeleton(pane, projId);
  }

  function renderProjectSwarm(projId, team, activeSessions, rawSwarm) {
    const pane = $('projTeamSwarmPane');
    if (!pane || !projId) return;
    ensureSwarmSkeleton(pane, projId);
    const cached = swarmCache.get(projId) || null;
    const raw = rawSwarm || cached?.swarm || null;
    const sw = normalizeSwarm(raw);
    const ms = sw.modelSwitch;
    const stalls = ms.activeStalls;

    // Load / error notice (graceful degradation when team.swarm is not yet available)
    const notice = pane.querySelector('#swarmLoadNotice');
    if (notice) {
      if (raw) {
        notice.style.display = 'none';
        notice.innerHTML = '';
      } else {
        const isLoading = swarmInflight.has(projId);
        const err = cached?.error || '';
        const msg = isLoading
          ? '正在加载 SWARM 摘要…'
          : (err ? `暂时无法读取 SWARM 摘要：${err}` : '暂无 SWARM 摘要数据');
        notice.style.display = '';
        notice.innerHTML = `<div class="swarm-notice-body"><span>${esc(msg)}</span><button type="button" class="btn xs ghost" id="swarmRetryBtn">重新加载</button></div>`;
        const retryBtn = notice.querySelector('#swarmRetryBtn');
        if (retryBtn) {
          retryBtn.onclick = () => runSwarmAction(retryBtn, () => fetchProjectSwarm(projId, { force: true }));
        }
      }
    }

    // (a) Model Switch card
    const statusEl = pane.querySelector('#swarmMsStatus');
    if (statusEl) {
      statusEl.textContent = ms.enabled ? '运行中' : '已关闭';
      statusEl.className = `u-chip ${ms.enabled ? 'st-idle' : 'st-blocked'}`;
    }
    const toggleBtn = pane.querySelector('#swarmMsToggle');
    if (toggleBtn) {
      toggleBtn.textContent = ms.enabled ? '关闭' : '开启';
      toggleBtn.className = `btn xs ${ms.enabled ? 'ghost' : 'solid'}`;
      toggleBtn.title = ms.enabled ? '点击关闭自动省额切模型' : '点击开启自动省额切模型';
    }
    const modeSel = pane.querySelector('#swarmMsMode');
    if (modeSel && document.activeElement !== modeSel) modeSel.value = ms.mode;
    const judgeSel = pane.querySelector('#swarmMsJudgeEvery');
    if (judgeSel) {
      const vals = [5, 10, 15, 20, 30];
      if (!vals.includes(ms.judgeEvery)) vals.push(ms.judgeEvery);
      vals.sort((a, b) => a - b);
      const jSig = vals.join(',');
      if (judgeSel.dataset.sig !== jSig) {
        judgeSel.dataset.sig = jSig;
        judgeSel.innerHTML = vals.map((v) => `<option value="${esc(String(v))}">每 ${esc(String(v))} 步</option>`).join('');
      }
      if (document.activeElement !== judgeSel) judgeSel.value = String(ms.judgeEvery);
    }
    const kpiEl = pane.querySelector('#swarmMsKpis');
    if (kpiEl) {
      kpiEl.innerHTML = `
        <div class="swarm-kpi"><span class="swarm-kpi-lbl">已降档次数</span><strong class="swarm-kpi-val">${esc(String(ms.totalDownshifts))}</strong></div>
        <div class="swarm-kpi"><span class="swarm-kpi-lbl">已回升次数</span><strong class="swarm-kpi-val">${esc(String(ms.totalUpshifts))}</strong></div>
        <div class="swarm-kpi"><span class="swarm-kpi-lbl">估算节省调用数</span><strong class="swarm-kpi-val">${esc(String(ms.estimatedSavedCalls))}</strong></div>
        <div class="swarm-kpi${stalls.length ? ' is-alert' : ''}"><span class="swarm-kpi-lbl">卡死告警数</span><strong class="swarm-kpi-val">${esc(String(stalls.length))}</strong></div>`;
    }
    const stallsEl = pane.querySelector('#swarmMsStalls');
    if (stallsEl) {
      if (!stalls.length) {
        stallsEl.style.display = 'none';
        stallsEl.innerHTML = '';
      } else {
        stallsEl.style.display = '';
        const clearAllLabel = '全部清除';
        stallsEl.innerHTML = `<div class="swarm-stall-bar" role="alert">
          <div class="swarm-stall-head"><strong>卡死告警 (${esc(String(stalls.length))})</strong><span class="swarm-muted">检测到会话停滞，请检查或切换模型</span><button type="button" class="btn xs ghost" data-swarm-clear-stalls="1">${clearAllLabel}</button></div>
          ${stalls.map((st) => {
            const sk = String(st.sessionKey || '').trim();
            const sesLbl = sk ? swarmSessionDisplayName(sk) : '';
            return `<div class="swarm-stall-row">
            <span class="swarm-stall-signal">${esc(SWARM_STALL_LABEL[st.signal] || st.signal || '卡死')}</span>
            ${st.signal ? `<code class="swarm-stall-code">${esc(String(st.signal))}</code>` : ''}
            ${st.severity ? `<span class="swarm-badge st-warn">${esc(String(st.severity).toUpperCase())}</span>` : ''}
            ${sesLbl ? `<span class="swarm-stall-sess" title="${esc(sk)}">${esc(sesLbl)}</span>` : ''}
            <span class="swarm-stall-detail">${esc(String(st.detail || ''))}</span>
            <span class="swarm-ts">${esc(fmtSwarmTime(st.detectedAt || st.at || st.ts))}</span>
            <button type="button" class="btn xs ghost swarm-stall-clear" data-swarm-clear-stall="1" data-session-key="${esc(sk)}">清除</button>
          </div>`;
          }).join('')}
        </div>`;
        const clearAllBtn = stallsEl.querySelector('[data-swarm-clear-stalls]');
        if (clearAllBtn) {
          clearAllBtn.onclick = () => {
            if (clearAllBtn.disabled) return;
            void runSwarmAction(clearAllBtn, async () => {
              const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'clear_stalls' }),
              });
              await refreshSwarmAfterAction(projId, res);
            });
          };
        }
        stallsEl.querySelectorAll('[data-swarm-clear-stall]').forEach((btn) => {
          btn.onclick = () => {
            if (btn.disabled) return;
            const sessionKey = String(btn.dataset.sessionKey || '');
            void runSwarmAction(btn, async () => {
              const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/modelswitch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'clear_stalls', sessionKey }),
              });
              await refreshSwarmAfterAction(projId, res);
            });
          };
        });
      }
    }
    const recentEl = pane.querySelector('#swarmMsRecent');
    if (recentEl) {
      const switches = [...ms.recentSwitches]
        .sort((a, b) => (Number(b.ts ?? b.at ?? 0) || 0) - (Number(a.ts ?? a.at ?? 0) || 0))
        .slice(0, 10);
      if (!switches.length) {
        recentEl.innerHTML = '<div class="swarm-empty">暂无切模型记录</div>';
      } else {
        recentEl.innerHTML = '<div class="swarm-subhead">最近切模型记录</div>' + switches.map((item) => {
          const dir = String(item.direction || item.action || '');
          const dirCls = dir === 'downshift' ? 'downshift' : (dir === 'upshift' ? 'upshift' : 'other');
          const from = String(item.fromModel || item.from || '');
          const to = String(item.toModel || item.to || '');
          const dirLbl = dir === 'downshift' ? '↓ 降档省额' : (dir === 'upshift' ? '↑ 回切强模' : '切换');
          const dirTitle = dir === 'downshift'
            ? '降档省额：强模型 → 轻量模型'
            : (dir === 'upshift' ? '回切强模：轻量模型 → 强模型' : '');
          return `<div class="swarm-sw-row dir-${dirCls}">
            <span class="swarm-sw-dir"${dirTitle ? ` title="${esc(dirTitle)}"` : ''}>${esc(dirLbl)}</span>
            <span class="swarm-sw-models">${esc(from || '—')} → ${esc(to || '—')}</span>
            ${item.sessionKey ? `<span class="swarm-sw-sess">${esc(item.sessionKey)}</span>` : ''}
            ${item.phase ? `<span class="swarm-sw-phase">${esc(item.phase)}</span>` : ''}
            <span class="swarm-sw-reason">${esc(String(item.reason || ''))}</span>
            <span class="swarm-ts">${esc(fmtSwarmTime(item.ts ?? item.at))}</span>
          </div>`;
        }).join('');
      }
    }

    // (b) Shared Evidence card
    const evStatsEl = pane.querySelector('#swarmEvidenceStats');
    if (evStatsEl) {
      evStatsEl.innerHTML = `
        <span class="swarm-stat">总条目 <strong>${esc(String(sw.evidence.total))}</strong></span>
        <span class="swarm-stat st-verified">已核验 <strong>${esc(String(sw.evidence.verified))}</strong></span>
        <span class="swarm-stat st-unverified">待核验 <strong>${esc(String(sw.evidence.unverified))}</strong></span>
        <span class="swarm-stat">引用次数 <strong>${esc(String(sw.evidence.citations))}</strong></span>`;
    }
    const evListEl = pane.querySelector('#swarmEvidenceList');
    if (evListEl) {
      const evRows = sw.evidence.recent;
      // Reconcile every snapshot row and cached detail across all three verification sources and
      // write the newest winner back before signing/rendering, so the list badge and expanded
      // detail never disagree even after the bounded map evicts a still-unfolded entry.
      const resolvedByEid = new Map();
      for (const ev of evRows) {
        const eid = String(ev?.id || '');
        if (!eid) continue;
        resolvedByEid.set(eid, reconcileSwarmVerification(`${projId}:${eid}`, ev));
      }
      const evSig = JSON.stringify([
        projId,
        evRows.map((ev) => {
          const eid = String(ev?.id || '');
          const key = `${projId}:${eid}`;
          const resolvedV = resolvedByEid.get(eid) || reconcileSwarmVerification(key, ev);
          return [ev.id, ev.taskId, ev.owner, ev.title, ev.preview, ev.previewTruncated, resolvedV.status, resolvedV.verificationSource, resolvedV.verifyVersion, resolvedV.verifiedBy, resolvedV.verifiedAt, resolvedV.verifyNote, ev.ts];
        }),
        evRows.map((ev) => {
          const eid = String(ev?.id || '');
          const key = `${projId}:${eid}`;
          const c = swarmEvidenceCache.get(key);
          if (!c) return null;
          const resolvedV = resolvedByEid.get(eid) || reconcileSwarmVerification(key, ev);
          return [c.expanded, c.loading, c.error, c.detail?.summary, c.detail?.evidenceText, c.detail?.artifacts, resolvedV.status, resolvedV.verificationSource, resolvedV.verifyVersion, resolvedV.verifiedBy, resolvedV.verifiedAt, resolvedV.verifyNote];
        }),
      ]);
      if (evListEl.dataset.sig !== evSig) {
        evListEl.dataset.sig = evSig;
        if (!evRows.length) {
          evListEl.innerHTML = '<div class="team-empty">暂无共享证据 · Worker 回传任务后会自动入库</div>';
        } else {
          evListEl.innerHTML = evRows.map((ev) => {
            const eid = String(ev.id || '');
            const key = `${projId}:${eid}`;
            const cachedEv = swarmEvidenceCache.get(key);
            const resolvedV = resolvedByEid.get(eid) || reconcileSwarmVerification(key, ev);
            const vStatus = String(resolvedV.status || 'unverified');
            const vSource = String(resolvedV.verificationSource || (resolvedV.auto ? 'auto_report' : ''));
            const isAutoReport = vStatus === 'verified' && vSource === 'auto_report';
            const isCouncilAccept = vStatus === 'verified' && vSource === 'council_accept';
            const vCls = vStatus === 'verified'
              ? (isAutoReport ? 'st-verified is-auto' : 'st-verified')
              : (vStatus === 'rejected' ? 'st-rejected' : 'st-unverified');
            const vLbl = vStatus === 'verified'
              ? (isAutoReport ? '自动采纳' : (isCouncilAccept ? '验收采纳' : '主管亲验'))
              : (vStatus === 'rejected' ? '已驳回' : '未核验');
            const pChars = Array.from(String(ev.preview || ''));
            const previewTrunc = pChars.length > 300 || Boolean(ev.previewTruncated);
            const previewText = pChars.length > 300 ? pChars.slice(0, 300).join('') : pChars.join('');
            const expanded = Boolean(cachedEv?.expanded);
            const toggleLbl = cachedEv?.loading ? '加载中…' : (cachedEv?.error && !cachedEv?.detail ? '重试展开' : (expanded && cachedEv?.detail ? '收起' : '展开全文'));
            let detailHtml = '';
            if (expanded) {
              if (cachedEv?.loading) {
                detailHtml = '<div class="swarm-ev-detail"><div class="swarm-muted">正在加载完整内容…</div></div>';
              } else if (cachedEv?.error && !cachedEv?.detail) {
                detailHtml = `<div class="swarm-ev-detail"><div class="swarm-ev-err">${esc(cachedEv.error)}</div></div>`;
              } else if (cachedEv?.detail) {
                const d = cachedEv.detail;
                const summary = String(d.summary || '');
                const evidenceText = String(d.evidenceText || '');
                const artifacts = Array.isArray(d.artifacts) ? d.artifacts : [];
                const dv = resolvedByEid.get(eid) || reconcileSwarmVerification(key, ev);
                const artifactHtml = artifacts.map((a) => {
                  let text = '';
                  if (typeof a === 'string') text = a;
                  else {
                    try { text = JSON.stringify(a); } catch { text = String(a); }
                  }
                  return `<code class="swarm-ev-artifact">${esc(text)}</code>`;
                }).join('');
                const metaBits = [];
                if (d.outcome) metaBits.push(`结果: ${esc(String(d.outcome))}`);
                if (d.branch) metaBits.push(`分支: ${esc(String(d.branch))}`);
                if (d.commitRef) metaBits.push(`提交: ${esc(String(d.commitRef))}`);
                if (d.worktree) metaBits.push(`Worktree: ${esc(String(d.worktree))}`);
                if (vStatus === 'verified') {
                  if (isAutoReport) {
                    metaBits.push('来源: 自动采纳（非主管亲验）');
                  } else if (isCouncilAccept) {
                    metaBits.push(`来源: 独立验收采纳${dv.verifiedBy ? ` (${esc(String(dv.verifiedBy))})` : ''}`);
                  } else if (dv.verifiedBy) {
                    metaBits.push(`核验人: 主管亲验 (${esc(String(dv.verifiedBy))})`);
                  }
                } else if (vStatus === 'rejected' && dv.verifiedBy) {
                  metaBits.push(`驳回人: ${esc(String(dv.verifiedBy))}`);
                }
                const dvVer = readVerifyVersion(dv);
                if (dvVer > 0) metaBits.push(`版本: v${esc(String(dvVer))}`);
                if (dv.verifyNote) metaBits.push(`批注: ${esc(String(dv.verifyNote))}`);
                detailHtml = `<div class="swarm-ev-detail">
                  ${summary ? `<div class="swarm-ev-sec"><div class="swarm-ev-sec-h">摘要</div><div class="swarm-ev-full">${esc(summary)}</div></div>` : ''}
                  ${evidenceText ? `<div class="swarm-ev-sec"><div class="swarm-ev-sec-h">证据文本</div><div class="swarm-ev-full">${esc(evidenceText)}</div></div>` : ''}
                  ${artifacts.length ? `<div class="swarm-ev-sec"><div class="swarm-ev-sec-h">产物文件 (${esc(String(artifacts.length))})</div><div class="swarm-ev-artifacts">${artifactHtml}</div></div>` : ''}
                  ${metaBits.length ? `<div class="swarm-ev-meta">${metaBits.map((b) => `<span>${b}</span>`).join('')}</div>` : ''}
                  ${!summary && !evidenceText && !artifacts.length ? '<div class="swarm-muted">该证据暂无更多正文。</div>' : ''}
                </div>`;
              }
            }
            return `<div class="swarm-ev-row ${esc(vCls)}">
              <div class="swarm-ev-top">
                <span class="swarm-ev-id">${esc(eid)}</span>
                ${ev.taskId ? `<span class="swarm-tag">${esc(String(ev.taskId))}</span>` : ''}
                <span class="swarm-ev-owner">@${esc(String(ev.owner || '未知'))}</span>
                <span class="swarm-badge ${esc(vCls)}">${esc(vLbl)}</span>
                <span class="swarm-ts">${esc(fmtSwarmTime(ev.ts))}</span>
              </div>
              ${ev.title ? `<div class="swarm-ev-title">${esc(String(ev.title))}</div>` : ''}
              <div class="swarm-ev-preview">${previewText ? `${esc(previewText)}${previewTrunc ? '…' : ''}` : '<span class="swarm-muted">暂无预览</span>'}</div>
              <div class="swarm-ev-actions">
                <button type="button" class="btn xs ghost" data-swev-toggle="${esc(eid)}"${cachedEv?.loading ? ' disabled' : ''}>${esc(toggleLbl)}</button>
                <button type="button" class="btn xs green" data-swev-verdict="verified" data-swev-id="${esc(eid)}">✓ 核验</button>
                <button type="button" class="btn xs danger" data-swev-verdict="rejected" data-swev-id="${esc(eid)}">✗ 驳回</button>
              </div>
              ${detailHtml}
            </div>`;
          }).join('');
        }
      }
    }

    // (c) Live Broadcast card
    const targetSel = pane.querySelector('#swarmBroadcastTarget');
    if (targetSel) {
      const names = collectSwarmBroadcastTargetNames(projId);
      const savedTarget = swarmBroadcastTargets.has(projId)
        ? String(swarmBroadcastTargets.get(projId) || '')
        : '';
      const matchedTarget = savedTarget ? names.find((n) => n.toLowerCase() === savedTarget.toLowerCase()) : '';
      const missingTarget = savedTarget && !matchedTarget ? savedTarget : '';
      const optSig = JSON.stringify([names, missingTarget]);
      if (targetSel.dataset.sig !== optSig) {
        targetSel.dataset.sig = optSig;
        targetSel.innerHTML = '<option value="">全体队友</option>'
          + (missingTarget ? `<option value="${esc(missingTarget)}">@${esc(missingTarget)}（已离线或移出项目）</option>` : '')
          + names.map((n) => `<option value="${esc(n)}">@${esc(n)}</option>`).join('');
        if (missingTarget) {
          // Keep the explicit selected target visible and selected so it can never fall back to all.
          targetSel.value = missingTarget;
        } else if (matchedTarget) {
          targetSel.value = matchedTarget;
          if (matchedTarget !== savedTarget) swarmBroadcastTargets.set(projId, matchedTarget);
        } else {
          targetSel.value = '';
        }
      }
    }
    const bcListEl = pane.querySelector('#swarmBroadcastList');
    if (bcListEl) {
      const recentInbox = [...sw.inbox.recent]
        .map((item, index) => ({ item, index }))
        .sort((a, b) => {
          const byTs = (Number(b.item.ts) || 0) - (Number(a.item.ts) || 0);
          if (byTs) return byTs;
          const bySeq = (Number(b.item.seq) || 0) - (Number(a.item.seq) || 0);
          return bySeq || (a.index - b.index);
        })
        .slice(0, 15)
        .map(({ item }) => item);
      const bcSig = JSON.stringify([projId, recentInbox.map((m) => [m.seq, m.from, m.target, m.kind, m.text, m.ts])]);
      if (bcListEl.dataset.sig !== bcSig) {
        bcListEl.dataset.sig = bcSig;
        if (!recentInbox.length) {
          bcListEl.innerHTML = '<div class="team-empty">暂无广播记录</div>';
        } else {
          bcListEl.innerHTML = recentInbox.map((m) => `<div class="swarm-bc-row">
            <div class="swarm-bc-meta">
              <span class="swarm-kind-tag">[${esc(String(m.kind || 'note').toUpperCase())}]</span>
              <strong>@${esc(String(m.from || 'unknown'))}</strong>
              <span class="swarm-bc-arrow">→</span>
              <span class="swarm-bc-target">${m.target ? `@${esc(String(m.target))}` : '全体队友'}</span>
              <span class="swarm-ts">${esc(fmtSwarmTime(m.ts))}</span>
            </div>
            <div class="swarm-bc-text">${esc(String(m.text || ''))}</div>
          </div>`).join('');
        }
      }
    }

    // (d) Worktrees table + Timeline
    const wtEl = pane.querySelector('#swarmWorktrees');
    if (wtEl) {
      const wtSig = JSON.stringify([projId, sw.worktrees.map((w) => [w.member, w.sid, w.role, w.branch, w.worktree, w.status, w.activeTaskId, w.spawnedBy])]);
      if (wtEl.dataset.sig !== wtSig) {
        wtEl.dataset.sig = wtSig;
        if (!sw.worktrees.length) {
          wtEl.innerHTML = '<div class="team-empty">暂无隔离分支记录</div>';
        } else {
          const activeWt = sw.worktrees.filter((w) => String(w.status || '').toLowerCase() !== 'retired');
          const retiredWt = sw.worktrees.filter((w) => String(w.status || '').toLowerCase() === 'retired');
          const renderRows = (list) => list.map((w) => {
            const st = String(w.status || '').toLowerCase();
            const stLbl = SWARM_WORKTREE_STATUS[st] || w.status || '—';
            const stCls = st && /^[a-z_]+$/.test(st) ? `st-${st}` : '';
            return `<tr>
              <td><div class="swarm-wt-member"><strong>${esc(String(w.member || w.sid || '—'))}</strong>${w.spawnedBy ? `<span class="swarm-sub">${esc(String(w.spawnedBy))}</span>` : ''}</div></td>
              <td>${esc(String(w.role || 'Worker'))}</td>
              <td><code class="swarm-wt-branch" title="${esc(String(w.branch || ''))}">${esc(String(w.branch || '—'))}</code>${w.worktree ? `<span class="swarm-wt-path" title="${esc(String(w.worktree))}">${esc(String(w.worktree))}</span>` : ''}</td>
              <td>${esc(String(w.activeTaskId || '—'))}</td>
              <td><span class="swarm-badge ${stCls}">${esc(String(stLbl))}</span></td>
            </tr>`;
          }).join('');
          const renderTable = (list) => `<table class="swarm-table">
            <thead><tr><th>成员</th><th>角色</th><th>分支</th><th>当前任务</th><th>状态</th></tr></thead>
            <tbody>${renderRows(list)}</tbody></table>`;
          const activeHtml = activeWt.length ? renderTable(activeWt) : '<div class="team-empty">暂无活跃隔离分支记录</div>';
          const retiredHtml = retiredWt.length
            ? `<details class="swarm-retired-fold"><summary>历史已回收 Worktree (${retiredWt.length})</summary>${renderTable(retiredWt)}</details>`
            : '';
          wtEl.innerHTML = `${activeHtml}${retiredHtml}`;
        }
      }
    }
    const tlEl = pane.querySelector('#swarmTimeline');
    if (tlEl) {
      const events = [...sw.timeline]
        .map((ev, index) => ({ ev, index }))
        .sort((a, b) => {
          const byTs = (Number(b.ev.ts) || 0) - (Number(a.ev.ts) || 0);
          return byTs || (a.index - b.index);
        })
        .slice(0, 20)
        .map(({ ev }) => ev);
      const tlSig = JSON.stringify([projId, events.map((ev) => [ev.kind, ev.actor, ev.summary, ev.ts])]);
      if (tlEl.dataset.sig !== tlSig) {
        tlEl.dataset.sig = tlSig;
        if (!events.length) {
          tlEl.innerHTML = '<div class="team-empty">暂无 SWARM 事件</div>';
        } else {
          const kindCls = (kind) => {
            const k = String(kind || '');
            if (k.startsWith('evidence')) return 'k-evidence';
            if (k === 'broadcast') return 'k-broadcast';
            if (k.includes('stall')) return 'k-stall';
            if (k.includes('switch')) return 'k-switch';
            return 'k-other';
          };
          tlEl.innerHTML = events.map((ev) => `<div class="swarm-tl-row">
            <span class="swarm-tl-dot ${kindCls(ev.kind)}"></span>
            <div class="swarm-tl-main">
              <div class="swarm-tl-top">
                <span class="swarm-badge swarm-tl-kind">${esc(SWARM_EVENT_LABEL[ev.kind] || ev.kind || '事件')}</span>
                <span class="swarm-tl-actor">@${esc(String(ev.actor || 'system'))}</span>
                <span class="swarm-ts">${esc(fmtSwarmTime(ev.ts))}</span>
              </div>
              <div class="swarm-tl-sum">${esc(String(ev.summary || ''))}</div>
            </div>
          </div>`).join('');
        }
      }
    }
  }

  function renderProjectTeam(projId, project, activeSessions) {
    const card = $('projTeamCard');
    if (!card || !projId) return;
    const team = (state.teams || {})[projId] || {
      projectId: projId,
      configured: false,
      supervisorId: '',
      supervisorKey: '',
      supervisorName: '',
      autoDispatch: true,
      members: [],
      retiredMembers: [],
      tasks: [],
      graph: { nodes: [], edges: [] },
      feed: [],
      escalations: [],
    };
    const leadChip = $('projTeamLeadChip');
    const autoChip = $('projTeamAutoChip');
    const progBadge = $('projTeamProgressBadge');
    const toggleBtn = $('projTeamToggleAuto');
    const workerBtn = $('projTeamSpawnWorker');
    const councilBtn = $('projTeamOpenCouncil');
    const tabsEl = $('projTeamTabs');
    const bodyEl = $('projTeamBody');
    const tasksPane = $('projTeamTasksPane');
    const councilPane = $('projTeamCouncilPane');
    const ledgerPane = $('projTeamLedgerPane');
    const feedPane = $('projTeamFeedPane');
    const swarmPane = $('projTeamSwarmPane');

    const tasks = Array.isArray(team.tasks) ? team.tasks : [];
    const councils = Array.isArray(team.councils) ? team.councils : [];
    const ledger = Array.isArray(team.ledger) ? team.ledger : [];
    const feed = Array.isArray(team.feed) ? team.feed : [];
    const escs = Array.isArray(team.escalations) ? team.escalations : [];
    const graphNodes = Array.isArray(team.graph?.nodes) ? team.graph.nodes : [];
    const teamSwarmObj = team.swarm && typeof team.swarm === 'object' ? team.swarm : null;
    if (teamSwarmObj) {
      const cachedSwarm = swarmCache.get(projId);
      if (!cachedSwarm || cachedSwarm.teamSwarmRef !== teamSwarmObj) {
        setSwarmCache(projId, teamSwarmObj, { fromTeam: true });
      }
    }
    const swarmRawNow = swarmCache.get(projId)?.swarm || teamSwarmObj || null;
    const swarmNormNow = normalizeSwarm(swarmRawNow);
    const swarmStallsNow = swarmNormNow.modelSwitch.activeStalls;
    const isExpanded = Boolean(team.supervisorId || tasks.length || councils.length || ledger.length || escs.length || graphNodes.length || swarmRawNow || (activeSessions || []).length);

    card.classList.toggle('collapsed', !isExpanded);
    if (bodyEl) bodyEl.style.display = isExpanded ? '' : 'none';
    if (tabsEl) tabsEl.style.display = isExpanded ? 'inline-flex' : 'none';
    if (workerBtn) workerBtn.style.display = isExpanded ? '' : 'none';
    if (councilBtn) councilBtn.style.display = team.supervisorId ? '' : 'none';
    if (toggleBtn) toggleBtn.style.display = team.supervisorId ? '' : 'none';
    if (autoChip) autoChip.style.display = team.supervisorId ? '' : 'none';

    // One-click retire button for idle ephemeral workers in Project Hub team bar
    const liveByKey = new Map((activeSessions || []).map((s) => [s.key, s]));
    const idleEphemeral = (Array.isArray(team.members) ? team.members : []).filter((m) => {
      if (!m || m.isSupervisor) return false;
      if (!(m.ephemeral || m.spawnedBy === 'supervisor')) return false;
      const live = liveByKey.get(m.key);
      const st = live?.status || m.status || '';
      const rt = Number(live?.runningTasks ?? m.runningTasks ?? 0) || 0;
      return st === 'idle' && !m.activeTaskId && rt === 0;
    });
    let retireIdleBtn = $('projTeamRetireIdle');
    if (!retireIdleBtn && workerBtn?.parentElement) {
      retireIdleBtn = document.createElement('button');
      retireIdleBtn.id = 'projTeamRetireIdle';
      retireIdleBtn.type = 'button';
      retireIdleBtn.className = 'btn xs ghost';
      retireIdleBtn.style.display = 'none';
      workerBtn.insertAdjacentElement('afterend', retireIdleBtn);
    }
    if (retireIdleBtn) {
      if (idleEphemeral.length > 0) {
        retireIdleBtn.style.display = '';
        retireIdleBtn.textContent = `🧹 回收空闲 (${idleEphemeral.length})`;
        const names = idleEphemeral.map((m) => m.name).join('、');
        retireIdleBtn.title = `一键回收 ${idleEphemeral.length} 个空闲临时 Worker（${names}）；历史已保留可随时 resume，绝不触碰人类创建会话`;
        retireIdleBtn.onclick = async () => {
          if (!confirm(`确认回收 ${idleEphemeral.length} 个空闲临时 Worker（${names}）？\n历史已保留可随时 resume，绝不触碰人类创建会话。`)) return;
          retireIdleBtn.disabled = true;
          try {
            const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/retire-idle`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ includeTakeover: true }),
            });
            if (res.team) state.teams = { ...(state.teams || {}), [projId]: res.team };
            renderProjectHub();
          } catch (err) {
            alert(err.message);
          } finally {
            retireIdleBtn.disabled = false;
          }
        };
      } else {
        retireIdleBtn.style.display = 'none';
        retireIdleBtn.onclick = null;
      }
    }
    if (tasksPane) tasksPane.style.display = teamTab === 'tasks' ? '' : 'none';
    if (councilPane) councilPane.style.display = teamTab === 'council' ? '' : 'none';
    if (ledgerPane) ledgerPane.style.display = teamTab === 'ledger' ? '' : 'none';
    if (feedPane) feedPane.style.display = teamTab === 'feed' ? '' : 'none';
    if (swarmPane) swarmPane.style.display = teamTab === 'swarm' ? '' : 'none';
    tabsEl?.querySelectorAll('.team-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.ttab === teamTab);
      b.onclick = () => { teamTab = b.dataset.ttab; renderProjectHub(); };
    });
    const swarmStatEl = $('projTeamSwarmStat');
    if (swarmStatEl) {
      swarmStatEl.textContent = String((Number(swarmNormNow.evidence.total) || 0) + swarmStallsNow.length);
    }
    const swarmTabBtn = tabsEl?.querySelector('[data-ttab="swarm"]');
    if (swarmTabBtn) {
      swarmTabBtn.classList.toggle('has-alert', swarmStallsNow.length > 0);
      swarmTabBtn.title = swarmStallsNow.length > 0 ? `有 ${swarmStallsNow.length} 条卡死告警` : 'SWARM 协作面板';
    }

    if (leadChip) {
      if (team.supervisorName) {
        leadChip.textContent = `◆ ${team.supervisorName}`;
        leadChip.className = 'u-chip st-lead';
        leadChip.style.cursor = team.supervisorKey ? 'pointer' : '';
        leadChip.title = '点击进入主管会话';
        leadChip.onclick = team.supervisorKey ? () => selectSessionKey(team.supervisorKey) : null;
      } else {
        leadChip.textContent = '未指定主管';
        leadChip.className = 'u-chip';
        leadChip.style.cursor = '';
        leadChip.title = '点右侧启动主管，或在下方会话卡片点「设主管」';
        leadChip.onclick = null;
      }
    }
    if (autoChip) {
      autoChip.textContent = team.autoDispatch ? 'AUTO' : 'PAUSED';
      autoChip.className = `u-chip ${team.autoDispatch ? 'st-idle' : 'st-blocked'}`;
    }
    if (toggleBtn) {
      toggleBtn.textContent = team.autoDispatch ? 'PAUSE' : 'RESUME';
      toggleBtn.className = `btn xs ${team.autoDispatch ? 'ghost' : 'btn-lead'}`;
      toggleBtn.onclick = () => toggleProjectAutoDispatch(projId, !team.autoDispatch);
    }

    renderProjectAutorun(projId, project, team);

    // Populate inline Add Task selects (Assignee, DeliverTo, DependsOn)
    const workers = (activeSessions || []).filter((s) => s.kind !== 'shell' && !s.team?.isSupervisor && !s.team?.isReviewer);
    const allAgents = (activeSessions || []).filter((s) => s.kind !== 'shell' && !s.team?.isReviewer);
    const sel = $('projTeamTaskAssignee');
    if (sel) {
      const optSig = workers.map((w) => `${w.key}:${w.name}`).join('|');
      if (sel.dataset.sig !== optSig) {
        const prevVal = sel.value;
        sel.dataset.sig = optSig;
        sel.innerHTML = '<option value="">执行: 待认领</option>' + workers.map((w) => `<option value="${esc(w.key)}">执行: @${esc(w.name)}</option>`).join('');
        if ([...sel.options].some((o) => o.value === prevVal)) sel.value = prevVal;
      }
    }
    const dstSel = $('projTeamTaskDeliverTo');
    if (dstSel) {
      const optSig = `${team.supervisorName || ''}|${allAgents.map((w) => `${w.key}:${w.name}`).join('|')}`;
      if (dstSel.dataset.sig !== optSig) {
        const prevVal = dstSel.value;
        dstSel.dataset.sig = optSig;
        const leadOpt = team.supervisorName ? `交付: ◆ ${team.supervisorName}` : '交付: 默认主管';
        dstSel.innerHTML = `<option value="">${esc(leadOpt)}</option>`
          + allAgents.map((w) => `<option value="${esc(w.key)}">交付 → @${esc(w.name)}</option>`).join('')
          + '<option value="user">交付 → 人类验收</option>';
        if ([...dstSel.options].some((o) => o.value === prevVal)) dstSel.value = prevVal;
      }
    }
    const depSel = $('projTeamTaskDepends');
    if (depSel) {
      const openOrRecent = tasks.filter((t) => t.status !== 'cancelled').slice(-16);
      const depSig = openOrRecent.map((t) => `${t.id}:${t.status}`).join('|');
      if (depSel.dataset.sig !== depSig) {
        const prevVal = depSel.value;
        depSel.dataset.sig = depSig;
        depSel.innerHTML = '<option value="">前置: 无</option>'
          + [...openOrRecent].reverse().map((t) => `<option value="${esc(t.id)}">前置: ${esc(t.id)} (${esc(TASK_STATUS_LABEL[t.status] || t.status)})</option>`).join('');
        if ([...depSel.options].some((o) => o.value === prevVal)) depSel.value = prevVal;
      }
    }

    // Pending escalations (`ask-user`)
    const escWrap = $('projTeamEscalations');
    if (escWrap) {
      escWrap.style.display = escs.length ? 'flex' : 'none';
      const escSig = JSON.stringify([projId, team.supervisorKey || '', escs.map((e) => [e.id, e.question, e.from, e.taskId])]);
      if (escWrap.dataset.sig !== escSig) {
        escWrap.dataset.sig = escSig;
        escWrap.innerHTML = escs.map((e) => `<div class="team-esc-item">
          <div class="team-esc-body">
            <strong>[DECISION] ${esc(e.from)}${e.taskId ? ` · ${esc(e.taskId)}` : ''}</strong>
            <div>${esc(e.question)}</div>
          </div>
          <div class="team-esc-btns">
            ${team.supervisorKey ? `<button type="button" class="btn xs btn-lead" data-escjump="${esc(team.supervisorKey)}">回复主管</button>` : ''}
            <button type="button" class="btn xs ghost" data-escres="${esc(e.id)}">✓ 确认</button>
          </div>
        </div>`).join('');
        escWrap.querySelectorAll('[data-escjump]').forEach((b) => { b.onclick = () => selectSessionKey(b.dataset.escjump); });
        escWrap.querySelectorAll('[data-escres]').forEach((b) => {
          b.onclick = async () => {
            try {
              const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/escalations/${encodeURIComponent(b.dataset.escres)}/resolve`, { method: 'POST' });
              if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
            } catch (err) { alert(err.message); }
          };
        });
      }
    }

    // Dynamic Delivery Topology Node Graph
    if (isExpanded && teamTab === 'tasks') {
      renderProjectFlowGraph(projId, team);
    }

    // Task KPIs & Progress Bar
    const nonCancelled = tasks.filter((t) => t.status !== 'cancelled');
    const doneTasksAll = tasks.filter((t) => t.status === 'done' || t.status === 'cancelled');
    const openTasksAll = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    const nDone = tasks.filter((t) => t.status === 'done').length;
    const nProg = tasks.filter((t) => t.status === 'in_progress').length;
    const nRev = tasks.filter((t) => t.status === 'review').length;
    const nBlk = tasks.filter((t) => t.status === 'blocked').length;
    const nTodo = tasks.filter((t) => t.status === 'todo').length;
    const pct = nonCancelled.length ? Math.round((nDone / nonCancelled.length) * 100) : 0;

    if ($('projTeamTaskStat')) $('projTeamTaskStat').textContent = nonCancelled.length ? `${nDone}/${nonCancelled.length}` : '0';
    if (progBadge) {
      if (nonCancelled.length) {
        progBadge.style.display = '';
        progBadge.textContent = `${nDone}/${nonCancelled.length} · ${pct}%`;
      } else {
        progBadge.style.display = 'none';
      }
    }
    const barEl = $('projTeamProgressBar');
    if (barEl) {
      const tot = Math.max(1, nonCancelled.length);
      const segs = nonCancelled.length
        ? [
            nDone ? `<span class="tpb-seg done" style="width:${(nDone / tot) * 100}%"></span>` : '',
            (nProg + nRev) ? `<span class="tpb-seg active" style="width:${((nProg + nRev) / tot) * 100}%"></span>` : '',
            nBlk ? `<span class="tpb-seg blocked" style="width:${(nBlk / tot) * 100}%"></span>` : '',
            nTodo ? `<span class="tpb-seg todo" style="width:${(nTodo / tot) * 100}%"></span>` : '',
          ].join('')
        : '<span class="tpb-seg empty" style="width:100%"></span>';
      if (barEl.dataset.sig !== segs) { barEl.dataset.sig = segs; barEl.innerHTML = segs; }
    }
    const kpiEl = $('projTeamKpis');
    if (kpiEl) {
      const kpiHtml = [
        `<span class="tkpi st-active">进行中 <strong>${nProg + nRev}</strong></span>`,
        `<span class="tkpi st-todo">待办 <strong>${nTodo}</strong></span>`,
        nBlk ? `<span class="tkpi st-blocked">阻塞 <strong>${nBlk}</strong></span>` : '',
        `<span class="tkpi st-done">已完成 <strong>${nDone}</strong></span>`,
      ].filter(Boolean).join('');
      if (kpiEl.dataset.sig !== kpiHtml) { kpiEl.dataset.sig = kpiHtml; kpiEl.innerHTML = kpiHtml; }
    }

    // Optional selected-node filter pill
    const selNode = flowState.selectedNodeId
      ? (graphNodes.find((n) => n.id === flowState.selectedNodeId) || null)
      : null;
    const nfEl = $('projTeamNodeFilter');
    if (nfEl) {
      if (selNode) {
        nfEl.style.display = 'inline-flex';
        nfEl.innerHTML = `<span>已筛选节点: <strong>@${esc(selNode.name)}</strong></span><button type="button" class="tnf-clear" title="显示全部任务">×</button>`;
        nfEl.querySelector('.tnf-clear').onclick = () => { flowState.selectedNodeId = ''; renderProjectHub(); };
      } else {
        nfEl.style.display = 'none';
        nfEl.innerHTML = '';
      }
    }

    const matchesFilter = (t) => {
      if (!selNode) return true;
      const nm = String(selNode.name || '').toLowerCase();
      if (t.assigneeId === selNode.id || String(t.assigneeName || '').toLowerCase() === nm) return true;
      return (t.deliverTargets || []).some((d) => d.id === selNode.id || String(d.name || '').toLowerCase() === nm);
    };

    const openTasks = openTasksAll
      .filter(matchesFilter)
      .sort((a, b) => (TASK_STATUS_ORDER[a.status] ?? 9) - (TASK_STATUS_ORDER[b.status] ?? 9) || (b.updatedAt || 0) - (a.updatedAt || 0));
    const doneTasks = doneTasksAll
      .filter(matchesFilter)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    if ($('projTeamOpenCnt')) $('projTeamOpenCnt').textContent = String(openTasks.length);
    if ($('projTeamDoneCnt')) $('projTeamDoneCnt').textContent = String(doneTasks.length);

    const liveKeyByName = new Map((activeSessions || []).map((s) => [String(s.name || '').toLowerCase(), s.key]));
    const liveKeyById = new Map(graphNodes.filter((n) => n.key).map((n) => [n.id, n.key]));
    const stCls = (st) => (st === 'done' ? 'st-idle' : st === 'blocked' ? 'st-blocked' : st === 'in_progress' ? 'st-working' : st === 'review' ? 'st-background' : '');

    const renderTaskCardHtml = (t) => {
      const fromKey = liveKeyById.get(t.assigneeId) || liveKeyByName.get(String(t.assigneeName || '').toLowerCase()) || '';
      const fromLabel = t.assigneeName ? `@${t.assigneeName}` : '待认领';
      const fromChip = fromKey
        ? `<button type="button" class="team-route-who clickable" data-tjump="${esc(fromKey)}" title="进入 ${esc(t.assigneeName)} 会话">${esc(fromLabel)}</button>`
        : `<span class="team-route-who">${esc(fromLabel)}</span>`;
      const targets = Array.isArray(t.deliverTargets) ? t.deliverTargets : [];
      const routeHtml = targets.length
        ? `<span class="team-route">${fromChip}<span class="team-route-arr" aria-hidden="true">──▶</span>${targets.map((dst) => {
            const dKey = liveKeyById.get(dst.id) || liveKeyByName.get(String(dst.name || '').toLowerCase()) || '';
            const lbl = `${dst.isSupervisor ? '◆ ' : '@'}${dst.name}${dst.downstreamTaskId ? ` (${dst.downstreamTaskId})` : ''}`;
            return dKey
              ? `<button type="button" class="team-route-who dst clickable" data-tjump="${esc(dKey)}" title="交付接收方 · 点击进入会话">${esc(lbl)}</button>`
              : `<span class="team-route-who dst">${esc(lbl)}</span>`;
          }).join('<span class="team-route-sep">/</span>')}</span>`
        : `<span class="team-route">${fromChip}</span>`;

      const depsHtml = (t.depStates || []).length
        ? `<div class="team-task-deps">${t.depStates.map((d) => `<span class="team-dep-chip st-${esc(d.status)}" title="${esc(d.title || d.id)}">前置 ${esc(d.id)} · ${esc(TASK_STATUS_LABEL[d.status] || d.status)}</span>`).join('')}</div>`
        : '';
      const artHtml = (t.artifacts || []).length || t.evidence
        ? `<div class="team-task-deps">${(t.artifacts || []).map((a) => `<span class="team-dep-chip st-done" title="产出 Artifact: ${esc(a)}">📦 ${esc(a.split('/').pop() || a)}</span>`).join('')}${t.evidence ? `<span class="team-dep-chip st-in_progress" title="验证证据: ${esc(t.evidence)}">✓ ${esc(t.evidence.slice(0, 46))}</span>` : ''}</div>`
        : '';
      const gateChip = t.blockingCouncilId
        ? `<span class="u-chip st-council" title="受双 Leader 商议 ${esc(t.blockingCouncilId)} 硬门控锁定">🔒 ${esc(t.blockingCouncilId)}</span>`
        : (t.readyToDispatch ? '<span class="u-chip st-working" title="前置依赖已全部完成，可立即派发">🔓 READY</span>' : '');

      return `<div class="team-task-row st-${esc(t.status)}">
        <div class="team-task-main">
          <div class="team-task-top">
            <span class="team-task-id">${esc(t.id)}</span>
            <span class="u-chip ${stCls(t.status)}">${esc(TASK_STATUS_LABEL[t.status] || String(t.status || 'todo').toUpperCase())}</span>
            ${gateChip}
            ${routeHtml}
            ${t.rounds > 0 ? `<span class="team-task-rounds">R${t.rounds}</span>` : ''}
          </div>
          <div class="team-task-title">${esc(t.title)}</div>
          ${t.deliverable && t.deliverable !== t.title ? `<div class="team-task-deliv">交付物: ${esc(t.deliverable)}</div>` : ''}
          ${depsHtml}
          ${artHtml}
          ${t.summary ? `<div class="team-task-sum">${esc(t.summary.slice(0, 140))}</div>` : ''}
        </div>
        <div class="team-task-btns">
          ${t.status !== 'done' ? `<button type="button" class="btn xs ghost" data-tact="dispatch" data-tid="${esc(t.id)}" title="派发给 Worker 执行">派发</button>` : ''}
          ${t.status !== 'done' ? `<button type="button" class="btn xs ghost" data-tact="done" data-tid="${esc(t.id)}" title="标记已完成">✓</button>` : `<button type="button" class="btn xs ghost" data-tact="reopen" data-tid="${esc(t.id)}" title="重新打开">↻</button>`}
          <button type="button" class="btn xs ghost" data-tact="del" data-tid="${esc(t.id)}" title="删除任务">×</button>
        </div>
      </div>`;
    };

    const createBoardDispatchId = () => {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return `bd-${crypto.randomUUID()}`;
        }
      } catch {}
      return `bd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    };

    const fetchBoardJson = async (path, opts = {}) => {
      const nextOpts = { ...opts };
      const method = String(nextOpts.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        nextOpts.headers = { 'X-Fmux-Request': '1', ...(nextOpts.headers || {}) };
      }
      const res = await fetch(path, nextOpts);
      if (res.status === 401) {
        location.reload();
        const authErr = new Error('unauthorized');
        authErr.status = 401;
        throw authErr;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    };

    const findDispatchInTeam = (teamSnap, tid, dispatchId) => {
      if (!teamSnap || !dispatchId) return null;
      const delivered = Array.isArray(teamSnap.deliveredDispatchIds) && teamSnap.deliveredDispatchIds.includes(dispatchId);
      const taskHit = (Array.isArray(teamSnap.tasks) ? teamSnap.tasks : []).find((x) => (
        x && (x.dispatchId === dispatchId || x.pendingDispatchId === dispatchId)
      )) || null;
      if (taskHit) return { confirmed: true, task: taskHit, delivered };
      if (delivered) {
        const byId = (Array.isArray(teamSnap.tasks) ? teamSnap.tasks : []).find((x) => x && x.id === tid) || null;
        return { confirmed: true, task: byId, delivered: true };
      }
      return null;
    };

    const bindTaskListEvents = (container) => {
      container.querySelectorAll('[data-tjump]').forEach((btn) => {
        btn.onclick = (e) => { e.stopPropagation(); selectSessionKey(btn.dataset.tjump); };
      });
      container.querySelectorAll('[data-tact]').forEach((btn) => {
        btn.onclick = async () => {
          const tid = btn.dataset.tid;
          const act = btn.dataset.tact;
          const liveTeam = (state.teams || {})[projId] || team;
          const liveTasks = Array.isArray(liveTeam?.tasks) ? liveTeam.tasks : tasks;
          const liveWorkers = (Array.isArray(liveTeam?.members) ? liveTeam.members : [])
            .filter((m) => !m.isSupervisor && !m.isReviewer && !m.retired);
          const taskObj = liveTasks.find((x) => x && x.id === tid);
          try {
            if (act === 'done' || act === 'reopen') {
              const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/tasks/${encodeURIComponent(tid)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: act === 'done' ? 'done' : 'todo', resetRounds: act === 'reopen' }),
              });
              if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
            } else if (act === 'del') {
              const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/tasks/${encodeURIComponent(tid)}`, { method: 'DELETE' });
              if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
            } else if (act === 'dispatch') {
              const defName = taskObj?.assigneeName || liveWorkers[0]?.name || workers[0]?.name || '';
              const target = prompt(`派发任务 ${tid}「${taskObj?.title || ''}」给哪个 Worker？（输入会话名）`, defName);
              if (!target || !target.trim()) return;
              const origDesc = String(taskObj?.description || '').trim();
              const instr = prompt('补充执行要求（留空或保持不变则按最新任务描述派发）：', origDesc);
              if (instr === null) return;
              const trimmedInstr = instr.trim();
              const dispatchId = createBoardDispatchId();
              const payload = {
                workerRef: target.trim(),
                taskId: tid,
                dispatchId,
                force: false,
              };
              // Only send instruction when the user explicitly modified it to a non-empty value.
              if (trimmedInstr && trimmedInstr !== origDesc) {
                payload.instruction = trimmedInstr;
              }
              const assignUrl = `/api/projects/${encodeURIComponent(projId)}/team/assign`;
              const postAssign = (bodyObj) => fetchBoardJson(assignUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bodyObj),
              });
              let r;
              try {
                r = await postAssign(payload);
              } catch (gateErr) {
                const status = Number(gateErr?.status || 0);
                // Explicit business conflict (e.g. 409 paused auto-dispatch / human takeover / gate / shell)
                if (status === 409) {
                  if (!confirm(`${gateErr.message}\n\n确认强制覆盖门控/保护锁并立即派发吗？`)) return;
                  r = await postAssign({ ...payload, force: true });
                } else if (!status || status >= 500 || status === 408) {
                  // Unknown outcome (network / timeout / 5xx): query current team/dispatch state first.
                  let queriedTeam = null;
                  try {
                    const q = await fetchBoardJson(`/api/projects/${encodeURIComponent(projId)}/team`);
                    queriedTeam = q?.team || null;
                  } catch {}
                  if (queriedTeam) {
                    state.teams = { ...(state.teams || {}), [projId]: queriedTeam };
                    renderProjectHub();
                    const hit = findDispatchInTeam(queriedTeam, tid, dispatchId);
                    if (hit?.confirmed) {
                      alert(`派发请求 ${dispatchId} 已在服务端确认接收，无需重复派发。`);
                      return;
                    }
                  }
                  const retrySame = confirm(`派发结果未知（${gateErr.message}）。\n\n未检测到该派单号已在服务端落地。是否使用同一派单号（${dispatchId}）做幂等重试？（不会强制覆盖门控）`);
                  if (!retrySame) return;
                  r = await postAssign({ ...payload, force: false });
                } else {
                  throw gateErr;
                }
              }
              if (r?.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
            }
          } catch (err) { alert(err.message); }
        };
      });
    };

    const openWrap = $('projTeamTasks');
    if (openWrap) {
      const oSig = JSON.stringify([projId, selNode?.id || '', openTasks.map((t) => [t.id, t.status, t.title, t.description, t.assigneeName, t.rounds, t.summary, t.deliverable, t.deliverTargets, t.depStates, t.blockingCouncilId, t.readyToDispatch, t.artifacts, t.evidence])]);
      if (openWrap.dataset.sig !== oSig) {
        openWrap.dataset.sig = oSig;
        openWrap.innerHTML = openTasks.length
          ? openTasks.map(renderTaskCardHtml).join('')
          : `<div class="team-empty">${selNode ? `@${esc(selNode.name)} 暂无未完成任务` : '🎉 所有任务均已完成'}</div>`;
        bindTaskListEvents(openWrap);
      }
    }

    const doneWrap = $('projTeamTasksDone');
    if (doneWrap) {
      const dSig = JSON.stringify([projId, selNode?.id || '', doneTasks.map((t) => [t.id, t.status, t.title, t.description, t.assigneeName, t.summary, t.deliverTargets, t.artifacts, t.evidence])]);
      if (doneWrap.dataset.sig !== dSig) {
        doneWrap.dataset.sig = dSig;
        doneWrap.innerHTML = doneTasks.length
          ? doneTasks.map(renderTaskCardHtml).join('')
          : `<div class="team-empty">${selNode ? `@${esc(selNode.name)} 暂无已完成任务` : '暂无已完成交付'}</div>`;
        bindTaskListEvents(doneWrap);
      }
    }

    // ---- Dual-Leader Council Banner & Pane ----
    const liveKeyByMemberId = new Map();
    const liveKeySet = new Set();
    for (const s of activeSessions || []) {
      if (s.key) liveKeySet.add(s.key);
    }
    for (const m of team.members || []) {
      if (m.id && m.key && liveKeySet.has(m.key)) liveKeyByMemberId.set(m.id, m.key);
    }
    const resolveLiveRevKey = (c) => {
      if (c.reviewerId && liveKeyByMemberId.has(c.reviewerId)) return liveKeyByMemberId.get(c.reviewerId);
      if (c.reviewerKey && liveKeySet.has(c.reviewerKey)) return c.reviewerKey;
      return '';
    };
    const openCouncils = councils.filter((c) => c.status === 'open' || c.status === 'escalated');
    if ($('projTeamCouncilStat')) {
      $('projTeamCouncilStat').textContent = openCouncils.length ? `${openCouncils.length}/${councils.length}` : String(councils.length);
    }
    const cBanner = $('projTeamCouncilBanner');
    if (cBanner) {
      cBanner.style.display = openCouncils.length ? 'flex' : 'none';
      const cbSig = JSON.stringify([projId, openCouncils.map((c) => [c.id, c.phase, c.status, c.round, c.maxRounds, c.waitingOn, c.topic, c.reviewerModel])]);
      if (cBanner.dataset.sig !== cbSig) {
        cBanner.dataset.sig = cbSig;
        cBanner.innerHTML = openCouncils.map((c) => {
          const isEsc = c.status === 'escalated';
          const pTag = c.phase === 'accept' ? '验收 · ' : (c.phase === 'plan' ? '实现 · ' : '');
          const whoWait = isEsc ? '待人类拍板' : (c.waitingOn === 'lead' ? '等主 Leader 回应' : '等独立 Reviewer 审查');
          return `<div class="council-banner-row${isEsc ? ' is-esc' : ''}">
            <div class="cbr-main">
              <span class="u-chip ${isEsc ? 'st-blocked' : 'st-council'}">◎ ${esc(c.id)} · ${esc(pTag)}R${c.round}/${c.maxRounds}</span>
              <strong>${esc(c.topic)}</strong>
              <span class="cbr-meta">${esc(whoWait)} · ${esc(c.reviewerModel || '')}</span>
            </div>
            <div class="cbr-acts">
              <button type="button" class="btn xs ghost" data-cview="${esc(c.id)}">详情</button>
              <button type="button" class="btn xs cyan" data-cdec="approve" data-cid="${esc(c.id)}">✓ 批准</button>
              <button type="button" class="btn xs ghost" data-cdec="reject" data-cid="${esc(c.id)}">✕ 驳回</button>
            </div>
          </div>`;
        }).join('');
        cBanner.querySelectorAll('[data-cview]').forEach((b) => {
          b.onclick = () => { teamTab = 'council'; renderProjectHub(); };
        });
        cBanner.querySelectorAll('[data-cdec]').forEach((b) => {
          b.onclick = async () => {
            if (b.disabled) return;
            const note = prompt(b.dataset.cdec === 'approve' ? '可选批准批注（可留空直接放行）：' : '请输入驳回理由：', '');
            if (note === null) return;
            const rowBtns = [...(b.closest('.cbr-acts')?.querySelectorAll('[data-cdec]') || [b])];
            rowBtns.forEach((x) => { x.disabled = true; });
            try {
              const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/council/${encodeURIComponent(b.dataset.cid)}/decide`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ decision: b.dataset.cdec, note: note.trim() }),
              });
              if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
            } catch (err) {
              alert(err.message);
            } finally {
              rowBtns.forEach((x) => { x.disabled = false; });
            }
          };
        });
      }
    }

    const modelSel = $('projCouncilModelSel');
    if (modelSel) {
      const choices = team.reviewerModelChoices || [
        { id: 'codex:gpt-6.3-astra', label: 'Codex · gpt-6.3-astra · high (默认验收裁判)' },
        { id: 'gemini-4-carbon-high', label: 'Carbon · high' },
        { id: 'gemini-4-hydrogen-xhigh', label: 'Hydrogen · xhigh' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 · high' },
      ];
      const serverModel = team.reviewerModel || 'codex:gpt-6.3-astra';
      const mSig = JSON.stringify([projId, choices, serverModel]);
      if (modelSel.dataset.sig !== mSig) {
        modelSel.dataset.sig = mSig;
        modelSel.innerHTML = choices.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('');
        if (!choices.some((c) => c.id === serverModel) && serverModel) {
          modelSel.innerHTML += `<option value="${esc(serverModel)}">${esc(serverModel)}</option>`;
        }
        modelSel.value = serverModel;
      }
      modelSel.onchange = async () => {
        const prev = (state.teams || {})[projId]?.reviewerModel || 'codex:gpt-6.3-astra';
        try {
          const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/config`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reviewerModel: modelSel.value }),
          });
          if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; }
        } catch (err) {
          modelSel.value = prev;
          alert(err.message);
        }
      };
    }
    const roundsSel = $('projCouncilRoundsSel');
    if (roundsSel) {
      const curR = String(team.councilMaxRounds || 5);
      const baseVals = ['3', '5', '8'];
      const vals = baseVals.includes(curR) ? baseVals : [...baseVals, curR].sort((a, b) => Number(a) - Number(b));
      const rSig = vals.join(',');
      if (roundsSel.dataset.sig !== rSig) {
        roundsSel.dataset.sig = rSig;
        roundsSel.innerHTML = vals.map((v) => `<option value="${esc(v)}">上限 ${esc(v)} 轮</option>`).join('');
      }
      if (roundsSel.value !== curR) roundsSel.value = curR;
      roundsSel.onchange = async () => {
        const prev = String((state.teams || {})[projId]?.councilMaxRounds || 5);
        try {
          const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/config`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ councilMaxRounds: Number(roundsSel.value) }),
          });
          if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; }
        } catch (err) {
          roundsSel.value = prev;
          alert(err.message);
        }
      };
    }

    const modeSel = $('projCouncilModeSel');
    if (modeSel) {
      const curMode = team.autoCouncilMode || 'commit_pr';
      if (modeSel.value !== curMode && [...modeSel.options].some((o) => o.value === curMode)) {
        modeSel.value = curMode;
      }
      modeSel.onchange = async () => {
        const prev = (state.teams || {})[projId]?.autoCouncilMode || 'commit_pr';
        try {
          const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/config`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ autoCouncilMode: modeSel.value }),
          });
          if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; }
        } catch (err) {
          modeSel.value = prev;
          alert(err.message);
        }
      };
    }

    const councilWrap = $('projTeamCouncils');
    if (councilWrap) {
      const RESOLVED_COUNCIL_HISTORY_LIMIT = 15;
      const unresolvedCouncils = councils.filter((c) => c.status === 'open' || c.status === 'escalated');
      const resolvedCouncils = councils.filter((c) => c.status !== 'open' && c.status !== 'escalated');
      const visibleResolvedCouncils = resolvedCouncils.slice(0, RESOLVED_COUNCIL_HISTORY_LIMIT);
      const displayCouncils = [...unresolvedCouncils, ...visibleResolvedCouncils];
      const omittedResolvedCount = Math.max(0, resolvedCouncils.length - visibleResolvedCouncils.length);
      const cSig = JSON.stringify([projId, team.activeProposition?.id || '', team.activeProposition?.stage || '', omittedResolvedCount, displayCouncils.map((c) => [c.id, c.phase, c.status, c.round, c.maxRounds, c.waitingOn, c.topic, c.reviewerModel, resolveLiveRevKey(c), c.taskIds, c.gateProject, c.turns?.length || 0, c.turns?.at(-1)?.ts || 0, c.decisionNote])]);
      if (councilWrap.dataset.sig !== cSig) {
        councilWrap.dataset.sig = cSig;
        const propStageLbl = { planning: '方案制定中（待评审）', plan_council: '实现方案商议中', executing: '方案已审定 · 执行中', accept_council: '最终验收商议中', accepted: '已验收闭环', rejected: '方案已驳回' };
        const propBar = team.activeProposition
          ? `<div class="council-banner-row"><div class="cbr-main"><span class="u-chip st-council">命题 ${esc(team.activeProposition.id)}</span><strong>${esc(propStageLbl[team.activeProposition.stage] || team.activeProposition.stage)}</strong><span class="cbr-meta">${esc(String(team.activeProposition.prompt || '').slice(0, 90))}</span></div></div>`
          : '';
        if (!displayCouncils.length) {
          councilWrap.innerHTML = `${propBar}<div class="team-empty">暂无双 Leader 商议记录 · 在主管聊天框点「◎ COUNCIL」触发，或涉及 commit / PR 时自动触发</div>`;
        } else {
          const cStCls = (st) => (st === 'approved' ? 'st-working' : st === 'escalated' ? 'st-blocked' : st === 'rejected' ? 'st-error' : 'st-council');
          const cStLbl = { open: '商议中', approved: '已通过', escalated: '待人类拍板', rejected: '已驳回' };
          councilWrap.innerHTML = propBar + displayCouncils.map((c) => {
            const isOpen = c.status === 'open' || c.status === 'escalated';
            const liveRevKey = resolveLiveRevKey(c);
            const phaseChip = c.phase === 'accept' ? '<span class="u-chip st-council">验收评审</span>' : (c.phase === 'plan' ? '<span class="u-chip st-background">实现评审</span>' : '');
            const turnsHtml = (c.turns || []).map((t) => {
              const roleLbl = t.role === 'lead' ? `◆ ${t.actor || 'Lead'}` : t.role === 'reviewer' ? `◎ ${t.actor || 'Reviewer'}` : `★ ${t.actor || 'User'}`;
              const vTag = String(t.verdict || '').toUpperCase();
              const fullBody = String(t.content || '');
              const bodyHtml = fullBody.length > 500
                ? `<div class="cturn-body">${esc(fullBody.slice(0, 500))}…</div><details class="cturn-more"><summary>展开全文（共 ${fullBody.length} 字）▾</summary><div class="cturn-body-full">${esc(fullBody)}</div></details>`
                : `<div class="cturn-body">${esc(fullBody)}</div>`;
              return `<div class="cturn role-${esc(t.role)}">
                <div class="cturn-head">
                  <span><strong>${esc(roleLbl)}</strong> · R${t.round}</span>
                  <span class="cturn-v v-${esc(t.verdict || '')}">${esc(vTag)}</span>
                </div>
                ${bodyHtml}
              </div>`;
            }).join('');
            return `<div class="council-card st-${esc(c.status)}">
              <div class="council-head">
                <div class="council-head-l">
                  <span class="team-task-id">${esc(c.id)}</span>
                  ${phaseChip}
                  <span class="u-chip ${cStCls(c.status)}">${esc(cStLbl[c.status] || c.status)} · R${c.round}/${c.maxRounds}</span>
                  <span class="u-chip">${esc(c.reviewerModel || '')}</span>
                  ${c.taskIds?.length ? `<span class="u-chip">🔒 ${esc(c.taskIds.join(','))}</span>` : (c.gateProject ? '<span class="u-chip">🔒 全项目门控</span>' : '')}
                </div>
                <div class="council-head-r">
                  ${liveRevKey && isOpen ? `<button type="button" class="btn xs ghost" data-cjump="${esc(liveRevKey)}">Reviewer ↗</button>` : ''}
                  ${isOpen ? `<button type="button" class="btn xs cyan" data-cdec="approve" data-cid="${esc(c.id)}">✓ 批准执行</button>` : ''}
                  ${isOpen ? `<button type="button" class="btn xs ghost" data-cdec="reject" data-cid="${esc(c.id)}">✕ 驳回</button>` : ''}
                </div>
              </div>
              <div class="council-topic">${esc(c.topic)}</div>
              <div class="council-turns">${turnsHtml}</div>
            </div>`;
          }).join('') + (omittedResolvedCount > 0 ? `<div class="team-empty">已展示全部 ${unresolvedCouncils.length} 条未决议题及最近 ${visibleResolvedCouncils.length} 条已终结历史（其余 ${omittedResolvedCount} 条历史记录已折叠）</div>` : '');
          councilWrap.querySelectorAll('[data-cjump]').forEach((b) => { b.onclick = () => selectSessionKey(b.dataset.cjump); });
          councilWrap.querySelectorAll('[data-cdec]').forEach((b) => {
            b.onclick = async () => {
              if (b.disabled) return;
              const note = prompt(b.dataset.cdec === 'approve' ? '可选批准批注（可留空）：' : '请输入驳回理由：', '');
              if (note === null) return;
              const rowBtns = [...(b.closest('.council-head-r')?.querySelectorAll('[data-cdec]') || [b])];
              rowBtns.forEach((x) => { x.disabled = true; });
              try {
                const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/council/${encodeURIComponent(b.dataset.cid)}/decide`, {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ decision: b.dataset.cdec, note: note.trim() }),
                });
                if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
              } catch (err) {
                alert(err.message);
              } finally {
                rowBtns.forEach((x) => { x.disabled = false; });
              }
            };
          });
        }
      }
    }

    // ---- Project Ledger (Verified Facts / Decisions / Dead Ends) ----
    if ($('projTeamLedgerStat')) $('projTeamLedgerStat').textContent = String(ledger.length);
    const ledgerWrap = $('projTeamLedger');
    if (ledgerWrap) {
      const lSig = JSON.stringify([projId, ledger.map((it) => [it.id, it.kind, it.text, it.source])]);
      if (ledgerWrap.dataset.sig !== lSig) {
        ledgerWrap.dataset.sig = lSig;
        if (!ledger.length) {
          ledgerWrap.innerHTML = '<div class="team-empty">暂无结构化事实账本 · 记录已证实事实或已否决路线，供独立 Reviewer 与新 Worker 快速对齐</div>';
        } else {
          const kLbl = { fact: 'FACT 事实', decision: 'DECISION 决策', dead_end: 'DEAD END 避坑', unknown: 'UNKNOWN 待查' };
          ledgerWrap.innerHTML = ledger.map((it) => `<div class="ledger-row kind-${esc(it.kind)}">
            <span class="ledger-tag kind-${esc(it.kind)}">${esc(kLbl[it.kind] || it.kind)}</span>
            <div class="ledger-body">
              <div class="ledger-txt">${esc(it.text)}</div>
              ${it.source ? `<div class="ledger-src">来源: ${esc(it.source)}</div>` : ''}
            </div>
            <button type="button" class="btn xs ghost" data-ldel="${esc(it.id)}" title="删除">×</button>
          </div>`).join('');
          ledgerWrap.querySelectorAll('[data-ldel]').forEach((b) => {
            b.onclick = async () => {
              if (b.disabled) return;
              b.disabled = true;
              try {
                const r = await api(`/api/projects/${encodeURIComponent(projId)}/team/ledger/${encodeURIComponent(b.dataset.ldel)}`, { method: 'DELETE' });
                if (r.team) { state.teams = { ...(state.teams || {}), [projId]: r.team }; renderProjectHub(); }
              } catch (err) {
                alert(err.message);
                b.disabled = false;
              }
            };
          });
        }
      }
    }

    // Live Team Feed (PRTS tactical log tags, zero emoji)
    if ($('projTeamFeedStat')) $('projTeamFeedStat').textContent = String(feed.length);
    const feedWrap = $('projTeamFeed');
    if (feedWrap) {
      const fSig = JSON.stringify([projId, feed.slice(-20).map((ev) => [ev.id, ev.ts, ev.text])]);
      if (feedWrap.dataset.sig !== fSig) {
        feedWrap.dataset.sig = fSig;
        if (!feed.length) {
          feedWrap.innerHTML = '<div class="team-empty">暂无调度动态</div>';
        } else {
          const tag = { assign: 'ASSIGN', report: 'REPORT', turn_end: 'DONE', blocked: 'BLOCK', spawn: 'SPAWN', retire: 'RETIRE', revive: 'REVIVE', ask_user: 'ASK', takeover: 'MANUAL', handback: 'RELEASE', supervisor: 'LEAD', pause: 'MODE', board: 'BOARD', council: 'COUNCIL', unblock: 'UNBLOCK', peer: 'PEER', watchdog: 'WATCHDOG', ledger: 'LEDGER' };
          feedWrap.innerHTML = [...feed].reverse().slice(0, 30).map((ev) => {
            const tm = new Date(ev.ts).toTimeString().slice(0, 8);
            const who = ev.to ? `${ev.from} → ${ev.to}` : ev.from;
            return `<div class="team-feed-row${ev.sessionKey ? ' clickable' : ''}" data-fskey="${esc(ev.sessionKey || '')}">
              <div class="team-feed-meta">
                <span><span class="team-ev-tag">[${tag[ev.type] || 'INFO'}]</span> <strong>${esc(who)}</strong>${ev.taskId ? ` <span class="team-task-id">${esc(ev.taskId)}</span>` : ''}</span>
                <span class="team-feed-ts">${esc(tm)}</span>
              </div>
              <div class="team-feed-text">${esc(ev.text)}</div>
            </div>`;
          }).join('');
          feedWrap.querySelectorAll('.team-feed-row.clickable').forEach((row) => {
            row.onclick = () => { if (row.dataset.fskey) selectSessionKey(row.dataset.fskey); };
          });
        }
      }
    }

    // SWARM tab: Model Switch / Shared Evidence / Live Broadcast / Worktrees / Timeline
    if (teamTab === 'swarm') {
      const cachedSwarm = swarmCache.get(projId);
      if (!swarmRawNow && !swarmInflight.has(projId)) {
        const failedRecently = Boolean(cachedSwarm?.error) && Date.now() - (cachedSwarm?.fetchedAt || 0) < 15000;
        if (!failedRecently) fetchProjectSwarm(projId, { force: true });
      }
      renderProjectSwarm(projId, team, activeSessions, swarmRawNow);
    }
  }

  if ($('projTeamSpawnLead')) {
    $('projTeamSpawnLead').onclick = async () => {
      const projId = state.selectedProjectId;
      if (!projId) return;
      const goal = prompt('输入交给主管的初始目标（可留空，启动后直接对话）：', '');
      if (goal === null) return;
      const btn = $('projTeamSpawnLead');
      const lbl = btn.querySelector('span');
      btn.disabled = true;
      if (lbl) lbl.textContent = 'LAUNCHING…';
      try {
        const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/supervisor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spawn: true, agent: hubAgent || 'agy', prompt: goal.trim() }),
        });
        if (res.team) state.teams = { ...(state.teams || {}), [projId]: res.team };
        if (res.session?.key) {
          registerRecentlyCreated?.(res.session);
          selectSessionKey(res.session.key);
        }
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
        if (lbl) lbl.textContent = '+ SUPERVISOR';
      }
    };
  }
  if ($('projTeamSpawnWorker')) {
    $('projTeamSpawnWorker').onclick = async () => {
      const projId = state.selectedProjectId;
      if (!projId) return;
      const role = prompt('Worker 职责标签（如：数据清洗 / 评测，可留空）：', '');
      if (role === null) return;
      const task = prompt('可选初始任务（留空则待命）：', '');
      if (task === null) return;
      const git = hubCache.get(projId)?.gitInfo;
      const useWorktree = git?.isGit ? confirm('是否为该 Worker 创建独立 Git Worktree 分支？') : false;
      const btn = $('projTeamSpawnWorker');
      btn.disabled = true;
      btn.textContent = 'SPAWNING…';
      try {
        const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent: 'agy', role: role.trim(), prompt: task.trim(), useWorktree, spawnedBy: 'user' }),
        });
        if (res.team) state.teams = { ...(state.teams || {}), [projId]: res.team };
        if (res.session?.key) registerRecentlyCreated?.(res.session);
        renderProjectHub();
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '+ WORKER';
      }
    };
  }
  let councilOpenBusy = false;
  async function promptOpenCouncil() {
    if (councilOpenBusy) return;
    const projId = state.selectedProjectId;
    if (!projId) return;
    const topic = prompt('发起双 Leader 商议 — 输入议题标题（如：双目鱼眼蒸馏架构与训练计划）：', '');
    if (!topic || !topic.trim()) return;
    const brief = prompt('输入方案摘要 / 关键依据（供独立低上下文 Reviewer 审查）：', '');
    if (brief === null) return;
    const tasksRaw = prompt('可选：绑定门控任务 ID（逗号分隔如 T-06,T-08；留空则仅作项目议题）：', '');
    if (tasksRaw === null) return;
    const taskIds = tasksRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const teamNow = (state.teams || {})[projId];
    const model = $('projCouncilModelSel')?.value || teamNow?.reviewerModel || 'codex:gpt-6.3-astra';
    const b1 = $('projTeamOpenCouncil');
    const b2 = $('projCouncilNewBtn');
    councilOpenBusy = true;
    if (b1) b1.disabled = true;
    if (b2) { b2.disabled = true; b2.textContent = '启动 Reviewer…'; }
    try {
      const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/council`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: topic.trim(), brief: brief.trim(), taskIds, model }),
      });
      if (res.team) state.teams = { ...(state.teams || {}), [projId]: res.team };
      if (res.reviewer?.key) registerRecentlyCreated?.(res.reviewer);
      teamTab = 'council';
      renderProjectHub();
    } catch (err) {
      alert(err.message);
    } finally {
      councilOpenBusy = false;
      if (b1) b1.disabled = false;
      if (b2) { b2.disabled = false; b2.textContent = '+ 发起双 Leader 商议'; }
    }
  }
  if ($('projTeamOpenCouncil')) $('projTeamOpenCouncil').onclick = promptOpenCouncil;
  if ($('projCouncilNewBtn')) $('projCouncilNewBtn').onclick = promptOpenCouncil;

  if ($('projTeamLedgerForm')) {
    $('projTeamLedgerForm').onsubmit = async (e) => {
      e.preventDefault();
      const form = $('projTeamLedgerForm');
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn?.disabled) return;
      const projId = state.selectedProjectId;
      const textEl = $('projLedgerText');
      const srcEl = $('projLedgerSource');
      const kindEl = $('projLedgerKind');
      const text = textEl?.value.trim() || '';
      if (!projId || !text) return;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/ledger`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: kindEl?.value || 'fact', text, source: srcEl?.value.trim() || '' }),
        });
        if (textEl) textEl.value = '';
        if (srcEl) srcEl.value = '';
        if (res.team) { state.teams = { ...(state.teams || {}), [projId]: res.team }; renderProjectHub(); }
      } catch (err) {
        alert(err.message);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }

  if ($('projTeamAddTaskForm')) {
    $('projTeamAddTaskForm').onsubmit = async (e) => {
      e.preventDefault();
      const projId = state.selectedProjectId;
      const titleEl = $('projTeamTaskTitle');
      const assEl = $('projTeamTaskAssignee');
      const dstEl = $('projTeamTaskDeliverTo');
      const depEl = $('projTeamTaskDepends');
      const title = titleEl?.value.trim() || '';
      if (!projId || !title) return;
      try {
        const res = await api(`/api/projects/${encodeURIComponent(projId)}/team/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            assignee: assEl?.value || '',
            deliverTo: dstEl?.value || '',
            dependsOn: depEl?.value ? [depEl.value] : [],
          }),
        });
        if (titleEl) titleEl.value = '';
        if (depEl) depEl.value = '';
        if (res.team) {
          state.teams = { ...(state.teams || {}), [projId]: res.team };
          renderProjectHub();
        }
      } catch (err) {
        alert(err.message);
      }
    };
  }

  if ($('handoffBtn')) {
    $('handoffBtn').onclick = () => {
      const s = state.sessions.find((x) => x.key === state.selectedKey);
      if (s) openHandoffDialog(s);
    };
  }

  initSidebarResize();
  initComposerAutocomplete();

  function openProjectCouncil(projId) {
    if (!projId) return;
    openProjectHub(projId, { tab: 'council' });
  }

  return {
    renderRoster,
    openProjectHub,
    openProjectCouncil,
    closeProjectHub,
    renderProjectHub,
    openProjectDialog,
    openMoveProjectDialog,
    openHandoffDialog,
    syncSessionProjectControls,
  };
};
