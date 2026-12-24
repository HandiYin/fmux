import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { startWebServer } from '../src/web.mjs';
import { createKeyResultsStore } from '../src/web/key-results.mjs';
import { createProjectStore } from '../src/web/projects.mjs';
import { harness, session } from './helpers.mjs';

const CHROME_CANDIDATES = [
  '/home/ubuntu/.cache/ms-playwright/chromium-1187/chrome-linux/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return '';
}

function makeTurnLines(prompt, reply) {
  // Deliberately NO timestamp/ts and NO uuid/eventId fields
  return [
    JSON.stringify({ type: 'user', message: { content: prompt } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }),
  ].join('\n') + '\n';
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 10000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err?.error || new Error('CDP WebSocket error')); }, { once: true });
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  async function send(method, params = {}) {
    await ready;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate error';
      throw new Error(`Browser eval failed: ${detail}`);
    }
    return res?.result?.value;
  }

  async function waitFor(fnExpr, { timeoutMs = 10000, intervalMs = 80, label = fnExpr } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeoutMs) {
      try {
        const val = await evaluate(fnExpr);
        if (val) return val;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for: ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
  }

  function close() {
    try { ws.close(); } catch {}
    for (const { reject } of pending.values()) reject(new Error('CDP closed'));
    pending.clear();
  }

  return { send, evaluate, waitFor, close };
}

async function launchChrome(userDataDir) {
  const chromeBin = findChrome();
  assert.ok(chromeBin, `No Chromium binary found in ${CHROME_CANDIDATES.join(', ')}`);

  const proc = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS URL')), 15000);
    const rl = readline.createInterface({ input: proc.stderr });
    rl.on('line', (line) => {
      const m = line.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        rl.close();
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`Chrome exited prematurely with code ${code}`));
    });
  });

  const match = wsBrowserUrl.match(/^ws:\/\/(127\.0\.0\.1:\d+)/);
  assert.ok(match, `Unexpected DevTools URL: ${wsBrowserUrl}`);
  const debugOrigin = `http://${match[1]}`;

  const stop = async () => {
    const killGroup = (sig) => {
      try { process.kill(-proc.pid, sig); } catch {
        try { proc.kill(sig); } catch {}
      }
    };
    if (proc.exitCode === null && !proc.killed) {
      killGroup('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          killGroup('SIGKILL');
          resolve();
        }, 2500);
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    killGroup('SIGKILL');
  };

  return { proc, debugOrigin, stop };
}

