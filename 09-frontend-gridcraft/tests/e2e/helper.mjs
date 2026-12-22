// 端到端测试辅助：启动零依赖静态服务器（端口 4020–4059 中找空闲的）、启动 Chromium、收集控制台错误与 CSP 违规。
// 未安装 Playwright 时整套测试干净地跳过。
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let pw = null;
// 设置 GRIDCRAFT_NO_PLAYWRIGHT=1 可模拟“未安装”的情况，用来验证跳过路径
try { pw = process.env.GRIDCRAFT_NO_PLAYWRIGHT ? null : require('playwright'); } catch { pw = null; }
export const hasPlaywright = !!pw;
export const skipReason = hasPlaywright ? false : 'Playwright 未安装，跳过端到端测试';

const free = (port) => new Promise((res) => { const s = net.createServer(); s.once('error', () => res(false)); s.once('listening', () => s.close(() => res(true))); s.listen(port, '127.0.0.1'); });

/** 启动服务器与浏览器。返回 {base, browser, stop()} */
export async function launch() {
  let port = 0;
  for (let p = 4020; p < 4060; p++) if (await free(p)) { port = p; break; }
  if (!port) throw new Error('4020–4059 没有空闲端口');
  const server = spawn(process.execPath, [path.join(root, 'serve.js'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => { server.stdout.once('data', res); server.once('error', rej); server.once('exit', () => rej(new Error('server exited'))); });
  const browser = await pw.chromium.launch();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-e2e-'));
  return {
    base: `http://127.0.0.1:${port}/`, browser, tmp, port,
    async stop() { await browser.close().catch(() => {}); server.kill('SIGTERM'); await new Promise((r) => { server.once('exit', r); setTimeout(r, 2000); }); fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

/** 新建浏览器上下文与页面，并记录所有错误（控制台 error、未捕获异常、CSP 违规、对外请求） */
export async function openPage(env, opts = {}) {
  const ctx = opts.context || await env.browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'], ...opts.ctx });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('request', (r) => { if (!r.url().startsWith(env.base) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) errors.push('外部请求: ' + r.url()); });
  await page.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI)); });
  await page.goto(env.base + (opts.query || '?welcome'));
  await page.waitForSelector('html[data-ready]');
  page.errors = errors;
  return { ctx, page, errors };
}

/** 从欢迎页新建空白文档 */
export async function blank(page) {
  await page.click('#new-blank');
  await page.waitForSelector('#welcome', { state: 'hidden' });
  await page.waitForFunction(() => window.gridcraft.doc && document.activeElement && document.activeElement.id === 'cell-editor');
}

const addr = (a) => { const m = /^([A-Z]+)(\d+)$/.exec(a); let c = 0; for (const ch of m[1]) c = c * 26 + ch.charCodeAt(0) - 64; return { r: Number(m[2]) - 1, c: c - 1 }; };
/** 单元格中心的页面坐标 */
export async function cellPoint(page, a, fx = 0.5, fy = 0.5) {
  const { r, c } = addr(a);
  return page.evaluate(([rr, cc, x, y]) => { const g = window.gridcraft.grid; g.scrollIntoView(rr, cc); const rc = g.cellRect(rr, cc); const b = document.getElementById('grid').getBoundingClientRect(); return { x: b.left + rc.x + rc.w * x, y: b.top + rc.y + rc.h * y }; }, [r, c, fx, fy]);
}
export async function clickCell(page, a, opts) { const p = await cellPoint(page, a); await page.mouse.click(p.x, p.y, opts); }
/** 选中单元格并键入内容后回车 */
export async function enter(page, a, text) { await clickCell(page, a); await page.keyboard.type(text); await page.keyboard.press('Enter'); }
/** 批量键入一个矩形区域（Tab 向右、Enter 换行） */
export async function fillGrid(page, a, rows) {
  await clickCell(page, a);
  const { r, c } = addr(a);
  await page.evaluate(([rr, cc, data]) => { const app = window.gridcraft; app.run('test', (tx) => { data.forEach((row, i) => row.forEach((v, j) => { if (v !== '' && v !== null) tx.do({ t: 'block', sh: app.sheet.id, r: rr + i, c: cc + j, h: 1, w: 1, d: [typeof v === 'string' && v[0] === '=' ? { f: v } : v] }); })); }); }, [r, c, rows]);
}
/** 读取单元格的显示值（等待 Worker 算完） */
export async function val(page, a) {
  const { r, c } = addr(a);
  return page.evaluate(async ([rr, cc]) => { await window.gridcraft.whenCalculated(); const v = window.gridcraft.sheet.valueAt(rr, cc); return v && v.e ? v.e : v; }, [r, c]);
}
export async function formula(page, a) { const { r, c } = addr(a); return page.evaluate(([rr, cc]) => { const s = window.gridcraft.sheet.get(rr, cc); return s && s.f ? s.f : null; }, [r, c]); }
export async function text(page, a) { const { r, c } = addr(a); return page.evaluate(async ([rr, cc]) => { await window.gridcraft.whenCalculated(); const app = window.gridcraft; const m = await import('./src/core/datatools.js'); return m.displayText(app.wb, app.sheet, rr, cc, app.loc); }, [r, c]); }
export async function styleOf(page, a) { const { r, c } = addr(a); return page.evaluate(([rr, cc]) => { const app = window.gridcraft; return app.wb.styles[app.sheet.styleAt(rr, cc)] || {}; }, [r, c]); }
export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
export async function csp(page) { return page.evaluate(() => window.__csp); }
/** 等待自动保存完成 */
export async function saved(page) { await page.waitForFunction(() => { const a = window.gridcraft; return a.doc && !a.dirty.size && !a.saving && document.getElementById('save-state').dataset.state === 'saved'; }, null, { timeout: 15000 }); }
export async function selectRange(page, a, b) { const p1 = await cellPoint(page, a), p2 = await cellPoint(page, b); await page.mouse.move(p1.x, p1.y); await page.mouse.down(); await page.mouse.move((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, { steps: 3 }); await page.mouse.move(p2.x, p2.y, { steps: 3 }); await page.mouse.up(); }
/** 触发动作（不等待异步动作结束：有些动作会先弹出对话框） */
export async function runAction(page, id, arg) { await page.evaluate(([i, a]) => { window.gridcraft.actions[i].run(a); }, [id, arg]); }
