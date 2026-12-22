'use strict';
/* 浏览器端到端测试：用 Playwright 驱动真实的 Chromium，在临时端口和临时数据目录上把主要流程走一遍。
   Playwright 不是项目依赖；本机 require 不到它时，全部用例自动跳过。
   运行：node --test tests/e2e.test.js */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let playwright = null;
try { playwright = require('playwright'); } catch { playwright = null; }
const skip = playwright ? false : 'playwright is not installed';

const ROOT = path.resolve(__dirname, '..');
const PASSWORD = 'correct-horse-battery';
const XSS = ['<img src=x onerror=window.__xss=1>', '<script>window.__xss=1</script>', '"><svg onload=window.__xss=1>', 'javascript:window.__xss=1'];
const state = { proc: null, base: '', tmp: '', browser: null, ctx: null, page: null, problems: [], shareUrl: '', dashId: null, viewerPw: '' };

function watch(page, label) {
  page.on('pageerror', (e) => state.problems.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => {
    const text = m.text();
    if (/Content Security Policy|Refused to/i.test(text)) state.problems.push(`${label} CSP: ${text}`);
    else if (m.type() === 'error' && !/Failed to load resource/.test(text)) state.problems.push(`${label} console: ${text}`);
  });
}
async function newContext(opts) {
  const ctx = await state.browser.newContext(Object.assign({ locale: 'en-US', viewport: { width: 1280, height: 900 }, acceptDownloads: true }, opts || {}));
  await ctx.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  });
  return ctx;
}
async function noXss(page, where) {
  const r = await page.evaluate(() => ({ xss: window.__xss, csp: window.__csp || [] }));
  assert.equal(r.xss, undefined, `XSS payload executed (${where})`);
  assert.deepEqual(r.csp, [], `CSP violations (${where})`);
}
async function go(page, hash, selector) {
  await page.goto(state.base + '/' + hash);
  if (selector) await page.waitForSelector(selector);
}
async function login(page, username, password) {
  await page.goto(state.base + '/');
  await page.waitForSelector('#auth form');
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', password);
  await page.click('#auth button[type=submit]');
  await page.waitForSelector('#shell:not(.hidden)');
}
/** 等探索器的图表区刷新完毕并返回 SVG 的统计信息。 */
async function chartInfo(page) {
  await page.waitForFunction(() => { const c = document.querySelector('.result-card'); return c && !c.classList.contains('is-loading') && (c.querySelector('svg, table, .form-error')); });
  await page.waitForTimeout(450);
  await page.waitForFunction(() => !document.querySelector('.result-card').classList.contains('is-loading'));
  return page.evaluate(() => {
    const card = document.querySelector('.result-card');
    const svg = card.querySelector('.chart-box svg');
    const err = card.querySelector('.form-error');
    if (!svg) return { error: err ? err.textContent : null, rows: card.querySelectorAll('tbody tr').length, heads: Array.from(card.querySelectorAll('thead th')).map((x) => x.textContent) };
    const html = new XMLSerializer().serializeToString(svg);
    return { marks: svg.querySelectorAll('.mark').length, paths: svg.querySelectorAll('path.mark').length, rects: svg.querySelectorAll('rect.mark').length,
      circles: svg.querySelectorAll('circle.mark').length, texts: Array.from(svg.querySelectorAll('text')).map((x) => x.textContent),
      bad: /NaN|Infinity|undefined/.test(html.replace(/<text[^>]*>[^<]*<\/text>/g, '')), width: svg.getBoundingClientRect().width };
  });
}
async function download(page, action) {
  const [dl] = await Promise.all([page.waitForEvent('download'), action()]);
  const file = path.join(state.tmp, 'dl-' + Date.now() + '-' + dl.suggestedFilename().replace(/[^\w.-]/g, '_'));
  await dl.saveAs(file);
  return { file, name: dl.suggestedFilename() };
}

before(async () => {
  if (skip) return;
  state.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insightdesk-e2e-'));
  // 测试用的数据文件
  const payloadCsv = 'id,amount,day,code,' + '"' + XSS[0].replace(/"/g, '""') + '"\n'
    + '1,"1,200.50",2024/1/5,007,"' + XSS[1] + '"\n2,300,2024/1/6,008,"' + XSS[2].replace(/"/g, '""') + '"\n3,45.5,2024/2/1,009,' + XSS[3] + '\n4,,2024/2/2,010,plain\n';
  fs.writeFileSync(path.join(state.tmp, 'orders.csv'), payloadCsv);
  execFileSync('python3', ['-c', `
import sys, datetime
sys.path.insert(0, ${JSON.stringify(ROOT)})
from insightdesk import xlsx
rows = [["product", "units", "sold_on"]] + [["Item %d" % (i % 5), i * 3 + 1, datetime.date(2024, 1 + i % 6, 1 + i % 27)] for i in range(40)]
open(${JSON.stringify(path.join(state.tmp, 'sales.xlsx'))}, "wb").write(xlsx.build_xlsx_bytes({"Sales": rows, "Empty": [["a"], [1]]}))
`]);
  state.proc = spawn('python3', ['-m', 'insightdesk', '--lang', 'en', '--data-dir', path.join(state.tmp, 'data'), 'serve', '--port', '0'],
    { cwd: ROOT, env: Object.assign({}, process.env, { INSIGHTDESK_SCHEDULER: '0', PYTHONDONTWRITEBYTECODE: '1' }) });
  state.base = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('server did not start: ' + buf)), 20000);
    state.proc.stdout.on('data', (d) => {
      buf += d;
      const m = /http:\/\/localhost:(\d+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); }
    });
    state.proc.stderr.on('data', (d) => { buf += d; });
    state.proc.on('exit', (code) => reject(new Error('server exited ' + code + ': ' + buf)));
  });
  state.browser = await playwright.chromium.launch();
  state.ctx = await newContext();
  state.page = await state.ctx.newPage();
  watch(state.page, 'main');
});

