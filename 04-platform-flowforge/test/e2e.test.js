'use strict';
/*
 * 浏览器端到端测试：编译二进制，在临时目录和空闲端口上启动真实的服务，用 Chromium 驱动界面（node:test + Playwright）。
 * Playwright 不是项目依赖：无法 require 或浏览器无法启动时，全部用例跳过而不是失败。
 * 运行：make e2e   或   node --test test/e2e.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

let chromium = null;
let skipReason = false;
try {
  ({ chromium } = require('playwright'));
} catch {
  skipReason = '未安装 playwright，跳过端到端测试';
}

const ROOT = path.join(__dirname, '..');
const XSS = '<img src=x onerror=window.__xss=1>';
const XSS_FILE = '<img src=x onerror=window.__xss=2>.json';
const BIG_LOG_BYTES = 50 * 1024 * 1024;

let tmp; let bin; let dataDir; let wfDir; let port; let base; let token; let server; let browser; let context; let page;
const consoleErrors = [];
const requestUrls = [];
let serverLog = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

function startServer() {
  const child = spawn(bin, ['server', '--addr', `127.0.0.1:${port}`, '--data', dataDir, '--workflows', wfDir,
    '--log-max-bytes', '100MB', '--kill-grace', '300ms', '--shutdown-grace', '1s', '--reload-interval', '300ms'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, FLOWFORGE_LANG: 'en' }, cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (d) => { serverLog += d; });
  return child;
}
async function waitHealthy() {
  for (let i = 0; i < 200; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('服务没有启动:\n' + serverLog);
}
function stopServer(signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!server || server.exitCode != null) return resolve();
    server.once('exit', resolve);
    server.kill(signal);
  });
}
async function api(method, p, body) {
  const res = await fetch(base + p, {
    method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}
async function waitRun(id, statuses = ['success', 'failed', 'cancelled', 'timeout', 'interrupted']) {
  for (let i = 0; i < 600; i++) {
    const { data } = await api('GET', `/api/runs/${id}`);
    if (statuses.includes(data.run.status)) return data.run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('运行没有结束: ' + id);
}
function writeWorkflow(name, def) {
  fs.writeFileSync(path.join(wfDir, name), typeof def === 'string' ? def : JSON.stringify(def, null, 2));
}

test.before(async () => {
  if (skipReason) return;
  try {
    browser = await chromium.launch();
  } catch (err) {
    skipReason = `无法启动 Chromium，跳过端到端测试：${String(err.message).split('\n')[0]}`;
    return;
  }
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowforge-e2e-'));
  bin = path.join(tmp, 'flowforge');
  const build = spawnSync('go', ['build', '-o', bin, '.'], { cwd: ROOT, encoding: 'utf8' });
  if (build.status !== 0) throw new Error('go build 失败:\n' + build.stderr);
  dataDir = path.join(tmp, 'data');
  wfDir = path.join(tmp, 'workflows');
  fs.mkdirSync(wfDir);
  const marker = path.join(tmp, 'fixed.marker');
  writeWorkflow('demo.json', {
    id: 'demo', name: '演示流水线', description: '端到端测试用', schedule: '0 3 * * *', timezone: 'Asia/Tokyo',
    params: [{ name: 'who', default: 'world', description: '问候对象' }, { name: 'pause', default: '0.6' }],
    tasks: [
      { id: 'prepare', name: '准备', command: 'echo preparing; sleep "$FF_PARAM_PAUSE"; echo "hello $FF_PARAM_WHO"' },
      { id: 'left', depends_on: ['prepare'], command: 'echo left-start; sleep "$FF_PARAM_PAUSE"; echo left-{{tasks.prepare.output | quote}}' },
      { id: 'right', depends_on: ['prepare'], command: 'echo right; sleep "$FF_PARAM_PAUSE"' },
      { id: 'finish', depends_on: ['left', 'right', 'prepare'], command: 'echo all-done' },
    ],
  });
  writeWorkflow('fragile.json', {
    id: 'fragile', name: 'Fragile job',
    tasks: [
      { id: 'setup', command: 'echo setup-ok' },
      { id: 'work', depends_on: ['setup'], command: `test -f ${JSON.stringify(marker)} || { echo "marker missing" >&2; exit 3; }; echo work-ok` },
      { id: 'report', depends_on: ['work'], command: 'echo report-{{tasks.work.output}}' },
    ],
  });
  writeWorkflow('long.json', { id: 'long', name: 'Long sleeper', tasks: [{ id: 'nap', command: 'echo napping; sleep 600' }, { id: 'later', depends_on: ['nap'], command: 'true' }] });
  writeWorkflow('xss.json', {
    id: 'xss', name: XSS, description: '<script>window.__xss=1</script>', schedule: '0 0 1 1 *',
    params: [{ name: 'payload', default: `"><svg onload=window.__xss=1>`, description: XSS }],
    env: { EVIL: "';window.__xss=1;//" },
    tasks: [
      { id: 'inject', name: XSS, command: `echo '${XSS}'; printf '\\033[31mred\\033[0m \\033]0;window.__xss=1\\007\\n'; echo '<script>window.__xss=1</script>'; echo "$FF_PARAM_PAYLOAD"` },
      { id: 'fail', name: '</td><script>window.__xss=1</script>', depends_on: ['inject'], command: `echo '${XSS}' >&2; exit 1` },
    ],
  });
  writeWorkflow(XSS_FILE, '{"id":"<script>window.__xss=1</script>","tasks":[{"id":"a","command":"{{params.' + 'x<img src=x onerror=window.__xss=1>}}"}]}');
  writeWorkflow('biglog.json', {
    id: 'biglog', name: 'Big log',
    tasks: [{ id: 'spew', timeout: '120s', command: `awk 'BEGIN { line = sprintf("%0180d", 0); for (i = 0; i < ${Math.ceil(BIG_LOG_BYTES / 190)}; i++) printf "%08d %s\\n", i, line; print "THE-END" }'` }],
  });
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = startServer();
  await waitHealthy();
  token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN', timezoneId: 'America/New_York', acceptDownloads: true });
  page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('PAGEERROR ' + e.message));
  page.on('request', (r) => requestUrls.push(r.url()));
});

test.after(async () => {
  if (browser) await browser.close();
  await stopServer('SIGKILL');
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** 每个用例开头调用：环境不具备时跳过；上一个用例留下的对话框先关掉。 */
async function unavailable(t) {
  if (skipReason) { t.skip(skipReason); return true; }
  await page.evaluate(() => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); }).catch(() => {});
  return false;
}
async function setLang(lang) {
  await page.selectOption('#app .lang-select', lang);
  await page.waitForFunction((l) => document.documentElement.lang === l, lang);
}
async function assertNoXss() {
  assert.equal(await page.evaluate(() => window.__xss), undefined, '注入的脚本被执行了');
  assert.equal(await page.locator('img[src="x"], svg[onload], script:not([src])').count(), 0, '页面里出现了注入的元素');
}
const mainText = () => page.locator('#main').innerText();

