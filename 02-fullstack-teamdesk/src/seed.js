'use strict';
// 写入演示数据：node src/seed.js  （账号 admin@demo.local / demo-pass-1234）
const { openDb } = require('./db');
const { hashPassword } = require('./auth');

const db = openDb(process.env.TEAMDESK_DB || 'teamdesk.db');
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) {
  console.log('数据库已有数据，跳过。');
  process.exit(0);
}
const hash = hashPassword('demo-pass-1234');
const addUser = db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)');
[['admin@demo.local', '管理员', 'admin'], ['li@demo.local', '李工', 'member'], ['wang@demo.local', '王工', 'member']]
  .forEach(([email, name, role]) => addUser.run(email, name, hash, role));
const addTicket = db.prepare(
  'INSERT INTO tickets (title, description, status, priority, reporter_id, assignee_id) VALUES (?,?,?,?,?,?)');
[
  ['支付回调偶发超时', '高峰期网关 504，需排查连接池配置', 'in_progress', 'urgent', 1, 2],
  ['新员工入职账号开通流程', '梳理并自动化 VPN / 邮箱 / 代码仓库权限申请', 'todo', 'medium', 1, 3],
  ['订单导出支持 Excel', '财务需要按月导出', 'review', 'high', 2, 3],
  ['升级 Node 运行时到 22 LTS', '', 'done', 'low', 3, 2],
  ['登录页增加验证码', '近期有撞库迹象，配合安全组上线', 'todo', 'high', 1, null],
  ['会议室预约冲突提示', '同一时间段重复预约没有提示', 'todo', 'low', 3, null],
].forEach((t) => addTicket.run(...t));
db.exec("UPDATE tickets SET closed_at = datetime('now') WHERE status = 'done'");
console.log('已写入演示数据，登录账号：admin@demo.local / demo-pass-1234');
