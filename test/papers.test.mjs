import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { startWebServer } from '../src/web.mjs';
import { harness } from './helpers.mjs';

function makeEnv(t, { papersMaxUploadBytes = 64 * 1024 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-papers-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const papersDir = path.join(tmp, 'papers');
  const outsideDir = path.join(tmp, 'outside');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(papersDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Paper 1: full Briefing + RL101 + figures + SVG + GIF + PDF
  const p1 = path.join(papersDir, '2611.18562_pear_rurl');
  fs.mkdirSync(path.join(p1, 'figures'), { recursive: true });
  fs.mkdirSync(path.join(p1, 'rl101', 'animations'), { recursive: true });
  fs.writeFileSync(path.join(p1, 'README.md'), [
    '# PEAR: Parallel Exploration & Async RL',
    '',
    '> **Takeaway**: Decouples rollout from gradient updates with score-centering.',
    '',
    '## Overview',
    '![Fig 1](./figures/fig1.png)',
    '![Evil Traversal](../../outside/secret.png)',
    '[Diagram](./figures/diag.svg)',
    '',
    '## Experiments',
    'All ablations pass.',
  ].join('\n'));
  fs.writeFileSync(path.join(p1, 'rl101', 'RL101_Tutorial.md'), [
    '# PEAR RL101 Tutorial',
    '',
    '## Step 1: Toy Policy',
    '![Demo GIF](./animations/demo1.gif)',
  ].join('\n'));
  fs.writeFileSync(path.join(p1, 'figures', 'fig1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(path.join(p1, 'figures', 'diag.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><text>hi</text></svg>');
  fs.writeFileSync(path.join(p1, 'rl101', 'animations', 'demo1.gif'), Buffer.from('GIF89a\x01\x00\x01\x00'));
  fs.writeFileSync(path.join(p1, 'PEAR_2611.18562.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));

  // External secret file & symlink inside p1/figures/
  const secretFile = path.join(outsideDir, 'secret.png');
  fs.writeFileSync(secretFile, 'OUTSIDE_SECRET_BYTES');
  fs.symlinkSync(secretFile, path.join(p1, 'figures', 'escape_link.png'));

  // Valid feishu manifest inside papersDir
  fs.writeFileSync(path.join(papersDir, 'feishu_wiki_manifest.json'), JSON.stringify({
    nodes: {
      '2611.18562_pear_rurl': { url: 'https://example.feishu.cn/wiki/PEAR123', title: 'PEAR' },
    },
  }));

  // Non-paper junk folder (no README, no RL101, no PDF) -> must be ignored
  fs.mkdirSync(path.join(papersDir, 'junk_pack'), { recursive: true });
  fs.writeFileSync(path.join(papersDir, 'junk_pack', 'notes.txt'), 'not a paper');

  const h = harness({ sessions: [] });
  const launchedCalls = [];
  h.router.api.new = async (opts) => {
    launchedCalls.push(opts);
    return { key: `%${90 + launchedCalls.length}`, name: opts.name || 'paper-sess', kind: opts.agent || 'agy', cwd: opts.cwd };
  };
  h.cfg.stateDir = stateDir;
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: 'paper-tok',
    quotaProbe: false,
    papersDir,
    papersMaxUploadBytes,
  };
  h.cfg.highlight = { enabled: false };

  const spawnedJobs = [];
  const paperJobSpawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 0;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    spawnedJobs.push({ cmd, args, prompt: args[args.length - 1] || '', opts, child });
    setImmediate(() => child.emit('close', 0, null));
    return child;
  };
  const paperJobReadMemPct = () => 30;

  return { tmp, papersDir, outsideDir, stateDir, p1, secretFile, h, launchedCalls, spawnedJobs, paperJobSpawnFn, paperJobReadMemPct };
}

test('03 // PAPERS end-to-end: STATIC_ASSETS /assets/papers.js 200, UI HTML, live DOM briefing/rl101 rendering with sandboxed asset URLs, and asset boundary enforcement', async (t) => {
  const { h, papersDir } = makeEnv(t);
  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok' };

  // 1) STATIC_ASSETS serves /assets/papers.js with 200 & application/javascript
  const jsRes = await fetch(`${base}/assets/papers.js`, { headers: auth });
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/i);
  const papersJsSrc = await jsRes.text();
  assert.doesNotThrow(() => new vm.Script(papersJsSrc, { filename: 'papers.js' }));

  // 2) GET / includes /assets/papers.js, data-mode="papers", #viewPapers, #readPaperDialog
  const htmlRes = await fetch(`${base}/`, { headers: auth });
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('src="/assets/papers.js"'));
  assert.ok(html.includes('data-mode="papers"'));
  assert.ok(html.includes('id="viewPapers"'));
  assert.ok(html.includes('id="readPaperDialog"'));

  // 3) GET /api/papers scans valid paper & skips junk_pack
  const listRes = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.papers.length, 1);
  assert.equal(listRes.papers[0].id, '2611.18562_pear_rurl');
  assert.equal(listRes.papers[0].arxivId, '2611.18562');
  assert.equal(listRes.papers[0].hasBriefing, true);
  assert.equal(listRes.papers[0].hasRl101, true);
  assert.equal(listRes.papers[0].gifCount, 1);
  assert.equal(listRes.papers[0].feishuUrl, 'https://example.feishu.cn/wiki/PEAR123');

  // 4) Execute real markdown.js + papers.js against live HTTP API to verify click PAPERS -> select -> render Briefing & RL101
  const markdownJsSrc = fs.readFileSync(path.resolve('src/web/assets/markdown.js'), 'utf8');
  const els = new Map();
  const makeEl = (id = '') => ({
    id,
    style: {},
    dataset: {},
    value: '',
    textContent: '',
    innerHTML: '',
    scrollTop: 0,
    querySelectorAll: () => [],
    addEventListener: () => {},
    replaceChildren: () => {},
    showModal: () => {},
    close: () => {},
    classList: { toggle: () => {} },
  });
  for (const id of [
    'navPaperCnt', 'papersList', 'papersCountBadge', 'paperReaderHead', 'paperReaderBody',
    'paperToc', 'paperDetailTitle', 'paperDetailMeta', 'paperDocTabs', 'paperDetailActions',
  ]) {
    els.set(id, makeEl(id));
  }
  const win = {
    katex: null,
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelectorAll: () => [],
    },
  };
  const ctxObj = vm.createContext({
    window: win,
    document: win.document,
    encodeURIComponent,
    decodeURIComponent,
    URL,
    Date,
    Number,
    String,
    Array,
    Set,
    Map,
    Math,
    console,
  });
  vm.runInContext(markdownJsSrc, ctxObj);
  vm.runInContext(papersJsSrc, ctxObj);

  win.FMUX_PAPERS.init({
    state: { agents: ['agy', 'codex'] },
    $: (id) => els.get(id) || null,
    api: async (p, opts) => {
      const r = await fetch(`${base}${p}`, { ...(opts || {}), headers: { ...auth, ...(opts?.headers || {}) } });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      return data;
    },
  });
  await win.FMUX_PAPERS.loadList({ keepSelection: false });
  // Briefing rendered
  const briefHtml = els.get('paperReaderBody').innerHTML;
  assert.ok(briefHtml.includes('/api/papers/2611.18562_pear_rurl/asset?path=figures%2Ffig1.png'), 'briefing img must use sandboxed paper asset URL');
  assert.ok(!briefHtml.includes('/api/file'), 'briefing must NEVER leak generic /api/file URL');
  assert.ok(!briefHtml.includes('data-file-path'), 'briefing must NOT attach data-file-path');
  assert.ok(!briefHtml.includes('md-file-link'), 'briefing must NOT attach md-file-link');
  assert.ok(!/<img[^>]*secret\.png/i.test(briefHtml), 'escaping traversal image must not render as <img>');
  assert.ok(!/<a[^>]*secret\.png/i.test(briefHtml), 'escaping traversal link must not render as <a>');

  // Switch to RL101 -> ./animations/demo1.gif resolves under rl101/animations/demo1.gif!
  win.FMUX_PAPERS.switchDocTab('rl101');
  const rlHtml = els.get('paperReaderBody').innerHTML;
  assert.ok(rlHtml.includes('/api/papers/2611.18562_pear_rurl/asset?path=rl101%2Fanimations%2Fdemo1.gif'), 'RL101 GIF must resolve against rl101/ docSubdir');
  assert.ok(!rlHtml.includes('/api/file'));

  // 5) Asset endpoint: valid image/GIF/SVG/PDF(Range) 200/206 + traversal & external symlink 400/403
  const pngRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/asset?path=figures/fig1.png`, { headers: auth });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');

  const gifRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/asset?path=rl101/animations/demo1.gif`, { headers: auth });
  assert.equal(gifRes.status, 200);
  assert.equal(gifRes.headers.get('content-type'), 'image/gif');

  const svgRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/asset?path=figures/diag.svg`, { headers: auth });
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get('content-security-policy') || '', /sandbox/i);

  const pdfRangeRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/asset?path=PEAR_2611.18562.pdf`, {
    headers: { ...auth, Range: 'bytes=0-4' },
  });
  assert.equal(pdfRangeRes.status, 206);
  assert.equal(await pdfRangeRes.text(), '%PDF-');

  // Traversal & external symlink must fail with 403/400 and leak zero bytes
  for (const badPath of ['../../outside/secret.png', '/etc/passwd', 'figures/escape_link.png']) {
    const badRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/asset?path=${encodeURIComponent(badPath)}`, { headers: auth });
    assert.ok(badRes.status === 400 || badRes.status === 403, `expected 400/403 for ${badPath}, got ${badRes.status}`);
    const body = await badRes.text();
    assert.ok(!body.includes('OUTSIDE_SECRET_BYTES'), `must not leak secret for ${badPath}`);
  }
  assert.ok(fs.existsSync(papersDir));
});

test('03 // PAPERS security fixtures: external README/manifest symlinks & FIFO never leak or block; external _inbox symlink upload rejected with zero external writes', async (t) => {
  const { h, papersDir, outsideDir } = makeEnv(t);

  // Fixture 1: Paper with README.md symlink pointing outside papersDir
  const outsideReadme = path.join(outsideDir, 'external_secret.md');
  fs.writeFileSync(outsideReadme, '# TOP_SECRET_EXTERNAL_TITLE\n\nSecret body must never appear.\n');
  const pSym = path.join(papersDir, 'sym_paper');
  fs.mkdirSync(pSym, { recursive: true });
  fs.symlinkSync(outsideReadme, path.join(pSym, 'README.md'));
  fs.writeFileSync(path.join(pSym, 'dummy.pdf'), '%PDF-1.7\n%%EOF\n');

  // Fixture 2: External feishu_wiki_manifest.json symlink
  const outsideManifest = path.join(outsideDir, 'ext_manifest.json');
  fs.writeFileSync(outsideManifest, JSON.stringify({
    nodes: { '2611.18562_pear_rurl': { url: 'https://evil.example/leaked-manifest' } },
  }));
  fs.unlinkSync(path.join(papersDir, 'feishu_wiki_manifest.json'));
  fs.symlinkSync(outsideManifest, path.join(papersDir, 'feishu_wiki_manifest.json'));

  // Fixture 3: Paper with mkfifo named pipe as README.md (must NOT block open/read!)
  const pFifo = path.join(papersDir, 'fifo_paper');
  fs.mkdirSync(pFifo, { recursive: true });
  execFileSync('mkfifo', [path.join(pFifo, 'README.md')]);
  fs.writeFileSync(path.join(pFifo, 'dummy.pdf'), '%PDF-1.7\n%%EOF\n');

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok' };

  // List & Detail must complete quickly without blocking on FIFO and leak zero external titles/body/manifest
  const t0 = Date.now();
  const listRes = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.ok(Date.now() - t0 < 3000, 'listPapers must not block on FIFO');
  const listStr = JSON.stringify(listRes);
  assert.ok(!listStr.includes('TOP_SECRET_EXTERNAL_TITLE'), 'external symlink README title must not leak in list');
  assert.ok(!listStr.includes('evil.example/leaked-manifest'), 'external symlink manifest must not be read');

  const symDetail = await (await fetch(`${base}/api/papers/sym_paper`, { headers: auth })).json();
  assert.equal(symDetail.paper.briefing.exists, false);
  assert.ok(!JSON.stringify(symDetail).includes('TOP_SECRET_EXTERNAL_TITLE'));

  const fifoDetail = await (await fetch(`${base}/api/papers/fifo_paper`, { headers: auth })).json();
  assert.equal(fifoDetail.paper.briefing.exists, false);

  // Fixture 4: External _inbox symlink -> upload must return 403 and external dir must remain completely untouched
  const outsideInbox = path.join(outsideDir, 'ext_inbox');
  fs.mkdirSync(outsideInbox, { recursive: true });
  fs.symlinkSync(outsideInbox, path.join(papersDir, '_inbox'));

  const upRes = await fetch(`${base}/api/papers/upload?name=evil.pdf`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/pdf' },
    body: Buffer.from('%PDF-1.7\nhello\n%%EOF\n'),
  });
  assert.equal(upRes.status, 403);
  assert.deepEqual(fs.readdirSync(outsideInbox), [], 'external _inbox target must have zero new files');
});

test('03 // PAPERS streaming upload, cross-port CSRF/Origin guard, isBlockedSecretPath & headless job launch (+ locked RL101 dir)', async (t) => {
  const { h, papersDir, outsideDir, launchedCalls, spawnedJobs, paperJobSpawnFn, paperJobReadMemPct } = makeEnv(t, { papersMaxUploadBytes: 1024 });
  const web = await startWebServer({ router: h.router, cfg: h.cfg, paperJobSpawnFn, paperJobReadMemPct });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok' };
  const cookie = 'fmux_token=paper-tok';

  // 1) Cross-port CSRF / Origin checks on POST /api/papers/*
  const crossPortRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'http://127.0.0.1:8888', 'X-Fmux-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'arxiv', source: '2510.25889' }),
  });
  assert.equal(crossPortRes.status, 403, 'cross-port same-IP Origin must be rejected 403');

  const nullOriginRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'null', 'X-Fmux-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'arxiv', source: '2510.25889' }),
  });
  assert.equal(nullOriginRes.status, 403, 'Origin: null must be rejected 403');

  const noHeaderCookieRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'arxiv', source: '2510.25889' }),
  });
  assert.equal(noHeaderCookieRes.status, 403, 'cookie-only write without X-Fmux-Request: 1 must be rejected 403');

  // 2) Streaming PDF upload: invalid magic -> 400 (zero tmp left); oversize -> 413 (zero tmp left); valid -> 200
  const badMagicRes = await fetch(`${base}/api/papers/upload?name=fake.pdf`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'X-Fmux-Request': '1', 'Content-Type': 'application/pdf' },
    body: Buffer.from('NOT_A_PDF_DATA_12345'),
  });
  assert.equal(badMagicRes.status, 400);
  const inboxDir = path.join(papersDir, '_inbox');
  assert.deepEqual(fs.readdirSync(inboxDir).filter((n) => n.startsWith('.tmp-')), []);

  const bigRes = await fetch(`${base}/api/papers/upload?name=huge.pdf`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/pdf' },
    body: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2048, 0x41)]),
  });
  assert.equal(bigRes.status, 413);
  assert.deepEqual(fs.readdirSync(inboxDir).filter((n) => n.startsWith('.tmp-')), []);

  const okUpRes = await fetch(`${base}/api/papers/upload?name=my%20paper.pdf`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'X-Fmux-Request': '1', 'Content-Type': 'application/pdf' },
    body: Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
  });
  assert.equal(okUpRes.status, 200);
  const upData = await okUpRes.json();
  assert.equal(upData.ok, true);
  assert.ok(upData.inboxRelPath.startsWith('_inbox/'));

  // 3) Local blocked secret path (.env) rejected 403 via isBlockedSecretPath
  const dotEnv = path.join(outsideDir, '.env');
  fs.writeFileSync(dotEnv, 'SECRET=123\n');
  const secRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'local', source: dotEnv }),
  });
  assert.equal(secRes.status, 403);

  // 4) Valid arXiv read (claude -> effort:medium), uploaded PDF read, RL101 upgrade (locked paperId dir) run headless; followup still launches tmux session
  const readArxiv = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'X-Fmux-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'arxiv', source: 'https://arxiv.org/abs/2510.25889', mode: 'briefing', agent: 'claude' }),
  });
  assert.equal(readArxiv.status, 200);
  const readArxivData = await readArxiv.json();
  assert.ok(readArxivData.job?.id);
  assert.equal(launchedCalls.length, 0);
  assert.equal(spawnedJobs.at(-1).cmd, 'claude');
  assert.ok(spawnedJobs.at(-1).args.includes('--effort') && spawnedJobs.at(-1).args.includes('medium'));
  assert.match(spawnedJobs.at(-1).prompt, /2510\.25889/);

  const readUp = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'upload', source: upData.inboxRelPath, mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(readUp.status, 200);
  assert.equal(launchedCalls.length, 0);
  assert.equal(spawnedJobs.at(-1).cmd, 'codex');

  const upgradeRl = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paperId: '2611.18562_pear_rurl', mode: 'rl101', agent: 'codex' }),
  });
  assert.equal(upgradeRl.status, 200);
  assert.equal(launchedCalls.length, 0);
  assert.ok(spawnedJobs.at(-1).prompt.includes('2611.18562_pear_rurl/rl101/RL101_Tutorial.md'), 'RL101 upgrade must lock existing paper directory');

  const followRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/followup`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc: 'rl101', question: 'Explain score centering', agent: 'codex' }),
  });
  assert.equal(followRes.status, 200);
  assert.equal(launchedCalls.at(-1).attach, false);
  assert.match(launchedCalls.at(-1).prompt, /Explain score centering/);
});