test('登录：错误的令牌给出本地化提示，正确的令牌进入仪表盘', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/');
  await page.waitForSelector('#login:not(.hidden)');
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh', '默认语言应跟随浏览器（zh-CN）');
  assert.equal(await page.locator('#app').isVisible(), false);
  await page.fill('#login-token', 'definitely-wrong-token');
  await page.click('#login-submit');
  await page.waitForFunction(() => document.querySelector('#login-error').textContent !== '');
  assert.equal(await page.locator('#login-error').innerText(), '需要有效的访问令牌');
  // 登录页切换语言：服务端返回的错误也跟着变
  await page.selectOption('#login .lang-select', 'ja');
  await page.fill('#login-token', 'definitely-wrong-token');
  await page.click('#login-submit');
  await page.waitForFunction(() => document.querySelector('#login-error').textContent.includes('アクセストークン'));
  await page.selectOption('#login .lang-select', 'en');
  await page.fill('#login-token', 'definitely-wrong-token');
  await page.click('#login-submit');
  await page.waitForFunction(() => document.querySelector('#login-error').textContent === 'a valid access token is required');
  await page.selectOption('#login .lang-select', 'zh');
  await page.fill('#login-token', token);
  await page.press('#login-token', 'Enter');
  await page.waitForSelector('#app:not(.hidden) .stat');
  assert.match(await mainText(), /仪表盘/);
  await page.waitForFunction(() => document.querySelector('#live').classList.contains('on'));
  assert.match(await page.locator('#version').innerText(), /^FlowForge \d+\.\d+\.\d+/);
  // 刷新页面仍保持登录（sessionStorage），但令牌没有写进 localStorage（没勾“记住”）
  await page.reload();
  await page.waitForSelector('#app:not(.hidden) .stat');
  assert.equal(await page.evaluate(() => localStorage.getItem('ff_token')), null);
});

test('语言切换：中文 / 日本語 / English，界面文案和服务端文案都变化，并记住选择', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows/demo');
  await page.waitForSelector('svg.dag');
  const expectations = {
    zh: { nav: '工作流', button: '触发运行', cron: '分钟：0 分', logout: '退出' },
    ja: { nav: 'ワークフロー', button: '実行する', cron: '分：0 分', logout: 'サインアウト' },
    en: { nav: 'Workflows', button: 'Trigger run', cron: 'minute: :00', logout: 'Sign out' },
  };
  for (const lang of ['ja', 'en', 'zh']) {
    await setLang(lang);
    const want = expectations[lang];
    await page.waitForFunction((text) => document.querySelector('#main').innerText.includes(text), want.cron);
    assert.equal(await page.locator('nav a[data-nav="workflows"]').innerText(), want.nav);
    assert.equal(await page.locator('#logout').innerText(), want.logout);
    assert.equal(await page.locator('button[data-fk="trigger"]').innerText(), want.button);
  }
  // 本地化的接口错误：访问不存在的运行
  for (const [lang, text] of [['ja', '実行 "20200101T000000-00000000" が見つかりません'], ['en', 'run "20200101T000000-00000000" not found'], ['zh', '运行记录 "20200101T000000-00000000" 不存在']]) {
    await setLang(lang);
    await page.goto(base + '/#/runs/20200101T000000-00000000');
    await page.waitForFunction((x) => document.querySelector('#main').innerText.includes(x), text);
  }
  // 选择被记住
  await setLang('ja');
  await page.reload();
  await page.waitForSelector('#app:not(.hidden)');
  assert.equal(await page.locator('html').getAttribute('lang'), 'ja');
  assert.equal(await page.locator('nav a[data-nav="runs"]').innerText(), '実行履歴');
  await setLang('zh');
});