after(async () => {
  if (state.browser) await state.browser.close();
  if (state.proc) {
    state.proc.removeAllListeners('exit');
    const done = new Promise((r) => state.proc.on('exit', r));
    state.proc.kill('SIGTERM');
    await done;
  }
  if (state.tmp) fs.rmSync(state.tmp, { recursive: true, force: true });
});

test('first-run setup creates the administrator and signs in', { skip }, async () => {
  const page = state.page;
  await page.goto(state.base + '/');
  await page.waitForSelector('#auth form');
  assert.equal(await page.locator('#auth button[type=submit]').textContent(), 'Create administrator');
  await page.fill('input[name=username]', 'admin');
  await page.fill('input[name=display_name]', 'Ada <b>Admin</b>');
  await page.fill('input[name=password]', 'short');
  await page.click('#auth button[type=submit]');
  await page.waitForFunction(() => document.querySelector('.form-error').textContent.length > 0);
  assert.match(await page.locator('.form-error').textContent(), /at least 10 characters/);
  await page.fill('input[name=password]', PASSWORD);
  await page.click('#auth button[type=submit]');
  await page.waitForSelector('#shell:not(.hidden)');
  assert.match(await page.locator('#user-link').textContent(), /Ada <b>Admin<\/b> · Admin/);       // 显示名称按文字显示
  assert.equal(await page.locator('#user-link b').count(), 0);
  const cookies = await state.ctx.cookies();
  const c = cookies.find((x) => x.name === 'insightdesk_session');
  assert.ok(c && c.httpOnly && c.sameSite === 'Strict');
  assert.equal(await page.evaluate(() => document.cookie), '');                                       // 脚本读不到会话 Cookie
  await page.click('#logout');
  await page.waitForSelector('#auth form');
  await page.fill('input[name=username]', 'admin');
  await page.fill('input[name=password]', 'wrong-password-here');
  await page.click('#auth button[type=submit]');
  await page.waitForFunction(() => document.querySelector('.form-error').textContent.length > 0);
  assert.equal(await page.locator('.form-error').textContent(), 'Incorrect username or password');
  await login(page, 'admin', PASSWORD);
});

test('language switching: labels, number formats and a localized API error', { skip }, async () => {
  const page = state.page;
  await go(page, '#/datasets', '.page-head');
  await page.click('text=Load sample data');
  await page.waitForURL(/dashboards\/\d+/);
  await page.waitForSelector('.tile svg');
  const kpi = async () => { await page.waitForFunction(() => document.querySelectorAll('.tile svg').length >= 8); return page.locator('.dash-grid .tile').nth(1).locator('svg text').nth(1).textContent(); };
  assert.match(await kpi(), /^\d+(\.\d+)?K$/);
  assert.equal(await page.locator('#nav a').first().textContent(), 'Dashboards');
  for (const [lang, nav, logout, pattern, htmlLang] of [['zh', '仪表盘', '退出', /^[\d.]+万$/, 'zh-CN'], ['ja', 'ダッシュボード', 'ログアウト', /^[\d.]+万$/, 'ja-JP'], ['en', 'Dashboards', 'Sign out', /^[\d.]+K$/, 'en-US']]) {
    await page.selectOption('#lang-top', lang);
    await page.waitForFunction((x) => document.querySelector('#nav a').textContent === x, nav);
    assert.equal(await page.locator('#logout').textContent(), logout);
    assert.equal(await page.evaluate(() => document.documentElement.lang), htmlLang);
    assert.match(await kpi(), pattern, lang + ' KPI number format');
  }
  // 表格里的数字跟随语言（英文千分位），日期轴标签跟随语言
  await page.selectOption('#lang-top', 'ja');
  await page.waitForFunction(() => document.querySelector('#nav a').textContent === 'ダッシュボード');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.tile svg text')).some((x) => /^\d+年\d+月$/.test(x.textContent)));
  // 一个本地化的接口错误：SQL 工作台执行写语句
  await go(page, '#/sql', '#sql-editor');
  await page.fill('#sql-editor', 'DELETE FROM sample_orders');
  await page.click('#sql-run');
  await page.waitForSelector('#sql-error');
  assert.equal(await page.locator('#sql-error').textContent(), 'ここでは読み取り専用のクエリ（SELECT／WITH）のみ実行できます');
  await page.selectOption('#lang-top', 'zh');
  await page.waitForFunction(() => document.querySelector('#nav a').textContent === '仪表盘');
  await page.fill('#sql-editor', 'SELECT * FROM users');
  await page.click('#sql-run');
  await page.waitForFunction(() => /SQL 错误/.test((document.querySelector('#sql-error') || {}).textContent || ''));
  // 选择会被记住
  await page.reload();
  await page.waitForSelector('#shell:not(.hidden)');
  assert.equal(await page.locator('#logout').textContent(), '退出');
  assert.equal(await page.evaluate(() => localStorage.getItem('insightdesk.lang')), 'zh');
  await page.selectOption('#lang-top', 'en');
  await page.waitForFunction(() => document.querySelector('#logout').textContent === 'Sign out');
});

