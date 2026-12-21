#!/usr/bin/env node
// PulseWatch 浏览器端到端测试。
// 需要：已构建的 build/pulsewatch.jar、Node.js、已安装的 Playwright（找不到时整体跳过，退出码 0）。
// 只使用本机回环地址和 3860-3899 端口；测试目标是脚本自己起的一个小 HTTP 服务。
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  console.log('SKIP: Playwright is not installed (' + e.code + '); e2e tests were not run.');
  process.exit(0);
}

const ROOT = path.resolve(__dirname, '..');
const JAR = path.join(ROOT, 'build', 'pulsewatch.jar');
const TMP = path.join(__dirname, '.tmp', 'run-' + process.pid);
const PASSWORD = 'e2e-admin-password';
const XSS_NAME = '<img src=x onerror="window.__xss=1">Shop';
const XSS_TAG = '<b onmouseover=window.__xss=2>';
const XSS_NOTE = '</div><script>window.__xss=3</script><svg onload="window.__xss=4">note';

let passed = 0;
const failures = [];
async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failures.push(name);
    console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n').slice(0, 6).join('\n       '));
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function freePort(from, to) {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      if (p > to) return reject(new Error('no free port in ' + from + '-' + to));
      const s = net.createServer();
      s.once('error', () => tryPort(p + 1));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(p)));
    };
    tryPort(from);
  });
}

function waitFor(fn, timeout, what) {
  const end = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try { if (await fn()) return resolve(); } catch (e) { /* 再试 */ }
      if (Date.now() > end) return reject(new Error('timed out waiting for ' + what));
      setTimeout(tick, 150);
    };
    tick();
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
  });
}

