'use strict';
const fs = require('node:fs');
const path = require('node:path');

class HttpError extends Error {
  /** code 对应 i18n.js 中的文案键，params 用于填充占位符，extra 原样并入响应体。 */
  constructor(status, code, params = {}, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.params = params;
    this.extra = extra;
  }
}

/** 极简路由：'/api/tickets/:id' 形式的模式编译为正则。 */
class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, ...handlers) {
    const keys = [];
    // 路径参数最多 15 位数字，保证落在 JS 安全整数范围内；更长的数字串直接视为不存在的路径
    const regex = new RegExp(
      '^' + pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), '(\\d{1,15})')) + '/?$');
    this.routes.push({ method, regex, keys, handlers, pattern });
  }
  match(method, pathname) {
    const allowed = new Set();
    for (const r of this.routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      allowed.add(r.method);
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = Number(m[i + 1])));
      return { handlers: r.handlers, params, pattern: r.pattern };
    }
    return allowed.size ? { methodNotAllowed: true, allowed: [...allowed] } : null;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * 读取 JSON 请求体。GET/HEAD/DELETE 不读取；空请求体视为 {}（便于无参数的 POST）。
 * 超过上限时不再缓存内容，但会继续丢弃读取剩余数据（最多 drainCap 字节 / 2 秒）后再回 413：
 * 如果在客户端还在上传时就关闭连接，对方往往只能看到连接被重置而看不到 413。
 */
function readJson(req, limit = 64 * 1024, drainCap = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') return resolve({});
    let size = 0;
    let overflow = false;
    let timer = null;
    const chunks = [];
    const rejectTooLarge = (drained) => {
      clearTimeout(timer);
      // 没有读完请求体时，响应后必须断开连接，不能复用
      reject(Object.assign(new HttpError(413, 'body_too_large'), { closeConnection: !drained }));
    };
    const startOverflow = () => {
      overflow = true;
      chunks.length = 0;
      timer = setTimeout(() => { req.pause(); rejectTooLarge(false); }, 2000);
    };
    if (Number(req.headers['content-length']) > limit) startOverflow();
    req.on('data', (c) => {
      size += c.length;
      if (overflow) {
        if (size > drainCap) { req.pause(); rejectTooLarge(false); }
      } else if (size > limit) startOverflow();
      else chunks.push(c);
    });
    req.on('end', () => {
      if (overflow) return rejectTooLarge(true);
      if (size === 0) return resolve({});
      if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
        return reject(new HttpError(415, 'json_required'));
      }
      try {
        const data = JSON.parse(utf8.decode(Buffer.concat(chunks)));
        if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error();
        resolve(data);
      } catch {
        reject(new HttpError(400, 'bad_json'));
      }
    });
    const aborted = () => { clearTimeout(timer); reject(new HttpError(400, 'bad_json')); };
    req.on('error', aborted);
    req.on('aborted', aborted);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

/**
 * 发送静态文件。返回 false 表示文件不存在（或路径非法），由调用方回 404。
 * 文件一次性读入内存再发送：前端资源都很小，避免了流在发送中途出错导致进程异常。
 */
function serveStatic(root, pathname, req, res) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return false; // 非法的百分号编码
  }
  if (rel.includes('\0') || rel.endsWith('/')) return false;
  const file = path.resolve(root, rel);
  // 解析后必须仍位于静态根目录内，防止 ../ 穿越
  if (!file.startsWith(path.resolve(root) + path.sep)) return false;
  let content;
  try {
    if (!fs.statSync(file).isFile()) return false;
    content = fs.readFileSync(file);
  } catch {
    return false;
  }
  res.writeHead(200, { ...SECURITY_HEADERS,
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': content.length,
    // no-cache：浏览器每次都向服务器确认，升级后不会继续使用旧的前端脚本
    'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : content);
  return true;
}

module.exports = { HttpError, Router, readJson, sendJson, serveStatic, SECURITY_HEADERS };
