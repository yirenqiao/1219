// 端到端：核心编辑流程（真实浏览器）
import test from 'node:test';
import assert from 'node:assert/strict';
import { launch, openPage, blank, clickCell, cellPoint, enter, fillGrid, val, formula, text, styleOf, mod, csp, selectRange, runAction, skipReason } from './helper.mjs';

test('核心编辑流程', { skip: skipReason, timeout: 240000 }, async (t) => {
  const env = await launch();
  t.after(() => env.stop());
  const { page, errors } = await openPage(env);
  await blank(page);

  await t.test('键入数值与公式，编辑栏同步，浮点显示干净', async () => {
    await page.keyboard.type('0.1'); await page.keyboard.press('Enter');
    await page.keyboard.type('0.2'); await page.keyboard.press('Enter');
    await page.keyboard.type('=A1+A2'); await page.keyboard.press('Enter');
    await page.keyboard.type('=sum(a1:a3'); await page.keyboard.press('Enter'); // 自动补括号、函数名转大写
    assert.equal(await text(page, 'A3'), '0.3');
    assert.equal(await formula(page, 'A4'), '=SUM(A1:A3)');
    assert.ok(Math.abs(await val(page, 'A4') - 0.6) < 1e-12);
    await clickCell(page, 'A3');
    assert.equal(await page.inputValue('#formula-input'), '=A1+A2');
    assert.equal(await page.inputValue('#name-box'), 'A3');
    // 日期、百分比、货币自动识别并套用格式
    await enter(page, 'C1', '2024-03-05'); await enter(page, 'C2', '45%'); await enter(page, 'C3', '$1,234.5'); await enter(page, 'C4', 'TRUE'); await enter(page, 'C5', "'007");
    assert.equal(await val(page, 'C1'), 45356); assert.equal(await text(page, 'C1'), '3/5/2024');
    assert.equal(await val(page, 'C2'), 0.45); assert.equal(await text(page, 'C2'), '45%');
    assert.equal(await text(page, 'C3'), '$1,234.50'); assert.equal(await val(page, 'C4'), true); assert.equal(await val(page, 'C5'), '007');
  });

  await t.test('语法错误的公式不提交并给出提示；Esc 取消', async () => {
    await clickCell(page, 'E1');
    await page.keyboard.type('=1+*2'); await page.keyboard.press('Enter');
    await page.waitForSelector('.toast.error');
    assert.equal(await page.evaluate(() => window.gridcraft.editor.active), true);
    await page.keyboard.press('Escape');
    assert.equal(await val(page, 'E1'), null);
    await enter(page, 'E1', '=1/0');
    assert.equal(await val(page, 'E1'), '#DIV/0!');
    await enter(page, 'E2', '=E2+1');
    assert.equal(await val(page, 'E2'), '#CIRC!');
    await enter(page, 'E3', '=SEQUENCE(2,2)');
    assert.equal(await val(page, 'F4'), 4);
    await runAction(page, 'clearContents'); await clickCell(page, 'E1'); await selectRange(page, 'E1', 'F4'); await page.keyboard.press('Delete');
    assert.equal(await val(page, 'F4'), null);
  });

  await t.test('自动补全、参数提示、点选引用与 F4 绝对引用', async () => {
    await clickCell(page, 'B1');
    await page.keyboard.type('=VLO');
    await page.waitForSelector('#ac-pop .ac-item');
    assert.match(await page.textContent('#ac-pop .ac-item.on .ac-name'), /VLOOKUP/);
    await page.keyboard.press('Tab');
    assert.equal(await page.inputValue('#cell-editor'), '=VLOOKUP(');
    await page.waitForSelector('.fn-hint');
    assert.match(await page.textContent('.fn-hint .fn-sig b'), /lookup_value/);
    await page.keyboard.press('Escape');
    await clickCell(page, 'B1');
    await page.keyboard.type('=');
    const p = await cellPoint(page, 'A1'); await page.mouse.click(p.x, p.y); // 点选 A1
    assert.equal(await page.inputValue('#cell-editor'), '=A1');
    await page.keyboard.press('F4');
    assert.equal(await page.inputValue('#cell-editor'), '=$A$1');
    await page.keyboard.type('+');
    await page.keyboard.press('ArrowDown'); // 方向键点选：从 B1 向下 → B2
    assert.equal(await page.inputValue('#cell-editor'), '=$A$1+B2');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.inputValue('#cell-editor'), '=$A$1+A2');
    const hl = await page.evaluate(() => window.gridcraft.editor.highlights().length);
    assert.equal(hl, 2);
    await page.keyboard.press('Enter');
    assert.ok(Math.abs(await val(page, 'B1') - 0.3) < 1e-12);
    await clickCell(page, 'B1'); await page.keyboard.press('Delete');
  });

  await t.test('填充柄：数字序列、星期、公式', async () => {
    await runAction(page, 'insertSheet');
    await fillGrid(page, 'A1', [[1, 'Mon', '=A1*2'], [2, 'Tue', '=A2*2']]);
    await selectRange(page, 'A1', 'C2');
    const h = await page.evaluate(() => { const g = window.gridcraft.grid; const f = g.fillHandleRect(); const b = document.getElementById('grid').getBoundingClientRect(); return { x: b.left + f.x, y: b.top + f.y }; });
    const to = await cellPoint(page, 'C6');
    await page.mouse.move(h.x, h.y); await page.mouse.down(); await page.mouse.move(h.x, h.y + 30, { steps: 3 }); await page.mouse.move(to.x, to.y, { steps: 4 }); await page.mouse.up();
    assert.equal(await val(page, 'A6'), 6); assert.equal(await val(page, 'B6'), 'Sat'); assert.equal(await formula(page, 'C6'), '=A6*2'); assert.equal(await val(page, 'C6'), 12);
  });

  await t.test('复制粘贴（系统剪贴板 TSV+HTML）、剪切移动、选择性粘贴', async () => {
    await selectRange(page, 'A1', 'C2');
    await page.keyboard.press(`${mod}+C`);
    const clip = await page.evaluate(async () => { const items = await navigator.clipboard.read(); const out = {}; for (const it of items) for (const ty of it.types) out[ty] = await (await it.getType(ty)).text(); return out; });
    assert.equal(clip['text/plain'], '1\tMon\t2\n2\tTue\t4');
    assert.match(clip['text/html'], /<table[^>]*>(<tbody>)?<tr><td>1<\/td><td>Mon<\/td>/); // 浏览器读取时可能补上 tbody
    await clickCell(page, 'E1');
    await page.keyboard.press(`${mod}+V`);
    assert.equal(await val(page, 'F2'), 'Tue'); assert.equal(await formula(page, 'G2'), '=E2*2'); assert.equal(await val(page, 'G2'), 4);
    // 外部内容（模拟从 Excel/Sheets 复制）：HTML 表格
    await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob(['x\ty\n3\t4'], { type: 'text/plain' }), 'text/html': new Blob(['<meta charset="utf-8"><table><tr><td>名前</td><td><b>y</b></td></tr><tr><td>3</td><td>=A1+10</td></tr></table>'], { type: 'text/html' }) })]));
    await clickCell(page, 'I1');
    await page.keyboard.press(`${mod}+V`);
    assert.equal(await val(page, 'I1'), '名前'); assert.equal(await val(page, 'I2'), 3); assert.equal(await val(page, 'J2'), 11);
    // 纯文本 TSV，带引号与换行
    await page.evaluate(() => navigator.clipboard.writeText('a\t"multi\nline"\n5%\t2024/1/2'));
    await clickCell(page, 'L1');
    await page.keyboard.press(`${mod}+V`);
    assert.equal(await val(page, 'M1'), 'multi\nline'); assert.equal(await val(page, 'L2'), 0.05); assert.equal(await text(page, 'M2'), '1/2/2024');
    // 剪切 → 粘贴：公式引用跟随
    await enter(page, 'A10', '=A1+A2');
    await selectRange(page, 'A1', 'A2');
    await page.keyboard.press(`${mod}+X`);
    await clickCell(page, 'A20');
    await page.keyboard.press(`${mod}+V`);
    assert.equal(await val(page, 'A1'), null); assert.equal(await val(page, 'A21'), 2); assert.equal(await formula(page, 'A10'), '=A20+A21'); assert.equal(await val(page, 'A10'), 3);
    await page.keyboard.press(`${mod}+Z`);
    assert.equal(await val(page, 'A1'), 1); assert.equal(await formula(page, 'A10'), '=A1+A2');
    // 选择性粘贴：仅值 + 转置
    await selectRange(page, 'A1', 'C2');
    await page.keyboard.press(`${mod}+C`);
    await clickCell(page, 'E10');
    await page.keyboard.press(`${mod}+Shift+V`);
    await page.waitForSelector('.dialog');
    await page.check('.dialog input[type=checkbox]');
    await page.click('.dialog .btn.primary');
    await page.waitForFunction(() => window.gridcraft.sheet.valueAt(11, 4) !== null);
    assert.equal(await val(page, 'E12'), 2); assert.equal(await formula(page, 'E12'), null); assert.equal(await val(page, 'F10'), 2); assert.equal(await val(page, 'E11'), 'Mon');
  });

  await t.test('撤销/重做（键盘），多步连续', async () => {
    await clickCell(page, 'A30');
    for (let i = 0; i < 12; i++) { await page.keyboard.type(String(i)); await page.keyboard.press('Enter'); }
    assert.equal(await val(page, 'A41'), 11);
    for (let i = 0; i < 12; i++) await page.keyboard.press(`${mod}+Z`);
    assert.equal(await val(page, 'A30'), null); assert.equal(await val(page, 'A41'), null);
    for (let i = 0; i < 5; i++) await page.keyboard.press(`${mod}+Y`);
    assert.equal(await val(page, 'A34'), 4); assert.equal(await val(page, 'A35'), null);
    for (let i = 0; i < 5; i++) await page.keyboard.press(`${mod}+Z`);
    assert.equal(await val(page, 'A30'), null);
  });

  await t.test('插入/删除行列会调整公式引用，撤销复原', async () => {
    await runAction(page, 'insertSheet');
    await fillGrid(page, 'A1', [[10], [20], [30], ['=SUM(A1:A3)']]);
    await enter(page, 'C1', '=A3*2');
    await clickCell(page, 'A2');
    await runAction(page, 'insertRowAbove');
    assert.equal(await formula(page, 'A5'), '=SUM(A1:A4)'); assert.equal(await formula(page, 'C1'), '=A4*2'); assert.equal(await val(page, 'A5'), 60); assert.equal(await val(page, 'C1'), 60);
    await enter(page, 'A2', '5');
    assert.equal(await val(page, 'A5'), 65);
    await clickCell(page, 'A1');
    await runAction(page, 'insertColLeft');
    assert.equal(await formula(page, 'B5'), '=SUM(B1:B4)'); assert.equal(await formula(page, 'D1'), '=B4*2');
    await clickCell(page, 'B4');
    await runAction(page, 'deleteRows');
    assert.equal(await formula(page, 'D1'), '=#REF!*2'); assert.equal(await val(page, 'D1'), '#REF!'); assert.equal(await val(page, 'B4'), 35);
    await page.keyboard.press(`${mod}+Z`); await page.keyboard.press(`${mod}+Z`);
    assert.equal(await formula(page, 'C1'), '=A4*2'); assert.equal(await val(page, 'A5'), 65);
    // 右键菜单插入行
    const p = await cellPoint(page, 'A1'); await page.mouse.click(p.x, p.y, { button: 'right' });
    await page.click('.menu-item[data-action=insertRowBelow]');
    assert.equal(await formula(page, 'A6'), '=SUM(A1:A5)');
  });

  await t.test('排序与筛选', async () => {
    await runAction(page, 'insertSheet');
    await fillGrid(page, 'A1', [['Name', 'Dept', 'Score'], ['Dan', 'Ops', 71], ['Amy', 'Dev', 95], ['Cat', 'Dev', 62], ['Bob', 'Ops', 88], ['Eve', 'QA', 79]]);
    await clickCell(page, 'C3');
    await page.click('.tb-btn[data-action=sortDesc]');
    assert.deepEqual(await page.evaluate(() => [1, 2, 3, 4, 5].map((r) => window.gridcraft.sheet.valueAt(r, 0))), ['Amy', 'Bob', 'Eve', 'Dan', 'Cat']);
    assert.equal(await val(page, 'A1'), 'Name');
    // 自定义多关键字排序
    await runAction(page, 'sortDialog');
    await page.waitForSelector('.dialog .level');
    await page.selectOption('.dialog .level select >> nth=0', '1');
    await page.click('.dialog .btn.small >> text=Add sort level');
    await page.selectOption('.dialog .level >> nth=1 >> select >> nth=0', '0');
    await page.click('.dialog .btn.primary');
    assert.deepEqual(await page.evaluate(() => [1, 2, 3, 4, 5].map((r) => window.gridcraft.sheet.valueAt(r, 0))), ['Amy', 'Cat', 'Bob', 'Dan', 'Eve']);
    // 筛选：按值
    await clickCell(page, 'A1');
    await page.click('.tb-btn[data-action=filterToggle]');
    await enter(page, 'E1', '=SUBTOTAL(9,C2:C6)');
    assert.equal(await val(page, 'E1'), 395);
    const hdr = await cellPoint(page, 'B1', 0.93, 0.7);
    await page.mouse.click(hdr.x, hdr.y);
    await page.waitForSelector('.filter-menu');
    await page.click('.filter-menu >> text=Clear all');
    await page.check('.filter-menu .value-list label:has-text("Dev") input');
    await page.click('#filter-ok');
    assert.deepEqual(await page.evaluate(() => [...window.gridcraft.sheet.filtR].sort()), [3, 4, 5]);
    assert.equal(await val(page, 'E1'), 157);
    await page.waitForFunction(() => /3 rows hidden/.test(document.getElementById('status-info').textContent));
    // 再加条件：分数 > 70
    const h2 = await cellPoint(page, 'C1', 0.93, 0.7);
    await page.mouse.click(h2.x, h2.y);
    await page.waitForSelector('.filter-menu');
    await page.selectOption('.filter-menu select', 'gt');
    await page.fill('.filter-menu input[type=text] >> nth=0', '70');
    await page.click('#filter-ok');
    assert.deepEqual(await page.evaluate(() => [...window.gridcraft.sheet.filtR].sort()), [2, 3, 4, 5]);
    await page.click('.tb-btn[data-action=filterToggle]');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.filtR.size), 0);
    assert.equal(await val(page, 'E1'), 395);
  });

  await t.test('格式：粗体/颜色/对齐/数字格式/边框/合并/条件格式/格式刷', async () => {
    await selectRange(page, 'A1', 'C1');
    await page.keyboard.press(`${mod}+B`);
    await page.click('.tb-btn[data-action=alignCenter]');
    await page.click('.tb-btn[data-action=fillColor]');
    await page.click('.palette .swatch[title="#ffff00"]');
    await page.click('.tb-btn[data-action=textColor]');
    await page.click('.palette .swatch[title="#ff0000"]');
    assert.deepEqual(await styleOf(page, 'B1'), { al: 'center', b: true, bg: '#ffff00', fc: '#ff0000' });
    assert.equal(await page.getAttribute('.tb-btn[data-action=bold]', 'aria-pressed'), 'true');
    await selectRange(page, 'C2', 'C6');
    await page.selectOption('#toolbar select.wide', 'fmtUSD');
    assert.equal(await text(page, 'C2'), '$95.00');
    await page.click('.tb-btn[data-action=decDec]');
    assert.equal(await text(page, 'C2'), '$95.0');
    await page.click('.tb-btn[data-action=borders]');
    await page.click('.borders .border-kinds button >> nth=0');
    assert.deepEqual((await styleOf(page, 'C3')).bd, { t: 'thin #000000', b: 'thin #000000', l: 'thin #000000', r: 'thin #000000' });
    await page.selectOption('#toolbar select >> nth=0', '18');
    assert.equal((await styleOf(page, 'C2')).fs, 18);
    // 自定义数字格式对话框
    await page.keyboard.press(`${mod}+1`);
    await page.waitForSelector('.dialog');
    await page.fill('.dialog input[type=text]', '0.0 "pts"');
    assert.equal(await page.textContent('.dialog .preview'), '95.0 pts');
    await page.click('.dialog .btn.primary');
    assert.equal(await text(page, 'C2'), '95.0 pts');
    // 合并
    await selectRange(page, 'A8', 'C9');
    await page.click('.tb-btn[data-action=mergeToggle]');
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sheet.merges), [{ r1: 7, c1: 0, r2: 8, c2: 2 }]);
    await page.click('.tb-btn[data-action=mergeToggle]');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.merges.length), 0);
    // 条件格式：色阶
    await selectRange(page, 'C2', 'C6');
    await runAction(page, 'condFormat');
    await page.waitForSelector('.dialog');
    await page.selectOption('.dialog .field select >> nth=0', 'scale');
    await page.click('.dialog .btn.primary');
    await page.click('.dialog .dialog-foot .btn >> text=Close');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.cf[0].type), 'scale');
    // 格式刷：把 A1 的格式刷到 E3
    await clickCell(page, 'A1');
    await page.click('.tb-btn[data-action=formatPainter]');
    await clickCell(page, 'E3');
    assert.equal((await styleOf(page, 'E3')).bg, '#ffff00');
    // 画布确实画出了黄色背景
    const px = await page.evaluate(() => { const g = window.gridcraft.grid; const rc = g.cellRect(0, 1); const d = g.ctx.getImageData(Math.round((rc.x + 4) * devicePixelRatio), Math.round((rc.y + 4) * devicePixelRatio), 1, 1).data; return [d[0], d[1], d[2]]; });
    assert.deepEqual(px, [255, 255, 0]);
  });

  await t.test('数据验证（下拉列表、数值范围）与批注、命名区域', async () => {
    await runAction(page, 'insertSheet');
    await selectRange(page, 'A1', 'A5');
    await runAction(page, 'validation');
    await page.waitForSelector('.dialog');
    await page.fill('.dialog input[type=text] >> nth=0', 'Red, Green, Blue');
    await page.click('.dialog .btn.primary');
    await clickCell(page, 'A1');
    await page.keyboard.type('Purple'); await page.keyboard.press('Enter');
    await page.waitForSelector('.toast.error');
    await page.keyboard.press('Escape');
    assert.equal(await val(page, 'A1'), null);
    await clickCell(page, 'A1');
    await page.keyboard.press('Alt+ArrowDown');
    await page.waitForSelector('.popup.menu [role=option]');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    assert.equal(await val(page, 'A1'), 'Green');
    await clickCell(page, 'B1');
    await runAction(page, 'validation');
    await page.selectOption('.dialog select >> nth=0', 'number');
    await page.fill('.dialog input[type=number] >> nth=0', '1'); await page.fill('.dialog input[type=number] >> nth=1', '10');
    await page.click('.dialog .btn.primary');
    await clickCell(page, 'B1'); await page.keyboard.type('11'); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.gridcraft.editor.active), true);
    await page.keyboard.press('Escape');
    await enter(page, 'B1', '7');
    assert.equal(await val(page, 'B1'), 7);
    // 批注
    await clickCell(page, 'B1');
    await page.keyboard.press('Shift+F2');
    await page.fill('.dialog textarea', 'needs review <img src=x onerror=alert(1)>');
    await page.click('.dialog .btn.primary');
    const p = await cellPoint(page, 'B1'); await page.mouse.move(p.x + 1, p.y + 1); await page.mouse.move(p.x, p.y);
    await page.waitForSelector('#cell-tip:not([hidden])');
    assert.match(await page.textContent('#cell-tip'), /needs review <img/);
    assert.equal(await page.locator('#cell-tip img').count(), 0);
    // 名称框定义名称并在公式中使用
    await enter(page, 'D1', '5'); await enter(page, 'D2', '6');
    await selectRange(page, 'D1', 'D2');
    await page.fill('#name-box', 'Pair'); await page.press('#name-box', 'Enter');
    await enter(page, 'E1', '=SUM(Pair)*2');
    assert.equal(await val(page, 'E1'), 22);
    await page.fill('#name-box', 'Pair'); await page.press('#name-box', 'Enter');
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sel.ranges[0]), { r1: 0, c1: 3, r2: 1, c2: 3 });
  });

  await t.test('查找与替换（含正则、跨工作表）', async () => {
    await runAction(page, 'insertSheet');
    await fillGrid(page, 'A1', [['apple pie', 'Banana'], ['APPLE tart', 'cherry 42'], ['=LEN("apple")', 'x']]);
    await page.keyboard.press(`${mod}+H`);
    await page.fill('#find-panel input >> nth=0', 'apple');
    await page.press('#find-panel input >> nth=0', 'Enter');
    assert.match(await page.textContent('.find-status'), /A[12]$/);
    await page.fill('#find-panel input >> nth=1', 'pear');
    await page.click('#find-panel >> text=Replace all');
    assert.equal(await val(page, 'A1'), 'pear pie'); assert.equal(await val(page, 'A2'), 'pear tart'); assert.equal(await val(page, 'A3'), 5);
    await page.check('#find-panel label:has-text("Regular expression") input');
    await page.fill('#find-panel input >> nth=0', '(\\w+) (\\d+)');
    await page.fill('#find-panel input >> nth=1', '$2-$1');
    await page.click('#find-panel >> text=Replace all');
    assert.equal(await val(page, 'B2'), '42-cherry');
    await page.fill('#find-panel input >> nth=0', '(unclosed');
    await page.press('#find-panel input >> nth=0', 'Enter');
    assert.match(await page.textContent('.find-status'), /Invalid regular expression/);
    await page.uncheck('#find-panel label:has-text("Regular expression") input');
    await page.check('#find-panel label:has-text("All sheets") input');
    await page.fill('#find-panel input >> nth=0', 'Green');
    await page.press('#find-panel input >> nth=0', 'Enter');
    assert.match(await page.textContent('.find-status'), /!A1$/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#find-panel').count(), 0);
  });

  await t.test('纯键盘操作：导航、扩选、跳转、菜单、工作表切换', async () => {
    await runAction(page, 'insertSheet');
    await page.evaluate(() => window.gridcraft.focusGrid());
    await page.keyboard.type('a'); await page.keyboard.press('Tab'); await page.keyboard.type('b'); await page.keyboard.press('Tab'); await page.keyboard.type('c'); await page.keyboard.press('Enter');
    await page.keyboard.press(`${mod}+Home`);
    assert.equal(await page.inputValue('#name-box'), 'A1');
    await page.keyboard.press(`${mod}+ArrowRight`);
    assert.equal(await page.inputValue('#name-box'), 'C1');
    await page.keyboard.press('Shift+ArrowLeft'); await page.keyboard.press('Shift+ArrowDown');
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sel.ranges[0]), { r1: 0, c1: 1, r2: 1, c2: 2 });
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('PageDown');
    assert.ok(await page.evaluate(() => window.gridcraft.sel.active.r) > 10);
    await page.keyboard.press(`${mod}+ArrowDown`);
    assert.equal(await page.evaluate(() => window.gridcraft.sel.active.r), 1048575);
    await page.keyboard.press(`${mod}+Home`);
    await page.keyboard.press('F2'); await page.keyboard.type('!'); await page.keyboard.press('Enter');
    assert.equal(await val(page, 'A1'), 'a!');
    // Alt+E 打开“编辑”菜单，方向键选择“撤销”，回车执行
    await page.keyboard.press('Alt+E');
    await page.waitForSelector('.popup.menu');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'undo');
    await page.keyboard.press('Enter');
    assert.equal(await val(page, 'A1'), 'a');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'cell-editor');
    // Shift+F10 右键菜单，Esc 关闭后焦点回到网格
    await page.keyboard.press('Shift+F10');
    await page.waitForSelector('.popup.menu');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'cell-editor');
    const before = await page.evaluate(() => window.gridcraft.sheet.name);
    await page.keyboard.press(`${mod}+PageUp`);
    assert.notEqual(await page.evaluate(() => window.gridcraft.sheet.name), before);
    // 读屏播报与 ARIA
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => /^[A-Z]+\d+ /.test(document.getElementById('live').textContent));
    assert.equal(await page.getAttribute('#a11y-grid', 'role'), 'grid');
    assert.match(await page.getAttribute('#cell-editor', 'aria-label'), /^[A-Z]+\d+ /);
    assert.equal(await page.getAttribute('#a11y-cell', 'aria-colindex'), String(await page.evaluate(() => window.gridcraft.sel.active.c + 1)));
  });

  await t.test('输入法组合输入（中文/日文）：组合期间不提交，确定后写入单元格', async () => {
    await runAction(page, 'insertSheet');
    await page.evaluate(() => window.gridcraft.focusGrid());
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
    assert.equal(await page.evaluate(() => window.gridcraft.editor.active), true, '组合开始即进入编辑');
    assert.equal(await page.evaluate(() => window.gridcraft.editor.composing), true);
    // 组合期间的回车（isComposing / keyCode 229）不得提交
    await page.evaluate(() => { const ta = document.getElementById('cell-editor'); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })); });
    assert.equal(await page.evaluate(() => window.gridcraft.editor.active), true);
    assert.equal(await val(page, 'A1'), null);
    await cdp.send('Input.insertText', { text: '日本語' });
    assert.equal(await page.inputValue('#cell-editor'), '日本語');
    assert.equal(await page.inputValue('#formula-input'), '日本語');
    await cdp.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
    await cdp.send('Input.insertText', { text: '中文' });
    await page.keyboard.press('Enter');
    assert.equal(await val(page, 'A1'), '日本語中文');
    assert.equal(await page.evaluate(() => window.gridcraft.sel.active.r), 1);
    // 再次从非编辑状态直接开始组合（第二个单元格），并用 Tab 确认
    await cdp.send('Input.imeSetComposition', { text: 'ｋ', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '漢字' });
    await page.keyboard.press('Tab');
    assert.equal(await val(page, 'A2'), '漢字');
    assert.equal(await page.inputValue('#cell-editor'), '');
  });

  await t.test('多重选区（Ctrl+点击）、整行整列、拖动调整列宽、双击自动适应、状态栏统计', async () => {
    await runAction(page, 'insertSheet');
    await fillGrid(page, 'A1', [[1, 2, 'a rather long piece of text'], [3, 4, 'x'], [5, 6, 'y']]);
    await clickCell(page, 'A1');
    const b2 = await cellPoint(page, 'B2'), a3 = await cellPoint(page, 'A3');
    await page.keyboard.down(mod); await page.mouse.click(b2.x, b2.y); await page.mouse.click(a3.x, a3.y); await page.keyboard.up(mod);
    assert.equal(await page.evaluate(() => window.gridcraft.sel.ranges.length), 3);
    await page.waitForFunction(() => /Sum: 10/.test(document.getElementById('status-agg').textContent));
    assert.match(await page.textContent('#status-agg'), /Average: 3\.33.*Count: 3/);
    await page.keyboard.press(`${mod}+B`);
    assert.deepEqual(await page.evaluate(() => { const a = window.gridcraft; return [[0, 0], [1, 1], [2, 0], [0, 1]].map(([r, c]) => !!(a.wb.styles[a.sheet.styleAt(r, c)] || {}).b); }), [true, true, true, false]);
    // 点列标选整列，Shift+点击扩展；点行号选整行
    const hdr = async (r, c, k) => page.evaluate(([rr, cc, kind]) => { const g = window.gridcraft.grid; const rc = g.cellRect(rr, cc); const b = document.getElementById('grid').getBoundingClientRect(); return kind === 'col' ? { x: b.left + rc.x + rc.w / 2, y: b.top + 10 } : { x: b.left + 10, y: b.top + rc.y + rc.h / 2 }; }, [r, c, k]);
    const hB = await hdr(0, 1, 'col'), hC = await hdr(0, 2, 'col');
    await page.mouse.click(hB.x, hB.y); await page.keyboard.down('Shift'); await page.mouse.click(hC.x, hC.y); await page.keyboard.up('Shift');
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sel.ranges[0]), { r1: 0, r2: 1048575, c1: 1, c2: 2 });
    await page.waitForFunction(() => /Sum: 12/.test(document.getElementById('status-agg').textContent));
    const h2 = await hdr(1, 0, 'row'); await page.mouse.click(h2.x, h2.y);
    assert.deepEqual(await page.evaluate(() => window.gridcraft.sel.ranges[0]), { r1: 1, r2: 1, c1: 0, c2: 16383 });
    // 拖动 A 列右边界加宽 60px
    const edge = await page.evaluate(() => { const g = window.gridcraft.grid; const rc = g.cellRect(0, 0); const b = document.getElementById('grid').getBoundingClientRect(); return { x: b.left + rc.x + rc.w - 1, y: b.top + 10 }; });
    await page.mouse.move(edge.x, edge.y); await page.mouse.down(); await page.mouse.move(edge.x + 30, edge.y, { steps: 3 }); await page.mouse.move(edge.x + 60, edge.y, { steps: 3 }); await page.mouse.up();
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.colW.get(0)), 148);
    // 双击 C 列右边界：按内容自动适应
    const edgeC = await page.evaluate(() => { const g = window.gridcraft.grid; const rc = g.cellRect(0, 2); const b = document.getElementById('grid').getBoundingClientRect(); return { x: b.left + rc.x + rc.w - 1, y: b.top + 10 }; });
    await page.mouse.dblclick(edgeC.x, edgeC.y);
    const w = await page.evaluate(() => window.gridcraft.sheet.colW.get(2));
    assert.ok(w > 150 && w < 320, 'C 列自动适应后的宽度 ' + w);
    await page.keyboard.press(`${mod}+Z`);
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.colW.get(2)), undefined);
  });

  await t.test('工作表标签：重命名（公式跟随）、复制、颜色、移动、删除并撤销', async () => {
    const n0 = await page.evaluate(() => window.gridcraft.wb.sheets.length);
    await runAction(page, 'insertSheet');
    await page.evaluate(() => { const a = window.gridcraft; a.run('n', (tx) => tx.do({ t: 'meta', sh: a.sheet.id, k: 'name', v: 'Src' })); });
    await enter(page, 'A1', '7');
    await runAction(page, 'insertSheet');
    await enter(page, 'A1', '=Src!A1*6');
    assert.equal(await val(page, 'A1'), 42);
    await page.click('.tab:has-text("Src")');
    await page.dblclick('.tab.on');
    await page.fill('.dialog input', 'My Source');
    await page.click('.dialog .btn.primary');
    assert.equal(await page.textContent('.tab.on .tab-name'), 'My Source');
    await page.evaluate(() => window.gridcraft.actions.nextSheet.run());
    assert.equal(await formula(page, 'A1'), "='My Source'!A1*6"); assert.equal(await val(page, 'A1'), 42);
    // 非法名称被拒绝
    await runAction(page, 'renameSheet'); await page.fill('.dialog input', 'bad/name'); await page.click('.dialog .btn.primary');
    await page.waitForSelector('.toast.error');
    assert.notEqual(await page.evaluate(() => window.gridcraft.sheet.name), 'bad/name');
    // 右键菜单：复制工作表、设置颜色、左移
    await page.click('.tab:has-text("My Source")', { button: 'right' });
    await page.click('.menu-item[data-action=duplicateSheet]');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.name), 'My Source copy'); assert.equal(await val(page, 'A1'), 7);
    await runAction(page, 'sheetColor', '#ff0000');
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.color), '#ff0000');
    const idx = await page.evaluate(() => window.gridcraft.wb.sheets.indexOf(window.gridcraft.sheet));
    await runAction(page, 'sheetLeft');
    assert.equal(await page.evaluate(() => window.gridcraft.wb.sheets.indexOf(window.gridcraft.sheet)), idx - 1);
    // 删除被引用的工作表 → #REF!；撤销后恢复
    await page.click('.tab:has-text("My Source"):not(:has-text("copy"))');
    await runAction(page, 'deleteSheet');
    await page.click('.dialog .btn.primary');
    await page.waitForFunction((n) => window.gridcraft.wb.sheets.length === n + 2, n0);
    await page.evaluate(() => { const a = window.gridcraft; a.switchSheet(a.wb.sheets.find((s) => { const x = s.get(0, 0); return x && x.f; }).id); });
    assert.equal(await val(page, 'A1'), '#REF!');
    await page.keyboard.press(`${mod}+Z`);
    assert.equal(await page.evaluate(() => window.gridcraft.wb.sheets.length), n0 + 3);
    assert.equal(await page.evaluate(() => window.gridcraft.sheet.name), 'My Source', '撤销后回到被恢复的工作表');
    await page.evaluate(() => { const a = window.gridcraft; a.switchSheet(a.wb.sheets.find((s) => { const x = s.get(0, 0); return x && x.f; }).id); });
    assert.equal(await formula(page, 'A1'), "='My Source'!A1*6"); assert.equal(await val(page, 'A1'), 42);
  });

  await t.test('自定义公式的数据验证、下划线/自动换行、Ctrl+D 向下填充、自动求和', async () => {
    await runAction(page, 'insertSheet');
    await selectRange(page, 'A1', 'A3');
    await runAction(page, 'validation');
    await page.selectOption('.dialog select >> nth=0', 'custom');
    await page.fill('.dialog .field:has-text("Formula") input', '=AND(ISNUMBER(A1),MOD(A1,2)=0)');
    await page.click('.dialog .btn.primary');
    await clickCell(page, 'A1'); await page.keyboard.type('3'); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.gridcraft.editor.active), true, '奇数被拒绝');
    await page.keyboard.press('Escape');
    await enter(page, 'A1', '4'); await enter(page, 'A2', '10');
    assert.equal(await val(page, 'A1'), 4);
    await clickCell(page, 'A3');
    await page.keyboard.press('Alt+=');
    assert.equal(await page.inputValue('#cell-editor'), '=SUM(A1:A2)');
    await page.keyboard.press('Enter');
    assert.equal(await val(page, 'A3'), 14);
    await enter(page, 'B1', '=A1*10');
    await selectRange(page, 'B1', 'B3');
    await page.keyboard.press(`${mod}+D`);
    assert.equal(await formula(page, 'B3'), '=A3*10'); assert.equal(await val(page, 'B3'), 140);
    await page.keyboard.press(`${mod}+U`); await runAction(page, 'wrap');
    const st = await styleOf(page, 'B2');
    assert.equal(st.u, true); assert.equal(st.wr, true);
  });

  await t.test('大字号撑高行（可一步撤销，手动行高不变）；中文长文本延伸到右侧空单元格', async () => {
    await runAction(page, 'insertSheet');
    await enter(page, 'A1', '年度销售报表（单位：千）'); await enter(page, 'A3', '手动'); await clickCell(page, 'A1');
    const inkInB1 = () => page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const g = window.gridcraft.grid, cv = g.ctx.canvas, k = cv.width / cv.clientWidth;
      const x = g.hw + g.colAx.pos(1), h = g.rowAx.size(0);
      const d = g.ctx.getImageData((x + 4) * k, (g.hh + 3) * k, 30 * k, (h - 6) * k).data;
      let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300) n++;
      return n;
    });
    const rowH = (r) => page.evaluate((i) => window.gridcraft.grid.rowAx.size(i), r);
    await page.evaluate(() => { const a = window.gridcraft; a.run('h', (tx) => tx.do({ t: 'rc', sh: a.sheet.id, k: 'rowH', idx: [2], val: 25 })); });
    const h0 = await rowH(0);
    await selectRange(page, 'A1', 'A3'); await runAction(page, 'fontSize', 16);
    assert.ok(await rowH(0) >= 30); assert.equal(await rowH(2), 25);
    assert.ok(await inkInB1() > 20, '标题应延伸到 B1');
    await page.keyboard.press(`${mod}+Z`);
    assert.equal(await rowH(0), h0); assert.notEqual((await styleOf(page, 'A1')).fs, 16);
  });

  await t.test('全程没有控制台错误、未捕获异常、CSP 违规或对外请求', async () => {
    assert.deepEqual(errors, []);
    assert.deepEqual(await csp(page), []);
  });
});