test('rapid navigation never mixes two views (regression)', { skip }, async () => {
  const page = state.page;
  // 连续快速切换：前一个视图还在等接口返回时就离开
  for (let round = 0; round < 3; round += 1) {
    await page.evaluate(() => {
      for (const hsh of ['#/sql', '#/datasets', '#/explore', '#/sql', '#/automation', '#/admin/users', '#/import']) location.hash = hsh;
    });
    await page.selectOption('#lang-top', round % 2 ? 'en' : 'ja');
    await page.selectOption('#lang-top', 'en');
    await page.waitForSelector('.dropzone');
    await page.waitForTimeout(400);
    assert.equal(await page.locator('#view > .route').count(), 1);
    assert.equal(await page.locator('#view .page-head h1').count(), 1, 'exactly one page is rendered');
    assert.equal(await page.locator('#view #sql-editor, #view #explore-source, #view #new-schedule, #view #add-user').count(), 0);
  }
});

test('import a CSV with preview and a type override', { skip }, async () => {
  const page = state.page;
  await go(page, '#/import', '.dropzone');
  await page.setInputFiles('#import-file', path.join(state.tmp, 'orders.csv'));
  await page.waitForSelector('table.import-cols');
  const types = await page.locator('table.import-cols tbody select').evaluateAll((els) => els.map((e) => e.value));
  assert.deepEqual(types, ['integer', 'real', 'date', 'text', 'text']);                 // 007 这种编码不会被猜成数字
  assert.equal(await page.locator('table.import-cols tbody tr').nth(4).locator('input[type=text]').inputValue(), XSS[0]);
  await page.locator('table.import-cols tbody tr').nth(3).locator('select').selectOption('integer');   // 把 code 改成整数
  await page.locator('table.import-cols tbody tr').nth(1).locator('input[type=text]').fill('amount_cny');
  await page.fill('.row .field input[type=text]', XSS[0]);                                               // 数据集名称也用攻击载荷
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Import finished');
  assert.match(await page.locator('.card').first().textContent(), /Imported 4 rows/);
  await noXss(page, 'import result');
  await page.click('text=Open dataset');
  await page.waitForSelector('table.data tbody tr');
  assert.equal(await page.locator('h1').textContent(), XSS[0]);
  const heads = await page.locator('table.data thead th').allTextContents();
  assert.deepEqual(heads.map((x) => x.trim()), ['id', 'amount_cny', 'day', 'code', XSS[0]]);
  const first = await page.locator('table.data tbody tr').first().locator('td').allTextContents();
  assert.deepEqual(first, ['1', '1,200.5', '2024-01-05', '7', XSS[1]]);
  assert.equal(await page.locator('table.data img, table.data script, h1 img').count(), 0);
  await noXss(page, 'dataset preview');
  // 画像
  await page.click('.tabs a:nth-child(2)');
  await page.waitForSelector('.col-card');
  assert.equal(await page.locator('.kpi strong').first().textContent(), '4');
  assert.equal(await page.locator('.col-card').count(), 5);
  const amount = await page.locator('.col-card').nth(1).textContent();
  assert.match(amount, /Missing1 \(25%\)/);
  assert.match(amount, /Median300/);
  assert.ok(await page.locator('.col-card').nth(1).locator('.mini-hist svg rect').count() > 1);
  assert.match(await page.locator('.col-card').nth(4).textContent(), /<script>window\.__xss=1<\/script>/);
  await noXss(page, 'profile');
});

test('import an xlsx workbook', { skip }, async () => {
  const page = state.page;
  await go(page, '#/import', '.dropzone');
  await page.setInputFiles('#import-file', path.join(state.tmp, 'sales.xlsx'));
  await page.waitForSelector('table.import-cols');
  const sheetOptions = await page.locator('.card .row select').first().locator('option').allTextContents();
  assert.deepEqual(sheetOptions, ['Sales', 'Empty']);
  assert.deepEqual(await page.locator('table.import-cols tbody select').evaluateAll((els) => els.map((e) => e.value)), ['text', 'integer', 'date']);
  await page.fill('.row .field input[type=text]', 'xlsx sales');
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Import finished');
  assert.match(await page.locator('.card').first().textContent(), /Imported 40 rows/);
  assert.match(await page.locator('.card').first().textContent(), /No problems were found/);
});