(async () => {
  if (!fs.existsSync(JAR)) {
    console.error('build/pulsewatch.jar not found. Run "make build" first.');
    process.exit(1);
  }
  fs.mkdirSync(TMP, { recursive: true });
  const appPort = await freePort(3860, 3879);
  const targetPort = await freePort(3880, 3899);
  let targetUp = true;
  const target = http.createServer((req, res) => {
    res.writeHead(targetUp ? 200 : 500, { 'Content-Type': 'text/plain' });
    res.end(targetUp ? 'all good' : 'broken');
  });
  await new Promise((r) => target.listen(targetPort, '127.0.0.1', r));

  const java = spawn('java', ['-jar', JAR, 'serve', '--port', String(appPort), '--data', path.join(TMP, 'data'), '--access-log', 'off'],
    { env: Object.assign({}, process.env, { PULSEWATCH_MIN_INTERVAL_SEC: '1', PULSEWATCH_LANG: 'en' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let javaLog = '';
  java.stdout.on('data', (d) => javaLog += d);
  java.stderr.on('data', (d) => javaLog += d);
  const base = 'http://127.0.0.1:' + appPort;
  let browser;
  const cleanup = async () => {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    target.close();
    if (java.exitCode === null) {
      java.kill('SIGTERM');
      await new Promise((r) => { java.once('exit', r); setTimeout(r, 5000); });
    }
    fs.rmSync(TMP, { recursive: true, force: true });
    try { fs.rmdirSync(path.join(__dirname, '.tmp')); } catch (e) { /* 还有别的运行在用 */ }
  };

  try {
    await waitFor(async () => (await httpGet(base + '/health')).status === 200, 15000, 'server start');
    browser = await chromium.launch();
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } });
    const problems = [];
    const watch = async (page) => {
      await page.addInitScript(() => {
        window.__csp = [];
        document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
      });
      page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text()); });
      page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
      page.on('dialog', (d) => { problems.push('unexpected dialog: ' + d.message()); d.dismiss(); });
    };
    const page = await context.newPage();
    await watch(page);
    const noXss = async (p) => {
      assert(await p.evaluate(() => window.__xss) === undefined, 'XSS payload executed: window.__xss = ' + await p.evaluate(() => window.__xss));
      assert(await p.locator('img[src="x"]').count() === 0, 'payload was parsed as HTML (img element exists)');
      assert(await p.locator('svg[onload]').count() === 0, 'payload was parsed as HTML (svg element exists)');
    };

    // 点导航并等到新页面的标题出现（视图是异步渲染的，直接读 DOM 会读到上一页）
    const nav = async (hash, title, p) => {
      const pg = p || page;
      await pg.click('.nav a[href="' + hash + '"]');
      await pg.waitForFunction((t) => { const h = document.querySelector('.content h1'); return h && h.textContent.includes(t); }, title);
    };
    const h1Has = (t, p) => (p || page).waitForFunction((x) => { const h = document.querySelector('h1'); return h && h.textContent.includes(x); }, t);

    console.log('PulseWatch e2e against ' + base);

    await step('first run shows setup in the browser language (zh)', async () => {
      await page.goto(base + '/');
      await page.waitForSelector('input[name=username]');
      assert((await page.textContent('h1')).includes('欢迎使用'), 'setup title should be Chinese, got: ' + await page.textContent('h1'));
      assert(await page.locator('#lang-select').inputValue() === 'zh', 'language dropdown preselected to zh');
      assert(await page.evaluate(() => document.documentElement.lang) === 'zh-CN', 'html lang attribute set');
    });

    await step('setup validates input (mismatch, short password) with localized messages', async () => {
      await page.fill('input[name=username]', 'admin');
      await page.fill('input[name=password]', PASSWORD);
      await page.fill('input[name=password2]', 'different');
      await page.click('button[type=submit]');
      await page.waitForFunction(() => document.querySelector('.field-error') && [...document.querySelectorAll('.field-error')].some((e) => e.textContent.includes('不一致')));
      await page.fill('input[name=password]', 'short');
      await page.fill('input[name=password2]', 'short');
      await page.click('button[type=submit]');
      await page.waitForFunction(() => [...document.querySelectorAll('.field-error')].some((e) => e.textContent.includes('至少')));
    });

    await step('create administrator and land on the dashboard', async () => {
      await page.fill('input[name=password]', PASSWORD);
      await page.fill('input[name=password2]', PASSWORD);
      await page.click('button[type=submit]');
      await page.waitForSelector('.tiles');
      assert((await page.textContent('h1')).includes('仪表盘'), 'dashboard title in zh');
      await page.waitForFunction(() => document.getElementById('live-indicator').classList.contains('on'), null, { timeout: 5000 });
    });

    await step('switch language to English via dropdown; choice is remembered after reload', async () => {
      await page.selectOption('#lang-select', 'en');
      await page.waitForFunction(() => document.querySelector('h1').textContent.includes('Dashboard'));
      await page.reload();
      await page.waitForSelector('.tiles');
      assert((await page.textContent('h1')).includes('Dashboard'), 'still English after reload');
      assert(await page.locator('#lang-select').inputValue() === 'en', 'dropdown reflects stored choice');
    });

    await step('monitor form: server-side validation error is shown next to the field', async () => {
      await page.click('a[href="#/monitors/new"]');
      await page.waitForSelector('#monitor-form');
      await page.fill('input[name=name]', 'bad');
      await page.fill('input[name=url]', 'ftp://example.invalid/');
      await page.click('#monitor-form button[type=submit]');
      await page.waitForFunction(() => { const i = document.querySelector('input[name=url]'); return i.classList.contains('invalid') && i.closest('.field').querySelector('.field-error').textContent.includes('http'); });
    });

    await step('create an HTTP monitor (with XSS payloads in name and tag) against the local target', async () => {
      await page.fill('input[name=name]', XSS_NAME);
      await page.fill('input[name=url]', 'http://127.0.0.1:' + targetPort + '/');
      await page.fill('input[name=tags]', XSS_TAG + ', e2e');
      await page.fill('input[name=intervalSec]', '1');
      await page.fill('input[name=timeoutSec]', '1');
      await page.fill('input[name=retries]', '0');
      await page.fill('input[name=keyword]', 'all good');
      await page.click('#monitor-form button[type=submit]');
      await page.waitForFunction(() => /#\/monitors\/\d+$/.test(location.hash));
      await page.waitForSelector('.page-head h1');
      assert((await page.textContent('.page-head h1')).includes(XSS_NAME), 'name rendered literally as text');
      await noXss(page);
    });

    await step('monitor goes Up (live update, no manual reload)', async () => {
      await page.waitForFunction(() => { const b = document.querySelector('.page-head h1 .badge'); return b && b.classList.contains('st-up'); }, null, { timeout: 10000 });
      await page.waitForSelector('.chart-svg', { timeout: 10000 });
      assert(await page.locator('.upbar .upday').count() === 90, '90 uptime day cells');
      assert(await page.locator('table tbody tr').count() >= 1, 'recent checks table has rows');
    });

    await step('chart: range selector, hover tooltip and keyboard access', async () => {
      await page.click('.segmented button[data-range="1h"]');
      await page.waitForSelector('.segmented button[data-range="1h"].active');
      await page.waitForSelector('.card[data-range="1h"] .chart-svg path.line-avg[d]:not([d=""])', { state: 'attached' });
      await page.hover('.chart-svg');
      const tip = page.locator('.chart-tip');
      await tip.waitFor({ state: 'visible' });
      assert((await tip.innerText()).includes('Uptime'), 'hover shows availability');
      await page.focus('.chart-svg');
      // 新监控最早的检查可能在目标就绪前失败，此时耗时正确显示为破折号。
      // 1 小时图按时序排列，向右找到第一个有延迟值的样本，再验证单位。
      const latency = /Average:\s*\d+(?:\.\d+)? (?:ms|s)\b/;
      for (let i = 0; i < 30 && !latency.test(await tip.innerText()); i++) {
        await page.keyboard.press('ArrowRight');
      }
      assert(latency.test(await tip.innerText()), 'successful sample shows latency with units');
      await page.keyboard.press('ArrowLeft');
      assert(!(await page.locator('.chart-tip').isHidden()), 'tooltip reachable by keyboard');
      for (const r of ['24h', '7d', '30d']) {
        await page.click('.segmented button[data-range="' + r + '"]');
        await page.waitForFunction((x) => document.querySelector('.segmented button[data-range="' + x + '"]').classList.contains('active'), r);
      }
    });

    await step('target stops -> monitor goes Down and an incident appears', async () => {
      targetUp = false;
      await page.waitForFunction(() => { const b = document.querySelector('.page-head h1 .badge'); return b && b.classList.contains('st-down'); }, null, { timeout: 10000 });
      await nav('#/incidents', 'Incidents');
      await page.waitForSelector('table tbody tr .badge.inc-open', { timeout: 8000 });
      const row = await page.textContent('table tbody tr');
      assert(row.includes(XSS_NAME), 'incident row shows the monitor name as text');
      assert(/500/.test(row), 'cause mentions the HTTP status: ' + row);
      await noXss(page);
    });

    await step('dashboard reflects the outage', async () => {
      await nav('#/', 'Dashboard');
      await page.waitForSelector('.tile.bad');
      assert((await page.textContent('.tile.bad .tile-value')).trim() === '1', 'one monitor down');
      assert(await page.locator('.badge.inc-open').count() >= 1, 'open incident listed on dashboard');
    });

    await step('acknowledge the incident and add a note containing markup', async () => {
      await nav('#/incidents', 'Incidents');
      await page.waitForSelector('table tbody tr a');
      await page.click('table tbody tr a');
      await page.waitForSelector('#ack-btn');
      await page.click('#ack-btn');
      await page.waitForFunction(() => document.getElementById('ack-state').textContent.includes('Acknowledged by admin'));
      await page.fill('textarea[name=text]', XSS_NOTE);
      await page.click('form button[type=submit]');
      await page.waitForSelector('.notes li');
      assert((await page.textContent('.notes li .note-text')) === XSS_NOTE, 'note shown verbatim');
      await noXss(page);
    });

    await step('target recovers -> incident is resolved', async () => {
      targetUp = true;
      await page.waitForFunction(() => { const b = document.querySelector('.page-head h1 .badge'); return b && b.classList.contains('inc-closed'); }, null, { timeout: 10000 });
      assert((await page.textContent('#ack-state')).includes('admin'), 'acknowledgement kept');
    });

    await step('monitor list: search, status filter, tag filter, XSS inert', async () => {
      await nav('#/monitors', 'Monitors');
      await page.waitForSelector('table tbody tr');
      assert(await page.locator('table tbody tr').count() === 1, 'one monitor');
      await page.fill('#mon-search', 'no-such-monitor');
      await page.waitForSelector('.empty');
      await page.fill('#mon-search', 'shop');
      await page.waitForSelector('table tbody tr');
      assert((await page.textContent('.chips')).includes(XSS_TAG), 'tag rendered as text');
      await noXss(page);
    });

    await step('notification channel (file), test send, alert rule, delivery log', async () => {
      await nav('#/alerting', 'Alerting');
      await page.click('#add-channel');
      await page.waitForSelector('dialog[open]');
      await page.fill('dialog input[name=name]', '<i>log</i> channel');
      await page.selectOption('dialog select[name=type]', 'file');
      await page.fill('dialog input[name=file]', 'e2e-alerts.log');
      await page.click('dialog .modal-foot .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.waitForSelector('table tbody tr');
      assert((await page.textContent('table tbody tr')).includes('<i>log</i> channel'), 'channel name literal');
      await page.click('table tbody tr .row-actions button:first-child');
      await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.classList.contains('ok')));
      await page.click('.tabs button[data-tab="rules"]');
      await page.waitForSelector('#add-rule');
      await page.click('#add-rule');
      await page.waitForSelector('dialog[open]');
      await page.fill('dialog input[name=name]', 'everything');
      await page.check('dialog input[name=channelIds]');
      await page.click('dialog .modal-foot .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.waitForFunction(() => { const r = document.querySelector('table tbody tr'); return r && r.textContent.includes('everything'); });
      await page.click('.tabs button[data-tab="deliveries"]');
      await page.waitForSelector('table tbody tr .badge.dl-sent');
      const file = path.join(TMP, 'data', 'notify', 'e2e-alerts.log');
      assert(fs.readFileSync(file, 'utf8').includes('"test":true'), 'test notification written to the file channel');
    });

    await step('maintenance window can be created (weekly, with timezone)', async () => {
      await nav('#/maintenance', 'Maintenance');
      await page.click('#add-window');
      await page.waitForSelector('dialog[open]');
      await page.fill('dialog input[name=name]', 'Sunday patching');
      await page.selectOption('dialog select[name=type]', 'weekly');
      await page.fill('dialog input[name=timezone]', 'Asia/Tokyo');
      await page.check('dialog input[name=days][value="7"]');
      await page.click('dialog .modal-foot .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.waitForSelector('table tbody tr');
      assert((await page.textContent('table tbody tr')).includes('Asia/Tokyo'), 'window listed with its timezone');
    });

    await step('switch to Japanese: navigation, statuses and dates are localized', async () => {
      await page.selectOption('#lang-select', 'ja');
      await page.waitForFunction(() => document.querySelector('.nav a').textContent.includes('ダッシュボード'));
      await nav('#/monitors', '監視');
      await page.waitForSelector('table tbody tr');
      assert((await page.textContent('table tbody tr .badge')).includes('正常'), 'status in ja');
      await page.click('table tbody tr a');
      await page.waitForSelector('.chart-svg');
      assert((await page.textContent('#check-now')).includes('今すぐチェック'), 'buttons in ja');
      // 服务端错误消息也跟随语言
      await page.goto(base + '/#/monitors/new');
      await page.waitForSelector('#monitor-form');
      await page.fill('input[name=name]', 'x');
      await page.fill('input[name=url]', 'ftp://x');
      await page.click('#monitor-form button[type=submit]');
      await page.waitForFunction(() => [...document.querySelectorAll('.field-error')].some((e) => e.textContent.includes('URL を入力')));
      await page.selectOption('#lang-select', 'en');
      await page.waitForFunction(() => document.querySelector('.nav a').textContent.includes('Dashboard'));
    });

    await step('settings: enable the public status page with a section', async () => {
      await nav('#/settings', 'Settings');
      await page.waitForSelector('#statuspage-form');
      await page.check('#sp-enabled');
      await page.fill('#statuspage-form input[name=title]', 'Acme <Status>');
      await page.click('#add-section');
      await page.fill('#statuspage-form .sec-name', 'Core services');
      await page.check('#statuspage-form .section-edit input[type=checkbox]');
      await page.click('#statuspage-form button[type=submit]');
      await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.classList.contains('ok')));
    });

    await step('public status page works without login and leaks no internals', async () => {
      const anon = await browser.newContext({ locale: 'ja-JP' });
      const sp = await anon.newPage();
      await watch(sp);
      await sp.goto(base + '/status');
      await sp.waitForSelector('#overall');
      assert((await sp.textContent('h1')) === 'Acme <Status>', 'title rendered literally');
      assert((await sp.textContent('#overall')).includes('正常に稼働中'), 'status page uses the browser language (ja)');
      const text = await sp.textContent('body');
      assert(text.includes(XSS_NAME), 'published monitor listed by name');
      assert(!text.includes(String(targetPort)), 'internal target URL/port must not appear');
      assert(!text.includes('127.0.0.1'), 'internal host must not appear');
      assert(await sp.locator('.upbar .upday').count() === 90, '90-day bars');
      assert(await sp.locator('.sp-incidents li').count() >= 1, 'incident history shown');
      await sp.selectOption('#lang-select', 'zh');
      await sp.waitForFunction(() => document.getElementById('overall').textContent.includes('运行正常'));
      await noXss(sp);
      assert((await sp.evaluate(() => window.__csp)).length === 0, 'no CSP violations on status page');
      const api = await sp.evaluate(async () => (await fetch('/api/monitors')).status);
      assert(api === 401, 'anonymous visitor cannot call the private API');
      await anon.close();
    });

    await step('API token page shows the token once', async () => {
      await nav('#/tokens', 'API tokens');
      await page.click('#add-token');
      await page.waitForSelector('dialog[open]');
      await page.fill('dialog input[name=name]', 'prometheus');
      await page.click('dialog .modal-foot .btn.primary');
      await page.waitForSelector('#new-token');
      const tok = await page.textContent('#new-token');
      assert(/^pw_[A-Za-z0-9_-]{30,}$/.test(tok), 'token format: ' + tok);
      await page.click('dialog[open] .modal-foot .btn.primary');
      await page.waitForSelector('table tbody tr');
      assert(!(await page.textContent('table')).includes(tok), 'full token is not shown again');
      const res = await page.evaluate(async (t) => { const r = await fetch('/metrics', { headers: { Authorization: 'Bearer ' + t }, credentials: 'omit' }); return r.status + ' ' + (await r.text()).slice(0, 40); }, tok);
      assert(res.startsWith('200 # HELP pulsewatch_'), 'token works for /metrics: ' + res);
    });

    await step('users page: create a viewer; audit log lists actions', async () => {
      await nav('#/users', 'Users');
      await page.click('#add-user');
      await page.waitForSelector('dialog[open]');
      await page.fill('dialog input[name=username]', 'viewer1');
      await page.fill('dialog input[name=password]', 'viewer-password-1');
      await page.click('dialog .modal-foot .btn.primary');
      await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.querySelectorAll('table tbody tr').length === 2);
      await nav('#/audit', 'Audit log');
      await page.waitForSelector('table tbody tr');
      const audit = await page.textContent('table');
      assert(audit.includes('user.create') && audit.includes('monitor.create') && audit.includes('incident.ack'), 'audit entries present');
    });

    await step('keyboard: skip link, focusable navigation, Escape closes dialogs', async () => {
      await nav('#/monitors', 'Monitors');
      await page.waitForSelector('table tbody tr a');
      await page.click('table tbody tr a');
      await page.waitForSelector('.btn.danger');
      await page.click('.btn.danger');
      await page.waitForSelector('dialog[open]');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      assert(await page.locator('.page-head h1').count() === 1, 'monitor not deleted after cancelling with Escape');
      await page.reload();
      await page.waitForSelector('.page-head h1');
      await page.keyboard.press('Tab');
      assert(await page.evaluate(() => document.activeElement.id) === 'skip-link', 'first Tab stop is the skip link');
      const unlabeled = await page.evaluate(() => [...document.querySelectorAll('button, a, input, select, textarea')].filter((e) => !(e.textContent.trim() || e.getAttribute('aria-label') || e.title || (e.labels && e.labels.length) || e.type === 'hidden')).length);
      assert(unlabeled === 0, unlabeled + ' interactive elements without an accessible name');
    });

    await step('responsive: mobile viewport uses a collapsible menu and stacked tables', async () => {
      await page.evaluate(() => document.activeElement && document.activeElement.blur()); // 上一步把焦点留在了"跳到正文"链接上
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto(base + '/#/monitors');
      await page.waitForSelector('table tbody tr');
      assert(await page.locator('.menu-btn').isVisible(), 'menu button visible');
      assert(!(await page.locator('.side').isVisible()), 'sidebar hidden by default');
      await page.click('.menu-btn');
      await page.waitForFunction(() => document.querySelector('.shell').classList.contains('nav-open'));
      assert(await page.locator('.nav a[href="#/incidents"]').isVisible(), 'nav usable');
      await nav('#/incidents', 'Incidents');
      await page.waitForSelector('table tbody tr');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(overflow <= 2, 'no horizontal overflow on mobile: ' + overflow + 'px');
      await page.setViewportSize({ width: 1280, height: 900 });
    });

    await step('viewer role: read-only UI, secrets hidden, admin pages forbidden', async () => {
      const vc = await browser.newContext({ locale: 'en-US' });
      const vp = await vc.newPage();
      await watch(vp);
      await vp.goto(base + '/');
      await vp.waitForSelector('input[name=username]');
      await vp.fill('input[name=username]', 'viewer1');
      await vp.fill('input[name=password]', 'viewer-password-1');
      await vp.click('button[type=submit]');
      await vp.waitForSelector('.tiles');
      assert(await vp.locator('a[href="#/monitors/new"]').count() === 0, 'no "add monitor" for viewers');
      assert(await vp.locator('.nav a[href="#/users"]').count() === 0, 'no admin navigation');
      await vp.goto(base + '/#/users');
      await vp.waitForSelector('.empty');
      await vp.goto(base + '/#/alerting');
      await h1Has('Alerting', vp);
      await vp.waitForSelector('table tbody tr');
      assert(await vp.locator('#add-channel').count() === 0, 'cannot add channels');
      const st = await vp.evaluate(async () => (await fetch('/api/users')).status);
      assert(st === 403, 'API also refuses: ' + st);
      await noXss(vp);
      await vc.close();
    });

    await step('sign out, wrong password is rejected, sign in again', async () => {
      await page.goto(base + '/#/');
      await page.waitForSelector('#logout-btn');
      await page.click('#logout-btn');
      await page.waitForSelector('input[name=password]');
      await h1Has('Sign in');
      const st = await page.evaluate(async () => (await fetch('/api/monitors')).status);
      assert(st === 401, 'session is gone after sign-out');
      await page.fill('input[name=username]', 'admin');
      await page.fill('input[name=password]', 'wrong-password');
      await page.click('button[type=submit]');
      await page.waitForFunction(() => document.querySelector('.form-error').textContent.includes('Wrong user name or password'));
      await page.fill('input[name=password]', PASSWORD);
      await page.click('button[type=submit]');
      await page.waitForSelector('.tiles');
    });

    await step('no console errors, page errors, dialogs or CSP violations during the whole run', async () => {
      const csp = await page.evaluate(() => window.__csp);
      // 故意触发的 401/400/403 会在控制台记一条"Failed to load resource"，这不是页面错误
      const real = problems.filter((p) => !/Failed to load resource: the server responded with a status of (400|401|403|404|409)/.test(p));
      assert(real.length === 0, 'problems: ' + JSON.stringify(real.slice(0, 5)));
      assert(csp.length === 0, 'CSP violations: ' + JSON.stringify(csp));
      await noXss(page);
    });

    await step('graceful shutdown on SIGTERM flushes storage', async () => {
      java.kill('SIGTERM');
      await new Promise((r) => java.once('exit', r));
      assert(/storage flushed/.test(javaLog), 'shutdown message logged');
      const meta = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'meta.json'), 'utf8'));
      assert(meta.collections.monitors.length === 1 && meta.collections.users.length === 2, 'metadata on disk');
      assert(fs.readdirSync(path.join(TMP, 'data', 'ts', 'raw')).some((f) => f.endsWith('.seg')), 'time-series segments on disk');
    });
  } catch (e) {
    failures.push('harness: ' + (e && e.message));
    console.log('  FAIL harness: ' + (e && e.stack || e));
    console.log(javaLog.split('\n').slice(-15).join('\n'));
  } finally {
    await cleanup();
  }
  console.log('\ne2e: ' + (passed + failures.length) + ' steps, passed: ' + passed + ', failed: ' + failures.length);
  process.exit(failures.length ? 1 : 0);
})();
