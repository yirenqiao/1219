'use strict';
// 写入演示数据：node src/seed.js  （账号 admin@demo.local / demo-pass-1234）
// TEAMDESK_LANG=zh|ja|en 选择演示数据的语言，默认 zh
const { openDb } = require('./db');
const { hashPassword } = require('./auth');

const db = openDb(process.env.TEAMDESK_DB || 'teamdesk.db');
const lang = ['zh', 'ja', 'en'].includes(process.env.TEAMDESK_LANG) ? process.env.TEAMDESK_LANG : 'zh';
const DATA = {
  zh: {
    users: ['管理员', '李工', '王工'],
    tickets: [
      ['支付回调偶发超时', '高峰期网关 504，需排查连接池配置'],
      ['新员工入职账号开通流程', '梳理并自动化 VPN / 邮箱 / 代码仓库权限申请'],
      ['订单导出支持 Excel', '财务需要按月导出'],
      ['升级 Node 运行时到 22 LTS', ''],
      ['登录页增加验证码', '近期有撞库迹象，配合安全组上线'],
      ['会议室预约冲突提示', '同一时间段重复预约没有提示'],
    ],
    done: '已写入演示数据，登录账号：',
    skip: '数据库已有数据，跳过。',
  },
  ja: {
    users: ['管理者', '李さん', '王さん'],
    tickets: [
      ['決済コールバックが時々タイムアウトする', 'ピーク時にゲートウェイが 504 を返す。コネクションプールの設定を調査'],
      ['新入社員のアカウント発行フロー', 'VPN / メール / リポジトリ権限の申請を整理して自動化'],
      ['注文データの Excel エクスポート', '経理が月次でエクスポートしたい'],
      ['Node ランタイムを 22 LTS に更新', ''],
      ['ログイン画面に CAPTCHA を追加', '最近リスト型攻撃の兆候あり。セキュリティチームと連携してリリース'],
      ['会議室予約の重複警告', '同じ時間帯に重複予約しても警告が出ない'],
    ],
    done: 'デモデータを登録しました。ログインアカウント：',
    skip: 'データベースに既にデータがあるためスキップしました。',
  },
  en: {
    users: ['Admin', 'Li', 'Wang'],
    tickets: [
      ['Payment callback times out intermittently', 'Gateway returns 504 at peak hours; check the connection pool settings'],
      ['Account provisioning for new hires', 'Streamline and automate VPN / mailbox / repository access requests'],
      ['Export orders to Excel', 'Finance needs a monthly export'],
      ['Upgrade the Node runtime to 22 LTS', ''],
      ['Add a CAPTCHA to the login page', 'Signs of credential stuffing recently; ship together with the security team'],
      ['Warn on meeting room booking conflicts', 'Double-booking the same slot shows no warning'],
    ],
    done: 'Demo data written. Sign in with: ',
    skip: 'The database already has data; skipped.',
  },
}[lang];

if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) {
  console.log(DATA.skip);
  process.exit(0);
}
const hash = hashPassword('demo-pass-1234');
const addUser = db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)');
[['admin@demo.local', 'admin'], ['li@demo.local', 'member'], ['wang@demo.local', 'member']]
  .forEach(([email, role], i) => addUser.run(email, DATA.users[i], hash, role));
const addTicket = db.prepare(
  'INSERT INTO tickets (title, description, status, priority, reporter_id, assignee_id) VALUES (?,?,?,?,?,?)');
[
  ['in_progress', 'urgent', 1, 2], ['todo', 'medium', 1, 3], ['review', 'high', 2, 3],
  ['done', 'low', 3, 2], ['todo', 'high', 1, null], ['todo', 'low', 3, null],
].forEach((meta, i) => addTicket.run(...DATA.tickets[i], ...meta));
db.exec("UPDATE tickets SET closed_at = datetime('now') WHERE status = 'done'");
// 截止日期：一张即将到期、一张已逾期、一张较远，便于直接看到逾期高亮
db.exec(`UPDATE tickets SET due_date = date('now', '+2 day') WHERE id = 1;
         UPDATE tickets SET due_date = date('now', '-1 day') WHERE id = 3;
         UPDATE tickets SET due_date = date('now', '+14 day') WHERE id = 5;`);
console.log(`${DATA.done}admin@demo.local / demo-pass-1234`);
