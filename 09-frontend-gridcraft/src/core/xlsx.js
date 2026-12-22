// XLSX 读写（从零实现）：值、公式（含共享公式）、共享字符串、基础样式与数字格式、多工作表、列宽行高、合并单元格、冻结窗格、命名区域
import { zip, unzip } from './zip.js';
import { parseXml, parseAttrs, decodeXml, escapeXml } from './xml.js';
import { Workbook, Sheet, slotFormula, slotStyle, DEFAULT_COL_W, DEFAULT_ROW_H } from './model.js';
import { cellName, colName, parseA1, parseRangeA1, rangeName, MAX_ROWS, MAX_COLS } from './refs.js';
import { resolveFormat } from './numfmt.js';
import { shiftFormula } from './refadjust.js';
import { isErr } from './values.js';
import { parseDateText } from './parseinput.js';

const BUILTIN_FMT = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '"$"#,##0;-"$"#,##0', 6: '"$"#,##0;[Red]-"$"#,##0', 7: '"$"#,##0.00;-"$"#,##0.00', 8: '"$"#,##0.00;[Red]-"$"#,##0.00',
  9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: '@date', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM',
  20: 'h:mm', 21: '@time', 22: '@datetime', 37: '#,##0;-#,##0', 38: '#,##0;[Red]-#,##0', 39: '#,##0.00;-#,##0.00', 40: '#,##0.00;[Red]-#,##0.00',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss', 48: '##0.0E+0', 49: '@',
};
const FMT_TO_ID = { General: 0, 0: 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10, '0.00E+00': 11, '@date': 14, 'h:mm': 20, '@time': 21, '@datetime': 22, '@': 49 };
// 需要 _xlfn. 前缀才能被 Excel 识别的“新”函数
const XLFN = new Set(['XLOOKUP', 'XMATCH', 'IFS', 'SWITCH', 'TEXTJOIN', 'CONCAT', 'MAXIFS', 'MINIFS', 'SEQUENCE', 'UNIQUE', 'SORTBY', 'TEXTBEFORE', 'TEXTAFTER', 'TEXTSPLIT',
  'ISOWEEKNUM', 'DAYS', 'UNICHAR', 'UNICODE', 'NUMBERVALUE', 'CEILING.MATH', 'FLOOR.MATH', 'XOR', 'IFNA', 'ISFORMULA', 'STDEV.S', 'STDEV.P', 'VAR.S', 'VAR.P', 'MODE.SNGL', 'RANK.EQ', 'PERCENTILE.INC', 'QUARTILE.INC']);
const XLWS = new Set(['FILTER', 'SORT']);
const INDEXED = ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff', '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff'];
const enc = new TextEncoder();
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const argb = (c) => 'FF' + String(c).replace('#', '').toUpperCase().padStart(6, '0').slice(0, 6);

function fileFormula(f) {
  // 去掉前导 =，并为新函数加上文件格式要求的前缀（字符串字面量内不处理）
  return f.slice(1).replace(/"(?:[^"]|"")*"|([A-Za-z][A-Za-z0-9.]*)(?=\()/g, (m, name) => {
    if (!name) return m;
    const u = name.toUpperCase();
    return XLFN.has(u) ? '_xlfn.' + u : XLWS.has(u) ? '_xlfn._xlws.' + u : m;
  });
}