test('工作流列表与详情：DAG、配置、加载错误、筛选', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('#main table');
  const text = await mainText();
  for (const name of ['演示流水线', 'Fragile job', 'Long sleeper', 'Big log']) assert.ok(text.includes(name), `列表里应有 ${name}`);
  assert.match(text, /1 个工作流文件加载失败/);
  assert.ok(text.includes(XSS_FILE), '加载失败的文件名应作为文本显示');
  assert.ok(text.includes('(Asia/Tokyo)'), '下次运行时间应标注工作流的时区');
  assert.match(text, /03:00:00 \(Asia\/Tokyo\)/, '下次运行应按工作流时区显示为 03:00');
  // 筛选
  await page.fill('input[data-fk="wf-q"]', 'fragile');
  await page.waitForFunction(() => document.querySelectorAll('#main tbody tr').length === 1);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-fk')), 'wf-q', '输入时焦点不应丢失');
  await page.fill('input[data-fk="wf-q"]', 'no-such-thing');
  await page.waitForFunction(() => document.querySelector('#main').innerText.includes('没有符合筛选条件的工作流'));
  await page.fill('input[data-fk="wf-q"]', '');
  await page.selectOption('select[data-fk="wf-kind"]', 'scheduled');
  await page.waitForFunction(() => document.querySelectorAll('#main tbody tr').length === 2);
  await page.selectOption('select[data-fk="wf-kind"]', 'all');
  // 详情
  await page.click('a[data-fk="wf:demo"]');
  await page.waitForSelector('svg.dag');
  assert.equal(await page.locator('svg.dag g.node').count(), 4);
  assert.equal(await page.locator('svg.dag path.edge').count(), 5);
  const boxes = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('svg.dag g.node')].map((g) => [g.dataset.task, g.getBoundingClientRect().x])));
  assert.ok(boxes.prepare < boxes.left && boxes.left < boxes.finish && Math.abs(boxes.left - boxes.right) < 1, `分层布局不正确: ${JSON.stringify(boxes)}`);
  const detail = await mainText();
  assert.match(detail, /0 3 \* \* \*/);
  assert.match(detail, /who=world/);
  assert.match(detail, /这个工作流还没有运行过/);
  assert.equal((detail.match(/\(Asia\/Tokyo\)/g) || []).length, 5, '应预览接下来 5 次调度');
});

