// 浏览器端到端测试：编译二进制，在临时目录和系统分配的端口上启动真正的服务端，
// 用 Chromium 走一遍管理界面。Playwright 不是项目依赖：无法加载或启动不了浏览器时全部用例自动跳过。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const PASSWORD = 'e2e-secret-password-123';
const XSS = '<img src=x onerror=window.__xss=1>';

let playwright = null;
try { playwright = require('playwright'); } catch (e) { playwright = null; }

let browser = null;
let server = null;
let skipReason = playwright ? null : 'playwright 不可用';

function startServer() {
  const build = spawnSync('cargo', ['build', '--release', '--quiet'], { cwd: ROOT, stdio: 'inherit' });
  assert.equal(build.status, 0, 'cargo build 失败');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stratadb-e2e-'));
  const child = spawn(path.join(ROOT, 'target', 'release', 'stratadb'), [
    'server', '--lang', 'en', '--port', '0', '--admin-port', '0', '--dir', path.join(tmp, 'data'),
    '--backup-dir', path.join(tmp, 'backups'), '--slowlog-threshold-ms', '0', '--sync', 'never'
  ], { env: Object.assign({}, process.env, { STRATADB_REQUIREPASS: PASSWORD, STRATADB_LANG: '' }), stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', (d) => { log += d.toString(); });
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const resp = /listening on (\S+)/.exec(log);
      const admin = /http:\/\/([^/\s]+)\//.exec(log);
      if (resp && admin && log.includes('Ready to accept connections')) {
        clearInterval(timer);
        resolve({ child, tmp, resp: resp[1], admin: 'http://' + admin[1], getLog: () => log });
      } else if (child.exitCode !== null || Date.now() - started > 30000) {
        clearInterval(timer);
        reject(new Error('服务端没有启动：\n' + log));
      }
    }, 20);
  });
}

// 极简 RESP 客户端：发一批命令，等所有应答（按行数粗略判断即可，这里只用来灌数据）。
function resp(addr, commands) {
  const [host, port] = addr.split(':');
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), host);
    let out = Buffer.alloc(0);
    const all = [['AUTH', PASSWORD]].concat(commands);
    let payload = '';
    for (const cmd of all) {
      payload += '*' + cmd.length + '\r\n';
      for (const a of cmd) {
        const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
        payload += '$' + b.length + '\r\n' + b.toString('latin1') + '\r\n';
      }
    }
    sock.on('connect', () => { sock.write(Buffer.from(payload, 'latin1')); sock.write('*1\r\n$4\r\nPING\r\n'); });
    sock.on('data', (d) => {
      out = Buffer.concat([out, d]);
      if (out.toString('latin1').endsWith('+PONG\r\n')) { sock.end(); resolve(out.toString('latin1')); }
    });
    sock.on('error', reject);
    setTimeout(() => reject(new Error('RESP 超时')), 20000).unref();
  });
}

test.before(async () => {
  if (skipReason) return;
  try {
    browser = await playwright.chromium.launch();
  } catch (e) {
    skipReason = '无法启动 Chromium：' + String(e.message).split('\n')[0];
    return;
  }
  server = await startServer();
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) {
    server.child.kill('SIGTERM');
    await new Promise((r) => { server.child.on('exit', r); setTimeout(r, 5000).unref(); });
    fs.rmSync(server.tmp, { recursive: true, force: true });
  }
});

// 每个用例一个全新的浏览器上下文；收集页面错误与 CSP 违规。
async function open(t, options) {
  if (skipReason) { t.skip(skipReason); return null; }
  const ctx = await browser.newContext(Object.assign({ locale: 'en-US', viewport: { width: 1280, height: 900 } }, options || {}));
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    const text = m.text();
    if (m.type() === 'error' && !/Failed to load resource/.test(text)) problems.push('console: ' + text);
    if (/Content Security Policy|Refused to/i.test(text)) problems.push('csp: ' + text);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations = (window.__cspViolations || []).concat([e.violatedDirective + ' ' + e.blockedURI]);
    });
  });
  t.after(async () => { await ctx.close(); });
  await page.goto(server.admin + '/');
  return { ctx, page, problems };
}

async function signIn(page) {
  await page.fill('#login-token', PASSWORD);
  await page.click('#login-submit');
  await page.waitForSelector('#app:not([hidden])');
}

