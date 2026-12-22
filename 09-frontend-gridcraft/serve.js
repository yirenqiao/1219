#!/usr/bin/env node
// 零依赖静态文件服务器（Node 22）。用法：node serve.js [端口=4000] [目录=.]
// 设置正确的 MIME 类型、严格的 CSP 与安全响应头；只响应 GET/HEAD；禁止路径穿越。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const port = Number(process.argv[2] || process.env.PORT || 4000);
const root = path.resolve(process.argv[3] || import.meta.dirname);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const server = http.createServer((req, res) => {
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin', 'Content-Security-Policy': CSP, 'Cache-Control': 'no-cache' };
  const send = (code, body, type = 'text/plain; charset=utf-8') => { res.writeHead(code, { ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }); res.end(req.method === 'HEAD' ? undefined : body); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method Not Allowed');
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(400, 'Bad Request'); }
  if (p.includes('\0')) return send(400, 'Bad Request');
  let file = path.join(root, p);
  if (file !== root && !file.startsWith(root + path.sep)) return send(403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (err2, data) => {
      if (err2) return send(404, 'Not Found');
      const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
      if (path.basename(file) === 'sw.js') headers['Service-Worker-Allowed'] = '/';
      res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
      return undefined;
    });
  });
  return undefined;
});
server.listen(port, '127.0.0.1', () => console.log(`GridCraft: http://127.0.0.1:${port}/  (root: ${root})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