test('带参数触发，实时看到任务状态、DAG 颜色和日志变化直到成功', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows/demo');
  await page.waitForSelector('button[data-fk="trigger"]');
  await page.click('button[data-fk="trigger"]');
  await page.waitForSelector('#trigger-dialog[open]');
  assert.equal(await page.locator('#trigger-params input[name="who"]').inputValue(), 'world');
  assert.match(await page.locator('#trigger-dialog').innerText(), /问候对象/);
  await page.fill('#trigger-params input[name="who"]', '火星 <b>&amp;');
  await page.fill('#trigger-params input[name="pause"]', '0.8');
  await page.click('#trigger-submit');
  await page.waitForFunction(() => location.hash.startsWith('#/runs/'));
  const runId = (await page.evaluate(() => location.hash)).split('/')[2].split('?')[0];
  // 不刷新页面：先看到运行中，再看到成功
  await page.waitForSelector('h1 .badge.st-running');
  await page.waitForSelector('svg.dag g.node.st-running[data-task="prepare"]');
  // 实时日志：任务还在运行时已经能看到它的输出
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('preparing'));
  assert.equal(await page.locator('h1 .badge.st-running').count(), 1, '日志出现时运行还没有结束');
  assert.match(await page.locator('#log-card .log-note').innerText(), /实时输出中/);
  await page.waitForSelector('svg.dag g.node.st-success[data-task="prepare"]');
  await page.waitForSelector('svg.dag g.node.st-running[data-task="left"]');
  await page.waitForSelector('h1 .badge.st-success', { timeout: 20000 });
  assert.equal(await page.locator('svg.dag g.node.st-success').count(), 4);
  assert.match(await page.locator('pre.log').textContent(), /preparing\nhello 火星 <b>&amp;\n/);
  await page.waitForFunction(() => document.querySelector('#log-card .log-note').innerText.includes('任务已结束'));
  const text = await mainText();
  assert.ok(text.includes('who=火星 <b>&amp;'), '参数应原样显示');
  assert.ok(text.includes('手动'));
  // 点击 DAG 节点切换日志；上游输出被正确传递
  await page.click('svg.dag g.node[data-task="left"]');
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('left-hello 火星 <b>&amp;'));
  assert.match(await page.locator('#log-card h2').innerText(), /left/);
  assert.ok((await page.evaluate(() => location.hash)).includes('task=left'));
  // 键盘：Tab 聚焦到节点后按 Enter
  await page.focus('svg.dag g.node[data-task="finish"]');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('all-done'));
  assert.equal(await page.locator('svg.dag g.node[data-task="finish"]').getAttribute('aria-pressed'), 'true');
  // 时间按浏览器时区（America/New_York）显示
  const { data } = await api('GET', `/api/runs/${runId}`);
  const expected = new Date(data.run.created_at).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'America/New_York' });
  assert.ok(text.includes(expected), `创建时间应按纽约时间显示为 ${expected}`);
  // 下载日志
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#log-card button:has-text("下载完整日志")')]);
  assert.equal(download.suggestedFilename(), `${runId}-finish.log`);
  assert.equal(fs.readFileSync(await download.path(), 'utf8'), 'all-done\n');
  // 运行记录列表与仪表盘
  await page.goto(base + '/#/runs');
  await page.waitForSelector(`a[data-fk="run:${runId}"]`);
  await page.goto(base + '/#/');
  await page.waitForSelector(`a[data-fk="run:${runId}"]`);
  assert.match(await mainText(), /100%/);
});

test('失败的运行：显示原因，重试失败的任务后成功，已成功的任务不重跑', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows/fragile');
  await page.waitForSelector('button[data-fk="trigger"]');
  await page.click('button[data-fk="trigger"]');
  await page.waitForSelector('#trigger-dialog[open]');
  assert.match(await page.locator('#trigger-desc').innerText(), /没有参数/);
  await page.click('#trigger-submit');
  await page.waitForSelector('h1 .badge.st-failed', { timeout: 15000 });
  const failedHash = await page.evaluate(() => location.hash);
  const text = await mainText();
  assert.match(text, /命令以退出码 3 结束/);
  assert.match(text, /上游任务未成功/);
  assert.equal(await page.locator('svg.dag g.node.st-failed[data-task="work"]').count(), 1);
  assert.equal(await page.locator('svg.dag g.node.st-skipped[data-task="report"]').count(), 1);
  // 默认选中失败的任务并显示它的日志
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('marker missing'));
  assert.equal(await page.locator('button[data-fk="cancel"]').count(), 0, '已结束的运行不显示取消按钮');
  // 修复问题后重试
  fs.writeFileSync(path.join(tmp, 'fixed.marker'), '');
  await page.click('button[data-fk="retry"]');
  await page.waitForFunction((old) => location.hash !== old && location.hash.startsWith('#/runs/'), failedHash);
  await page.waitForSelector('h1 .badge.st-success', { timeout: 15000 });
  const retried = await mainText();
  assert.match(retried, /重试自/);
  assert.match(retried, /沿用了上一次运行的成功结果/);
  assert.match(retried, /report-work-ok/);
  assert.equal(await page.locator('button[data-fk="retry"]').count(), 0, '成功的运行不显示重试按钮');
  // 筛选失败的运行
  await page.goto(base + '/#/runs?status=failed');
  await page.waitForSelector('#main tbody tr');
  assert.equal(await page.locator('#main tbody tr').count(), 1);
  assert.equal(await page.locator('select[data-fk="f-status"]').inputValue(), 'failed');
  await page.selectOption('select[data-fk="f-trigger"]', 'retry');
  await page.waitForFunction(() => document.querySelector('#main').innerText.includes('没有符合筛选条件的运行记录'));
  assert.ok((await page.evaluate(() => location.hash)).includes('trigger=retry'), '筛选条件应反映在地址里');
});

test('取消正在运行的任务', async (t) => {
  if (await unavailable(t)) return;
  const { data } = await api('POST', '/api/workflows/long/trigger', {});
  await page.goto(base + `/#/runs/${data.run.id}`);
  await page.waitForSelector('h1 .badge.st-running');
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('napping'));
  await page.click('button[data-fk="cancel"]');
  await page.waitForSelector('#confirm-dialog[open]');
  // 先反悔一次：Esc 关闭对话框，运行继续
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#confirm-dialog').open);
  assert.equal(await page.locator('h1 .badge.st-running').count(), 1);
  await page.click('button[data-fk="cancel"]');
  await page.waitForSelector('#confirm-dialog[open]');
  await page.click('#confirm-yes');
  await page.waitForSelector('h1 .badge.st-cancelled', { timeout: 15000 });
  assert.equal(await page.locator('svg.dag g.node.st-cancelled').count(), 2);
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('[flowforge]'));
  assert.equal(await page.locator('button[data-fk="retry"]').count(), 1, '取消的运行可以重试');
});