async function assertClean(page, problems) {
  assert.equal(await page.evaluate(() => window.__xss), undefined, 'XSS 载荷被执行了');
  assert.deepEqual(await page.evaluate(() => window.__cspViolations || []), [], '出现了 CSP 违规');
  assert.deepEqual(problems, [], '页面出现了错误');
}

test('登录：错误的令牌被拒绝，正确的令牌进入；令牌不进 URL，退出后清除', async (t) => {
  const o = await open(t); if (!o) return;
  const { page, problems } = o;
  await page.waitForSelector('#login:not([hidden])');
  assert.equal(await page.isVisible('#app'), false);
  await page.fill('#login-token', 'definitely-wrong');
  await page.click('#login-submit');
  await page.waitForSelector('#login-error:not([hidden])');
  assert.equal(await page.textContent('#login-error'), 'The token is not correct.');
  assert.equal(await page.isVisible('#app'), false);
  const urls = [];
  page.on('request', (r) => urls.push(r.url()));
  await signIn(page);
  await page.waitForSelector('#tiles .tile');
  assert.equal(await page.textContent('#status-pill'), 'Healthy');
  assert.ok(urls.length > 0);
  for (const u of urls) assert.ok(!u.includes(PASSWORD) && !u.includes(encodeURIComponent(PASSWORD)), '令牌出现在了 URL 里：' + u);
  assert.ok(!page.url().includes(PASSWORD));
  // 没勾“记住”：只在 sessionStorage 里，刷新后仍然登录
  assert.equal(await page.evaluate(() => localStorage.getItem('stratadb.token')), null);
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  // 退出：回到登录页，存储被清空，接口不再可用
  await page.click('#logout');
  await page.waitForSelector('#login:not([hidden])');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('stratadb.token')), null);
  assert.equal(await page.evaluate(() => fetch('/api/overview').then((r) => r.status)), 401);
  // 勾选“记住”：新标签页直接进入
  await page.fill('#login-token', PASSWORD);
  await page.check('#login-remember');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not([hidden])');
  const page2 = await o.ctx.newPage();
  await page2.goto(server.admin + '/');
  await page2.waitForSelector('#app:not([hidden])');
  await page2.close();
  await assertClean(page, problems.filter((p) => !/401/.test(p)));
});

test('语言：默认取浏览器语言，可在中文 / 日本語 / English 间切换并记住选择', async (t) => {
  // 浏览器语言是日语 → 默认日语
  const ja = await open(t, { locale: 'ja-JP' }); if (!ja) return;
  await ja.page.waitForSelector('#login:not([hidden])');
  assert.equal(await ja.page.textContent('#login-submit'), 'ログイン');
  assert.equal(await ja.page.getAttribute('html', 'lang'), 'ja');
  // 中文浏览器 → 中文；不支持的语言 → 英文
  const zh = await open(t, { locale: 'zh-CN' });
  assert.equal(await zh.page.textContent('#login-submit'), '登录');
  const fr = await open(t, { locale: 'fr-FR' });
  assert.equal(await fr.page.textContent('#login-submit'), 'Sign in');

  const { page, problems } = ja;
  // 登录页上切换
  await page.selectOption('#lang-login', 'zh');
  assert.equal(await page.textContent('#login-submit'), '登录');
  assert.equal(await page.textContent('[data-i18n="login.token"]'), '访问令牌');
  // 错误提示也是所选语言（包括服务端返回的）
  await page.fill('#login-token', 'x');
  await page.click('#login-submit');
  await page.waitForSelector('#login-error:not([hidden])');
  assert.equal(await page.textContent('#login-error'), '令牌不正确。');
  await signIn(page);
  await page.waitForSelector('#tiles .tile');
  const expectTabs = async (labels) => {
    assert.deepEqual(await page.$$eval('.tab', (els) => els.map((e) => e.textContent)), labels);
  };
  await expectTabs(['仪表盘', '键浏览器', '控制台', '慢查询', '备份与维护']);
  assert.equal(await page.textContent('#status-pill'), '运行正常');
  assert.ok((await page.textContent('#tiles')).includes('每秒命令数'));
  await page.selectOption('#lang-app', 'ja');
  await expectTabs(['ダッシュボード', 'キーブラウザー', 'コンソール', 'スロークエリ', 'バックアップと保守']);
  assert.equal(await page.textContent('#status-pill'), '正常稼働中');
  assert.ok((await page.textContent('#tiles')).includes('コマンド数／秒'));
  assert.ok((await page.textContent('#levels')).includes('レベル'));
  await page.selectOption('#lang-app', 'en');
  await expectTabs(['Dashboard', 'Keys', 'Console', 'Slow log', 'Backups']);
  assert.ok((await page.textContent('#tiles')).includes('Commands / s'));
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  // 服务端的错误文案跟随界面语言
  await page.selectOption('#lang-app', 'ja');
  const msg = await page.evaluate((pw) => fetch('/api/key?k=bm9wZQ', { headers: { Authorization: 'Bearer ' + pw, 'Accept-Language': document.documentElement.lang } }).then((r) => r.json()), PASSWORD);
  assert.equal(msg.code, 'key_not_found');
  assert.ok(/キーが存在しません/.test(msg.error), msg.error);
  // 选择被记住：刷新后仍是日语（尽管这次没有重新选择）
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  assert.equal(await page.getAttribute('html', 'lang'), 'ja');
  assert.equal(await page.inputValue('#lang-app'), 'ja');
  await expectTabs(['ダッシュボード', 'キーブラウザー', 'コンソール', 'スロークエリ', 'バックアップと保守']);
  // 每个页面都没有残留的未翻译键名
  for (const tab of ['dashboard', 'keys', 'console', 'slowlog', 'backups']) {
    await page.click('.tab[data-tab="' + tab + '"]');
    await page.waitForSelector('#tab-' + tab + ':not([hidden])');
    const text = await page.textContent('#tab-' + tab);
    assert.ok(!/\b(dash|keys|console|slowlog|backup|maint|common|tile|status|login|nav)\.[a-z_0-9]+\b/.test(text), tab + ' 页有未翻译的键：' + text.slice(0, 300));
  }
  await assertClean(page, problems.filter((p) => !/401/.test(p)));
});