test('explorer builds every chart type with valid SVG', { skip }, async () => {
  const page = state.page;
  await go(page, '#/explore', '#explore-source');
  await page.selectOption('#explore-source', { label: 'Sample: E-commerce orders' });
  // 柱状图：一个维度 + 合计
  await page.click('#add-dim');
  await page.locator('.dim-row select').first().selectOption('region');
  await page.locator('.measure-row select').first().selectOption('sum');
  await page.locator('.measure-row select').nth(1).selectOption('amount');
  let info = await chartInfo(page);
  assert.equal(info.paths, 5, 'bar: one mark per region');
  assert.equal(info.bad, false);
  assert.ok(info.texts.includes('East') && info.texts.some((x) => /^\d+(\.\d+)?[KM]$/.test(x)));
  // 悬停提示
  await page.locator('.chart-box svg path.mark').first().hover();
  await page.waitForSelector('#tooltip:not(.hidden)');
  assert.match(await page.locator('#tooltip').textContent(), /Sum of amount: [\d,.]+/);
  // 分组 / 堆叠：再加一个维度
  await page.click('#add-dim');
  await page.locator('.dim-row').nth(1).locator('select').first().selectOption('payment_method');
  info = await chartInfo(page);
  assert.equal(info.paths, 20, 'grouped bars: 5 regions x 4 payment methods');
  await page.check('text=Stacked');
  info = await chartInfo(page);
  assert.equal(info.rects, 20, 'stacked segments');
  await page.check('text=Horizontal');
  info = await chartInfo(page);
  assert.equal(info.rects, 20);
  // 热力图与透视表沿用两个维度
  await page.selectOption('#chart-type', 'heatmap');
  info = await chartInfo(page);
  assert.equal(info.rects, 20, 'heatmap cells');
  assert.equal(info.bad, false);
  await page.selectOption('#chart-type', 'pivot');
  info = await chartInfo(page);
  assert.equal(info.rows, 5);
  assert.equal(info.heads.length, 5);
  // 折线 / 面积：时间轴
  await page.selectOption('#chart-type', 'line');
  await page.locator('.dim-row').nth(1).locator('.icon-btn').click();
  await page.locator('.dim-row select').first().selectOption('order_date');
  await page.locator('.dim-row select').nth(1).selectOption('month');
  info = await chartInfo(page);
  assert.equal(info.circles, 12, 'line: one point per month');
  assert.ok(info.texts.some((x) => /^[A-Z][a-z]{2}( \d{4})?$/.test(x)), 'time axis labels: ' + info.texts.join('|'));
  assert.equal(info.bad, false);
  await page.selectOption('#chart-type', 'area');
  info = await chartInfo(page);
  assert.equal(info.circles, 12);
  assert.ok(await page.locator('.chart-box svg path[opacity]').count() >= 1, 'area fill');
  // 饼图 / 环形图 + Top-N“其他”
  await page.selectOption('#chart-type', 'pie');
  await page.locator('.dim-row select').first().selectOption('product');
  await page.fill('fieldset:has-text("Sorting and display") input[type=number] >> nth=0', '4');
  info = await chartInfo(page);
  assert.equal(info.paths, 5, 'pie: top 4 + Other');
  assert.ok(info.texts.includes('Other'));
  await page.selectOption('#chart-type', 'donut');
  info = await chartInfo(page);
  assert.equal(info.paths, 5);
  // 表格
  await page.selectOption('#chart-type', 'table');
  info = await chartInfo(page);
  assert.equal(info.rows, 5);
  // 散点图
  await page.selectOption('#chart-type', 'scatter');
  await page.selectOption('#sc-x', 'quantity');
  await page.selectOption('#sc-y', 'amount');
  await page.selectOption('#sc-color', 'category');
  info = await chartInfo(page);
  assert.ok(info.circles > 1000 && info.circles <= 3000, 'scatter points: ' + info.circles);
  assert.equal(info.bad, false);
  // 直方图
  await page.selectOption('#chart-type', 'histogram');
  await page.selectOption('#hist-col', 'unit_price');
  info = await chartInfo(page);
  assert.ok(info.rects >= 5 && info.rects <= 40, 'histogram bins: ' + info.rects);
  // 指标卡 + 上一周期对比
  await page.selectOption('#chart-type', 'kpi');
  await page.check('text=Show comparison with the previous period');
  await page.locator('fieldset:has-text("Compare with previous period") select').first().selectOption('order_date');
  info = await chartInfo(page);
  assert.ok(info.texts.some((x) => /^[▲▼■] (Up|Down|No change)/.test(x)), 'kpi delta: ' + info.texts.join('|'));
  assert.ok(info.texts.some((x) => /Previous period \(.+\): /.test(x)));
  // 筛选条件
  await page.click('#add-filter');
  await page.locator('.flt-row select').first().selectOption('region');
  await page.locator('.flt-row input').fill('East');
  const withFilter = await chartInfo(page);
  assert.notDeepEqual(withFilter.texts, info.texts);
  // 保存：图表名称用攻击载荷
  await page.fill('#chart-name', XSS[0]);
  await page.click('#save-chart');
  await page.waitForURL(/explore\?chart=\d+/);
  await noXss(page, 'explorer');
  // SVG / PNG 下载
  await page.selectOption('#chart-type', 'bar');
  await page.click('#add-dim');
  await page.locator('.dim-row select').first().selectOption('category');
  await page.fill('fieldset:has-text("Sorting and display") input[type=number] >> nth=0', '');      // 去掉前面设置的 Top-N
  await page.uncheck('text=Stacked');
  await page.uncheck('text=Horizontal');
  await page.locator('.flt-row .icon-btn').click();
  info = await chartInfo(page);
  assert.equal(info.paths, 6);
  const svgFile = await download(page, () => page.click('.chart-tools button:has-text("SVG")'));
  const svgText = fs.readFileSync(svgFile.file, 'utf8');
  assert.ok(svgText.startsWith('<?xml') && svgText.includes('<svg') && svgText.includes('<title>') && !/NaN|<script/.test(svgText));
  const png = await download(page, () => page.click('.chart-tools button:has-text("PNG")'));
  const head = fs.readFileSync(png.file).subarray(0, 8);
  assert.deepEqual(Array.from(head), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(fs.statSync(png.file).size > 3000);
  const csv = await download(page, () => page.click('.chart-tools button:has-text("CSV")'));
  assert.match(fs.readFileSync(csv.file, 'utf8'), /category,Sum of amount/);
  await page.fill('#chart-name', 'Revenue by category');
  await page.click('#save-chart-new');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('fieldset:last-of-type option')).some((o) => o.textContent === 'Revenue by category'));
});

