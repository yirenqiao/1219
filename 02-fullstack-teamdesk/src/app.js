'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, transaction, SCHEMA_VERSION } = require('./db');
const { hashPassword, verifyPassword, signToken, verifyToken, generatePassword, FailureLimiter } = require('./auth');
const { pickLang, translate, label } = require('./i18n');
const { HttpError, Router, readJson, sendJson, serveStatic, SECURITY_HEADERS } = require('./http');
const { version: APP_VERSION } = require('../package.json');

const STATUSES = ['todo', 'in_progress', 'review', 'done'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const ROLES = ['admin', 'member'];
// 工单状态机：只允许在相邻阶段间流转
const TRANSITIONS = {
  todo: ['in_progress'],
  in_progress: ['todo', 'review'],
  review: ['in_progress', 'done'],
  done: ['review'],
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 单行字段拒绝全部控制字符；多行字段只放行制表符与换行。NUL 字节会让 SQLite 文本在读取时被截断。
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_MULTILINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const TICKET_SELECT = `
  SELECT t.*, r.name AS reporter_name, a.name AS assignee_name,
         (SELECT COUNT(*) FROM comments c WHERE c.ticket_id = t.id) AS comment_count
  FROM tickets t
  JOIN users r ON r.id = t.reporter_id
  LEFT JOIN users a ON a.id = t.assignee_id`;
const TICKET_ORDER = `ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
  t.id DESC`;

function str(value, field, { min = 1, max = 200, multiline = false } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_string', { field });
  if ((multiline ? CONTROL_MULTILINE_RE : CONTROL_RE).test(value)) throw new HttpError(400, 'invalid_chars', { field });
  const v = (multiline ? value.replace(/\r\n?/g, '\n') : value).trim();
  if (v.length < min || v.length > max) throw new HttpError(400, 'invalid_length', { field, min, max });
  return v;
}

/** 口令不做 trim（首尾空格也是口令的一部分），只限制类型、长度并拒绝 NUL。 */
function passwordField(value, field, { min = 8, max = 128 } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_string', { field });
  if (value.includes('\0')) throw new HttpError(400, 'invalid_chars', { field });
  if (value.length < min || value.length > max) throw new HttpError(400, 'invalid_length', { field, min, max });
  return value;
}

/** 兼容旧版本：早期注册时口令会被 trim，首尾带空格的口令在原样校验失败后按 trim 后的值再校验一次。 */
function matchesPassword(password, hash) {
  if (verifyPassword(password, hash)) return true;
  const trimmed = password.trim();
  return trimmed !== password && trimmed !== '' && verifyPassword(trimmed, hash);
}

function oneOf(value, field, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new HttpError(400, 'invalid_choice', { field, allowed: allowed.join('/') });
  }
  return value;
}

function bool(value, field) {
  if (typeof value !== 'boolean') throw new HttpError(400, 'invalid_boolean', { field });
  return value;
}

/** 截止日期是不带时区的日历日期（YYYY-MM-DD）；null 表示清除。 */
function dateOrNull(value, field) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE_RE.test(value)) throw new HttpError(400, 'invalid_date', { field });
  const d = new Date(`${value}T00:00:00Z`);
  // 2026-02-31 这类不存在的日期会被 Date 进位，往返比较可以识别出来
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value || value < '1970-01-01') {
    throw new HttpError(400, 'invalid_date', { field });
  }
  return value;
}

/** 查询串里的非负整数；缺省返回 fallback，格式不对返回 400（而不是把小数交给 SQLite 的 LIMIT 报错）。 */
function queryInt(query, name, fallback, max) {
  const raw = query.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,9}$/.test(raw)) throw new HttpError(400, 'invalid_integer', { field: name });
  return Math.min(Number(raw), max);
}