test('暂停与恢复定时调度', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows/demo');
  await page.waitForSelector('button[data-fk="pause"]');
  assert.equal(await page.locator('button[data-fk="pause"]').innerText(), '暂停调度');
  await page.click('button[data-fk="pause"]');
  await page.waitForFunction(() => document.querySelector('button[data-fk="pause"]').innerText === '恢复调度');
  assert.equal(await page.locator('#main .badge.st-paused').count(), 1);
  assert.equal((await api('GET', '/api/workflows/demo')).data.workflow.paused, true);
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('#main .badge.st-paused');
  await page.selectOption('select[data-fk="wf-kind"]', 'paused');
  await page.waitForFunction(() => document.querySelectorAll('#main tbody tr').length === 1);
  await page.click('button[data-fk="pause:demo"]');
  await page.waitForFunction(() => document.querySelector('#main').innerText.includes('没有符合筛选条件的工作流'));
  await page.selectOption('select[data-fk="wf-kind"]', 'all');
  assert.equal((await api('GET', '/api/workflows/demo')).data.workflow.paused, false);
});

test('XSS：工作流名称、任务名、参数、文件名、日志里的脚本都只作为文本显示', async (t) => {
  if (await unavailable(t)) return;
  consoleErrors.length = 0;
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('a[data-fk="wf:xss"]');
  assert.ok((await mainText()).includes(XSS));
  await assertNoXss();
  await page.click('a[data-fk="wf:xss"]');
  await page.waitForSelector('svg.dag');
  await assertNoXss();
  assert.ok((await mainText()).includes('<script>window.__xss=1</script>'), '描述应原样显示为文本');
  await page.click('button[data-fk="trigger"]');
  await page.waitForSelector('#trigger-dialog[open]');
  assert.equal(await page.locator('#trigger-params input[name="payload"]').inputValue(), '"><svg onload=window.__xss=1>');
  await assertNoXss();
  await page.fill('#trigger-params input[name="payload"]', `</pre><img src=x onerror=window.__xss=1>'"\`\${window.__xss=1}`);
  await page.click('#trigger-submit');
  await page.waitForSelector('h1 .badge.st-failed', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('onerror'));
  await assertNoXss();
  await page.click('svg.dag g.node[data-task="inject"]');
  await page.waitForFunction(() => document.querySelector('pre.log').textContent.includes('<script>window.__xss=1</script>'));
  const log = await page.locator('pre.log').textContent();
  assert.ok(log.includes(XSS) && log.includes('</pre><img src=x'), '日志里的标签应作为文本出现');
  assert.ok(log.includes('red ') && !log.includes('\u001b') && !log.includes('[31m'), `ANSI 转义序列应被去掉: ${JSON.stringify(log.slice(0, 200))}`);
  assert.equal(await page.locator('pre.log *').count(), 0, '日志窗口里只应有文本节点');
  await assertNoXss();
  for (const hash of ['#/', '#/runs', '#/runs?q=%3Cimg%20src%3Dx%20onerror%3Dwindow.__xss%3D1%3E', '#/workflows/%3Cimg%20src%3Dx%20onerror%3Dwindow.__xss%3D1%3E', '#/%3Cscript%3Ewindow.__xss%3D1%3C/script%3E']) {
    await page.goto(base + '/' + hash);
    await page.waitForFunction(() => !document.querySelector('#main .loading'));
    await assertNoXss();
  }
  await setLang('en');
  await setLang('zh');
  await assertNoXss();
  assert.deepEqual(consoleErrors.filter((e) => /Content Security Policy|PAGEERROR/i.test(e)), [], '不应有 CSP 违规或脚本异常');
  // CSP 确实在生效：手工注入的内联脚本和内联事件都不会执行
  const blocked = await page.evaluate(async () => {
    const s = document.createElement('script');
    s.textContent = 'window.__inline = 1';
    document.body.append(s);
    const img = document.createElement('img');
    img.setAttribute('onerror', 'window.__inline = 2');
    img.src = 'data:image/png;base64,broken';
    document.body.append(img);
    await new Promise((r) => setTimeout(r, 300));
    s.remove(); img.remove();
    return window.__inline;
  });
  assert.equal(blocked, undefined, 'CSP 应阻止内联脚本和内联事件处理器');
  consoleErrors.length = 0;
});

test('令牌从不出现在任何请求的 URL 中', async (t) => {
  if (await unavailable(t)) return;
  assert.ok(requestUrls.length > 50, '应已记录到足够多的请求');
  assert.ok(requestUrls.some((u) => u.includes('/api/events')), '应使用过事件流');
  assert.ok(requestUrls.some((u) => u.includes('/log/stream')), '应使用过日志流');
  for (const url of requestUrls) {
    assert.ok(!url.includes(token), `令牌出现在 URL 里: ${url.replace(token, '<token>')}`);
    assert.ok(url.startsWith(base) || url.startsWith('blob:') || url.startsWith('data:image/png;base64,broken'), `不应请求外部资源: ${url}`);
  }
});