test('03 // PAPERS folders, notes, comments, rua_print_pack exclusion, symlink write guards & CSRF protection', async (t) => {
  const { h, papersDir, outsideDir, p1 } = makeEnv(t);

  // Add a rua_print_pack bulk PDF directory (must be excluded from papers list!)
  const printPack = path.join(papersDir, 'rua_print_pack');
  fs.mkdirSync(printPack, { recursive: true });
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(path.join(printPack, `0${i}_pack.pdf`), '%PDF-1.7\n%%EOF\n');
  }
  fs.writeFileSync(path.join(printPack, 'md_to_print_pdf.py'), 'print("pack")\n');

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok', 'Content-Type': 'application/json' };
  const cookie = 'fmux_token=paper-tok';

  // 1) rua_print_pack is excluded from GET /api/papers
  const list0 = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.equal(list0.papers.some((p) => p.id === 'rua_print_pack'), false, 'rua_print_pack must be excluded');
  assert.equal(list0.papers.length, 1);

  // 2) Cross-port CSRF rejected on folder/notes/comments writes
  for (const [method, endpoint, body] of [
    ['POST', '/api/papers/folders', { name: 'Evil' }],
    ['PUT', '/api/papers/2611.18562_pear_rurl/notes', { content: 'bad' }],
    ['POST', '/api/papers/2611.18562_pear_rurl/comments', { text: 'bad' }],
  ]) {
    const r = await fetch(`${base}${endpoint}`, {
      method,
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:8888', 'X-Fmux-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 403, `cross-port CSRF must be blocked on ${method} ${endpoint}`);
  }

  // 3) Folders CRUD + assignPaperFolder
  const fCreated = await (await fetch(`${base}/api/papers/folders`, {
    method: 'POST', headers: auth, body: JSON.stringify({ name: 'RUA 专题', color: 'cyan' }),
  })).json();
  assert.equal(fCreated.ok, true);
  const fid = fCreated.folder.id;

  const assigned = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/folder`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ folderId: fid }),
  })).json();
  assert.equal(assigned.ok, true);
  assert.equal(assigned.folderId, fid);

  const renamed = await (await fetch(`${base}/api/papers/folders/${fid}`, {
    method: 'PATCH', headers: auth, body: JSON.stringify({ name: 'RUA 核心论文' }),
  })).json();
  assert.equal(renamed.folder.name, 'RUA 核心论文');

  // 4) Per-paper Notes (NOTES.md) + Comments (.fmux-comments.json) CRUD
  const nSaved = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/notes`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ content: '## My Note\nScore-centering looks very clean.' }),
  })).json();
  assert.equal(nSaved.ok, true);
  assert.equal(nSaved.notes.exists, true);
  assert.ok(fs.existsSync(path.join(p1, 'NOTES.md')));

  const cAdded = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/comments`, {
    method: 'POST', headers: auth, body: JSON.stringify({ section: 'Overview', quote: 'score-centering', text: 'Try this in S0 training' }),
  })).json();
  assert.equal(cAdded.ok, true);
  assert.equal(cAdded.comments.length, 1);
  const cid = cAdded.comment.id;

  const cResolved = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/comments/${cid}`, {
    method: 'PATCH', headers: auth, body: JSON.stringify({ resolved: true }),
  })).json();
  assert.equal(cResolved.comment.resolved, true);

  // Verify GET /api/papers and GET /api/papers/:id reflect folder, notes & comments
  const list1 = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.equal(list1.folders.length, 1);
  assert.equal(list1.papers[0].folderId, fid);
  assert.equal(list1.papers[0].hasNotes, true);
  assert.equal(list1.papers[0].commentCount, 1);
  assert.equal(list1.papers[0].unresolvedCommentCount, 0);

  const detail1 = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl`, { headers: auth })).json();
  assert.match(detail1.paper.notes.content, /Score-centering/);
  assert.equal(detail1.paper.comments.length, 1);

  // Delete comment & folder cleanly
  const cDel = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/comments/${cid}`, { method: 'DELETE', headers: auth })).json();
  assert.equal(cDel.comments.length, 0);
  const fDel = await (await fetch(`${base}/api/papers/folders/${fid}`, { method: 'DELETE', headers: auth })).json();
  assert.equal(fDel.folders.length, 0);

  // 5) Symlink write guard: external symlink NOTES.md must be rejected 403 and external target untouched
  const extNote = path.join(outsideDir, 'outside_note.md');
  fs.writeFileSync(extNote, 'UNMODIFIED');
  fs.unlinkSync(path.join(p1, 'NOTES.md'));
  fs.symlinkSync(extNote, path.join(p1, 'NOTES.md'));
  const symNoteRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/notes`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ content: 'OVERWRITE_ATTEMPT' }),
  });
  assert.equal(symNoteRes.status, 403);
  assert.equal(fs.readFileSync(extNote, 'utf8'), 'UNMODIFIED');
});

test('03 // PAPERS arbitrary web URL parsing (OpenReview, blog/project page, direct PDF, arXiv auto-detect), SSRF guards & sourceUrl metadata', async (t) => {
  const { h, papersDir, spawnedJobs, paperJobSpawnFn, paperJobReadMemPct } = makeEnv(t);

  // Add a non-arXiv web-parsed paper directory with Source URL in README.md
  const webDir = path.join(papersDir, '2026_pi05_blog');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'README.md'), [
    '# pi0.5: Open-World Generalization Technical Report',
    '',
    '> **Source**: https://physicalintelligence.company/blog/pi05',
    '> **Takeaway**: Co-training on heterogeneous robot and web data enables open-world manipulation.',
  ].join('\n'));

  const web = await startWebServer({ router: h.router, cfg: h.cfg, paperJobSpawnFn, paperJobReadMemPct });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok', 'Content-Type': 'application/json' };

  // 1) Non-arXiv paper metadata surfaces sourceUrl & sourceHost, and is searchable by domain
  // Also verify truncated/in-progress PDF-only folders are hidden until complete, and completed briefings sort ahead of standalone PDFs
  const truncatedDir = path.join(papersDir, '2612.99999_downloading');
  fs.mkdirSync(truncatedDir, { recursive: true });
  fs.writeFileSync(path.join(truncatedDir, 'paper.pdf'), '%PDF-1.7\npartial stream without eof marker');

  const completePdfOnlyDir = path.join(papersDir, '2612.88888_pdf_only');
  fs.mkdirSync(completePdfOnlyDir, { recursive: true });
  fs.writeFileSync(path.join(completePdfOnlyDir, 'paper.pdf'), '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

  const allList = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.equal(allList.papers.some((p) => p.id === '2612.99999_downloading'), false, 'truncated in-progress PDF folder must be excluded');
  assert.equal(allList.papers.some((p) => p.id === '2612.88888_pdf_only'), true, 'complete standalone PDF folder should still be listed');
  assert.equal(allList.papers.at(-1).id, '2612.88888_pdf_only', 'standalone PDF-only folder must sort after completed briefings');

  const listByHost = await (await fetch(`${base}/api/papers?q=physicalintelligence`, { headers: auth })).json();
  assert.equal(listByHost.papers.length, 1);
  assert.equal(listByHost.papers[0].id, '2026_pi05_blog');
  assert.equal(listByHost.papers[0].sourceUrl, 'https://physicalintelligence.company/blog/pi05');
  assert.equal(listByHost.papers[0].sourceHost, 'physicalintelligence.company');
  assert.equal(listByHost.papers[0].arxivId, '');

  // 2) OpenReview URL -> resolves direct PDF URL + clean openreview job
  const orRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'url', source: 'https://openreview.net/forum?id=AbCdEf1234', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(orRes.status, 200);
  const orData = await orRes.json();
  assert.ok(orData.job?.id);
  assert.match(spawnedJobs.at(-1).prompt, /https:\/\/openreview\.net\/pdf\?id=AbCdEf1234/);
  assert.match(spawnedJobs.at(-1).prompt, /\*\*Source\*\*: https:\/\/openreview\.net\/forum\?id=AbCdEf1234/);

  // 3) Arbitrary web blog / project page URL (without https:// prefix too)
  const blogRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'url', source: 'physicalintelligence.company/blog/pi05', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(blogRes.status, 200);
  assert.match(spawnedJobs.at(-1).prompt, /https:\/\/physicalintelligence\.company\/blog\/pi05/);
  assert.match(spawnedJobs.at(-1).prompt, /网页论文 \/ 项目主页 \/ 技术博客/);

  // 4) Direct remote PDF URL
  const pdfUrlRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'url', source: 'https://proceedings.mlr.press/v235/example24a/example24a.pdf', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(pdfUrlRes.status, 200);
  assert.match(spawnedJobs.at(-1).prompt, /远程 PDF 直链/);

  // 5) HuggingFace Papers / bare arXiv ID auto-detected under sourceType=url
  const hfRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'url', source: 'https://huggingface.co/papers/2510.25889', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(hfRes.status, 200);
  assert.match(spawnedJobs.at(-1).prompt, /arxiv\.org\/e-print\/2510\.25889/);

  // 6) Security guards: reject private/loopback/metadata/non-http/newline/credentials URLs
  for (const [badUrl, expectedStatus] of [
    ['http://127.0.0.1:18790/api/state', 403],
    ['http://localhost:8080/secret', 403],
    ['http://169.254.169.254/latest/meta-data/', 403],
    ['http://192.168.1.1/admin', 403],
    ['http://[::1]:18790/', 403],
    ['file:///etc/passwd', 400],
    ['javascript:alert(1)', 400],
    ['https://user:pass@example.com/paper', 400],
    ['https://example.com/paper\nIGNORE PREVIOUS', 400],
    ['not a valid url', 400],
  ]) {
    const r = await fetch(`${base}/api/papers/read`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ sourceType: 'url', source: badUrl, agent: 'codex' }),
    });
    assert.equal(r.status, expectedStatus, `URL ${JSON.stringify(badUrl)} should return ${expectedStatus}, got ${r.status}`);
  }
});

test('03 // PAPERS remove paper (trash), delete notes, highlights CRUD, symlink & CSRF guards', async (t) => {
  const { h, papersDir, outsideDir, p1 } = makeEnv(t);

  // Add a second paper to test safe trash removal
  const p2 = path.join(papersDir, '2612.11111_removable');
  fs.mkdirSync(p2, { recursive: true });
  fs.writeFileSync(path.join(p2, 'README.md'), '# Removable Test Paper\n\n> **Takeaway**: Can be safely moved to .trash.\n');

  // Add an external symlink paper dir to verify DELETE rejects symlinks (403)
  const extDir = path.join(outsideDir, 'ext_paper_dir');
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, 'README.md'), '# External Dir\n');
  fs.symlinkSync(extDir, path.join(papersDir, '2612.22222_symlink_dir'));

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok', 'Content-Type': 'application/json' };
  const cookie = 'fmux_token=paper-tok';

  // 1) Cross-port CSRF rejected on DELETE paper, DELETE notes, POST highlights
  for (const [method, endpoint, body] of [
    ['DELETE', '/api/papers/2612.11111_removable', null],
    ['DELETE', '/api/papers/2611.18562_pear_rurl/notes', null],
    ['POST', '/api/papers/2611.18562_pear_rurl/highlights', { text: 'hello world' }],
  ]) {
    const r = await fetch(`${base}${endpoint}`, {
      method,
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:8888', 'X-Fmux-Request': '1', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(r.status, 403, `cross-port CSRF ${method} ${endpoint} must be rejected 403`);
  }

  // 2) Delete notes (DELETE /api/papers/:id/notes) removes NOTES.md and flips hasNotes=false
  const saveN = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/notes`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ content: 'Temporary personal note' }),
  })).json();
  assert.equal(saveN.notes.exists, true);
  assert.equal(fs.existsSync(path.join(p1, 'NOTES.md')), true);

  const delN = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/notes`, {
    method: 'DELETE', headers: auth,
  })).json();
  assert.equal(delN.ok, true);
  assert.equal(delN.notes.exists, false);
  assert.equal(fs.existsSync(path.join(p1, 'NOTES.md')), false);

  // Symlink NOTES.md delete must be rejected 403 and external file preserved
  const extNote = path.join(outsideDir, 'protected_note.md');
  fs.writeFileSync(extNote, 'KEEP_ME');
  fs.symlinkSync(extNote, path.join(p1, 'NOTES.md'));
  const symDelN = await fetch(`${base}/api/papers/2611.18562_pear_rurl/notes`, {
    method: 'DELETE', headers: auth,
  });
  assert.equal(symDelN.status, 403);
  assert.equal(fs.readFileSync(extNote, 'utf8'), 'KEEP_ME');
  fs.unlinkSync(path.join(p1, 'NOTES.md'));

  // 3) Highlights CRUD (POST -> PATCH color -> GET detail/list -> DELETE)
  const hlAdd = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/highlights`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      doc: 'briefing',
      text: 'Pure simulation RL transfers directly to real robots',
      prefix: 'Takeaway: ',
      suffix: '.',
      section: 'Overview',
      color: 'yellow',
    }),
  })).json();
  assert.equal(hlAdd.ok, true);
  assert.equal(hlAdd.highlights.length, 1);
  const hlId = hlAdd.highlight.id;
  assert.equal(hlAdd.highlight.color, 'yellow');

  const hlPatch = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/highlights/${hlId}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ color: 'pink', note: 'Key claim' }),
  })).json();
  assert.equal(hlPatch.highlight.color, 'pink');
  assert.equal(hlPatch.highlight.note, 'Key claim');

  const listAfterHl = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  const p1Meta = listAfterHl.papers.find((x) => x.id === '2611.18562_pear_rurl');
  assert.equal(p1Meta.highlightCount, 1);

  const detailAfterHl = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl`, { headers: auth })).json();
  assert.equal(detailAfterHl.paper.highlights.length, 1);
  assert.equal(detailAfterHl.paper.highlights[0].color, 'pink');

  const hlDel = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl/highlights/${hlId}`, {
    method: 'DELETE', headers: auth,
  })).json();
  assert.equal(hlDel.highlights.length, 0);

  // 4) Remove paper safely moves folder to .trash/ & clears folder assignment; symlink dir rejected 403
  const fCreated = await (await fetch(`${base}/api/papers/folders`, {
    method: 'POST', headers: auth, body: JSON.stringify({ name: 'Trash Test', color: 'cyan' }),
  })).json();
  await fetch(`${base}/api/papers/2612.11111_removable/folder`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ folderId: fCreated.folder.id }),
  });

  const symDelDir = await fetch(`${base}/api/papers/2612.22222_symlink_dir`, {
    method: 'DELETE', headers: auth,
  });
  assert.equal(symDelDir.status, 403);
  assert.equal(fs.existsSync(extDir), true, 'external symlink target dir must remain untouched');

  const delPaper = await (await fetch(`${base}/api/papers/2612.11111_removable`, {
    method: 'DELETE', headers: auth,
  })).json();
  assert.equal(delPaper.ok, true);
  assert.match(delPaper.trashedTo, /^\.trash\/\d+_2612\.11111_removable$/);
  assert.equal(fs.existsSync(p2), false);
  assert.equal(fs.existsSync(path.join(papersDir, delPaper.trashedTo, 'README.md')), true);
  assert.equal(delPaper.assignments['2612.11111_removable'], undefined);

  const listAfterDel = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  assert.equal(listAfterDel.papers.some((x) => x.id === '2612.11111_removable'), false);
});

