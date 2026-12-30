// Full GFM Markdown (tables, task lists, nested lists, blockquotes, smart file/image/Tailscale links),
// LaTeX math (KaTeX + offline fallback), and TreeWalker semantic highlighter.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- LaTeX Math Rendering (KaTeX + offline fallback) ----
const GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', cdot: '·', pm: '±', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', infty: '∞', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒',
  sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇', in: '∈', notin: '∉', subset: '⊂',
  forall: '∀', exists: '∃', sqrt: '√', ldots: '…', cdots: '⋯',
};
const MATH_BB = { E: '𝔼', R: 'ℝ', N: 'ℕ', Z: 'ℤ', P: 'ℙ', C: 'ℂ', Q: 'ℚ' };
const MATH_CAL = { L: 'ℒ', F: 'ℱ', H: 'ℋ', O: '𝒪', D: '𝒟', N: '𝒩', X: '𝒳', Y: '𝒴' };
function fallbackMath(tex) {
  let s = esc(tex.trim());
  s = s.replace(/\\left\s*/g, '').replace(/\\right\s*/g, '');
  s = s.replace(/\\\|/g, '‖').replace(/\\,/g, ' ').replace(/\\;/g, ' ').replace(/\\quad/g, '  ');
  s = s.replace(/\\mathbb\{([A-Za-z])\}/g, (_, c) => MATH_BB[c] || c);
  s = s.replace(/\\mathcal\{([A-Za-z])\}/g, (_, c) => MATH_CAL[c] || c);
  s = s.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)');
  s = s.replace(/\\sqrt\{([^{}]+)\}/g, '√($1)');
  s = s.replace(/\\text\{([^{}]+)\}/g, '<span style="font-style:normal">$1</span>');
  s = s.replace(/\\([A-Za-z]+)/g, (_, cmd) => GREEK[cmd] || cmd);
  s = s.replace(/\^\{([^{}]+)\}/g, '<sup>$1</sup>').replace(/\^([A-Za-z0-9])/g, '<sup>$1</sup>');
  s = s.replace(/_\{([^{}]+)\}/g, '<sub>$1</sub>').replace(/_([A-Za-z0-9])/g, '<sub>$1</sub>');
  return `<span class="math-fallback">${s}</span>`;
}
function renderMathTex(tex, displayMode) {
  if (window.katex?.renderToString) {
    try { return window.katex.renderToString(tex.trim(), { displayMode, throwOnError: false, strict: false }); } catch {}
  }
  return fallbackMath(tex);
}
window.__onKatexReady = () => {
  document.querySelectorAll('[data-tex]').forEach((el) => {
    el.innerHTML = renderMathTex(el.dataset.tex, el.dataset.display === '1');
  });
};

