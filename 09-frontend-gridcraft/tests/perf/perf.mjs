// 性能测量脚本（不是断言测试）：node tests/perf/perf.mjs  —— 结果以 JSON 打印，可贴入 README。
// 测量项：首次/二次加载、十万行表滚动帧率、十万个级联公式的重算、50 MB CSV 打开、粘贴一百万单元格、内存占用。
import fs from 'node:fs';
import path from 'node:path';
import { launch, openPage, blank, hasPlaywright } from '../e2e/helper.mjs';

if (!hasPlaywright) { console.log('Playwright 未安装，无法测量'); process.exit(0); }
const env = await launch();
const out = { date: new Date().toISOString().slice(0, 10), node: process.version, note: 'headless Chromium (Playwright)，软件渲染；数值随机器而异' };
const mb = (n) => Math.round(n / 1048576 * 10) / 10;
try {
  // ---- 加载
  {
    const ctx = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(env.base + '?welcome'); await page.waitForSelector('html[data-ready]');
    const read = () => page.evaluate(() => { const nav = performance.getEntriesByType('navigation')[0]; const res = performance.getEntriesByType('resource'); return { readyMs: Math.round(performance.getEntriesByName('gridcraft-ready')[0].startTime), domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd), requests: res.length + 1, transferKB: Math.round((res.reduce((a, r) => a + (r.transferSize || 0), 0) + nav.transferSize) / 1024) }; });
    out.loadCold = await read();
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.waitForFunction(async () => { const k = await caches.keys(); return k.length && (await (await caches.open(k[0])).keys()).length >= 50; });
    await page.goto(env.base + '?welcome'); await page.waitForSelector('html[data-ready]');
    out.loadWarmServiceWorker = await read();
    await ctx.close();
  }
  const { ctx, page } = await openPage(env, { ctx: { viewport: { width: 1440, height: 900 } } });
  const cdp = await ctx.newCDPSession(page);
  await blank(page);
  const heap = async () => { await cdp.send('HeapProfiler.collectGarbage').catch(() => {}); const m = await cdp.send('Performance.getMetrics').catch(() => null); const used = m ? m.metrics.find((x) => x.name === 'JSHeapUsedSize').value : 0; const w = await page.evaluate(() => window.gridcraft.workerStats()); return { mainHeapMB: mb(used), workerHeapMB: w.heap ? mb(w.heap) : null }; };
  await cdp.send('Performance.enable');
  out.memoryEmptyDoc = await heap();

  // ---- 100,000 行 × 500 列：前 10 列全满，另有 1% 的行铺满 500 列（共约 150 万单元格）
  {
    const t0 = Date.now();
    await page.evaluate(() => {
      const app = window.gridcraft, N = 100000;
      app.run('fill', (tx) => {
        for (let start = 0; start < N; start += 20000) { const d = new Array(20000 * 10); for (let i = 0; i < 20000; i++) { const r = start + i; for (let c = 0; c < 10; c++) d[i * 10 + c] = c === 1 ? 'Item ' + r : c === 9 ? { f: `=A${r + 1}+C${r + 1}` } : (r * (c + 3)) % 1000 / 8; } tx.do({ t: 'block', sh: app.sheet.id, r: start, c: 0, h: 20000, w: 10, d }); }
        for (let r = 0; r < N; r += 100) { const d = new Array(490); for (let c = 0; c < 490; c++) d[c] = (r + c) % 500; tx.do({ t: 'block', sh: app.sheet.id, r, c: 10, h: 1, w: 490, d }); }
      });
    });
    await page.evaluate(() => window.gridcraft.whenCalculated());
    out.build100kx500 = { ms: Date.now() - t0, cells: await page.evaluate(() => { let n = 0; for (const row of window.gridcraft.sheet.rows) if (row) for (const s of row) if (s !== undefined) n++; return n; }), extent: await page.evaluate(() => window.gridcraft.sheet.extent()) };
    const scroll = (axis, step) => page.evaluate(([ax, st]) => new Promise((resolve) => {
      const sc = document.getElementById('grid-scroll'), g = window.gridcraft.grid;
      sc.scrollTop = 0; sc.scrollLeft = 0;
      let frames = 0, maxGap = 0, last = performance.now(); const start = last, d0 = g.frames; const gaps = [];
      const tick = () => { const now = performance.now(); const gap = now - last; gaps.push(gap); maxGap = Math.max(maxGap, gap); last = now; frames++; if (ax === 'y') sc.scrollTop += st; else sc.scrollLeft += st; if (now - start < 4000) requestAnimationFrame(tick); else { gaps.sort((a, b) => a - b); resolve({ fps: Math.round(frames / (now - start) * 1000 * 10) / 10, canvasDraws: g.frames - d0, maxFrameGapMs: Math.round(maxGap), p95FrameGapMs: Math.round(gaps[Math.floor(gaps.length * 0.95)]), scrolledTo: ax === 'y' ? g.rowAx.at(g.sy) : g.colAx.at(g.sx) }); } };
      requestAnimationFrame(tick);
    }), [axis, step]);
    out.scrollVertical100kRows = await scroll('y', 660);
    out.scrollHorizontal500Cols = await scroll('x', 264);
    // 回到左上角（可见区域约 36 行 × 15 列全是数据）再测单帧绘制耗时
    out.drawOneDenseFrameMs = await page.evaluate(() => { const g = window.gridcraft.grid; g.setScroll(0, 0); g.draw(); const t = performance.now(); for (let i = 0; i < 100; i++) g.draw(); return Math.round((performance.now() - t) / 100 * 100) / 100; });
    out.memory100kx500 = await heap();
  }

  // ---- 十万个级联公式：B(n) = B(n-1) + A(n)，修改 A1 使全部重算
  {
    await page.evaluate(() => window.gridcraft.actions.insertSheet.run());
    await page.evaluate(() => { const app = window.gridcraft, N = 100000, d = new Array(N * 2); for (let i = 0; i < N; i++) { d[i * 2] = i + 1; d[i * 2 + 1] = { f: i === 0 ? '=A1' : `=B${i}+A${i + 1}` }; } app.run('chain', (tx) => tx.do({ t: 'block', sh: app.sheet.id, r: 0, c: 0, h: N, w: 2, d })); });
    const t0 = Date.now();
    await page.evaluate(() => window.gridcraft.whenCalculated());
    const first = { roundTripMs: Date.now() - t0, workerMs: Math.round(await page.evaluate(() => window.gridcraft.perf.lastCalcMs)) };
    const runs = [];
    for (let k = 0; k < 5; k++) {
      const r = await page.evaluate(async (v) => { const app = window.gridcraft; let gap = 0, last = performance.now(), stop = false; const tick = () => { const n = performance.now(); gap = Math.max(gap, n - last); last = n; if (!stop) requestAnimationFrame(tick); }; requestAnimationFrame(tick); const t = performance.now(); app.commitCell(app.sheet, 0, 0, String(v)); await app.whenCalculated(); const ms = performance.now() - t; stop = true; return { ms: Math.round(ms), workerMs: Math.round(app.perf.lastCalcMs), maxMainThreadGapMs: Math.round(gap), last: app.sheet.valueAt(99999, 1) }; }, 100 + k);
      runs.push(r);
    }
    out.recalc100kDependentFormulas = { firstBuildAndCalc: first, incremental: runs, check: runs[4].last === 5000050000 + 103 };
  }

  // ---- 粘贴一百万单元格（1000 × 1000 的 TSV）
  {
    await page.evaluate(() => window.gridcraft.actions.insertSheet.run());
    out.paste1MCells = await page.evaluate(async () => { const rows = []; for (let r = 0; r < 1000; r++) { const row = new Array(1000); for (let c = 0; c < 1000; c++) row[c] = r * 1000 + c; rows.push(row.join('\t')); } const text = rows.join('\n'); const dt = new DataTransfer(); dt.setData('text/plain', text); const t = performance.now(); document.getElementById('cell-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); const ms = performance.now() - t; const app = window.gridcraft; const t2 = performance.now(); app.undo(); const undoMs = performance.now() - t2; app.redo(); return { textMB: Math.round(text.length / 1048576 * 10) / 10, pasteMs: Math.round(ms), undoMs: Math.round(undoMs), lastCell: app.sheet.valueAt(999, 999) }; });
    await page.evaluate(() => window.gridcraft.whenCalculated());
  }

  // ---- 50 MB CSV
  {
    const file = path.join(env.tmp, 'big50.csv');
    const fd = fs.openSync(file, 'w');
    let buf = 'order_id,customer,region,product,quantity,unit_price,order_date,status\n', rows = 0;
    const regions = ['华东', '関東', 'North America', 'EMEA', '华南'], status = ['shipped', 'pending', 'returned'];
    while (fs.fstatSync(fd).size + buf.length < 50 * 1024 * 1024) {
      for (let i = 0; i < 20000; i++) { rows++; buf += `${1000000 + rows},Customer ${rows % 48211},${regions[rows % 5]},"Widget, model ${rows % 300}",${1 + rows % 40},${(rows % 9000) / 100 + 5},2024-${String(1 + rows % 12).padStart(2, '0')}-${String(1 + rows % 28).padStart(2, '0')},${status[rows % 3]}\n`; }
      fs.writeSync(fd, buf); buf = '';
    }
    fs.closeSync(fd);
    const sizeMB = mb(fs.statSync(file).size);
    await page.evaluate(() => { window.__gap = 0; let last = performance.now(); const tick = () => { const n = performance.now(); window.__gap = Math.max(window.__gap, n - last); last = n; window.__raf = requestAnimationFrame(tick); }; tick(); });
    const before = await page.evaluate(() => window.gridcraft.doc.id);
    const t0 = Date.now();
    await page.evaluate(() => window.gridcraft.actions.importFile.run());
    await page.setInputFiles('.dialog input[type=file]', file);
    await page.click('.dialog .btn.primary');
    await page.waitForFunction((b) => window.gridcraft.doc && window.gridcraft.doc.id !== b && !document.querySelector('.dialog-backdrop'), before, { timeout: 600000 });
    const openMs = Date.now() - t0;
    const gap = await page.evaluate(() => { cancelAnimationFrame(window.__raf); return Math.round(window.__gap); });
    const info = await page.evaluate(() => { const sh = window.gridcraft.sheet; return { rows: sh.rows.length, cols: sh.maxC + 1, sample: [sh.valueAt(1, 0), sh.valueAt(1, 2), sh.valueAt(1, 3), sh.valueAt(sh.rows.length - 1, 0)] }; });
    const t1 = Date.now();
    await page.evaluate(() => { const app = window.gridcraft; app.commitCell(app.sheet, 0, 9, '=SUM(E:E)'); app.commitCell(app.sheet, 1, 9, '=COUNTIF(H:H,"shipped")'); return app.whenCalculated(); });
    const sumMs = Date.now() - t1;
    const t2 = Date.now();
    await page.waitForFunction(() => { const a = window.gridcraft; return !a.dirty.size && !a.saving; }, null, { timeout: 600000 });
    out.csv50MB = { fileMB: sizeMB, rows: info.rows, cols: info.cols, cells: info.rows * info.cols, openMs, maxMainThreadGapMs: gap, sumAndCountifOverWholeColumnsMs: sumMs, autosaveToIndexedDbMs: Date.now() - t2, values: [await page.evaluate(() => window.gridcraft.sheet.valueAt(0, 9)), await page.evaluate(() => window.gridcraft.sheet.valueAt(1, 9))], expectedRows: rows + 1, sample: info.sample, memory: await heap() };
    out.scrollAfterCsv = await page.evaluate(() => new Promise((resolve) => { const sc = document.getElementById('grid-scroll'); let frames = 0; const start = performance.now(); const tick = () => { frames++; sc.scrollTop += 2200; const now = performance.now(); if (now - start < 3000) requestAnimationFrame(tick); else resolve({ fps: Math.round(frames / (now - start) * 10000) / 10 }); }; requestAnimationFrame(tick); }));
  }
  // ---- 重新打开刚才那份大文档（从 IndexedDB 读取）
  {
    const t0 = Date.now();
    await page.goto(env.base);
    await page.waitForSelector('html[data-ready]');
    await page.waitForFunction(() => window.gridcraft.doc && window.gridcraft.sheet.rows.length > 600000 && !window.gridcraft.pendingCalc, null, { timeout: 600000 });
    out.reopen50MBDocFromIndexedDb = { ms: Date.now() - t0, rows: await page.evaluate(() => window.gridcraft.sheet.rows.length), sum: await page.evaluate(() => window.gridcraft.sheet.valueAt(0, 9)) };
  }
  await ctx.close();
} finally { await env.stop(); }
console.log(JSON.stringify(out, null, 2));