test('SQL workspace: run, paginate, save, explain, export, chart the result', { skip }, async () => {
  const page = state.page;
  await go(page, '#/sql', '#sql-editor');
  await page.locator('.schema summary').first().click();
  assert.ok(await page.locator('.schema details[open] li').count() > 3);                         // 结构浏览
  await page.fill('#sql-editor', 'SELECT order_id, region, amount FROM sample_orders WHERE amount >= :floor ORDER BY order_id');
  await page.waitForSelector('.sql-params input');
  await page.fill('.sql-params input', '100');
  await page.locator('#sql-editor').press('Control+Enter');
  await page.waitForSelector('.result-card table tbody tr');
  assert.equal(await page.locator('.result-card tbody tr').count(), 200);
  assert.match(await page.locator('.pager span').textContent(), /Rows 1–200/);
  await page.click('#sql-next');
  await page.waitForFunction(() => /Rows 201–400/.test(document.querySelector('.pager span').textContent));
  await page.click('#sql-explain');
  await page.waitForSelector('.result-card h3');
  assert.match(await page.locator('.result-card').textContent(), /SCAN|SEARCH/);
  // 保存（名称用攻击载荷）
  await page.click('#sql-save');
  await page.waitForSelector('.modal');
  await page.fill('.modal input[type=text] >> nth=0', XSS[1]);
  await page.selectOption('.modal fieldset select', 'number');
  await page.click('.modal .btn-primary');
  await page.waitForFunction(() => document.querySelectorAll('.sql-side .side-list li').length >= 1 && !document.querySelector('.modal'));
  assert.equal(await page.locator('.sql-side .side-list').first().locator('li').first().textContent(), XSS[1]);
  assert.ok(await page.locator('.sql-side .side-list').nth(1).locator('li').count() >= 1);        // 历史
  // 导出三种格式
  const csv = await download(page, () => page.click('.form-actions button:has-text("CSV")'));
  const lines = fs.readFileSync(csv.file, 'utf8').replace(/^\ufeff/, '').trim().split(/\r?\n/);
  assert.equal(lines[0], 'order_id,region,amount');
  assert.ok(lines.length > 3000);
  const xl = await download(page, () => page.click('.form-actions button:has-text("XLSX")'));
  assert.deepEqual(Array.from(fs.readFileSync(xl.file).subarray(0, 2)), [0x50, 0x4b]);
  const js = await download(page, () => page.click('.form-actions button:has-text("JSON")'));
  const parsed = JSON.parse(fs.readFileSync(js.file, 'utf8'));
  assert.ok(parsed.length > 3000 && parsed[0].order_id === 'SO100001');
  // 存为视图（计算列）
  await page.fill('#sql-editor', 'SELECT o.region, o.amount, o.amount * 0.1 AS tax, o.order_date FROM sample_orders o');
  await page.click('#sql-view');
  await page.fill('.modal input[type=text]', 'orders with tax');
  await page.click('.modal .btn-primary');
  await page.waitForURL(/datasets\/\d+/);
  await page.waitForSelector('table.data tbody tr');
  assert.deepEqual((await page.locator('table.data thead th').allTextContents()).map((x) => x.trim()), ['region', 'amount', 'tax', 'order_date']);
  // 结果转图表
  await go(page, '#/sql', '#sql-editor');
  await page.fill('#sql-editor', 'SELECT region, count(*) AS orders FROM sample_orders GROUP BY 1');
  await page.click('#sql-chart');
  await page.waitForSelector('#explore-source');
  assert.equal(await page.locator('#explore-source').inputValue(), 'sql');
  await page.selectOption('#chart-type', 'bar');
  await page.locator('.measure-row select').first().selectOption('sum');
  await page.locator('.measure-row select').nth(1).selectOption('orders');
  const info = await chartInfo(page);
  assert.equal(info.paths, 5);
  await noXss(page, 'sql workspace');
});