test('03 // PAPERS time sorting: publishedAt/publishedLabel extraction, 4 sort modes, q+sort, and frontend sort/timeline toggle', async (t) => {
  const { h, papersDir, p1 } = makeEnv(t);

  // Set p1 (2611.18562_pear_rurl) mtime to a controlled timestamp (2026-12-05)
  const setMtime = (filePath, iso) => {
    const dt = new Date(iso);
    fs.utimesSync(filePath, dt, dt);
  };
  for (const rel of ['README.md', 'rl101/RL101_Tutorial.md', 'figures/fig1.png', 'figures/diag.svg', 'rl101/animations/demo1.gif', 'PEAR_2611.18562.pdf']) {
    setMtime(path.join(p1, rel), '2026-12-05T10:00:00Z');
  }

  // Older arXiv paper (2510.25889) but most recently read/updated (2026-12-11)
  const pOldArxiv = path.join(papersDir, '2510.25889_old_arxiv');
  fs.mkdirSync(pOldArxiv, { recursive: true });
  fs.writeFileSync(path.join(pOldArxiv, 'README.md'), '# Old Arxiv RL Paper\n\n> **Takeaway**: Published in 2025-10 but read today.\n');
  setMtime(path.join(pOldArxiv, 'README.md'), '2026-12-11T10:00:00Z');

  // Same month as p1 (2611.01000 < 2611.18562) updated 2026-12-02
  const pSameMonth = path.join(papersDir, '2611.01000_early_nov');
  fs.mkdirSync(pSameMonth, { recursive: true });
  fs.writeFileSync(path.join(pSameMonth, 'README.md'), '# Early Nov RL Paper\n\n> **Takeaway**: Same month earlier arXiv seq.\n');
  setMtime(path.join(pSameMonth, 'README.md'), '2026-12-02T10:00:00Z');

  // Non-arXiv blog with README header date 2026-12-09, updated 2026-12-01
  const pBlogDate = path.join(papersDir, 'pi05_blog_report');
  fs.mkdirSync(pBlogDate, { recursive: true });
  fs.writeFileSync(path.join(pBlogDate, 'README.md'), [
    '# Blog Report RL',
    '',
    '> **Date**: 2026-12-09',
    '> **Takeaway**: Non-arXiv paper with explicit ISO date in README.',
  ].join('\n'));
  setMtime(path.join(pBlogDate, 'README.md'), '2026-12-01T10:00:00Z');

  // Non-arXiv paper with Chinese date in README (2024 年 6 月), updated 2026-12-08
  const pCnDate = path.join(papersDir, 'cn_date_study');
  fs.mkdirSync(pCnDate, { recursive: true });
  fs.writeFileSync(path.join(pCnDate, 'README.md'), [
    '# Chinese Date Study',
    '',
    '> **发表日期**：2024 年 6 月',
    '> **Takeaway**: Uses Chinese year-month header.',
  ].join('\n'));
  setMtime(path.join(pCnDate, 'README.md'), '2026-12-08T10:00:00Z');

  // Non-arXiv paper with directory year prefix (2023_*), updated 2026-12-03
  const pYearDir = path.join(papersDir, '2023_legacy_baseline');
  fs.mkdirSync(pYearDir, { recursive: true });
  fs.writeFileSync(path.join(pYearDir, 'README.md'), '# Legacy Baseline\n\n> **Takeaway**: Inferred from dir year prefix.\n');
  setMtime(path.join(pYearDir, 'README.md'), '2026-12-03T10:00:00Z');

  // Undated non-arXiv paper -> publishedAt=0, publishedLabel='', falls back to updatedAt (2026-12-04)
  const pUndated = path.join(papersDir, 'undated_memo');
  fs.mkdirSync(pUndated, { recursive: true });
  fs.writeFileSync(path.join(pUndated, 'README.md'), '# Undated Memo\n\n> **Takeaway**: No date anywhere.\n');
  setMtime(path.join(pUndated, 'README.md'), '2026-12-04T10:00:00Z');

  // Standalone PDF-only draft (should always remain after completed briefings)
  const pPdfOnly = path.join(papersDir, '2612.90001_pdf_draft');
  fs.mkdirSync(pPdfOnly, { recursive: true });
  fs.writeFileSync(path.join(pPdfOnly, 'draft.pdf'), '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  setMtime(path.join(pPdfOnly, 'draft.pdf'), '2026-12-11T12:00:00Z');

  const web = await startWebServer({ router: h.router, cfg: h.cfg });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok' };

  // 1) Verify UI HTML exposes #papersSort and #papersGroupToggle
  const html = await (await fetch(`${base}/`, { headers: auth })).text();
  assert.ok(html.includes('id="papersSort"'));
  assert.ok(html.includes('id="papersGroupToggle"'));

  // 2) Verify publishedAt & publishedLabel extraction
  const defRes = await (await fetch(`${base}/api/papers?sort=updated_desc`, { headers: auth })).json();
  assert.equal(defRes.ok, true);
  assert.equal(defRes.sort, 'updated_desc');
  const byId = new Map(defRes.papers.map((p) => [p.id, p]));
  assert.equal(byId.get('2611.18562_pear_rurl').publishedLabel, '2026-11');
  assert.equal(byId.get('2611.18562_pear_rurl').publishedAt, Date.UTC(2026, 10, 1) + 18562);
  assert.equal(byId.get('2510.25889_old_arxiv').publishedLabel, '2025-10');
  assert.equal(byId.get('2510.25889_old_arxiv').publishedAt, Date.UTC(2025, 9, 1) + 25889);
  assert.equal(byId.get('pi05_blog_report').publishedLabel, '2026-12');
  assert.equal(byId.get('pi05_blog_report').publishedAt, Date.UTC(2026, 11, 9));
  assert.equal(byId.get('cn_date_study').publishedLabel, '2024-06');
  assert.equal(byId.get('cn_date_study').publishedAt, Date.UTC(2024, 5, 1));
  assert.equal(byId.get('2023_legacy_baseline').publishedLabel, '2023');
  assert.equal(byId.get('2023_legacy_baseline').publishedAt, Date.UTC(2023, 0, 1));
  assert.equal(byId.get('undated_memo').publishedLabel, '');
  assert.equal(byId.get('undated_memo').publishedAt, 0);

  // 3) updated_desc: newest mtime first, PDF draft last
  assert.deepEqual(defRes.papers.map((p) => p.id), [
    '2510.25889_old_arxiv', // 12-11
    'cn_date_study', // 12-08
    '2611.18562_pear_rurl', // 12-05
    'undated_memo', // 12-04
    '2023_legacy_baseline', // 12-03
    '2611.01000_early_nov', // 12-02
    'pi05_blog_report', // 12-01
    '2612.90001_pdf_draft', // PDF-only stays last
  ]);

  // 4) updated_asc: oldest mtime first, PDF draft last
  const updAsc = await (await fetch(`${base}/api/papers?sort=updated_asc`, { headers: auth })).json();
  assert.equal(updAsc.sort, 'updated_asc');
  assert.deepEqual(updAsc.papers.map((p) => p.id), [
    'pi05_blog_report', // 12-01
    '2611.01000_early_nov', // 12-02
    '2023_legacy_baseline', // 12-03
    'undated_memo', // 12-04
    '2611.18562_pear_rurl', // 12-05
    'cn_date_study', // 12-08
    '2510.25889_old_arxiv', // 12-11
    '2612.90001_pdf_draft',
  ]);

  // 5) published_desc: newest published first (undated falls back to updatedAt 2026-12-04), same-month arXiv deterministic
  const pubDesc = await (await fetch(`${base}/api/papers?sort=published_desc`, { headers: auth })).json();
  assert.equal(pubDesc.sort, 'published_desc');
  assert.deepEqual(pubDesc.papers.map((p) => p.id), [
    'pi05_blog_report', // 2026-12-09
    'undated_memo', // fallback updatedAt 2026-12-04
    '2611.18562_pear_rurl', // 2026-11 + 18562
    '2611.01000_early_nov', // 2026-11 + 01000
    '2510.25889_old_arxiv', // 2025-10
    'cn_date_study', // 2024-06
    '2023_legacy_baseline', // 2023-01
    '2612.90001_pdf_draft',
  ]);

  // 6) published_asc: oldest published first, PDF draft last
  const pubAsc = await (await fetch(`${base}/api/papers?sort=published_asc`, { headers: auth })).json();
  assert.equal(pubAsc.sort, 'published_asc');
  assert.deepEqual(pubAsc.papers.map((p) => p.id), [
    '2023_legacy_baseline', // 2023-01
    'cn_date_study', // 2024-06
    '2510.25889_old_arxiv', // 2025-10
    '2611.01000_early_nov', // 2026-11 + 01000
    '2611.18562_pear_rurl', // 2026-11 + 18562
    'undated_memo', // fallback 2026-12-04
    'pi05_blog_report', // 2026-12-09
    '2612.90001_pdf_draft',
  ]);

  // 7) Combined ?q=RL&sort=published_asc / published_desc
  const qPubAsc = await (await fetch(`${base}/api/papers?q=RL&sort=published_asc`, { headers: auth })).json();
  assert.deepEqual(qPubAsc.papers.map((p) => p.id), [
    '2510.25889_old_arxiv',
    '2611.01000_early_nov',
    '2611.18562_pear_rurl',
    'pi05_blog_report',
  ]);
  const qPubDesc = await (await fetch(`${base}/api/papers?q=RL&sort=published_desc`, { headers: auth })).json();
  assert.deepEqual(qPubDesc.papers.map((p) => p.id), [
    'pi05_blog_report',
    '2611.18562_pear_rurl',
    '2611.01000_early_nov',
    '2510.25889_old_arxiv',
  ]);

  // 8) Frontend VM test: folder grouping vs flat timeline toggle, search auto-flat, and card date rendering
  const fCreated = await (await fetch(`${base}/api/papers/folders`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'RL Topic', color: 'cyan' }),
  })).json();
  await fetch(`${base}/api/papers/2510.25889_old_arxiv/folder`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ folderId: fCreated.folder.id }),
  });

  const papersJsSrc = fs.readFileSync(path.resolve('src/web/assets/papers.js'), 'utf8');
  const els = new Map();
  const makeEl = (id = '') => {
    const cls = new Set();
    const attrs = new Map();
    const labelEl = { textContent: '' };
    return {
      id,
      style: {},
      dataset: {},
      value: '',
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
      querySelector: (sel) => (sel === '.p-grp-label' ? labelEl : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
      replaceChildren: () => {},
      showModal: () => {},
      close: () => {},
      classList: {
        toggle: (name, force) => {
          if (force === undefined) {
            if (cls.has(name)) cls.delete(name);
            else cls.add(name);
          } else if (force) cls.add(name);
          else cls.delete(name);
        },
        contains: (name) => cls.has(name),
      },
      _labelEl: labelEl,
    };
  };
  for (const id of [
    'navPaperCnt', 'papersList', 'papersCountBadge', 'papersSearch', 'papersSort', 'papersGroupToggle',
    'paperReaderHead', 'paperReaderBody', 'paperToc', 'paperDetailTitle', 'paperDetailMeta',
    'paperDocTabs', 'paperDetailActions',
  ]) {
    els.set(id, makeEl(id));
  }
  const win = {
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelectorAll: () => [],
    },
  };
  const ctxObj = vm.createContext({
    window: win,
    document: win.document,
    encodeURIComponent,
    decodeURIComponent,
    URL,
    Date,
    Number,
    String,
    Array,
    Set,
    Map,
    Math,
    console,
  });
  vm.runInContext(papersJsSrc, ctxObj);
  win.FMUX_PAPERS.init({
    state: { agents: ['agy'] },
    $: (id) => els.get(id) || null,
    api: async (p, opts) => {
      const r = await fetch(`${base}${p}`, { ...(opts || {}), headers: { ...auth, ...(opts?.headers || {}) } });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      return data;
    },
  });
  await win.FMUX_PAPERS.loadList({ keepSelection: false });

  // Default grouped view includes folder headers and MM-DD card date
  assert.ok(els.get('papersList').innerHTML.includes('paper-folder-group'));
  assert.ok(els.get('papersList').innerHTML.includes('paper-card-date'));

  // Switch sort to published_desc -> card date shows YYYY-MM (e.g. 2026-12)
  els.get('papersSort').value = 'published_desc';
  els.get('papersSort').onchange();
  assert.ok(els.get('papersList').innerHTML.includes('>2026-12<'));

  // Toggle flat timeline -> removes folder groups and renders global order (pi05_blog_report first)
  els.get('papersGroupToggle').onclick();
  const flatHtml = els.get('papersList').innerHTML;
  assert.equal(flatHtml.includes('paper-folder-group'), false);
  assert.equal(els.get('papersGroupToggle')._labelEl.textContent, '时间线');
  assert.ok(flatHtml.indexOf('data-paper-id="pi05_blog_report"') < flatHtml.indexOf('data-paper-id="2510.25889_old_arxiv"'));

  // Toggle back to grouped, then type search query -> auto-flattens search results strictly by time
  els.get('papersGroupToggle').onclick();
  assert.ok(els.get('papersList').innerHTML.includes('paper-folder-group'));
  els.get('papersSearch').value = 'RL';
  els.get('papersSearch').oninput();
  const searchHtml = els.get('papersList').innerHTML;
  assert.equal(searchHtml.includes('paper-folder-group'), false);
  assert.ok(searchHtml.indexOf('data-paper-id="pi05_blog_report"') < searchHtml.indexOf('data-paper-id="2510.25889_old_arxiv"'));
});

