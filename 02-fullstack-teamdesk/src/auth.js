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
  if (expected.length === 0) return false; // 损坏的哈希按校验失败处理，而不是抛错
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
    if (payload === null || typeof payload !== 'object') return null;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

/** 生成临时口令：去掉易混淆字符（0/O、1/l/I），便于管理员口头或 IM 转达。 */
function generatePassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

/** 固定窗口失败计数器，用于登录限流。过期记录会被定期清理，条目数有上限，内存不会无限增长。 */
class FailureLimiter {
  constructor(max = 5, windowMs = 5 * 60 * 1000, maxKeys = 50000) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.hits = new Map();
    this.lastSweep = Date.now();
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
    this.sweep();
    const rec = this._get(key) || { start: Date.now(), count: 0 };
    rec.count += 1;
    this.hits.delete(key); // 重新插入以保持 Map 按最近写入排序，便于淘汰最旧的键
    this.hits.set(key, rec);
    // 攻击者不断更换键时的兜底：超过上限就淘汰最早写入的记录
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
  }
  reset(key) {
    this.hits.delete(key);
  }
  /** 删除所有已过期的记录；force 为 false 时每个窗口最多执行一次，摊还开销为 O(1)。 */
  sweep(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, rec] of this.hits) {
      if (now - rec.start >= this.windowMs) this.hits.delete(key);
    }
  }
  get size() {
    return this.hits.size;
  }
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken, generatePassword, FailureLimiter };
