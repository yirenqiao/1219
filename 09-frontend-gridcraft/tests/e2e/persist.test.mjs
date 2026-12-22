// 端到端：自动保存与重载、崩溃安全（操作日志重放）、Service Worker 离线、多标签页互斥、版本历史、存储配额
import test from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, blank, clickCell, enter, val, formula, saved, runAction, csp, skipReason } from './helper.mjs';

test('持久化与离线', { skip: skipReason, timeout: 300000 }, async (t) => {
  const env = await launch();
  t.after(() => env.stop());

  await t.test('自动保存：重新加载后数据、公式、格式、图表、工作表都在', async () => {
    const { ctx, page, errors } = await openPage(env);
    await blank(page);
    await enter(page, 'A1', '100'); await enter(page, 'A2', '=A1*2'); await enter(page, 'B1', '漢字 text');
    await clickCell(page, 'A1'); await runAction(page, 'bold');
    await page.fill('#doc-name', 'My Budget 预算'); await page.press('#doc-name', 'Enter');
    await runAction(page, 'insertSheet');
    await enter(page, 'A1', '=Sheet1!A2+1');
    await saved(page);
    assert.match(await page.textContent('#save-state'), /Saved/);
    await page.goto(env.base);
    await page.waitForSelector('html[data-ready]');
    await page.waitForFunction(() => window.gridcraft.doc && window.gridcraft.wb.sheets.length === 2);
    assert.equal(await page.inputValue('#doc-name'), 'My Budget 预算');
    await page.evaluate(() => window.gridcraft.switchSheet(window.gridcraft.wb.sheets[1].id));
    assert.equal(await val(page, 'A1'), 201);
    await page.evaluate(() => window.gridcraft.switchSheet(window.gridcraft.wb.sheets[0].id));
    assert.equal(await val(page, 'A2'), 200); assert.equal(await formula(page, 'A2'), '=A1*2'); assert.equal(await val(page, 'B1'), '漢字 text');
    assert.equal(await page.evaluate(() => window.gridcraft.wb.styles[window.gridcraft.sheet.styleAt(0, 0)].b), true);
    // 文档列表：出现在“我的文档”里，可复制、重命名、删除
    await runAction(page, 'openDocs');
    await page.waitForSelector('#welcome .doc-row');
    assert.match(await page.textContent('#welcome .doc-row .doc-name-text'), /My Budget 预算/);
    await page.click('#welcome .doc-row >> text=Duplicate');
    await page.waitForFunction(() => document.querySelectorAll('#welcome .doc-row').length === 2);
    await page.click('#welcome .doc-row:has-text("copy") >> text=Delete');
    await page.click('.dialog .btn.primary');
    await page.waitForFunction(() => document.querySelectorAll('#welcome .doc-row').length === 1);
    await page.click('#welcome .doc-row >> text=Rename');
    await page.fill('.dialog input', 'Renamed <b>doc</b>');
    await page.click('.dialog .btn.primary');
    await page.waitForFunction(() => /Renamed <b>doc<\/b>/.test(document.querySelector('#welcome .doc-row .doc-name-text').textContent));
    assert.equal(await page.locator('#welcome .doc-row b').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  await t.test('崩溃安全：快照尚未落盘时渲染进程崩溃，已提交的修改靠操作日志恢复', async () => {
    const { ctx, page } = await openPage(env);
    await blank(page);
    await enter(page, 'A1', 'before');
    await saved(page);
    await page.evaluate(() => { window.gridcraft.saveDelay = 600000; }); // 推迟快照保存，只留下操作日志
    await enter(page, 'A2', 'committed 1'); await enter(page, 'A3', '=LEN(A2)');
    await clickCell(page, 'A1'); await runAction(page, 'insertRowAbove');
    await enter(page, 'C1', 'after insert');
    await page.waitForFunction(() => window.gridcraft.logPending === 0);
    assert.equal(await page.evaluate(() => window.gridcraft.dirty.size > 0), true, '快照确实尚未保存');
    const cdp = await ctx.newCDPSession(page);
    const crashed = new Promise((res) => page.once('crash', res));
    cdp.send('Page.crash').catch(() => {});
    await crashed;
    const page2 = await ctx.newPage();
    await page2.goto(env.base);
    await page2.waitForSelector('html[data-ready]');
    await page2.waitForFunction(() => window.gridcraft.doc);
    assert.ok(await page2.evaluate(() => window.gridcraft.lastReplayed) >= 4, '重放了操作日志');
    assert.equal(await val(page2, 'A2'), 'before'); assert.equal(await val(page2, 'A3'), 'committed 1'); assert.equal(await formula(page2, 'A4'), '=LEN(A3)'); assert.equal(await val(page2, 'A4'), 11); assert.equal(await val(page2, 'C1'), 'after insert');
    await saved(page2);
    await ctx.close();
  });

  await t.test('Service Worker：断网后仍可加载、编辑、计算与保存', async () => {
    const { ctx, page, errors } = await openPage(env);
    await blank(page);
    await enter(page, 'A1', '21'); await enter(page, 'A2', '=A1*2');
    await saved(page);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.waitForFunction(async () => { const keys = await caches.keys(); if (!keys.length) return false; const c = await caches.open(keys[0]); return (await c.keys()).length >= 50; });
    await page.goto(env.base); // 让页面受 Service Worker 控制
    await page.waitForSelector('html[data-ready]');
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await ctx.setOffline(true);
    const failed = [];
    page.on('requestfailed', (r) => failed.push(r.url()));
    await page.goto(env.base);
    await page.waitForSelector('html[data-ready]');
    await page.waitForFunction(() => window.gridcraft.doc);
    assert.equal(await val(page, 'A2'), 42);
    await enter(page, 'A3', '=SUM(A1:A2)&" offline"');
    assert.equal(await val(page, 'A3'), '63 offline');
    await saved(page);
    // 离线状态下打开模板、切换语言都不需要网络
    await runAction(page, 'openDocs');
    await page.click('#tpl-budget');
    await page.waitForFunction(() => window.gridcraft.sheet.charts.length === 2 && document.querySelectorAll('#grid-overlay .chart svg').length === 2);
    await page.selectOption('#lang-select', 'ja');
    assert.equal(await page.textContent('.menu-btn[data-menu=file]'), 'ファイル');
    assert.deepEqual(failed.filter((u) => !u.includes('sw.js')), []);
    assert.deepEqual(errors.filter((e) => !/sw\.js|Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(e)), []);
    assert.deepEqual(await csp(page), []);
    await ctx.setOffline(false);
    await ctx.close();
  });

  await t.test('PWA 清单与图标可用', async () => {
    const { ctx, page } = await openPage(env);
    const m = await page.evaluate(async () => { const r = await (await window.fetch('manifest.webmanifest')).json(); const sizes = []; for (const ic of r.icons) { const res = await window.fetch(ic.src); sizes.push([ic.src, res.ok, res.headers.get('content-type')]); } return { name: r.name, display: r.display, start: r.start_url, sizes }; });
    assert.equal(m.name, 'GridCraft'); assert.equal(m.display, 'standalone');
    for (const [src, ok, type] of m.sizes) { assert.ok(ok, src); assert.match(type, /image\/(png|svg)/); }
    await ctx.close();
  });

  await t.test('两个标签页打开同一文档：后者只读并自动跟随；可接管编辑权，互不覆盖', async () => {
    const { ctx, page: p1 } = await openPage(env);
    await blank(p1);
    await enter(p1, 'A1', 'tab1');
    await saved(p1);
    const id = await p1.evaluate(() => window.gridcraft.doc.id);
    const p2 = await ctx.newPage();
    await p2.goto(env.base + '?doc=' + id);
    await p2.waitForSelector('html[data-ready]');
    await p2.waitForSelector('#banner:not([hidden])');
    assert.equal(await p2.evaluate(() => window.gridcraft.readOnly), true);
    assert.equal(await val(p2, 'A1'), 'tab1');
    // 只读标签页无法修改
    await p2.evaluate(() => window.gridcraft.focusGrid());
    await p2.keyboard.type('x'); await p2.keyboard.press('Enter');
    assert.equal(await val(p2, 'A1'), 'tab1'); assert.equal(await p2.evaluate(() => window.gridcraft.history.undoStack.length), 0);
    // 标签页 1 的修改保存后，标签页 2 自动刷新
    await enter(p1, 'B1', 'from tab1');
    await saved(p1);
    await p2.waitForFunction(() => window.gridcraft.sheet.valueAt(0, 1) === 'from tab1');
    // 标签页 2 接管
    await p2.click('#banner button');
    await p2.waitForFunction(() => window.gridcraft.readOnly === false);
    await p1.waitForFunction(() => window.gridcraft.readOnly === true);
    await p1.waitForSelector('#banner:not([hidden])');
    await enter(p2, 'C1', 'from tab2');
    await saved(p2);
    await p1.waitForFunction(() => window.gridcraft.sheet.valueAt(0, 2) === 'from tab2');
    // 标签页 1 此时的输入被拒绝，不会覆盖标签页 2 的内容
    await p1.evaluate(() => window.gridcraft.focusGrid());
    await p1.keyboard.type('clobber'); await p1.keyboard.press('Enter');
    await p1.waitForTimeout(1600);
    await p2.goto(env.base); await p2.waitForSelector('html[data-ready]'); await p2.waitForFunction(() => window.gridcraft.doc);
    assert.equal(await val(p2, 'A1'), 'tab1'); assert.equal(await val(p2, 'C1'), 'from tab2');
    // 关闭持有者后，另一个标签页可以取得编辑权
    await p2.close();
    await p1.click('#banner button');
    await p1.waitForFunction(() => window.gridcraft.readOnly === false);
    await enter(p1, 'D1', 'back');
    await saved(p1);
    await ctx.close();
  });

  await t.test('版本历史：保存版本、修改、恢复', async () => {
    const { ctx, page } = await openPage(env);
    await blank(page);
    await enter(page, 'A1', 'v1'); await enter(page, 'A2', '=A1&"!"');
    await runAction(page, 'saveVersion');
    await page.fill('.dialog input', 'first draft');
    await page.click('.dialog .btn.primary');
    await page.waitForSelector('.toast');
    await enter(page, 'A1', 'v2 changed'); await enter(page, 'B5', 'extra');
    await saved(page);
    await runAction(page, 'versionHistory');
    await page.waitForSelector('.dialog .rule');
    assert.match(await page.textContent('.dialog .rule'), /first draft/);
    await page.click('.dialog .rule >> text=Restore');
    await page.click('.dialog-backdrop >> nth=1 >> .btn.primary');
    await page.waitForFunction(() => window.gridcraft.sheet.valueAt(0, 0) === 'v1' && !document.querySelector('.dialog-backdrop'));
    assert.equal(await val(page, 'A2'), 'v1!'); assert.equal(await val(page, 'B5'), null);
    await saved(page);
    await page.goto(env.base); await page.waitForSelector('html[data-ready]'); await page.waitForFunction(() => window.gridcraft.doc);
    assert.equal(await val(page, 'A1'), 'v1');
    // 恢复前的状态被自动留了一个快照
    await runAction(page, 'versionHistory');
    await page.waitForFunction(() => document.querySelectorAll('.dialog .rule').length === 2);
    await ctx.close();
  });

  await t.test('存储配额耗尽：给出提示、数据留在内存、可导出；空间恢复后自动补存', async () => {
    const { ctx, page } = await openPage(env);
    await blank(page);
    await enter(page, 'A1', 'safe');
    await saved(page);
    // 故障注入：让 Worker 中的保存以 QuotaExceededError 失败（真实的配额耗尽无法在测试中稳定制造）
    await page.evaluate(() => window.gridcraft.worker.postMessage({ type: 'faultInjection', quota: true }));
    await enter(page, 'A2', 'not yet on disk');
    await page.waitForSelector('#banner:not([hidden])');
    assert.match(await page.textContent('#banner'), /storage is full/i);
    assert.equal(await page.getAttribute('#save-state', 'data-state'), 'error');
    assert.equal(await val(page, 'A2'), 'not yet on disk');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#banner button >> nth=1')]);
    assert.match(dl.suggestedFilename(), /\.gridcraft\.json$/);
    await page.evaluate(() => window.gridcraft.worker.postMessage({ type: 'faultInjection', quota: false }));
    await page.click('#banner button >> nth=0');
    await saved(page);
    await page.goto(env.base); await page.waitForSelector('html[data-ready]'); await page.waitForFunction(() => window.gridcraft.doc);
    assert.equal(await val(page, 'A2'), 'not yet on disk');
    await ctx.close();
  });
});