test('375px 宽度：各页面可用且没有横向溢出', async (t) => {
  if (await unavailable(t)) return;
  await page.setViewportSize({ width: 375, height: 700 });
  try {
    const { data } = await api('GET', '/api/runs?workflow=demo&limit=1');
    for (const hash of ['#/', '#/workflows', '#/workflows/demo', '#/runs', `#/runs/${data.runs[0].id}`]) {
      await page.goto(base + '/' + hash);
      await page.waitForFunction(() => !document.querySelector('#main .loading') && document.querySelector('#main').children.length > 0);
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `${hash} 在 375px 下横向溢出 ${overflow}px`);
      for (const sel of ['nav a[data-nav="runs"]', '#logout', '#app .lang-select']) {
        const box = await page.locator(sel).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 376, `${hash}: ${sel} 超出了屏幕`);
      }
    }
    // 小屏下仍然可以完成触发
    await page.goto(base + '/#/workflows/demo');
    await page.click('button[data-fk="trigger"]');
    await page.waitForSelector('#trigger-dialog[open]');
    const dlg = await page.locator('#trigger-dialog').boundingBox();
    assert.ok(dlg.x >= 0 && dlg.x + dlg.width <= 376 && dlg.y >= 0, '对话框应完整显示在屏幕内');
    await page.fill('#trigger-params input[name="pause"]', '0');
    await page.click('#trigger-submit');
    await page.waitForSelector('h1 .badge.st-success', { timeout: 15000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `运行详情在 375px 下横向溢出 ${overflow}px`);
  } finally {
    await page.setViewportSize({ width: 1280, height: 900 });
  }
});

test('50 MB 的日志：打开迅速、页面内存受控、可加载更早内容并完整下载', async (t) => {
  if (await unavailable(t)) return;
  const { data } = await api('POST', '/api/workflows/biglog/trigger', {});
  const run = await waitRun(data.run.id);
  assert.equal(run.status, 'success');
  const size = run.tasks[0].log_size;
  assert.ok(size >= BIG_LOG_BYTES, `日志应不小于 50 MB: ${size}`);
  const started = Date.now();
  await page.goto(base + `/#/runs/${run.id}`);
  await page.waitForFunction(() => document.querySelector('pre.log') && document.querySelector('pre.log').textContent.endsWith('THE-END\n'));
  const openMs = Date.now() - started;
  assert.ok(openMs < 5000, `打开 50 MB 日志用了 ${openMs} ms`);
  const chars = await page.evaluate(() => document.querySelector('pre.log').textContent.length);
  assert.ok(chars > 100000 && chars < 400000, `首屏只应加载末尾的一小段，实际 ${chars} 个字符`);
  assert.match(await page.locator('#log-card .log-note').innerText(), /任务已结束，日志共 5\d\.\d MB/);
  // 向前加载几次
  for (let i = 0; i < 3; i++) {
    const before = await page.evaluate(() => document.querySelector('pre.log').textContent.length);
    await page.click('#log-card button:has-text("加载更早的内容")');
    await page.waitForFunction((n) => document.querySelector('pre.log').textContent.length > n, before);
  }
  const lines = (await page.locator('pre.log').textContent()).split('\n').filter(Boolean);
  const numbers = lines.slice(1, -1).map((l) => parseInt(l.slice(0, 8), 10));
  for (let i = 1; i < numbers.length; i++) assert.equal(numbers[i], numbers[i - 1] + 1, '向前加载的内容应与已有内容无缝衔接');
  // 页面保持响应
  const lag = await page.evaluate(() => new Promise((resolve) => { const t0 = performance.now(); setTimeout(() => resolve(performance.now() - t0), 0); }));
  assert.ok(lag < 200, `主线程卡顿 ${lag} ms`);
  // 完整下载
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#log-card button:has-text("下载完整日志")')]);
  assert.equal(fs.statSync(await download.path()).size, size);
  // 从头流式读取整个 50 MB（模拟一直开着页面看一个话痨任务）：窗口里的内容被限制住
  const result = await page.evaluate(async ({ runId, tok }) => {
    const started = performance.now();
    const res = await fetch(`/api/runs/${runId}/tasks/spew/log/stream?offset=0`, { headers: { Authorization: 'Bearer ' + tok } });
    let bytes = 0; let events = 0;
    await readSSE(res.body, (event, d) => { if (event === 'chunk') { bytes = d.next; events++; } });
    return { bytes, events, ms: performance.now() - started };
  }, { runId: run.id, tok: token });
  assert.equal(result.bytes, size);
  t.diagnostic(`50 MB 日志：打开 ${openMs} ms；整段流式读取 ${Math.round(result.ms)} ms（${result.events} 个事件）`);
});

