'use strict';
/* 加固与回归测试：账号管理、工单新功能、运维能力，以及对抗性输入（畸形请求、类型错乱、越权、并发、SSE）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createApp, csvCell } = require('../src/app');
const { openDb, SCHEMA_VERSION } = require('../src/db');
const { FailureLimiter, signToken, generatePassword, verifyPassword } = require('../src/auth');
const { loadConfig } = require('../src/config');
const { pickLang, MESSAGES, LABELS } = require('../src/i18n');

const PASSWORD = 'password-123';
const ROOT = path.join(__dirname, '..');

/** 启动一个独立的内存库实例；errors 收集所有落到 500 分支的异常，测试结束时应为空。 */
async function start(options = {}) {
  const errors = [];
  const app = createApp({ secret: 'test-secret', loginMaxFailuresPerIp: 100000,
    logError: (e) => errors.push(e), ...options });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  async function call(method, p, body, token, headers = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined && body !== null ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body !== undefined && body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应（CSV、静态文件） */ }
    return { status: res.status, data, text, headers: res.headers };
  }
  const register = async (email, name = email.split('@')[0]) =>
    (await call('POST', '/api/auth/register', { email, name, password: PASSWORD })).data;
  const stop = async () => { app.server.closeAllConnections(); await app.close(); };
  return { app, base, port, call, register, errors, stop };
}

/** 直接用 TCP 发送原始请求，返回服务器的全部响应文本（用于 fetch 无法构造的畸形请求）。 */
function raw(port, payload, { timeout = 3000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let out = '';
    const done = () => { socket.destroy(); resolve(out); };
    socket.setTimeout(timeout, done);
    socket.on('data', (d) => { out += d; });
    socket.on('end', done);
    socket.on('error', done);
    socket.on('connect', () => socket.write(payload));
  });
}
const statusOf = (response) => Number((/^HTTP\/1\.1 (\d{3})/.exec(response) || [])[1]);
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