test('仪表盘：负载下指标实时更新，图表可悬停，层与客户端有内容', async (t) => {
  const o = await open(t); if (!o) return;
  const { page, problems } = o;
  await signIn(page);
  await page.waitForSelector('#tiles .tile');
  const tileValue = async (label) => page.evaluate((l) => {
    const tiles = Array.from(document.querySelectorAll('.tile'));
    const hit = tiles.find((x) => x.querySelector('.tile-label').textContent === l);
    return hit ? hit.querySelector('.tile-value').textContent : null;
  }, label);
  const totalBefore = await page.evaluate((pw) => fetch('/api/overview', { headers: { Authorization: 'Bearer ' + pw } }).then((r) => r.json()).then((j) => j.ops.total), PASSWORD);
  // 制造负载：压测工具跑几秒
  const bench = spawn(path.join(ROOT, 'target', 'release', 'stratadb'), ['bench', '-p', server.resp.split(':')[1], '-a', PASSWORD, '-n', '400000', '-c', '16', '-t', 'set,get,mixed', '-r', '20000'], { stdio: 'ignore' });
  t.after(() => bench.kill());
  await page.waitForFunction(() => {
    const tiles = Array.from(document.querySelectorAll('.tile'));
    const ops = tiles.find((x) => x.querySelector('.tile-label').textContent === 'Commands / s');
    return ops && Number(ops.querySelector('.tile-value').textContent.replace(/[^0-9]/g, '')) > 500;
  }, null, { timeout: 20000 });
  assert.notEqual(await tileValue('Latency p99'), '–');
  assert.ok(Number((await tileValue('Connected clients')).replace(/[^0-9]/g, '')) >= 1);
  // 折线图有内容，悬停出现提示
  await page.waitForFunction(() => document.querySelectorAll('#chart-ops path.line').length === 1 && document.querySelector('#chart-ops path.line').getAttribute('d').split('L').length > 3, null, { timeout: 20000 });
  const box = await page.locator('#chart-ops svg').boundingBox();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await page.waitForSelector('#chart-tip:not([hidden])');
  assert.match(await page.textContent('#chart-tip'), /\d\d:\d\d:\d\d\s+[\d,]+/);
  await page.mouse.move(5, 5);
  // 等压测结束后：计数增长、层里出现文件、命令表有 SET / GET
  await new Promise((r) => bench.on('exit', r));
  await page.waitForFunction((before) => {
    const cells = Array.from(document.querySelectorAll('#commands td.mono')).map((c) => c.textContent);
    return cells.includes('SET') && cells.includes('GET');
  }, totalBefore, { timeout: 10000 });
  const after = await page.evaluate((pw) => fetch('/api/overview', { headers: { Authorization: 'Bearer ' + pw } }).then((r) => r.json()), PASSWORD);
  assert.ok(after.ops.total > totalBefore + 300000, '命令计数没有增长');
  assert.equal(await page.locator('#levels tbody tr').count(), 7);
  assert.equal(await page.locator('#latency tbody tr').count(), 2);
  assert.ok((await page.textContent('#compaction')).length > 20);
  await page.waitForFunction(() => document.querySelector('#clients-count').textContent.includes('0') || document.querySelectorAll('#clients tbody tr').length >= 1);
  await assertClean(page, problems);
});

