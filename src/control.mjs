import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isPipe } from './config.mjs';
import { log } from './util.mjs';

// Local control socket for fmuxctl. One JSON request line in, one JSON reply line out.
export function startControl({ socket, methods }) {
  // A Windows named pipe is not a file: nothing to make, remove or chmod. It is gone with the hub.
  const file = !isPipe(socket);
  if (file) {
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    try {
      fs.unlinkSync(socket);
    } catch {
      // no stale socket
    }
  }
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    let buffer = '';
    let handled = false;
    const ac = new AbortController();
    conn.on('close', () => ac.abort());
    conn.setEncoding('utf8');
    conn.on('data', async (chunk) => {
      if (handled) return;
      buffer += chunk;
      const cut = buffer.indexOf('\n');
      if (cut < 0) return;
      handled = true;
      const line = buffer.slice(0, cut);
      buffer = '';
      let reply;
      try {
        const { method, params = {} } = JSON.parse(line);
        const fn = methods[method];
        if (!fn) throw new Error(`unknown method: ${method}`);
        reply = { ok: true, result: await fn(params, { signal: ac.signal }) };
      } catch (err) {
        reply = { ok: false, error: err.message };
      }
      if (!conn.destroyed && conn.writable) conn.end(JSON.stringify(reply) + '\n');
      else if (!conn.destroyed) conn.destroy();
    });
    conn.on('error', () => { ac.abort(); });
  });
  server.listen(socket, () => {
    if (file) fs.chmodSync(socket, 0o600);
    log('info', 'control.listening', { socket });
  });
  return server;
}

export function callControl(socket, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socket);
    let buffer = '';
    const timer = setTimeout(() => conn.destroy(new Error('timed out waiting for fmux')), timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify({ method, params }) + '\n'));
    conn.on('data', (chunk) => { buffer += chunk; });
    conn.on('end', () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(buffer);
        if (reply.ok) resolve(reply.result);
        else reject(new Error(reply.error));
      } catch {
        reject(new Error('bad reply from fmux'));
      }
    });
    conn.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? new Error('fmux is not running') : err);
    });
  });
}