// ---------------------------------------------------------------------------
test('畸形请求目标不会让进程崩溃，也不会返回 500', async () => {
  const s = await start();
  try {
    const cases = [
      ['GET //[ HTTP/1.1', 404],                      // 回归：曾让 new URL 抛出未处理异常，进程直接退出
      ['GET /%E0%A4%A HTTP/1.1', 404],                // 回归：非法百分号编码曾返回 500
      ['GET //evil.example/api/health HTTP/1.1', 404], // 不能被解析成另一个主机后落到 /api/health
      ['GET http://evil.example/ HTTP/1.1', 400],     // absolute-form
      ['GET /%00 HTTP/1.1', 404],
      ['GET /..%2f..%2fpackage.json HTTP/1.1', 404],
      ['GET /api/%E0%A4%A HTTP/1.1', 404],
      ['GET /api/tickets/%31 HTTP/1.1', 404],           // 路径参数不接受百分号编码的数字
      ['OPTIONS * HTTP/1.1', 204],
      ['OPTIONS /api/tickets HTTP/1.1', 204],
      ['OPTIONS / HTTP/1.1', 204],
      ['HEAD / HTTP/1.1', 200],
      ['HEAD /api/health HTTP/1.1', 200],
      ['HEAD /api/events HTTP/1.1', 405],
      ['HEAD /nope HTTP/1.1', 404],
      ['POST / HTTP/1.1', 405],
      ['DELETE /index.html HTTP/1.1', 405],
      ['PUT /api/tickets HTTP/1.1', 405],
      ['TRACE /api/health HTTP/1.1', 405],
      [`GET /${'a'.repeat(5000)} HTTP/1.1`, 404],
      [`GET /api/${'a'.repeat(5000)}?${'q=1&'.repeat(500)} HTTP/1.1`, 404],
    ];
    for (const [line, expected] of cases) {
      const res = await raw(s.port, `${line}\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.equal(statusOf(res), expected, line.slice(0, 60));
    }
    // 超长 URL 由 Node 的头部大小上限拦截（431），同样不能影响后续请求
    assert.equal(statusOf(await raw(s.port, `GET /${'a'.repeat(40000)} HTTP/1.1\r\nHost: x\r\n\r\n`)), 431);
    // 完全不是 HTTP 的数据
    assert.equal(statusOf(await raw(s.port, 'NOT HTTP AT ALL\r\n\r\n')), 400);
    const options = await raw(s.port, 'OPTIONS /api/tickets HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(options, /Allow: GET, POST, HEAD, OPTIONS/);
    const head = await raw(s.port, 'HEAD / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.ok(!head.includes('<html'), 'HEAD 不应带响应体');
    assert.match(head, /Content-Length: \d+/);
    assert.equal((await s.call('GET', '/api/health')).data.status, 'ok');
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('查询参数与路径参数：小数、超大整数、非数字都返回 4xx', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const get = (p) => s.call('GET', p, null, admin.token);
    // 回归：limit/offset 传小数曾让 SQLite 报 datatype mismatch -> 500
    for (const q of ['offset=1.5', 'limit=2.5', 'limit=abc', 'offset=-1', 'limit=1e3', 'offset=99999999999999999999',
      'assignee=abc', 'assignee=1.5', 'status=nope', 'priority=nope']) {
      assert.equal((await get('/api/tickets?' + q)).status, 400, q);
    }
    assert.equal((await get('/api/audit?limit=1.5')).status, 400);
    assert.equal((await get('/api/tickets?limit=0')).status, 200);
    assert.equal((await get('/api/tickets?limit=999999')).status, 200);
    assert.equal((await get('/api/tickets?assignee=none&mine=1&q=%00%27%22')).status, 200);
    // 路径参数超出整数范围：按不存在处理
    for (const id of ['99999999999999999999999999', '9007199254740993', '0', '00000000000000000001x', '-1', '1.5', '1e3', '0x10']) {
      const r = await get(`/api/tickets/${id}`);
      assert.equal(r.status, 404, id);
      const c = await s.call('POST', `/api/tickets/${id}/comments`, { body: 'x' }, admin.token);
      assert.equal(c.status, 404, id);
      assert.equal((await s.call('PATCH', `/api/users/${id}/role`, { role: 'member' }, admin.token)).status, 404, id);
    }
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('每个字段的类型错乱：数字、数组、对象、null、巨大整数、NUL、超长字符串都不会产生 500', async () => {
  const s = await start({ loginMaxFailures: 100000 });
  try {
    const admin = await s.register('a@x.io');
    const member = await s.register('m@x.io');
    let ticket = (await s.call('POST', '/api/tickets', { title: 't' }, admin.token)).data.ticket;
    const BAD = [0, 123, 1.5, -1, 9007199254740993, 1e308, true, false, null, [], ['a'], {}, { a: 1 }, '', '   ',
      'a\u0000b', '\u0000', 'x'.repeat(6000), '\ud800', 'line\nbreak', '<script>alert(1)</script>', '2026-02-31', '99999999999'];
    const FIELDS = [
      ['POST', '/api/auth/register', ['email', 'name', 'password'], null],
      ['POST', '/api/auth/login', ['email', 'password'], null],
      ['POST', '/api/auth/password', ['current_password'], member.token],
      ['PATCH', '/api/me', ['name'], member.token],
      ['POST', '/api/users', ['email', 'name', 'role'], admin.token],
      ['PATCH', `/api/users/${member.user.id}/role`, ['role'], admin.token],
      ['PATCH', `/api/users/${member.user.id}/active`, ['active'], admin.token],
      ['PATCH', `/api/users/${admin.user.id}/active`, ['active'], admin.token],
      ['POST', '/api/tickets', ['title', 'description', 'priority', 'assignee_id', 'due_date'], admin.token],
      ['PATCH', () => `/api/tickets/${ticket.id}`, ['version', 'title', 'description', 'priority', 'assignee_id', 'due_date', 'status'], admin.token],
      ['POST', () => `/api/tickets/${ticket.id}/comments`, ['body'], admin.token],
    ];
    const VALID = { email: 'v@x.io', name: 'V', password: PASSWORD, current_password: 'wrong-current', new_password: 'new-password-1',
      role: 'member', active: true, title: 'ok', body: 'ok' };
    let requests = 0;
    for (const [method, p, fields, token] of FIELDS) {
      for (const field of fields) {
        for (const bad of BAD) {
          const url = typeof p === 'function' ? p() : p;
          const body = {};
          for (const f of fields) if (VALID[f] !== undefined) body[f] = VALID[f];
          if (url.includes('/api/tickets/') && !url.endsWith('/comments')) {
            ticket = (await s.call('GET', url, null, admin.token)).data.ticket;
            body.version = ticket.version;
            delete body.title;
          }
          body[field] = bad;
          const res = await s.call(method, url, body, token);
          requests += 1;
          assert.ok(res.status < 500, `${method} ${url} ${field}=${JSON.stringify(bad).slice(0, 40)} -> ${res.status}`);
          // 明显非法的类型必须被拒绝，而不是被悄悄接受
          if (typeof bad === 'object' && bad !== null) {
            assert.ok(res.status >= 400, `${method} ${url} ${field}=${JSON.stringify(bad)} 应被拒绝，实际 ${res.status}`);
          }
        }
      }
    }
    assert.ok(requests > 500);
    // JSON 无法表示但能写进请求体的数字：1e400 解析为 Infinity
    const inf = await s.call('POST', '/api/tickets', '{"title":"x","assignee_id":1e400}', admin.token);
    assert.equal(inf.status, 400);
    const ver = await s.call('PATCH', `/api/tickets/${ticket.id}`, '{"version":1e400}', admin.token);
    assert.equal(ver.status, 400);
    // 顶层不是对象、深层嵌套、非法 UTF-8
    for (const body of ['[]', 'null', '"str"', '42', '{"a":', '['.repeat(30000), '{"title":"\xff\xfe"}']) {
      const res = await fetch(s.base + '/api/tickets', { method: 'POST', body: Buffer.from(body, 'latin1'),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` } });
      assert.equal(res.status, 400, body.slice(0, 20));
    }
    // 回归：标题里的 NUL 字节曾被接受，读取时在 NUL 处被截断（"a\0b" 读出来是 "a"）
    const nul = await s.call('POST', '/api/tickets', { title: 'a\u0000b' }, admin.token);
    assert.equal(nul.status, 400);
    assert.equal(nul.data.code, 'invalid_chars');
    // 多行字段允许换行与制表符，并统一换行符
    const multi = await s.call('POST', '/api/tickets', { title: 'multi', description: 'a\r\nb\tc' }, admin.token);
    assert.equal(multi.data.ticket.description, 'a\nb\tc');
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('请求体过大返回 413（客户端能读到响应），连接随后仍可用', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const big = await s.call('POST', '/api/tickets', { title: 'x'.repeat(1024 * 1024) }, admin.token);
    assert.equal(big.status, 413);
    assert.equal(big.data.code, 'body_too_large');
    // 分块传输（没有 Content-Length）同样受限
    const chunked = await raw(s.port, 'POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
      'Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n' + '10000\r\n' + 'a'.repeat(65536) + '\r\n' +
      '10000\r\n' + 'a'.repeat(65536) + '\r\n0\r\n\r\n');
    assert.equal(statusOf(chunked), 413);
    assert.equal((await s.call('GET', '/api/me', null, admin.token)).status, 200);
    // 空请求体的 POST 不要求 Content-Type
    assert.equal((await s.call('POST', '/api/auth/login')).status, 400);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------------------
test('权限矩阵：每个接口 × {匿名, 已停用, 成员, 管理员}，且任何响应都不泄露口令哈希', async () => {
  const s = await start();
  try {
    const admin = await s.register('admin@x.io');
    const member = await s.register('member@x.io');
    const victim = await s.register('victim@x.io');
    const gone = await s.register('gone@x.io');
    assert.equal((await s.call('PATCH', `/api/users/${gone.user.id}/active`, { active: false }, admin.token)).status, 200);
    const mk = async () => (await s.call('POST', '/api/tickets', { title: 'matrix' }, admin.token)).data.ticket;
    const shared = await mk();
    const mkComment = async () => (await s.call('POST', `/api/tickets/${shared.id}/comments`, { body: 'c' }, admin.token)).data.comment;
    const doomedTicket = await mk();
    const doomedComment = await mkComment();
    let n = 0;
    // [方法, 路径, 请求体, 期望状态：匿名, 已停用, 成员, 管理员]
    const MATRIX = [
      ['GET', '/api/health', null, 200, 200, 200, 200],
      ['GET', '/api/config', null, 200, 200, 200, 200],
      ['GET', '/api/me', null, 401, 401, 200, 200],
      ['PATCH', '/api/me', () => ({ name: `Name ${++n}` }), 401, 401, 200, 200],
      ['POST', '/api/auth/password', { current_password: 'not-the-password', new_password: 'whatever-123' }, 401, 401, 403, 403],
      ['GET', '/api/users', null, 401, 401, 200, 200],
      ['POST', '/api/users', () => ({ email: `new${++n}@x.io`, name: 'New' }), 401, 401, 403, 201],
      ['PATCH', `/api/users/${victim.user.id}/role`, { role: 'member' }, 401, 401, 403, 200],
      ['PATCH', `/api/users/${victim.user.id}/active`, { active: true }, 401, 401, 403, 200],
      ['POST', `/api/users/${victim.user.id}/reset-password`, {}, 401, 401, 403, 200],
      ['GET', '/api/tickets', null, 401, 401, 200, 200],
      ['GET', '/api/tickets/export.csv', null, 401, 401, 200, 200],
      ['POST', '/api/tickets', { title: 'new' }, 401, 401, 201, 201],
      ['GET', `/api/tickets/${shared.id}`, null, 401, 401, 200, 200],
      ['PATCH', `/api/tickets/${shared.id}`, { version: 999, title: 'x' }, 401, 401, 409, 409],
      ['DELETE', `/api/tickets/${doomedTicket.id}`, null, 401, 401, 403, 204],
      ['POST', `/api/tickets/${shared.id}/comments`, { body: 'hi' }, 401, 401, 201, 201],
      ['DELETE', `/api/tickets/${shared.id}/comments/${doomedComment.id}`, null, 401, 401, 403, 204],
      ['GET', '/api/stats', null, 401, 401, 200, 200],
      ['GET', '/api/audit', null, 401, 401, 403, 200],
    ];
    const actors = [['匿名', null], ['已停用', gone.token], ['成员', member.token], ['管理员', admin.token]];
    const seen = [];
    for (const [method, p, body, ...expected] of MATRIX) {
      for (let i = 0; i < actors.length; i++) {
        const res = await s.call(method, p, typeof body === 'function' ? body() : body, actors[i][1]);
        assert.equal(res.status, expected[i], `${actors[i][0]} ${method} ${p}`);
        seen.push(res.text);
      }
    }
    // 事件流单独验证（成功时连接保持打开，需要主动断开）
    for (const [i, expected] of [401, 401, 200, 200].entries()) {
      const ctrl = new AbortController();
      const res = await fetch(s.base + '/api/events', { signal: ctrl.signal,
        headers: actors[i][1] ? { Authorization: `Bearer ${actors[i][1]}` } : {} });
      assert.equal(res.status, expected, `${actors[i][0]} GET /api/events`);
      ctrl.abort();
    }
    // 令牌也不能通过查询串或 Cookie 传递
    assert.equal((await s.call('GET', `/api/me?token=${admin.token}`)).status, 401);
    assert.equal((await s.call('GET', '/api/me', null, null, { Cookie: `token=${admin.token}` })).status, 401);
    // 伪造 sub 类型、被篡改的令牌
    assert.equal((await s.call('GET', '/api/me', null, signToken({ sub: '1 OR 1=1' }, 'test-secret'))).status, 401);
    assert.equal((await s.call('GET', '/api/me', null, signToken({ sub: 1.5 }, 'test-secret'))).status, 401);
    assert.equal((await s.call('GET', '/api/me', null, admin.token.slice(0, -2) + 'xx')).status, 401);
    const all = seen.join('\n');
    assert.ok(!/password_hash|scrypt\$|token_version/.test(all), '响应中出现了口令哈希或内部字段');
    const audit = (await s.call('GET', '/api/audit?limit=200', null, admin.token)).text;
    assert.ok(!/scrypt\$|password-123/.test(audit));
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------------------
test('账号：改名、修改密码使旧令牌失效、错误的当前密码被拒绝并限流', async () => {
  const s = await start();
  try {
    await s.register('admin@x.io');
    const bob = await s.register('bob@x.io', 'Bob');
    const renamed = await s.call('PATCH', '/api/me', { name: '  Robert  ' }, bob.token);
    assert.equal(renamed.data.user.name, 'Robert');
    assert.equal((await s.call('GET', '/api/me', null, bob.token)).data.user.name, 'Robert');

    const wrong = await s.call('POST', '/api/auth/password', { current_password: 'nope-nope', new_password: 'brand-new-pass' }, bob.token);
    assert.equal(wrong.status, 403);
    assert.equal(wrong.data.code, 'wrong_password');
    assert.equal((await s.call('POST', '/api/auth/password', { current_password: PASSWORD, new_password: 'short' }, bob.token)).status, 400);
    assert.equal((await s.call('POST', '/api/auth/password', { current_password: PASSWORD, new_password: PASSWORD }, bob.token)).data.code, 'same_password');

    // 另一台设备上的会话
    const other = (await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: PASSWORD })).data.token;
    const changed = await s.call('POST', '/api/auth/password', { current_password: PASSWORD, new_password: '  spaced pass  ' }, bob.token);
    assert.equal(changed.status, 200);
    assert.equal((await s.call('GET', '/api/me', null, bob.token)).status, 401, '旧令牌应失效');
    assert.equal((await s.call('GET', '/api/me', null, other)).status, 401, '其他设备的令牌应失效');
    assert.equal((await s.call('GET', '/api/me', null, changed.data.token)).status, 200);
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: PASSWORD })).status, 401);
    // 口令不做 trim：首尾空格是口令的一部分
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: 'spaced pass' })).status, 401);
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: '  spaced pass  ' })).status, 200);

    // 连续输错当前密码被限流
    for (let i = 0; i < 5; i++) {
      await s.call('POST', '/api/auth/password', { current_password: 'bad-guess-' + i, new_password: 'another-pass-1' }, changed.data.token);
    }
    assert.equal((await s.call('POST', '/api/auth/password',
      { current_password: '  spaced pass  ', new_password: 'another-pass-1' }, changed.data.token)).status, 429);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('旧版本注册时被 trim 过的口令，带首尾空格输入仍可登录', async () => {
  const s = await start();
  try {
    await s.register('admin@x.io');
    const { hashPassword } = require('../src/auth');
    // 模拟旧版本：用户输入 "  legacy-pass  "，库里存的是 trim 后的哈希
    s.app.db.prepare('UPDATE users SET password_hash = ? WHERE id = 1').run(hashPassword('legacy-pass'));
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'admin@x.io', password: '  legacy-pass  ' })).status, 200);
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'admin@x.io', password: 'legacy-pass' })).status, 200);
  } finally { await s.stop(); }
});

