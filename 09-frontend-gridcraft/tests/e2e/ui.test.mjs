// 端到端：三种语言、模板、图表、XSS 载荷、手机宽度与触摸、打印、冻结窗格与缩放
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, openPage, blank, clickCell, cellPoint, enter, fillGrid, val, text, selectRange, runAction, csp, saved, mod, skipReason } from './helper.mjs';

test('界面、语言与安全', { skip: skipReason, timeout: 300000 }, async (t) => {
  const env = await launch();
  t.after(() => env.stop());

  await t.test('默认语言跟随浏览器；切换到日语/英语后界面、数字日期格式与错误说明随之变化并被记住', async () => {
    for (const [locale, want, file] of [['zh-CN', 'zh', '文件'], ['ja-JP', 'ja', 'ファイル'], ['en-GB', 'en', 'File'], ['fr-FR', 'en', 'File']]) {
      const { ctx, page } = await openPage(env, { ctx: { locale } });
      assert.equal(await page.evaluate(() => window.gridcraft.loc), want, locale);
      assert.equal(await page.textContent('.menu-btn[data-menu=file]'), file);
      assert.equal(await page.getAttribute('html', 'lang'), want === 'zh' ? 'zh-CN' : want);
      await ctx.close();
    }
    const { ctx, page, errors } = await openPage(env, { ctx: { locale: 'zh-CN' } });
    assert.match(await page.textContent('#welcome'), /空白表格/);
    await blank(page);
    await enter(page, 'A1', '2024年3月5日'); await enter(page, 'A2', '1234567.891'); await enter(page, 'A3', '=1/0'); await enter(page, 'A4', '¥1,200');
    await clickCell(page, 'A1'); await runAction(page, 'fmtLongDate');
    await clickCell(page, 'A2'); await runAction(page, 'fmtNumber');
    assert.equal(await text(page, 'A1'), '2024年3月5日'); assert.equal(await text(page, 'A2'), '1,234,567.89'); assert.equal(await text(page, 'A4'), '¥1,200.00');
    assert.equal(await page.getAttribute('.tb-btn[data-action=bold]', 'aria-label'), '加粗');
    // 公式错误提示与函数说明为中文
    await clickCell(page, 'B1'); await page.keyboard.type('=SUM(1,'); await page.waitForSelector('.fn-hint');
    assert.equal(await page.textContent('.fn-hint .fn-desc'), '对所有数值求和');
    await page.keyboard.type(')+*'); await page.keyboard.press('Enter');
    await page.waitForSelector('.toast.error');
    assert.match(await page.textContent('.toast.error'), /公式有误/);
    await page.keyboard.press('Escape');
    const p = await cellPoint(page, 'A3'); await page.mouse.move(p.x + 2, p.y); await page.mouse.move(p.x, p.y);
    await page.waitForSelector('#cell-tip:not([hidden])');
    assert.match(await page.textContent('#cell-tip'), /除数为零/);
    // 切到日语
    await page.selectOption('#lang-select', 'ja');
    assert.equal(await page.textContent('.menu-btn[data-menu=edit]'), '編集');
    assert.equal(await page.getAttribute('.tb-btn[data-action=bold]', 'aria-label'), '太字');
    assert.equal(await text(page, 'A1'), '2024年3月5日');
    await enter(page, 'C1', '=TEXT(A1,"dddd")');
    assert.equal(await val(page, 'C1'), '火曜日');
    await clickCell(page, 'C2'); await runAction(page, 'insertSheet');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.name), 'シート2');
    await page.keyboard.press(`${mod}+/`);
    await page.waitForSelector('.dialog');
    assert.match(await page.textContent('.dialog h2'), /キーボードショートカット/);
    assert.match(await page.textContent('.dialog'), /元に戻す/);
    await page.keyboard.press('Escape');
    // 切到英语：短日期按 m/d/yyyy，TEXT 的星期名变英文
    await page.selectOption('#lang-select', 'en');
    await page.evaluate(() => window.gridcraft.switchSheet(window.gridcraft.wb.sheets[0].id));
    await clickCell(page, 'A1'); await runAction(page, 'fmtDate');
    assert.equal(await text(page, 'A1'), '3/5/2024');
    await page.waitForFunction(() => window.gridcraft.sheet.valueAt(0, 2) === 'Tuesday');
    assert.equal(await page.textContent('.menu-btn[data-menu=data]'), 'Data');
    await runAction(page, 'functionList');
    await page.waitForSelector('.dialog .fn-row');
    assert.ok(await page.locator('.dialog .fn-row').count() >= 120);
    await page.fill('.dialog input[type=search]', 'xlook');
    assert.equal(await page.locator('.dialog .fn-row').count(), 1);
    assert.match(await page.textContent('.dialog .fn-row'), /XLOOKUP\(lookup_value.*Finds a value/s);
    await page.keyboard.press('Escape');
    await saved(page);
    await page.goto(env.base);
    await page.waitForSelector('html[data-ready]');
    assert.equal(await page.evaluate(() => window.gridcraft.loc), 'en', '语言选择被记住');
    assert.deepEqual(errors, []); assert.deepEqual(await csp(page), []);
    await ctx.close();
  });

  await t.test('五个模板在三种语言下都能打开、计算无错误并画出图表', async () => {
    const { ctx, page, errors } = await openPage(env);
    for (const lang of ['zh', 'ja', 'en']) {
      for (const id of ['budget', 'sales', 'schedule', 'gradebook', 'loan']) {
        await page.goto(env.base + '?welcome'); await page.waitForSelector('html[data-ready]');
        await page.selectOption('#welcome select', lang);
        await page.click('#tpl-' + id);
        await page.waitForFunction(() => window.gridcraft.doc && !window.gridcraft.pendingCalc && document.querySelectorAll('#grid-overlay .chart svg rect, #grid-overlay .chart svg path, #grid-overlay .chart svg polyline').length > 3); // 图表在公式结果到达后重绘
        const info = await page.evaluate(async () => { const app = window.gridcraft; await app.whenCalculated(); let f = 0, bad = []; app.wb.eachFormula((sh, r, c, s) => { f++; if (s.c && s.c.e) bad.push(s.f + ' → ' + s.c.e); if (s.c === undefined) bad.push(s.f + ' → 未计算'); }); return { f, bad, charts: document.querySelectorAll('#grid-overlay .chart svg rect, #grid-overlay .chart svg path, #grid-overlay .chart svg polyline').length, name: app.doc.name }; });
        assert.deepEqual(info.bad, [], `${lang}/${id}`); assert.ok(info.f >= 8 && info.charts > 3, `${lang}/${id}`);
        if (lang !== 'en') assert.ok(/[^\x00-\x7f]/.test(info.name), `${lang}/${id} 名称应本地化: ${info.name}`);
      }
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  await t.test('图表：创建、随数据实时更新、切换类型、拖动与缩放、导出 SVG/PNG、删除与撤销', async () => {
    const { ctx, page, errors } = await openPage(env);
    await blank(page);
    await fillGrid(page, 'A1', [['Month', 'North', 'South'], ['Jan', 10, 20], ['Feb', 30, 15], ['Mar', 20, 40]]);
    await selectRange(page, 'A1', 'C4');
    await page.click('.tb-btn[data-action=insertChart]');
    await page.waitForSelector('.dialog .chart-preview svg');
    await page.fill('.dialog .field:has-text("Title") input', 'Sales <script>window.__xss=1</script>');
    await page.click('.dialog .btn.primary');
    await page.waitForSelector('#grid-overlay .chart svg');
    const bars = () => page.evaluate(() => [...document.querySelectorAll('#grid-overlay .chart svg rect[rx="1"]')].map((r) => Math.round(Number(r.getAttribute('height')))));
    const b1 = await bars();
    assert.equal(b1.length, 6);
    assert.equal(await page.textContent('#grid-overlay .chart svg text'), 'Sales <script>window.__xss=1</script>');
    assert.equal(await page.locator('#grid-overlay script').count(), 0);
    // 修改数据 → 图表自动重绘
    await enter(page, 'B2', '40');
    await page.waitForFunction((old) => { const h = [...document.querySelectorAll('#grid-overlay .chart svg rect[rx="1"]')].map((r) => Math.round(Number(r.getAttribute('height')))); return h.length === 6 && h[0] !== old; }, b1[0]);
    const b2 = await bars();
    assert.ok(b2[0] > b1[0]);
    // 公式结果变化同样触发重绘
    await enter(page, 'C4', '=B2*2');
    await page.waitForFunction(() => window.gridcraft.sheet.valueAt(3, 2) === 80);
    await page.waitForFunction((old) => JSON.stringify([...document.querySelectorAll('#grid-overlay .chart svg rect[rx="1"]')].map((r) => Math.round(Number(r.getAttribute('height'))))) !== old, JSON.stringify(b2));
    // 拖动与缩放
    const box = await page.locator('#grid-overlay .chart').boundingBox();
    await page.mouse.move(box.x + 60, box.y + 60); await page.mouse.down(); await page.mouse.move(box.x + 120, box.y + 130, { steps: 5 }); await page.mouse.up();
    const spec1 = await page.evaluate(() => window.gridcraft.sheet.charts[0]);
    const box2 = await page.locator('#grid-overlay .chart').boundingBox();
    assert.ok(Math.abs(box2.x - box.x - 60) < 3 && Math.abs(box2.y - box.y - 70) < 3);
    await page.mouse.move(box2.x + box2.width - 4, box2.y + box2.height - 4); await page.mouse.down(); await page.mouse.move(box2.x + box2.width + 76, box2.y + box2.height + 46, { steps: 5 }); await page.mouse.up();
    const spec2 = await page.evaluate(() => window.gridcraft.sheet.charts[0]);
    assert.ok(Math.abs(spec2.w - spec1.w - 80) < 4 && Math.abs(spec2.h - spec1.h - 50) < 4);
    // 各种图表类型都能渲染
    for (const [type, sel] of [['line', 'polyline'], ['area', 'path'], ['pie', 'path'], ['donut', 'path'], ['scatter', 'circle'], ['bar', 'rect[rx="1"]'], ['column', 'rect[rx="1"]']]) {
      await page.evaluate((ty) => window.gridcraft.charts.update(window.gridcraft.sheet.charts[0].id, { type: ty, stacked: ty === 'area' || ty === 'bar' }), type);
      await page.waitForFunction((s) => document.querySelectorAll('#grid-overlay .chart svg ' + s).length > 0, sel);
    }
    // 导出
    await page.locator('#grid-overlay .chart').dblclick();
    await page.waitForSelector('.dialog');
    const [svgDl] = await Promise.all([page.waitForEvent('download'), page.click('.dialog >> text=Export SVG')]);
    const svgFile = path.join(env.tmp, 'c.svg'); await svgDl.saveAs(svgFile);
    const svg = fs.readFileSync(svgFile, 'utf8');
    assert.match(svg, /^<\?xml[^>]*\?>\n<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/); assert.match(svg, /Sales &lt;script&gt;/); assert.ok(!/<script/i.test(svg));
    const [pngDl] = await Promise.all([page.waitForEvent('download'), page.click('.dialog >> text=Export PNG')]);
    const pngFile = path.join(env.tmp, 'c.png'); await pngDl.saveAs(pngFile);
    const png = fs.readFileSync(pngFile);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]); assert.ok(png.length > 3000);
    assert.equal(png.readUInt32BE(16), spec2.w * 2);
    await page.keyboard.press('Escape');
    // 键盘：选中图表后 Delete 删除，撤销恢复
    await page.locator('#grid-overlay .chart').focus();
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('#grid-overlay .chart').count(), 0);
    await page.keyboard.press(`${mod}+Z`);
    await page.waitForSelector('#grid-overlay .chart svg');
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.deepEqual(errors, []); assert.deepEqual(await csp(page), []);
    await ctx.close();
  });

  await t.test('XSS 载荷在单元格、工作表名、批注、文档名、命名区域、筛选菜单、剪贴板 HTML 中全部惰性', async () => {
    const { ctx, page, errors } = await openPage(env);
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
    await blank(page);
    const P = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script><svg onload=window.__xss=3>"\'>';
    const count = () => page.evaluate(() => document.querySelectorAll('img, script, svg[onload], iframe, [onerror], [onload]').length);
    const base = await count();
    await enter(page, 'A1', P); await enter(page, 'A2', '=' + JSON.stringify(P).replace(/\\"/g, '""'));
    await enter(page, 'A3', 'javascript:alert(1)'); await enter(page, 'A4', '=HYPERLINK("javascript:window.__xss=4","click me")');
    assert.equal(await val(page, 'A1'), P); assert.equal(await val(page, 'A4'), 'click me');
    await clickCell(page, 'A1');
    assert.equal(await page.inputValue('#formula-input'), P);
    // 编辑状态下的着色层
    await page.keyboard.press('F2'); await page.keyboard.press('Escape');
    await clickCell(page, 'A2'); await page.keyboard.press('F2');
    assert.equal(await page.locator('#cell-hl img, #formula-hl img, #cell-hl script').count(), 0);
    await page.keyboard.press('Escape');
    // 工作表名（合法字符范围内的载荷）
    await runAction(page, 'renameSheet');
    await page.fill('.dialog input', '<img src=x onerror=__xss=5>');
    await page.click('.dialog .btn.primary');
    assert.equal(await page.textContent('.tab.on .tab-name'), '<img src=x onerror=__xss=5>');
    assert.equal(await page.locator('#sheet-tabs img').count(), 0);
    // 文档名
    await page.fill('#doc-name', P); await page.press('#doc-name', 'Enter');
    // 批注
    await clickCell(page, 'B1'); await runAction(page, 'editComment');
    await page.fill('.dialog textarea', P); await page.click('.dialog .btn.primary');
    const pt = await cellPoint(page, 'B1'); await page.mouse.move(pt.x + 3, pt.y); await page.mouse.move(pt.x, pt.y);
    await page.waitForSelector('#cell-tip:not([hidden])');
    assert.equal(await page.textContent('#cell-tip'), P);
    // 命名区域：非法名称被拒绝
    await runAction(page, 'names');
    await page.fill('.dialog input >> nth=0', '<b>x</b>'); await page.click('.dialog .btn.primary');
    await page.waitForSelector('.toast.error');
    assert.equal(await page.evaluate(() => window.gridcraft.wb.names.size), 0);
    await page.keyboard.press('Escape');
    // 筛选菜单的值列表、数据验证下拉
    await clickCell(page, 'A1'); await runAction(page, 'filterToggle');
    await page.evaluate(() => { const app = window.gridcraft; app.openFilterMenu(0, app.grid.cellRect(0, 0)); });
    await page.waitForSelector('.filter-menu .value-list label');
    assert.equal(await page.locator('.filter-menu img, .filter-menu script').count(), 0);
    await page.keyboard.press('Escape');
    // 剪贴板 HTML（模拟从恶意网页复制）
    // 直接派发带原始 HTML 的 paste 事件：绕过浏览器自身对剪贴板 HTML 的净化，让最原始的载荷到达应用
    await clickCell(page, 'D1');
    await page.evaluate((payload) => { const dt = new DataTransfer(); dt.setData('text/plain', 'x'); dt.setData('text/html', `<table><tr><td>${payload}</td><td><a href="javascript:window.__xss=6">l</a></td></tr></table><img src=x onerror="window.__xss=7">`); document.getElementById('cell-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }, P);
    await page.waitForFunction(() => window.gridcraft.sheet.valueAt(0, 4) === 'l');
    // 查找面板、状态栏、读屏播报
    await page.keyboard.press(`${mod}+F`); await page.fill('#find-panel input', '<img'); await page.press('#find-panel input', 'Enter'); await page.keyboard.press('Escape');
    await saved(page);
    // 文档列表与重新加载
    await runAction(page, 'openDocs');
    await page.waitForSelector('#welcome .doc-row');
    assert.equal(await page.textContent('#welcome .doc-row .doc-name-text'), P.slice(0, 120));
    await page.goto(env.base); await page.waitForSelector('html[data-ready]'); await page.waitForFunction(() => window.gridcraft.doc);
    assert.equal(await page.title().then((x) => typeof x), 'string');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await count(), base, '页面中没有被注入任何 img/script/事件属性元素');
    assert.deepEqual(dialogs, []); assert.deepEqual(errors, []); assert.deepEqual(await csp(page), []);
    await ctx.close();
  });

  await t.test('逐个执行全部可撤销动作与全部对话框：无异常；全部撤销后文档与初始状态完全一致', async () => {
    const { ctx, page, errors } = await openPage(env);
    await blank(page);
    await fillGrid(page, 'A1', [['k', 'v', 'w'], ['b', 2, '=B2*2'], ['a', 5, '=B3*2'], ['c', 1, '=SUM(B2:B4)'], ['', '', ''], ['x', 0.5, '2024-01-05']]);
    await page.evaluate(() => window.gridcraft.whenCalculated());
    await page.evaluate(() => window.gridcraft.history.clear());
    const snap = () => page.evaluate(async () => { const a = window.gridcraft; await a.whenCalculated(); const j = a.wb.toJSON(); delete j.styles; delete j.nextId; const st = (id) => JSON.stringify(a.wb.styles[id] || {}); for (const sh of j.sheets) { for (const row of sh.rows) row[2] = row[2].map((c) => (c && typeof c === 'object' && c.s ? { ...c, s: st(c.s) } : c)); for (const k of ['colS', 'rowS']) if (sh[k]) sh[k] = sh[k].map(([i, id]) => [i, st(id)]); } return JSON.stringify(j); });
    const before = await snap();
    const skip = new Set(['undo', 'redo', 'copy', 'cut', 'paste', 'pasteSpecial', 'find', 'replace', 'editCell', 'numberFormat', 'sortDialog', 'validation', 'condFormat', 'names', 'recalc', 'insertChart', 'editComment', 'autosum', 'renameSheet', 'deleteSheet', 'newDoc', 'openDocs', 'importFile', 'exportXlsx', 'exportCsv', 'exportTsv', 'exportJson', 'saveVersion', 'versionHistory', 'print', 'shortcuts', 'functionList', 'about', 'freeSpace', 'colWidth', 'rowHeight', 'showFormulas', 'toggleGrid', 'zoomIn', 'zoomOut', 'zoomReset', 'toggleTheme', 'selectAll', 'selectRow', 'selectCol', 'nextSheet', 'prevSheet', 'formatPainter', 'insertDate', 'insertTime']);
    const ids = await page.evaluate(() => Object.keys(window.gridcraft.actions).filter((k) => typeof window.gridcraft.actions[k].run === 'function'));
    const run = ids.filter((id) => !skip.has(id));
    assert.ok(run.length >= 70, '可撤销动作数量 ' + run.length);
    for (const id of run) {
      // 每个动作都在相同的选区上执行
      await page.evaluate((i) => { const a = window.gridcraft; a.switchSheet(a.wb.sheets[0].id); a.setSelection([{ r1: 1, c1: 0, r2: 3, c2: 2 }], { r: 1, c: 1 }); const arg = i === 'fontSize' ? 14 : i === 'textColor' || i === 'fillColor' || i === 'sheetColor' ? '#336699' : undefined; a.actions[i].run(arg); }, id);
    }
    await page.evaluate(() => window.gridcraft.whenCalculated());
    const steps = await page.evaluate(() => window.gridcraft.history.undoStack.length);
    assert.ok(steps >= 55, '产生的撤销步数 ' + steps);
    assert.notEqual(await snap(), before);
    // 快速连续撤销到底，再全部重做，再全部撤销
    const after = await snap();
    await page.evaluate(() => { const a = window.gridcraft; while (a.history.canUndo) a.undo(); });
    assert.equal(await snap(), before, '全部撤销后应与初始状态一致');
    await page.evaluate(() => { const a = window.gridcraft; while (a.history.canRedo) a.redo(); });
    assert.equal(await snap(), after, '全部重做后应回到终态');
    for (let i = 0; i < steps; i++) await page.keyboard.press(`${mod}+Z`);
    assert.equal(await snap(), before);
    // 所有会弹出对话框/面板的动作：打开、Tab 走一圈、Esc 关闭，焦点回到网格
    for (const id of ['numberFormat', 'sortDialog', 'validation', 'condFormat', 'names', 'importFile', 'print', 'shortcuts', 'functionList', 'about', 'versionHistory', 'pasteSpecial', 'editComment', 'colWidth', 'rowHeight', 'renameSheet', 'saveVersion', 'exportCsv', 'exportTsv', 'find', 'replace']) {
      await page.evaluate((i) => { const a = window.gridcraft; a.setSelection([{ r1: 0, c1: 0, r2: 3, c2: 2 }], { r: 1, c: 1 }); a.actions[i].run(); }, id);
      await page.waitForSelector('.dialog, #find-panel', { timeout: 5000 });
      assert.ok(await page.evaluate(() => { const d = document.querySelector('.dialog, #find-panel'); return d.contains(document.activeElement); }), id + '：焦点应进入对话框');
      for (let k = 0; k < 4; k++) await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(() => { const d = document.querySelector('.dialog, #find-panel'); return d.contains(document.activeElement); }), id + '：Tab 不应把焦点带出对话框');
      const b = await page.locator('.dialog, #find-panel').first().boundingBox();
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= 1281 && b.y + b.height <= 801, id + '：对话框应完整位于视口内');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.dialog, #find-panel'));
      assert.equal(await page.evaluate(() => document.activeElement.id), 'cell-editor', id + '：关闭后焦点回到网格');
    }
    assert.equal(await snap(), before, '只打开对话框不应改动文档');
    assert.deepEqual(errors, []); assert.deepEqual(await csp(page), []);
    await ctx.close();
  });

  await t.test('手机宽度与触摸：布局不溢出，点按选中、双击编辑、原生滚动、菜单可用', async () => {
    const { ctx, page, errors } = await openPage(env, { ctx: { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '欢迎页无横向溢出');
    await page.tap('#new-blank');
    await page.waitForSelector('#welcome', { state: 'hidden' });
    await page.waitForFunction(() => window.gridcraft.doc);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1 && document.getElementById('grid').getBoundingClientRect().height > 300));
    const p = await cellPoint(page, 'B3');
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForFunction(() => window.gridcraft.sel.active.r === 2 && window.gridcraft.sel.active.c === 1);
    assert.equal(await page.evaluate(() => window.gridcraft.touchMode), true);
    await page.keyboard.type('touch ok'); await page.keyboard.press('Enter');
    assert.equal(await val(page, 'B3'), 'touch ok');
    // 触摸选区手柄：点选 B5（换一个位置，避免与上一次点按合成双击），拖动右下角手柄扩展到 D6
    const p5 = await cellPoint(page, 'B5');
    await page.touchscreen.tap(p5.x, p5.y);
    await page.waitForSelector('.sel-handle[data-handle=br]:not([hidden])');
    const hb = await page.locator('.sel-handle[data-handle=br]').boundingBox();
    const to = await cellPoint(page, 'D6');
    await page.evaluate(([x1, y1, x2, y2]) => { const el = document.querySelector('.sel-handle[data-handle=br]'); const ev = (type, x, y) => el.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true, isPrimary: true })); ev('pointerdown', x1, y1); ev('pointermove', (x1 + x2) / 2, (y1 + y2) / 2); ev('pointermove', x2, y2); ev('pointerup', x2, y2); }, [hb.x + 11, hb.y + 11, to.x, to.y]);
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sel.ranges[0]), { r1: 4, c1: 1, r2: 5, c2: 3 });
    // 点列标选中整列
    const hdr = await page.evaluate(() => { const g = window.gridcraft.grid; const rc = g.cellRect(0, 1); const b = document.getElementById('grid').getBoundingClientRect(); return { x: b.left + rc.x + rc.w / 2, y: b.top + 10 }; });
    await page.touchscreen.tap(hdr.x, hdr.y);
    await page.waitForFunction(() => window.gridcraft.sel.ranges[0].r2 > 1000000);
    // 原生滚动（触摸惯性滚动由浏览器处理，这里验证滚动位置驱动画布）
    await page.evaluate(() => { document.getElementById('grid-scroll').scrollTop = 2200; });
    await page.waitForFunction(() => window.gridcraft.grid.sy >= 2200);
    assert.ok(await page.evaluate(() => window.gridcraft.grid.rowAx.at(window.gridcraft.grid.sy) >= 100));
    // 菜单在窄屏内完整显示
    await page.tap('.menu-btn[data-menu=format]');
    await page.waitForSelector('.popup.menu');
    const mb = await page.locator('.popup.menu').boundingBox();
    assert.ok(mb.x >= 0 && mb.x + mb.width <= 391 && mb.y + mb.height <= 781);
    await page.tap('.menu-item[data-action=bold]');
    // 对话框贴底显示且不超出屏幕
    await runAction(page, 'numberFormat');
    await page.waitForSelector('.dialog');
    const db = await page.locator('.dialog').boundingBox();
    assert.ok(db.width <= 391 && db.y >= 0 && db.y + db.height <= 781);
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  await t.test('冻结窗格、缩放、隐藏行列、打印 DOM、十万行滚动', async () => {
    const { ctx, page, errors } = await openPage(env);
    await blank(page);
    await page.evaluate(() => { const app = window.gridcraft; const N = 100000, W = 6, d = new Array(N * W); for (let i = 0; i < N; i++) { d[i * W] = i + 1; d[i * W + 1] = 'row ' + (i + 1); d[i * W + 2] = i % 97; d[i * W + 3] = { f: `=A${i + 1}+C${i + 1}` }; d[i * W + 4] = i * 1.5; d[i * W + 5] = i % 2 === 0; } app.run('big', (tx) => tx.do({ t: 'block', sh: app.sheet.id, r: 0, c: 0, h: N, w: W, d })); });
    assert.equal(await val(page, 'D100000'), 100000 + 99999 % 97);
    await clickCell(page, 'B2'); await runAction(page, 'freezeAtSelection');
    const y1 = await page.evaluate(() => window.gridcraft.grid.cellRect(0, 0).y);
    await page.evaluate(() => { const sc = document.getElementById('grid-scroll'); sc.scrollTop = sc.scrollHeight; });
    await page.waitForFunction(() => window.gridcraft.grid.sy > 100000);
    await page.evaluate(() => { const sc = document.getElementById('grid-scroll'); sc.scrollTop = sc.scrollHeight; }); // 滚动范围会随位置增长，再滚一次到底
    await page.waitForFunction(() => window.gridcraft.grid.rowAx.at(window.gridcraft.grid.sy + 300) > 99000);
    assert.equal(await page.evaluate(() => window.gridcraft.grid.cellRect(0, 0).y), y1, '冻结行不随滚动移动');
    assert.ok(await page.evaluate(() => window.gridcraft.grid.cellRect(5, 0).y < 0), '非冻结行已滚出');
    // 键盘跳到末尾
    await page.evaluate(() => window.gridcraft.focusGrid());
    await page.keyboard.press(`${mod}+End`);
    assert.equal(await page.inputValue('#name-box'), 'F100000');
    // 缩放
    await page.selectOption('#toolbar select >> nth=2', '150');
    assert.equal(await page.evaluate(() => window.gridcraft.zoom), 1.5);
    await page.waitForFunction(() => document.getElementById('status-zoom').textContent === '150%');
    await runAction(page, 'zoomReset');
    // 隐藏/取消隐藏
    await page.keyboard.press(`${mod}+Home`);
    await selectRange(page, 'C3', 'D4'); await runAction(page, 'hideRows'); await runAction(page, 'hideCols');
    assert.deepEqual(await page.evaluate(() => [[...window.gridcraft.sheet.hidR], [...window.gridcraft.sheet.hidC]]), [[2, 3], [2, 3]]);
    await page.evaluate(() => window.gridcraft.selectCell(1, 1)); await page.keyboard.press('ArrowDown');
    assert.equal(await page.inputValue('#name-box'), 'B5', '方向键跳过隐藏行');
    await runAction(page, 'selectAll'); await runAction(page, 'unhideRows'); await runAction(page, 'unhideCols');
    assert.deepEqual(await page.evaluate(() => [window.gridcraft.sheet.hidR.size, window.gridcraft.sheet.hidC.size]), [0, 0]);
    // 整列选区的状态栏统计（十万行）
    await page.evaluate(() => { const g = window.gridcraft; g.setSelection([{ r1: 0, c1: 0, r2: 1048575, c2: 0 }], { r: 0, c: 0 }); });
    await page.waitForFunction(() => /5,000,050,000/.test(document.getElementById('status-agg').textContent));
    assert.match(await page.textContent('#st-count'), /100000/);
    // 打印：生成打印表格并切换纸张方向
    await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; window.gridcraft.selectCell(0, 0); });
    await runAction(page, 'print');
    await page.waitForSelector('.dialog');
    await page.selectOption('.dialog select >> nth=0', 'custom');
    await page.fill('.dialog input[type=text]', 'A1:D20');
    await page.selectOption('.dialog select >> nth=1', 'landscape');
    await page.check('.dialog label:has-text("headings") input');
    await page.click('.dialog .btn.primary');
    await page.waitForFunction(() => window.__printed === 1);
    assert.equal(await page.locator('#print-root table tbody tr').count(), 20);
    assert.equal(await page.textContent('#print-root table tbody tr:nth-child(2) td:nth-child(3)'), 'row 2');
    assert.equal(await page.getAttribute('#print-landscape', 'media'), 'print'); assert.equal(await page.getAttribute('#print-portrait', 'media'), 'not all');
    assert.deepEqual(errors, []); assert.deepEqual(await csp(page), []);
    await ctx.close();
  });
});
