import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startWebServer } from '../src/web.mjs';
import { harness, session } from './helpers.mjs';

test('Feishu OIDC gates access to owner open_id and issues HttpOnly session cookies', async () => {
  const h = harness({ sessions: [session({ kind: 'agy', name: 'neon_dev' })] });
  h.cfg.app = { id: 'cli_test_app', tenant: 'feishu', secret: null };
  h.cfg.owner = { openId: 'ou_owner_001', chatId: 'oc_owner' };
  h.cfg.highlight = { enabled: false };
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    token: '',
    publicUrl: 'https://fmux.example.com',
    oidc: { enabled: true, redirectUri: '', allowedOpenIds: [], sessionHours: 12 },
  };

  let mockUser = { open_id: 'ou_owner_001', union_id: 'on_1', name: 'Doctor', en_name: 'Doctor', avatar_thumb: '' };
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('/app_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, app_access_token: 'app_tok_123' }), { status: 200 });
    }
    if (s.includes('/authen/v1/oidc/access_token')) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: 'user_tok_456' } }), { status: 200 });
    }
    if (s.includes('/authen/v1/user_info')) {
      return new Response(JSON.stringify({ code: 0, data: mockUser }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const web = await startWebServer({
    router: h.router,
    cfg: h.cfg,
    getAppSecret: async () => 'app_secret_xyz',
    fetchImpl: mockFetch,
  });
  const base = `http://127.0.0.1:${web.port}`;

  try {
    // Unauthenticated `/` renders the PRTS Feishu OIDC login gate; API returns 401.
    const gate = await fetch(`${base}/`);
    assert.equal(gate.status, 200);
    assert.match(await gate.text(), /AUTHORIZE \/\/ .*OIDC/);
    assert.equal((await fetch(`${base}/api/state`)).status, 401);

    // `/auth/login` redirects to Feishu accounts authorize endpoint and sets state cookie.
    const loginRes = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    assert.equal(loginRes.status, 302);
    const loc = new URL(loginRes.headers.get('location'));
    assert.equal(loc.origin, 'https://accounts.feishu.cn');
    assert.equal(loc.searchParams.get('client_id'), 'cli_test_app');
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://fmux.example.com/auth/callback');
    const state = loc.searchParams.get('state');
    const stateCookie = loginRes.headers.get('set-cookie').split(';')[0];
    assert.ok(state && stateCookie.startsWith('fmux_oidc_state='));

    // Mismatched state is rejected with 400.
    const badState = await fetch(`${base}/auth/callback?code=c1&state=wrong`, { headers: { Cookie: stateCookie } });
    assert.equal(badState.status, 400);

    // Stranger open_id is denied with 403.
    mockUser = { open_id: 'ou_stranger_999', name: 'Intruder' };
    const login2 = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const state2 = new URL(login2.headers.get('location')).searchParams.get('state');
    const stateCookie2 = login2.headers.get('set-cookie').split(';')[0];
    const denied = await fetch(`${base}/auth/callback?code=c2&state=${encodeURIComponent(state2)}`, {
      headers: { Cookie: stateCookie2 },
      redirect: 'manual',
    });
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /403 ACCESS DENIED/);

    // Owner open_id succeeds, sets fmux_session cookie, and unlocks /auth/me & /api/state.
    mockUser = { open_id: 'ou_owner_001', union_id: 'on_1', name: 'Doctor' };
    const login3 = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const state3 = new URL(login3.headers.get('location')).searchParams.get('state');
    const stateCookie3 = login3.headers.get('set-cookie').split(';')[0];
    const okCb = await fetch(`${base}/auth/callback?code=c3&state=${encodeURIComponent(state3)}`, {
      headers: { Cookie: stateCookie3 },
      redirect: 'manual',
    });
    assert.equal(okCb.status, 302);
    const setCookies = okCb.headers.getSetCookie ? okCb.headers.getSetCookie() : [okCb.headers.get('set-cookie')];
    const sessionCookie = setCookies.find((c) => c.startsWith('fmux_session=')).split(';')[0];

    const me = await (await fetch(`${base}/auth/me`, { headers: { Cookie: sessionCookie } })).json();
    assert.equal(me.authenticated, true);
    assert.equal(me.mode, 'oidc');
    assert.equal(me.user.openId, 'ou_owner_001');

    const stateRes = await (await fetch(`${base}/api/state`, { headers: { Cookie: sessionCookie } })).json();
    assert.equal(stateRes.sessions[0].name, 'neon_dev');

    // Logout invalidates the session.
    const out = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { Cookie: sessionCookie } });
    assert.equal(out.status, 200);
    assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: sessionCookie } })).status, 401);
  } finally {
    await web.close();
  }
});

test('Feishu OIDC uses request Host for direct multi-interface HTTP access (Tailscale + WireGuard)', async () => {
  const h = harness({ sessions: [session({ kind: 'agy', name: 'dev' })] });
  h.cfg.app = { id: 'cli_test_app', tenant: 'feishu', secret: null };
  h.cfg.owner = { openId: 'ou_owner_001', chatId: 'oc_owner' };
  h.cfg.highlight = { enabled: false };
  h.cfg.web = {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    publicUrl: 'http://10.0.0.5:18790',
    oidc: { enabled: true },
  };
  const web = await startWebServer({ router: h.router, cfg: h.cfg, getAppSecret: async () => 'sec' });
  const base = `http://127.0.0.1:${web.port}`;
  try {
    const r = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const loc = new URL(r.headers.get('location'));
    assert.equal(loc.searchParams.get('redirect_uri'), `http://127.0.0.1:${web.port}/auth/callback`);
  } finally {
    await web.close();
  }
});