test('键浏览器：前缀查找、分页、新建、查看、修改、TTL、删除；XSS 载荷与二进制内容安全显示', async (t) => {
  const o = await open(t); if (!o) return;
  const { page, problems } = o;
  const seed = [];
  for (let i = 0; i < 130; i++) seed.push(['SET', 'page:' + String(i).padStart(3, '0'), 'value ' + i]);
  seed.push(['SET', XSS, XSS + '<script>window.__xss=2</script>']);
  seed.push(['SET', Buffer.from([0x00, 0xff, 0xfe, 0x41]), Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])]);
  seed.push(['SET', 'with-ttl', 'soon', 'EX', '3600']);
  await resp(server.resp, seed);
  await signIn(page);
  await page.click('.tab[data-tab="keys"]');
  await page.waitForSelector('#keys-table tbody tr');
  // 第一页 50 个；二进制键显示为转义并带标记
  assert.equal(await page.locator('#keys-table tbody tr').count(), 50);
  const firstRow = await page.textContent('#keys-table tbody tr:first-child');
  assert.ok(firstRow.includes('\\x00\\xff\\xfeA') && firstRow.includes('binary'), firstRow);
  // 前缀查找 + 翻页
  await page.fill('#keys-prefix', 'page:');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('#keys-table tbody tr td').textContent.startsWith('page:000'));
  assert.equal(await page.isDisabled('#keys-first'), true);
  await page.click('#keys-next');
  await page.waitForFunction(() => document.querySelector('#keys-table tbody tr td').textContent.startsWith('page:050'));
  await page.click('#keys-next');
  await page.waitForFunction(() => document.querySelector('#keys-table tbody tr td').textContent.startsWith('page:100'));
  assert.equal(await page.locator('#keys-table tbody tr').count(), 30);
  assert.equal(await page.isDisabled('#keys-next'), true);
  await page.click('#keys-first');
  await page.waitForFunction(() => document.querySelector('#keys-table tbody tr td').textContent.startsWith('page:000'));
  // 没有匹配
  await page.fill('#keys-prefix', 'zzz-no-such');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForSelector('#keys-empty:not([hidden])');

  // XSS 载荷：键和值都按纯文本显示，不会变成元素
  await page.fill('#keys-prefix', '<img');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForFunction((x) => document.querySelector('#keys-table tbody tr td') && document.querySelector('#keys-table tbody tr td').textContent.includes(x), XSS);
  assert.equal(await page.locator('#keys-table img').count(), 0);
  await page.click('#keys-table tbody tr:first-child button.linkish');
  await page.waitForSelector('#key-editor:not([hidden])');
  assert.equal(await page.inputValue('#editor-key'), XSS);
  assert.equal(await page.inputValue('#editor-value'), XSS + '<script>window.__xss=2</script>');
  assert.equal(await page.locator('#app img, #app script').count(), 0);
  // 修改并保存，带 TTL
  await page.fill('#editor-value', XSS + ' edited "quotes" & <b>tags</b>');
  await page.fill('#editor-ttl', '120');
  await page.click('#editor-save');
  await page.waitForSelector('#editor-ok:not([hidden])');
  assert.equal(await page.textContent('#editor-ok'), 'Saved.');
  assert.match(await page.textContent('#editor-meta'), /expires in 1(19|20) s/);
  const out = await resp(server.resp, [['GET', XSS], ['TTL', XSS]]);
  assert.ok(out.includes(XSS + ' edited "quotes" & <b>tags</b>'));
  assert.match(out, /:1(19|20|18)\r\n/);
  // 非法的 TTL 与十六进制
  await page.fill('#editor-ttl', '-5');
  await page.click('#editor-save');
  await page.waitForSelector('#editor-error:not([hidden])');
  assert.match(await page.textContent('#editor-error'), /positive whole number/);
  await page.fill('#editor-ttl', '');
  await page.selectOption('#editor-mode', 'hex');
  assert.match(await page.inputValue('#editor-value'), /^3c 69 6d 67/);
  await page.fill('#editor-value', 'zz not hex');
  await page.click('#editor-save');
  await page.waitForFunction(() => /Invalid hex/.test(document.querySelector('#editor-error').textContent));
  await page.click('#editor-close');

  // 二进制键与值：十六进制显示，可以按字节修改
  await page.fill('#keys-prefix', '');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('#keys-table tbody tr td').textContent.includes('\\x00\\xff'));
  await page.click('#keys-table tbody tr:first-child button.linkish');
  await page.waitForSelector('#key-editor:not([hidden])');
  assert.equal(await page.inputValue('#editor-mode'), 'hex');
  assert.equal(await page.inputValue('#editor-value'), 'de ad be ef 00 01');
  assert.match(await page.textContent('#editor-note'), /not valid UTF-8/);
  assert.match(await page.textContent('#editor-note'), /unprintable bytes/);
  await page.fill('#editor-value', 'ca fe 00 ff\n80');
  await page.click('#editor-save');
  await page.waitForSelector('#editor-ok:not([hidden])');
  const raw = await resp(server.resp, [['GET', Buffer.from([0x00, 0xff, 0xfe, 0x41])]]);
  assert.ok(Buffer.from(raw, 'latin1').includes(Buffer.from([0x24, 0x35, 0x0d, 0x0a, 0xca, 0xfe, 0x00, 0xff, 0x80])), '二进制值没有按字节原样保存');
  // 切回文本模式时提示不是 UTF-8，而不是悄悄改坏内容
  await page.selectOption('#editor-mode', 'text');
  assert.equal(await page.inputValue('#editor-mode'), 'hex');
  assert.match(await page.textContent('#editor-error'), /not valid UTF-8/);
  await page.click('#editor-close');

  // 新建（含多字节字符），重名被拒绝
  await page.click('#keys-new');
  await page.fill('#editor-key', '新しいキー 🔑');
  await page.fill('#editor-value', '値 / 值 / value\nline 2');
  await page.click('#editor-save');
  await page.waitForFunction(() => document.querySelector('#editor-ok').textContent === 'Created.');
  assert.ok((await resp(server.resp, [['GET', '新しいキー 🔑']])).includes(Buffer.from('値 / 值 / value\nline 2').toString('latin1')));
  await page.click('#keys-new');
  await page.fill('#editor-key', '新しいキー 🔑');
  await page.click('#editor-save');
  await page.waitForFunction(() => /already exists/.test(document.querySelector('#editor-error').textContent));
  await page.fill('#editor-key', '');
  await page.click('#editor-save');
  await page.waitForFunction(() => /Enter a key name/.test(document.querySelector('#editor-error').textContent));
  await page.click('#editor-close');

  // 带 TTL 的键在列表里显示剩余时间
  await page.fill('#keys-prefix', 'with-ttl');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForFunction(() => /3,[56]\d\d s/.test(document.querySelector('#keys-table tbody').textContent));
  // 删除：先取消，再确认
  await page.click('#keys-table tbody tr:first-child button.linkish');
  await page.waitForSelector('#key-editor:not([hidden])');
  await page.click('#editor-delete');
  await page.waitForSelector('#confirm[open]');
  assert.match(await page.textContent('#confirm-text'), /Delete key with-ttl\?/);
  await page.click('#confirm-no');
  assert.ok((await resp(server.resp, [['EXISTS', 'with-ttl']])).includes(':1\r\n'));
  await page.click('#editor-delete');
  await page.click('#confirm-yes');
  await page.waitForSelector('#keys-ok:not([hidden])');
  assert.equal(await page.textContent('#keys-ok'), 'Deleted.');
  await page.waitForSelector('#keys-empty:not([hidden])');
  assert.ok((await resp(server.resp, [['EXISTS', 'with-ttl']])).includes(':0\r\n'));
  // 键在别处被删掉后再点开：给出提示而不是报错
  await page.fill('#keys-prefix', 'page:00');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#keys-table tbody tr').length === 10);
  await resp(server.resp, [['DEL', 'page:000']]);
  await page.click('#keys-table tbody tr:first-child button.linkish');
  await page.waitForSelector('#keys-error:not([hidden])');
  assert.match(await page.textContent('#keys-error'), /does not exist/);
  await assertClean(page, problems.filter((p) => !/404|409/.test(p)));
});

