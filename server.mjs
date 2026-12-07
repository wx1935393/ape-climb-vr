// Tiny static server. HTTP on :8080 (use with `adb reverse tcp:8080 tcp:8080` -> http://localhost:8080
// on the Quest, which counts as a secure context), and HTTPS on :8443 with a self-signed
// certificate (generated with openssl into ./certs on first run) for Wi-Fi access.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const HTTP_PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const ALLOWED = ['index.html', 'src', 'vendor'];

function handler(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(root, p));
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || !ALLOWED.some(a => rel === a || rel.startsWith(a + path.sep))) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

http.createServer(handler).listen(HTTP_PORT, () => console.log(`HTTP  http://localhost:${HTTP_PORT}`));

if (!process.env.NO_HTTPS) {
  const dir = path.join(root, 'certs');
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  try {
    if (!fs.existsSync(key)) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
        '-days', '825', '-subj', '/CN=ape-climb-vr'], { stdio: 'ignore' });
    }
    https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, handler).listen(HTTPS_PORT, () => {
      const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
      for (const ip of ips) console.log(`HTTPS https://${ip}:${HTTPS_PORT}  (accept the self-signed certificate warning)`);
    });
  } catch (e) {
    console.log('HTTPS disabled (openssl not available):', e.message);
  }
}