test('build a dashboard: tiles, text, reorder, resize, filter', { skip }, async () => {
  const page = state.page;
  await go(page, '#/dashboards', '#new-dashboard');
  await page.click('#new-dashboard');
  await page.fill('.modal input[type=text]', XSS[2]);
  await page.click('.modal .btn-primary');
  await page.waitForURL(/dashboards\/\d+\?edit=1/);
  state.dashId = Number(/dashboards\/(\d+)/.exec(page.url())[1]);
  await page.waitForSelector('#add-tile');
  const addChart = async (label) => {
    await page.click('#add-tile');
    await page.waitForSelector('.modal');
    await page.locator('.modal select').nth(1).selectOption({ label });
    await page.click('.modal .btn-primary');
    await page.waitForFunction(() => !document.querySelector('.modal'));
  };
  await addChart('Revenue by category (Bar chart)');
  await addChart(XSS[0] + ' (KPI number)');
  await addChart('Monthly revenue by category (Bar chart)');
  await page.click('#add-tile');
  await page.locator('.modal select').first().selectOption('text');
  await page.fill('.modal textarea', '## Heading\n**bold** and ' + XSS[0] + '\n\n- item ' + XSS[1] + '\n[good](https://example.com/x) [bad](' + XSS[3] + ')');
  await page.click('.modal .btn-primary');
  await page.waitForFunction(() => document.querySelectorAll('#edit-grid .tile').length === 4);
  // 用按钮把文字磁贴移到最前
  for (let i = 0; i < 3; i += 1) await page.locator('#edit-grid .tile').nth(3 - i).locator('.tile-move').click();
  assert.match(await page.locator('#edit-grid .tile').first().textContent(), /Heading/);
  // 拖放排序：把第 4 个拖到第 2 个的位置
  const titles = () => page.locator('#edit-grid .tile h3').allTextContents();
  const beforeOrder = await titles();
  await page.locator('#edit-grid .tile').nth(3).dragTo(page.locator('#edit-grid .tile').nth(1));
  const afterOrder = await titles();
  assert.equal(afterOrder[1], beforeOrder[3], 'drag reorder: ' + afterOrder.join(' | '));
  // 拖动右下角缩放
  const tile = page.locator('#edit-grid .tile').nth(2);
  const sizeBefore = await tile.locator('.size-tag').textContent();
  const box = await tile.locator('.resize-handle').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 330, box.y + 130, { steps: 6 });
  await page.mouse.up();
  const sizeAfter = await tile.locator('.size-tag').textContent();
  assert.notEqual(sizeAfter, sizeBefore, 'resize by dragging');
  assert.match(sizeAfter, /^(9|10|11|12) × 4$/);
  await tile.locator('button[aria-label="Narrower"]').click();
  // 筛选器
  await page.click('#add-dash-filter');
  await page.locator('.filter-defs .filter-row input').nth(0).fill('Region');
  await page.locator('.filter-defs .filter-row input').nth(1).fill('region');
  await page.locator('.filter-defs .filter-row select').nth(1).selectOption({ label: 'Sample: E-commerce orders' });
  await page.click('#dash-save');
  await page.waitForSelector('.dash-grid:not(.editing) .tile');
  await page.waitForFunction(() => document.querySelectorAll('.dash-grid .tile svg').length === 3);
  assert.equal(await page.locator('h1').textContent(), XSS[2]);
  // 文字磁贴：载荷只作为文字出现；安全的链接可点，javascript: 链接不是链接
  const md = page.locator('.tile-text .md');
  assert.equal(await md.locator('h3, h4').first().textContent(), 'Heading');
  assert.equal(await md.locator('strong').textContent(), 'bold');
  assert.equal(await md.locator('img, script, svg').count(), 0);
  assert.deepEqual(await md.locator('a').evaluateAll((els) => els.map((a) => a.getAttribute('href'))), ['https://example.com/x']);
  assert.match(await md.textContent(), /<img src=x onerror=window\.__xss=1>/);
  await noXss(page, 'dashboard view');
  // 应用筛选器：指标卡的数值随之变化
  const kpiTile = page.locator('.dash-grid .tile', { hasText: XSS[0] }).first();
  const value = () => page.locator('.dash-grid .tile-chart svg text').evaluateAll((els) => els.map((e) => e.textContent).join('|'));
  const before = await value();
  await page.waitForFunction(() => document.querySelectorAll('.filter-bar select option').length > 3);
  await page.selectOption('.filter-bar select', 'West');
  await page.waitForFunction((b) => {
    const now = Array.from(document.querySelectorAll('.dash-grid .tile-chart svg text')).map((e) => e.textContent).join('|');
    return now !== b && !document.querySelector('.tile.is-loading');
  }, before);
  assert.ok(await kpiTile.count() >= 1);
  await page.click('.filter-bar button');
  await page.waitForFunction((b) => Array.from(document.querySelectorAll('.dash-grid .tile-chart svg text')).map((e) => e.textContent).join('|') === b, before);
});

test('share link opens read-only in a fresh context and can be revoked', { skip }, async () => {
  const page = state.page;
  await page.click('#dash-share');
  await page.click('#share-create');
  await page.waitForSelector('#share-url');
  state.shareUrl = await page.locator('#share-url').inputValue();
  assert.match(state.shareUrl, /\/s\/[A-Za-z0-9_-]{30,}$/);
  await page.click('.modal-foot button');
  const ctx = await newContext({ locale: 'ja-JP' });
  const anon = await ctx.newPage();
  watch(anon, 'share');
  await anon.goto(state.shareUrl);
  await anon.waitForFunction(() => document.querySelectorAll('.dash-grid .tile svg').length === 3);
  assert.equal(await anon.locator('h1').textContent(), XSS[2]);
  assert.equal(await anon.locator('.topbar .badge').textContent(), '閲覧専用');                 // 按浏览器语言自动选择日文
  assert.equal(await anon.locator('#nav, #dash-edit, #dash-share, #logout').count(), 0);
  assert.equal(await anon.locator('a[href^="#/explore"]').count(), 0);
  assert.deepEqual((await ctx.cookies()).filter((c) => c.name === 'insightdesk_session'), []);
  await anon.waitForFunction(() => document.querySelectorAll('.filter-bar select option').length > 3);
  const before = await anon.locator('.dash-grid .tile-chart svg text').allTextContents();
  await anon.selectOption('.filter-bar select', 'East');
  await anon.waitForFunction((b) => Array.from(document.querySelectorAll('.dash-grid .tile-chart svg text')).map((e) => e.textContent).join('|') !== b, before.join('|'));
  await noXss(anon, 'share page');
  // 分享令牌不能用来访问别的接口
  const status = await anon.evaluate(async () => (await fetch('/api/datasets')).status);
  assert.equal(status, 401);
  await anon.goto(state.base + '/');
  await anon.waitForSelector('#auth form');
  // 撤销后链接失效
  await page.click('#dash-share');
  await page.click('#share-revoke');
  await page.waitForFunction(() => !document.querySelector('#share-revoke'));
  await page.click('.modal-foot button');
  await anon.goto(state.shareUrl);
  await anon.waitForSelector('.error-card');
  assert.match(await anon.locator('.error-card').textContent(), /共有リンクが無効か、取り消されています/);
  await ctx.close();
});

