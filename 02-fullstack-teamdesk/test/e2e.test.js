'use strict';
/*
 * 端到端测试：用真实的 Chromium 驱动界面（node:test + Playwright）。
 * Playwright 不是项目依赖：无法 require 或浏览器无法启动时，全部用例跳过而不是失败。
 * 运行：npm run test:e2e
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createApp } = require('../src/app');

let chromium = null;
let skipReason = false;
try {
  ({ chromium } = require('playwright'));
} catch {
  skipReason = '未安装 playwright，跳过端到端测试';
}

const PASSWORD = 'password-123';
const XSS = [
  '<img src=x onerror=window.__xss=1>',
  '<script>window.__xss=1</script>',
  '"><svg onload=window.__xss=1>',
  "';window.__xss=1;//",
];

let app, base, browser;
const serverErrors = [];
const sessions = [];

test.before(async () => {
  if (skipReason) return;
  try {
    browser = await chromium.launch();
  } catch (err) {
    skipReason = `无法启动 Chromium，跳过端到端测试：${String(err.message).split('\n')[0]}`;
    return;
  }
  app = createApp({ secret: 'e2e-secret', logError: (e) => serverErrors.push(e), loginMaxFailuresPerIp: 100000 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

test.after(async () => {
  if (browser) await browser.close();
  if (app) { app.server.closeAllConnections(); await app.close(); }
});

/** 每个用例开头调用：环境不具备时跳过。 */
async function unavailable(t) {
  if (skipReason) { t.skip(skipReason); return true; }
  // 上一个用例失败时可能留下打开的对话框：先关掉，避免连锁失败掩盖真正的问题
  for (const s of sessions) {
    if (s.page.isClosed()) continue;
    await s.page.evaluate(() => { const d = document.querySelector('dialog[open]'); if (d) d.close(); }).catch(() => {});
  }
  return false;
}

/** 新开一个相互隔离的浏览器上下文，并记录页面错误、控制台错误与 CSP 违规。 */
async function open(options = {}) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 },
    acceptDownloads: true, ...options });
  context.setDefaultTimeout(10000);
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    // 预期内的 4xx（如登录失败）会让浏览器打印 "Failed to load resource"，不算问题
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('dialog', (d) => d.accept());
  await page.goto(base + '/');
  const session = { context, page, problems };
  sessions.push(session);
  return session;
}