test('实时跟随一个持续输出的任务：窗口内容有上限、自动滚动可关', async (t) => {
  if (await unavailable(t)) return;
  // 等页面接上实时流再输出，避免慢机器只测到已完成任务的 256 KiB 尾部预览。
  const ready = path.join(tmp, 'chatty-ready');
  writeWorkflow('chatty.json', { id: 'chatty', env: { READY: ready }, tasks: [{ id: 'talk', command: `
    echo CHATTY-START
    while [ ! -f "$READY" ]; do sleep 0.1; done
    awk 'BEGIN { for (i = 0; i < 60000; i++) { printf "%07d ${'y'.repeat(72)}\\n", i; if (i % 3000 == 0) system("sleep 0.05") } print "CHATTY-END" }'` }] });
  let triggered;
  for (let i = 0; i < 50; i++) {
    triggered = await api('POST', '/api/workflows/chatty/trigger', {});
    if (triggered.status === 201) break;
    await new Promise((r) => setTimeout(r, 100)); // 等热加载
  }
  assert.equal(triggered.status, 201, '新写入的工作流文件应被热加载');
  await page.goto(base + `/#/runs/${triggered.data.run.id}`);
  try {
    await page.waitForFunction(() => document.querySelector('pre.log')?.textContent.includes('CHATTY-START'));
  } finally {
    fs.writeFileSync(ready, '');
  }
  await page.waitForFunction(() => document.querySelector('pre.log') && document.querySelector('pre.log').textContent.includes('CHATTY-END'), null, { timeout: 30000 });
  const state = await page.evaluate(() => {
    const pre = document.querySelector('pre.log');
    return { chars: pre.textContent.length, atBottom: pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40, follow: document.querySelector('#log-follow').checked, nodes: pre.childNodes.length };
  });
  assert.ok(state.chars <= 2000000, `窗口里的字符数应有上限: ${state.chars}`);
  assert.ok(state.chars >= 1500000, `不应丢掉太多内容: ${state.chars}`);
  assert.ok(state.atBottom && state.follow, '默认应自动滚动到底部');
  assert.match(await page.locator('#log-card .log-note').innerText(), /只保留最近的部分/);
  // 向上滚动后自动滚动关闭
  await page.evaluate(() => { document.querySelector('pre.log').scrollTop = 0; });
  await page.waitForFunction(() => !document.querySelector('#log-follow').checked);
  await page.click('#log-follow');
  await page.waitForFunction(() => { const pre = document.querySelector('pre.log'); return pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40; });
});

test('200 个任务的运行：界面跟得上状态变化，主线程不被拖死', async (t) => {
  if (await unavailable(t)) return;
  const tasks = [];
  for (let l = 0; l < 20; l++) {
    for (let i = 0; i < 10; i++) {
      tasks.push({ id: `t${l}_${i}`, command: 'true', ...(l > 0 ? { depends_on: [`t${l - 1}_${i}`, `t${l - 1}_${(i + 1) % 10}`] } : {}) });
    }
  }
  writeWorkflow('wide.json', { id: 'wide', max_parallel: 16, tasks });
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('a[data-fk="wf:wide"]', { timeout: 10000 }); // 热加载后列表自动出现新工作流
  await page.goto(base + '/#/workflows/wide');
  await page.waitForSelector('svg.dag');
  assert.equal(await page.locator('svg.dag g.node').count(), 200);
  await page.evaluate(() => {
    window.__maxLag = 0;
    let last = performance.now();
    window.__lagTimer = setInterval(() => { const now = performance.now(); window.__maxLag = Math.max(window.__maxLag, now - last - 50); last = now; }, 50);
  });
  await page.click('button[data-fk="trigger"]');
  await page.click('#trigger-submit');
  await page.waitForFunction(() => location.hash.startsWith('#/runs/'));
  const runId = (await page.evaluate(() => location.hash)).split('/')[2].split('?')[0];
  const run = await waitRun(runId);
  assert.equal(run.status, 'success');
  const serverDone = Date.now();
  await page.waitForSelector('h1 .badge.st-success', { timeout: 15000 });
  const behind = Date.now() - serverDone;
  const lag = Math.round(await page.evaluate(() => { clearInterval(window.__lagTimer); return window.__maxLag; }));
  t.diagnostic(`200 个任务：服务端耗时 ${run.duration_ms} ms，界面落后 ${behind} ms，主线程最长卡顿 ${lag} ms`);
  assert.ok(behind < 3000, `界面比服务端晚了 ${behind} ms 才显示完成`);
  assert.ok(lag < 1500, `主线程最长卡顿 ${lag} ms`);
  assert.equal(await page.locator('svg.dag g.node.st-success').count(), 200);
});

