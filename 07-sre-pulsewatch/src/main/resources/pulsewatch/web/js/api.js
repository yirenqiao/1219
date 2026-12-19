// 与服务端 REST API 通信。写请求自动带 CSRF 令牌；语言随 Accept-Language 传给服务端。
import { lang } from './i18n.js';

export const session = { user: null, csrf: '', info: {} };
let onUnauthorized = null;
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export class ApiError extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field || null;
  }
}

export async function api(method, path, body) {
  const headers = { 'Accept-Language': lang(), Accept: 'application/json' };
  const opts = { method, headers, credentials: 'same-origin', cache: 'no-store' };
  if (method !== 'GET') {
    if (session.csrf) headers['X-CSRF-Token'] = session.csrf;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new ApiError(0, 'network', 'network');
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = null; }
  }
  if (!res.ok) {
    const err = (data && data.error) || {};
    if (res.status === 401 && onUnauthorized && path !== '/api/login') onUnauthorized();
    throw new ApiError(res.status, err.code || 'http_' + res.status, err.message || ('HTTP ' + res.status), err.field);
  }
  return data;
}

export const can = {
  edit: () => !!session.user && (session.user.role === 'editor' || session.user.role === 'admin'),
  admin: () => !!session.user && session.user.role === 'admin',
};