async function signUp(page, email, name, password = PASSWORD) {
  await page.click('#toggle-mode');
  await page.fill('#login-form input[name=email]', email);
  await page.fill('#login-form input[name=name]', name);
  await page.fill('#login-form input[name=password]', password);
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)');
}
async function signIn(page, email, password = PASSWORD) {
  await page.fill('#login-form input[name=email]', email);
  await page.fill('#login-form input[name=password]', password);
  await page.click('#login-submit');
}
const card = (page, title) => page.locator('.card', { hasText: title });
const column = (page, status) => page.locator(`.column[data-status="${status}"]`);
const dlg = (page) => page.locator('dialog[open]');
async function createTicket(page, { title, description = '', priority, due }) {
  await page.click('#btn-new');
  await dlg(page).locator('input[name=title]').fill(title);
  await dlg(page).locator('textarea[name=description]').fill(description);
  if (priority) await dlg(page).locator('select[name=priority]').selectOption(priority);
  if (due) await dlg(page).locator('input[name=due_date]').fill(due);
  await dlg(page).locator('button[type=submit]').click();
  await page.waitForSelector('dialog:not([open])', { state: 'attached' });
}
async function expectText(locator, expected, message) {
  await locator.waitFor({ state: 'visible' });
  const deadline = Date.now() + 5000;
  let text = '';
  while (Date.now() < deadline) {
    text = (await locator.textContent()) || '';
    if (expected instanceof RegExp ? expected.test(text) : text.includes(expected)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${message || '文本不符'}：期望 ${expected}，实际 "${text}"`);
}
/** 没有 XSS 执行、没有被注入的元素、没有 CSP 违规、没有脚本错误。 */
async function assertClean(session, where) {
  const { page, problems } = session;
  const state = await page.evaluate(() => ({
    xss: window.__xss,
    csp: window.__csp,
    injected: document.querySelectorAll('img, svg, iframe, script:not([src]), [onerror], [onload]').length,
  }));
  assert.equal(state.xss, undefined, `${where}: XSS 载荷被执行`);
  assert.equal(state.injected, 0, `${where}: 用户内容被解析成了 HTML 元素`);
  assert.deepEqual(state.csp, [], `${where}: 出现 CSP 违规`);
  assert.deepEqual(problems, [], `${where}: 页面报错`);
}

let admin; // 管理员会话，贯穿大部分用例
let bob;   // 成员会话
let bobPassword; // 管理员重置后发给 Bob 的临时密码

test('注册首个用户成为管理员，看板显示空状态', async (t) => {
  if (await unavailable(t)) return;
  admin = await open();
  const { page } = admin;
  assert.equal(await page.locator('#app').isVisible(), false);
  await expectText(page.locator('#toggle-mode'), 'No account? Sign up');
  await signUp(page, 'admin@e2e.test', 'Alice Admin');
  await expectText(page.locator('#btn-account'), 'Alice Admin (Admin)');
  await expectText(page.locator('#board-note'), 'There are no tickets yet');
  assert.equal(await page.locator('.column').count(), 4);
  assert.equal(await page.locator('.column .empty').count(), 4);
  assert.ok(await page.locator('#btn-users').isVisible(), '管理员能看到用户管理入口');
  await page.waitForSelector('#live.on');
  await assertClean(admin, '注册后');
});

test('语言切换：中 / 日 / 英界面文案与本地化的接口错误', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  const lang = page.locator('#app .lang-select');
  await lang.selectOption('zh');
  await expectText(page.locator('#btn-new'), '新建工单');
  await expectText(column(page, 'todo').locator('h2'), '待处理');
  assert.equal(await page.getAttribute('html', 'lang'), 'zh');
  assert.equal(await page.getAttribute('#search', 'placeholder'), '搜索工单…');
  await lang.selectOption('ja');
  await expectText(page.locator('#btn-new'), 'チケット作成');
  await expectText(column(page, 'review').locator('h2'), 'レビュー中');
  await expectText(page.locator('#btn-account'), 'Alice Admin (管理者)');
  // 所选语言在刷新后保留
  await page.reload();
  await expectText(page.locator('#btn-new'), 'チケット作成');
  assert.equal(await page.title(), 'TeamDesk チケットボード');

  // 接口错误信息随所选语言变化（登录失败由后端返回文案）
  await page.click('#btn-logout');
  const login = page.locator('#login .lang-select');
  for (const [code, message, button] of [
    ['ja', 'メールアドレスまたはパスワードが違います', 'ログイン'],
    ['zh', '邮箱或密码错误', '登录'],
    ['en', 'Incorrect email or password', 'Sign in'],
  ]) {
    await login.selectOption(code);
    await expectText(page.locator('#login-submit'), button);
    await signIn(page, 'admin@e2e.test', 'wrong-password');
    await expectText(page.locator('#login-error'), message);
  }
  await signIn(page, 'admin@e2e.test');
  await page.waitForSelector('#app:not(.hidden)');
  await expectText(page.locator('#btn-new'), 'New ticket');
  admin.problems.length = 0;
});

test('创建与编辑工单：截止日期、逾期高亮、键盘打开', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  await createTicket(page, { title: 'Fix login timeout', description: 'Gateway returns 504', priority: 'high', due: '2020-01-02' });
  const c = card(page, 'Fix login timeout');
  await c.waitFor();
  assert.equal(await column(page, 'todo').locator('.card').count(), 1);
  assert.match(await c.getAttribute('class'), /p-high/);
  assert.match(await c.getAttribute('class'), /overdue/);
  await expectText(c.locator('.due'), 'Overdue · 2020-01-02');
  await expectText(page.locator('#stats'), /Overdue1/);
  assert.equal(await page.locator('#board-note').isVisible(), false);

  // 键盘：聚焦卡片后按 Enter 打开详情
  await c.focus();
  await page.keyboard.press('Enter');
  await dlg(page).locator('input[name=title]').waitFor();
  assert.equal(await dlg(page).locator('input[name=title]').inputValue(), 'Fix login timeout');
  assert.equal(await dlg(page).locator('input[name=due_date]').inputValue(), '2020-01-02');
  await dlg(page).locator('input[name=title]').fill('Fix login timeout (edited)');
  await dlg(page).locator('input[name=due_date]').fill('2099-12-31');
  await dlg(page).locator('select[name=assignee_id]').selectOption({ label: 'Alice Admin' });
  await dlg(page).locator('button[type=submit]').click();
  const edited = card(page, 'Fix login timeout (edited)');
  await edited.waitFor();
  assert.doesNotMatch(await edited.getAttribute('class'), /overdue/);
  await expectText(edited.locator('.due'), 'Due 2099-12-31');
  await expectText(edited.locator('.meta'), 'Alice Admin');

  // 活动记录用本地化的字段名与取值
  await edited.click();
  await dlg(page).locator('details summary').click();
  const history = dlg(page).locator('.history');
  await expectText(history, 'created the ticket');
  await expectText(history, 'changed Due date from "2020-01-02" to "2099-12-31"');
  await expectText(history, 'changed Assignee from "none" to "Alice Admin"');
  await page.keyboard.press('Escape');
  await assertClean(admin, '创建与编辑');
});

test('拖拽到下一列；在对话框里用状态下拉框流转；非法流转给出本地化提示', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  const c = card(page, 'Fix login timeout (edited)');
  await c.dragTo(column(page, 'in_progress'));
  await column(page, 'in_progress').locator('.card', { hasText: 'Fix login timeout' }).waitFor();
  assert.equal(await column(page, 'todo').locator('.card').count(), 0);

  // 不拖拽：状态下拉框只提供当前状态与允许的下一步
  await c.click();
  const status = dlg(page).locator('select[name=status]');
  await status.waitFor();
  assert.deepEqual(await status.locator('option').allTextContents(), ['In progress', 'To do', 'In review']);
  await status.selectOption('review');
  await dlg(page).locator('button[type=submit]').click();
  await column(page, 'review').locator('.card', { hasText: 'Fix login timeout' }).waitFor();

  // 评审中 -> 待处理 不相邻：卡片留在原列，提示里是状态的本地化名称而不是 review/todo
  await c.dragTo(column(page, 'todo'));
  await expectText(page.locator('#toast'), 'Cannot move directly from "In review" to "To do"');
  assert.equal(await column(page, 'review').locator('.card').count(), 1);
  await page.locator('#app .lang-select').selectOption('ja');
  await card(page, 'Fix login timeout').dragTo(column(page, 'todo'));
  await expectText(page.locator('#toast'), '「レビュー中」から「未着手」へは直接移動できません');
  await page.locator('#app .lang-select').selectOption('zh');
  await card(page, 'Fix login timeout').dragTo(column(page, 'todo'));
  await expectText(page.locator('#toast'), '不能从「评审中」直接流转到「待处理」');
  assert.doesNotMatch(await page.locator('#toast').textContent(), /review|todo/);
  await page.locator('#app .lang-select').selectOption('en');
  assert.equal(await column(page, 'review').locator('.card').count(), 1);
  admin.problems.length = 0; // 422 属于预期
});

test('评论：发表与删除', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  await card(page, 'Fix login timeout').click();
  await expectText(dlg(page).locator('.empty-comments'), 'No comments yet');
  await dlg(page).locator('textarea[aria-label]').fill('First comment\nsecond line');
  await dlg(page).getByRole('button', { name: 'Post comment' }).click();
  const comment = dlg(page).locator('.comment');
  await expectText(comment.locator('.comment-body'), 'First comment\nsecond line');
  await expectText(comment.locator('small'), 'Alice Admin');
  assert.equal(await dlg(page).locator('.empty-comments').isVisible(), false);
  assert.equal(await dlg(page).locator('textarea[aria-label]').inputValue(), '');
  await page.keyboard.press('Escape');
  await expectText(card(page, 'Fix login timeout').locator('.meta'), '💬1');

  await card(page, 'Fix login timeout').click();
  await dlg(page).locator('.comment-delete').click(); // confirm() 自动接受
  await dlg(page).locator('.comment').waitFor({ state: 'detached' });
  await expectText(dlg(page).locator('.empty-comments'), 'No comments yet');
  await page.keyboard.press('Escape');
  await card(page, 'Fix login timeout').click();
  await dlg(page).locator('details summary').click();
  await expectText(dlg(page).locator('.history'), 'deleted a comment');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.card .meta').textContent.includes('💬'));
  await assertClean(admin, '评论');
});

test('两个浏览器之间通过 SSE 实时同步：新建、评论、删除', async (t) => {
  if (await unavailable(t)) return;
  bob = await open();
  await signUp(bob.page, 'bob@e2e.test', 'Bob Member');
  await expectText(bob.page.locator('#btn-account'), 'Bob Member (Member)');
  assert.equal(await bob.page.locator('#btn-users').isVisible(), false, '成员看不到用户管理');
  assert.equal(await bob.page.locator('#btn-audit').isVisible(), false);
  await bob.page.waitForSelector('#live.on');
  await card(bob.page, 'Fix login timeout').waitFor();

  // 管理员新建 -> Bob 无需刷新即可看到
  await createTicket(admin.page, { title: 'Live ticket', priority: 'urgent' });
  await card(bob.page, 'Live ticket').waitFor();
  assert.match(await card(bob.page, 'Live ticket').getAttribute('class'), /p-urgent/);

  // 回归：标题含 U+2028（行分隔符）时，事件流解析曾把 JSON 截断，实时更新丢失
  const token = await admin.page.evaluate(() => sessionStorage.getItem('token'));
  const sep = await fetch(base + '/api/tickets', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: 'Line\u2028separator\u2029ticket' }) });
  assert.equal(sep.status, 201);
  await card(bob.page, 'separator').waitFor();
  await fetch(`${base}/api/tickets/${(await sep.json()).ticket.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  await card(bob.page, 'separator').waitFor({ state: 'detached' });

  // Bob 打开详情；管理员发表评论 -> Bob 打开着的对话框里实时出现
  await card(bob.page, 'Live ticket').click();
  await dlg(bob.page).locator('input[name=title]').waitFor();
  await card(admin.page, 'Live ticket').click();
  await dlg(admin.page).locator('textarea[aria-label]').fill('pushed over SSE');
  await dlg(admin.page).getByRole('button', { name: 'Post comment' }).click();
  await expectText(dlg(bob.page).locator('.comment-body'), 'pushed over SSE');
  assert.equal(await dlg(bob.page).locator('.comment-delete').count(), 0, '成员不能删除别人的评论');
  assert.equal(await dlg(admin.page).locator('.comment').count(), 1, '自己发表的评论不会因 SSE 回声出现两次');

  // 管理员拖动 -> Bob 的看板跟着变
  await admin.page.keyboard.press('Escape');
  await card(admin.page, 'Live ticket').dragTo(column(admin.page, 'in_progress'));
  await bob.page.keyboard.press('Escape');
  await column(bob.page, 'in_progress').locator('.card', { hasText: 'Live ticket' }).waitFor();

  // Bob 正打开详情时工单被删除 -> 对话框关闭并提示
  await card(bob.page, 'Live ticket').click();
  await dlg(bob.page).locator('input[name=title]').waitFor();
  await card(admin.page, 'Live ticket').click();
  await dlg(admin.page).getByRole('button', { name: 'Delete', exact: true }).click();
  await card(bob.page, 'Live ticket').waitFor({ state: 'detached' });
  await expectText(bob.page.locator('#toast'), 'This ticket has been deleted');
  assert.equal(await bob.page.locator('dialog[open]').count(), 0);
  await assertClean(bob, '实时同步（成员）');
  await assertClean(admin, '实时同步（管理员）');
});

test('乐观锁冲突：他人先保存后，自己的保存被拒绝并载入最新内容', async (t) => {
  if (await unavailable(t)) return;
  await card(bob.page, 'Fix login timeout').click();
  await dlg(bob.page).locator('input[name=title]').waitFor();
  await card(admin.page, 'Fix login timeout').click();
  await dlg(admin.page).locator('select[name=priority]').selectOption('low');
  await dlg(admin.page).locator('button[type=submit]').click();
  await bob.page.waitForSelector('.card.p-low');
  await dlg(bob.page).locator('input[name=title]').fill('Bob overwrites');
  await dlg(bob.page).locator('button[type=submit]').click();
  await expectText(dlg(bob.page).locator('.notice'), 'changed by someone else');
  assert.equal(await dlg(bob.page).locator('select[name=priority]').inputValue(), 'low');
  assert.equal(await dlg(bob.page).locator('input[name=title]').inputValue(), 'Fix login timeout (edited)');
  await bob.page.keyboard.press('Escape');
  bob.problems.length = 0; // 409 属于预期
});

test('筛选（优先级 / 只看我负责的 / 搜索）与 CSV 导出当前筛选结果', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  await createTicket(page, { title: '=SUM(1+1) formula title', priority: 'urgent' });
  await createTicket(page, { title: 'Unassigned chore' });
  assert.equal(await page.locator('.card').count(), 3);
  await page.selectOption('#filter-priority', 'urgent');
  assert.equal(await page.locator('.card').count(), 1);
  await page.selectOption('#filter-priority', '');
  await page.check('#filter-mine');
  assert.deepEqual(await page.locator('.card .title').allTextContents(), ['#1 Fix login timeout (edited)']);
  await page.uncheck('#filter-mine');
  await page.selectOption('#filter-assignee', 'none');
  assert.equal(await page.locator('.card').count(), 2);
  await page.selectOption('#filter-assignee', '');
  await page.fill('#search', 'no such ticket anywhere');
  await expectText(page.locator('#board-note'), 'No tickets match the current filters');
  await page.locator('#board-note button').click();
  assert.equal(await page.locator('.card').count(), 3);

  await page.fill('#search', 'FORMULA');
  assert.equal(await page.locator('.card').count(), 1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-export')]);
  assert.match(download.suggestedFilename(), /^teamdesk-tickets-\d{8}\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2, '只导出筛选后的 1 条');
  assert.match(lines[0], /"ID","Title","Status","Priority"/);
  assert.ok(lines[1].includes(`"'=SUM(1+1) formula title"`), '公式前缀被中和');
  assert.ok(lines[1].includes('"Urgent"'));
  await page.fill('#search', '');
  await assertClean(admin, '筛选与导出');
});

test('用户管理：角色、添加用户、重置密码、停用，受影响的会话被踢回登录页', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  await page.click('#btn-users');
  const row = (name) => dlg(page).locator('.users-table tbody tr', { hasText: name });
  await row('Bob Member').waitFor();
  assert.equal(await row('Alice Admin').locator('button', { hasText: 'Deactivate' }).isDisabled(), true, '不能停用自己');

  // 改角色：Bob 的界面随之出现 / 消失管理入口
  await row('Bob Member').locator('select').selectOption('admin');
  await expectText(page.locator('#toast'), 'Role updated');
  await bob.page.waitForSelector('#btn-users:not(.hidden)');
  await row('Bob Member').locator('select').selectOption('member');
  await bob.page.waitForSelector('#btn-users.hidden', { state: 'attached' });

  // 添加用户：一次性显示临时密码，新用户可用它登录
  await dlg(page).locator('#user-form input[name=email]').fill('carol@e2e.test');
  await dlg(page).locator('#user-form input[name=name]').fill('Carol New');
  await dlg(page).locator('#user-form button[type=submit]').click();
  await expectText(dlg(page).locator('.temp-password'), 'Temporary password for Carol New');
  const carolPassword = (await dlg(page).locator('.temp-password code').textContent()).trim();
  assert.match(carolPassword, /^[A-Za-z2-9]{14}$/);
  const carol = await open();
  await signIn(carol.page, 'carol@e2e.test', carolPassword);
  await expectText(carol.page.locator('#btn-account'), 'Carol New (Member)');
  await carol.page.waitForSelector('#live.on');

  // 重置 Bob 的密码：Bob 的会话失效并回到登录页，旧密码不可用，临时密码可用
  await row('Bob Member').locator('button', { hasText: 'Reset password' }).click();
  await expectText(dlg(page).locator('.temp-password'), 'Temporary password for Bob Member');
  bobPassword = (await dlg(page).locator('.temp-password code').textContent()).trim();
  await bob.page.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
  await expectText(bob.page.locator('#login-error'), 'Your session has expired');
  await signIn(bob.page, 'bob@e2e.test', PASSWORD);
  await expectText(bob.page.locator('#login-error'), 'Incorrect email or password');
  await signIn(bob.page, 'bob@e2e.test', bobPassword);
  await bob.page.waitForSelector('#app:not(.hidden)');

  // 停用 Carol：她被踢出，再登录时看到“账号已停用”
  await row('Carol New').locator('button', { hasText: 'Deactivate' }).click();
  await expectText(row('Carol New'), 'Deactivated');
  await carol.page.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
  await signIn(carol.page, 'carol@e2e.test', carolPassword);
  await expectText(carol.page.locator('#login-error'), 'This account has been deactivated');
  // 停用用户不再出现在新建工单的负责人选项里
  await page.keyboard.press('Escape');
  await page.click('#btn-new');
  const options = await dlg(page).locator('select[name=assignee_id] option').allTextContents();
  assert.deepEqual(options, ['Unassigned', 'Alice Admin', 'Bob Member']);
  await page.keyboard.press('Escape');
  // 重新启用
  await page.click('#btn-users');
  await row('Carol New').locator('button', { hasText: 'Reactivate' }).click();
  await expectText(row('Carol New'), 'Active');
  await page.keyboard.press('Escape');
  await signIn(carol.page, 'carol@e2e.test', carolPassword);
  await carol.page.waitForSelector('#app:not(.hidden)');
  await carol.context.close();
  admin.problems.length = 0;
  bob.problems.length = 0;
});

test('账号设置：修改显示名称与密码', async (t) => {
  if (await unavailable(t)) return;
  const { page } = bob;
  await page.click('#btn-account');
  await dlg(page).locator('#name-form input[name=name]').fill('Bobby Tables');
  await dlg(page).locator('#name-form button[type=submit]').click();
  await expectText(page.locator('#toast'), 'Display name updated');
  await expectText(page.locator('#btn-account'), 'Bobby Tables (Member)');

  const pw = dlg(page).locator('#password-form');
  const fill = async (current, next, confirm) => {
    await pw.locator('input[name=current_password]').fill(current);
    await pw.locator('input[name=new_password]').fill(next);
    await pw.locator('input[name=confirm_password]').fill(confirm);
    await pw.locator('button[type=submit]').click();
  };
  await fill('whatever-current', 'new-password-456', 'different-456');
  await expectText(pw.locator('.error'), 'The new passwords do not match');
  await fill('wrong-current-pw', 'new-password-456', 'new-password-456');
  await expectText(pw.locator('.error'), 'The current password is incorrect');
  assert.ok(await page.locator('#app').isVisible(), '当前密码输错不应被登出');
  // 用管理员给的临时密码改成自己的密码
  await fill(bobPassword, 'bob-own-password-1', 'bob-own-password-1');
  await expectText(page.locator('#toast'), 'Password updated');
  assert.equal(await pw.locator('input[name=current_password]').inputValue(), '', '成功后清空表单');
  await page.keyboard.press('Escape');
  await page.click('#btn-logout');
  await signIn(page, 'bob@e2e.test', bobPassword);
  await expectText(page.locator('#login-error'), 'Incorrect email or password');
  await signIn(page, 'bob@e2e.test', 'bob-own-password-1');
  await expectText(page.locator('#btn-account'), 'Bobby Tables (Member)');
  bob.problems.length = 0;
});

test('修改密码后：当前页面保持登录，旧密码失效，新密码可用', async (t) => {
  if (await unavailable(t)) return;
  // 用一个全新的用户走完整流程（知道其当前密码）
  const dave = await open();
  const { page } = dave;
  await signUp(page, 'dave@e2e.test', 'Dave');
  await page.waitForSelector('#live.on');
  // 另一台设备上的 Dave
  const other = await open();
  await signIn(other.page, 'dave@e2e.test');
  await other.page.waitForSelector('#live.on');

  await page.click('#btn-account');
  const pw = dlg(page).locator('#password-form');
  await pw.locator('input[name=current_password]').fill(PASSWORD);
  await pw.locator('input[name=new_password]').fill('new-password-456');
  await pw.locator('input[name=confirm_password]').fill('new-password-456');
  await pw.locator('button[type=submit]').click();
  await expectText(page.locator('#toast'), 'Password updated');
  await page.keyboard.press('Escape');
  // 当前页面换上了新令牌：事件流重连成功，刷新后仍是登录状态
  await page.waitForSelector('#live.on');
  await page.reload();
  await expectText(page.locator('#btn-account'), 'Dave (Member)');
  // 另一台设备被登出
  await other.page.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
  await expectText(other.page.locator('#login-error'), 'Your session has expired');
  await signIn(other.page, 'dave@e2e.test', PASSWORD);
  await expectText(other.page.locator('#login-error'), 'Incorrect email or password');
  await signIn(other.page, 'dave@e2e.test', 'new-password-456');
  await other.page.waitForSelector('#app:not(.hidden)');
  await other.context.close();
  await dave.context.close();
});

test('XSS：所有用户可控字段中的载荷都只作为文本显示', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  // 通过接口注册一批名字就是载荷的用户（界面注册同样只做长度校验）
  const tokens = [];
  const ids = [];
  for (const [i, payload] of XSS.entries()) {
    const res = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `xss${i}@e2e.test`, name: payload, password: PASSWORD }) });
    assert.equal(res.status, 201);
    const data = await res.json();
    tokens.push(data.token);
    ids.push(data.user.id);
  }
  // 每个载荷用户创建工单、写评论，再改标题（审计详情里会带上前后值）
  for (const [i, payload] of XSS.entries()) {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[i]}` };
    const post = async (p, body, method = 'POST') => (await fetch(base + p, { method, headers, body: JSON.stringify(body) })).json();
    const { ticket } = await post('/api/tickets', { title: `${payload} T${i}`, description: XSS.join('\n'), assignee_id: ids[i] });
    await post(`/api/tickets/${ticket.id}/comments`, { body: payload });
    await post(`/api/tickets/${ticket.id}`, { version: ticket.version, title: `${payload} renamed${i}` }, 'PATCH');
  }
  // 再通过界面本身输入一遍：显示名称、工单标题/描述、评论
  await page.click('#btn-account');
  await dlg(page).locator('#name-form input[name=name]').fill(XSS[0]);
  await dlg(page).locator('#name-form button[type=submit]').click();
  await expectText(page.locator('#btn-account'), XSS[0]);
  await page.keyboard.press('Escape');
  await createTicket(page, { title: `${XSS[1]} via UI`, description: XSS[2] });
  await card(page, 'via UI').click();
  await dlg(page).locator('textarea[aria-label]').fill(XSS[0]);
  await dlg(page).getByRole('button', { name: 'Post comment' }).click();
  await expectText(dlg(page).locator('.comment-body'), XSS[0]);
  await page.keyboard.press('Escape');

  // 看板：载荷作为文字原样可见
  for (const [i, payload] of XSS.entries()) {
    await expectText(card(page, `renamed${i}`).locator('.title'), payload);
    await expectText(card(page, `renamed${i}`).locator('.meta'), payload); // 负责人姓名
  }
  await assertClean(admin, '看板');
  // 负责人筛选下拉框
  assert.ok((await page.locator('#filter-assignee option').allTextContents()).includes(XSS[1]));
  // 工单详情：表单、评论、活动记录
  await card(page, 'renamed0').click();
  await dlg(page).locator('details summary').click();
  await expectText(dlg(page).locator('.comment-body'), XSS[0]);
  await expectText(dlg(page).locator('.history'), XSS[0]);
  assert.equal(await dlg(page).locator('textarea[name=description]').inputValue(), XSS.join('\n'));
  await assertClean(admin, '工单详情');
  await page.keyboard.press('Escape');
  // 用户管理
  await page.click('#btn-users');
  for (const payload of XSS) await expectText(dlg(page).locator('.users-table'), payload);
  await assertClean(admin, '用户管理');
  await page.keyboard.press('Escape');
  // 审计日志（详情里是标题的前后值）
  await page.click('#btn-audit');
  await expectText(dlg(page).locator('.audit-table'), 'renamed0');
  await expectText(dlg(page).locator('.audit-table'), '<script>window.__xss=1</script>');
  await assertClean(admin, '审计日志');
  await page.keyboard.press('Escape');
  // 统计卡片（负载最高的人名）与刷新后的首屏
  await page.reload();
  await page.waitForSelector('.card');
  await expectText(page.locator('#btn-account'), XSS[0]);
  await assertClean(admin, '刷新后');
  // 成员视角同样安全
  await bob.page.reload();
  await card(bob.page, 'renamed1').click();
  await dlg(bob.page).locator('details summary').click();
  await assertClean(bob, '成员视角');
  await bob.page.keyboard.press('Escape');
  // 没有任何页面因为载荷发起过外部请求（如 <img src=x>）
  const html = await page.content();
  assert.ok(html.includes('&lt;img src=x onerror=window.__xss=1&gt;'), '载荷应以转义后的文本形式存在于 DOM 中');
});

test('服务器不可达时给出可见提示，恢复后提示消失', async (t) => {
  if (await unavailable(t)) return;
  const { page } = admin;
  await page.route('**/api/**', (route) => route.abort());
  await card(page, 'Fix login timeout').click();
  await page.waitForSelector('#offline:not(.hidden)');
  await expectText(page.locator('#offline'), 'Cannot reach the server');
  await expectText(page.locator('#toast'), 'Cannot reach the server');
  assert.ok(await page.locator('#app').isVisible(), '网络故障不应把用户踢回登录页');
  // 刷新时服务器仍不可达：保留登录状态并持续重试，而不是清掉令牌
  await page.reload();
  await page.waitForSelector('#offline:not(.hidden)');
  assert.ok(await page.evaluate(() => !!sessionStorage.getItem('token')), '回归：启动时网络错误曾直接清除令牌');
  await expectText(page.locator('#board'), 'Loading…');
  await page.unroute('**/api/**');
  await page.waitForSelector('#offline.hidden', { state: 'attached', timeout: 15000 });
  await page.waitForSelector('.card', { timeout: 15000 });
  admin.problems.length = 0; // 被拦截的请求会在控制台留下网络错误
});

test('会话过期：令牌失效后的下一次操作回到登录页并说明原因', async (t) => {
  if (await unavailable(t)) return;
  const s = await open();
  await signUp(s.page, 'erin@e2e.test', 'Erin');
  await s.page.waitForSelector('#live.on');
  // 模拟令牌过期：换成一个签名无效的令牌
  await s.page.evaluate(() => sessionStorage.setItem('token', 'expired.token.value'));
  await s.page.reload();
  await s.page.waitForSelector('#login:not(.hidden)');
  await expectText(s.page.locator('#login-error'), 'Your session has expired');
  assert.equal(await s.page.evaluate(() => sessionStorage.getItem('token')), null);
  await s.context.close();
});

test('时区：截止日期按浏览器本地日期判断逾期（东京已是次日、UTC 仍是当天）', async (t) => {
  if (await unavailable(t)) return;
  const token = await admin.page.evaluate(() => sessionStorage.getItem('token'));
  const res = await fetch(base + '/api/tickets', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title: 'TZ boundary ticket', due_date: '2031-03-10' }) });
  assert.equal(res.status, 201);
  // 2031-03-10 16:30 UTC == 东京 2031-03-11 01:30 == 洛杉矶 2031-03-10 09:30
  const instant = new Date('2031-03-10T16:30:00Z');
  const check = async (timezoneId, expectOverdue) => {
    const s = await open({ timezoneId });
    await s.page.clock.setFixedTime(instant);
    await signIn(s.page, 'admin@e2e.test');
    const c = card(s.page, 'TZ boundary ticket');
    await c.waitFor();
    assert.equal(/overdue/.test(await c.getAttribute('class')), expectOverdue, `${timezoneId} 逾期判断`);
    await expectText(c.locator('.due'), expectOverdue ? 'Overdue · 2031-03-10' : 'Due 2031-03-10');
    // 日期输入框里始终是同一个日历日期，不会因为时区变成前一天或后一天
    await c.click();
    assert.equal(await dlg(s.page).locator('input[name=due_date]').inputValue(), '2031-03-10');
    await s.context.close();
  };
  await check('Asia/Tokyo', true);
  await check('UTC', false);
  await check('America/Los_Angeles', false);
});

test('375px 宽度：登录页、看板与对话框都不出现横向溢出，主要操作可达', async (t) => {
  if (await unavailable(t)) return;
  const s = await open({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true });
  const { page } = s;
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(await overflow(), 0, '登录页横向溢出');
  await signIn(page, 'admin@e2e.test');
  await page.waitForSelector('.card');
  assert.equal(await overflow(), 0, '看板横向溢出');
  for (const id of ['#btn-new', '#btn-export', '#btn-account', '#btn-users', '#btn-logout', '#search', '#filter-priority', '#filter-mine']) {
    const box = await page.locator(id).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 375.5, `${id} 超出屏幕：${JSON.stringify(box)}`);
  }
  // 触屏没有拖拽：通过对话框里的状态下拉框流转
  await card(page, 'Unassigned chore').tap();
  const box = await dlg(page).boundingBox();
  assert.ok(box.width <= 375 && box.x >= 0, `对话框超出屏幕：${JSON.stringify(box)}`);
  await dlg(page).locator('select[name=status]').selectOption('in_progress');
  await dlg(page).locator('button[type=submit]').tap();
  await column(page, 'in_progress').locator('.card', { hasText: 'Unassigned chore' }).waitFor();
  assert.equal(await overflow(), 0);
  await page.click('#btn-users');
  await dlg(page).locator('.users-table').waitFor();
  assert.equal(await overflow(), 0, '用户管理对话框导致页面横向溢出');
  const wrap = await dlg(page).locator('.table-wrap').boundingBox();
  assert.ok(wrap.width <= 375, '表格容器应在屏幕内（内部可横向滚动）');
  await s.context.close();
});

test('关闭自助注册后登录页不再显示注册入口', async (t) => {
  if (await unavailable(t)) return;
  const closed = createApp({ secret: 'e2e-secret-2', allowSignup: false, logError: (e) => serverErrors.push(e) });
  await new Promise((r) => closed.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${closed.server.address().port}/`;
  const context = await browser.newContext({ locale: 'ja-JP' });
  try {
    const page = await context.newPage();
    await page.goto(url);
    // 还没有任何用户：允许创建首个管理员
    await page.waitForSelector('#toggle-mode:not(.hidden)');
    await expectText(page.locator('#login-submit'), 'ログイン'); // 浏览器语言为日语时默认日语界面
    await signUp(page, 'first@e2e.test', '最初の管理者');
    await page.click('#btn-logout');
    await page.waitForSelector('#toggle-mode.hidden', { state: 'attached' });
    await expectText(page.locator('#signup-closed'), '新規登録は受け付けていません');
    assert.equal(await page.locator('.register-only').isVisible(), false);
  } finally {
    await context.close();
    closed.server.closeAllConnections();
    await closed.close();
  }
});

test('全程没有服务端 500，也没有残留的页面错误', async (t) => {
  if (await unavailable(t)) return;
  assert.deepEqual(serverErrors.map((e) => String(e && e.stack || e)), []);
  for (const s of [admin, bob]) await assertClean(s, '收尾检查');
});