test('控制台：执行命令、显示错误、历史、危险命令需要确认', async (t) => {
  const o = await open(t); if (!o) return;
  const { page, problems } = o;
  await signIn(page);
  await page.click('.tab[data-tab="console"]');
  const run = async (cmd) => {
    const before = await page.locator('#console-out .out').count();
    await page.fill('#console-input', cmd);
    await page.press('#console-input', 'Enter');
    await page.waitForFunction((n) => document.querySelectorAll('#console-out .out').length > n, before);
    return page.locator('#console-out .out').last().textContent();
  };
  assert.equal(await run('SET console:key "hello world"'), 'OK');
  assert.equal(await run('get console:key'), '"hello world"');
  assert.equal(await run('INCRBY console:n 41'), '(integer) 41');
  assert.equal(await run('MGET console:key nope'), '1) "hello world"\n2) (nil)');
  assert.match(await run('NOSUCH a b'), /^\(error\) ERR unknown command 'NOSUCH'/);
  assert.equal(await page.locator('#console-out .out.err').count(), 1);
  assert.match(await run('MULTI'), /not available in the web console/);
  assert.match(await run('SET a "unbalanced'), /Unbalanced quotes/);
  // 输出里的标记不会被当成 HTML
  assert.equal(await run('SET xss:c "' + XSS.replace(/"/g, '\\"') + '"'), 'OK');
  assert.equal(await run('GET xss:c'), '"' + XSS + '"');
  assert.equal(await page.locator('#console-out img').count(), 0);
  // 历史：上箭头取回上一条
  await page.press('#console-input', 'ArrowUp');
  assert.equal(await page.inputValue('#console-input'), 'GET xss:c');
  await page.press('#console-input', 'ArrowUp');
  assert.match(await page.inputValue('#console-input'), /^SET xss:c/);
  await page.press('#console-input', 'ArrowDown');
  await page.press('#console-input', 'ArrowDown');
  assert.equal(await page.inputValue('#console-input'), '');
  // FLUSHDB 需要确认：取消则不执行
  await page.fill('#console-input', 'flushdb');
  await page.press('#console-input', 'Enter');
  await page.waitForSelector('#confirm[open]');
  assert.match(await page.textContent('#confirm-text'), /FLUSHDB deletes everything/);
  await page.click('#confirm-no');
  assert.equal(await run('EXISTS console:key'), '(integer) 1');
  await page.click('#console-clear');
  assert.equal(await page.locator('#console-out .out').count(), 0);
  // 慢查询页（阈值 0：刚才的命令都在）
  await page.click('.tab[data-tab="slowlog"]');
  await page.waitForSelector('#slowlog-table tbody tr');
  const slow = await page.textContent('#slowlog-table');
  assert.ok(slow.includes('EXISTS console:key'));
  assert.ok(!slow.includes(PASSWORD), '慢查询里不能出现口令');
  assert.equal(await page.locator('#slowlog-table img').count(), 0);
  await page.click('#slowlog-reset');
  await page.waitForSelector('#confirm[open]');
  await page.click('#confirm-yes');
  await page.waitForFunction(() => document.querySelectorAll('#slowlog-table tbody tr').length <= 2);
  await assertClean(page, problems.filter((p) => !/400/.test(p)));
});

test('备份与维护：触发在线备份、重名与非法名称、合并、校验', async (t) => {
  const o = await open(t); if (!o) return;
  const { page, problems } = o;
  await resp(server.resp, [['SET', 'backup:probe', 'present']]);
  await signIn(page);
  await page.click('.tab[data-tab="backups"]');
  await page.waitForSelector('#tab-backups:not([hidden])');
  await page.fill('#backup-name', 'e2e-backup');
  await page.click('#backup-create');
  await page.waitForFunction(() => /Backup e2e-backup complete/.test(document.querySelector('#backup-ok').textContent), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#backup-table') && document.querySelector('#backup-table').textContent.includes('e2e-backup'));
  assert.ok(fs.existsSync(path.join(server.tmp, 'backups', 'e2e-backup', 'CURRENT')));
  // 备份可以用命令行校验
  const verify = spawnSync(path.join(ROOT, 'target', 'release', 'stratadb'), ['--lang', 'en', 'verify', '--dir', path.join(server.tmp, 'backups', 'e2e-backup')], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  assert.match(verify.stdout, /All good/);
  // 重名
  await page.fill('#backup-name', 'e2e-backup');
  await page.click('#backup-create');
  await page.waitForFunction(() => /already exists/.test(document.querySelector('#backup-error').textContent));
  // 非法名称（路径穿越）
  await page.fill('#backup-name', '../../escape');
  await page.click('#backup-create');
  await page.waitForFunction(() => /may only contain/.test(document.querySelector('#backup-error').textContent));
  assert.ok(!fs.existsSync(path.join(server.tmp, 'escape')) && !fs.existsSync(path.join(server.tmp, '..', 'escape')));
  // 不填名字：自动命名
  await page.fill('#backup-name', '');
  await page.click('#backup-create');
  await page.waitForFunction(() => /Backup backup-\d{8}-\d{6} complete/.test(document.querySelector('#backup-ok').textContent), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('#backup-table tbody tr').length === 2);
  // 维护操作
  await page.click('#maint-flush');
  await page.waitForFunction(() => /Flush finished/.test(document.querySelector('#maint-result').textContent));
  await page.click('#maint-compact');
  await page.waitForFunction(() => /Compaction finished/.test(document.querySelector('#maint-result').textContent), null, { timeout: 30000 });
  await page.click('#maint-verify');
  await page.waitForFunction(() => /Verification passed/.test(document.querySelector('#maint-result').textContent), null, { timeout: 30000 });
  await assertClean(page, problems.filter((p) => !/400|409/.test(p)));
});

test('375px 宽度：各页面可用且没有横向溢出', async (t) => {
  const o = await open(t, { viewport: { width: 375, height: 700 }, locale: 'ja-JP' }); if (!o) return;
  const { page, problems } = o;
  const noOverflow = async (where) => {
    const w = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
    assert.ok(w <= 376, where + ' 出现横向溢出：' + w + 'px');
  };
  await page.waitForSelector('#login:not([hidden])');
  await noOverflow('登录页');
  await signIn(page);
  await page.waitForSelector('#tiles .tile');
  for (const lang of ['ja', 'zh', 'en']) {
    await page.selectOption('#lang-app', lang);
    for (const tab of ['dashboard', 'keys', 'console', 'slowlog', 'backups']) {
      await page.click('.tab[data-tab="' + tab + '"]');
      await page.waitForSelector('#tab-' + tab + ':not([hidden])');
      await page.waitForTimeout(150);
      await noOverflow(lang + ' / ' + tab);
    }
  }
  // 小屏上也能完成一次查看与编辑
  await page.click('.tab[data-tab="keys"]');
  await page.fill('#keys-prefix', 'console:key');
  await page.click('#keys-form button[type="submit"]');
  await page.waitForSelector('#keys-table tbody tr button.linkish');
  await page.click('#keys-table tbody tr:first-child button.linkish');
  await page.waitForSelector('#key-editor:not([hidden])');
  await noOverflow('编辑器');
  const save = await page.locator('#editor-save').boundingBox();
  assert.ok(save && save.x >= 0 && save.x + save.width <= 376, '保存按钮超出了屏幕');
  await page.fill('#editor-value', 'edited on a phone');
  await page.click('#editor-save');
  await page.waitForSelector('#editor-ok:not([hidden])');
  assert.ok((await resp(server.resp, [['GET', 'console:key']])).includes('edited on a phone'));
  await assertClean(page, problems);
});

test('服务端不可达时给出提示，恢复后自动消失；令牌失效时回到登录页', async (t) => {
  const o = await open(t); if (!o) return;
  const { page } = o;
  await signIn(page);
  await page.waitForSelector('#tiles .tile');
  await page.route('**/api/overview', (route) => route.abort());
  await page.waitForSelector('#conn-warning:not([hidden])', { timeout: 15000 });
  assert.match(await page.textContent('#conn-warning'), /Cannot reach the server/);
  await page.unroute('**/api/overview');
  await page.waitForSelector('#conn-warning', { state: 'hidden', timeout: 15000 });
  // 令牌失效（例如服务端换了口令）：下一次请求得到 401，界面回到登录页并清掉保存的令牌
  await page.route('**/api/**', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"x","code":"unauthorized"}' }));
  await page.waitForSelector('#login:not([hidden])', { timeout: 15000 });
  assert.match(await page.textContent('#login-error'), /no longer valid/);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('stratadb.token')), null);
});
