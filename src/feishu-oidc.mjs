import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './util.mjs';

const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 2000;
const OIDC_FETCH_TIMEOUT_MS = 12000;

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function safeDecode(v) {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim());
  }
  return out;
}

function parseCookieValues(header, name) {
  const out = [];
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) out.push(safeDecode(part.slice(i + 1).trim()));
  }
  return out;
}

function hostsForTenant(tenant) {
  return tenant === 'lark'
    ? { accounts: 'https://accounts.larksuite.com', api: 'https://open.larksuite.com' }
    : { accounts: 'https://accounts.feishu.cn', api: 'https://open.feishu.cn' };
}

function isSecureRequest(req, publicUrl = '', trustProxy = false) {
  if (String(publicUrl).startsWith('https://')) return true;
  if (trustProxy) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (proto === 'https') return true;
  }
  return Boolean(req.socket?.encrypted);
}

function cookieAttrs({ maxAge, secure }) {
  return `HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAge))}${secure ? '; Secure' : ''}`;
}

// Feishu / Lark OIDC OAuth2 authorization code flow using opaque in-memory session tokens.
// Strictly gates browser access to the configured owner open_id (and optional allowedOpenIds).
export function createFeishuOidc({
  appId,
  getAppSecret,
  tenant = 'feishu',
  ownerOpenId = '',
  allowedOpenIds = [],
  redirectUri = '',
  publicUrl = '',
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  sessionsFile = '',
  fetchImpl = globalThis.fetch,
  trustProxy = false,
  allowCookielessCallback = null,
}) {
  const hosts = hostsForTenant(tenant);
  const allowed = new Set([ownerOpenId, ...(allowedOpenIds || [])].filter(Boolean));
  const pendingStates = new Map(); // state -> { expiresAt, returnTo }
  const sessions = new Map(); // sessionId -> { openId, unionId, name, enName, avatarUrl, expiresAt }
  let publicHost = '';
  if (publicUrl) {
    try { publicHost = new URL(publicUrl).host; } catch {}
  }
  const isAllowedForwardedHost = (h) => {
    if (!h || /[\s/\\@?#]/.test(h)) return false;
    if (trustProxy) return true;
    return Boolean(publicHost && h === publicHost);
  };

  // Restore unexpired OIDC sessions across fmux restarts (mode 0600) so updates never log operators out.
  if (sessionsFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      const now = Date.now();
      for (const [sid, s] of Object.entries(saved || {})) {
        if (sid && s && Number(s.expiresAt) > now && s.openId && allowed.size > 0 && allowed.has(s.openId)) {
          sessions.set(sid, s);
        }
      }
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    } catch {
      // no persisted sessions yet
    }
  }

  function persistSessions() {
    if (!sessionsFile) return;
    try {
      fs.mkdirSync(path.dirname(sessionsFile), { recursive: true, mode: 0o700 });
      const obj = Object.fromEntries(sessions.entries());
      const tmp = `${sessionsFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
      fs.renameSync(tmp, sessionsFile);
    } catch {
      // non-fatal
    }
  }

  function prune() {
    const now = Date.now();
    for (const [k, v] of pendingStates) if (v.expiresAt <= now) pendingStates.delete(k);
    let dropped = false;
    for (const [k, v] of sessions) {
      if (v.expiresAt <= now) {
        sessions.delete(k);
        dropped = true;
      }
    }
    if (dropped) persistSessions();
  }

  function resolveRedirectUri(req) {
    if (redirectUri) return redirectUri;
    // When behind an HTTPS reverse proxy (publicUrl=https://...), always use publicUrl.
    // For direct HTTP access across multiple interfaces (Tailscale + WireGuard + localhost),
    // derive the callback from the request Host so the state cookie matches the callback host.
    if (publicUrl && (String(publicUrl).startsWith('https://') || !req.headers.host)) {
      return `${publicUrl.replace(/\/+$/, '')}/auth/callback`;
    }
    const proto = isSecureRequest(req, publicUrl, trustProxy) ? 'https' : 'http';
    const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = (fwdHost && isAllowedForwardedHost(fwdHost)) ? fwdHost : (req.headers.host || '127.0.0.1');
    return `${proto}://${host}/auth/callback`;
  }

  async function postJson(url, body, headers = {}) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.code !== undefined && data.code !== 0)) {
      throw new Error(`Feishu OIDC ${url.split('/').pop()} failed (${res.status}): ${data.msg || data.error_description || 'unknown error'}`);
    }
    return data;
  }

  async function exchangeCode(code) {
    const appSecret = await getAppSecret();
    if (!appId || !appSecret) throw new Error('Feishu app.id or app.secret is not configured');

    const appTokenRes = await postJson(`${hosts.api}/open-apis/auth/v3/app_access_token/internal`, {
      app_id: appId,
      app_secret: appSecret,
    });
    const appAccessToken = appTokenRes.app_access_token;
    if (!appAccessToken) throw new Error('missing app_access_token from Feishu');

    const oidcRes = await postJson(
      `${hosts.api}/open-apis/authen/v1/oidc/access_token`,
      { grant_type: 'authorization_code', code },
      { Authorization: `Bearer ${appAccessToken}` },
    );
    const userAccessToken = oidcRes.data?.access_token;
    if (!userAccessToken) throw new Error('missing user access_token from Feishu OIDC');

    const infoRes = await fetchImpl(`${hosts.api}/open-apis/authen/v1/user_info`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${userAccessToken}` },
      signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
    });
    const infoData = await infoRes.json().catch(() => ({}));
    if (!infoRes.ok || (infoData.code !== undefined && infoData.code !== 0)) {
      throw new Error(`Feishu user_info failed (${infoRes.status}): ${infoData.msg || 'unknown error'}`);
    }
    const u = infoData.data || {};
    return {
      openId: u.open_id || '',
      unionId: u.union_id || '',
      name: u.name || u.en_name || 'Operator',
      enName: u.en_name || '',
      avatarUrl: u.avatar_thumb || u.avatar_url || '',
    };
  }

  return {
    getSession(req) {
      prune();
      const sids = parseCookieValues(req.headers.cookie, 'fmux_session');
      for (const sid of sids) {
        if (!sid) continue;
        const sess = sessions.get(sid);
        if (!sess || sess.expiresAt <= Date.now() || allowed.size === 0 || !allowed.has(sess.openId)) {
          sessions.delete(sid);
          continue;
        }
        return { sid, ...sess };
      }
      return null;
    },

    startLogin(req, res, returnTo = '/') {
      prune();
      const state = randomToken(24);
      const rawReturn = String(returnTo || '/');
      const safeReturn = /^\/(?![/\\])[^\r\n]*$/.test(rawReturn) ? rawReturn : '/';
      pendingStates.set(state, { expiresAt: Date.now() + STATE_TTL_MS, returnTo: safeReturn });
      if (pendingStates.size > 1000) pendingStates.delete(pendingStates.keys().next().value);
      const cb = resolveRedirectUri(req);
      const authUrl = new URL(`${hosts.accounts}/open-apis/authen/v1/authorize`);
      authUrl.searchParams.set('client_id', appId);
      authUrl.searchParams.set('redirect_uri', cb);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('state', state);
      const secure = isSecureRequest(req, publicUrl, trustProxy);
      res.writeHead(302, {
        Location: authUrl.toString(),
        'Set-Cookie': `fmux_oidc_state=${encodeURIComponent(state)}; ${cookieAttrs({ maxAge: STATE_TTL_MS / 1000, secure })}`,
        'Cache-Control': 'no-store',
      });
      res.end();
    },

    async handleCallback(req, url, res) {
      prune();
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      const cookieStates = parseCookieValues(req.headers.cookie, 'fmux_oidc_state').filter(Boolean);
      const entry = pendingStates.get(state);
      pendingStates.delete(state);
      const secure = isSecureRequest(req, publicUrl, trustProxy);

      // If the browser already holds a valid session (e.g., refreshed/prefetched callback URL), go straight home.
      if ((!entry || !code) && this.getSession(req)) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      // Require fmux_oidc_state cookie match on HTTPS (and whenever allowCookielessCallback === false)
      // to prevent Login CSRF; allow missing state cookie only when explicitly opted in or on
      // plain-HTTP Tailscale/WireGuard handoffs where Schemeful SameSite strips HTTPS->HTTP cookies.
      const allowMissingCookie = allowCookielessCallback === null ? !secure : Boolean(allowCookielessCallback);
      const cookieMissing = cookieStates.length === 0 && !allowMissingCookie;
      const cookieMismatch = cookieStates.length > 0 && !cookieStates.some((c) => safeEqual(state, c));
      if (!code || !state || !entry || cookieMissing || cookieMismatch) {
        log('warn', 'oidc.state_invalid', {
          host: req.headers.host || '',
          hasCode: Boolean(code),
          hasState: Boolean(state),
          hasEntry: Boolean(entry),
          hasCookie: cookieStates.length > 0,
          cookieMissing,
          cookieMismatch,
        });
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0b0d10;color:#f2f5f8;font-family:monospace;padding:36px 24px;max-width:520px;margin:0 auto">
          <h2 style="color:#f59e0b;letter-spacing:0.08em">PRTS AUTH ERROR</h2>
          <p style="color:#cbd5e1;line-height:1.6">PRTS AUTH ERROR: invalid or expired Feishu OIDC state. Please retry login.</p>
          <p style="margin-top:20px"><a href="/auth/login" style="display:inline-block;padding:10px 18px;background:#22bbff;color:#081018;font-weight:800;text-decoration:none;letter-spacing:0.08em">↻ RETRY FEISHU LOGIN</a></p>
        </body>`);
        return;
      }

      const user = await exchangeCode(code);
      if (allowed.size === 0 || !allowed.has(user.openId)) {
        log('warn', 'oidc.denied', { openId: user.openId, name: user.name });
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!DOCTYPE html><meta charset="utf-8"><body style="background:#0b0d10;color:#f2f5f8;font-family:monospace;padding:40px">
          <h2 style="color:#ff3b5c">PRTS // 403 ACCESS DENIED</h2>
          <p>Feishu operator <strong>${user.name.replace(/[<>&"]/g, '')}</strong> (<code>${user.openId.replace(/[<>&"]/g, '')}</code>) is not authorized for this fmux workstation.</p>
          <p style="color:#8a95a5">Add this open_id to <code>web.oidc.allowedOpenIds</code> or bind as <code>owner.openId</code>.</p>
        </body>`);
        return;
      }

      const sid = randomToken(32);
      sessions.set(sid, { ...user, expiresAt: Date.now() + sessionTtlMs });
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      persistSessions();
      log('info', 'oidc.login', { openId: user.openId, name: user.name, host: req.headers.host || '', noStateCookie: cookieStates.length === 0 });
      res.writeHead(302, {
        Location: entry.returnTo || '/',
        'Set-Cookie': [
          `fmux_session=${encodeURIComponent(sid)}; ${cookieAttrs({ maxAge: sessionTtlMs / 1000, secure })}`,
          `fmux_oidc_state=; ${cookieAttrs({ maxAge: 0, secure })}`,
        ],
        'Cache-Control': 'no-store',
      });
      res.end();
    },

    logout(req, res) {
      const sids = parseCookieValues(req.headers.cookie, 'fmux_session').filter(Boolean);
      if (sids.length > 0) {
        for (const sid of sids) sessions.delete(sid);
        persistSessions();
      }
      const secure = isSecureRequest(req, publicUrl, trustProxy);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `fmux_session=; ${cookieAttrs({ maxAge: 0, secure })}`,
      });
      res.end(JSON.stringify({ ok: true }));
    },
  };
}