test('HTML report export opens standalone offline with no script and no console errors', { skip }, async () => {
  const page = state.page;
  const report = await download(page, () => page.click('#dash-export'));
  assert.match(report.name, /\.html$/);
  const html = fs.readFileSync(report.file, 'utf8');
  assert.ok(!/<script/i.test(html) && !/<[^<>]*\son\w+=/i.test(html) && /default-src 'none'/.test(html));
  const ctx = await newContext();
  await ctx.setOffline(true);                                   // 断网：报告不依赖任何外部资源
  const requests = [];
  const p = await ctx.newPage();
  const problems = [];
  p.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy/.test(m.text())) problems.push(m.text()); });
  p.on('pageerror', (e) => problems.push(e.message));
  p.on('request', (r) => requests.push(r.url()));
  // 部分受管理的浏览器禁止 file:// 导航。此时在同一个断网环境验证完整的导出内容。
  if (process.env.INSIGHTDESK_E2E_INLINE_REPORT === '1') await p.setContent(html);
  else await p.goto('file://' + report.file);
  assert.equal(await p.locator('h1').textContent(), XSS[2]);
  assert.equal(await p.locator('section.tile').count(), 4);
  assert.equal(await p.locator('section.tile svg').count(), 3);
  assert.equal(await p.locator('script, img, iframe, object, link').count(), 0);
  assert.ok(await p.locator('svg path title, svg rect title').count() > 5);                    // 提示文字放在 <title> 里
  assert.equal(await p.evaluate(() => window.__xss), undefined);
  assert.deepEqual(requests.filter((u) => !u.startsWith('file://')), []);
  assert.deepEqual(problems, []);
  const svgBad = await p.evaluate(() => Array.from(document.querySelectorAll('svg')).some((s) => /NaN|Infinity/.test(s.outerHTML.replace(/<title>[^<]*<\/title>|<text[^>]*>[^<]*<\/text>/g, ''))));
  assert.equal(svgBad, false);
  // 打印样式：导航与按钮不出现在打印版里
  await p.emulateMedia({ media: 'print' });
  assert.ok((await p.locator('section.tile').first().boundingBox()).width > 100);
  await ctx.close();
  await page.emulateMedia({ media: 'print' });
  assert.equal(await page.locator('.topbar').isVisible(), false);
  assert.equal(await page.locator('.chart-tools').first().isVisible(), false);
  await page.emulateMedia({ media: 'screen' });
});

test('viewer role is read-only', { skip }, async () => {
  const page = state.page;
  // 管理员创建查看者账号，并把仪表盘共享给所有人
  await go(page, '#/admin/users', '#add-user');
  await page.click('#add-user');
  await page.fill('.modal input[type=text] >> nth=0', 'vera');
  await page.fill('.modal input[type=text] >> nth=1', XSS[0]);
  await page.click('.modal .btn-primary');
  await page.waitForSelector('#temp-password');
  state.viewerPw = await page.locator('#temp-password').inputValue();
  assert.ok(state.viewerPw.length >= 12);
  await page.click('.modal-foot button');
  await page.waitForFunction(() => document.querySelectorAll('.tab-body tbody tr').length === 2);
  assert.match(await page.locator('.tab-body tbody tr').nth(1).textContent(), /<img src=x onerror=window\.__xss=1>/);
  await noXss(page, 'admin users');
  await go(page, `#/dashboards/${state.dashId}?edit=1`, '#dash-save');
  await page.locator('.card .row select').first().selectOption('viewer');
  await page.click('#dash-save');
  await page.waitForSelector('.dash-grid:not(.editing) .tile');
  const ctx = await newContext();
  const v = await ctx.newPage();
  watch(v, 'viewer');
  await login(v, 'vera', state.viewerPw);
  assert.deepEqual(await v.locator('#nav a').allTextContents(), ['Dashboards', 'Datasets', 'Explore']);   // 没有 SQL、自动化、管理
  await go(v, '#/dashboards', '.page-head');
  assert.equal(await v.locator('#new-dashboard').count(), 0);
  await go(v, `#/dashboards/${state.dashId}`, '.dash-grid .tile');
  await v.waitForFunction(() => document.querySelectorAll('.dash-grid .tile svg, .dash-grid .tile .form-error').length >= 3);
  assert.equal(await v.locator('#dash-edit, #dash-share').count(), 0);
  assert.equal(await v.locator('a:has-text("Edit chart")').count(), 0);
  await go(v, `#/dashboards/${state.dashId}?edit=1`, '.dash-grid');            // 手工拼编辑地址也进不了编辑模式
  assert.equal(await v.locator('#dash-save, #add-tile').count(), 0);
  await go(v, '#/datasets', '.page-head');
  assert.equal(await v.locator('text=Import data').count(), 0);
  assert.equal(await v.locator('text=Load sample data').count(), 0);
  await go(v, '#/sql', '#view .card');
  assert.match(await v.locator('#view').textContent(), /Page not found/);
  await go(v, '#/admin', '#view .card');
  assert.match(await v.locator('#view').textContent(), /Page not found/);
  await go(v, '#/import', '#view .card');
  assert.match(await v.locator('#view').textContent(), /do not have permission/);
  await go(v, '#/explore', '#explore-source');
  assert.equal(await v.locator('#save-chart').count(), 0);                      // 可以探索，但不能保存
  // 界面之外：直接调接口同样被拒绝
  const codes = await v.evaluate(async () => {
    const me = await (await fetch('/api/me')).json();
    const hd = { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf };
    const out = [];
    for (const [m, u, b] of [['POST', '/api/dashboards', { name: 'x' }], ['POST', '/api/sql/run', { sql: 'SELECT 1' }], ['DELETE', '/api/datasets/1', null],
      ['POST', '/api/admin/users', { username: 'x1' }], ['POST', '/api/uploads?filename=a.csv', 'a'], ['POST', '/api/samples', {}], ['POST', '/api/admin/backup', {}]]) {
      out.push((await fetch(u, { method: m, headers: hd, body: b == null ? undefined : JSON.stringify(b) })).status);
    }
    return out;
  });
  assert.deepEqual(codes, [403, 403, 403, 403, 403, 403, 403]);
  await noXss(v, 'viewer session');
  await ctx.close();
});

