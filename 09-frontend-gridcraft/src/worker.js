// 后台 Worker：持有工作簿镜像与计算引擎。负责公式重算、文件导入（CSV/TSV/XLSX/JSON，流式分块）与导出，保证主线程不卡顿。
import { Workbook, applyOp } from './core/model.js';
import { Engine } from './core/formula/engine.js';
import { setParseLocale, parseInput } from './core/parseinput.js';
import { writeXlsx, readXlsx } from './core/xlsx.js';
import { parseDoc, serializeDoc } from './core/docformat.js';
import { CsvParser, detectEncoding, detectDelimiter, toCsv } from './core/csv.js';
import { formatValue, isDateFormat, generalText } from './core/numfmt.js';
import { isErr } from './core/values.js';
import { MAX_ROWS, MAX_COLS } from './core/refs.js';
import { saveDoc, loadDoc, addVersion } from './ui/storage.js';

let wb = null, eng = null, locale = 'en', seq = 0, timer = 0, gen = 0;
let failSaves = false; // 故障注入（仅测试用）：模拟存储配额耗尽
const BATCH = 4000;

function schedule() { if (!timer) timer = setTimeout(run, 0); }
function run() {
  timer = 0;
  if (!eng) return;
  const t0 = performance.now();
  const res = eng.recalc();
  postMessage({ type: 'values', seq, gen, full: res.full, sheets: res.sheets, ms: performance.now() - t0 });
}
function adopt(newWb, s, g) { wb = newWb; eng = new Engine(wb, locale); seq = s; gen = g; run(); }

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'load': locale = m.locale || locale; setParseLocale(locale); adopt(Workbook.fromJSON(m.doc), m.seq, m.gen); break;
      case 'ops': if (wb) { for (const op of m.ops) applyOp(wb, op, false); seq = m.seq; schedule(); } break;
      case 'locale': locale = m.locale; setParseLocale(locale); if (eng) { eng.setLocale(locale); schedule(); } break;
      case 'recalc': if (eng) { eng.fullDirty = true; schedule(); } break;
      case 'dump': if (eng) { seq = m.seq; eng.recalc(); const res = eng.collect(true); postMessage({ type: 'values', seq, gen, full: true, sheets: res.sheets, ms: 0 }); } break; // 主线程索要全部公式结果
      case 'stats': postMessage({ type: 'exported', id: m.id, buffer: { heap: self.performance && performance.memory ? performance.memory.usedJSHeapSize : null, formulas: eng ? countFormulas() : 0 } }); break; // 诊断信息（性能测试用）
      case 'save': await doSave(m); break;
      case 'version': flushCalc(); await addVersion(m.docId, m.label, wb, m.auto); postMessage({ type: 'exported', id: m.id, buffer: true }); break;
      case 'open': await doOpen(m); break;
      case 'faultInjection': failSaves = !!m.quota; break;
      case 'export': await doExport(m); break;
      case 'import': await doImport(m); break;
      default: break;
    }
  } catch (err) {
    const text = (err && err.name && err.name !== 'Error' ? err.name + ': ' : '') + String((err && err.message) || err);
    postMessage({ type: m.type === 'import' || m.type === 'open' ? 'importError' : m.id !== undefined ? 'exported' : 'error', id: m.id, error: text });
  }
};

/** 若有尚未执行的重算，立即执行（保存/导出前保证缓存值最新） */
function flushCalc() { if (timer) { clearTimeout(timer); run(); } }

// ---------------------------------------------------------------- 保存与打开（IndexedDB 读写都在 Worker 中进行）
async function doSave(m) {
  flushCalc();
  if (failSaves) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  const dirty = m.dirty ? new Map(m.dirty.map(([k, v]) => [k, { all: v.all, chunks: new Set(v.chunks) }])) : null;
  await saveDoc(m.info, wb, dirty, m.seq); // saveDoc 在第一次 await 之前就完成了序列化，快照与 m.seq 严格对应
  postMessage({ type: 'exported', id: m.id, buffer: true });
}
async function doOpen(m) {
  const res = await loadDoc(m.docId);
  if (!res) { postMessage({ type: 'importError', id: m.id, error: 'msg.docMissing' }); return; }
  sendWorkbook(m.id, res.wb, [], res.info.name, { info: res.info, seq: res.seq, replayed: res.replayed });
  adopt(res.wb, res.seq + 1, m.gen);
}

