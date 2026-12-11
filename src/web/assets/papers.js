// WebMUX 03 // PAPERS — Paper Reading Workbench Module
(function initPaperReadingModule() {
  let ctx = null;
  const pState = {
    papers: [],
    papersDir: '',
    loading: false,
    filter: 'all', // all | rl101 | gif | pdf
    query: '',
    selectedId: '',
    detail: null,
    docTab: 'briefing', // briefing | rl101 | gallery | pdf
    pdfIdx: 0,
    readUpgradePaperId: '',
  };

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

  // Strictly normalize a relative markdown path against a paper's docSubdir ('' or 'rl101')
  // and map to the server-enforced sandbox endpoint `/api/papers/:id/asset?path=...`.
  // Returns null for any path attempting to escape the paper root (blocks fallback to /api/file).
  function resolvePaperAssetUrl(paperId, docSubdir, rawPath) {
    const s = String(rawPath || '').trim().replace(/\\/g, '/');
    if (!s || s.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.includes('\0')) return null;
    const baseParts = docSubdir ? String(docSubdir).split('/').filter(Boolean) : [];
    const relParts = s.split('/');
    const stack = [...baseParts];
    for (const seg of relParts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!stack.length) return null; // escapes paper root -> reject!
        stack.pop();
      } else {
        stack.push(seg);
      }
    }
    if (!stack.length) return null;
    const relToRoot = stack.join('/');
    return `/api/papers/${encodeURIComponent(paperId)}/asset?path=${encodeURIComponent(relToRoot)}`;
  }

  function filteredPapers() {
    const q = pState.query.trim().toLowerCase();
    return pState.papers.filter((p) => {
      if (pState.filter === 'rl101' && !p.hasRl101) return false;
      if (pState.filter === 'gif' && !(p.gifCount > 0)) return false;
      if (pState.filter === 'pdf' && !(p.pdfCount > 0)) return false;
      if (q && !`${p.id} ${p.title} ${p.takeaway} ${p.arxivId}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function updateNavCount() {
    const badge = $('navPaperCnt');
    if (!badge) return;
    const n = pState.papers.length;
    badge.textContent = String(n);
    badge.style.display = n > 0 ? '' : 'none';
  }

  function renderList() {
    const listEl = $('papersList');
    const cntEl = $('papersCountBadge');
    if (!listEl) return;
    const items = filteredPapers();
    if (cntEl) cntEl.textContent = `${items.length}/${pState.papers.length}`;
    if (!items.length) {
      listEl.innerHTML = pState.loading
        ? '<div class="papers-empty">正在扫描论文库…</div>'
        : '<div class="papers-empty">暂未找到匹配的论文。<br/>点击右上角 <strong>+ READ PAPER</strong> 即可输入 arXiv 链接或上传 PDF 开始精读。</div>';
      return;
    }
    listEl.innerHTML = items.map((p) => {
      const active = p.id === pState.selectedId ? ' active' : '';
      const badges = [
        p.hasBriefing ? '<span class="p-tag brief">BRIEF</span>' : '',
        p.hasRl101 ? '<span class="p-tag rl101">RL101</span>' : '',
        p.gifCount > 0 ? `<span class="p-tag gif">GIF×${p.gifCount}</span>` : '',
        p.pdfCount > 0 ? '<span class="p-tag pdf">PDF</span>' : '',
        p.feishuUrl ? '<span class="p-tag feishu">飞书</span>' : '',
      ].filter(Boolean).join('');
      return `<button type="button" class="paper-card${active}" data-paper-id="${esc(p.id)}">
        <div class="paper-card-top">
          <span class="paper-card-id">${esc(p.arxivId || p.id)}</span>
          <span class="paper-card-date">${esc(fmtDateShort(p.updatedAt))}</span>
        </div>
        <div class="paper-card-title">${esc(p.title || p.id)}</div>
        ${p.takeaway ? `<div class="paper-card-sub">${esc(p.takeaway)}</div>` : ''}
        <div class="paper-card-tags">${badges}</div>
      </button>`;
    }).join('');
    listEl.querySelectorAll('.paper-card').forEach((btn) => {
      btn.onclick = () => selectPaper(btn.dataset.paperId);
    });
  }

  function buildToc(bodyEl) {
    const tocEl = $('paperToc');
    if (!tocEl || !bodyEl) return;
    const headings = [...bodyEl.querySelectorAll('h2, h3')];
    if (!headings.length) {
      tocEl.style.display = 'none';
      tocEl.innerHTML = '';
      return;
    }
    tocEl.style.display = '';
    const links = headings.map((h, idx) => {
      const hid = `paper-sec-${idx}`;
      h.id = hid;
      const lvl = h.tagName === 'H3' ? ' lvl-3' : '';
      return `<button type="button" class="paper-toc-item${lvl}" data-sec="${hid}">${esc(h.textContent || '')}</button>`;
    }).join('');
    tocEl.innerHTML = `<div class="paper-toc-title">OUTLINE // 大纲</div><div class="paper-toc-list">${links}</div>`;
    tocEl.querySelectorAll('.paper-toc-item').forEach((b) => {
      b.onclick = () => {
        const target = document.getElementById(b.dataset.sec);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    });
  }

  function renderDetail() {
    const headEl = $('paperReaderHead');
    const bodyEl = $('paperReaderBody');
    const tocEl = $('paperToc');
    if (!headEl || !bodyEl) return;

    const d = pState.detail;
    if (!d) {
      headEl.style.display = 'none';
      if (tocEl) tocEl.style.display = 'none';
      bodyEl.innerHTML = '<div class="papers-empty-reader"><strong>03 // PAPER READING WORKBENCH</strong><p>从左侧选择一篇已精读的论文，或点击 <strong>+ READ PAPER</strong> 提交新的 arXiv / PDF。</p></div>';
      return;
    }

    const m = d.meta;
    headEl.style.display = '';
    const titleEl = $('paperDetailTitle');
    const metaEl = $('paperDetailMeta');
    const tabsEl = $('paperDocTabs');
    const actionsEl = $('paperDetailActions');

    if (titleEl) titleEl.textContent = m.title || m.id;
    if (metaEl) {
      const links = [
        `<span class="u-chip">${esc(m.id)}</span>`,
        m.arxivUrl ? `<a class="u-chip paper-ext-link" href="${esc(m.arxivUrl)}" target="_blank" rel="noopener noreferrer">arXiv:${esc(m.arxivId)} ↗</a>` : '',
        m.feishuUrl ? `<a class="u-chip paper-ext-link feishu" href="${esc(m.feishuUrl)}" target="_blank" rel="noopener noreferrer">飞书 Wiki ↗</a>` : '',
        m.figureCount ? `<span class="u-chip">${m.figureCount} 图</span>` : '',
        m.gifCount ? `<span class="u-chip">${m.gifCount} GIF</span>` : '',
      ].filter(Boolean).join('');
      metaEl.innerHTML = links;
    }

    const tabDefs = [
      { id: 'briefing', label: 'BRIEFING', ok: d.briefing?.exists },
      { id: 'rl101', label: 'RL101 教程', ok: d.rl101?.exists },
      { id: 'gallery', label: `图库 (${(d.figures || []).length})`, ok: (d.figures || []).length > 0 },
      { id: 'pdf', label: `PDF (${(d.pdfs || []).length})`, ok: (d.pdfs || []).length > 0 },
    ];
    if (!tabDefs.some((t) => t.id === pState.docTab && t.ok)) {
      const firstAvail = tabDefs.find((t) => t.ok);
      pState.docTab = firstAvail ? firstAvail.id : 'briefing';
    }
    if (tabsEl) {
      tabsEl.innerHTML = tabDefs.map((t) =>
        `<button type="button" class="subtab${pState.docTab === t.id ? ' active' : ''}" data-ptab="${t.id}"${t.ok ? '' : ' disabled'}>${esc(t.label)}</button>`,
      ).join('');
      tabsEl.querySelectorAll('[data-ptab]').forEach((b) => {
        b.onclick = () => switchDocTab(b.dataset.ptab);
      });
    }

    if (actionsEl) {
      actionsEl.innerHTML = [
        !d.rl101?.exists ? '<button type="button" id="paperUpgradeRl101Btn" class="btn xs btn-lead" title="基于当前论文目录生成 RL101 第一性原理教程、Toy Demo 与 GIF 动画">⚡ 生成 RL101</button>' : '',
        '<button type="button" id="paperFollowupBtn" class="btn xs ghost" title="带入当前论文上下文开启新会话追问">💬 追问</button>',
      ].filter(Boolean).join('');
      const upBtn = $('paperUpgradeRl101Btn');
      if (upBtn) upBtn.onclick = () => openReadDialog({ upgradePaperId: m.id, upgradeTitle: m.title || m.id });
      const askBtn = $('paperFollowupBtn');
      if (askBtn) askBtn.onclick = () => openFollowupDialog(d);
    }

    if (pState.docTab === 'briefing' || pState.docTab === 'rl101') {
      const doc = pState.docTab === 'rl101' ? d.rl101 : d.briefing;
      if (!doc?.exists) {
        if (tocEl) tocEl.style.display = 'none';
        bodyEl.innerHTML = '<div class="papers-empty-reader"><p>该论文暂无此视图内容。</p></div>';
        return;
      }
      const mdHtml = window.FMUX_MD?.renderMarkdown
        ? window.FMUX_MD.renderMarkdown(doc.content || '', 0, {
          resolveLocalUrl: (rawUrl) => resolvePaperAssetUrl(m.id, doc.docSubdir || '', rawUrl),
        })
        : `<pre>${esc(doc.content || '')}</pre>`;
      const truncNotice = doc.truncated ? '<div class="paper-trunc-note">⚠️ 文档超过 2MB 上限，已截断显示前部内容。</div>' : '';
      bodyEl.innerHTML = `<article class="paper-article md-body">${truncNotice}${mdHtml}</article>`;
      buildToc(bodyEl);
      bodyEl.scrollTop = 0;
      return;
    }

    if (tocEl) tocEl.style.display = 'none';

    if (pState.docTab === 'gallery') {
      const figs = d.figures || [];
      if (!figs.length) {
        bodyEl.innerHTML = '<div class="papers-empty-reader"><p>该论文暂无配图或 GIF 动画。</p></div>';
        return;
      }
      bodyEl.innerHTML = `<div class="paper-gallery">${figs.map((f) => `
        <figure class="paper-gal-card">
          <img class="clickable-img" src="${esc(f.url)}" data-img-src="${esc(f.url)}" alt="${esc(f.name)}" loading="lazy" title="点击放大预览" />
          <figcaption><span>${esc(f.name)}</span><span class="p-tag ${f.kind === 'gif' ? 'gif' : 'brief'}">${f.kind === 'gif' ? 'GIF' : 'FIG'}</span></figcaption>
        </figure>
      `).join('')}</div>`;
      return;
    }

    if (pState.docTab === 'pdf') {
      const pdfs = d.pdfs || [];
      if (!pdfs.length) {
        bodyEl.innerHTML = '<div class="papers-empty-reader"><p>该论文目录暂无原论文 PDF。</p></div>';
        return;
      }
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

  function switchDocTab(tab) {
    pState.docTab = tab;
    renderDetail();
  }

  async function selectPaper(paperId) {
    if (!paperId) return;
    pState.selectedId = paperId;
    pState.pdfIdx = 0;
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
      const res = await ctx.api('/api/papers');
      pState.papers = Array.isArray(res.papers) ? res.papers : [];
      pState.papersDir = res.papersDir || '';
      pState.loading = false;
      updateNavCount();
      renderList();
      if (keepSelection && pState.selectedId && pState.papers.some((p) => p.id === pState.selectedId)) {
        if (!pState.detail || pState.detail.meta?.id !== pState.selectedId) {
          await selectPaper(pState.selectedId);
        }
      } else if (pState.papers.length && !pState.selectedId) {
        await selectPaper(pState.papers[0].id);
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

  function syncReadSourceUi() {
    const stype = $('readPaperSourceType')?.value || 'arxiv';
    const textWrap = $('readPaperTextWrap');
    const fileWrap = $('readPaperFileWrap');
    const srcInput = $('readPaperSource');
    if (textWrap) textWrap.style.display = stype === 'upload' ? 'none' : '';
    if (fileWrap) fileWrap.style.display = stype === 'upload' ? '' : 'none';
    if (srcInput) {
      srcInput.placeholder = stype === 'local'
        ? '/home/ubuntu/downloads/paper.pdf'
        : '2510.25889 或 https://arxiv.org/abs/2510.25889';
    }
  }

  function openFollowupDialog(detail) {
    const dlg = $('paperFollowupDialog');
    if (!dlg || !detail?.meta?.id) return;
    $('paperFollowupTitle').textContent = `💬 追问论文 // ${detail.meta.title || detail.meta.id}`;
    $('paperFollowupQuestion').value = '';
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
    document.querySelectorAll('[data-pfilter]').forEach((btn) => {
      btn.onclick = () => {
        pState.filter = btn.dataset.pfilter || 'all';
        document.querySelectorAll('[data-pfilter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderList();
      };
    });
    if ($('papersRefreshBtn')) $('papersRefreshBtn').onclick = () => loadList({ keepSelection: true });
    if ($('papersAddBtn')) $('papersAddBtn').onclick = () => openReadDialog();
    if ($('readPaperSourceType')) $('readPaperSourceType').onchange = syncReadSourceUi;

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
            const sourceType = $('readPaperSourceType')?.value || 'arxiv';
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
            if (!source) throw new Error('请输入 arXiv 链接/ID 或本地文件路径');
            payload = { sourceType, source, mode, agent, focus };
          }
          const res = await ctx.api('/api/papers/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Fmux-Request': '1' },
            body: JSON.stringify(payload),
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
    // Lightweight initial count fetch so the topbar `03 PAPERS` badge shows immediately
    ctx.api('/api/papers').then((res) => {
      pState.papers = Array.isArray(res.papers) ? res.papers : [];
      pState.papersDir = res.papersDir || '';
      updateNavCount();
    }).catch(() => {});
  }

  function onEnter() {
    loadList({ keepSelection: true });
  }

  window.FMUX_PAPERS = {
    init,
    onEnter,
    loadList,
    selectPaper,
    switchDocTab,
    openReadDialog,
    resolvePaperAssetUrl,
    _state: pState,
  };
})();