test('Feishu OIDC handles missing state cookie (Tailscale/WireGuard HTTPS->HTTP handoff), duplicate callback refresh, and session persistence across restart', async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmux-oidc-test-'));
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('/app_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, app_access_token: 'app_tok_123' }), { status: 200 });
    }
    if (s.includes('/authen/v1/oidc/access_token')) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: 'user_tok_456' } }), { status: 200 });
    }
    if (s.includes('/authen/v1/user_info')) {
      return new Response(JSON.stringify({ code: 0, data: { open_id: 'ou_owner_001', union_id: 'on_1', name: 'Doctor' } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const makeHarness = () => {
    const h = harness({ sessions: [session({ kind: 'agy', name: 'dev' })] });
    h.cfg.stateDir = tmpStateDir;
    h.cfg.app = { id: 'cli_test_app', tenant: 'feishu', secret: null };
    h.cfg.owner = { openId: 'ou_owner_001', chatId: 'oc_owner' };
    h.cfg.highlight = { enabled: false };
    h.cfg.web = {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicUrl: 'http://100.64.0.6:18790',
      oidc: { enabled: true, sessionHours: 12 },
    };
    return h;
  };

  let sessionCookie = '';
  const h1 = makeHarness();
  const web1 = await startWebServer({ router: h1.router, cfg: h1.cfg, getAppSecret: async () => 'sec', fetchImpl: mockFetch });
  const base1 = `http://127.0.0.1:${web1.port}`;
  try {
    // 1) Mismatched state cookie is still strictly rejected with 400 and a retry button.
    const lBad = await fetch(`${base1}/auth/login`, { redirect: 'manual' });
    const badState = new URL(lBad.headers.get('location')).searchParams.get('state');
    const mismatchRes = await fetch(`${base1}/auth/callback?code=c_bad&state=${encodeURIComponent(badState)}`, {
      headers: { Cookie: 'fmux_oidc_state=completely_different' },
      redirect: 'manual',
    });
    assert.equal(mismatchRes.status, 400);
    const mismatchHtml = await mismatchRes.text();
    assert.match(mismatchHtml, /PRTS AUTH ERROR: invalid or expired Feishu OIDC state/);
    assert.match(mismatchHtml, /href="\/auth\/login"/);

    // 2) Valid single-use server state nonce succeeds even when browser/Feishu app strips fmux_oidc_state cookie.
    const lOk = await fetch(`${base1}/auth/login`, { redirect: 'manual' });
    const okState = new URL(lOk.headers.get('location')).searchParams.get('state');
    const cbNoCookie = await fetch(`${base1}/auth/callback?code=c_ok&state=${encodeURIComponent(okState)}`, {
      redirect: 'manual',
    });
    assert.equal(cbNoCookie.status, 302);
    assert.equal(cbNoCookie.headers.get('location'), '/');
    const setCookies = cbNoCookie.headers.getSetCookie ? cbNoCookie.headers.getSetCookie() : [cbNoCookie.headers.get('set-cookie')];
    sessionCookie = setCookies.find((c) => c.startsWith('fmux_session=')).split(';')[0];
    assert.ok(sessionCookie);

    // 3) Replaying the already-consumed state without a session fails with 400.
    const replay = await fetch(`${base1}/auth/callback?code=c_ok&state=${encodeURIComponent(okState)}`, {
      redirect: 'manual',
    });
    assert.equal(replay.status, 400);

    // 4) Refreshing an already-consumed callback URL while holding a valid session redirects cleanly to '/'.
    const refreshLoggedIn = await fetch(`${base1}/auth/callback?code=c_ok&state=${encodeURIComponent(okState)}`, {
      headers: { Cookie: sessionCookie },
      redirect: 'manual',
    });
    assert.equal(refreshLoggedIn.status, 302);
    assert.equal(refreshLoggedIn.headers.get('location'), '/');
  } finally {
    await web1.close();
  }

  // 5) Restarting the web server restores the persisted OIDC session seamlessly.
  const h2 = makeHarness();
  const web2 = await startWebServer({ router: h2.router, cfg: h2.cfg, getAppSecret: async () => 'sec', fetchImpl: mockFetch });
  const base2 = `http://127.0.0.1:${web2.port}`;
  try {
    const me = await (await fetch(`${base2}/auth/me`, { headers: { Cookie: sessionCookie } })).json();
    assert.equal(me.authenticated, true);
    assert.equal(me.user.openId, 'ou_owner_001');

    // Logout removes the persisted session so it is gone after logout.
    const out = await fetch(`${base2}/auth/logout`, { method: 'POST', headers: { Cookie: sessionCookie } });
    assert.equal(out.status, 200);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpStateDir, 'oidc-sessions.json'), 'utf8'));
    assert.deepEqual(persisted, {});
  } finally {
    await web2.close();
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});