function countFormulas() { let n = 0; wb.eachFormula(() => { n++; }); return n; }

// ---------------------------------------------------------------- 导出
async function doExport(m) {
  let buffer;
  if (m.kind === 'xlsx') buffer = (await writeXlsx(wb, locale)).buffer;
  else if (m.kind === 'json') buffer = new TextEncoder().encode(JSON.stringify(serializeDoc(wb, { name: m.name }))).buffer;
  else {
    const sh = wb.sheetById(m.sheetId) || wb.sheets[0];
    const delim = m.kind === 'tsv' ? '\t' : ',';
    const ext = sh.extent();
    const parts = ['\ufeff']; // UTF-8 BOM：让 Excel 正确识别编码
    let chunk = [];
    for (let r = 0; r < ext.rows; r++) {
      const row = [];
      let last = -1;
      for (let c = 0; c < ext.cols; c++) {
        const v = sh.valueAt(r, c);
        if (v === null) { row.push(''); continue; }
        last = c;
        if (typeof v === 'number') { const nf = (wb.styles[sh.styleAt(r, c)] || {}).nf; row.push({ t: nf && isDateFormat(nf) ? formatValue(v, nf, locale).text : generalText(v) }); }
        else if (typeof v === 'boolean') row.push({ t: v ? 'TRUE' : 'FALSE' });
        else if (isErr(v)) row.push({ t: v.e });
        else row.push(String(v));
      }
      row.length = last + 1;
      chunk.push(row);
      if (chunk.length >= 5000) { parts.push(toCsv(chunk, delim, m.guard)); chunk = []; }
    }
    parts.push(toCsv(chunk, delim, m.guard));
    buffer = await new Blob(parts).arrayBuffer();
  }
  postMessage({ type: 'exported', id: m.id, buffer }, [buffer]);
}

// ---------------------------------------------------------------- 导入
function sendWorkbook(id, nw, warnings, name, extra) {
  const j = nw.toJSON();
  postMessage({ type: 'importStart', id, name, extra, head: { styles: j.styles, names: j.names, nextId: j.nextId, sheets: nw.sheets.map((s) => s.metaJSON()) } });
  j.sheets.forEach((s, si) => {
    for (let i = 0; i < s.rows.length; i += BATCH) postMessage({ type: 'importRows', id, sheet: si, rows: s.rows.slice(i, i + BATCH) });
  });
  postMessage({ type: 'importDone', id, warnings });
}

