'use strict';

const FALSY = ['0', 'false', 'no', 'off'];
const flag = (value, fallback) => (value === undefined || value === '' ? fallback : !FALSY.includes(String(value).toLowerCase()));

/**
 * 从环境变量读取并校验运行配置；配置不合法时抛出 Error（server.js 负责打印并以非 0 状态退出）。
 * 生产环境（NODE_ENV=production）必须提供至少 32 个字符的 TEAMDESK_SECRET，
 * 否则每次重启都会让所有人掉线，弱密钥还会让令牌可以被伪造。
 */
function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const secret = env.TEAMDESK_SECRET || '';
  const warnings = [];
  if (production && secret.length < 32) {
    throw new Error('生产环境必须设置长度不少于 32 个字符的 TEAMDESK_SECRET' +
      '（可用 `node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"` 生成）');
  }
  if (!secret) warnings.push('未设置 TEAMDESK_SECRET，使用随机密钥（重启后登录态失效）');
  else if (secret.length < 32) warnings.push('TEAMDESK_SECRET 少于 32 个字符，仅适合本地开发');

  let port = 3000;
  if (env.PORT !== undefined && env.PORT !== '') {
    port = Number(env.PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT 不是合法端口：${env.PORT}`);
  }
  return {
    production,
    port,
    host: env.HOST || undefined, // 不指定时由 Node 监听所有地址（含 IPv6）
    dbPath: env.TEAMDESK_DB || 'teamdesk.db',
    secret: secret || undefined,
    allowSignup: flag(env.TEAMDESK_ALLOW_SIGNUP, true),
    trustProxy: flag(env.TEAMDESK_TRUST_PROXY, false),
    accessLog: flag(env.TEAMDESK_ACCESS_LOG, true),
    warnings,
  };
}

module.exports = { loadConfig };