/** CSV 单元格：防公式注入（以 = + - @ 或制表符/回车开头的内容前加单引号），并按 RFC 4180 加引号转义。 */
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let s = String(value);
  if (typeof value === 'string' && /^[\s]*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function createApp({
  dbPath = ':memory:',
  secret = crypto.randomBytes(32).toString('hex'),
  publicDir = path.join(__dirname, '..', 'public'),
  allowSignup = true,
  trustProxy = false,
  maxStreamsPerUser = 5,
  loginMaxFailures = 5,
  loginMaxFailuresPerIp = 100,
  bodyLimit = 64 * 1024,
  sseMaxBuffer = 1024 * 1024,
  shutdownGraceMs = 10000,
  log = null, // 访问日志输出函数，如 console.log；null 表示不输出
  logError = console.error,
} = {}) {
  const db = openDb(dbPath);
  const router = new Router();
  const limiter = new FailureLimiter(loginMaxFailures);
  const ipLimiter = new FailureLimiter(loginMaxFailuresPerIp);
  const subscribers = new Map(); // res -> { userId, exp }
  const startedAt = Date.now();
  let closing = false;
  // 用户不存在时也做一次等价的 scrypt 计算，避免通过响应时间探测邮箱是否已注册
  const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));

  const publicUser = (u) => u && { id: u.id, email: u.email, name: u.name, role: u.role,
    active: u.active === 1, created_at: u.created_at };
  const getTicket = (id) => db.prepare(`${TICKET_SELECT} WHERE t.id = ?`).get(id);
  const tokenFor = (u) => signToken({ sub: u.id, tv: u.token_version }, secret);
  const activeAdmins = () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
  const transitionsFor = (ticket, user) =>
    (ticket.status === 'done' && user.role !== 'admin' ? [] : TRANSITIONS[ticket.status]);

  function audit(actorId, action, entity, entityId, detail = {}) {
    db.prepare('INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES (?,?,?,?,?)')
      .run(actorId, action, entity, entityId, JSON.stringify(detail));
  }

  function clientIp(req) {
    if (trustProxy) {
      // 取最右侧一段：那是离本服务最近的可信代理追加的地址，客户端无法伪造
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      if (fwd) return fwd.slice(0, 64);
    }
    return req.socket.remoteAddress || 'unknown';
  }

  /** 向所有 SSE 订阅者广播事件，实现看板实时同步。 */
  function broadcast(type, data) {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of subscribers.keys()) writeFrame(res, frame);
  }
  function writeFrame(res, frame) {
    // 慢消费者：积压超过上限就断开，让它重连后重新拉取全量数据，避免拖垮进程内存
    if (res.destroyed || res.writableLength > sseMaxBuffer) return dropStream(res);
    res.write(frame);
  }
  function dropStream(res) {
    subscribers.delete(res);
    if (!res.destroyed) res.destroy();
  }
  /** 账号被停用、改密、重置口令后，立即断开该用户已建立的事件流。 */
  function closeStreams(userId) {
    for (const [res, meta] of subscribers) {
      if (meta.userId === userId) { subscribers.delete(res); res.end(); }
    }
  }
  const ping = setInterval(() => {
    const now = Date.now() / 1000;
    for (const [res, meta] of subscribers) {
      if (meta.exp < now) { subscribers.delete(res); res.end(); } // 令牌过期后不再推送
      else writeFrame(res, ': ping\n\n');
    }
    limiter.sweep();
    ipLimiter.sweep();
  }, 25000);
  ping.unref();

  // ---- 中间件 ----
  function requireAuth(ctx) {
    const header = ctx.req.headers.authorization || '';
    const payload = verifyToken(header.replace(/^Bearer\s+/i, ''), secret);
    const user = payload && Number.isSafeInteger(payload.sub)
      ? db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub) : null;
    // 令牌版本不一致（已改密/被重置）或账号已停用，一律视为未登录
    if (!user || user.active !== 1 || (payload.tv ?? 0) !== user.token_version) {
      throw new HttpError(401, 'unauthorized');
    }
    ctx.user = user; // 角色每次从数据库读取，降权立即生效
    ctx.tokenExp = payload.exp;
  }
  function requireAdmin(ctx) {
    if (ctx.user.role !== 'admin') throw new HttpError(403, 'admin_required');
  }
  function assertAssignable(id) {
    if (!Number.isSafeInteger(id) || !db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(id)) {
      throw new HttpError(400, 'assignee_missing');
    }
  }
  function insertUser(email, name, password, role, actorId) {
    try {
      const u = db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?) RETURNING *')
        .get(email, name, hashPassword(password), role);
      audit(actorId ?? u.id, actorId ? 'user.create' : 'user.register', 'user', u.id, { role: u.role });
      return u;
    } catch (err) {
      // 多进程共用同一数据库文件时，唯一约束是最后一道防线
      if (err && /UNIQUE constraint failed: users\.email/.test(err.message)) throw new HttpError(409, 'email_taken');
      throw err;
    }
  }
  function parseEmail(value) {
    const email = str(value, 'email', { max: 120 }).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid_email');
    return email;
  }

  // ---- 运维 ----
  router.add('GET', '/api/health', () => {
    db.prepare('SELECT 1 AS ok').get(); // 数据库不可用时抛错 -> 500，供负载均衡/容器探活
    return [200, { status: 'ok', version: APP_VERSION, schema_version: SCHEMA_VERSION,
      uptime_s: Math.round((Date.now() - startedAt) / 1000) }];
  });

  // 登录页需要的公开配置：是否开放自助注册（还没有任何用户时总是允许，用于创建首个管理员）
  const signupOpen = () => allowSignup || db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  router.add('GET', '/api/config', () => [200, { allow_signup: signupOpen(), version: APP_VERSION }]);

  // ---- 认证 ----
  router.add('POST', '/api/auth/register', (ctx) => {
    const email = parseEmail(ctx.body.email);
    const name = str(ctx.body.name, 'name', { max: 60 });
    const password = passwordField(ctx.body.password, 'password');
    const user = transaction(db, () => {
      if (!signupOpen()) throw new HttpError(403, 'signup_closed');
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        throw new HttpError(409, 'email_taken');
      }
      // 首个注册用户自动成为管理员
      const first = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
      return insertUser(email, name, password, first ? 'admin' : 'member', null);
    });
    broadcast('users.changed', {});
    return [201, { user: publicUser(user), token: tokenFor(user) }];
  });

  router.add('POST', '/api/auth/login', (ctx) => {
    const email = str(ctx.body.email, 'email', { max: 120 }).toLowerCase();
    const password = passwordField(ctx.body.password, 'password', { min: 1 });
    const ip = clientIp(ctx.req);
    const key = `${ip}|${email}`;
    if (limiter.blocked(key) || ipLimiter.blocked(ip)) throw new HttpError(429, 'too_many_attempts');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const ok = matchesPassword(password, user ? user.password_hash : dummyHash) && !!user;
    if (!ok) {
      limiter.fail(key);
      ipLimiter.fail(ip);
      audit(user ? user.id : null, 'auth.login_failed', 'user', user ? user.id : null);
      throw new HttpError(401, 'bad_credentials'); // 不区分“用户不存在”与“密码错误”
    }
    limiter.reset(key);
    // 口令正确才提示停用，避免借此探测账号状态
    if (user.active !== 1) throw new HttpError(403, 'account_disabled');
    return [200, { user: publicUser(user), token: tokenFor(user) }];
  });

  router.add('POST', '/api/auth/password', requireAuth, (ctx) => {
    const current = passwordField(ctx.body.current_password, 'current_password', { min: 1 });
    const next = passwordField(ctx.body.new_password, 'new_password');
    const key = `pw|${ctx.user.id}`;
    if (limiter.blocked(key)) throw new HttpError(429, 'too_many_attempts');
    if (!matchesPassword(current, ctx.user.password_hash)) {
      limiter.fail(key);
      throw new HttpError(403, 'wrong_password');
    }
    limiter.reset(key);
    if (current === next) throw new HttpError(400, 'same_password');
    const user = transaction(db, () => {
      // token_version 自增：此前签发的所有令牌（包括其他设备）立即失效
      const u = db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ? RETURNING *')
        .get(hashPassword(next), ctx.user.id);
      audit(u.id, 'user.password_change', 'user', u.id);
      return u;
    });
    closeStreams(user.id);
    return [200, { user: publicUser(user), token: tokenFor(user) }];
  });

  router.add('GET', '/api/me', requireAuth, (ctx) => [200, { user: publicUser(ctx.user) }]);

  router.add('PATCH', '/api/me', requireAuth, (ctx) => {
    const name = str(ctx.body.name, 'name', { max: 60 });
    if (name === ctx.user.name) return [200, { user: publicUser(ctx.user) }];
    const user = transaction(db, () => {
      const u = db.prepare('UPDATE users SET name = ? WHERE id = ? RETURNING *').get(name, ctx.user.id);
      audit(u.id, 'user.rename', 'user', u.id, { from: ctx.user.name, to: name });
      return u;
    });
    broadcast('users.changed', {});
    return [200, { user: publicUser(user) }];
  });

  // ---- 用户 ----
  router.add('GET', '/api/users', requireAuth, () =>
    [200, { users: db.prepare('SELECT * FROM users ORDER BY id').all().map(publicUser) }]);

  // 管理员直接开通账号（关闭自助注册后的唯一入口），返回一次性显示的临时口令
  router.add('POST', '/api/users', requireAuth, requireAdmin, (ctx) => {
    const email = parseEmail(ctx.body.email);
    const name = str(ctx.body.name, 'name', { max: 60 });
    const role = ctx.body.role === undefined ? 'member' : oneOf(ctx.body.role, 'role', ROLES);
    const tempPassword = generatePassword();
    const user = transaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'email_taken');
      return insertUser(email, name, tempPassword, role, ctx.user.id);
    });
    broadcast('users.changed', {});
    return [201, { user: publicUser(user), temp_password: tempPassword }];
  });

  router.add('PATCH', '/api/users/:id/role', requireAuth, requireAdmin, (ctx) => {
    const role = oneOf(ctx.body.role, 'role', ROLES);
    const updated = transaction(db, () => {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.params.id);
      if (!target) throw new HttpError(404, 'user_not_found');
      if (target.role === role) return target;
      if (target.role === 'admin' && target.active === 1 && activeAdmins() === 1) {
        throw new HttpError(409, 'last_admin');
      }
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, target.id);
      audit(ctx.user.id, 'user.role_change', 'user', target.id, { from: target.role, to: role });
      return { ...target, role };
    });
    broadcast('users.changed', {});
    return [200, { user: publicUser(updated) }];
  });

  router.add('PATCH', '/api/users/:id/active', requireAuth, requireAdmin, (ctx) => {
    const active = bool(ctx.body.active, 'active') ? 1 : 0;
    const updated = transaction(db, () => {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.params.id);
      if (!target) throw new HttpError(404, 'user_not_found');
      if (target.active === active) return target;
      if (!active) {
        if (target.id === ctx.user.id) throw new HttpError(409, 'self_deactivate');
        if (target.role === 'admin' && activeAdmins() === 1) throw new HttpError(409, 'last_admin');
      }
      // 停用时同时作废已签发的令牌：之后即使重新启用，停用前的会话也不会“复活”
      db.prepare('UPDATE users SET active = ?, token_version = token_version + ? WHERE id = ?')
        .run(active, active ? 0 : 1, target.id);
      audit(ctx.user.id, active ? 'user.reactivate' : 'user.deactivate', 'user', target.id);
      return { ...target, active };
    });
    if (!active) closeStreams(updated.id);
    broadcast('users.changed', {});
    return [200, { user: publicUser(updated) }];
  });

  router.add('POST', '/api/users/:id/reset-password', requireAuth, requireAdmin, (ctx) => {
    if (ctx.params.id === ctx.user.id) throw new HttpError(409, 'self_reset');
    const tempPassword = generatePassword();
    const updated = transaction(db, () => {
      const u = db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ? RETURNING *')
        .get(hashPassword(tempPassword), ctx.params.id);
      if (!u) throw new HttpError(404, 'user_not_found');
      audit(ctx.user.id, 'user.password_reset', 'user', u.id);
      return u;
    });
    closeStreams(updated.id);
    return [200, { user: publicUser(updated), temp_password: tempPassword }];
  });

  // ---- 工单 ----
  /** 列表与导出共用的筛选条件。 */
  function ticketFilter(ctx) {
    const q = ctx.query;
    const where = [];
    const args = [];
    if (q.get('status')) { where.push('t.status = ?'); args.push(oneOf(q.get('status'), 'status', STATUSES)); }
    if (q.get('priority')) { where.push('t.priority = ?'); args.push(oneOf(q.get('priority'), 'priority', PRIORITIES)); }
    const assignee = q.get('assignee');
    if (assignee === 'none') where.push('t.assignee_id IS NULL');
    else if (assignee) {
      if (!/^\d{1,15}$/.test(assignee)) throw new HttpError(400, 'invalid_integer', { field: 'assignee' });
      where.push('t.assignee_id = ?'); args.push(Number(assignee));
    }
    if (['1', 'true'].includes(q.get('mine'))) { where.push('t.assignee_id = ?'); args.push(ctx.user.id); }
    const term = (q.get('q') || '').trim().toLowerCase();
    if (term) {
      // instr 做字面量子串匹配：没有通配符需要转义；ulower 让非 ASCII 字母也不区分大小写
      where.push('(instr(ulower(t.title), ?) > 0 OR instr(ulower(t.description), ?) > 0)');
      args.push(term, term);
    }
    return { clause: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
  }

  router.add('GET', '/api/tickets', requireAuth, (ctx) => {
    const { clause, args } = ticketFilter(ctx);
    const limit = Math.max(queryInt(ctx.query, 'limit', 200, 500), 1);
    // 初次同步按不可变的 id 倒序读取。新工单由事件流补齐，删除不会移动分页边界。
    if (ctx.query.has('before')) {
      const before = ctx.query.get('before');
      if (!/^\d{1,15}$/.test(before)) throw new HttpError(400, 'invalid_integer', { field: 'before' });
      let filter = clause;
      if (Number(before)) {
        filter += (clause ? ' AND' : ' WHERE') + ' t.id < ?';
        args.push(Number(before));
      }
      const tickets = db.prepare(`${TICKET_SELECT} ${filter} ORDER BY t.id DESC LIMIT ?`).all(...args, limit + 1);
      const more = tickets.length > limit;
      if (more) tickets.pop();
      return [200, { tickets, nextBefore: more ? tickets.at(-1).id : null }];
    }
    const offset = queryInt(ctx.query, 'offset', 0, 999999999);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM tickets t ${clause}`).get(...args).n;
    const tickets = db.prepare(`${TICKET_SELECT} ${clause} ${TICKET_ORDER} LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return [200, { tickets, total }];
  });

  router.add('GET', '/api/tickets/export.csv', requireAuth, (ctx) => {
    const { clause, args } = ticketFilter(ctx);
    const lang = pickLang(ctx.req.headers['accept-language']);
    const rows = db.prepare(`${TICKET_SELECT} ${clause} ${TICKET_ORDER} LIMIT 20000`).all(...args);
    const total = rows.length < 20000 ? rows.length
      : db.prepare(`SELECT COUNT(*) AS n FROM tickets t ${clause}`).get(...args).n;
    const cols = ['id', 'title', 'status', 'priority', 'assignee', 'reporter', 'due_date',
      'created_at', 'updated_at', 'closed_at', 'comments', 'description'];
    const lines = [cols.map((c) => csvCell(label(lang, 'csv.' + c))).join(',')];
    for (const r of rows) {
      lines.push([r.id, r.title, label(lang, 'status.' + r.status), label(lang, 'priority.' + r.priority),
        r.assignee_name, r.reporter_name, r.due_date, r.created_at, r.updated_at, r.closed_at,
        r.comment_count, r.description].map(csvCell).join(','));
    }
    // BOM 让 Excel 按 UTF-8 打开，中文/日文不乱码
    const body = Buffer.from('\ufeff' + lines.join('\r\n') + '\r\n', 'utf8');
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    ctx.res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
      'X-Total-Count': total, 'X-Exported-Count': rows.length,
      'Content-Disposition': `attachment; filename="teamdesk-tickets-${stamp}.csv"`,
      'Cache-Control': 'no-store', 'Content-Length': body.length });
    ctx.res.end(body);
    return null;
  });

  router.add('POST', '/api/tickets', requireAuth, (ctx) => {
    const b = ctx.body;
    const title = str(b.title, 'title', { max: 140 });
    const description = b.description === undefined ? ''
      : str(b.description, 'description', { min: 0, max: 5000, multiline: true });
    const priority = b.priority === undefined ? 'medium' : oneOf(b.priority, 'priority', PRIORITIES);
    const dueDate = b.due_date === undefined ? null : dateOrNull(b.due_date, 'due_date');
    const assignee = b.assignee_id ?? null;
    if (assignee !== null) assertAssignable(assignee);
    const id = transaction(db, () => {
      const row = db.prepare(
        `INSERT INTO tickets (title, description, priority, reporter_id, assignee_id, due_date)
         VALUES (?,?,?,?,?,?) RETURNING id`)
        .get(title, description, priority, ctx.user.id, assignee, dueDate);
      audit(ctx.user.id, 'ticket.create', 'ticket', row.id, { title, priority });
      return row.id;
    });
    const ticket = getTicket(id);
    broadcast('ticket.created', ticket);
    return [201, { ticket }];
  });

  const COMMENT_SELECT = `SELECT c.id, c.body, c.created_at, c.author_id, u.name AS author_name
    FROM comments c JOIN users u ON u.id = c.author_id`;

  router.add('GET', '/api/tickets/:id', requireAuth, (ctx) => {
    const ticket = getTicket(ctx.params.id);
    if (!ticket) throw new HttpError(404, 'ticket_not_found');
    const comments = db.prepare(`${COMMENT_SELECT} WHERE c.ticket_id = ? ORDER BY c.id`).all(ticket.id);
    // 旧库曾复用工单 id：只取本工单最近一次 ticket.create 之后的记录，
    // 避免把已删除的同号旧工单的历史算到新工单头上
    const history = db.prepare(
      `SELECT a.id, a.action, a.detail, a.created_at, a.actor_id, u.name AS actor_name
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.entity = 'ticket' AND a.entity_id = ?1
         AND a.id >= COALESCE((SELECT MAX(id) FROM audit_log
                               WHERE entity = 'ticket' AND entity_id = ?1 AND action = 'ticket.create'), 0)
       ORDER BY a.id DESC LIMIT 200`).all(ticket.id)
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) })).reverse();
    return [200, { ticket, comments, history, transitions: transitionsFor(ticket, ctx.user) }];
  });

  router.add('PATCH', '/api/tickets/:id', requireAuth, (ctx) => {
    const b = ctx.body;
    if (!Number.isSafeInteger(b.version)) throw new HttpError(400, 'version_required');
    const ticket = transaction(db, () => {
      const cur = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ctx.params.id);
      if (!cur) throw new HttpError(404, 'ticket_not_found');
      // 乐观并发控制：版本不一致说明他人已修改，返回最新数据让客户端合并
      if (cur.version !== b.version) {
        throw new HttpError(409, 'version_conflict', {}, { ticket: getTicket(cur.id) });
      }
      const next = { ...cur };
      const changes = {};
      const set = (field, value) => {
        if (cur[field] !== value) { changes[field] = { from: cur[field], to: value }; next[field] = value; }
      };
      if (b.title !== undefined) set('title', str(b.title, 'title', { max: 140 }));
      if (b.description !== undefined) {
        set('description', str(b.description, 'description', { min: 0, max: 5000, multiline: true }));
      }
      if (b.priority !== undefined) set('priority', oneOf(b.priority, 'priority', PRIORITIES));
      if (b.due_date !== undefined) set('due_date', dateOrNull(b.due_date, 'due_date'));
      if (b.assignee_id !== undefined && b.assignee_id !== cur.assignee_id) {
        // 只在负责人确实变化时校验：原负责人被停用后，仍可以编辑工单的其他字段
        if (b.assignee_id !== null) assertAssignable(b.assignee_id);
        set('assignee_id', b.assignee_id);
      }
      if (b.status !== undefined && b.status !== cur.status) {
        oneOf(b.status, 'status', STATUSES);
        if (!TRANSITIONS[cur.status].includes(b.status)) {
          const lang = pickLang(ctx.req.headers['accept-language']);
          throw new HttpError(422, 'bad_transition',
            { from: label(lang, 'status.' + cur.status), to: label(lang, 'status.' + b.status) },
            { from: cur.status, to: b.status, allowed: TRANSITIONS[cur.status] });
        }
        if (cur.status === 'done' && ctx.user.role !== 'admin') {
          throw new HttpError(403, 'reopen_forbidden');
        }
        set('status', b.status);
      }
      if (Object.keys(changes).length === 0) return cur;
      db.prepare(`UPDATE tickets SET title=?, description=?, priority=?, assignee_id=?, due_date=?, status=?,
          version = version + 1, updated_at = datetime('now'),
          closed_at = CASE WHEN ? = 'done' THEN COALESCE(closed_at, datetime('now')) ELSE NULL END
        WHERE id = ?`)
        .run(next.title, next.description, next.priority, next.assignee_id, next.due_date, next.status,
          next.status, cur.id);
      audit(ctx.user.id, 'ticket.update', 'ticket', cur.id, changes);
      return cur;
    });
    const fresh = getTicket(ticket.id);
    if (fresh.version !== b.version) broadcast('ticket.updated', fresh);
    return [200, { ticket: fresh, transitions: transitionsFor(fresh, ctx.user) }];
  });

  router.add('DELETE', '/api/tickets/:id', requireAuth, (ctx) => {
    transaction(db, () => {
      const cur = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ctx.params.id);
      if (!cur) throw new HttpError(404, 'ticket_not_found');
      if (ctx.user.role !== 'admin' && cur.reporter_id !== ctx.user.id) {
        throw new HttpError(403, 'delete_forbidden');
      }
      db.prepare('DELETE FROM tickets WHERE id = ?').run(cur.id);
      audit(ctx.user.id, 'ticket.delete', 'ticket', cur.id, { title: cur.title });
    });
    broadcast('ticket.deleted', { id: ctx.params.id });
    return [204, null];
  });

  const commentCount = (ticketId) =>
    db.prepare('SELECT COUNT(*) AS n FROM comments WHERE ticket_id = ?').get(ticketId).n;

  router.add('POST', '/api/tickets/:id/comments', requireAuth, (ctx) => {
    const body = str(ctx.body.body, 'body', { max: 2000, multiline: true });
    if (!db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(ctx.params.id)) {
      throw new HttpError(404, 'ticket_not_found');
    }
    const row = db.prepare('INSERT INTO comments (ticket_id, author_id, body) VALUES (?,?,?) RETURNING *')
      .get(ctx.params.id, ctx.user.id, body);
    const comment = { id: row.id, body: row.body, created_at: row.created_at,
      author_id: ctx.user.id, author_name: ctx.user.name };
    broadcast('comment.created', { ticket_id: ctx.params.id, comment, comment_count: commentCount(ctx.params.id) });
    return [201, { comment }];
  });

  router.add('DELETE', '/api/tickets/:id/comments/:cid', requireAuth, (ctx) => {
    transaction(db, () => {
      const c = db.prepare('SELECT * FROM comments WHERE id = ? AND ticket_id = ?').get(ctx.params.cid, ctx.params.id);
      if (!c) throw new HttpError(404, 'comment_not_found');
      if (ctx.user.role !== 'admin' && c.author_id !== ctx.user.id) {
        throw new HttpError(403, 'comment_delete_forbidden');
      }
      db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
      audit(ctx.user.id, 'comment.delete', 'ticket', c.ticket_id, { comment_id: c.id, author_id: c.author_id });
    });
    broadcast('comment.deleted', { ticket_id: ctx.params.id, comment_id: ctx.params.cid,
      comment_count: commentCount(ctx.params.id) });
    return [204, null];
  });

  // ---- 统计与审计 ----
  router.add('GET', '/api/stats', requireAuth, () => {
    const group = (col) => Object.fromEntries(
      db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM tickets GROUP BY ${col}`).all().map((r) => [r.k, r.n]));
    return [200, {
      by_status: group('status'),
      by_priority: group('priority'),
      workload: db.prepare(
        `SELECT u.id, u.name, COUNT(t.id) AS open_tickets FROM users u
         LEFT JOIN tickets t ON t.assignee_id = u.id AND t.status != 'done'
         WHERE u.active = 1
         GROUP BY u.id ORDER BY open_tickets DESC, u.id`).all(),
      avg_resolution_hours: db.prepare(
        `SELECT ROUND(AVG((julianday(closed_at) - julianday(created_at)) * 24), 2) AS h
         FROM tickets WHERE closed_at IS NOT NULL`).get().h,
    }];
  });

  router.add('GET', '/api/audit', requireAuth, requireAdmin, (ctx) => {
    const limit = Math.max(queryInt(ctx.query, 'limit', 50, 200), 1);
    const offset = queryInt(ctx.query, 'offset', 0, 999999999);
    const rows = db.prepare(
      `SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(limit, offset);
    return [200, { entries: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) })),
      total: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n }];
  });

  // ---- 实时事件流 (SSE) ----
  router.add('GET', '/api/events', requireAuth, (ctx) => {
    let mine = 0;
    for (const meta of subscribers.values()) if (meta.userId === ctx.user.id) mine += 1;
    if (mine >= maxStreamsPerUser) throw new HttpError(429, 'too_many_streams');
    const { res } = ctx;
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
    subscribers.set(res, { userId: ctx.user.id, exp: ctx.tokenExp });
    // 客户端断开（正常关闭、网络中断、被服务端销毁）都会触发 close，在这里统一清理
    res.on('close', () => subscribers.delete(res));
    res.on('error', () => subscribers.delete(res));
    return null; // 连接保持打开
  });

  // ---- 请求入口 ----
  function allowHeader(methods) {
    const set = new Set(methods);
    if (set.has('GET')) set.add('HEAD');
    set.add('OPTIONS');
    return [...set].join(', ');
  }

  async function handle(req, res) {
    let url;
    try {
      // 只接受 origin-form（以 / 开头）的请求目标；直接拼到固定前缀后解析，
      // "//evil.example/x" 这类目标不会被当成另一个主机，"//[" 之类也不会让 URL 解析抛到外层
      if (typeof req.url !== 'string' || req.url[0] !== '/') {
        if (req.method === 'OPTIONS' && req.url === '*') {
          res.writeHead(204, { ...SECURITY_HEADERS, Allow: 'GET, HEAD, POST, PATCH, DELETE, OPTIONS' });
          return res.end();
        }
        throw new HttpError(400, 'bad_request');
      }
      try {
        url = new URL('http://localhost' + req.url);
      } catch {
        throw new HttpError(400, 'bad_request');
      }
      res.logPath = url.pathname;
      if (!url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') { res.writeHead(204, { ...SECURITY_HEADERS, Allow: 'GET, HEAD, OPTIONS' }); return res.end(); }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new HttpError(405, 'method_not_allowed', {}, { headers: { Allow: 'GET, HEAD, OPTIONS' } });
        }
        if (serveStatic(publicDir, url.pathname, req, res)) return;
        throw new HttpError(404, 'not_found');
      }
      // HEAD 复用 GET 路由（Node 会自动丢弃响应体）；事件流没有 HEAD 语义
      const method = req.method === 'HEAD' && !/^\/api\/events\/?$/.test(url.pathname) ? 'GET' : req.method;
      const match = router.match(method, url.pathname);
      if (!match) throw new HttpError(404, 'no_route');
      if (match.methodNotAllowed) {
        if (req.method === 'OPTIONS') { res.writeHead(204, { ...SECURITY_HEADERS, Allow: allowHeader(match.allowed) }); return res.end(); }
        throw new HttpError(405, 'method_not_allowed', {}, { headers: { Allow: allowHeader(match.allowed) } });
      }
      const ctx = { req, res, params: match.params, query: url.searchParams, body: await readJson(req, bodyLimit) };
      let result;
      for (const handler of match.handlers) result = handler(ctx);
      if (result === null || result === undefined) return;
      const [status, data] = result;
      if (status === 204) { res.writeHead(204, SECURITY_HEADERS); res.end(); } else sendJson(res, status, data);
    } catch (err) {
      if (res.headersSent) return res.end();
      const lang = pickLang(req.headers['accept-language']);
      if (err instanceof HttpError) {
        const { headers = {}, ...extra } = err.extra;
        if (err.closeConnection) headers.Connection = 'close';
        return sendJson(res, err.status,
          { error: translate(lang, err.code, err.params), code: err.code, ...extra }, headers);
      }
      logError(err);
      sendJson(res, 500, { error: translate(lang, 'internal'), code: 'internal' }); // 不向客户端泄露内部细节
    }
  }

  const server = http.createServer((req, res) => {
    const started = process.hrtime.bigint();
    if (log) {
      // 访问日志：只记录方法、路径（不含查询串）、状态码与耗时；绝不记录请求头、令牌或请求体
      res.on('close', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const logged = (res.logPath || String(req.url || '').split('?')[0]).slice(0, 200).replace(/[^\x21-\x7e]/g, '?');
        log(`${new Date().toISOString()} ${req.method} ${logged} ${res.statusCode} ${ms.toFixed(1)}ms`);
      });
    }
    handle(req, res).catch((err) => {
      // 最后一道防线：任何未预料的异常都不能变成未处理的 Promise 拒绝而让进程退出
      logError(err);
      if (!res.headersSent) {
        try { sendJson(res, 500, { error: translate('en', 'internal'), code: 'internal' }); } catch { res.destroy(); }
      } else res.destroy();
    });
  });
  server.on('close', () => {
    clearInterval(ping);
    if (db.isOpen) db.close();
  });

  /** 优雅停机：停止接收新连接，结束事件流，等待处理中的请求完成；超过宽限期则强制断开。 */
  function close() {
    return new Promise((resolve) => {
      if (closing) return resolve();
      closing = true;
      for (const res of subscribers.keys()) res.end();
      subscribers.clear();
      const force = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
      server.close(() => { clearTimeout(force); resolve(); });
      server.closeIdleConnections();
    });
  }

  return { server, db, close, limiter, ipLimiter, streamCount: () => subscribers.size };
}

module.exports = { createApp, csvCell, STATUSES, PRIORITIES, TRANSITIONS };