test('Key Results E2E (real headless Chromium + CDP): bookmarking, Project Hub preview, 80-turn drift, duplicate tail block, and reassign cleanup', { timeout: 60000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-kr-e2e-'));
  const stateDir = path.join(tmp, 'state');
  const projDir = path.join(tmp, 'proj-a');
  const projDirB = path.join(tmp, 'proj-b');
  const chromeDir = path.join(tmp, 'chrome-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(projDirB, { recursive: true });
  fs.mkdirSync(chromeDir, { recursive: true });

  const reportPath = path.join(projDir, 'report.md');
  const videoPath = path.join(projDir, 'demo.mp4');
  const reportContent = '# KR E2E REPORT\n\nUNIQUE_REPORT_BODY_MARKER_2026\n';
  fs.writeFileSync(reportPath, reportContent, 'utf8');
  fs.writeFileSync(videoPath, Buffer.from('fake-mp4-placeholder'));

  // Exact turn 0 and turn 10 contents (no timestamp, no uuid/eventId)
  const turn0Prompt = '请生成项目验收报告 E2E_TURN_0';
  const turn0Reply = `报告已生成，请查看 [report.md](${reportPath}) 确认详情。`;
  const turn10Prompt = '请导出第 10 轮演示视频 E2E_TURN_10';
  const turn10Reply = `视频已导出，请查看 [demo.mp4](${videoPath}) 。`;

  const trFile = path.join(tmp, 'sess-e2e.jsonl');
  let initialLines = '';
  for (let i = 0; i < 12; i++) {
    if (i === 0) initialLines += makeTurnLines(turn0Prompt, turn0Reply);
    else if (i === 10) initialLines += makeTurnLines(turn10Prompt, turn10Reply);
    else initialLines += makeTurnLines(`常规轮次 ${i} PROMPT_${i}`, `常规回复 ${i} REPLY_${i}`);
  }
  fs.writeFileSync(trFile, initialLines, 'utf8');

  const s1 = session({
    key: '%1',
    paneId: '%1',
    name: 'kr-e2e-sess',
    tmuxSession: 'kr-e2e-sess',
    kind: 'claude',
    cwd: projDir,
    transcript: trFile,
  });

  const h = harness({ sessions: [s1] });
  const projectStore = createProjectStore(stateDir);
  const projA = projectStore.add({ name: 'KrNoTeamProj', rootCwd: projDir });
  const projB = projectStore.add({ name: 'KrTargetProjB', rootCwd: projDirB });
  const krStore = createKeyResultsStore(stateDir);
  h.router.projectStore = projectStore;
  h.router.keyResultsStore = krStore;

  const web = await startWebServer({
    router: h.router,
    cfg: { stateDir, web: { host: '127.0.0.1', port: 0, token: '' }, agents: {} },
    projectStore,
    keyResultsStore: krStore,
  });
  const baseUrl = `http://127.0.0.1:${web.port}`;
  let chrome = null;
  let cdp = null;

  try {
    chrome = await launchChrome(chromeDir);
    const targetsRes = await fetch(`${chrome.debugOrigin}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((tg) => tg.type === 'page') || targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

    cdp = createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });

    // Wait for WebMUX session list to render and dismiss boot splash
    await cdp.waitFor(
      `Boolean(document.querySelector('#sessionList .sess-card, #sessionList [data-key], #sessionList .session-item'))`,
      { label: 'session roster rendered' }
    );
    await cdp.evaluate(`document.getElementById('prtsBoot')?.classList.add('boot-hidden'); document.body.classList.remove('boot-reveal');`);

    // Click the session card to enter COMM view
    await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('#sessionList *')].find((el) => el.textContent?.includes('kr-e2e-sess') && el.closest('[data-key], button, .sess-card, .session-item'));
      const target = card?.closest('[data-key], button, .sess-card, .session-item') || document.querySelector('#sessionList [data-key]');
      if (!target) throw new Error('session card not found');
      target.click();
    })()`);

    await cdp.waitFor(
      `document.querySelectorAll('#chatTurns .turn-block').length === 12`,
      { label: '12 initial turns rendered' }
    );

    // ==================== 场景 A：Session 内收藏 ====================
    // 1) Verify turn 0 has report.md link and "★ 收录链接" button
    const turn0Info = await cdp.evaluate(`(() => {
      const b0 = document.querySelectorAll('#chatTurns .turn-block')[0];
      const link = b0?.querySelector('a[data-file-path]');
      const saveBtn = b0?.querySelector('.kr-turn-save-btn');
      return {
        hasLink: Boolean(link && link.getAttribute('data-file-path')?.includes('report.md')),
        saveBtnText: saveBtn?.textContent || '',
      };
    })()`);
    assert.equal(turn0Info.hasLink, true, 'Turn 0 must render report.md link');
    assert.match(turn0Info.saveBtnText, /收录链接/, 'Turn 0 must show ★ 收录链接 button');

    // Click turn 0 "★ 收录链接" -> single link saves directly
    await cdp.evaluate(`document.querySelectorAll('#chatTurns .turn-block')[0].querySelector('.kr-turn-save-btn').click();`);
    await cdp.waitFor(
      `fetch('/api/key-results?projectId=${projA.id}&scope=all').then(r=>r.json()).then(d=>d.items.length === 1)`,
      { label: 'turn 0 KR persisted' }
    );

    // Open #krSessionStrip and confirm turn 0 item is visible
    await cdp.evaluate(`document.getElementById('krToggleBtn').click();`);
    await cdp.waitFor(
      `document.getElementById('krSessionStrip').style.display !== 'none' && document.querySelectorAll('#krSessList .kr-card').length === 1`,
      { label: '#krSessionStrip shows saved turn 0 item' }
    );

    // Also bookmark turn 10 via #fileModal -> #fmSaveKrBtn
    await cdp.evaluate(`document.querySelectorAll('#chatTurns .turn-block')[10].querySelector('a[data-file-path]').click();`);
    await cdp.waitFor(
      `document.getElementById('fileModal').open && document.getElementById('fmSaveKrBtn').style.display !== 'none' && !document.getElementById('fmSaveKrBtn').disabled`,
      { label: '#fileModal opened with #fmSaveKrBtn ready' }
    );
    await cdp.evaluate(`document.getElementById('fmSaveKrBtn').click();`);
    await cdp.waitFor(
      `document.querySelectorAll('#krSessList .kr-card').length === 2`,
      { label: 'turn 10 KR saved via #fmSaveKrBtn and visible in #krSessionStrip' }
    );
    await cdp.evaluate(`document.getElementById('fileModal').close();`);

    // Confirm both saved records use pure byte_offset anchor (zero eventId / zero SHA256)
    const savedBeforeDrift = await (await fetch(`${baseUrl}/api/key-results?projectId=${projA.id}&scope=all`)).json();
    assert.equal(savedBeforeDrift.items.length, 2);
    const krTurn0 = savedBeforeDrift.items.find((it) => String(it.target).includes('report.md'));
    const krTurn10 = savedBeforeDrift.items.find((it) => String(it.target).includes('demo.mp4'));
    assert.ok(krTurn0 && krTurn10, 'Both report.md and demo.mp4 KRs must exist');
    assert.equal(krTurn0.sourceTurn.anchorKind, 'byte_offset');
    assert.equal(krTurn10.sourceTurn.anchorKind, 'byte_offset');

    // ==================== 场景 B：无 Team 主管的 Project Hub 预览 ====================
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('#sessionList .proj-title-btn')].find((el) => el.textContent?.includes('KrNoTeamProj'));
      if (btn) btn.click();
      else document.getElementById('wsProjectPill')?.click();
    })()`);
    await cdp.waitFor(
      `document.getElementById('projectHub').style.display !== 'none' && document.getElementById('projKrCard').style.display !== 'none'`,
      { label: 'Project Hub & #projKrCard visible without Team supervisor' }
    );
    const leadChipText = await cdp.evaluate(`document.getElementById('projTeamLeadChip')?.textContent || ''`);
    assert.match(leadChipText, /未指定主管/, 'Project must have no Team supervisor');

    // Expand #projKrCard and verify saved items appear
    await cdp.evaluate(`document.getElementById('krProjExpandBtn').click();`);
    await cdp.waitFor(
      `document.querySelectorAll('#krProjList .kr-card').length === 2`,
      { label: '#projKrCard lists 2 saved items' }
    );

    // Click report.md item body -> #fileModal pops up and renders real report content
    await cdp.evaluate(`document.querySelector('#krProjList .kr-card[data-kr-id="${krTurn0.id}"] [data-kr-act="preview"]').click();`);
    await cdp.waitFor(
      `document.getElementById('fileModal').open && (document.getElementById('fileModalBody')?.textContent || '').includes('UNIQUE_REPORT_BODY_MARKER_2026')`,
      { label: '#fileModal renders real report.md content from Project Hub' }
    );
    await cdp.evaluate(`document.getElementById('fileModal').close();`);

    // ==================== 场景 C：窗口滑动 75 轮（原第 10 轮滑到下标 3）-> 精确命中 ====================
    let extra75 = '';
    for (let i = 12; i < 87; i++) {
      extra75 += makeTurnLines(`追加轮次 ${i} DRIFT_PROMPT_${i}`, `追加回复 ${i} DRIFT_REPLY_${i}`);
    }
    fs.appendFileSync(trFile, extra75, 'utf8');

    // Switch back to session COMM view and force fresh turns fetch
    await cdp.evaluate(`(() => {
      const target = [...document.querySelectorAll('#sessionList [data-key], #sessionList .sess-card, #sessionList .session-item')].find((el) => el.textContent?.includes('kr-e2e-sess'));
      if (target) target.click();
    })()`);
    await cdp.waitFor(
      `document.getElementById('wsBar').style.display !== 'none' && document.getElementById('krSessionStrip').style.display !== 'none'`,
      { label: 'returned to session COMM view with #krSessionStrip open' }
    );
    await cdp.evaluate(`typeof renderWorkspace === 'function' && renderWorkspace({ forceFetch: true })`);
    await cdp.waitFor(
      `document.querySelectorAll('#chatTurns .turn-block').length === 80 && (document.getElementById('chatTrimBanner')?.textContent || '').includes('省略更早的 7 轮')`,
      { label: '80-turn window with omittedTurns=7 loaded' }
    );

    // Verify original turn 10 is now at DOM index 3 (NOT index 10!)
    const driftIndexCheck = await cdp.evaluate(`({
      idx3: document.querySelectorAll('#chatTurns .turn-block')[3]?.textContent || '',
      idx10: document.querySelectorAll('#chatTurns .turn-block')[10]?.textContent || '',
      jumpDisabled: Boolean(document.querySelector('#krSessList .kr-card[data-kr-id="${krTurn10.id}"] [data-kr-act="jump"]')?.disabled),
    })`);
    assert.match(driftIndexCheck.idx3, /E2E_TURN_10/);
    assert.doesNotMatch(driftIndexCheck.idx10, /E2E_TURN_10/);
    assert.equal(driftIndexCheck.jumpDisabled, false, 'Turn 10 jump button must stay enabled while inside window');

    // Click jump button for turn 10 and confirm it highlights/scrolls to index 3 (exact original turn 10)
    await cdp.evaluate(`(() => {
      window.__krScrolledTo = null;
      const blocks = [...document.querySelectorAll('#chatTurns .turn-block')];
      for (let i = 0; i < blocks.length; i++) {
        const orig = blocks[i].scrollIntoView;
        blocks[i].scrollIntoView = function(opts) {
          window.__krScrolledTo = { index: i, text: this.textContent || '' };
          return orig?.call(this, opts);
        };
      }
      document.querySelector('#krSessList .kr-card[data-kr-id="${krTurn10.id}"] [data-kr-act="jump"]').click();
    })()`);
    await cdp.waitFor(`Boolean(window.__krScrolledTo)`, { label: 'turn 10 jump scrolled target block' });
    const jumpHit = await cdp.evaluate(`({
      hit: window.__krScrolledTo,
      toastText: document.getElementById('krToast')?.textContent || '',
      toastErr: Boolean(document.getElementById('krToast')?.classList.contains('is-error')),
    })`);
    assert.equal(jumpHit.hit.index, 3, 'Must jump to drifted index 3, NOT bare index 10');
    assert.match(jumpHit.hit.text, /E2E_TURN_10/);
    assert.equal(jumpHit.toastErr, false, `Unexpected error toast: ${jumpHit.toastText}`);

    // ==================== 场景 D：原第 0 轮滑出窗口 + 末尾完全同文同链接重复轮 -> 禁跳但可预览 ====================
    fs.appendFileSync(trFile, makeTurnLines(turn0Prompt, turn0Reply), 'utf8');
    await cdp.evaluate(`typeof renderWorkspace === 'function' && renderWorkspace({ forceFetch: true })`);
    await cdp.waitFor(
      `(document.querySelectorAll('#chatTurns .turn-block')[79]?.textContent || '').includes('E2E_TURN_0') && (document.getElementById('chatTrimBanner')?.textContent || '').includes('省略更早的 8 轮')`,
      { label: 'duplicate turn 0 appended at tail of 80-turn window' }
    );

    // Trigger KR strip re-evaluation after new turns arrived
    await cdp.evaluate(`window.FMUX_KR.renderSessionBar()`);
    const sessStripCheck = await cdp.evaluate(`(() => {
      const btn = document.querySelector('#krSessList .kr-card[data-kr-id="${krTurn0.id}"] [data-kr-act="jump"]');
      return {
        exists: Boolean(btn),
        disabled: Boolean(btn?.disabled),
        title: btn?.getAttribute('title') || '',
      };
    })()`);
    assert.equal(sessStripCheck.exists, true);
    assert.equal(sessStripCheck.disabled, true, 'Session strip jump button for expired turn 0 MUST be disabled despite identical tail duplicate');
    assert.match(sessStripCheck.title, /无法跳转/);

    // Switch to Project Hub and verify turn 0 jump button is ALSO disabled, while preview STILL opens report.md
    await cdp.evaluate(`document.getElementById('wsProjectPill').click();`);
    await cdp.waitFor(
      `document.getElementById('projectHub').style.display !== 'none' && document.querySelectorAll('#krProjList .kr-card').length === 2`,
      { label: 'Project Hub reloaded with 2 KR cards' }
    );
    const hubExpiredCheck = await cdp.evaluate(`(() => {
      const btn = document.querySelector('#krProjList .kr-card[data-kr-id="${krTurn0.id}"] [data-kr-act="jump"]');
      return {
        exists: Boolean(btn),
        disabled: Boolean(btn?.disabled),
        title: btn?.getAttribute('title') || '',
      };
    })()`);
    assert.equal(hubExpiredCheck.exists, true);
    assert.equal(hubExpiredCheck.disabled, true, 'Project Hub jump button for expired turn 0 MUST be disabled despite identical tail duplicate');
    assert.match(hubExpiredCheck.title, /无法跳转/);

    // Preview still works in Project Hub!
    await cdp.evaluate(`document.querySelector('#krProjList .kr-card[data-kr-id="${krTurn0.id}"] [data-kr-act="preview"]').click();`);
    await cdp.waitFor(
      `document.getElementById('fileModal').open && (document.getElementById('fileModalBody')?.textContent || '').includes('UNIQUE_REPORT_BODY_MARKER_2026')`,
      { label: 'expired turn 0 KR preview still renders report.md in Project Hub' }
    );
    await cdp.evaluate(`document.getElementById('fileModal').close();`);

    // ==================== 场景 E：PUT /api/session/:key/project 改派项目 -> Session Strip 立即清空旧记录 ====================
    await cdp.evaluate(`(() => {
      const target = [...document.querySelectorAll('#sessionList [data-key], #sessionList .sess-card, #sessionList .session-item')].find((el) => el.textContent?.includes('kr-e2e-sess'));
      if (target) target.click();
    })()`);
    await cdp.waitFor(
      `document.getElementById('krSessionStrip').style.display !== 'none' && document.querySelectorAll('#krSessList .kr-card').length === 2`,
      { label: 'returned to session before reassigning to Project B' }
    );

    const assignRes = await fetch(`${baseUrl}/api/session/${encodeURIComponent(s1.key)}/project`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: projB.id }),
    });
    assert.equal(assignRes.status, 200, 'PUT /api/session/:key/project should return 200');

    await cdp.waitFor(
      `document.querySelectorAll('#krSessList .kr-card').length === 0`,
      { label: '#krSessionStrip immediately clears stale Project A records after reassign to Project B' }
    );
  } finally {
    if (cdp) cdp.close();
    if (chrome) await chrome.stop();
    await web.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});