async function doImport(m) {
  const file = m.file, name = m.name || 'import';
  const kind = m.kind || (/\.xlsx$/i.test(name) ? 'xlsx' : /\.(json|gridcraft)$/i.test(name) ? 'json' : /\.(tsv|tab)$/i.test(name) ? 'tsv' : 'csv');
  if (kind === 'xlsx') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { wb: nw, warnings } = await readXlsx(bytes, locale, (a, b) => postMessage({ type: 'importProgress', id: m.id, pct: Math.round(a / b * 90) }));
    sendWorkbook(m.id, nw, warnings, name);
    adopt(nw, m.seq, m.gen);
    return;
  }
  if (kind === 'json') {
    if (file.size > 600 * 1024 * 1024) throw new Error('err.fileTooLarge');
    const nw = parseDoc(JSON.parse(await file.text()));
    sendWorkbook(m.id, nw, [], name);
    adopt(nw, m.seq, m.gen);
    return;
  }
  // CSV / TSV：流式解码 + 解析，分批发给主线程，自身同时建立镜像
  const nw = new Workbook();
  const sh = nw.addSheet(m.sheetName || 'Sheet1');
  const warnings = [];
  const reader = file.stream().getReader();
  let decoder = null, parser = null, r = 0, read = 0, batch = [], started = false, lastPct = -1;
  const styleFor = new Map();
  const conv = (s) => {
    if (s === '') return null;
    const c0 = s.charCodeAt(0);
    // 快速路径：普通数字（前导零和超长数字保留为文本，避免编号/邮编被破坏）
    if ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 46) {
      if (/^-?\d+(\.\d+)?$/.test(s)) {
        if ((s.length > 1 && c0 === 48 && s[1] !== '.') || s.replace(/[-.]/g, '').length > 15) return s;
        return Number(s);
      }
    } else if (c0 > 127 || (c0 >= 65 && c0 <= 122 && s.length > 5 && !/^(true|false)$/i.test(s) && !/^[A-Za-z]{3,9}\.? \d/.test(s))) return s;
    if (c0 === 61 && !m.formulas) return s; // 默认不把 = 开头的内容当公式执行
    const p = parseInput(s, locale);
    if (p.f !== undefined) return { f: p.f };
    if (p.nf) { let sid = styleFor.get(p.nf); if (sid === undefined) { sid = nw.styleId({ nf: p.nf }); styleFor.set(p.nf, sid); } return { v: p.v, s: sid }; }
    return p.v;
  };
  const start = () => { started = true; postMessage({ type: 'importStart', id: m.id, name, head: { styles: [{}], names: [], nextId: nw.nextId, sheets: [sh.metaJSON()] }, streaming: true }); };
  const flush = () => { if (batch.length) { postMessage({ type: 'importRows', id: m.id, sheet: 0, rows: batch }); batch = []; } };
  const take = (rows) => {
    for (const row of rows) {
      if (r >= MAX_ROWS) { if (!warnings.includes('warn.truncated')) warnings.push('warn.truncated'); return; }
      if (row.length) {
        const n = Math.min(row.length, MAX_COLS);
        if (row.length > MAX_COLS && !warnings.includes('warn.truncated')) warnings.push('warn.truncated');
        const out = new Array(n);
        for (let c = 0; c < n; c++) out[c] = conv(row[c]);
        const x = [r, 0, out];
        sh.loadRow(x);
        batch.push(x);
        if (batch.length >= BATCH) flush();
      }
      r++;
    }
  };
  let pending = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.length;
    if (!decoder) {
      // 攒够样本再探测编码
      pending.push(value);
      const have = pending.reduce((a, b) => a + b.length, 0);
      if (have < 262144 && read < file.size) continue;
      const head = new Uint8Array(have);
      let o = 0; for (const p of pending) { head.set(p, o); o += p.length; }
      pending = null;
      const encName = m.encoding || detectEncoding(head);
      decoder = new TextDecoder(encName);
      const text = decoder.decode(head, { stream: true });
      parser = new CsvParser(m.delimiter || (kind === 'tsv' ? '\t' : detectDelimiter(text.slice(0, 65536))));
      start();
      postMessage({ type: 'importInfo', id: m.id, encoding: encName });
      take(parser.push(text));
    } else take(parser.push(decoder.decode(value, { stream: true })));
    const pct = Math.round(read / Math.max(1, file.size) * 100);
    if (pct !== lastPct) { lastPct = pct; postMessage({ type: 'importProgress', id: m.id, pct, rows: r }); }
  }
  if (!decoder) { decoder = new TextDecoder('utf-8'); parser = new CsvParser(m.delimiter || ','); start(); }
  take(parser.push(decoder.decode()));
  take(parser.end());
  if (!started) start();
  flush();
  // 新出现的样式（日期/百分比等）补发给主线程
  postMessage({ type: 'importDone', id: m.id, warnings, styles: nw.styles, rows: r });
  nw.newStyles = nw.styles.length;
  adopt(nw, m.seq, m.gen);
}
