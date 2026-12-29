#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const host = process.env.AGY_CODEX_DEMO_HOST || '127.0.0.1';
const port = Number(process.env.AGY_CODEX_DEMO_PORT || 4795);

const ALLOWED_FILES = new Map([
  ['/', path.join(root, 'docs', 'demo.html')],
  ['/docs/demo.html', path.join(root, 'docs', 'demo.html')],
  ['/server/ui/dashboard.html', path.join(root, 'server', 'ui', 'dashboard.html')],
  ['/assets/logo.svg', path.join(root, 'assets', 'logo.svg')],
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/') {
    res.writeHead(302, { Location: `/docs/demo.html${url.search}` });
    res.end();
    return;
  }
  const target = ALLOWED_FILES.get(url.pathname);
  if (!target || !fs.existsSync(target)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(target).pipe(res);
});

server.listen(port, host, () => {
  console.log(`Sanitized AGY Codex Worker demo running at http://${host}:${port}/docs/demo.html`);
  console.log('This demo uses 100% synthetic data and never connects to Codex Desktop or agy CLI.');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