test('XSS payloads in every user-controlled place stay inert across pages', { skip }, async () => {
  const page = state.page;
  for (const [hash, sel] of [['#/datasets', 'table.data'], ['#/dashboards', '.dash-card'], ['#/explore', '#explore-source'], ['#/sql', '#sql-editor'],
    ['#/automation', '#new-schedule'], ['#/admin/audit', '.tab-body table'], ['#/admin/storage', '.tab-body table'], ['#/account', '#view form']]) {
    await go(page, hash, sel);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#view img, #view script, #view svg[onload], #view iframe').count(), 0, hash);
    // 回归：原生 append 会把 null / 数组写成文字（页面上出现过 "null" 和 "[object HTMLDivElement]"）
    assert.doesNotMatch(await page.locator('#view').innerText(), /\[object |(^|\n)(null|undefined)(\n|$)/, hash);
    await noXss(page, hash);
  }
  // 审计日志里能看到带载荷的名称，同样只是文字
  await go(page, '#/admin/audit', '.tab-body table');
  assert.match(await page.locator('.tab-body').textContent(), /onerror=window\.__xss=1/);
  // 定时报告 + 告警：名称用载荷，手动执行
  await go(page, '#/automation', '#new-schedule');
  await page.click('#new-schedule');
  await page.fill('.modal input[type=text] >> nth=0', XSS[0]);
  await page.locator('.modal select').first().selectOption({ index: 1 });
  await page.click('.modal .btn-primary');
  await page.waitForFunction(() => !document.querySelector('.modal') && document.querySelectorAll('section.card').length >= 2 && document.querySelector('section.card tbody tr'));
  await page.locator('section.card').first().locator('button:has-text("Run now")').click();
  await page.waitForFunction(() => /Run finished: OK/.test(document.querySelector('#toast').textContent));
  await page.waitForFunction(() => document.querySelector('section.card tbody .badge-good'));
  await page.locator('section.card').first().locator('button:has-text("History")').click();
  await page.waitForSelector('.modal table');
  const rep = await download(page, () => page.click('.modal button:has-text("Download")'));
  assert.match(fs.readFileSync(rep.file, 'utf8'), /^<!DOCTYPE html>/);
  await page.click('.modal-foot button');
  await page.click('#new-alert');
  await page.fill('.modal input[type=text] >> nth=0', 'alert ' + XSS[1]);
  await page.fill('.modal input[type=number]', '-1');
  await page.click('.modal .btn-primary');
  await page.waitForFunction(() => !document.querySelector('.modal') && (document.querySelectorAll('section.card')[1] || document).querySelector('section.card:nth-of-type(2) tbody tr, section.card ~ section.card tbody tr'));
  await page.locator('section.card').nth(1).locator('button:has-text("Check now")').click();
  await page.waitForFunction(() => document.querySelector('section.card ~ section.card tbody .badge-bad, section.card ~ section.card tbody .badge-good'));
  assert.match(await page.locator('section.card').nth(1).locator('tbody tr').textContent(), /Error|Firing|OK/);
  // Webhook 的 SSRF 防护在界面上也有明确提示
  await page.click('#new-schedule');
  await page.fill('.modal input[type=url]', 'http://127.0.0.1:1/hook');
  await page.click('.modal button:has-text("Send test")');
  await page.waitForFunction(() => /internal network/.test(document.querySelector('#toast').textContent));
  await page.keyboard.press('Escape');
  await noXss(page, 'automation');
  assert.deepEqual(state.problems, []);
});

test('375px layout is usable', { skip }, async () => {
  const ctx = await newContext({ viewport: { width: 375, height: 740 } });
  const page = await ctx.newPage();
  watch(page, 'mobile');
  await login(page, 'admin', PASSWORD);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  for (const [hash, sel] of [['#/dashboards/1', '.tile svg'], ['#/datasets', 'table.data'], ['#/datasets/1/profile', '.col-card'], ['#/explore?chart=4', '.chart-box svg'],
    ['#/sql', '#sql-editor'], ['#/automation', '#new-schedule'], ['#/admin/users', '.tab-body table'], ['#/import', '.dropzone']]) {
    await go(page, hash, sel);
    await page.waitForTimeout(300);
    assert.ok(await overflow() <= 1, `${hash} overflows horizontally by ${await overflow()}px`);
  }
  await go(page, '#/dashboards/1', '.tile svg');
  await page.waitForFunction(() => document.querySelectorAll('.tile svg').length >= 8);
  const widths = await page.locator('.dash-grid .tile').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  assert.ok(widths.every((w) => w > 300 && w <= 375), 'tiles stack in one column: ' + widths.join(','));
  const svgW = await page.locator('.tile svg').first().evaluate((e) => e.getBoundingClientRect().width);
  assert.ok(svgW <= 360);
  assert.equal(await page.locator('#nav').isVisible(), false);                  // 导航折叠进菜单按钮
  await page.click('#nav-toggle');
  assert.equal(await page.locator('#nav').isVisible(), true);
  await page.click('#nav a:has-text("Datasets")');
  await page.waitForSelector('table.data');
  assert.equal(await page.locator('#nav').isVisible(), false);
  assert.deepEqual(state.problems, []);
  await ctx.close();
});