// ---- Smart Link / File / Image / Tailscale URL Classification ----
const LOCAL_ROOT_RE = /^(\/(?:home|tmp|mnt|var|opt|data|Users|root|srv|etc|workspace|work)\/|~\/)/;
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::(\d+))?(?:[/?#].*)?$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)(?:$|[?#])/i;
const MEDIA_EXT_RE = /\.(?:mp4|webm|mov|m4v|mkv|mp3|wav|ogg|m4a|pdf)(?:$|[?#])/i;
const CODE_FILE_RE = /^(?:file:\/\/\/[^\s"'`<>]+|(?:\/(?:home|tmp|mnt|var|opt|data|Users|root|srv)\/|~\/)[^\s"'`<>]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|#L?\d+(?:-L?\d+)?)?)$/;

function stripLineFrag(raw) {
  let clean = String(raw || '').trim();
  let lineStart = 0;
  let lineEnd = 0;
  const hi = clean.indexOf('#');
  if (hi >= 0) {
    const frag = clean.slice(hi + 1);
    const lm = frag.match(/^L?(\d+)(?:-L?(\d+))?$/i);
    if (lm) {
      clean = clean.slice(0, hi);
      lineStart = Number(lm[1]) || 0;
      lineEnd = Number(lm[2]) || lineStart;
    }
  }
  return { clean, lineStart, lineEnd };
}

function fileApiUrl(pathStr, cwd = '') {
  const { clean } = stripLineFrag(pathStr);
  const q = `path=${encodeURIComponent(clean)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`;
  return `/api/file?${q}`;
}

function classifyUrl(rawUrl, { cwd = '', isImage = false, resolveLocalUrl = null } = {}) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  if (/^file:\/\//i.test(s) || LOCAL_ROOT_RE.test(s)) {
    const { clean, lineStart, lineEnd } = stripLineFrag(s);
    if (typeof resolveLocalUrl === 'function') {
      const scoped = resolveLocalUrl(clean, { isImage, cwd });
      if (!scoped) return null;
      return {
        kind: 'scoped-asset',
        href: scoped,
        isImg: isImage || IMAGE_EXT_RE.test(clean),
      };
    }
    return {
      kind: 'file',
      href: fileApiUrl(clean, cwd),
      filePath: clean,
      cwd,
      lineStart,
      lineEnd,
      isImg: isImage || IMAGE_EXT_RE.test(clean),
      isMedia: MEDIA_EXT_RE.test(clean),
    };
  }
  if (LOOPBACK_URL_RE.test(s)) {
    return {
      kind: 'local-http',
      href: `/api/open-local?url=${encodeURIComponent(s)}`,
      rawUrl: s,
    };
  }
  if (/^(https?:\/\/|mailto:)/i.test(s)) {
    return { kind: 'external', href: s };
  }
  if (s.startsWith('#')) {
    return { kind: 'anchor', href: s };
  }
  // Scoped local resolver takes precedence for relative paths (e.g. Papers Tab asset sandbox)
  if (typeof resolveLocalUrl === 'function' && !/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('//')) {
    const { clean } = stripLineFrag(s);
    if (!clean || clean.startsWith('/api/')) return null;
    const scoped = resolveLocalUrl(clean, { isImage, cwd });
    if (!scoped) return null;
    return {
      kind: 'scoped-asset',
      href: scoped,
      isImg: isImage || IMAGE_EXT_RE.test(clean),
    };
  }
  // Relative file path when rendering with a known session/file cwd (e.g. docs/webmux.zh.md or ./plot.png)
  if (cwd && !/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('//')) {
    const { clean, lineStart, lineEnd } = stripLineFrag(s);
    if (clean && !clean.startsWith('/api/')) {
      return {
        kind: 'file',
        href: fileApiUrl(clean, cwd),
        filePath: clean,
        cwd,
        lineStart,
        lineEnd,
        isImg: isImage || IMAGE_EXT_RE.test(clean),
        isMedia: MEDIA_EXT_RE.test(clean),
      };
    }
  }
  if (s.startsWith('/') && !s.startsWith('//')) {
    return { kind: 'external', href: s };
  }
  return null;
}

function buildLinkHtml(labelHtml, info) {
  if (info.kind === 'scoped-asset') {
    const icon = info.isImg ? '🖼' : '📄';
    return `<a class="md-link md-paper-asset-link" href="${esc(info.href)}" target="_blank" rel="noopener noreferrer"><span class="md-link-ico">${icon}</span>${labelHtml}</a>`;
  }
  if (info.kind === 'file') {
    const icon = info.isImg ? '🖼' : info.isMedia ? '▶' : '📄';
    const lAttr = info.lineStart ? ` data-line-start="${info.lineStart}" data-line-end="${info.lineEnd || info.lineStart}"` : '';
    const cAttr = info.cwd ? ` data-file-cwd="${esc(info.cwd)}"` : '';
    return `<a class="md-link md-file-link" href="${esc(info.href)}" data-file-path="${esc(info.filePath)}"${cAttr}${lAttr} title="${esc(info.filePath)}"><span class="md-link-ico">${icon}</span>${labelHtml}</a>`;
  }
  if (info.kind === 'local-http') {
    return `<a class="md-link md-local-link" href="${esc(info.href)}" target="_blank" rel="noopener noreferrer" data-local-url="${esc(info.rawUrl)}" title="通过本机 / Tailscale 自动路由打开：${esc(info.rawUrl)}">${labelHtml}<span class="md-ts-tag">TS ↗</span></a>`;
  }
  if (info.kind === 'anchor') {
    return `<a class="md-link" href="${esc(info.href)}">${labelHtml}</a>`;
  }
  return `<a class="md-link" href="${esc(info.href)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
}

function buildImageHtml(alt, info) {
  const fAttr = info.kind === 'file' ? ` data-file-path="${esc(info.filePath)}"${info.cwd ? ` data-file-cwd="${esc(info.cwd)}"` : ''}` : ` data-img-src="${esc(info.href)}"`;
  return `<img class="md-img clickable-img" src="${esc(info.href)}" alt="${esc(alt)}"${fAttr} loading="lazy" title="点击放大预览" />`;
}

function splitTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|' && !inCode) { cur += '|'; i++; continue; }
    if (c === '`') { inCode = !inCode; cur += c; continue; }
    if (c === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSep(line) {
  const t = String(line || '').trim();
  if (!t.includes('|') || !t.includes('-')) return false;
  const cells = splitTableRow(t);
  return cells.length >= 1 && cells.every((c) => /^:?-+:?$/.test(c));
}

function renderMarkdown(raw, depth = 0, opts = {}) {
  const cwd = opts?.cwd || '';
  const resolveLocalUrl = typeof opts?.resolveLocalUrl === 'function' ? opts.resolveLocalUrl : null;
  const src = String(raw || '').replace(/\r\n/g, '\n').replace(/[\u0000\u0001]/g, '');
  const blocks = [];
  const stashBlock = (html) => { const id = blocks.length; blocks.push(html); return `\u0000BLOCK_${id}\u0000`; };

  // Fenced code blocks (``` or ~~~, including empty fences & trailing unclosed fence during streaming)
  let text = src.replace(/(^|\n)[ \t]*(```|~~~)([^\n]*)\n([\s\S]*?)(?:(?:^|\n)[ \t]*\2[ \t]*(?=\n|$)|$)/g, (_, lead, _fence, info, code) => {
    const id = blocks.length;
    const lang = String(info || '').trim().split(/\s+/)[0] || 'TEXT';
    return `${lead}${stashBlock(`<div class="code-frame"><div class="code-bar"><span>${esc(lang.toUpperCase())}</span><button type="button" class="code-copy" data-copy="${id}">COPY</button></div><pre data-code="${id}">${esc(code.replace(/\n$/, ''))}</pre></div>`)}`;
  });

  // Protect inline backtick code spans before extracting display math so `echo $$` is never mangled
  const codeSpans = [];
  text = text.replace(/``[^`\n]+?``|`[^`\n]+`/g, (m) => {
    const id = codeSpans.length;
    codeSpans.push(m);
    return `\u0001CS_${id}\u0001`;
  });
  const restoreCodeSpans = (s) => String(s ?? '').replace(/\u0001CS_(\d+)\u0001/g, (_, i) => codeSpans[Number(i)] ?? '');
  const isQuotedMath = (fullStr, offset, m) => {
    const lineStart = offset > 0 ? fullStr.lastIndexOf('\n', offset - 1) + 1 : 0;
    if (/^\s*>/.test(fullStr.slice(lineStart, offset))) return true;
    return /\n\s*>/.test(m);
  };
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m, tex, offset, fullStr) => {
    if (isQuotedMath(fullStr, offset, m)) return m;
    const rawTex = restoreCodeSpans(tex);
    return stashBlock(`<div class="math-block" data-tex="${esc(rawTex)}" data-display="1">${renderMathTex(rawTex, true)}</div>`);
  });
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (m, tex, offset, fullStr) => {
    if (isQuotedMath(fullStr, offset, m)) return m;
    const rawTex = restoreCodeSpans(tex);
    return stashBlock(`<div class="math-block" data-tex="${esc(rawTex)}" data-display="1">${renderMathTex(rawTex, true)}</div>`);
  });
  text = restoreCodeSpans(text);

  const renderInlineCode = (codeText) => {
    const trimmed = codeText.trim();
    if (CODE_FILE_RE.test(trimmed)) {
      const info = classifyUrl(trimmed, { cwd });
      if (info?.kind === 'file') {
        const lAttr = info.lineStart ? ` data-line-start="${info.lineStart}" data-line-end="${info.lineEnd || info.lineStart}"` : '';
        const cAttr = info.cwd ? ` data-file-cwd="${esc(info.cwd)}"` : '';
        return `<a class="md-code-file" href="${esc(info.href)}" data-file-path="${esc(info.filePath)}"${cAttr}${lAttr} title="点击打开文件：${esc(trimmed)}"><code class="inline">${esc(codeText)}</code></a>`;
      }
    }
    if (LOOPBACK_URL_RE.test(trimmed)) {
      const info = classifyUrl(trimmed, { cwd });
      if (info) return buildLinkHtml(`<code class="inline">${esc(codeText)}</code>`, info);
    }
    return `<code class="inline">${esc(codeText)}</code>`;
  };

  const inline = (line) => {
    const inlines = [];
    const stashIn = (html, raw = '') => {
      const i = inlines.length;
      inlines.push({ html, raw });
      return `\u0001IN_${i}\u0001`;
    };
    const restoreRaw = (str) => {
      let out = String(str ?? '');
      for (let pass = 0; pass < 3 && /\u0001IN_\d+\u0001/.test(out); pass++) {
        out = out.replace(/\u0001IN_(\d+)\u0001/g, (_, i) => inlines[Number(i)]?.raw ?? '');
      }
      return out;
    };
    let s = String(line || '')
      .replace(/``([^`\n]+?)``/g, (m, c) => stashIn(renderInlineCode(c.trim()), m))
      .replace(/`([^`\n]+)`/g, (m, c) => stashIn(renderInlineCode(c), m))
      .replace(/\\\((.+?)\\\)/g, (m, tex) => {
        const rawTex = restoreRaw(tex);
        return stashIn(`<span class="math-inline" data-tex="${esc(rawTex)}" data-display="0">${renderMathTex(rawTex, false)}</span>`, restoreRaw(m));
      })
      .replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, (m, tex) => {
        if (/^\s|\s$|^\d+$/.test(tex)) return m;
        const rawTex = restoreRaw(tex);
        return stashIn(`<span class="math-inline" data-tex="${esc(rawTex)}" data-display="0">${renderMathTex(rawTex, false)}</span>`, restoreRaw(m));
      })
      .replace(/!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g, (m, alt, angleUrl, bareUrl) => {
        const rawAlt = restoreRaw(alt);
        const rawUrl = restoreRaw(angleUrl ?? bareUrl);
        const info = classifyUrl(rawUrl, { cwd, isImage: true, resolveLocalUrl });
        return info ? stashIn(buildImageHtml(rawAlt, info), restoreRaw(m)) : m;
      })
      .replace(/\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g, (m, label, angleUrl, bareUrl) => {
        const rawUrl = restoreRaw(angleUrl ?? bareUrl);
        const info = classifyUrl(rawUrl, { cwd, resolveLocalUrl });
        if (!info) return m;
        const inner = esc(label).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
        return stashIn(buildLinkHtml(inner, info), restoreRaw(m));
      })
      // Auto-link bare https://, http://, and file:/// URLs in prose (including right after Chinese punctuation like ：，、)
      .replace(/(^|[\s(>（【：，、；「『《—])((?:https?:\/\/|file:\/\/\/)[^\s<>()'"`\]）】\u0000\u0001]+)/gi, (m, lead, rawUrl) => {
        let url = restoreRaw(rawUrl);
        let trail = '';
        while (/[.,;:!?。，；！？]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
        const info = classifyUrl(url, { cwd, resolveLocalUrl });
        if (!info) return m;
        return `${lead}${stashIn(buildLinkHtml(esc(url), info), url)}${trail}`;
      });
    s = esc(s)
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(?<![\w])__([^_\n]+?)__(?![\w])/g, '<strong>$1</strong>')
      .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')
      .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>')
      .replace(/(?<![\w])_([^_\n]+?)_(?![\w])/g, '<em>$1</em>');
    for (let pass = 0; pass < 3 && /\u0001IN_\d+\u0001/.test(s); pass++) {
      s = s.replace(/\u0001IN_(\d+)\u0001/g, (_, i) => inlines[Number(i)]?.html ?? '');
    }
    return s;
  };

  const lines = text.split('\n');
  const out = [];
  let para = [];
  const listStack = []; // { tag: 'ul'|'ol', indent: number }

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${para.map((l) => inline(l)).join('<br>')}</p>`);
    para = [];
  };
  const closeLists = (toIndent = -1) => {
    while (listStack.length && listStack[listStack.length - 1].indent > toIndent) {
      out.push(`</${listStack.pop().tag}>`);
    }
  };
  const isBlockStart = (idx) => {
    const ln = lines[idx];
    if (!ln || !ln.trim()) return true;
    if (/^\u0000BLOCK_(\d+)\u0000$/.test(ln.trim())) return true;
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(ln)) return true;
    if (/^(#{1,6})\s+/.test(ln)) return true;
    if (/^\s*>\s?/.test(ln)) return true;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(ln)) return true;
    if (idx + 1 < lines.length && ln.includes('|') && isTableSep(lines[idx + 1])) return true;
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const bm = trimmed.match(/^\u0000BLOCK_(\d+)\u0000$/);
    if (bm) { flushPara(); closeLists(); out.push(blocks[Number(bm[1])]); continue; }

    if (!trimmed) { flushPara(); closeLists(); continue; }

    // GFM Table: header row + alignment separator row + body rows
    if (i + 1 < lines.length && line.includes('|') && isTableSep(lines[i + 1])) {
      flushPara(); closeLists();
      const headers = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map((c) => {
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        return 'left';
      });
      const rows = [];
      let j = i + 2;
      while (j < lines.length) {
        const r = lines[j];
        if (!r.trim() || !r.includes('|') || /^\u0000BLOCK_\d+\u0000$/.test(r.trim())) break;
        rows.push(splitTableRow(r));
        j++;
      }
      const cols = Math.max(headers.length, aligns.length, ...rows.map((r) => r.length));
      const thHtml = Array.from({ length: cols }, (_, c) =>
        `<th style="text-align:${aligns[c] || 'left'}">${inline(headers[c] || '')}</th>`).join('');
      const tbHtml = rows.map((r) => `<tr>${Array.from({ length: cols }, (_, c) =>
        `<td style="text-align:${aligns[c] || 'left'}">${inline(r[c] || '')}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`);
      i = j - 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushPara(); closeLists();
      out.push('<hr class="md-hr" />');
      continue;
    }

    // Headings h1-h6
    const hm = line.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (hm) {
      flushPara(); closeLists();
      out.push(`<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`);
      continue;
    }

    // Multi-line Blockquote (supports nested Markdown)
    if (/^\s*>\s?/.test(line)) {
      flushPara(); closeLists();
      const qLines = [];
      let j = i;
      while (j < lines.length && /^\s*>\s?/.test(lines[j])) {
        qLines.push(lines[j].replace(/^\s*>\s?/, ''));
        j++;
      }
      const inner = depth < 3
        ? renderMarkdown(qLines.join('\n'), depth + 1, opts)
        : `<p>${qLines.map((l) => inline(l)).join('<br>')}</p>`;
      out.push(`<blockquote>${inner}</blockquote>`);
      i = j - 1;
      continue;
    }

    // Unordered, Task, or Ordered List (with indentation nesting)
    const ulm = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const olm = !ulm ? line.match(/^(\s*)(\d+)[.)]\s+(.*)$/) : null;
    if (ulm || olm) {
      flushPara();
      const indent = (ulm ? ulm[1] : olm[1]).replace(/\t/g, '  ').length;
      const tag = ulm ? 'ul' : 'ol';
      const content = ulm ? ulm[2] : olm[3];
      const startNum = olm ? Number(olm[2]) : 1;
      while (listStack.length && listStack[listStack.length - 1].indent > indent) {
        out.push(`</${listStack.pop().tag}>`);
      }
      const top = listStack[listStack.length - 1];
      if (!top || top.indent < indent) {
        out.push(tag === 'ol' && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`);
        listStack.push({ tag, indent });
      } else if (top.tag !== tag) {
        out.push(`</${listStack.pop().tag}>`);
        out.push(tag === 'ol' && startNum !== 1 ? `<ol start="${startNum}">` : `<${tag}>`);
        listStack.push({ tag, indent });
      }
      const task = ulm ? content.match(/^\[([ xX])\]\s+(.*)$/) : null;
      if (task) {
        const done = task[1].toLowerCase() === 'x';
        out.push(`<li class="md-task"><span class="md-chk${done ? ' done' : ''}">${done ? '✓' : ''}</span>${inline(task[2])}</li>`);
      } else {
        out.push(`<li>${inline(content)}</li>`);
      }
      continue;
    }

    // Inline block token inside normal line (safely escape/render surrounding text via inline())
    if (/\u0000BLOCK_\d+\u0000/.test(line)) {
      flushPara(); closeLists();
      const parts = line.split(/(\u0000BLOCK_\d+\u0000)/);
      const rendered = parts.map((seg) => {
        const m = seg.match(/^\u0000BLOCK_(\d+)\u0000$/);
        if (m) return blocks[Number(m[1])] ?? '';
        return seg.trim() ? `<p>${inline(seg.trim())}</p>` : '';
      }).join('');
      out.push(rendered);
      continue;
    }

    // Plain paragraph line
    closeLists();
    para.push(line);
    if (i + 1 < lines.length && isBlockStart(i + 1)) flushPara();
  }

  flushPara();
  closeLists();
  return out.join('');
}

// ---- DeepSeek Async Highlighting (TreeWalker skipping code & KaTeX) ----
const HL_BLOCK_SEL = 'p,li,div,h1,h2,h3,h4,h5,h6,td,th,blockquote,tr';

function hlWrap(root, quote, kind) {
  const q = String(quote || '').replace(/\s+/g, ' ').trim();
  if (!q) return false;
  const map = [];
  let txt = '';
  let sp = false;
  let lastBlock = null;
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('.code-frame,.math-block,.math-inline,.katex,mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  while (tw.nextNode()) {
    const n = tw.currentNode;
    const blk = n.parentElement?.closest(HL_BLOCK_SEL) || null;
    if (lastBlock && blk !== lastBlock && !sp && txt.length) {
      sp = true;
      txt += ' ';
      map.push(null);
    }
    lastBlock = blk;
    for (let i = 0; i < n.length; i++) {
      const c = n.data[i];
      if (/\s/.test(c)) { if (sp) continue; sp = true; txt += ' '; map.push([n, i]); }
      else { sp = false; txt += c; map.push([n, i]); }
    }
  }
  let startIdx = txt.indexOf(q);
  let endIdx = startIdx >= 0 ? startIdx + q.length : -1;
  // Fallback: whitespace-insensitive match so quotes spanning inline `code`/links/bold never miss.
  if (startIdx < 0) {
    const qNoSp = q.replace(/\s+/g, '');
    if (qNoSp.length >= 4) {
      const compactChars = [];
      const compactToOrig = [];
      for (let i = 0; i < txt.length; i++) {
        if (!/\s/.test(txt[i]) && map[i]) {
          compactChars.push(txt[i]);
          compactToOrig.push(i);
        }
      }
      const compactStr = compactChars.join('');
      const hit = compactStr.indexOf(qNoSp);
      if (hit >= 0) {
        startIdx = compactToOrig[hit];
        endIdx = compactToOrig[hit + qNoSp.length - 1] + 1;
      }
    }
  }
  if (startIdx < 0 || endIdx <= startIdx) return false;
  const parts = new Map();
  for (let i = startIdx; i < endIdx; i++) {
    const entry = map[i];
    if (!entry) continue;
    const [n, o] = entry;
    const p = parts.get(n);
    if (p) p[1] = o + 1;
    else parts.set(n, [o, o + 1]);
  }
  if (!parts.size) return false;
  let first = true;
  for (const [n, [a, b]] of parts) {
    if (n.parentElement?.closest('mark')) continue;
    try {
      const r = document.createRange();
      r.setStart(n, a); r.setEnd(n, b);
      const m = document.createElement('mark');
      m.className = `hk-${kind}${first ? ' first' : ''}`;
      first = false;
      r.surroundContents(m);
    } catch {}
  }
  return true;
}

function paintHighlightOnto(wrap, got) {
  if (!wrap || !got || wrap.dataset.hlDone) return;
  wrap.dataset.hlDone = '1';
  const badge = wrap.querySelector('.hl-status');
  if (badge) badge.textContent = got.source?.startsWith('deepseek') ? '· DEEPSEEK HL' : '';
  if (got.tldr && !wrap.querySelector('.tldr-box')) {
    const head = wrap.querySelector('.msg-bot-head');
    head?.insertAdjacentHTML('afterend', `<div class="tldr-box"><div class="tldr-head">PRTS // TL;DR EXECUTIVE SUMMARY</div>${renderMarkdown(got.tldr)}</div>`);
  }
  const body = wrap.querySelector('.msg-bot-body');
  if (body && got.marks?.length) {
    let wrapped = 0;
    for (const x of got.marks) if (hlWrap(body, x.q, x.k)) wrapped++;
    if (wrapped > 0) body.classList.add('has-hl');
  }
}

if (typeof window !== 'undefined') {
  window.FMUX_MD = { esc, renderMarkdown, renderMathTex, hlWrap, paintHighlightOnto, classifyUrl };
}