test('安全提示与“沿用上一个有效版本”', async (t) => {
  if (await unavailable(t)) return;
  writeWorkflow('risky.json', { id: 'risky', params: [{ name: 'p', default: 'x' }], tasks: [{ id: 'a', command: 'echo {{params.p}}' }] });
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('a[data-fk="wf:risky"]', { timeout: 10000 });
  // 逐字输入筛选条件：每敲一个字符都会重绘列表，焦点和光标不能丢
  await page.focus('input[data-fk="wf-q"]');
  await page.keyboard.type('riky', { delay: 30 });
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('s');
  assert.equal(await page.locator('input[data-fk="wf-q"]').inputValue(), 'risky');
  await page.waitForFunction(() => document.querySelectorAll('#main tbody tr').length === 1);
  await page.fill('input[data-fk="wf-q"]', '');
  await page.goto(base + '/#/workflows/risky');
  await page.waitForSelector('details.warnings');
  await page.click('details.warnings summary');
  assert.match(await page.locator('details.warnings').innerText(), /\$FF_PARAM_P/);
  // 把文件改坏：工作流仍然可用，列表页说明正在沿用旧版本
  await new Promise((r) => setTimeout(r, 20));
  writeWorkflow('risky.json', '{"id":"risky","tasks":[{"id":"a","command":');
  await page.goto(base + '/#/workflows');
  await page.waitForFunction(() => document.querySelector('#main').innerText.includes('仍在使用上一个有效的版本'), null, { timeout: 10000 });
  assert.equal(await page.locator('a[data-fk="wf:risky"]').count(), 1);
  const res = await api('POST', '/api/workflows/risky/trigger', {});
  assert.equal(res.status, 201);
  fs.rmSync(path.join(wfDir, 'risky.json'));
  await page.waitForFunction(() => !document.querySelector('a[data-fk="wf:risky"]'), null, { timeout: 10000 });
});

test('服务不可达：显示横幅，恢复后自动重连并更新', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/workflows');
  await page.waitForSelector('#main table');
  await page.waitForFunction(() => document.querySelector('#live').classList.contains('on'));
  await stopServer('SIGTERM');
  await page.waitForFunction(() => document.querySelector('#live').classList.contains('off'), null, { timeout: 15000 });
  await page.waitForSelector('#offline:not(.hidden)', { timeout: 15000 });
  assert.match(await page.locator('#offline').innerText(), /无法连接 FlowForge 服务/);
  assert.ok((await mainText()).includes('演示流水线'), '断线期间保留已加载的内容');
  // 断线期间的操作给出提示而不是静默失败
  await page.click('button[data-fk="trig:long"]');
  await page.waitForSelector('#trigger-dialog[open]');
  await page.click('#trigger-submit');
  await page.waitForFunction(() => document.querySelector('#trigger-error').textContent !== '');
  assert.equal(await page.locator('#trigger-error').innerText(), '无法连接服务器');
  await page.click('#trigger-cancel');
  // 断线期间新增一个工作流，然后恢复服务
  writeWorkflow('added-while-down.json', { id: 'added-while-down', name: '停机期间新增', tasks: [{ id: 'a', command: 'true' }] });
  server = startServer();
  await waitHealthy();
  await page.waitForFunction(() => document.querySelector('#live').classList.contains('on'), null, { timeout: 20000 });
  await page.waitForSelector('#offline.hidden', { state: 'attached', timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#main').innerText.includes('停机期间新增'), null, { timeout: 20000 });
  // 重启后历史仍在，被中断的状态正确
  await page.goto(base + '/#/runs?workflow=demo');
  await page.waitForSelector('#main tbody tr');
  assert.ok(await page.locator('#main tbody tr').count() >= 2);
});

test('退出登录与令牌失效', async (t) => {
  if (await unavailable(t)) return;
  await page.goto(base + '/#/runs');
  await page.waitForSelector('#main table');
  await page.click('#logout');
  await page.waitForSelector('#login:not(.hidden)');
  assert.equal(await page.locator('#app').isVisible(), false);
  assert.equal(await page.locator('#main').innerText(), '', '退出后页面上不应残留数据');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ff_token')), null);
  // “记住令牌”：新标签页无需重新登录
  await page.fill('#login-token', token);
  await page.check('#login-remember');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden) #main table');
  const other = await context.newPage();
  await other.goto(base + '/');
  await other.waitForSelector('#app:not(.hidden) .stat');
  await other.close();
  // 服务端换了令牌（保存的令牌失效）：回到登录页并说明原因
  await page.evaluate(() => { sessionStorage.setItem('ff_token', 'stale-token-value'); localStorage.setItem('ff_token', 'stale-token-value'); });
  await page.reload();
  await page.waitForSelector('#login:not(.hidden)');
  assert.equal(await page.evaluate(() => localStorage.getItem('ff_token')), null, '失效的令牌应被清除');
  await page.fill('#login-token', token);
  await page.uncheck('#login-remember');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden) #main table');
  assert.deepEqual(consoleErrors.filter((e) => /Content Security Policy|PAGEERROR/i.test(e)), []);
});