// ---------------------------------------------------------------- 写
/** 工作簿 → XLSX 字节 */
export async function writeXlsx(wb, loc = 'en') {
  const sst = new Map(); const sstList = [];
  const str = (s) => { let i = sst.get(s); if (i === undefined) { i = sstList.length; sst.set(s, i); sstList.push(s); } return i; };
  // 样式表
  const fonts = ['<font><sz val="11"/><name val="Calibri"/></font>'], fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'], numFmts = new Map(), xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const idx = (list, xml) => { let i = list.indexOf(xml); if (i < 0) { i = list.length; list.push(xml); } return i; };
  const xfOf = new Map([[0, 0]]);
  const xf = (sid) => {
    let x = xfOf.get(sid);
    if (x !== undefined) return x;
    const st = wb.styles[sid] || {};
    let font = '<font>';
    if (st.b) font += '<b/>'; if (st.i) font += '<i/>'; if (st.st) font += '<strike/>'; if (st.u) font += '<u/>';
    font += `<sz val="${Number(st.fs) || 11}"/>`;
    if (st.fc) font += `<color rgb="${argb(st.fc)}"/>`;
    font += '<name val="Calibri"/></font>';
    const fontId = idx(fonts, font);
    const fillId = st.bg ? idx(fills, `<fill><patternFill patternType="solid"><fgColor rgb="${argb(st.bg)}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    let borderId = 0;
    if (st.bd) {
      const side = (tag, v) => { if (!v) return `<${tag}/>`; const [style, color] = String(v).split(' '); return `<${tag} style="${/^(thin|medium|thick|dashed|dotted|double)$/.test(style) ? style : 'thin'}"><color rgb="${argb(color || '#000000')}"/></${tag}>`; };
      borderId = idx(borders, `<border>${side('left', st.bd.l)}${side('right', st.bd.r)}${side('top', st.bd.t)}${side('bottom', st.bd.b)}<diagonal/></border>`);
    }
    let fmtId = 0;
    if (st.nf && st.nf !== 'General') {
      if (FMT_TO_ID[st.nf] !== undefined) fmtId = FMT_TO_ID[st.nf];
      else { const code = resolveFormat(st.nf, loc); fmtId = numFmts.get(code); if (fmtId === undefined) { fmtId = 164 + numFmts.size; numFmts.set(code, fmtId); } }
    }
    let al = '';
    if (st.al || st.va || st.wr) al = `<alignment${st.al ? ` horizontal="${st.al}"` : ''}${st.va ? ` vertical="${st.va === 'middle' ? 'center' : st.va}"` : ''}${st.wr ? ' wrapText="1"' : ''}/>`;
    const xml = `<xf numFmtId="${fmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${fmtId ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${borderId ? ' applyBorder="1"' : ''}${al ? ' applyAlignment="1">' + al + '</xf>' : '/>'}`;
    x = xfs.length; xfs.push(xml); xfOf.set(sid, x);
    return x;
  };

  const files = [];
  const sheetXml = (sh) => {
    const out = [HEAD, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'];
    if (sh.color) out.push(`<sheetPr><tabColor rgb="${argb(sh.color)}"/></sheetPr>`);
    const ext = sh.extent();
    out.push(`<dimension ref="${ext.rows && ext.cols ? 'A1:' + cellName(Math.max(0, sh.rows.length - 1), Math.max(0, sh.maxC)) : 'A1'}"/>`);
    const fz = sh.freeze || { r: 0, c: 0 };
    if (fz.r || fz.c) {
      out.push(`<sheetViews><sheetView workbookViewId="0"><pane${fz.c ? ` xSplit="${fz.c}"` : ''}${fz.r ? ` ySplit="${fz.r}"` : ''} topLeftCell="${cellName(fz.r, fz.c)}" activePane="${fz.r && fz.c ? 'bottomRight' : fz.r ? 'bottomLeft' : 'topRight'}" state="frozen"/></sheetView></sheetViews>`);
    } else out.push('<sheetViews><sheetView workbookViewId="0"/></sheetViews>');
    out.push(`<sheetFormatPr defaultRowHeight="${DEFAULT_ROW_H * 0.75}"/>`);
    const colKeys = new Set([...sh.colW.keys(), ...sh.hidC, ...sh.colS.keys()]);
    if (colKeys.size) {
      out.push('<cols>');
      for (const c of [...colKeys].sort((a, b) => a - b)) {
        const w = sh.colW.get(c);
        out.push(`<col min="${c + 1}" max="${c + 1}" width="${(((w ?? DEFAULT_COL_W) - 5) / 7).toFixed(2)}"${w !== undefined ? ' customWidth="1"' : ''}${sh.hidC.has(c) ? ' hidden="1"' : ''}${sh.colS.get(c) ? ` style="${xf(sh.colS.get(c))}"` : ''}/>`);
      }
      out.push('</cols>');
    }
    out.push('<sheetData>');
    const metaRows = [...new Set([...sh.rowH.keys(), ...sh.hidR, ...sh.filtR, ...sh.rowS.keys()])].filter((r) => r >= sh.rows.length || !sh.rows[r]).sort((a, b) => a - b);
    let mi = 0;
    const rowOpen = (r) => {
      const h = sh.rowH.get(r), rs = sh.rowS.get(r);
      return `<row r="${r + 1}"${h !== undefined ? ` ht="${h * 0.75}" customHeight="1"` : ''}${sh.hidR.has(r) || sh.filtR.has(r) ? ' hidden="1"' : ''}${rs ? ` s="${xf(rs)}" customFormat="1"` : ''}>`;
    };
    for (let r = 0; r < sh.rows.length; r++) {
      const row = sh.rows[r];
      if (!row) continue;
      while (mi < metaRows.length && metaRows[mi] < r) out.push(rowOpen(metaRows[mi++]) + '</row>');
      let cells = '';
      for (let c = 0; c < row.length; c++) {
        const s = row[c];
        if (s === undefined || s === null) continue;
        const ref = colName(c) + (r + 1);
        const sid = slotStyle(s) || sh.rowS.get(r) || sh.colS.get(c) || 0;
        const sa = sid ? ` s="${xf(sid)}"` : '';
        const f = slotFormula(s);
        const v = f !== undefined ? (s.c ?? null) : (typeof s === 'object' ? s.v ?? null : s);
        const fx = f !== undefined ? `<f>${escapeXml(fileFormula(f))}</f>` : '';
        if (v === null) { if (fx || sa) cells += `<c r="${ref}"${sa}>${fx}</c>`; }
        else if (typeof v === 'number') cells += `<c r="${ref}"${sa}>${fx}<v>${v}</v></c>`;
        else if (typeof v === 'boolean') cells += `<c r="${ref}"${sa} t="b">${fx}<v>${v ? 1 : 0}</v></c>`;
        else if (isErr(v)) cells += `<c r="${ref}"${sa} t="e">${fx}<v>${/^#(CIRC|ERROR)/.test(v.e) ? '#VALUE!' : escapeXml(v.e)}</v></c>`;
        else if (f !== undefined) cells += `<c r="${ref}"${sa} t="str">${fx}<v>${escapeXml(v)}</v></c>`;
        else cells += `<c r="${ref}"${sa} t="s"><v>${str(String(v))}</v></c>`;
      }
      if (cells || sh.rowH.has(r) || sh.hidR.has(r) || sh.filtR.has(r) || sh.rowS.has(r)) out.push(rowOpen(r) + cells + '</row>');
    }
    while (mi < metaRows.length) out.push(rowOpen(metaRows[mi++]) + '</row>');
    out.push('</sheetData>');
    if (sh.filter) out.push(`<autoFilter ref="${rangeName(sh.filter.range)}"/>`);
    if (sh.merges.length) out.push(`<mergeCells count="${sh.merges.length}">` + sh.merges.map((m) => `<mergeCell ref="${rangeName(m)}"/>`).join('') + '</mergeCells>');
    out.push('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>');
    if (sh.print && sh.print.landscape) out.push('<pageSetup orientation="landscape"/>');
    out.push('</worksheet>');
    return out.join('');
  };
  wb.sheets.forEach((sh, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(sheetXml(sh)) }));

  const names = [...wb.names.values()].filter((n) => /^[\p{L}_\\][\p{L}\p{N}_.]*$/u.test(n.name));
  const wbXml = HEAD + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>'
    + wb.sheets.map((sh, i) => `<sheet name="${escapeXml(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets>'
    + (names.length ? '<definedNames>' + names.map((n) => `<definedName name="${escapeXml(n.name)}">${escapeXml(n.ref.replace(/^=/, ''))}</definedName>`).join('') + '</definedNames>' : '')
    + '</workbook>';
  const n = wb.sheets.length;
  const rels = HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + wb.sheets.map((sh, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + `<Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  const styles = HEAD + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + (numFmts.size ? `<numFmts count="${numFmts.size}">` + [...numFmts].map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`).join('') + '</numFmts>' : '')
    + `<fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="${borders.length}">${borders.join('')}</borders>`
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const sstXml = HEAD + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sstList.length}" uniqueCount="${sstList.length}">`
    + sstList.map((s) => `<si><t${/^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : ''}>${escapeXml(s)}</t></si>`).join('') + '</sst>';
  const ct = HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + wb.sheets.map((sh, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>';
  const rootRels = HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  files.unshift(
    { name: '[Content_Types].xml', data: enc.encode(ct) }, { name: '_rels/.rels', data: enc.encode(rootRels) },
    { name: 'xl/workbook.xml', data: enc.encode(wbXml) }, { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(rels) },
    { name: 'xl/styles.xml', data: enc.encode(styles) }, { name: 'xl/sharedStrings.xml', data: enc.encode(sstXml) },
  );
  return zip(files);
}

// ---------------------------------------------------------------- 读
const MAX_CELLS = 6000000;
const MAX_SST_CHARS = 300 * 1024 * 1024;

function color(a) {
  if (a.rgb && /^[0-9a-fA-F]{6,8}$/.test(a.rgb)) return '#' + a.rgb.slice(-6).toLowerCase();
  if (a.indexed !== undefined && INDEXED[+a.indexed]) return INDEXED[+a.indexed];
  return undefined; // 主题色无法在不解析主题的情况下还原，忽略
}

function readStyles(xml) {
  const numFmts = new Map(), fonts = [], fills = [], borders = [], xfs = [];
  const path = [];
  let cur = null, side = null;
  parseXml(xml, {
    open(name, at) {
      const p = path[path.length - 1];
      path.push(name);
      const a = () => parseAttrs(at);
      if (name === 'numFmt') { const x = a(); numFmts.set(+x.numFmtId, x.formatCode || 'General'); }
      else if (name === 'font' && p === 'fonts') { cur = {}; fonts.push(cur); }
      else if (name === 'fill' && p === 'fills') { cur = {}; fills.push(cur); }
      else if (name === 'border' && p === 'borders') { cur = {}; borders.push(cur); }
      else if (name === 'xf' && p === 'cellXfs') { const x = a(); cur = { fmt: +x.numFmtId || 0, font: +x.fontId || 0, fill: +x.fillId || 0, border: +x.borderId || 0 }; xfs.push(cur); }
      else if (!cur) { /* 其它位置的元素忽略 */ }
      else if (path.includes('fonts')) {
        if (name === 'b') cur.b = a().val !== '0'; else if (name === 'i') cur.i = a().val !== '0'; else if (name === 'strike') cur.st = a().val !== '0';
        else if (name === 'u') cur.u = a().val !== 'none'; else if (name === 'sz') cur.fs = Number(a().val) || undefined; else if (name === 'color') cur.fc = color(a());
      } else if (path.includes('fills')) {
        if (name === 'patternFill') cur.pattern = a().patternType; else if (name === 'fgColor' && cur.pattern === 'solid') cur.bg = color(a());
      } else if (path.includes('borders')) {
        if (['left', 'right', 'top', 'bottom'].includes(name)) { const st = a().style; side = st && st !== 'none' ? { k: name[0], style: st } : null; if (side) cur[side.k] = st + ' #000000'; }
        else if (name === 'color' && side) { const c = color(a()); if (c) cur[side.k] = side.style + ' ' + c; }
      } else if (path.includes('cellXfs') && name === 'alignment') {
        const x = a();
        if (['left', 'center', 'right'].includes(x.horizontal)) cur.al = x.horizontal;
        if (x.vertical === 'top' || x.vertical === 'bottom') cur.va = x.vertical; else if (x.vertical === 'center') cur.va = 'middle';
        if (x.wrapText === '1' || x.wrapText === 'true') cur.wr = true;
      }
    },
    close(name) { path.pop(); if (['fonts', 'fills', 'borders', 'cellXfs'].includes(name)) cur = null; if (['left', 'right', 'top', 'bottom'].includes(name)) side = null; },
  });
  /** xf 下标 → GridCraft 样式对象 */
  return (i) => {
    const x = xfs[i];
    if (!x) return {};
    const st = {};
    const f = fonts[x.font] || {};
    if (f.b) st.b = true; if (f.i) st.i = true; if (f.u) st.u = true; if (f.st) st.st = true;
    if (f.fs && f.fs !== 11) st.fs = f.fs; if (f.fc && f.fc !== '#000000') st.fc = f.fc;
    const fl = fills[x.fill]; if (fl && fl.bg) st.bg = fl.bg;
    const b = borders[x.border];
    if (b && (b.l || b.r || b.t || b.b)) { st.bd = {}; for (const k of ['l', 'r', 't', 'b']) if (b[k]) st.bd[k] = b[k]; }
    let code = numFmts.get(x.fmt) ?? BUILTIN_FMT[x.fmt];
    if (code === undefined && ((x.fmt >= 27 && x.fmt <= 36) || (x.fmt >= 50 && x.fmt <= 58))) code = '@date';
    if (code && code !== 'General') st.nf = code.length > 255 ? 'General' : code;
    if (x.al) st.al = x.al; if (x.va) st.va = x.va; if (x.wr) st.wr = true;
    return st;
  };
}

function readSst(xml) {
  const list = [];
  let cur = null, inT = false, skip = 0, total = 0;
  parseXml(xml, {
    open(name) { if (name === 'si') cur = ''; else if (name === 'rPh') skip++; else if (name === 't' && !skip) inT = true; },
    close(name) { if (name === 'si') { list.push(cur || ''); cur = null; } else if (name === 'rPh') skip--; else if (name === 't') inT = false; },
    text(t, cdata) {
      if (!inT || cur === null) return;
      total += t.length;
      if (total > MAX_SST_CHARS) throw new Error('xlsx.tooLarge');
      cur += cdata ? t : decodeXml(t);
    },
  });
  return list;
}

const cleanFormula = (f) => '=' + f.replace(/_xlfn\.|_xlws\.|_xlpm\./g, '');
const td = new TextDecoder('utf-8');
const sheetNameOk = (s) => String(s).replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet';

/** XLSX 字节 → Workbook。onProgress(已完成表数, 总表数)。返回 {wb, warnings:[i18n键]} */
export async function readXlsx(bytes, loc = 'en', onProgress) {
  const files = unzip(bytes);
  const read = async (name) => { const f = files.get(name) || files.get(name.replace(/^\//, '')); return f ? td.decode(await f.read()) : null; };
  const wbXml = await read('xl/workbook.xml');
  if (!wbXml) throw new Error('xlsx.invalid');
  const relsXml = await read('xl/_rels/workbook.xml.rels') || '';
  const rels = new Map();
  parseXml(relsXml, { open(name, at) { if (name === 'Relationship') { const a = parseAttrs(at); rels.set(a.Id, a.Target); } } });
  const sheetDefs = [], names = [];
  let inName = null;
  parseXml(wbXml, {
    open(name, at) { if (name === 'sheet') { const a = parseAttrs(at); sheetDefs.push({ name: a.name || 'Sheet', rid: a.id }); } else if (name === 'definedName') inName = { name: parseAttrs(at).name, ref: '' }; },
    text(t, cd) { if (inName) inName.ref += cd ? t : decodeXml(t); },
    close(name) { if (name === 'definedName' && inName) { names.push(inName); inName = null; } },
  });
  const stylesXml = await read('xl/styles.xml');
  const styleOf = stylesXml ? readStyles(stylesXml) : () => ({});
  const sstXml = await read('xl/sharedStrings.xml');
  const sst = sstXml ? readSst(sstXml) : [];
  const wb = new Workbook();
  const warnings = new Set();
  const xfCache = new Map();
  const sid = (i) => { let s = xfCache.get(i); if (s === undefined) { s = wb.styleId(styleOf(i)); xfCache.set(i, s); } return s; };
  let cells = 0;
  for (let si = 0; si < sheetDefs.length; si++) {
    const def = sheetDefs[si];
    let target = rels.get(def.rid) || `worksheets/sheet${si + 1}.xml`;
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    let nm = sheetNameOk(def.name);
    while (wb.sheetByName(nm)) nm = nm.slice(0, 28) + '_' + (si + 1);
    const sh = wb.addSheet(nm);
    const xml = await read(target);
    if (xml) cells = readSheet(xml, sh, sst, sid, cells, warnings, loc);
    if (onProgress) onProgress(si + 1, sheetDefs.length);
  }
  if (!wb.sheets.length) wb.addSheet('Sheet1');
  for (const n of names) {
    if (!n.name || n.name.startsWith('_xlnm.') || !/^[\p{L}_\\][\p{L}\p{N}_.]*$/u.test(n.name) || parseA1(n.name)) continue;
    if (parseRangeA1(n.ref)) wb.names.set(n.name.toLowerCase(), { name: n.name, ref: n.ref });
  }
  wb.newStyles = wb.styles.length;
  return { wb, warnings: [...warnings] };
}

function readSheet(xml, sh, sst, sid, cells, warnings, loc) {
  let r = -1, c = -1, cur = null, target = null, buf = '';
  const shared = new Map();
  let row = null;
  parseXml(xml, {
    open(name, at) {
      switch (name) {
        case 'row': {
          const a = parseAttrs(at);
          r = a.r ? Number(a.r) - 1 : r + 1; c = -1;
          if (!(r >= 0 && r < MAX_ROWS)) { r = MAX_ROWS; break; }
          if (a.ht && a.customHeight === '1') sh.rowH.set(r, Math.max(2, Math.min(600, Math.round(Number(a.ht) / 0.75))));
          if (a.hidden === '1') sh.hidR.add(r);
          if (a.s && a.customFormat === '1') { const s = sid(+a.s); if (s) sh.rowS.set(r, s); }
          row = null;
          break;
        }
        case 'c': {
          const a = parseAttrs(at);
          if (a.r) { const p = parseA1(a.r); if (p) { c = p.c; if (p.r !== r) r = p.r; } else c++; } else c++;
          cur = { t: a.t || 'n', s: a.s ? +a.s : 0, v: null, f: null, fa: null };
          break;
        }
        case 'v': case 't': target = name; buf = ''; break;
        case 'f': target = 'f'; buf = ''; if (cur) cur.fa = parseAttrs(at); break;
        case 'col': {
          const a = parseAttrs(at);
          const lo = Number(a.min) - 1, hi = Math.min(Number(a.max) - 1, MAX_COLS - 1);
          if (!(lo >= 0) || hi - lo > 2000) break;
          for (let k = lo; k <= hi; k++) {
            if (a.customWidth === '1' || (a.width && Math.abs(Number(a.width) - 8.43) > 0.8)) sh.colW.set(k, Math.max(5, Math.min(1000, Math.round(Number(a.width) * 7 + 5))));
            if (a.hidden === '1') sh.hidC.add(k);
            if (a.style) { const s = sid(+a.style); if (s) sh.colS.set(k, s); }
          }
          break;
        }
        case 'mergeCell': { const g = parseRangeA1(parseAttrs(at).ref || ''); if (g && sh.merges.length < 20000 && (g.r1 !== g.r2 || g.c1 !== g.c2)) sh.merges.push({ r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }); break; }
        case 'pane': { const a = parseAttrs(at); if (a.state === 'frozen' || a.state === 'frozenSplit') sh.freeze = { r: Math.min(Number(a.ySplit) || 0, 1000), c: Math.min(Number(a.xSplit) || 0, 200) }; break; }
        case 'tabColor': { const col = color(parseAttrs(at)); if (col) sh.color = col; break; }
        case 'pageSetup': if (parseAttrs(at).orientation === 'landscape') sh.print = { landscape: true }; break;
        default: break;
      }
    },
    text(t, cd) { if (target) buf += cd ? t : decodeXml(t); },
    close(name) {
      if (name === 'v' || name === 't') { if (cur && target === name) cur.v = (name === 't' && cur.v !== null ? cur.v : '') + buf; target = null; }
      else if (name === 'f') { if (cur) cur.f = buf; target = null; }
      else if (name === 'c' && cur) {
        const x = cur; cur = null;
        if (r >= MAX_ROWS || c >= MAX_COLS || c < 0) return;
        if (++cells > MAX_CELLS) { warnings.add('warn.truncated'); return; }
        let v = null;
        const raw = x.v;
        if (raw !== null) {
          switch (x.t) {
            case 's': v = sst[Number(raw)] ?? ''; break;
            case 'str': case 'inlineStr': v = raw; break;
            case 'b': v = raw === '1' || raw === 'true'; break;
            case 'e': v = { e: raw }; break;
            case 'd': { const d = parseDateText(raw.replace('T', ' ').replace(/Z$/, '')); v = d ? d.n : raw; break; }
            default: { const n = Number(raw); v = raw.trim() !== '' && Number.isFinite(n) ? n : raw; }
          }
        }
        let f = null;
        if (x.fa && x.fa.t === 'shared' && x.fa.si !== undefined) {
          if (x.f) { f = cleanFormula(x.f); shared.set(x.fa.si, { f, r, c }); }
          else { const m = shared.get(x.fa.si); if (m) f = shiftFormula(m.f, r - m.r, c - m.c); }
        } else if (x.f) f = cleanFormula(x.f);
        if (f && f.length > 8193) { f = null; warnings.add('warn.formulaDropped'); }
        const s = x.s ? sid(x.s) : 0;
        let slot;
        if (f) { slot = { f }; if (v !== null && v !== '') slot.c = v; if (s) slot.s = s; }
        else if (v !== null && typeof v === 'object') slot = s ? { v: v.e, s } : v.e;
        else if (v === null || v === '') slot = s ? { s } : undefined;
        else slot = s ? { v, s } : v;
        if (slot !== undefined) {
          if (!row || sh.rows[r] !== row) row = sh.rows[r] || (sh.rows[r] = []);
          row[c] = slot;
          if (c > sh.maxC) sh.maxC = c;
        }
      }
    },
  });
  void loc; void Sheet;
  return cells;
}
