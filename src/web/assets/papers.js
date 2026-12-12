// WebMUX 03 // PAPERS — Paper Reading Workbench (Folders + Notes + Comments + Sandboxed Reader)
(function initPaperReadingModule() {
  let ctx = null;
  const FOLDER_COLORS = {
    cyan: 'var(--cyan, #22d3ee)',
    violet: 'var(--violet, #8b5cf6)',
    green: 'var(--green, #10b981)',
    amber: 'var(--amber, #f59e0b)',
    rose: '#f43f5e',
    blue: '#3b82f6',
    slate: '#94a3b8',
  };

  const VALID_SORTS = new Set(['updated_desc', 'updated_asc', 'published_desc', 'published_asc']);
  const STORAGE_SORT_KEY = 'fmux.papers.sort';
  const STORAGE_FLAT_KEY = 'fmux.papers.flatTimeline';

  function readPref(key, fallback = '') {
    try {
      if (typeof localStorage !== 'undefined') {
        const v = localStorage.getItem(key);
        if (v !== null) return v;
      }
    } catch {}
    return fallback;
  }

  function writePref(key, val) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(val));
    } catch {}
  }

  const savedSort = readPref(STORAGE_SORT_KEY, 'updated_desc');

  const pState = {
    papers: [],
    folders: [],
    assignments: {},
    collapsedFolders: new Set(),
    papersDir: '',
    loading: false,
    filter: 'all', // all | rl101 | gif | notes
    sort: VALID_SORTS.has(savedSort) ? savedSort : 'updated_desc',
    flatTimeline: readPref(STORAGE_FLAT_KEY, '0') === '1',
    query: '',
    selectedId: '',
    detail: null,
    docTab: 'briefing', // briefing | rl101 | gallery | pdf
    railTab: 'toc', // toc | notes | comments
    sidebarCollapsed: false,
    railCollapsed: false,
    notesPreview: false,
    notesDirty: false,
    draftQuote: '',
    draftSection: '',
    pdfIdx: 0,
    readUpgradePaperId: '',
    jobs: [],
    jobsActiveCount: 0,
    jobsQueuedCount: 0,
    jobsMemPaused: false,
    jobsMemUsedPct: 0,
    jobsExpanded: false,
    jobsNotice: '',
    logJobId: '',
    logText: '',
    logTruncated: false,
  };

  const prevJobStatuses = new Map();
  let jobsPollTimer = null;
  let logPollTimer = null;
  let jobsNoticeTimer = null;

  function $(id) {
    return ctx?.$(id) || document.getElementById(id);
  }

  function esc(s) {
    if (ctx?.esc) return ctx.esc(s);
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtDateShort(ms) {
    const n = Number(ms || 0);
    if (!n) return '';
    const d = new Date(n);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  }

  function fmtBytes(n) {
    const v = Number(n || 0);
    if (!v) return '0B';
    if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)}MB`;
    if (v >= 1024) return `${Math.round(v / 1024)}KB`;
    return `${v}B`;
  }

  function resolvePaperAssetUrl(paperId, docSubdir, rawPath) {
    const s = String(rawPath || '').trim().replace(/\\/g, '/');
    if (!s || s.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.includes('\0')) return null;
    const baseParts = docSubdir ? String(docSubdir).split('/').filter(Boolean) : [];
    const relParts = s.split('/');
    const stack = [...baseParts];
    for (const seg of relParts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!stack.length) return null;
        stack.pop();
      } else {
        stack.push(seg);
      }
    }
    if (!stack.length) return null;
    return `/api/papers/${encodeURIComponent(paperId)}/asset?path=${encodeURIComponent(stack.join('/'))}`;
  }

  function comparePapers(a, b, sortMode = pState.sort) {
    const aDone = (a.hasBriefing || a.hasRl101) ? 1 : 0;
    const bDone = (b.hasBriefing || b.hasRl101) ? 1 : 0;
    if (aDone !== bDone) return bDone - aDone;
    if (sortMode === 'updated_asc') {
      return ((a.updatedAt || 0) - (b.updatedAt || 0)) || String(a.id || '').localeCompare(String(b.id || ''));
    }
    if (sortMode === 'published_desc') {
      const aPub = a.publishedAt || a.updatedAt || 0;
      const bPub = b.publishedAt || b.updatedAt || 0;
      return (bPub - aPub) || ((b.updatedAt || 0) - (a.updatedAt || 0)) || String(a.id || '').localeCompare(String(b.id || ''));
    }
    if (sortMode === 'published_asc') {
      const aPub = a.publishedAt || a.updatedAt || 0;
      const bPub = b.publishedAt || b.updatedAt || 0;
      return (aPub - bPub) || ((a.updatedAt || 0) - (b.updatedAt || 0)) || String(a.id || '').localeCompare(String(b.id || ''));
    }
    return ((b.updatedAt || 0) - (a.updatedAt || 0)) || String(a.id || '').localeCompare(String(b.id || ''));
  }

  function fmtCardDate(p) {
    const isPub = pState.sort === 'published_desc' || pState.sort === 'published_asc';
    if (isPub && p.publishedLabel) {
      return { text: p.publishedLabel, title: `发表时间 ${p.publishedLabel}` };
    }
    const shortStr = fmtDateShort(p.updatedAt);
    if (!shortStr) return { text: '', title: '' };
    return {
      text: shortStr.slice(0, 5),
      title: `最近更新 ${shortStr}`,
    };
  }

  function syncSortControls() {
    const sortEl = $('papersSort');
    if (sortEl && sortEl.value !== pState.sort) sortEl.value = pState.sort;
    const grpBtn = $('papersGroupToggle');
    if (grpBtn) {
      grpBtn.classList.toggle('active', pState.flatTimeline);
      if (typeof grpBtn.setAttribute === 'function') {
        grpBtn.setAttribute('aria-pressed', pState.flatTimeline ? 'true' : 'false');
      }
      grpBtn.title = pState.flatTimeline
        ? '当前：按时间全局平铺（点击切回文件夹分组）'
        : '当前：按文件夹分组（点击切换为时间线平铺）';
      const lbl = grpBtn.querySelector?.('.p-grp-label');
      if (lbl) lbl.textContent = pState.flatTimeline ? '时间线' : '分组';
    }
  }

  function filteredPapers() {
    const q = pState.query.trim().toLowerCase();
    return pState.papers.filter((p) => {
      if (pState.filter === 'rl101' && !p.hasRl101) return false;
      if (pState.filter === 'gif' && !(p.gifCount > 0)) return false;
      if (pState.filter === 'notes' && !(p.hasNotes || p.commentCount > 0 || p.highlightCount > 0)) return false;
      if (q && !`${p.id} ${p.title} ${p.takeaway} ${p.arxivId} ${p.sourceHost || ''} ${p.sourceUrl || ''} ${p.publishedLabel || ''}`.toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => comparePapers(a, b, pState.sort));
  }

  function fmtDuration(startMs, endMs) {
    const s = Number(startMs || 0);
    if (!s) return '';
    const e = Number(endMs || Date.now());
    const sec = Math.max(0, Math.floor((e - s) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    return `${m}m ${r}s`;
  }

  function jobStatusLabel(status) {
    if (status === 'running') return '精读中';
    if (status === 'queued') return '排队中';
    if (status === 'done') return '已完成';
    if (status === 'cancelled') return '已取消';
    return '失败';
  }

  function setJobsNotice(msg, ttlMs = 6000) {
    pState.jobsNotice = msg || '';
    if (jobsNoticeTimer) { clearTimeout(jobsNoticeTimer); jobsNoticeTimer = null; }
    renderJobsPanel();
    if (msg && ttlMs > 0) {
      jobsNoticeTimer = setTimeout(() => {
        jobsNoticeTimer = null;
        pState.jobsNotice = '';
        renderJobsPanel();
      }, ttlMs);
    }
  }

  function stopJobsPoll() {
    if (jobsPollTimer) { clearTimeout(jobsPollTimer); jobsPollTimer = null; }
  }

  function scheduleJobsPoll() {
    stopJobsPoll();
    if (pState.jobsActiveCount > 0 || pState.jobsQueuedCount > 0) {
      jobsPollTimer = setTimeout(() => {
        jobsPollTimer = null;
        loadJobs();
      }, 3000);
    }
  }

  function stopLogPoll() {
    if (logPollTimer) { clearTimeout(logPollTimer); logPollTimer = null; }
  }

  function renderJobLogDrawer() {
    const drawer = $('paperJobLogDrawer');
    if (!drawer) return;
    if (!pState.logJobId) {
      drawer.style.display = 'none';
      return;
    }
    const job = pState.jobs.find((j) => j.id === pState.logJobId);
    drawer.style.display = 'flex';
    const titleEl = $('paperJobLogTitle');
    const badgeEl = $('paperJobLogBadge');
    const preEl = $('paperJobLogPre');
    if (titleEl) titleEl.textContent = job ? `${job.title} (${job.agent.toUpperCase()} · ${job.mode})` : pState.logJobId;
    if (badgeEl) {
      const st = job?.status || 'running';
      badgeEl.className = `paper-job-badge st-${st}`;
      badgeEl.textContent = jobStatusLabel(st);
    }
    if (preEl) {
      const prefix = pState.logTruncated ? '…（仅展示最近日志尾部）\n' : '';
      preEl.textContent = pState.logText ? `${prefix}${pState.logText}` : '（暂无日志输出，等待子进程写入…）';
      preEl.scrollTop = preEl.scrollHeight;
    }
  }

  async function fetchJobLog(jobId) {
    if (!jobId || pState.logJobId !== jobId) return;
    try {
      const res = await ctx.api(`/api/papers/jobs/${encodeURIComponent(jobId)}/log`);
      if (pState.logJobId !== jobId) return;
      pState.logText = res.log || '';
      pState.logTruncated = Boolean(res.truncated);
      renderJobLogDrawer();
      const active = res.status === 'running' || res.status === 'queued';
      stopLogPoll();
      if (active) {
        logPollTimer = setTimeout(() => {
          logPollTimer = null;
          fetchJobLog(jobId);
        }, 2500);
      }
    } catch (err) {
      if (pState.logJobId !== jobId) return;
      pState.logText = `读取日志失败：${err.message}`;
      renderJobLogDrawer();
    }
  }

  function openJobLog(jobId) {
    if (!jobId) return;
    pState.logJobId = jobId;
    pState.logText = '正在加载日志…';
    pState.logTruncated = false;
    renderJobLogDrawer();
    fetchJobLog(jobId);
  }

  function closeJobLog() {
    pState.logJobId = '';
    stopLogPoll();
    renderJobLogDrawer();
  }

  async function cancelJob(jobId) {
    try {
      await ctx.api(`/api/papers/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'X-Fmux-Request': '1' },
      });
      await loadJobs();
    } catch (err) {
      alert(`取消任务失败：${err.message}`);
    }
  }

  async function retryJob(jobId) {
    try {
      await ctx.api(`/api/papers/jobs/${encodeURIComponent(jobId)}/retry`, {
        method: 'POST',
        headers: { 'X-Fmux-Request': '1' },
      });
      setJobsNotice('已重新加入后台精读队列');
      await loadJobs();
    } catch (err) {
      alert(`重试任务失败：${err.message}`);
    }
  }

  async function dismissJob(jobId) {
    try {
      await ctx.api(`/api/papers/jobs/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        headers: { 'X-Fmux-Request': '1' },
      });
      if (pState.logJobId === jobId) closeJobLog();
      await loadJobs();
    } catch (err) {
      alert(`清除记录失败：${err.message}`);
    }
  }

  function renderJobsPanel() {
    const panel = $('paperJobsPanel');
    const toggleBtn = $('paperJobsToggle');
    const summaryEl = $('paperJobsSummary');
    const caretEl = $('paperJobsCaret');
    const noticeEl = $('paperJobsNotice');
    const listEl = $('paperJobsList');
    if (!panel || !listEl) return;

    const jobs = pState.jobs || [];
    if (!jobs.length && !pState.jobsNotice) {
      panel.style.display = 'none';
      return;
    }
    panel.style.display = '';
    const runningCnt = pState.jobsActiveCount;
    const queuedCnt = pState.jobsQueuedCount;
    const failedCnt = jobs.filter((j) => j.status === 'failed').length;
    const hasActive = runningCnt > 0 || queuedCnt > 0;
    panel.classList.toggle('has-active', hasActive);
    panel.classList.toggle('has-failed', !hasActive && failedCnt > 0);

    if (summaryEl) {
      if (hasActive) {
        const parts = [];
        if (runningCnt > 0) parts.push(`${runningCnt} 精读中`);
        if (queuedCnt > 0) parts.push(`${queuedCnt} 排队`);
        if (pState.jobsMemPaused) parts.push('内存等待');
        summaryEl.textContent = `⚙ ${parts.join(' · ')}`;
      } else if (failedCnt > 0) {
        summaryEl.textContent = `⚠ 后台队列 · ${failedCnt} 失败`;
      } else {
        summaryEl.textContent = `✓ 后台精读记录 (${jobs.length})`;
      }
    }
    if (caretEl) caretEl.textContent = pState.jobsExpanded ? '▾' : '▸';
    if (toggleBtn && typeof toggleBtn.setAttribute === 'function') {
      toggleBtn.setAttribute('aria-expanded', pState.jobsExpanded ? 'true' : 'false');
    }
    if (noticeEl) {
      if (pState.jobsNotice) {
        noticeEl.style.display = '';
        noticeEl.textContent = pState.jobsNotice;
      } else {
        noticeEl.style.display = 'none';
      }
    }
    listEl.style.display = pState.jobsExpanded ? '' : 'none';
    if (!pState.jobsExpanded) return;

    listEl.innerHTML = jobs.slice(0, 12).map((j) => {
      const dur = j.startedAt ? fmtDuration(j.startedAt, j.finishedAt || Date.now()) : '';
      const active = j.status === 'running' || j.status === 'queued';
      const canOpen = j.status === 'done' && j.resultPaperId;
      const canRetry = j.status === 'failed' || j.status === 'cancelled';
      return `<div class="paper-job-item st-${esc(j.status)}" data-job-id="${esc(j.id)}">
        <div class="paper-job-top">
          <span class="paper-job-title" title="${esc(j.source || j.title)}">${esc(j.title)}</span>
          <span class="paper-job-badge st-${esc(j.status)}">${esc(jobStatusLabel(j.status))}</span>
        </div>
        <div class="paper-job-meta">
          <span>${esc(String(j.mode || 'briefing').toUpperCase())} · ${esc(String(j.agent || 'agy').toUpperCase())}${dur ? ` · ${esc(dur)}` : ''}</span>
          ${j.error ? `<span class="paper-job-err" title="${esc(j.error)}">${esc(j.error)}</span>` : ''}
        </div>
        <div class="paper-job-acts">
          ${canOpen ? `<button type="button" class="p-job-btn primary" data-job-open="${esc(j.resultPaperId)}">打开论文</button>` : ''}
          <button type="button" class="p-job-btn" data-job-log="${esc(j.id)}">日志</button>
          ${active ? `<button type="button" class="p-job-btn danger" data-job-cancel="${esc(j.id)}">取消</button>` : ''}
          ${canRetry ? `<button type="button" class="p-job-btn" data-job-retry="${esc(j.id)}">重试</button>` : ''}
          ${!active ? `<button type="button" class="p-job-btn" data-job-dismiss="${esc(j.id)}">清除</button>` : ''}
        </div>
      </div>`;
    }).join('');

    listEl.querySelectorAll('[data-job-open]').forEach((b) => {
      b.onclick = () => selectPaper(b.dataset.jobOpen);
    });
    listEl.querySelectorAll('[data-job-log]').forEach((b) => {
      b.onclick = () => openJobLog(b.dataset.jobLog);
    });
    listEl.querySelectorAll('[data-job-cancel]').forEach((b) => {
      b.onclick = () => cancelJob(b.dataset.jobCancel);
    });
    listEl.querySelectorAll('[data-job-retry]').forEach((b) => {
      b.onclick = () => retryJob(b.dataset.jobRetry);
    });
    listEl.querySelectorAll('[data-job-dismiss]').forEach((b) => {
      b.onclick = () => dismissJob(b.dataset.jobDismiss);
    });
  }

  function applyJobsSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    const list = Array.isArray(snap.jobs) ? snap.jobs : [];
    let anyNewlyDone = false;
    for (const j of list) {
      const prev = prevJobStatuses.get(j.id);
      if (prev && prev !== 'done' && j.status === 'done') {
        anyNewlyDone = true;
      }
      prevJobStatuses.set(j.id, j.status);
    }
    pState.jobs = list;
    pState.jobsActiveCount = Number(snap.activeCount || 0);
    pState.jobsQueuedCount = Number(snap.queuedCount || 0);
    pState.jobsMemPaused = Boolean(snap.memPaused);
    pState.jobsMemUsedPct = Number(snap.memUsedPct || 0);
    renderJobsPanel();
    if (pState.logJobId) renderJobLogDrawer();
    scheduleJobsPoll();
    if (anyNewlyDone) {
      loadList({ keepSelection: true });
    }
  }

  async function loadJobs() {
    try {
      const res = await ctx.api('/api/papers/jobs');
      applyJobsSnapshot(res);
    } catch {}
  }

  function updateNavCount() {
    const badge = $('navPaperCnt');
    if (!badge) return;
    const n = pState.papers.length;
    badge.textContent = String(n);
    badge.style.display = n > 0 ? '' : 'none';
  }

  function renderPaperCardHtml(p) {
    const active = p.id === pState.selectedId ? ' active' : '';
    const badges = [
      (!p.hasBriefing && !p.hasRl101) ? '<span class="p-dot-tag brief">PDF</span>' : '',
      p.hasRl101 ? '<span class="p-dot-tag rl101">RL101</span>' : '',
      p.gifCount > 0 ? `<span class="p-dot-tag gif">GIF</span>` : '',
      p.highlightCount > 0 ? `<span class="p-dot-tag hl">✦ ${p.highlightCount}</span>` : '',
      (p.hasNotes || p.commentCount > 0) ? `<span class="p-dot-tag notes">📝${p.commentCount ? ` ${p.commentCount}` : ''}</span>` : '',
    ].filter(Boolean).join('');
    const cardDate = fmtCardDate(p);
    return `<div class="paper-card-wrap${active}">
      <button type="button" class="paper-card${active}" data-paper-id="${esc(p.id)}" title="${esc(p.takeaway || p.title || p.id)}">
        <div class="paper-card-title">${esc(p.title || p.id)}</div>
        <div class="paper-card-meta-row">
          <span class="paper-card-id">${esc(p.arxivId || p.sourceHost || p.id)}</span>
          <span class="paper-card-right">
            ${cardDate.text ? `<span class="paper-card-date" title="${esc(cardDate.title)}">${esc(cardDate.text)}</span>` : ''}
            ${badges ? `<span class="paper-card-tags">${badges}</span>` : ''}
          </span>
        </div>
      </button>
      <button type="button" class="paper-card-del" data-paper-del="${esc(p.id)}" title="移除此论文（移入 .trash 可恢复）" aria-label="移除论文">✕</button>
    </div>`;
  }

  function renderList() {
    const listEl = $('papersList');
    const cntEl = $('papersCountBadge');
    if (!listEl) return;
    syncSortControls();
    const items = filteredPapers();
    if (cntEl) cntEl.textContent = `${items.length}/${pState.papers.length}`;
    if (!items.length) {
      listEl.innerHTML = pState.loading
        ? '<div class="papers-empty">正在扫描论文库…</div>'
        : '<div class="papers-empty">暂未找到匹配的论文。<br/>点击右上角 <strong>+ 精读</strong> 即可输入任意论文网页、arXiv 链接或上传 PDF 开始精读。</div>';
      return;
    }

    const qActive = Boolean(pState.query.trim());
    const hasFolders = Array.isArray(pState.folders) && pState.folders.length > 0;
    if (!hasFolders || pState.flatTimeline || qActive) {
      listEl.innerHTML = items.map(renderPaperCardHtml).join('');
    } else {
      const byFolder = new Map();
      for (const f of pState.folders) byFolder.set(f.id, []);
      const ungrouped = [];
      for (const p of items) {
        const fid = p.folderId || pState.assignments?.[p.id] || '';
        if (fid && byFolder.has(fid)) byFolder.get(fid).push(p);
        else ungrouped.push(p);
      }

      const chunks = [];
      for (const f of pState.folders) {
        const fp = byFolder.get(f.id) || [];
        if (qActive && !fp.length) continue;
        const collapsed = !qActive && pState.collapsedFolders.has(f.id);
        const dotColor = FOLDER_COLORS[f.color] || FOLDER_COLORS.cyan;
        chunks.push(`<div class="paper-folder-group${collapsed ? ' collapsed' : ''}" data-fid="${esc(f.id)}">
          <div class="paper-folder-head">
            <button type="button" class="paper-folder-toggle" data-ftoggle="${esc(f.id)}">
              <span class="pf-caret">${collapsed ? '▸' : '▾'}</span>
              <span class="pf-dot" style="background:${dotColor}"></span>
              <span class="pf-name">${esc(f.name)}</span>
              <span class="pf-cnt">${fp.length}</span>
            </button>
            <div class="pf-acts">
              <button type="button" class="pf-act-btn" data-frename="${esc(f.id)}" title="重命名文件夹">✎</button>
              <button type="button" class="pf-act-btn" data-fdel="${esc(f.id)}" title="删除文件夹（论文保留并移至未分类）">✕</button>
            </div>
          </div>
          <div class="paper-folder-items" style="${collapsed ? 'display:none' : ''}">
            ${fp.length ? fp.map(renderPaperCardHtml).join('') : '<div class="paper-folder-empty">空文件夹 · 可在论文顶栏移入</div>'}
          </div>
        </div>`);
      }
      if (ungrouped.length) {
        const collapsed = !qActive && pState.collapsedFolders.has('__ungrouped__');
        chunks.push(`<div class="paper-folder-group${collapsed ? ' collapsed' : ''}" data-fid="__ungrouped__">
          <div class="paper-folder-head">
            <button type="button" class="paper-folder-toggle" data-ftoggle="__ungrouped__">
              <span class="pf-caret">${collapsed ? '▸' : '▾'}</span>
              <span class="pf-dot" style="background:var(--muted)"></span>
              <span class="pf-name">未分类</span>
              <span class="pf-cnt">${ungrouped.length}</span>
            </button>
          </div>
          <div class="paper-folder-items" style="${collapsed ? 'display:none' : ''}">
            ${ungrouped.map(renderPaperCardHtml).join('')}
          </div>
        </div>`);
      }
      listEl.innerHTML = chunks.join('');
    }

    listEl.querySelectorAll('.paper-card').forEach((btn) => {
      btn.onclick = () => selectPaper(btn.dataset.paperId);
    });
    listEl.querySelectorAll('[data-paper-del]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        confirmAndRemovePaper(btn.dataset.paperDel);
      };
    });
    listEl.querySelectorAll('[data-ftoggle]').forEach((btn) => {
      btn.onclick = () => {
        const fid = btn.dataset.ftoggle;
        if (pState.collapsedFolders.has(fid)) pState.collapsedFolders.delete(fid);
        else pState.collapsedFolders.add(fid);
        renderList();
      };
    });
    listEl.querySelectorAll('[data-frename]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const fid = btn.dataset.frename;
        const cur = pState.folders.find((x) => x.id === fid);
        const nextName = window.prompt('重命名文件夹：', cur?.name || '');
        if (!nextName || !nextName.trim()) return;
        try {
          const res = await ctx.api(`/api/papers/folders/${encodeURIComponent(fid)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: nextName.trim() }),
          });
          pState.folders = res.folders || pState.folders;
          renderList();
          renderDetail();
        } catch (err) { alert(err.message); }
      };
    });
    listEl.querySelectorAll('[data-fdel]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const fid = btn.dataset.fdel;
        const cur = pState.folders.find((x) => x.id === fid);
        if (!window.confirm(`删除文件夹「${cur?.name || fid}」？\n（文件夹内的论文不会被删除，将回到“未分类”。）`)) return;
        try {
          const res = await ctx.api(`/api/papers/folders/${encodeURIComponent(fid)}`, { method: 'DELETE' });
          pState.folders = res.folders || [];
          pState.assignments = res.assignments || {};
          for (const p of pState.papers) {
            if (p.folderId === fid) p.folderId = '';
          }
          if (pState.detail?.meta?.folderId === fid) pState.detail.meta.folderId = '';
          renderList();
          renderDetail();
        } catch (err) { alert(err.message); }
      };
    });
  }

  function extractCleanHeadingText(h) {
    if (!h) return '';
    if (typeof h.cloneNode === 'function') {
      const clone = h.cloneNode(true);
      if (typeof clone.querySelectorAll === 'function') {
        clone.querySelectorAll('.katex-mathml, annotation').forEach((n) => n.remove());
      }
      return String(clone.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return String(h.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function scrollToPaperTarget(body, target, { behavior = 'smooth' } = {}) {
    if (!body || !target || typeof body.getBoundingClientRect !== 'function' || typeof target.getBoundingClientRect !== 'function') return;
    const align = (beh) => {
      const bRect = body.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const nextTop = Math.max(0, body.scrollTop + (tRect.top - bRect.top) - 24);
      if (typeof body.scrollTo === 'function') body.scrollTo({ top: nextTop, behavior: beh });
      else body.scrollTop = nextTop;
    };
    align(behavior);
    // If any image above the target is still loading, re-align cleanly once it finishes decoding
    const pendingImgs = typeof body.querySelectorAll === 'function'
      ? [...body.querySelectorAll('img')].filter((im) => !im.complete)
      : [];
    if (pendingImgs.length) {
      let remaining = pendingImgs.length;
      const onImgSettled = () => {
        remaining -= 1;
        if (remaining <= 0) align('auto');
      };
      for (const im of pendingImgs) {
        im.addEventListener('load', onImgSettled, { once: true });
        im.addEventListener('error', onImgSettled, { once: true });
      }
    }
  }

  function buildToc(bodyEl) {
    const tocEl = $('paperToc');
    if (!tocEl || !bodyEl) return;
    const headings = [...bodyEl.querySelectorAll('h2, h3')];
    if (!headings.length) {
      tocEl.innerHTML = '<div class="papers-empty">当前视图无章节大纲</div>';
      return;
    }
    const links = headings.map((h, idx) => {
      const hid = `paper-sec-${idx}`;
      h.id = hid;
      const lvl = h.tagName === 'H3' ? ' lvl-3' : '';
      return `<button type="button" class="paper-toc-item${lvl}" data-sec="${hid}">${esc(extractCleanHeadingText(h))}</button>`;
    }).join('');
    tocEl.innerHTML = `<div class="paper-toc-list">${links}</div>`;
    tocEl.querySelectorAll('.paper-toc-item').forEach((b) => {
      b.onclick = () => {
        const body = $('paperReaderBody');
        const target = document.getElementById(b.dataset.sec);
        if (!body || !target) return;
        tocEl.querySelectorAll('.paper-toc-item').forEach((x) => x.classList.toggle('active', x === b));
        scrollToPaperTarget(body, target, { behavior: 'smooth' });
      };
    });
  }

  function syncScrollSpy() {
    const body = $('paperReaderBody');
    if (!body) return;
    const fill = $('paperProgressFill');
    if (fill) {
      const maxScroll = Math.max(1, (body.scrollHeight || 0) - (body.clientHeight || 0));
      const pct = Math.min(100, Math.max(0, ((body.scrollTop || 0) / maxScroll) * 100));
      fill.style.width = `${pct.toFixed(1)}%`;
    }
    const tocEl = $('paperToc');
    if (!tocEl || pState.railTab !== 'toc') return;
    if (typeof body.getBoundingClientRect !== 'function') return;
    const headings = [...body.querySelectorAll('h2[id], h3[id]')];
    if (!headings.length) return;
    const bTop = body.getBoundingClientRect().top;
    let activeId = headings[0].id;
    for (const h of headings) {
      if (typeof h.getBoundingClientRect === 'function' && h.getBoundingClientRect().top - bTop <= 48) activeId = h.id;
      else break;
    }
    tocEl.querySelectorAll('.paper-toc-item').forEach((item) => {
      item.classList.toggle('active', item.dataset.sec === activeId);
    });
  }

  function syncLayoutCollapse() {
    const view = $('viewPapers');
    if (view) view.classList.toggle('sidebar-collapsed', pState.sidebarCollapsed);
    const rail = $('paperSideRail');
    if (rail && pState.detail) {
      rail.style.display = pState.railCollapsed ? 'none' : 'flex';
      rail.classList.toggle('wide', pState.railTab !== 'toc');
    }
    const sbBtn = $('papersSidebarToggle');
    if (sbBtn) sbBtn.classList.toggle('active', !pState.sidebarCollapsed);
    const rlBtn = $('papersRailToggle');
    if (rlBtn) rlBtn.classList.toggle('active', !pState.railCollapsed);
  }

  async function confirmAndRemovePaper(paperId) {
    if (!paperId) return;
    const item = pState.papers.find((p) => p.id === paperId) || (pState.detail?.meta?.id === paperId ? pState.detail.meta : null);
    const label = item?.title || paperId;
    if (!window.confirm(`确定从论文库移除「${label}」吗？\n（将移至本地 .trash/ 目录，不再显示于 03 // PAPERS，如需找回可从磁盘恢复。）`)) {
      return;
    }
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(paperId)}`, { method: 'DELETE' });
      pState.papers = pState.papers.filter((p) => p.id !== paperId);
      if (res.assignments) pState.assignments = res.assignments;
      else delete pState.assignments[paperId];
      if (pState.selectedId === paperId) {
        pState.selectedId = '';
        pState.detail = null;
      }
      updateNavCount();
      renderList();
      if (!pState.selectedId && pState.papers.length) {
        const next = pState.papers.find((p) => p.hasBriefing || p.hasRl101) || pState.papers[0];
        await selectPaper(next.id);
      } else if (!pState.papers.length) {
        renderDetail();
      }
    } catch (err) {
      alert(`移除论文失败：${err.message}`);
    }
  }

  function switchRailTab(tab, { preserveCollapse = false } = {}) {
    pState.railTab = tab;
    if (!preserveCollapse) pState.railCollapsed = false;
    const rail = $('paperSideRail');
    if (!rail) return;
    rail.style.display = pState.railCollapsed ? 'none' : 'flex';
    rail.classList.toggle('wide', tab !== 'toc');
    rail.querySelectorAll('[data-prail]').forEach((b) => b.classList.toggle('active', b.dataset.prail === tab));
    if ($('paperToc')) $('paperToc').style.display = tab === 'toc' ? '' : 'none';
    if ($('paperNotesPane')) $('paperNotesPane').style.display = tab === 'notes' ? 'flex' : 'none';
    if ($('paperHighlightsPane')) $('paperHighlightsPane').style.display = tab === 'highlights' ? 'flex' : 'none';
    if ($('paperCommentsPane')) $('paperCommentsPane').style.display = tab === 'comments' ? 'flex' : 'none';
    if (tab === 'notes') renderNotesPane();
    if (tab === 'highlights') renderHighlightsPane();
    if (tab === 'comments') renderCommentsPane();
    syncLayoutCollapse();
  }

  function renderNotesPane() {
    const d = pState.detail;
    const input = $('paperNotesInput');
    const prev = $('paperNotesPreview');
    const modeBtn = $('paperNotesModeBtn');
    const delBtn = $('paperNotesDeleteBtn');
    const statusEl = $('paperNotesStatus');
    const dotEl = $('paperNotesDot');
    if (!d || !input || !prev) return;
    const content = d.notes?.content || '';
    if (!pState.notesDirty && input.value !== content) {
      input.value = content;
    }
    const hasSavedNote = Boolean(d.notes?.exists || content.trim());
    if (dotEl) dotEl.style.display = content.trim() ? '' : 'none';
    if (delBtn) delBtn.style.display = hasSavedNote ? '' : 'none';
    if (statusEl) {
      statusEl.textContent = pState.notesDirty
        ? 'NOTES.md · 未保存'
        : (d.notes?.updatedAt ? `已保存 ${fmtDateShort(d.notes.updatedAt)}` : 'NOTES.md');
    }
    if (modeBtn) modeBtn.textContent = pState.notesPreview ? '编辑' : '预览';
    if (pState.notesPreview) {
      input.style.display = 'none';
      prev.style.display = '';
      prev.innerHTML = content.trim()
        ? (window.FMUX_MD?.renderMarkdown ? window.FMUX_MD.renderMarkdown(content, 0, {}) : `<pre>${esc(content)}</pre>`)
        : '<div class="papers-empty">还没有笔记，点「编辑」开始记录。</div>';
    } else {
      input.style.display = '';
      prev.style.display = 'none';
    }
  }

  async function deleteCurrentNotes() {
    const d = pState.detail;
    const input = $('paperNotesInput');
    if (!d?.meta?.id) return;
    if (!window.confirm('确定删除这篇论文的个人笔记（NOTES.md）吗？')) return;
    const btn = $('paperNotesDeleteBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/notes`, { method: 'DELETE' });
      d.notes = res.notes || { exists: false, content: '', updatedAt: 0 };
      pState.notesDirty = false;
      pState.notesPreview = false;
      if (input) input.value = '';
      const item = pState.papers.find((x) => x.id === d.meta.id);
      if (item) item.hasNotes = false;
      renderNotesPane();
      renderList();
    } catch (err) {
      alert(`删除笔记失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function syncPaperHighlightCounts(paperId, highlights) {
    const item = pState.papers.find((x) => x.id === paperId);
    if (item) item.highlightCount = highlights.length;
    if (pState.detail?.meta?.id === paperId) {
      pState.detail.meta.highlightCount = highlights.length;
    }
  }

  function collectArticleTextNodes(articleEl) {
    if (!articleEl || typeof document.createTreeWalker !== 'function') return { fullText: '', segments: [] };
    const segments = [];
    let fullText = '';
    const skipTags = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'NOSCRIPT', 'SVG']);
    const walker = document.createTreeWalker(articleEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        let p = node.parentElement;
        while (p && p !== articleEl) {
          if (skipTags.has(p.tagName) || p.classList?.contains('katex-mathml') || p.classList?.contains('katex')) {
            return NodeFilter.FILTER_REJECT;
          }
          p = p.parentElement;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const start = fullText.length;
      fullText += node.nodeValue;
      segments.push({ node, start, end: fullText.length });
    }
    return { fullText, segments };
  }

  function unwrapArticleHighlights(articleEl) {
    if (!articleEl || typeof articleEl.querySelectorAll !== 'function') return;
    const marks = [...articleEl.querySelectorAll('mark.paper-hl')];
    if (!marks.length) return;
    for (const m of marks) {
      const parent = m.parentNode;
      if (!parent) continue;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
    }
    if (typeof articleEl.normalize === 'function') articleEl.normalize();
  }

  function findHighlightSpan(fullText, hl) {
    const needle = String(hl.text || '');
    if (!needle) return null;
    const pre = String(hl.prefix || '');
    const suf = String(hl.suffix || '');
    if (pre && suf) {
      const idx = fullText.indexOf(pre + needle + suf);
      if (idx >= 0) return { start: idx + pre.length, end: idx + pre.length + needle.length };
    }
    if (pre) {
      const idx = fullText.indexOf(pre + needle);
      if (idx >= 0) return { start: idx + pre.length, end: idx + pre.length + needle.length };
    }
    if (suf) {
      const idx = fullText.indexOf(needle + suf);
      if (idx >= 0) return { start: idx, end: idx + needle.length };
    }
    const idx = fullText.indexOf(needle);
    if (idx >= 0) return { start: idx, end: idx + needle.length };
    // Flexible whitespace fallback when selection crossed block/inline spacing
    const compactNeedle = needle.replace(/\s+/g, ' ').trim();
    if (compactNeedle.length >= 4) {
      const escaped = compactNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
      const m = new RegExp(escaped).exec(fullText);
      if (m) return { start: m.index, end: m.index + m[0].length };
    }
    return null;
  }

  function applyHighlightsToArticle() {
    const bodyEl = $('paperReaderBody');
    const articleEl = bodyEl?.querySelector?.('.paper-article');
    if (!articleEl || !pState.detail) return;
    unwrapArticleHighlights(articleEl);
    const list = (pState.detail.highlights || []).filter((h) => (h.doc || 'briefing') === pState.docTab);
    if (!list.length) return;

    const { fullText, segments } = collectArticleTextNodes(articleEl);
    if (!fullText || !segments.length) return;

    const planned = [];
    for (const hl of list) {
      const span = findHighlightSpan(fullText, hl);
      if (!span || span.end <= span.start) continue;
      // Avoid overlapping marks on already-highlighted ranges
      if (planned.some((p) => !(span.end <= p.start || span.start >= p.end))) continue;
      planned.push({ ...span, hl });
    }
    if (!planned.length) return;

    // Collect node slices and wrap in reverse document order so text-node splits stay valid
    const ops = [];
    for (const { start, end, hl } of planned) {
      for (const seg of segments) {
        if (seg.end <= start || seg.start >= end) continue;
        const localStart = Math.max(0, start - seg.start);
        const localEnd = Math.min(seg.node.nodeValue.length, end - seg.start);
        if (localEnd > localStart) {
          ops.push({ node: seg.node, localStart, localEnd, globalPos: seg.start + localStart, hl });
        }
      }
    }
    ops.sort((a, b) => b.globalPos - a.globalPos);
    for (const op of ops) {
      try {
        const range = document.createRange();
        range.setStart(op.node, op.localStart);
        range.setEnd(op.node, op.localEnd);
        const mark = document.createElement('mark');
        mark.className = `paper-hl hl-${op.hl.color || 'yellow'}`;
        mark.dataset.hlId = op.hl.id;
        mark.title = '点击切换高亮颜色、转批注或移除';
        range.surroundContents(mark);
      } catch {}
    }
  }

  function jumpToHighlight(hl) {
    if (!hl) return;
    const targetDoc = hl.doc === 'rl101' ? 'rl101' : 'briefing';
    if (pState.docTab !== targetDoc) {
      pState.docTab = targetDoc;
      renderDetail();
    }
    const body = $('paperReaderBody');
    const mark = body?.querySelector?.(`mark.paper-hl[data-hl-id="${hl.id}"]`);
    if (body && mark) {
      scrollToPaperTarget(body, mark, { behavior: 'smooth' });
      const allMarks = body.querySelectorAll(`mark.paper-hl[data-hl-id="${hl.id}"]`);
      allMarks.forEach((m) => {
        m.classList.remove('pulse');
        void m.offsetWidth;
        m.classList.add('pulse');
      });
    }
  }

  function renderHighlightsPane() {
    const d = pState.detail;
    const listEl = $('paperHighlightsList');
    const cntEl = $('paperHighlightsCnt');
    if (!d || !listEl) return;
    const highlights = Array.isArray(d.highlights) ? d.highlights : [];
    if (cntEl) cntEl.textContent = String(highlights.length);
    if (!highlights.length) {
      listEl.innerHTML = '<div class="papers-empty">暂无高亮。<br/>在正文划词选中任意句子，点击浮窗中的彩色圆点即可一键荧光笔高亮。</div>';
      return;
    }
    listEl.innerHTML = [...highlights].reverse().map((h) => `
      <div class="paper-hl-card hl-${esc(h.color || 'yellow')}" data-hl-jump="${esc(h.id)}">
        <div class="paper-cmt-head">
          <span class="paper-cmt-sec">${esc(h.section ? `§ ${h.section}` : (h.doc === 'rl101' ? 'RL101' : 'Briefing'))}</span>
          <span class="paper-cmt-time">${esc(fmtDateShort(h.createdAt))}</span>
        </div>
        <div class="paper-hl-quote">${esc(h.text)}</div>
        <div class="paper-hl-foot">
          <div class="p-hl-dots sm">
            ${['yellow', 'cyan', 'green', 'pink'].map((c) =>
              `<button type="button" class="p-hl-dot ${c}${h.color === c ? ' active' : ''}" data-hl-card-color="${esc(h.id)}" data-color="${c}" title="切换颜色"></button>`,
            ).join('')}
          </div>
          <div style="display:flex;gap:4px">
            <button type="button" class="btn xs ghost" data-hl-card-cmt="${esc(h.id)}" title="转为批注">💬</button>
            <button type="button" class="btn xs ghost" data-hl-card-del="${esc(h.id)}" title="移除高亮">✕</button>
          </div>
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('[data-hl-jump]').forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest('button')) return;
        const hl = highlights.find((x) => x.id === card.dataset.hlJump);
        jumpToHighlight(hl);
      };
    });
    listEl.querySelectorAll('[data-hl-card-color]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        recolorHighlight(btn.dataset.hlCardColor, btn.dataset.color);
      };
    });
    listEl.querySelectorAll('[data-hl-card-cmt]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const hl = highlights.find((x) => x.id === btn.dataset.hlCardCmt);
        if (!hl) return;
        pState.draftQuote = hl.text.slice(0, 600);
        pState.draftSection = hl.section || '';
        switchRailTab('comments');
        syncDraftQuoteUi();
        $('paperCommentInput')?.focus();
      };
    });
    listEl.querySelectorAll('[data-hl-card-del]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        deleteHighlightById(btn.dataset.hlCardDel);
      };
    });
  }

  async function createHighlightFromSelection(color = 'yellow') {
    const d = pState.detail;
    const pop = $('paperSelPopover');
    if (!d?.meta?.id || !pop) return;
    const text = (pop.dataset.quote || '').trim();
    if (text.length < 2) return;
    const prefix = pop.dataset.prefix || '';
    const suffix = pop.dataset.suffix || '';
    const section = pop.dataset.section || '';
    const doc = pState.docTab === 'rl101' ? 'rl101' : 'briefing';
    hideSelectionPopover();
    try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/highlights`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc, text, prefix, suffix, section, color }),
      });
      d.highlights = res.highlights || [];
      syncPaperHighlightCounts(d.meta.id, d.highlights);
      applyHighlightsToArticle();
      renderHighlightsPane();
      renderList();
    } catch (err) {
      alert(`添加高亮失败：${err.message}`);
    }
  }

  async function recolorHighlight(hlId, color) {
    const d = pState.detail;
    if (!d?.meta?.id || !hlId) return;
    hideHighlightPopover();
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/highlights/${encodeURIComponent(hlId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ color }),
      });
      d.highlights = res.highlights || [];
      applyHighlightsToArticle();
      renderHighlightsPane();
    } catch (err) {
      alert(`更新高亮失败：${err.message}`);
    }
  }

  async function deleteHighlightById(hlId) {
    const d = pState.detail;
    if (!d?.meta?.id || !hlId) return;
    hideHighlightPopover();
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/highlights/${encodeURIComponent(hlId)}`, {
        method: 'DELETE',
      });
      d.highlights = res.highlights || [];
      syncPaperHighlightCounts(d.meta.id, d.highlights);
      applyHighlightsToArticle();
      renderHighlightsPane();
      renderList();
    } catch (err) {
      alert(`移除高亮失败：${err.message}`);
    }
  }

  async function saveCurrentNotes() {
    const d = pState.detail;
    const input = $('paperNotesInput');
    if (!d?.meta?.id || !input) return;
    const btn = $('paperNotesSaveBtn');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/notes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: input.value }),
      });
      d.notes = res.notes;
      pState.notesDirty = false;
      const item = pState.papers.find((x) => x.id === d.meta.id);
      if (item) item.hasNotes = Boolean(res.notes?.exists);
      renderNotesPane();
      renderList();
    } catch (err) {
      alert(`保存笔记失败：${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '保存'; }
    }
  }

  function syncDraftQuoteUi() {
    const box = $('paperCommentQuoteBox');
    const secEl = $('paperCommentSecLabel');
    const qEl = $('paperCommentQuoteText');
    if (!box) return;
    if (pState.draftQuote || pState.draftSection) {
      box.style.display = '';
      if (secEl) secEl.textContent = pState.draftSection ? `§ ${pState.draftSection}` : '选中段落';
      if (qEl) qEl.textContent = pState.draftQuote || '';
    } else {
      box.style.display = 'none';
    }
  }

  function renderCommentsPane() {
    const d = pState.detail;
    const listEl = $('paperCommentsList');
    const cntEl = $('paperCommentsCnt');
    if (!d || !listEl) return;
    const comments = Array.isArray(d.comments) ? d.comments : [];
    const openCnt = comments.filter((c) => !c.resolved).length;
    if (cntEl) cntEl.textContent = String(openCnt || comments.length);
    syncDraftQuoteUi();
    if (!comments.length) {
      listEl.innerHTML = '<div class="papers-empty">暂无批注。<br/>可在正文划词选中任意段落，点「💬 批注选中」添加行内引文批注。</div>';
      return;
    }
    listEl.innerHTML = [...comments].reverse().map((c) => `
      <div class="paper-cmt-card${c.resolved ? ' resolved' : ''}" data-cid="${esc(c.id)}">
        <div class="paper-cmt-head">
          <span class="paper-cmt-sec">${esc(c.section ? `§ ${c.section}` : '整篇批注')}</span>
          <span class="paper-cmt-time">${esc(fmtDateShort(c.createdAt))}</span>
        </div>
        ${c.quote ? `<blockquote class="paper-cmt-quote">${esc(c.quote)}</blockquote>` : ''}
        <div class="paper-cmt-text">${esc(c.text)}</div>
        <div class="paper-cmt-foot">
          <button type="button" class="btn xs ghost" data-cmt-ask="${esc(c.id)}" title="把这段引文与批注直接发给 Agent 追问">🤖 追问</button>
          <button type="button" class="btn xs ghost" data-cmt-res="${esc(c.id)}">${c.resolved ? '重开' : '✓ 解决'}</button>
          <button type="button" class="btn xs ghost" data-cmt-del="${esc(c.id)}">删除</button>
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('[data-cmt-ask]').forEach((b) => {
      b.onclick = () => {
        const c = comments.find((x) => x.id === b.dataset.cmtAsk);
        if (!c) return;
        const prefill = [
          c.section ? `关于章节「${c.section}」：` : '',
          c.quote ? `> ${c.quote}` : '',
          c.text,
        ].filter(Boolean).join('\n\n');
        openFollowupDialog(d, prefill);
      };
    });
    listEl.querySelectorAll('[data-cmt-res]').forEach((b) => {
      b.onclick = async () => {
        const cid = b.dataset.cmtRes;
        const c = comments.find((x) => x.id === cid);
        if (!c) return;
        try {
          const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/comments/${encodeURIComponent(cid)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ resolved: !c.resolved }),
          });
          d.comments = res.comments || [];
          syncPaperCommentCounts(d.meta.id, d.comments);
          renderCommentsPane();
          renderList();
        } catch (err) { alert(err.message); }
      };
    });
    listEl.querySelectorAll('[data-cmt-del]').forEach((b) => {
      b.onclick = async () => {
        const cid = b.dataset.cmtDel;
        try {
          const res = await ctx.api(`/api/papers/${encodeURIComponent(d.meta.id)}/comments/${encodeURIComponent(cid)}`, {
            method: 'DELETE',
          });
          d.comments = res.comments || [];
          syncPaperCommentCounts(d.meta.id, d.comments);
          renderCommentsPane();
          renderList();
        } catch (err) { alert(err.message); }
      };
    });
  }

  function syncPaperCommentCounts(paperId, comments) {
    const item = pState.papers.find((x) => x.id === paperId);
    if (item) {
      item.commentCount = comments.length;
      item.unresolvedCommentCount = comments.filter((c) => !c.resolved).length;
    }
  }

  function renderDetail() {
    const headEl = $('paperReaderHead');
    const bodyEl = $('paperReaderBody');
    const railEl = $('paperSideRail');
    if (!headEl || !bodyEl) return;

    const d = pState.detail;
    if (!d) {
      headEl.style.display = 'none';
      if (railEl) railEl.style.display = 'none';
      bodyEl.innerHTML = '<div class="papers-empty-reader"><strong>03 // PAPER READING WORKBENCH</strong><p>从左侧选择一篇已精读的论文，或点击 <strong>+ READ</strong> 提交新的 arXiv / PDF。</p></div>';
      return;
    }

    const m = d.meta;
    headEl.style.display = '';
    if (railEl) {
      railEl.style.display = pState.railCollapsed ? 'none' : 'flex';
      railEl.classList.toggle('wide', pState.railTab !== 'toc');
    }
    const titleEl = $('paperDetailTitle');
    const metaEl = $('paperDetailMeta');
    const tabsEl = $('paperDocTabs');
    const actionsEl = $('paperDetailActions');

    if (titleEl) titleEl.textContent = m.title || m.id;
    const curFid = m.folderId || pState.assignments?.[m.id] || '';
    if (metaEl) {
      const folderOpts = [
        `<option value="">未分类</option>`,
        ...(pState.folders || []).map((f) => `<option value="${esc(f.id)}"${f.id === curFid ? ' selected' : ''}>${esc(f.name)}</option>`),
      ].join('');
      metaEl.innerHTML = `<select id="paperFolderSelect" class="paper-folder-select" title="所属文件夹">${folderOpts}</select>`;
      const fSel = $('paperFolderSelect');
      if (fSel) {
        fSel.onchange = async () => {
          const nextFid = fSel.value || '';
          try {
            const res = await ctx.api(`/api/papers/${encodeURIComponent(m.id)}/folder`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ folderId: nextFid }),
            });
            pState.assignments = res.assignments || pState.assignments;
            m.folderId = nextFid;
            const item = pState.papers.find((x) => x.id === m.id);
            if (item) item.folderId = nextFid;
            renderList();
          } catch (err) { alert(err.message); }
        };
      }
    }

    const tabDefs = [
      { id: 'briefing', label: 'Briefing', ok: d.briefing?.exists, clickable: true },
      { id: 'rl101', label: d.rl101?.exists ? 'RL101 教程' : 'RL101 · 待生成', ok: d.rl101?.exists, clickable: true },
      { id: 'gallery', label: `图库${(d.figures || []).length ? ` · ${d.figures.length}` : ''}`, ok: (d.figures || []).length > 0, clickable: (d.figures || []).length > 0 },
      { id: 'pdf', label: `原文 PDF`, ok: (d.pdfs || []).length > 0, clickable: (d.pdfs || []).length > 0 },
    ];
    if (!tabDefs.some((t) => t.id === pState.docTab && t.clickable)) {
      const firstAvail = tabDefs.find((t) => t.ok);
      pState.docTab = firstAvail ? firstAvail.id : 'briefing';
    }
    if (tabsEl) {
      tabsEl.innerHTML = tabDefs.map((t) =>
        `<button type="button" class="paper-seg-btn${pState.docTab === t.id ? ' active' : ''}" data-ptab="${t.id}"${t.clickable ? '' : ' disabled'}>${esc(t.label)}</button>`,
      ).join('');
      tabsEl.querySelectorAll('[data-ptab]').forEach((b) => {
        b.onclick = () => switchDocTab(b.dataset.ptab);
      });
    }

    if (actionsEl) {
      const hasPrintPdf = Boolean(d.printPdf?.exists && d.printPdf?.url);
      actionsEl.innerHTML = [
        d.briefing?.exists
          ? `<button type="button" id="paperPrintPdfBtn" class="p-pill-btn${hasPrintPdf ? ' print' : ''}" title="${hasPrintPdf ? `新标签打开可打印 A4 PDF (${fmtBytes(d.printPdf.size)})` : '即时生成并打开可打印 A4 PDF 版本'}">🖨 打印版</button>`
          : '',
        !d.rl101?.exists ? '<button type="button" id="paperUpgradeRl101Btn" class="p-pill-btn accent" title="基于当前论文生成 RL101 教程与 GIF 动画">⚡ 生成 RL101</button>' : '',
        '<button type="button" id="paperOpenNotesBtn" class="p-pill-btn" title="打开右侧笔记栏">笔记</button>',
        '<button type="button" id="paperFollowupBtn" class="p-pill-btn" title="带入当前论文上下文开启新会话追问">追问</button>',
        '<button type="button" id="paperDeleteBtn" class="p-ico-btn danger" title="从论文库移除此论文（移入 .trash 可恢复）" aria-label="移除论文"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.2 4.5l.6 8.6a1.2 1.2 0 0 0 1.2 1.1h4a1.2 1.2 0 0 0 1.2-1.1l.6-8.6"/></svg></button>',
      ].filter(Boolean).join('');
      const printBtn = $('paperPrintPdfBtn');
      if (printBtn) {
        printBtn.onclick = async () => {
          if (d.printPdf?.exists && d.printPdf.url) {
            window.open(d.printPdf.url, '_blank', 'noopener,noreferrer');
            return;
          }
          printBtn.disabled = true;
          printBtn.textContent = '⏳ 生成中…';
          try {
            const res = await ctx.api(`/api/papers/${encodeURIComponent(m.id)}/print-pdf`, {
              method: 'POST',
            });
            if (res?.printPdf?.exists && res.printPdf.url) {
              d.printPdf = res.printPdf;
              m.hasPrintPdf = true;
              const item = pState.papers.find((x) => x.id === m.id);
              if (item) item.hasPrintPdf = true;
              printBtn.classList.add('print');
              printBtn.title = `新标签打开可打印 A4 PDF (${fmtBytes(res.printPdf.size)})`;
              window.open(res.printPdf.url, '_blank', 'noopener,noreferrer');
            }
          } catch (err) {
            alert(`生成打印版 PDF 失败：${err.message}`);
          } finally {
            printBtn.disabled = false;
            printBtn.textContent = '🖨 打印版';
          }
        };
      }
      const upBtn = $('paperUpgradeRl101Btn');
      if (upBtn) upBtn.onclick = () => openReadDialog({ upgradePaperId: m.id, upgradeTitle: m.title || m.id });
      const noteBtn = $('paperOpenNotesBtn');
      if (noteBtn) noteBtn.onclick = () => switchRailTab(pState.railTab === 'notes' ? 'highlights' : 'notes');
      const askBtn = $('paperFollowupBtn');
      if (askBtn) askBtn.onclick = () => openFollowupDialog(d);
      const delBtn = $('paperDeleteBtn');
      if (delBtn) delBtn.onclick = () => confirmAndRemovePaper(m.id);
    }

    // Editorial Hero Header rendered inside the scrollable paper canvas for Briefing / RL101
    const curFolder = (pState.folders || []).find((f) => f.id === curFid);
    const heroBadges = [
      curFolder ? `<span class="hero-pill folder"><i style="background:${FOLDER_COLORS[curFolder.color] || FOLDER_COLORS.cyan}"></i>${esc(curFolder.name)}</span>` : '',
      m.arxivUrl ? `<a class="hero-pill link" href="${esc(m.arxivUrl)}" target="_blank" rel="noopener noreferrer">arXiv:${esc(m.arxivId)} ↗</a>` : '',
      (m.sourceUrl && m.sourceUrl !== m.arxivUrl) ? `<a class="hero-pill link" href="${esc(m.sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(m.sourceHost || '原文网页')} ↗</a>` : '',
      (!m.arxivUrl && !m.sourceUrl) ? `<span class="hero-pill mono">${esc(m.id)}</span>` : '',
      m.feishuUrl ? `<a class="hero-pill link" href="${esc(m.feishuUrl)}" target="_blank" rel="noopener noreferrer">飞书 Wiki ↗</a>` : '',
      m.figureCount ? `<span class="hero-pill subtle">${m.figureCount} Figures</span>` : '',
      m.gifCount ? `<span class="hero-pill subtle">${m.gifCount} GIFs</span>` : '',
    ].filter(Boolean).join('');

    if (pState.docTab === 'briefing' || pState.docTab === 'rl101') {
      const doc = pState.docTab === 'rl101' ? d.rl101 : d.briefing;
      if (!doc?.exists) {
        if (pState.docTab === 'rl101') {
          bodyEl.innerHTML = `
            <div class="paper-canvas">
              <div class="paper-empty-card">
                <div class="paper-empty-badge">RL101 · FIRST-PRINCIPLES TUTORIAL</div>
                <h3>本篇尚未生成 RL101 深度教程</h3>
                <p>一键拉起精读会话，基于本论文原文生成「最简特例递进推导 + 可运行 Toy Python/PyTorch Demo (.ipynb) + OmniEgoCap 动态 GIF 动画」，自动落盘至 <code>${esc(m.id)}/rl101/</code>。</p>
                <button type="button" id="paperEmptyGenRl101Btn" class="p-add-btn lg">⚡ 立即生成 RL101 教程与 GIF</button>
              </div>
            </div>
          `;
          const genBtn = $('paperEmptyGenRl101Btn');
          if (genBtn) genBtn.onclick = () => openReadDialog({ upgradePaperId: m.id, upgradeTitle: m.title || m.id });
          if ($('paperToc')) $('paperToc').innerHTML = '<div class="papers-empty">生成 RL101 教程后将显示章节大纲</div>';
        } else {
          bodyEl.innerHTML = '<div class="papers-empty-reader"><p>该论文暂无 Briefing 速读简报。</p></div>';
        }
      } else {
        // Strip leading H1 if it duplicates the Editorial Hero title so the page never shows two giant H1 titles!
        const rawMd = String(doc.content || '');
        const strippedMd = rawMd.replace(/^\s*#\s+[^\n]+\n+/, '');
        const mdHtml = window.FMUX_MD?.renderMarkdown
          ? window.FMUX_MD.renderMarkdown(strippedMd, 0, {
            resolveLocalUrl: (rawUrl) => resolvePaperAssetUrl(m.id, doc.docSubdir || '', rawUrl),
          })
          : `<pre>${esc(strippedMd)}</pre>`;
        const truncNotice = doc.truncated ? '<div class="paper-trunc-note">⚠️ 文档超过 2MB 上限，已截断显示前部内容。</div>' : '';
        const modeTag = pState.docTab === 'rl101' ? 'RL101 TUTORIAL' : 'PAPER BRIEFING';
        bodyEl.innerHTML = `
          <div class="paper-canvas">
            <div class="paper-hero">
              <div class="paper-hero-kicker">${modeTag} · UPDATED ${esc(fmtDateShort(m.updatedAt))}</div>
              <h1 class="paper-hero-title">${esc(m.title || m.id)}</h1>
              <div class="paper-hero-meta">${heroBadges}</div>
            </div>
            <article class="paper-article md-body">${truncNotice}${mdHtml}</article>
          </div>
        `;
        // Load local paper figures eagerly so TOC anchor jumps never suffer lazy-image layout shift
        if (typeof bodyEl.querySelectorAll === 'function') {
          bodyEl.querySelectorAll('img.md-img').forEach((im) => {
            im.loading = 'eager';
            im.decoding = 'async';
          });
        }
        buildToc(bodyEl);
        applyHighlightsToArticle();
        bodyEl.scrollTop = 0;
        syncScrollSpy();
      }
    } else if (pState.docTab === 'gallery') {
      const figs = d.figures || [];
      bodyEl.innerHTML = figs.length
        ? `<div class="paper-canvas wide"><div class="paper-gallery">${figs.map((f) => `
          <figure class="paper-gal-card">
            <div class="paper-gal-stage">
              <img class="clickable-img" src="${esc(f.url)}" data-img-src="${esc(f.url)}" alt="${esc(f.name)}" loading="lazy" title="点击放大预览" />
            </div>
            <figcaption><span>${esc(f.name)}</span><span class="p-dot-tag ${f.kind === 'gif' ? 'gif' : 'brief'}">${f.kind === 'gif' ? 'GIF' : 'FIG'}</span></figcaption>
          </figure>
        `).join('')}</div></div>`
        : '<div class="papers-empty-reader"><p>该论文暂无配图或 GIF 动画。</p></div>';
    } else if (pState.docTab === 'pdf') {
      const pdfs = d.pdfs || [];
      if (!pdfs.length) {
        bodyEl.innerHTML = '<div class="papers-empty-reader"><p>该论文目录暂无原论文 PDF。</p></div>';
      } else {
        const curPdf = pdfs[Math.min(pState.pdfIdx, pdfs.length - 1)];
        const picker = pdfs.length > 1
          ? `<div class="paper-pdf-bar">${pdfs.map((p, i) => `<button type="button" class="btn xs ${i === pState.pdfIdx ? 'solid' : 'ghost'}" data-pdf-idx="${i}">${esc(p.name)}</button>`).join('')}</div>`
          : '';
        bodyEl.innerHTML = `
          <div class="paper-pdf-wrap">
            <div class="paper-pdf-bar">
              <span>${esc(curPdf.name)} (${fmtBytes(curPdf.size)})</span>
              <a class="btn xs ghost" href="${esc(curPdf.url)}" target="_blank" rel="noopener noreferrer">新标签打开 PDF ↗</a>
            </div>
            ${picker}
            <iframe class="paper-pdf-frame" src="${esc(curPdf.url)}" title="${esc(curPdf.name)}"></iframe>
          </div>
        `;
        bodyEl.querySelectorAll('[data-pdf-idx]').forEach((b) => {
          b.onclick = () => {
            pState.pdfIdx = Number(b.dataset.pdfIdx) || 0;
            renderDetail();
          };
        });
      }
    }

    if (pState.docTab !== 'briefing' && pState.docTab !== 'rl101' && $('paperProgressFill')) {
      $('paperProgressFill').style.width = '0%';
    }

    renderNotesPane();
    renderHighlightsPane();
    renderCommentsPane();
    switchRailTab(pState.railTab, { preserveCollapse: true });
  }

  function switchDocTab(tab) {
    pState.docTab = tab;
    renderDetail();
  }

  async function selectPaper(paperId) {
    if (!paperId) return;
    pState.selectedId = paperId;
    pState.pdfIdx = 0;
    pState.notesDirty = false;
    pState.draftQuote = '';
    pState.draftSection = '';
    hideSelectionPopover();
    renderList();
    const bodyEl = $('paperReaderBody');
    if (bodyEl) bodyEl.innerHTML = '<div class="papers-empty-reader">正在加载论文…</div>';
    try {
      const res = await ctx.api(`/api/papers/${encodeURIComponent(paperId)}`);
      if (pState.selectedId !== paperId) return;
      pState.detail = res.paper || null;
      pState.docTab = pState.detail?.briefing?.exists ? 'briefing' : (pState.detail?.rl101?.exists ? 'rl101' : 'pdf');
      renderDetail();
    } catch (err) {
      if (bodyEl) bodyEl.innerHTML = `<div class="papers-empty-reader">加载失败：${esc(err.message)}</div>`;
    }
  }

  async function loadList({ keepSelection = true } = {}) {
    pState.loading = true;
    renderList();
    try {
      const res = await ctx.api(`/api/papers?sort=${encodeURIComponent(pState.sort)}`);
      pState.papers = Array.isArray(res.papers) ? res.papers : [];
      pState.folders = Array.isArray(res.folders) ? res.folders : [];
      pState.assignments = (res.assignments && typeof res.assignments === 'object') ? res.assignments : {};
      pState.papersDir = res.papersDir || '';
      pState.loading = false;
      updateNavCount();
      renderList();
      if (keepSelection && pState.selectedId && pState.papers.some((p) => p.id === pState.selectedId)) {
        if (!pState.detail || pState.detail.meta?.id !== pState.selectedId) {
          await selectPaper(pState.selectedId);
        }
      } else if (pState.papers.length && !pState.selectedId) {
        const preferred = pState.papers.find((p) => p.hasBriefing || p.hasRl101) || pState.papers[0];
        await selectPaper(preferred.id);
      } else if (!pState.papers.length) {
        pState.selectedId = '';
        pState.detail = null;
        renderDetail();
      }
    } catch (err) {
      pState.loading = false;
      const listEl = $('papersList');
      if (listEl) listEl.innerHTML = `<div class="papers-empty">加载论文库失败：${esc(err.message)}</div>`;
    }
  }

  function findNearestHeading(node) {
    const body = $('paperReaderBody');
    if (!body || !node) return '';
    let cur = node.nodeType === 1 ? node : node.parentElement;
    while (cur && cur !== body) {
      if (/^H[1-4]$/.test(cur.tagName)) return (cur.textContent || '').trim();
      let prev = cur.previousElementSibling;
      while (prev) {
        if (/^H[1-4]$/.test(prev.tagName)) return (prev.textContent || '').trim();
        prev = prev.previousElementSibling;
      }
      cur = cur.parentElement;
    }
    return '';
  }

  function hideSelectionPopover() {
    const pop = $('paperSelPopover');
    if (pop) pop.style.display = 'none';
  }

  function hideHighlightPopover() {
    const pop = $('paperHlPopover');
    if (pop) pop.style.display = 'none';
  }

  function showHighlightPopover(markEl) {
    const pop = $('paperHlPopover');
    const body = $('paperReaderBody');
    if (!pop || !body || !markEl) return;
    hideSelectionPopover();
    const hlId = markEl.dataset.hlId || '';
    const hl = (pState.detail?.highlights || []).find((x) => x.id === hlId);
    if (!hl) return;
    const mainEl = body.closest('.papers-main');
    if (!mainEl) return;
    const mRect = mainEl.getBoundingClientRect();
    const r = markEl.getBoundingClientRect();
    pop.dataset.hlId = hlId;
    pop.querySelectorAll('[data-hl-recolor]').forEach((b) => {
      b.classList.toggle('active', b.dataset.hlRecolor === (hl.color || 'yellow'));
    });
    pop.style.left = `${Math.max(12, Math.min(mRect.width - 260, r.left - mRect.left))}px`;
    pop.style.top = `${Math.max(8, r.top - mRect.top - 42)}px`;
    pop.style.display = 'flex';
  }

  function computeSelectionContext(articleEl, range) {
    if (!articleEl || !range) return { prefix: '', suffix: '' };
    try {
      const preRange = document.createRange();
      preRange.selectNodeContents(articleEl);
      preRange.setEnd(range.startContainer, range.startOffset);
      const before = preRange.toString();
      const postRange = document.createRange();
      postRange.selectNodeContents(articleEl);
      postRange.setStart(range.endContainer, range.endOffset);
      const after = postRange.toString();
      return {
        prefix: before.slice(-48),
        suffix: after.slice(0, 48),
      };
    } catch {
      return { prefix: '', suffix: '' };
    }
  }

  function handleBodySelectionUp() {
    const body = $('paperReaderBody');
    const pop = $('paperSelPopover');
    if (!body || !pop || !pState.detail || typeof window.getSelection !== 'function') return;
    const sel = window.getSelection();
    const text = String(sel?.toString() || '').trim();
    if (!text || text.length < 2 || !sel.rangeCount) {
      hideSelectionPopover();
      return;
    }
    const range = sel.getRangeAt(0);
    const articleEl = body.querySelector('.paper-article');
    if (!articleEl || !articleEl.contains(range.commonAncestorContainer)) {
      hideSelectionPopover();
      return;
    }
    hideHighlightPopover();
    const rect = range.getBoundingClientRect();
    const mainEl = body.closest('.papers-main');
    if (!mainEl) return;
    const mRect = mainEl.getBoundingClientRect();
    const { prefix, suffix } = computeSelectionContext(articleEl, range);
    pop.dataset.quote = text.slice(0, 1200);
    pop.dataset.prefix = prefix;
    pop.dataset.suffix = suffix;
    pop.dataset.section = findNearestHeading(range.startContainer);
    pop.style.left = `${Math.max(12, Math.min(mRect.width - 290, rect.left - mRect.left))}px`;
    pop.style.top = `${Math.max(8, rect.top - mRect.top - 42)}px`;
    pop.style.display = 'flex';
  }

  function openReadDialog({ upgradePaperId = '', upgradeTitle = '' } = {}) {
    const dlg = $('readPaperDialog');
    if (!dlg) return;
    pState.readUpgradePaperId = upgradePaperId || '';
    const titleEl = $('readPaperDlgTitle');
    const srcSection = $('readPaperSourceSection');
    const modeSel = $('readPaperMode');
    const errEl = $('readPaperErr');
    if (errEl) errEl.style.display = 'none';
    if ($('readPaperSource')) $('readPaperSource').value = '';
    if ($('readPaperFile')) $('readPaperFile').value = '';
    if ($('readPaperFocus')) $('readPaperFocus').value = '';

    const agentSel = $('readPaperAgent');
    if (agentSel) {
      const agents = (ctx?.state?.agents || ['agy', 'claude', 'codex', 'dsh']).filter((a) => a !== 'shell');
      agentSel.replaceChildren(...agents.map((a) => new Option(a.toUpperCase(), a)));
      agentSel.value = agents.includes('agy') ? 'agy' : (agents[0] || 'agy');
    }

    if (upgradePaperId) {
      if (titleEl) titleEl.textContent = `⚡ 生成 RL101 教程 // ${upgradeTitle || upgradePaperId}`;
      if (srcSection) srcSection.style.display = 'none';
      if (modeSel) modeSel.value = 'rl101';
    } else {
      if (titleEl) titleEl.textContent = '📖 READ PAPER // 提交论文精读任务';
      if (srcSection) srcSection.style.display = '';
      if (modeSel) modeSel.value = 'briefing';
      syncReadSourceUi();
    }
    dlg.showModal();
  }

  function updateReadSourceHint() {
    const hintEl = $('readPaperSourceHint');
    if (!hintEl) return;
    const stype = $('readPaperSourceType')?.value || 'url';
    const raw = ($('readPaperSource')?.value || '').trim();
    if (stype === 'local') {
      hintEl.textContent = '支持服务器上的 .pdf / .md / .txt 文件（敏感路径自动拦截）';
      return;
    }
    if (!raw) {
      hintEl.textContent = '自动识别 arXiv、OpenReview、会议/期刊页、项目主页、技术博客或直链 PDF';
      return;
    }
    if (/^(?:arxiv:)?\d{4}\.\d{4,5}(?:v\d+)?$/i.test(raw) || /(?:arxiv\.org|alphaxiv\.org|huggingface\.co\/papers\/)/i.test(raw)) {
      hintEl.textContent = '✓ 自动识别：arXiv 论文（将优先拉取 LaTeX 源码 + 原论文 PDF）';
    } else if (/openreview\.net/i.test(raw)) {
      hintEl.textContent = '✓ 自动识别：OpenReview 论文页（将自动关联直链 PDF 与评审信息）';
    } else if (/\.pdf(?:[?#].*)?$/i.test(raw)) {
      hintEl.textContent = '✓ 自动识别：远程 PDF 直链（将直接下载并高保真解析）';
    } else if (/(?:openaccess\.thecvf\.com|proceedings\.neurips\.cc|proceedings\.mlr\.press|aclanthology\.org|jmlr\.org|nature\.com|science\.org|ieeexplore\.ieee\.org|dl\.acm\.org|springer\.com|biorxiv\.org|medrxiv\.org|doi\.org)/i.test(raw)) {
      hintEl.textContent = '✓ 自动识别：学术会议 / 期刊网页（自动提取正文并优先探测开放 PDF）';
    } else if (/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(raw)) {
      hintEl.textContent = '✓ 自动识别：网页论文 / 项目主页 / 技术博客（自动抓取正文、插图与关联 PDF）';
    } else {
      hintEl.textContent = '请输入有效的 https:// 网页链接或 arXiv ID（如 2510.25889）';
    }
  }

  function syncReadSourceUi() {
    const stype = $('readPaperSourceType')?.value || 'url';
    const textWrap = $('readPaperTextWrap');
    const fileWrap = $('readPaperFileWrap');
    const srcInput = $('readPaperSource');
    const srcLabel = $('readPaperSourceLabel');
    if (textWrap) textWrap.style.display = stype === 'upload' ? 'none' : '';
    if (fileWrap) fileWrap.style.display = stype === 'upload' ? '' : 'none';
    if (srcLabel) {
      srcLabel.textContent = stype === 'local' ? '服务器本地文件路径' : '论文网页链接 / arXiv ID';
    }
    if (srcInput) {
      srcInput.placeholder = stype === 'local'
        ? '/home/ubuntu/downloads/paper.pdf'
        : '支持任意论文网页、OpenReview、项目主页、博客、PDF URL 或 arXiv ID';
    }
    updateReadSourceHint();
  }

  function openFollowupDialog(detail, prefill = '') {
    const dlg = $('paperFollowupDialog');
    if (!dlg || !detail?.meta?.id) return;
    $('paperFollowupTitle').textContent = `💬 追问论文 // ${detail.meta.title || detail.meta.id}`;
    $('paperFollowupQuestion').value = prefill || '';
    $('paperFollowupErr').style.display = 'none';
    const docSel = $('paperFollowupDoc');
    if (docSel) {
      docSel.value = pState.docTab === 'rl101' && detail.rl101?.exists ? 'rl101' : 'briefing';
    }
    const agentSel = $('paperFollowupAgent');
    if (agentSel) {
      const agents = (ctx?.state?.agents || ['agy', 'claude', 'codex', 'dsh']).filter((a) => a !== 'shell');
      agentSel.replaceChildren(...agents.map((a) => new Option(a.toUpperCase(), a)));
      agentSel.value = agents.includes('agy') ? 'agy' : (agents[0] || 'agy');
    }
    dlg.showModal();
  }

  function bindEvents() {
    const searchEl = $('papersSearch');
    if (searchEl) {
      searchEl.oninput = () => {
        pState.query = searchEl.value || '';
        renderList();
      };
    }
    const sortEl = $('papersSort');
    if (sortEl) {
      sortEl.value = pState.sort;
      sortEl.onchange = () => {
        const next = sortEl.value || 'updated_desc';
        pState.sort = VALID_SORTS.has(next) ? next : 'updated_desc';
        writePref(STORAGE_SORT_KEY, pState.sort);
        renderList();
      };
    }
    const grpBtn = $('papersGroupToggle');
    if (grpBtn) {
      grpBtn.onclick = () => {
        pState.flatTimeline = !pState.flatTimeline;
        writePref(STORAGE_FLAT_KEY, pState.flatTimeline ? '1' : '0');
        renderList();
      };
    }
    syncSortControls();
    document.querySelectorAll('[data-pfilter]').forEach((btn) => {
      btn.onclick = () => {
        pState.filter = btn.dataset.pfilter || 'all';
        document.querySelectorAll('[data-pfilter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderList();
      };
    });
    document.querySelectorAll('[data-prail]').forEach((btn) => {
      btn.onclick = () => switchRailTab(btn.dataset.prail);
    });
    if ($('papersRefreshBtn')) $('papersRefreshBtn').onclick = () => { loadList({ keepSelection: true }); loadJobs(); };
    if ($('papersAddBtn')) $('papersAddBtn').onclick = () => openReadDialog();
    if ($('paperJobsToggle')) {
      $('paperJobsToggle').onclick = () => {
        pState.jobsExpanded = !pState.jobsExpanded;
        renderJobsPanel();
      };
    }
    if ($('paperJobLogCloseBtn')) $('paperJobLogCloseBtn').onclick = closeJobLog;
    if ($('paperJobLogRefreshBtn')) {
      $('paperJobLogRefreshBtn').onclick = () => {
        if (pState.logJobId) fetchJobLog(pState.logJobId);
      };
    }
    if ($('papersSidebarToggle')) {
      $('papersSidebarToggle').onclick = () => {
        pState.sidebarCollapsed = !pState.sidebarCollapsed;
        syncLayoutCollapse();
      };
    }
    if ($('papersRailToggle')) {
      $('papersRailToggle').onclick = () => {
        pState.railCollapsed = !pState.railCollapsed;
        syncLayoutCollapse();
      };
    }
    if ($('papersNewFolderBtn')) {
      $('papersNewFolderBtn').onclick = async () => {
        const name = window.prompt('新建论文文件夹名称（例如：专题四：触觉与灵巧手）：', '');
        if (!name || !name.trim()) return;
        const colors = ['cyan', 'violet', 'green', 'amber', 'rose', 'blue'];
        const color = colors[pState.folders.length % colors.length];
        try {
          const res = await ctx.api('/api/papers/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name.trim(), color }),
          });
          pState.folders = res.folders || pState.folders;
          renderList();
          renderDetail();
        } catch (err) { alert(err.message); }
      };
    }
    if ($('readPaperSourceType')) $('readPaperSourceType').onchange = syncReadSourceUi;
    if ($('readPaperSource')) $('readPaperSource').oninput = updateReadSourceHint;

    if ($('paperNotesInput')) {
      $('paperNotesInput').oninput = () => {
        pState.notesDirty = true;
        if ($('paperNotesStatus')) $('paperNotesStatus').textContent = 'NOTES.md · 未保存';
      };
      $('paperNotesInput').onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          saveCurrentNotes();
        }
      };
    }
    if ($('paperNotesSaveBtn')) $('paperNotesSaveBtn').onclick = saveCurrentNotes;
    if ($('paperNotesDeleteBtn')) $('paperNotesDeleteBtn').onclick = deleteCurrentNotes;
    if ($('paperNotesModeBtn')) {
      $('paperNotesModeBtn').onclick = () => {
        pState.notesPreview = !pState.notesPreview;
        if (pState.notesPreview && pState.detail) {
          pState.detail.notes = { ...(pState.detail.notes || {}), content: $('paperNotesInput')?.value || '' };
        }
        renderNotesPane();
      };
    }
    if ($('paperCommentClearQuote')) {
      $('paperCommentClearQuote').onclick = () => {
        pState.draftQuote = '';
        pState.draftSection = '';
        syncDraftQuoteUi();
      };
    }
    if ($('paperCommentForm')) {
      $('paperCommentForm').onsubmit = async (e) => {
        e.preventDefault();
        const paperId = pState.detail?.meta?.id;
        const input = $('paperCommentInput');
        if (!paperId || !input) return;
        const text = input.value.trim();
        if (!text) return;
        const btn = $('paperCommentSubmitBtn');
        if (btn) btn.disabled = true;
        try {
          const res = await ctx.api(`/api/papers/${encodeURIComponent(paperId)}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              section: pState.draftSection,
              quote: pState.draftQuote,
              text,
            }),
          });
          pState.detail.comments = res.comments || [];
          syncPaperCommentCounts(paperId, pState.detail.comments);
          input.value = '';
          pState.draftQuote = '';
          pState.draftSection = '';
          renderCommentsPane();
          renderList();
        } catch (err) {
          alert(`添加批注失败：${err.message}`);
        } finally {
          if (btn) btn.disabled = false;
        }
      };
    }

    if ($('paperReaderBody')) {
      $('paperReaderBody').addEventListener('mouseup', () => setTimeout(handleBodySelectionUp, 10));
      $('paperReaderBody').addEventListener('scroll', () => {
        hideSelectionPopover();
        hideHighlightPopover();
        syncScrollSpy();
      });
      // Intercept in-document #anchor links AND clicks on existing <mark class="paper-hl"> highlights
      $('paperReaderBody').addEventListener('click', (e) => {
        const mark = e.target?.closest?.('mark.paper-hl');
        if (mark) {
          const selText = String(window.getSelection?.()?.toString() || '').trim();
          if (!selText) {
            e.stopPropagation();
            showHighlightPopover(mark);
            return;
          }
        } else {
          hideHighlightPopover();
        }
        const a = e.target?.closest?.('a[href^="#"]');
        if (!a) return;
        const rawHref = a.getAttribute('href') || '';
        const id = decodeURIComponent(rawHref.slice(1));
        if (!id) return;
        const body = $('paperReaderBody');
        const target = document.getElementById(id);
        if (body && target && body.contains(target)) {
          e.preventDefault();
          scrollToPaperTarget(body, target, { behavior: 'smooth' });
        }
      });
    }
    document.querySelectorAll('[data-sel-hl]').forEach((btn) => {
      btn.onmousedown = (e) => e.preventDefault();
      btn.onclick = () => createHighlightFromSelection(btn.dataset.selHl || 'yellow');
    });
    document.querySelectorAll('[data-hl-recolor]').forEach((btn) => {
      btn.onclick = () => {
        const hlId = $('paperHlPopover')?.dataset?.hlId;
        if (hlId) recolorHighlight(hlId, btn.dataset.hlRecolor || 'yellow');
      };
    });
    if ($('paperHlToCommentBtn')) {
      $('paperHlToCommentBtn').onclick = () => {
        const hlId = $('paperHlPopover')?.dataset?.hlId;
        const hl = (pState.detail?.highlights || []).find((x) => x.id === hlId);
        hideHighlightPopover();
        if (!hl) return;
        pState.draftQuote = hl.text.slice(0, 600);
        pState.draftSection = hl.section || '';
        switchRailTab('comments');
        syncDraftQuoteUi();
        $('paperCommentInput')?.focus();
      };
    }
    if ($('paperHlDeleteBtn')) {
      $('paperHlDeleteBtn').onclick = () => {
        const hlId = $('paperHlPopover')?.dataset?.hlId;
        if (hlId) deleteHighlightById(hlId);
      };
    }
    if ($('paperSelCommentBtn')) {
      $('paperSelCommentBtn').onclick = () => {
        const pop = $('paperSelPopover');
        pState.draftQuote = pop?.dataset?.quote || '';
        pState.draftSection = pop?.dataset?.section || '';
        hideSelectionPopover();
        switchRailTab('comments');
        syncDraftQuoteUi();
        $('paperCommentInput')?.focus();
      };
    }
    if ($('paperSelAskBtn')) {
      $('paperSelAskBtn').onclick = () => {
        const pop = $('paperSelPopover');
        const quote = pop?.dataset?.quote || '';
        const sec = pop?.dataset?.section || '';
        hideSelectionPopover();
        const prefill = `${sec ? `关于章节「${sec}」：\n` : ''}> ${quote}\n\n请详细解释这段内容：`;
        if (pState.detail) openFollowupDialog(pState.detail, prefill);
      };
    }

    if ($('readPaperForm')) {
      $('readPaperForm').onsubmit = async (e) => {
        e.preventDefault();
        const dlg = $('readPaperDialog');
        const btn = $('readPaperSubmitBtn');
        const errEl = $('readPaperErr');
        errEl.style.display = 'none';
        const mode = $('readPaperMode')?.value || 'briefing';
        const agent = $('readPaperAgent')?.value || 'agy';
        const focus = $('readPaperFocus')?.value.trim() || '';
        btn.disabled = true;
        btn.textContent = 'LAUNCHING…';
        try {
          let payload;
          if (pState.readUpgradePaperId) {
            payload = { paperId: pState.readUpgradePaperId, mode, agent, focus };
          } else {
            const sourceType = $('readPaperSourceType')?.value || 'url';
            let source = $('readPaperSource')?.value.trim() || '';
            if (sourceType === 'upload') {
              const file = $('readPaperFile')?.files?.[0];
              if (!file) throw new Error('请选择要上传的 PDF 文件');
              btn.textContent = 'UPLOADING PDF…';
              const upRes = await fetch(`/api/papers/upload?name=${encodeURIComponent(file.name || 'paper.pdf')}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/pdf',
                  'X-Fmux-Request': '1',
                },
                body: file,
              });
              const upData = await upRes.json().catch(() => ({}));
              if (!upRes.ok) throw new Error(upData.error || `PDF 上传失败 (HTTP ${upRes.status})`);
              source = upData.inboxRelPath || upData.absPath;
            }
            if (!source) throw new Error(sourceType === 'local' ? '请输入服务器本地文件路径' : '请输入论文网页链接或 arXiv ID');
            payload = { sourceType, source, mode, agent, focus };
          }
          const res = await ctx.api('/api/papers/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Fmux-Request': '1' },
            body: JSON.stringify(payload),
          });
          dlg.close();
          if (res.job?.id) {
            pState.jobsExpanded = true;
            setJobsNotice('已加入后台精读队列，完成后自动入库并退出进程');
            await loadJobs();
          } else if (res.session?.key) {
            ctx.registerRecentlyCreated?.(res.session);
            ctx.setMode?.('sessions');
            ctx.selectSessionKey?.(res.session.key);
          }
        } catch (err) {
          errEl.textContent = err.message;
          errEl.style.display = '';
        } finally {
          btn.disabled = false;
          btn.textContent = 'LAUNCH READING ↪';
        }
      };
    }

    if ($('paperFollowupForm')) {
      $('paperFollowupForm').onsubmit = async (e) => {
        e.preventDefault();
        const paperId = pState.detail?.meta?.id;
        if (!paperId) return;
        const dlg = $('paperFollowupDialog');
        const btn = $('paperFollowupSubmitBtn');
        const errEl = $('paperFollowupErr');
        const question = $('paperFollowupQuestion')?.value.trim() || '';
        if (!question) return;
        errEl.style.display = 'none';
        btn.disabled = true;
        btn.textContent = 'LAUNCHING…';
        try {
          const res = await ctx.api(`/api/papers/${encodeURIComponent(paperId)}/followup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Fmux-Request': '1' },
            body: JSON.stringify({
              doc: $('paperFollowupDoc')?.value || 'briefing',
              agent: $('paperFollowupAgent')?.value || 'agy',
              question,
            }),
          });
          dlg.close();
          if (res.session?.key) {
            ctx.registerRecentlyCreated?.(res.session);
            ctx.setMode?.('sessions');
            ctx.selectSessionKey?.(res.session.key);
          }
        } catch (err) {
          errEl.textContent = err.message;
          errEl.style.display = '';
        } finally {
          btn.disabled = false;
          btn.textContent = 'START FOLLOW-UP ↪';
        }
      };
    }
  }

  function init(nextCtx) {
    ctx = nextCtx;
    bindEvents();
    ctx.api(`/api/papers?sort=${encodeURIComponent(pState.sort)}`).then((res) => {
      pState.papers = Array.isArray(res.papers) ? res.papers : [];
      pState.folders = Array.isArray(res.folders) ? res.folders : [];
      pState.assignments = (res.assignments && typeof res.assignments === 'object') ? res.assignments : {};
      pState.papersDir = res.papersDir || '';
      updateNavCount();
    }).catch(() => {});
    loadJobs();
  }

  function onEnter() {
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo(0, 0);
    loadList({ keepSelection: true });
    loadJobs();
  }

  window.FMUX_PAPERS = {
    init,
    onEnter,
    loadList,
    loadJobs,
    onJobsUpdate: applyJobsSnapshot,
    selectPaper,
    switchDocTab,
    switchRailTab,
    openReadDialog,
    resolvePaperAssetUrl,
    _state: pState,
  };
})();
