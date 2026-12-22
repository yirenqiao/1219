'use strict';
const { DatabaseSync } = require('node:sqlite');

/**
 * 数据库迁移：数组下标 + 1 即目标 `PRAGMA user_version`。
 * 只允许在末尾追加，已发布的迁移不得修改。
 * 第 1 版全部使用 IF NOT EXISTS：引入版本号之前创建的数据库 user_version 为 0，
 * 重新执行第 1 版不会改动已有的表，随后正常升级到后续版本。
 */
const MIGRATIONS = [
  // v1：初始结构
  `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','review','done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  reporter_id INTEGER NOT NULL REFERENCES users(id),
  assignee_id INTEGER REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`,
  // v2：账号停用、令牌版本（改密后旧令牌失效）、工单截止日期、常用查询索引
  `
ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1));
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN due_date TEXT;
CREATE INDEX IF NOT EXISTS idx_comments_ticket ON comments(ticket_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
`,
  // v3：工单号永不复用。先复制子表，再删除旧表，避免外键级联删除评论。
  `
CREATE TABLE tickets_v3 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','review','done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  reporter_id INTEGER NOT NULL REFERENCES users(id),
  assignee_id INTEGER REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT,
  due_date TEXT
);
CREATE TABLE comments_v3 (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets_v3(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO tickets_v3 SELECT * FROM tickets;
INSERT INTO comments_v3 SELECT * FROM comments;
DROP TABLE comments;
DROP TABLE tickets;
ALTER TABLE tickets_v3 RENAME TO tickets;
ALTER TABLE comments_v3 RENAME TO comments;
CREATE INDEX idx_tickets_status ON tickets(status);
CREATE INDEX idx_tickets_assignee ON tickets(assignee_id);
CREATE INDEX idx_comments_ticket ON comments(ticket_id);
-- 即使旧库已经删空，也不能重新分配审计记录里用过的编号。
DELETE FROM sqlite_sequence WHERE name = 'tickets';
INSERT INTO sqlite_sequence(name, seq)
SELECT 'tickets', max(coalesce((SELECT max(id) FROM tickets), 0),
                      coalesce((SELECT max(entity_id) FROM audit_log WHERE entity = 'ticket'), 0));
`,
];

const SCHEMA_VERSION = MIGRATIONS.length;

/** 把数据库升级到最新结构；每一版在独立事务中执行，失败则回滚并保持原版本。 */
function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > SCHEMA_VERSION) {
    throw new Error(`数据库结构版本 ${current} 高于当前程序支持的 ${SCHEMA_VERSION}，请升级程序`);
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  // busy_timeout：其他进程（如备份、seed 脚本）短暂持锁时等待而不是立即报错
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  // SQLite 自带的 lower()/LIKE 只对 ASCII 不区分大小写，这里注册一个支持 Unicode 的版本供搜索使用
  db.function('ulower', { deterministic: true }, (s) => (s == null ? null : String(s).toLowerCase()));
  migrate(db);
  return db;
}

/** 在事务中执行 fn，抛错时回滚。 */
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { openDb, transaction, migrate, MIGRATIONS, SCHEMA_VERSION };
