'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signToken, verifyToken, hashPassword, verifyPassword } = require('../src/auth');

let base, server;
test.before(async () => {
  ({ server } = createApp({ secret: 'test-secret' }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: res.status === 204 ? null : await res.json() };
}
const register = (email, name) => call('POST', '/api/auth/register', { email, name, password: 'password-123' });

let admin, member;
test('注册：首个用户为管理员，其后为成员', async () => {
  admin = (await register('admin@x.io', 'Admin')).data;
  member = (await register('bob@x.io', 'Bob')).data;
  assert.equal(admin.user.role, 'admin');
  assert.equal(member.user.role, 'member');
  assert.equal(admin.user.password_hash, undefined);
  assert.equal((await register('bob@x.io', 'Dup')).status, 409);
  assert.equal((await call('POST', '/api/auth/register', { email: 'a@b.c', name: 'x', password: 'short' })).status, 400);
});

test('未认证与伪造令牌被拒绝', async () => {
  assert.equal((await call('GET', '/api/tickets')).status, 401);
  assert.equal((await call('GET', '/api/tickets', null, signToken({ sub: 1 }, 'wrong-secret'))).status, 401);
  const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' +
    Buffer.from('{"sub":1,"exp":9999999999}').toString('base64url') + '.';
  assert.equal((await call('GET', '/api/me', null, none)).status, 401);
});

test('令牌与口令工具', () => {
  assert.equal(verifyToken(signToken({ sub: 7 }, 's'), 's').sub, 7);
  assert.equal(verifyToken(signToken({ sub: 7 }, 's', -1), 's'), null);
  const hash = hashPassword('hunter2-hunter2');
  assert.ok(verifyPassword('hunter2-hunter2', hash));
  assert.ok(!verifyPassword('wrong', hash));
});

let ticket;
test('创建与查询工单', async () => {
  const res = await call('POST', '/api/tickets',
    { title: '修复 100% 的_bug', priority: 'high', assignee_id: member.user.id }, member.token);
  assert.equal(res.status, 201);
  ticket = res.data.ticket;
  assert.equal(ticket.status, 'todo');
  assert.equal(ticket.assignee_name, 'Bob');
  await call('POST', '/api/tickets', { title: '另一个任务' }, admin.token);

  assert.equal((await call('GET', '/api/tickets?priority=high', null, admin.token)).data.tickets.length, 1);
  // LIKE 通配符被转义：搜索 "%" 只匹配字面量
  assert.equal((await call('GET', '/api/tickets?q=%25', null, admin.token)).data.tickets.length, 1);
  assert.equal((await call('GET', "/api/tickets?q=' OR 1=1--", null, admin.token)).data.tickets.length, 0);
  assert.equal((await call('POST', '/api/tickets', { title: 'x', assignee_id: 999 }, admin.token)).status, 400);
  assert.equal((await call('POST', '/api/tickets', { title: 'x', priority: 'asap' }, admin.token)).status, 400);
});

test('状态机：只允许相邻流转', async () => {
  const bad = await call('PATCH', `/api/tickets/${ticket.id}`, { status: 'done', version: ticket.version }, member.token);
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.data.allowed, ['in_progress']);
  const ok = await call('PATCH', `/api/tickets/${ticket.id}`, { status: 'in_progress', version: ticket.version }, member.token);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ticket.version, ticket.version + 1);
});

test('乐观锁：旧版本更新返回 409 与最新数据', async () => {
  const stale = await call('PATCH', `/api/tickets/${ticket.id}`, { title: '冲突', version: ticket.version }, admin.token);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.ticket.status, 'in_progress');
  ticket = stale.data.ticket;
});

test('完成后记录关闭时间，仅管理员可重新打开', async () => {
  for (const status of ['review', 'done']) {
    ticket = (await call('PATCH', `/api/tickets/${ticket.id}`, { status, version: ticket.version }, member.token)).data.ticket;
  }
  assert.ok(ticket.closed_at);
  const reopen = { status: 'review', version: ticket.version };
  assert.equal((await call('PATCH', `/api/tickets/${ticket.id}`, reopen, member.token)).status, 403);
  const res = await call('PATCH', `/api/tickets/${ticket.id}`, reopen, admin.token);
  assert.equal(res.status, 200);
  assert.equal(res.data.ticket.closed_at, null);
});

