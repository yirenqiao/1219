'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, transaction } = require('./db');
const { hashPassword, verifyPassword, signToken, verifyToken, FailureLimiter } = require('./auth');
const { pickLang, translate } = require('./i18n');
const { HttpError, Router, readJson, sendJson, serveStatic, SECURITY_HEADERS } = require('./http');

const STATUSES = ['todo', 'in_progress', 'review', 'done'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
// 工单状态机：只允许在相邻阶段间流转
const TRANSITIONS = {
  todo: ['in_progress'],
  in_progress: ['todo', 'review'],
  review: ['in_progress', 'done'],
  done: ['review'],
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TICKET_SELECT = `
  SELECT t.*, r.name AS reporter_name, a.name AS assignee_name,
         (SELECT COUNT(*) FROM comments c WHERE c.ticket_id = t.id) AS comment_count
  FROM tickets t
  JOIN users r ON r.id = t.reporter_id
  LEFT JOIN users a ON a.id = t.assignee_id`;

function str(value, field, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_string', { field });
  const v = value.trim();
  if (v.length < min || v.length > max) throw new HttpError(400, 'invalid_length', { field, min, max });
  return v;
}

function oneOf(value, field, allowed) {
  if (!allowed.includes(value)) throw new HttpError(400, 'invalid_choice', { field, allowed: allowed.join('/') });
  return value;
}

function createApp({ dbPath = ':memory:', secret = crypto.randomBytes(32).toString('hex'),
  publicDir = path.join(__dirname, '..', 'public') } = {}) {
  const db = openDb(dbPath);
  const router = new Router();
  const limiter = new FailureLimiter();
  const subscribers = new Set();

  const publicUser = (u) => u && { id: u.id, email: u.email, name: u.name, role: u.role };
  const getTicket = (id) => db.prepare(`${TICKET_SELECT} WHERE t.id = ?`).get(id);

  function audit(actorId, action, entity, entityId, detail = {}) {
    db.prepare('INSERT INTO audit_log (actor_id, action, entity, entity_id, detail) VALUES (?,?,?,?,?)')
      .run(actorId, action, entity, entityId, JSON.stringify(detail));
  }

  /** 向所有 SSE 订阅者广播事件，实现看板实时同步。 */
  function broadcast(type, data) {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of subscribers) res.write(frame);
  }

  // ---- 中间件 ----
  function requireAuth(ctx) {
    const header = ctx.req.headers.authorization || '';
    const payload = verifyToken(header.replace(/^Bearer\s+/i, ''), secret);
    const user = payload && db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
    if (!user) throw new HttpError(401, 'unauthorized');
    ctx.user = user; // 角色每次从数据库读取，降权立即生效
  }
  function requireAdmin(ctx) {
    if (ctx.user.role !== 'admin') throw new HttpError(403, 'admin_required');
  }
  function assertUserExists(id) {
    if (!Number.isInteger(id) || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) {
      throw new HttpError(400, 'assignee_missing');
    }
  }

  // ---- 认证 ----
  router.add('POST', '/api/auth/register', (ctx) => {
    const email = str(ctx.body.email, 'email', { max: 120 }).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid_email');
    const name = str(ctx.body.name, 'name', { max: 60 });
    const password = str(ctx.body.password, 'password', { min: 8, max: 128 });
    const user = transaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        throw new HttpError(409, 'email_taken');
      }
      // 首个注册用户自动成为管理员
      const first = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
      const u = db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?) RETURNING *')
        .get(email, name, hashPassword(password), first ? 'admin' : 'member');
      audit(u.id, 'user.register', 'user', u.id, { role: u.role });
      return u;
    });
    return [201, { user: publicUser(user), token: signToken({ sub: user.id }, secret) }];
  });

  router.add('POST', '/api/auth/login', (ctx) => {
    const email = str(ctx.body.email, 'email', { max: 120 }).toLowerCase();
    const password = str(ctx.body.password, 'password', { max: 128 });
    const key = `${ctx.req.socket.remoteAddress}|${email}`;
    if (limiter.blocked(key)) throw new HttpError(429, 'too_many_attempts');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      limiter.fail(key);
      audit(user ? user.id : null, 'auth.login_failed', 'user', user ? user.id : null);
      throw new HttpError(401, 'bad_credentials'); // 不区分“用户不存在”与“密码错误”
    }
    limiter.reset(key);
    return [200, { user: publicUser(user), token: signToken({ sub: user.id }, secret) }];
  });

  router.add('GET', '/api/me', requireAuth, (ctx) => [200, { user: publicUser(ctx.user) }]);

  // ---- 用户 ----
  router.add('GET', '/api/users', requireAuth, () =>
    [200, { users: db.prepare('SELECT id, email, name, role FROM users ORDER BY id').all() }]);

  router.add('PATCH', '/api/users/:id/role', requireAuth, requireAdmin, (ctx) => {
    const role = oneOf(ctx.body.role, 'role', ['admin', 'member']);
    const updated = transaction(db, () => {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.params.id);
      if (!target) throw new HttpError(404, 'user_not_found');
      const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
      if (target.role === 'admin' && role !== 'admin' && admins === 1) {
        throw new HttpError(409, 'last_admin');
      }
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, target.id);
      audit(ctx.user.id, 'user.role_change', 'user', target.id, { from: target.role, to: role });
      return { ...target, role };
    });
    return [200, { user: publicUser(updated) }];
  });

  // ---- 工单 ----
  router.add('GET', '/api/tickets', requireAuth, (ctx) => {
    const q = ctx.query;
    const where = [];
    const args = [];
    if (q.get('status')) { where.push('t.status = ?'); args.push(oneOf(q.get('status'), 'status', STATUSES)); }
    if (q.get('priority')) { where.push('t.priority = ?'); args.push(oneOf(q.get('priority'), 'priority', PRIORITIES)); }
    if (q.get('assignee')) { where.push('t.assignee_id = ?'); args.push(Number(q.get('assignee')) || 0); }
    if (q.get('q')) {
      // 转义 LIKE 通配符，用户输入只作为字面量匹配
      const term = `%${q.get('q').replace(/[\\%_]/g, '\\$&')}%`;
      where.push("(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\')");
      args.push(term, term);
    }
    const limit = Math.min(Math.max(Number(q.get('limit')) || 200, 1), 500);
    const offset = Math.max(Number(q.get('offset')) || 0, 0);
    const sql = `${TICKET_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
               t.id DESC LIMIT ? OFFSET ?`;
    return [200, { tickets: db.prepare(sql).all(...args, limit, offset) }];
  });

  router.add('POST', '/api/tickets', requireAuth, (ctx) => {
    const b = ctx.body;
    const title = str(b.title, 'title', { max: 140 });
    const description = b.description === undefined ? '' : str(b.description, 'description', { min: 0, max: 5000 });
    const priority = b.priority === undefined ? 'medium' : oneOf(b.priority, 'priority', PRIORITIES);
    const assignee = b.assignee_id ?? null;
    if (assignee !== null) assertUserExists(assignee);
    const id = transaction(db, () => {
      const row = db.prepare(
        'INSERT INTO tickets (title, description, priority, reporter_id, assignee_id) VALUES (?,?,?,?,?) RETURNING id')
        .get(title, description, priority, ctx.user.id, assignee);
      audit(ctx.user.id, 'ticket.create', 'ticket', row.id, { title, priority });
      return row.id;
    });
    const ticket = getTicket(id);
    broadcast('ticket.created', ticket);
    return [201, { ticket }];
  });

  router.add('GET', '/api/tickets/:id', requireAuth, (ctx) => {
    const ticket = getTicket(ctx.params.id);
    if (!ticket) throw new HttpError(404, 'ticket_not_found');
    const comments = db.prepare(
      `SELECT c.id, c.body, c.created_at, c.author_id, u.name AS author_name
       FROM comments c JOIN users u ON u.id = c.author_id WHERE c.ticket_id = ? ORDER BY c.id`)
      .all(ticket.id);
    return [200, { ticket, comments, transitions: TRANSITIONS[ticket.status] }];
  });

  router.add('PATCH', '/api/tickets/:id', requireAuth, (ctx) => {
    const b = ctx.body;
    if (!Number.isInteger(b.version)) throw new HttpError(400, 'version_required');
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
      if (b.description !== undefined) set('description', str(b.description, 'description', { min: 0, max: 5000 }));
      if (b.priority !== undefined) set('priority', oneOf(b.priority, 'priority', PRIORITIES));
      if (b.assignee_id !== undefined) {
        if (b.assignee_id !== null) assertUserExists(b.assignee_id);
        set('assignee_id', b.assignee_id);
      }
      if (b.status !== undefined && b.status !== cur.status) {
        oneOf(b.status, 'status', STATUSES);
        if (!TRANSITIONS[cur.status].includes(b.status)) {
          throw new HttpError(422, 'bad_transition', { from: cur.status, to: b.status },
            { allowed: TRANSITIONS[cur.status] });
        }
        if (cur.status === 'done' && ctx.user.role !== 'admin') {
          throw new HttpError(403, 'reopen_forbidden');
        }
        set('status', b.status);
      }
      if (Object.keys(changes).length === 0) return cur;
      db.prepare(`UPDATE tickets SET title=?, description=?, priority=?, assignee_id=?, status=?,
          version = version + 1, updated_at = datetime('now'),
          closed_at = CASE WHEN ? = 'done' THEN COALESCE(closed_at, datetime('now')) ELSE NULL END
        WHERE id = ?`)
        .run(next.title, next.description, next.priority, next.assignee_id, next.status, next.status, cur.id);
      audit(ctx.user.id, 'ticket.update', 'ticket', cur.id, changes);
      return cur;
    });
    const fresh = getTicket(ticket.id);
    if (fresh.version !== b.version) broadcast('ticket.updated', fresh);
    return [200, { ticket: fresh }];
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

  router.add('POST', '/api/tickets/:id/comments', requireAuth, (ctx) => {
    const body = str(ctx.body.body, 'body', { max: 2000 });
    if (!db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(ctx.params.id)) {
      throw new HttpError(404, 'ticket_not_found');
    }
    const row = db.prepare('INSERT INTO comments (ticket_id, author_id, body) VALUES (?,?,?) RETURNING *')
      .get(ctx.params.id, ctx.user.id, body);
    const comment = { id: row.id, body: row.body, created_at: row.created_at,
      author_id: ctx.user.id, author_name: ctx.user.name };
    broadcast('comment.created', { ticket_id: ctx.params.id, comment });
    return [201, { comment }];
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
         GROUP BY u.id ORDER BY open_tickets DESC, u.id`).all(),
      avg_resolution_hours: db.prepare(
        `SELECT ROUND(AVG((julianday(closed_at) - julianday(created_at)) * 24), 2) AS h
         FROM tickets WHERE closed_at IS NOT NULL`).get().h,
    }];
  });

  router.add('GET', '/api/audit', requireAuth, requireAdmin, (ctx) => {
    const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 50, 1), 200);
    const rows = db.prepare(
      `SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.id DESC LIMIT ?`).all(limit);
    return [200, { entries: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) })) }];
  });

  // ---- 实时事件流 (SSE) ----
  router.add('GET', '/api/events', requireAuth, (ctx) => {
    ctx.res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store', Connection: 'keep-alive' });
    ctx.res.write(': connected\n\n');
    subscribers.add(ctx.res);
    const ping = setInterval(() => ctx.res.write(': ping\n\n'), 25000);
    ctx.req.on('close', () => { clearInterval(ping); subscribers.delete(ctx.res); });
    return null; // 连接保持打开
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (req.method === 'GET' && serveStatic(publicDir, url.pathname, res)) return;
        throw new HttpError(404, 'not_found');
      }
      const match = router.match(req.method, url.pathname);
      if (!match) throw new HttpError(404, 'no_route');
      if (match.methodNotAllowed) throw new HttpError(405, 'method_not_allowed');
      const ctx = { req, res, params: match.params, query: url.searchParams, body: await readJson(req) };
      let result;
      for (const handler of match.handlers) result = handler(ctx);
      if (result === null || result === undefined) return;
      const [status, data] = result;
      if (status === 204) { res.writeHead(204, SECURITY_HEADERS); res.end(); } else sendJson(res, status, data);
    } catch (err) {
      if (res.headersSent) return res.end();
      const lang = pickLang(req.headers['accept-language']);
      if (err instanceof HttpError) {
        return sendJson(res, err.status,
          { error: translate(lang, err.code, err.params), code: err.code, ...err.extra });
      }
      console.error(err);
      sendJson(res, 500, { error: translate(lang, 'internal'), code: 'internal' }); // 不向客户端泄露内部细节
    }
  });
  server.on('close', () => {
    for (const res of subscribers) res.end();
    db.close();
  });
  return { server, db };
}

module.exports = { createApp, STATUSES, PRIORITIES, TRANSITIONS };
