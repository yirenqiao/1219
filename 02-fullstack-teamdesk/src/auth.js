'use strict';
const crypto = require('node:crypto');

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/** scrypt 口令哈希，格式：scrypt$<salt>$<hash> */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${b64(salt)}$${b64(hash)}`;
}

function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = crypto.scryptSync(password, Buffer.from(salt, 'base64url'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/** 手写 HS256 JWT：仅接受固定算法，校验签名与过期时间。 */
function signToken(payload, secret, ttlSeconds = 8 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function verifyToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url'));
    const payload = JSON.parse(Buffer.from(body, 'base64url'));
    if (header.alg !== 'HS256') return null;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

/** 固定窗口失败计数器，用于登录限流。 */
class FailureLimiter {
  constructor(max = 5, windowMs = 5 * 60 * 1000) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  _get(key) {
    const rec = this.hits.get(key);
    if (rec && Date.now() - rec.start < this.windowMs) return rec;
    this.hits.delete(key);
    return null;
  }
  blocked(key) {
    const rec = this._get(key);
    return !!rec && rec.count >= this.max;
  }
  fail(key) {
    const rec = this._get(key) || { start: Date.now(), count: 0 };
    rec.count += 1;
    this.hits.set(key, rec);
  }
  reset(key) {
    this.hits.delete(key);
  }
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken, FailureLimiter };
