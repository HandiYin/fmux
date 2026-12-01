import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Auto-provision a persistent local ECDSA Root CA + SAN server certificate for WebMUX HTTPS.
// Keeps the CA stable across restarts so trusting it once on iPhone/macOS/Android lasts 10 years,
// while covering localhost, Tailscale/Headscale IP, LAN IP, and local hostnames.

function collectLocalSans(extraHosts = []) {
  const ips = new Set(['127.0.0.1', '::1']);
  const dns = new Set(['localhost']);
  const host = os.hostname();
  if (host) dns.add(host);
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const info of list || []) {
        if (!info || info.internal) continue;
        if (info.family === 'IPv4' && info.address) ips.add(info.address);
      }
    }
  } catch {
    // ignore
  }
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] });
    const parsed = JSON.parse(raw);
    const selfDns = String(parsed?.Self?.DNSName || '').replace(/\.$/, '');
    if (selfDns) dns.add(selfDns);
    for (const ip of parsed?.Self?.TailscaleIPs || []) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) ips.add(ip);
    }
  } catch {
    // tailscale optional
  }
  for (const h of extraHosts || []) {
    const s = String(h || '').trim().replace(/^\[|\]$/g, '');
    if (!s || /[\r\n\s]/.test(s)) continue;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(s) || /^[0-9a-f:]+$/i.test(s) && s.includes(':')) ips.add(s);
    else if (/^[a-z0-9.-]+$/i.test(s)) dns.add(s);
  }
  return { ips: [...ips].sort(), dns: [...dns].sort() };
}

function buildSanExt({ ips, dns }) {
  const entries = [
    ...dns.map((d, i) => `DNS.${i + 1} = ${d}`),
    ...ips.map((ip, i) => `IP.${i + 1} = ${ip}`),
  ];
  return [
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = @alt_names',
    '[alt_names]',
    ...entries,
    '',
  ].join('\n');
}

export function ensureLocalTlsCerts({ tlsDir, extraHosts = [] } = {}) {
  const dir = tlsDir || path.join(os.homedir(), '.local', 'state', 'fmux', 'tls');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const caKey = path.join(dir, 'fmux-ca.key');
  const caCert = path.join(dir, 'fmux-ca.crt');
  const srvKey = path.join(dir, 'server.key');
  const srvCert = path.join(dir, 'server.crt');
  const sanMeta = path.join(dir, 'sans.json');

  // 1. Create persistent Root CA once (10-year ECDSA P-256)
  if (!fs.existsSync(caKey) || !fs.existsSync(caCert)) {
    execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', caKey], { stdio: 'ignore' });
    fs.chmodSync(caKey, 0o600);
    execFileSync('openssl', [
      'req', '-x509', '-new', '-nodes',
      '-key', caKey,
      '-sha256', '-days', '3650',
      '-subj', '/CN=FMUX Local Root CA/O=FMUX PRTS',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-out', caCert,
    ], { stdio: 'ignore' });
  }

  // 2. Create or refresh server leaf cert if missing or SAN set changed
  const sans = collectLocalSans(extraHosts);
  const sanKey = JSON.stringify(sans);
  let prevSanKey = '';
  try { prevSanKey = fs.readFileSync(sanMeta, 'utf8'); } catch {}

  let certExpiring = false;
  if (fs.existsSync(srvCert)) {
    try {
      const x509 = new crypto.X509Certificate(fs.readFileSync(srvCert));
      const validToMs = Date.parse(x509.validTo);
      if (Number.isFinite(validToMs) && validToMs - Date.now() < 30 * 24 * 3600 * 1000) certExpiring = true;
    } catch {
      certExpiring = true;
    }
  }

  if (!fs.existsSync(srvKey) || !fs.existsSync(srvCert) || prevSanKey !== sanKey || certExpiring) {
    const tmpKey = `${srvKey}.tmp.${process.pid}`;
    const tmpCert = `${srvCert}.tmp.${process.pid}`;
    const csr = path.join(dir, 'server.csr');
    const ext = path.join(dir, 'server.ext');
    const srl = path.join(dir, 'fmux-ca.srl');
    try {
      execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', tmpKey], { stdio: 'ignore' });
      fs.chmodSync(tmpKey, 0o600);
      execFileSync('openssl', [
        'req', '-new', '-key', tmpKey,
        '-subj', `/CN=${sans.dns[0] || 'localhost'}`,
        '-out', csr,
      ], { stdio: 'ignore' });
      fs.writeFileSync(ext, buildSanExt(sans), 'utf8');
      execFileSync('openssl', [
        'x509', '-req', '-in', csr,
        '-CA', caCert, '-CAkey', caKey, '-CAcreateserial',
        '-out', tmpCert, '-days', '825', '-sha256',
        '-extfile', ext,
      ], { stdio: 'ignore' });
      fs.renameSync(tmpKey, srvKey);
      fs.renameSync(tmpCert, srvCert);
      fs.writeFileSync(sanMeta, sanKey, 'utf8');
    } finally {
      for (const f of [tmpKey, tmpCert, csr, ext, srl]) { try { fs.rmSync(f, { force: true }); } catch {} }
    }
  }

  return {
    key: fs.readFileSync(srvKey),
    cert: fs.readFileSync(srvCert),
    caPath: caCert,
    caPem: fs.readFileSync(caCert),
    sans,
  };
}