test('评论与详情', async () => {
  assert.equal((await call('POST', `/api/tickets/${ticket.id}/comments`, { body: '<b>已复现</b>' }, admin.token)).status, 201);
  assert.equal((await call('POST', '/api/tickets/9999/comments', { body: 'x' }, admin.token)).status, 404);
  const detail = (await call('GET', `/api/tickets/${ticket.id}`, null, member.token)).data;
  assert.equal(detail.comments[0].body, '<b>已复现</b>');
  assert.equal(detail.ticket.comment_count, 1);
});

test('权限：成员不能改角色、看审计、删他人工单', async () => {
  assert.equal((await call('PATCH', `/api/users/${member.user.id}/role`, { role: 'admin' }, member.token)).status, 403);
  assert.equal((await call('GET', '/api/audit', null, member.token)).status, 403);
  const others = (await call('POST', '/api/tickets', { title: '管理员的工单' }, admin.token)).data.ticket;
  assert.equal((await call('DELETE', `/api/tickets/${others.id}`, null, member.token)).status, 403);
  assert.equal((await call('DELETE', `/api/tickets/${others.id}`, null, admin.token)).status, 204);
  assert.equal((await call('PATCH', `/api/users/${admin.user.id}/role`, { role: 'member' }, admin.token)).status, 409);
});

test('统计与审计日志', async () => {
  const stats = (await call('GET', '/api/stats', null, member.token)).data;
  assert.equal(stats.by_status.review, 1);
  assert.equal(stats.workload[0].name, 'Bob');
  const audit = (await call('GET', '/api/audit', null, admin.token)).data.entries;
  assert.ok(audit.some((e) => e.action === 'ticket.update' && e.detail.status));
  assert.ok(audit.some((e) => e.action === 'ticket.delete'));
});

test('SSE 推送工单事件', async () => {
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/events', { headers: { Authorization: `Bearer ${member.token}` }, signal: ctrl.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read(); // ": connected"
  await call('POST', '/api/tickets', { title: '实时事件' }, admin.token);
  const { value } = await reader.read();
  assert.match(value, /event: ticket\.created/);
  assert.match(value, /实时事件/);
  ctrl.abort();
});

test('登录限流：连续失败后返回 429', async () => {
  const creds = { email: 'bob@x.io', password: 'wrong-password' };
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/auth/login', creds)).status, 401);
  assert.equal((await call('POST', '/api/auth/login', creds)).status, 429);
  assert.equal((await call('POST', '/api/auth/login', { email: 'admin@x.io', password: 'password-123' })).status, 200);
});

test('输入与静态文件防护', async () => {
  const raw = await fetch(base + '/api/tickets', { method: 'POST', body: '{bad',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` } });
  assert.equal(raw.status, 400);
  const form = await fetch(base + '/api/auth/login', { method: 'POST', body: 'a=b',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  assert.equal((await fetch(base + '/%2e%2e/package.json')).status, 404);
  assert.equal((await call('PUT', '/api/tickets', { a: 1 }, admin.token)).status, 405);
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
});

test('错误信息按 Accept-Language 返回中/日/英', async () => {
  const { MESSAGES, pickLang } = require('../src/i18n');
  for (const [code, texts] of Object.entries(MESSAGES)) assert.equal(texts.filter(Boolean).length, 3, code);
  assert.equal(pickLang('ja-JP,ja;q=0.9,en;q=0.8'), 'ja');
  assert.equal(pickLang('fr-FR, en;q=0.5'), 'en');
  assert.equal(pickLang(undefined), 'zh');
  const ask = async (lang) => (await (await fetch(base + '/api/tickets/9999',
    { headers: { Authorization: `Bearer ${admin.token}`, ...(lang ? { 'Accept-Language': lang } : {}) } })).json());
  assert.deepEqual(await ask('zh-CN'), { error: '工单不存在', code: 'ticket_not_found' });
  assert.deepEqual(await ask('ja'), { error: 'チケットが存在しません', code: 'ticket_not_found' });
  assert.deepEqual(await ask('en-US'), { error: 'Ticket not found', code: 'ticket_not_found' });
  const res = await fetch(base + '/api/tickets', { method: 'POST', body: JSON.stringify({ title: '' }),
    headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en', Authorization: `Bearer ${admin.token}` } });
  assert.equal((await res.json()).error, 'title must be 1-140 characters long');
});