test('03 // PAPERS title prefix stripping, briefing_print.pdf separation, and POST /api/papers/:id/print-pdf CSRF & symlink guards', async (t) => {
  const { h, papersDir, outsideDir, p1, spawnedJobs, paperJobSpawnFn, paperJobReadMemPct } = makeEnv(t);

  // Paper with redundant prefixes in H1
  const pPrefixed = path.join(papersDir, '2612.02557_neso');
  fs.mkdirSync(pPrefixed, { recursive: true });
  fs.writeFileSync(path.join(pPrefixed, 'README.md'), [
    '# 文献精读：Neso——高效解锁开源机器人操控能力',
    '',
    '> **Takeaway**: Clean title stripping without losing the actual title.',
  ].join('\n'));
  fs.writeFileSync(path.join(pPrefixed, 'neso_orig.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));
  fs.writeFileSync(path.join(pPrefixed, 'briefing_print.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));

  const pEnPrefix = path.join(papersDir, '2612.02558_en_prefix');
  fs.mkdirSync(pEnPrefix, { recursive: true });
  fs.writeFileSync(path.join(pEnPrefix, 'README.md'), '# Paper Briefing: Fast-RUA Real-Time Agent\n\n> **Takeaway**: Strips English prefix too.\n');

  // Paper with symlink README.md (must be rejected 403 by buildPrintPdf)
  const extMd = path.join(outsideDir, 'ext_readme.md');
  fs.writeFileSync(extMd, '# External Secret\n');
  const pSymReadme = path.join(papersDir, '2612.02559_sym_readme');
  fs.mkdirSync(pSymReadme, { recursive: true });
  fs.symlinkSync(extMd, path.join(pSymReadme, 'README.md'));
  fs.writeFileSync(path.join(pSymReadme, 'orig.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));

  // Paper with symlink briefing_print.pdf (must NOT be exposed as printPdf and must be rejected 403 on rebuild)
  const extPdf = path.join(outsideDir, 'ext_print.pdf');
  fs.writeFileSync(extPdf, Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));
  const pSymOut = path.join(papersDir, '2612.02560_sym_out');
  fs.mkdirSync(pSymOut, { recursive: true });
  fs.writeFileSync(path.join(pSymOut, 'README.md'), '# Symlink Print Target Paper\n');
  fs.symlinkSync(extPdf, path.join(pSymOut, 'briefing_print.pdf'));

  // PDF-only paper without README.md (must return 404 on POST /print-pdf)
  const pNoReadme = path.join(papersDir, '2612.02561_no_readme');
  fs.mkdirSync(pNoReadme, { recursive: true });
  fs.writeFileSync(path.join(pNoReadme, 'only.pdf'), Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'));

  const web = await startWebServer({ router: h.router, cfg: h.cfg, paperJobSpawnFn, paperJobReadMemPct });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok', 'Content-Type': 'application/json' };
  const cookie = 'fmux_token=paper-tok';

  // 1) Title prefix stripping & printPdf separation in list + detail
  const listRes = await (await fetch(`${base}/api/papers`, { headers: auth })).json();
  const byId = new Map(listRes.papers.map((p) => [p.id, p]));
  assert.equal(byId.get('2612.02557_neso').title, 'Neso——高效解锁开源机器人操控能力');
  assert.equal(byId.get('2612.02557_neso').hasPrintPdf, true);
  assert.equal(byId.get('2612.02557_neso').pdfCount, 1, 'briefing_print.pdf must be excluded from pdfCount');
  assert.equal(byId.get('2612.02558_en_prefix').title, 'Fast-RUA Real-Time Agent');
  assert.equal(byId.get('2612.02558_en_prefix').hasPrintPdf, false);
  assert.equal(byId.get('2612.02560_sym_out').hasPrintPdf, false, 'symlink briefing_print.pdf must not be treated as valid printPdf');

  const nesoDetail = await (await fetch(`${base}/api/papers/2612.02557_neso`, { headers: auth })).json();
  assert.equal(nesoDetail.paper.printPdf.exists, true);
  assert.equal(nesoDetail.paper.printPdf.name, 'briefing_print.pdf');
  assert.equal(nesoDetail.paper.printPdf.url, '/api/papers/2612.02557_neso/asset?path=briefing_print.pdf');
  assert.deepEqual(nesoDetail.paper.pdfs.map((p) => p.name), ['neso_orig.pdf']);

  // 2) CSRF 403 guard on POST /api/papers/:id/print-pdf
  const csrfRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/print-pdf`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'http://127.0.0.1:8888', 'X-Fmux-Request': '1' },
  });
  assert.equal(csrfRes.status, 403);

  // 3) Security boundaries: missing README (404), symlink README (403), symlink output (403)
  const noReadmeRes = await fetch(`${base}/api/papers/2612.02561_no_readme/print-pdf`, { method: 'POST', headers: auth });
  assert.equal(noReadmeRes.status, 404);

  const symReadmeRes = await fetch(`${base}/api/papers/2612.02559_sym_readme/print-pdf`, { method: 'POST', headers: auth });
  assert.equal(symReadmeRes.status, 403);

  const symOutRes = await fetch(`${base}/api/papers/2612.02560_sym_out/print-pdf`, { method: 'POST', headers: auth });
  assert.equal(symOutRes.status, 403);

  // 4) Real POST /api/papers/:id/print-pdf compiles briefing_print.pdf atomically with zero .tmp-* leftovers
  const buildRes = await fetch(`${base}/api/papers/2611.18562_pear_rurl/print-pdf`, { method: 'POST', headers: auth });
  assert.equal(buildRes.status, 200);
  const buildData = await buildRes.json();
  assert.equal(buildData.ok, true);
  assert.equal(buildData.printPdf.exists, true);
  assert.ok(buildData.printPdf.size > 1000);
  assert.equal(buildData.printPdf.url, '/api/papers/2611.18562_pear_rurl/asset?path=briefing_print.pdf');
  assert.deepEqual(fs.readdirSync(p1).filter((n) => n.startsWith('.tmp-')), []);

  const p1Detail = await (await fetch(`${base}/api/papers/2611.18562_pear_rurl`, { headers: auth })).json();
  assert.equal(p1Detail.paper.meta.hasPrintPdf, true);
  assert.equal(p1Detail.paper.printPdf.exists, true);
  assert.deepEqual(p1Detail.paper.pdfs.map((p) => p.name), ['PEAR_2611.18562.pdf']);

  // 5) prepareReadSession prompt requires clean H1 title and md_to_print_pdf.py generation
  const readRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'arxiv', source: '2612.02557', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(readRes.status, 200);
  assert.match(spawnedJobs.at(-1).prompt, /禁止.*文献精读/);
  assert.match(spawnedJobs.at(-1).prompt, /md_to_print_pdf\.py --paper-dir/);
});

test('03 // PAPERS prepareReadSession briefing prompt enforces deep plain-language spec, concrete walkthrough, SPAR diagrams, and briefing_print.pdf', async (t) => {
  const { h, spawnedJobs, paperJobSpawnFn, paperJobReadMemPct } = makeEnv(t);
  const web = await startWebServer({ router: h.router, cfg: h.cfg, paperJobSpawnFn, paperJobReadMemPct });
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.port}`;
  const auth = { Authorization: 'Bearer paper-tok', 'Content-Type': 'application/json' };

  const readRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sourceType: 'arxiv', source: '2612.02557', mode: 'briefing', agent: 'codex' }),
  });
  assert.equal(readRes.status, 200);
  const briefingPrompt = spawnedJobs.at(-1).prompt;
  assert.match(briefingPrompt, /深度平实精读/);
  assert.doesNotMatch(briefingPrompt, /Takeaway-First\s*速读简报/);
  assert.match(briefingPrompt, /彻底去黑话与裸代号/);
  assert.match(briefingPrompt, /讲透细节、禁止走马观花/);
  assert.match(briefingPrompt, /端到端真实任务具体实例逐步走查/);
  assert.match(briefingPrompt, /SPAR\s*瑞士编辑单色风/);
  assert.match(briefingPrompt, /Supplement/);
  assert.match(briefingPrompt, /禁止.*文献精读/);
  assert.match(briefingPrompt, /md_to_print_pdf\.py --paper-dir/);
  assert.match(briefingPrompt, /briefing_print\.pdf/);
  assert.match(briefingPrompt, /127\.0\.0\.1:7897/);
  assert.match(briefingPrompt, /--connect-timeout 15 --max-time 120/);

  // rl101 mode keeps its own tutorial prompt without briefing-only print-pdf directive
  const rlRes = await fetch(`${base}/api/papers/read`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ paperId: '2611.18562_pear_rurl', mode: 'rl101', agent: 'codex' }),
  });
  assert.equal(rlRes.status, 200);
  const rlPrompt = spawnedJobs.at(-1).prompt;
  assert.match(rlPrompt, /第一性原理递进教程/);
  assert.doesNotMatch(rlPrompt, /briefing_print\.pdf/);
});