test('用户管理：创建、角色、停用/启用、重置密码，以及自我保护规则', async () => {
  const s = await start();
  try {
    const admin = await s.register('admin@x.io', 'Admin');
    const bob = await s.register('bob@x.io', 'Bob');
    const A = admin.token;

    // 管理员创建账号，临时口令可以登录
    const created = await s.call('POST', '/api/users', { email: 'Carol@X.io', name: 'Carol', role: 'member' }, A);
    assert.equal(created.status, 201);
    assert.equal(created.data.user.email, 'carol@x.io');
    assert.ok(created.data.temp_password.length >= 12);
    assert.equal((await s.call('POST', '/api/users', { email: 'carol@x.io', name: 'Dup' }, A)).status, 409);
    const carol = (await s.call('POST', '/api/auth/login', { email: 'carol@x.io', password: created.data.temp_password })).data;
    assert.equal(carol.user.role, 'member');

    // 停用：不能停用自己；被停用者的令牌立即失效、无法登录、不能再被指派
    assert.equal((await s.call('PATCH', `/api/users/${admin.user.id}/active`, { active: false }, A)).data.code, 'self_deactivate');
    const ticket = (await s.call('POST', '/api/tickets', { title: 'bob 的工单', assignee_id: bob.user.id }, A)).data.ticket;
    const off = await s.call('PATCH', `/api/users/${bob.user.id}/active`, { active: false }, A);
    assert.equal(off.data.user.active, false);
    assert.equal((await s.call('GET', '/api/tickets', null, bob.token)).status, 401);
    const login = await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: PASSWORD }, null, { 'Accept-Language': 'ja' });
    assert.equal(login.status, 403);
    assert.equal(login.data.code, 'account_disabled');
    assert.match(login.data.error, /無効化/);
    // 口令错误时不透露账号已停用
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: 'wrong-pass-1' })).data.code, 'bad_credentials');
    assert.equal((await s.call('POST', '/api/tickets', { title: 'x', assignee_id: bob.user.id }, A)).data.code, 'assignee_missing');
    // 已指派给停用用户的工单仍可编辑其他字段
    const edited = await s.call('PATCH', `/api/tickets/${ticket.id}`, { version: ticket.version, title: '改标题', assignee_id: bob.user.id }, A);
    assert.equal(edited.status, 200);
    assert.equal(edited.data.ticket.assignee_id, bob.user.id);
    // 停用用户不计入负载统计
    assert.ok(!(await s.call('GET', '/api/stats', null, A)).data.workload.some((w) => w.id === bob.user.id));
    // 重新启用后可以重新登录，但停用前签发的令牌不会“复活”
    assert.equal((await s.call('PATCH', `/api/users/${bob.user.id}/active`, { active: true }, A)).data.user.active, true);
    assert.equal((await s.call('GET', '/api/me', null, bob.token)).status, 401);
    bob.token = (await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: PASSWORD })).data.token;
    assert.equal((await s.call('GET', '/api/me', null, bob.token)).status, 200);

    // 重置密码：旧口令与旧令牌失效，临时口令可登录；不能重置自己
    const reset = await s.call('POST', `/api/users/${bob.user.id}/reset-password`, {}, A);
    assert.equal(reset.status, 200);
    assert.equal((await s.call('GET', '/api/me', null, bob.token)).status, 401);
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: PASSWORD })).status, 401);
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'bob@x.io', password: reset.data.temp_password })).status, 200);
    assert.equal((await s.call('POST', `/api/users/${admin.user.id}/reset-password`, {}, A)).data.code, 'self_reset');
    assert.equal((await s.call('POST', '/api/users/9999/reset-password', {}, A)).status, 404);

    // 最后一名在职管理员：不能降级；有第二名管理员后可以，但对方被停用后又不行
    assert.equal((await s.call('PATCH', `/api/users/${admin.user.id}/role`, { role: 'member' }, A)).data.code, 'last_admin');
    assert.equal((await s.call('PATCH', `/api/users/${carol.user.id}/role`, { role: 'admin' }, A)).status, 200);
    assert.equal((await s.call('PATCH', `/api/users/${carol.user.id}/active`, { active: false }, A)).status, 200);
    assert.equal((await s.call('PATCH', `/api/users/${admin.user.id}/role`, { role: 'member' }, A)).data.code, 'last_admin',
      '回归：已停用的管理员不应计入“剩余管理员”');
    assert.equal((await s.call('PATCH', `/api/users/${carol.user.id}/active`, { active: true }, A)).status, 200);
    carol.token = (await s.call('POST', '/api/auth/login', { email: 'carol@x.io', password: created.data.temp_password })).data.token;
    // carol（管理员）不能停用自己，但可以停用另一名管理员
    assert.equal((await s.call('PATCH', `/api/users/${carol.user.id}/active`, { active: false }, carol.token)).data.code, 'self_deactivate');
    assert.equal((await s.call('PATCH', `/api/users/${admin.user.id}/active`, { active: false }, carol.token)).status, 200);
    assert.equal((await s.call('PATCH', `/api/users/${carol.user.id}/role`, { role: 'member' }, carol.token)).data.code, 'last_admin');

    const audit = (await s.call('GET', '/api/audit?limit=200', null, carol.token)).data.entries.map((e) => e.action);
    for (const action of ['user.create', 'user.deactivate', 'user.reactivate', 'user.password_reset', 'user.role_change']) {
      assert.ok(audit.includes(action), action);
    }
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('TEAMDESK_ALLOW_SIGNUP=false：首个用户仍可注册，之后关闭自助注册', async () => {
  const s = await start({ allowSignup: false });
  try {
    assert.equal((await s.call('GET', '/api/config')).data.allow_signup, true, '没有任何用户时必须允许创建首个管理员');
    const admin = await s.register('admin@x.io');
    assert.equal(admin.user.role, 'admin');
    assert.equal((await s.call('GET', '/api/config')).data.allow_signup, false);
    const denied = await s.call('POST', '/api/auth/register', { email: 'b@x.io', name: 'B', password: PASSWORD }, null, { 'Accept-Language': 'en' });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'signup_closed');
    // 管理员仍可开通账号
    assert.equal((await s.call('POST', '/api/users', { email: 'b@x.io', name: 'B' }, admin.token)).status, 201);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('并发注册同一邮箱：只有一个成功，其余 409，且只产生一名管理员', async () => {
  const s = await start();
  try {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      s.call('POST', '/api/auth/register', { email: i % 2 ? 'Race@X.io' : 'race@x.io', name: `R${i}`, password: PASSWORD })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 11);
    const others = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      s.call('POST', '/api/auth/register', { email: `u${i}@x.io`, name: `U${i}`, password: PASSWORD })));
    assert.ok(others.every((r) => r.status === 201 && r.data.user.role === 'member'));
    const admins = s.app.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    assert.equal(admins, 1);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------------------
test('工单：截止日期校验与清除（纯日历日期，不随时区漂移）', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const mk = (due) => s.call('POST', '/api/tickets', { title: 'due', due_date: due }, admin.token);
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', '20260101', '2026-01-01T00:00:00Z', 'tomorrow', '0000-01-01', 20260101, {}]) {
      assert.equal((await mk(bad)).status, 400, String(bad));
    }
    const ok = await mk('2028-02-29');
    assert.equal(ok.status, 201);
    assert.equal(ok.data.ticket.due_date, '2028-02-29', '原样保存与返回，不做任何时区换算');
    const t = ok.data.ticket;
    const cleared = await s.call('PATCH', `/api/tickets/${t.id}`, { version: t.version, due_date: null }, admin.token);
    assert.equal(cleared.data.ticket.due_date, null);
    assert.equal((await s.call('PATCH', `/api/tickets/${t.id}`, { version: cleared.data.ticket.version, due_date: '' }, admin.token)).data.ticket.version,
      cleared.data.ticket.version, '空字符串等同于清除，没有变化时不增加版本');
    assert.equal((await mk(null)).data.ticket.due_date, null);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('工单：流转错误带本地化状态名；transitions 只给出当前用户可用的流转', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const member = await s.register('m@x.io');
    let t = (await s.call('POST', '/api/tickets', { title: 'flow' }, member.token)).data.ticket;
    const patch = (body, token, lang) => s.call('PATCH', `/api/tickets/${t.id}`, { version: t.version, ...body }, token, lang ? { 'Accept-Language': lang } : {});
    const bad = await patch({ status: 'done' }, member.token, 'ja');
    assert.equal(bad.status, 422);
    assert.equal(bad.data.error, '未着手 から 完了 へは移動できません');
    assert.deepEqual([bad.data.from, bad.data.to, bad.data.allowed], ['todo', 'done', ['in_progress']]);
    assert.equal((await patch({ status: 'done' }, member.token, 'en')).data.error, 'Cannot move from To do to Done');
    assert.equal((await patch({ status: 'done' }, member.token, 'zh')).data.error, '不允许从 待处理 流转到 已完成');
    assert.equal((await patch({ status: 'nope' }, member.token)).status, 400);
    for (const status of ['in_progress', 'review', 'done']) t = (await patch({ status }, member.token)).data.ticket;
    const asMember = (await s.call('GET', `/api/tickets/${t.id}`, null, member.token)).data;
    const asAdmin = (await s.call('GET', `/api/tickets/${t.id}`, null, admin.token)).data;
    assert.deepEqual(asMember.transitions, []);
    assert.deepEqual(asAdmin.transitions, ['review']);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('乐观锁：并发 PATCH 同一版本，恰好一个成功', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const t = (await s.call('POST', '/api/tickets', { title: 'race' }, admin.token)).data.ticket;
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      s.call('PATCH', `/api/tickets/${t.id}`, { version: t.version, title: `writer ${i}` }, admin.token)));
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 19);
    const final = (await s.call('GET', `/api/tickets/${t.id}`, null, admin.token)).data;
    assert.equal(final.ticket.version, t.version + 1);
    assert.equal(final.ticket.title, ok[0].data.ticket.title);
    assert.ok(results.filter((r) => r.status === 409).every((r) => r.data.ticket.id === t.id));
    assert.equal(final.history.filter((h) => h.action === 'ticket.update').length, 1);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('评论删除（作者或管理员）与工单活动记录；删除后不复用工单号', async () => {
  const s = await start();
  try {
    const admin = await s.register('admin@x.io', 'Admin');
    const bob = await s.register('bob@x.io', 'Bob');
    const eve = await s.register('eve@x.io', 'Eve');
    const t = (await s.call('POST', '/api/tickets', { title: '历史' }, bob.token)).data.ticket;
    const other = (await s.call('POST', '/api/tickets', { title: '另一张' }, bob.token)).data.ticket;
    const c1 = (await s.call('POST', `/api/tickets/${t.id}/comments`, { body: 'bob 的评论' }, bob.token)).data.comment;
    const c2 = (await s.call('POST', `/api/tickets/${t.id}/comments`, { body: 'bob 的第二条' }, bob.token)).data.comment;
    assert.equal((await s.call('DELETE', `/api/tickets/${t.id}/comments/${c1.id}`, null, eve.token)).status, 403);
    // 评论必须属于路径中的工单
    assert.equal((await s.call('DELETE', `/api/tickets/${other.id}/comments/${c1.id}`, null, bob.token)).status, 404);
    assert.equal((await s.call('DELETE', `/api/tickets/${t.id}/comments/${c1.id}`, null, bob.token)).status, 204);
    assert.equal((await s.call('DELETE', `/api/tickets/${t.id}/comments/${c1.id}`, null, bob.token)).status, 404);
    assert.equal((await s.call('DELETE', `/api/tickets/${t.id}/comments/${c2.id}`, null, admin.token)).status, 204);
    await s.call('PATCH', `/api/tickets/${t.id}`, { version: t.version, priority: 'urgent', assignee_id: eve.user.id, due_date: '2030-01-01' }, admin.token);
    const detail = (await s.call('GET', `/api/tickets/${t.id}`, null, eve.token)).data;
    assert.equal(detail.comments.length, 0);
    assert.equal(detail.ticket.comment_count, 0);
    assert.deepEqual(detail.history.map((h) => [h.action, h.actor_name]),
      [['ticket.create', 'Bob'], ['comment.delete', 'Bob'], ['comment.delete', 'Admin'], ['ticket.update', 'Admin']]);
    assert.deepEqual(detail.history[3].detail.priority, { from: 'medium', to: 'urgent' });
    assert.deepEqual(detail.history[3].detail.due_date, { from: null, to: '2030-01-01' });

    // 删除最大编号后，新工单不能接受旧页面的写入
    assert.equal((await s.call('DELETE', `/api/tickets/${other.id}`, null, bob.token)).status, 204);
    const fresh = (await s.call('POST', '/api/tickets', { title: '新编号' }, eve.token)).data.ticket;
    assert.ok(fresh.id > other.id);
    assert.equal((await s.call('PATCH', `/api/tickets/${other.id}`,
      { version: other.version, title: '过期编辑' }, bob.token)).status, 404);
    assert.equal((await s.call('DELETE', `/api/tickets/${other.id}`, null, admin.token)).status, 404);
    const h = (await s.call('GET', `/api/tickets/${fresh.id}`, null, eve.token)).data.history;
    assert.deepEqual(h.map((e) => [e.action, e.actor_name]), [['ticket.create', 'Eve']]);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('列表：total、分页、未指派/我负责的筛选、Unicode 不区分大小写搜索', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io');
    const bob = await s.register('b@x.io');
    const mk = (body) => s.call('POST', '/api/tickets', body, admin.token);
    await mk({ title: 'Über CAFÉ report', assignee_id: bob.user.id });
    await mk({ title: 'plain', description: '100%_literal', priority: 'urgent' });
    await mk({ title: 'ＡＢＣ全角' });
    const list = async (q, token = admin.token) => (await s.call('GET', '/api/tickets?' + q, null, token)).data;
    assert.equal((await list('limit=1')).total, 3);
    assert.equal((await list('limit=1')).tickets.length, 1);
    assert.equal((await list('limit=2&offset=2')).tickets.length, 1);
    assert.equal((await list('q=' + encodeURIComponent('über café'))).total, 1, 'SQLite 自带的 LIKE 对非 ASCII 字母区分大小写');
    assert.equal((await list('q=' + encodeURIComponent('%_'))).total, 1);
    assert.equal((await list('q=' + encodeURIComponent('_'))).total, 1);
    assert.equal((await list('assignee=none')).total, 2);
    assert.equal((await list('mine=1', bob.token)).total, 1);
    assert.equal((await list('mine=1')).total, 0);
    assert.equal((await list(`assignee=${bob.user.id}&priority=urgent`)).total, 0);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('CSV 导出：沿用筛选条件、按语言输出表头、防公式注入、正确转义', async () => {
  const s = await start();
  try {
    const admin = await s.register('a@x.io', '=cmd|calc');
    const mk = (body) => s.call('POST', '/api/tickets', body, admin.token);
    await mk({ title: '=HYPERLINK("http://evil","x")', description: '+1+1', priority: 'urgent', due_date: '2030-05-06' });
    await mk({ title: '  @SUM(A1)', description: 'say "hi",\nnew line' });
    await mk({ title: '-2+3', priority: 'low' });
    await mk({ title: '普通工单', description: '正常内容' });
    const res = await s.call('GET', '/api/tickets/export.csv', null, admin.token, { 'Accept-Language': 'en' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/csv/);
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="teamdesk-tickets-\d{8}\.csv"$/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    // fetch 的 text() 会剥掉 BOM，单独确认字节层面存在
    const bytes = Buffer.from(await (await fetch(s.base + '/api/tickets/export.csv', { headers: { Authorization: `Bearer ${admin.token}` } })).arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const lines = res.text.split('\r\n');
    assert.match(lines[0], /^"ID","Title","Status","Priority","Assignee","Reporter","Due date"/);
    assert.ok(res.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`));
    assert.ok(res.text.includes(`"'+1+1"`));
    assert.ok(res.text.includes(`"'@SUM(A1)"`));
    assert.equal(csvCell('  @SUM(A1)'), `"'  @SUM(A1)"`, '前导空白之后的公式字符同样处理');
    assert.ok(res.text.includes(`"'-2+3"`));
    assert.ok(res.text.includes(`"'=cmd|calc"`), '用户名同样要防注入');
    assert.ok(res.text.includes('"say ""hi"",\nnew line"'));
    assert.ok(res.text.includes('"Urgent"') && res.text.includes('"To do"') && res.text.includes('"2030-05-06"'));
    // 没有任何单元格以裸露的公式字符开头
    assert.ok(!/(^|,)"[=+\-@]/m.test(res.text));
    const ja = await s.call('GET', '/api/tickets/export.csv?priority=urgent', null, admin.token, { 'Accept-Language': 'ja' });
    assert.equal(ja.text.trim().split('\r\n').length, 2, '表头 + 1 行');
    assert.match(ja.text, /"番号","タイトル"/);
    assert.match(ja.text, /"緊急"/);
    const zh = await s.call('GET', '/api/tickets/export.csv?q=' + encodeURIComponent('普通'), null, admin.token, { 'Accept-Language': 'zh' });
    assert.match(zh.text, /"编号","标题"/);
    assert.equal(zh.text.trim().split('\r\n').length, 2);
    assert.equal((await s.call('GET', '/api/tickets/export.csv?priority=bogus', null, admin.token)).status, 400);
    assert.equal(csvCell(null), '""');
    assert.equal(csvCell(-5), '"-5"', '数值列（编号、计数）不加前缀');
    assert.equal(csvCell('\tcmd'), `"'\tcmd"`);
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------------------
test('SSE：断开后清理、同一用户连接数上限、改密/停用后服务端主动断开', async () => {
  const s = await start({ maxStreamsPerUser: 3 });
  try {
    const admin = await s.register('a@x.io');
    const bob = await s.register('b@x.io');
    const open = async (token) => {
      const ctrl = new AbortController();
      const res = await fetch(s.base + '/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
      return { res, ctrl, reader: res.ok ? res.body.pipeThrough(new TextDecoderStream()).getReader() : null };
    };
    const streams = [await open(bob.token), await open(bob.token), await open(bob.token)];
    assert.equal(s.app.streamCount(), 3);
    const fourth = await open(bob.token);
    assert.equal(fourth.res.status, 429);
    assert.equal((await fourth.res.json()).code, 'too_many_streams');
    // 上限按用户计：其他用户不受影响
    const adminStream = await open(admin.token);
    assert.equal(adminStream.res.status, 200);
    // 回归：客户端断开后订阅必须被移除，名额随之释放
    streams[0].ctrl.abort();
    assert.ok(await waitFor(() => s.app.streamCount() === 3), '断开的连接没有被清理');
    const again = await open(bob.token);
    assert.equal(again.res.status, 200);

    // 评论事件带最新计数；删除评论也会广播
    await adminStream.reader.read();
    const t = (await s.call('POST', '/api/tickets', { title: 'sse' }, admin.token)).data.ticket;
    const c = (await s.call('POST', `/api/tickets/${t.id}/comments`, { body: 'hi' }, admin.token)).data.comment;
    await s.call('DELETE', `/api/tickets/${t.id}/comments/${c.id}`, null, admin.token);
    let seen = '';
    await waitFor(async () => { seen += (await adminStream.reader.read()).value || ''; return seen.includes('comment.deleted'); });
    assert.match(seen, /event: ticket\.created/);
    assert.match(seen, /event: comment\.created\ndata: .*"comment_count":1/);
    assert.match(seen, /event: comment\.deleted\ndata: .*"comment_count":0/);

    // 停用 bob：他的所有事件流被服务端关闭
    await s.call('PATCH', `/api/users/${bob.user.id}/active`, { active: false }, admin.token);
    assert.ok(await waitFor(() => s.app.streamCount() === 1), '被停用用户的事件流应被关闭');
    const drain = async (reader) => { for (;;) { const { done } = await reader.read(); if (done) return true; } };
    assert.equal(await drain(streams[1].reader), true);
    // 管理员改密：自己的旧事件流也被关闭
    await s.call('POST', '/api/auth/password', { current_password: PASSWORD, new_password: 'new-password-9' }, admin.token);
    assert.ok(await waitFor(() => s.app.streamCount() === 0));
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('SSE：不读取数据的慢消费者被断开，不影响其他订阅者，也不让内存无限增长', async () => {
  const s = await start({ sseMaxBuffer: 64 * 1024 });
  try {
    const admin = await s.register('a@x.io');
    // 慢消费者：建立事件流后暂停读取
    const slow = net.connect(s.port, '127.0.0.1');
    await new Promise((r) => slow.on('connect', r));
    slow.write(`GET /api/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${admin.token}\r\n\r\n`);
    await new Promise((r) => slow.once('data', r));
    slow.pause();
    slow.on('error', () => {});
    // 正常消费者
    const ctrl = new AbortController();
    const res = await fetch(s.base + '/api/events', { headers: { Authorization: `Bearer ${admin.token}` }, signal: ctrl.signal });
    const reader = res.body.getReader();
    let received = 0;
    (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; received += value.length; } } catch { /* 测试结束时中断 */ } })();
    assert.equal(s.app.streamCount(), 2);
    const description = '大'.repeat(5000); // 每个事件约 15 KB
    let sent = 0;
    for (; sent < 3000 && s.app.streamCount() === 2; sent++) {
      const r = await s.call('POST', '/api/tickets', { title: `flood ${sent}`, description }, admin.token);
      assert.equal(r.status, 201);
    }
    assert.equal(s.app.streamCount(), 1, `慢消费者在 ${sent} 个事件后仍未被断开`);
    assert.ok(await waitFor(() => received > sent * 15000), '正常消费者应收到全部事件');
    // 广播继续正常工作
    assert.equal((await s.call('POST', '/api/tickets', { title: 'after' }, admin.token)).status, 201);
    ctrl.abort();
    slow.destroy();
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('优雅停机：存在打开的事件流和空闲长连接时 close() 仍能很快完成', async () => {
  const s = await start({ shutdownGraceMs: 5000 });
  const admin = await s.register('a@x.io');
  const res = await fetch(s.base + '/api/events', { headers: { Authorization: `Bearer ${admin.token}` } });
  const reader = res.body.getReader();
  await reader.read();
  const started = Date.now();
  await s.app.close();
  assert.ok(Date.now() - started < 3000, `close() 用了 ${Date.now() - started}ms`);
  // 客户端看到流正常结束
  let ended = false;
  for (let i = 0; i < 5 && !ended; i++) ended = (await reader.read()).done;
  assert.ok(ended);
  assert.equal(s.app.db.isOpen, false, '数据库应已关闭');
  await assert.rejects(fetch(s.base + '/api/health'));
  await s.app.close(); // 重复调用无副作用
});

// ---------------------------------------------------------------------------
test('登录限流器：过期记录会被清理，键数量有上限', () => {
  const limiter = new FailureLimiter(3, 30, 100);
  for (let i = 0; i < 1000; i++) limiter.fail(`ip|user${i}@x.io`);
  assert.ok(limiter.size <= 100, `回归：Map 曾无限增长，当前 ${limiter.size}`);
  limiter.fail('k'); limiter.fail('k'); limiter.fail('k');
  assert.ok(limiter.blocked('k'));
  const until = Date.now() + 40;
  while (Date.now() < until); // 等待窗口过期
  limiter.fail('trigger');    // 任意一次写入都会顺带清理过期记录
  assert.equal(limiter.size, 1);
  assert.ok(!limiter.blocked('k'));
  limiter.sweep(true);
  assert.equal(limiter.size, 1);
  assert.equal(generatePassword().length, 14);
  assert.notEqual(generatePassword(), generatePassword());
  assert.equal(verifyPassword('x', 'scrypt$abc$'), false);
  assert.equal(verifyPassword('x', 'garbage'), false);
});

test('登录限流：按 IP 的总失败次数上限可防止换邮箱撞库；仅在信任代理时采用 X-Forwarded-For', async () => {
  const s = await start({ loginMaxFailuresPerIp: 8 });
  try {
    await s.register('a@x.io');
    for (let i = 0; i < 8; i++) {
      assert.equal((await s.call('POST', '/api/auth/login', { email: `spray${i}@x.io`, password: 'guess-guess' }, null,
        { 'X-Forwarded-For': `10.0.0.${i}` })).status, 401);
    }
    assert.equal((await s.call('POST', '/api/auth/login', { email: 'a@x.io', password: PASSWORD }, null,
      { 'X-Forwarded-For': '10.9.9.9' })).status, 429, '未信任代理时不能用伪造的 X-Forwarded-For 绕过');
  } finally { await s.stop(); }
  const p = await start({ loginMaxFailures: 2, trustProxy: true });
  try {
    await p.register('a@x.io');
    const attempt = (ip) => p.call('POST', '/api/auth/login', { email: 'a@x.io', password: 'bad-bad-bad' }, null, { 'X-Forwarded-For': ip });
    await attempt('evil, 10.0.0.1'); await attempt('spoofed, 10.0.0.1');
    assert.equal((await attempt('another-spoof, 10.0.0.1')).status, 429, '取最右侧（代理追加）的地址，左侧伪造无效');
    assert.equal((await attempt('10.0.0.2')).status, 401);
  } finally { await p.stop(); }
});

test('Accept-Language 的 q 值与三语文案完整性', () => {
  assert.equal(pickLang('en;q=0.2, ja;q=0.9'), 'ja');
  assert.equal(pickLang('zh;q=0, en'), 'en');
  assert.equal(pickLang('fr, de;q=0.5'), 'zh');
  assert.equal(pickLang('ja;q=abc, en;q=0.1'), 'en');
  assert.equal(pickLang(['en']), 'en');
  for (const [key, texts] of [...Object.entries(MESSAGES), ...Object.entries(LABELS)]) {
    assert.equal(texts.length, 3, key);
    assert.ok(texts.every((x) => typeof x === 'string' && x.trim()), key);
  }
  // 前端文案表同样必须三语齐全，且代码中引用的键都存在
  const src = fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8');
  const I18N = new Function('localStorage', 'navigator', 'document', `${src}; return I18N;`)(
    { getItem: () => null, setItem() {} }, { language: 'en' }, {});
  for (const [key, texts] of Object.entries(I18N.table)) {
    assert.equal(texts.length, 3, key);
    assert.ok(texts.every((x) => typeof x === 'string' && x.trim()), key);
  }
  const used = new Set();
  const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  for (const m of appSrc.matchAll(/\bt\('([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) used.add(m[1]);
  assert.ok(used.size > 80);
  for (const key of used) assert.ok(I18N.table[key], `界面引用了不存在的文案键：${key}`);
  // CSP 约束：页面中不能有内联脚本或内联样式
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html) && !/\sstyle="/.test(html) && !/<style/.test(html));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(appSrc), '前端不得拼接 HTML');
});

// ---------------------------------------------------------------------------
/** 引入 user_version 之前的表结构（与 1.0.0 的 src/db.js 完全一致），用来验证原地升级。 */
const LEGACY_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','review','done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  reporter_id INTEGER NOT NULL REFERENCES users(id), assignee_id INTEGER REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, actor_id INTEGER, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id INTEGER,
  detail TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')));`;

test('数据库迁移：1.0.0 创建的数据库原地升级，数据保留，旧令牌继续可用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teamdesk-migrate-'));
  const file = path.join(dir, 'legacy.db');
  try {
    const { hashPassword } = require('../src/auth');
    const legacy = new DatabaseSync(file);
    legacy.exec('PRAGMA journal_mode = WAL;');
    legacy.exec(LEGACY_SCHEMA);
    legacy.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)').run('old@x.io', '老用户', hashPassword(PASSWORD), 'admin');
    legacy.prepare('INSERT INTO tickets (title, reporter_id, assignee_id, status) VALUES (?,?,?,?)').run('旧工单', 1, 1, 'review');
    legacy.prepare('INSERT INTO comments (ticket_id, author_id, body) VALUES (1, 1, ?)').run('旧评论');
    legacy.prepare("INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES (1, 'ticket.create', 'ticket', 1, '{}')").run();
    legacy.exec("INSERT INTO audit_log (action, entity, entity_id) VALUES ('ticket.delete','ticket',42)");
    assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 0);
    legacy.close();

    const errors = [];
    const app = createApp({ dbPath: file, secret: 'test-secret', logError: (e) => errors.push(e) });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    assert.equal(app.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const cols = (t) => app.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.ok(cols('users').includes('active') && cols('users').includes('token_version'));
    assert.ok(cols('tickets').includes('due_date'));
    // 1.0.0 签发的令牌没有 tv 字段，升级后仍然有效
    const oldToken = signToken({ sub: 1 }, 'test-secret');
    const auth = { Authorization: `Bearer ${oldToken}`, 'Content-Type': 'application/json' };
    const me = await (await fetch(base + '/api/me', { headers: auth })).json();
    assert.deepEqual([me.user.name, me.user.role, me.user.active], ['老用户', 'admin', true]);
    const detail = await (await fetch(base + '/api/tickets/1', { headers: auth })).json();
    assert.equal(detail.ticket.title, '旧工单');
    assert.equal(detail.ticket.due_date, null);
    assert.equal(detail.comments[0].body, '旧评论');
    const created = await fetch(base + '/api/tickets', { method: 'POST', headers: auth,
      body: JSON.stringify({ title: '迁移后新建' }) });
    assert.equal((await created.json()).ticket.id, 43);
    assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(detail.history.length, 1);
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'old@x.io', password: PASSWORD }) });
    assert.equal(login.status, 200);
    const patched = await fetch(base + '/api/tickets/1', { method: 'PATCH', headers: auth,
      body: JSON.stringify({ version: 1, due_date: '2030-01-01', status: 'done' }) });
    assert.equal(patched.status, 200);
    app.server.closeAllConnections();
    await app.close();
    assert.deepEqual(errors, []);

    // 再次打开：迁移幂等，数据仍在
    const again = openDb(file);
    assert.equal(again.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(again.prepare('SELECT due_date FROM tickets WHERE id = 1').get().due_date, '2030-01-01');
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
    // 版本比程序新的数据库拒绝打开，而不是带着未知结构运行
    again.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    again.close();
    assert.throws(() => openDb(file), /高于/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('配置校验：生产环境必须提供足够长的 TEAMDESK_SECRET', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /TEAMDESK_SECRET/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', TEAMDESK_SECRET: 'x'.repeat(31) }), /32/);
  assert.equal(loadConfig({ NODE_ENV: 'production', TEAMDESK_SECRET: 'x'.repeat(32) }).production, true);
  const dev = loadConfig({});
  assert.equal(dev.secret, undefined);
  assert.equal(dev.warnings.length, 1);
  assert.deepEqual([dev.port, dev.allowSignup, dev.trustProxy, dev.accessLog], [3000, true, false, true]);
  assert.equal(loadConfig({ TEAMDESK_ALLOW_SIGNUP: 'false' }).allowSignup, false);
  assert.equal(loadConfig({ TEAMDESK_ALLOW_SIGNUP: '0' }).allowSignup, false);
  assert.equal(loadConfig({ TEAMDESK_ALLOW_SIGNUP: 'true' }).allowSignup, true);
  assert.equal(loadConfig({ TEAMDESK_TRUST_PROXY: 'TRUE' }).trustProxy, true);
  assert.equal(loadConfig({ PORT: '0' }).port, 0);
  assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
});

/** 以子进程方式运行真正的 server.js。 */
function runServer(env) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server.js')],
    { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return { child, exited, output: () => out };
}

test('server.js：生产环境缺少密钥时拒绝启动', async () => {
  const a = runServer({ NODE_ENV: 'production', PORT: '0', TEAMDESK_DB: ':memory:' });
  assert.equal((await a.exited).code, 1);
  assert.match(a.output(), /TEAMDESK_SECRET/);
  const b = runServer({ NODE_ENV: 'production', PORT: '0', TEAMDESK_DB: ':memory:', TEAMDESK_SECRET: 'too-short' });
  assert.equal((await b.exited).code, 1);
});

test('server.js：访问日志不含令牌/查询串/请求体，SIGTERM 优雅退出', async () => {
  const secret = 'S'.repeat(40);
  const srv = runServer({ NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1', TEAMDESK_DB: ':memory:', TEAMDESK_SECRET: secret });
  try {
    assert.ok(await waitFor(() => /http:\/\/localhost:(\d+)/.test(srv.output())), srv.output());
    const base = `http://127.0.0.1:${/http:\/\/localhost:(\d+)/.exec(srv.output())[1]}`;
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.schema_version, SCHEMA_VERSION);
    const reg = await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@x.io', name: 'A', password: 'super-secret-pw' }) })).json();
    await fetch(base + '/api/tickets?q=confidential-search-term', { headers: { Authorization: `Bearer ${reg.token}` } });
    await fetch(base + '/api/nope');
    // 保持一个事件流打开，验证停机不会被它卡住
    const stream = await fetch(base + '/api/events', { headers: { Authorization: `Bearer ${reg.token}` } });
    assert.equal(stream.status, 200);
    assert.ok(await waitFor(() => /GET \/api\/nope 404/.test(srv.output())));
    const log = srv.output();
    assert.match(log, /^\d{4}-\d\d-\d\dT[\d:.]+Z GET \/api\/health 200 \d+\.\dms$/m);
    assert.match(log, /POST \/api\/auth\/register 201 /);
    assert.match(log, /GET \/api\/tickets 200 /);
    assert.ok(!log.includes(reg.token) && !log.includes('super-secret-pw') && !log.includes(secret));
    assert.ok(!log.includes('confidential-search-term'), '查询串不应进入日志');
    srv.child.kill('SIGTERM');
    const { code } = await srv.exited;
    assert.equal(code, 0);
    assert.match(srv.output(), /已停止/);
  } finally { srv.child.kill('SIGKILL'); }
});

test('静态资源：安全响应头、no-cache、目录与隐藏路径不可访问', async () => {
  const s = await start();
  try {
    for (const p of ['/', '/app.js', '/i18n.js', '/style.css']) {
      const res = await fetch(s.base + p);
      assert.equal(res.status, 200, p);
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
      assert.match(res.headers.get('content-security-policy'), /base-uri 'none'/);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
    }
    for (const p of ['/..%2fserver.js', '/%2e%2e%2fsrc/app.js', '/..%5c..%5cserver.js', '/index.html/', '/index.html%00.js', '/api', '/API/health']) {
      assert.equal((await fetch(s.base + p)).status, 404, p);
    }
    assert.deepEqual(s.errors, []);
  } finally { await s.stop(); }
});

test('游标分页期间删除第一页工单、改变优先级和新增工单不影响后续页', async () => {
  const s = await start();
  try {
    const { token } = await s.register('paging@x.io');
    s.app.db.exec("INSERT INTO tickets(title,reporter_id) VALUES ('a',1),('b',1),('c',1)");
    const first = (await s.call('GET', '/api/tickets?before=0&limit=2', null, token)).data;
    assert.deepEqual(first.tickets.map(t => t.id), [3, 2]);
    await s.call('DELETE', '/api/tickets/3', null, token);
    await s.call('PATCH', '/api/tickets/1', { priority: 'urgent', version: 1 }, token);
    await s.call('POST', '/api/tickets', { title: 'd' }, token);
    const last = (await s.call('GET', '/api/tickets?limit=2&before=' + first.nextBefore, null, token)).data;
    assert.deepEqual(last.tickets.map(t => t.id), [1]);
    assert.equal(last.nextBefore, null);
    assert.equal((await s.call('GET', '/api/tickets?before=-1', null, token)).status, 400);
  } finally { await s.stop(); }
});

test('CSV 导出明确标记超过两万条的筛选结果', async () => {
  const s = await start();
  try {
    const { token } = await s.register('export@x.io');
    s.app.db.exec(`WITH RECURSIVE c(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM c WHERE n<20001)
      INSERT INTO tickets(title, reporter_id) SELECT 'Ticket '||n, 1 FROM c`);
    const r = await s.call('GET', '/api/tickets/export.csv', null, token);
    assert.equal(r.headers.get('X-Total-Count'), '20001');
    assert.equal(r.headers.get('X-Exported-Count'), '20000');
    assert.equal(r.text.trim().split('\r\n').length, 20001);
  } finally { await s.stop(); }
});
