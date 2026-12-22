// CSV/TSV：编码探测（BOM、UTF-8、Shift_JIS、GBK）、流式解析状态机、序列化与公式注入防护
/** 探测字节流编码，返回 TextDecoder 可用的标签 */
export function detectEncoding(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  let sample = bytes.subarray(0, Math.min(bytes.length, 262144));
  // 样本可能截断在多字节字符中间：UTF-8 校验时容忍结尾不完整
  if (validUtf8(sample, sample.length < bytes.length)) return 'utf-8';
  const cut = sample.length < bytes.length;
  // GB2312 的两个字节都 >= 0xA1；Shift_JIS 的首字节多在 0x81–0x9F、次字节常 < 0xA1。据此区分两者。
  let gbStrict = true;
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i];
    if (c < 0x80) continue;
    if (i + 1 >= sample.length) { if (!cut) gbStrict = false; break; }
    if (c < 0xa1 || c > 0xf7 || sample[i + 1] < 0xa1 || sample[i + 1] === 0xff) { gbStrict = false; break; }
    i++;
  }
  const valid = (label) => {
    for (const trim of cut ? [0, 1, 2] : [0]) {
      try { new TextDecoder(label, { fatal: true }).decode(sample.subarray(0, sample.length - trim)); return true; } catch { /* 继续尝试 */ }
    }
    return false;
  };
  if (gbStrict) return 'gbk';
  if (valid('shift_jis')) return 'shift_jis';
  if (valid('gbk')) return 'gbk';
  return 'windows-1252';
}

function validUtf8(b, truncated) {
  let i = 0;
  const n = b.length;
  while (i < n) {
    const c = b[i];
    if (c < 0x80) { i++; continue; }
    let need;
    if (c >= 0xc2 && c <= 0xdf) need = 1; else if (c >= 0xe0 && c <= 0xef) need = 2; else if (c >= 0xf0 && c <= 0xf4) need = 3; else return false;
    if (i + need >= n) return truncated; // 结尾处的不完整字符：只有样本被截断时才算合法
    for (let k = 1; k <= need; k++) if ((b[i + k] & 0xc0) !== 0x80) return false;
    i += need + 1;
  }
  return true;
}

/** 根据首批文本猜测分隔符 */
export function detectDelimiter(sample) {
  const lines = [];
  let cur = '', q = false;
  for (let i = 0; i < sample.length && lines.length < 20; i++) {
    const ch = sample[i];
    if (ch === '"') q = !q;
    if ((ch === '\n' || ch === '\r') && !q) { if (cur) lines.push(cur); cur = ''; } else cur += ch;
  }
  if (cur && lines.length < 20) lines.push(cur);
  let best = ',', bestScore = 0;
  for (const d of [',', '\t', ';', '|']) {
    const counts = lines.map((l) => { let n = 0, qq = false; for (const ch of l) { if (ch === '"') qq = !qq; else if (ch === d && !qq) n++; } return n; });
    const min = Math.min(...counts), sum = counts.reduce((a, b) => a + b, 0);
    const sc = min > 0 ? sum + min * lines.length * 2 : sum / 4;
    if (sc > bestScore) { bestScore = sc; best = d; }
  }
  return best;
}

/** 流式 CSV 解析器：push(文本块) 返回已完成的行；end() 返回收尾的行。支持引号、转义引号、字段内换行、CR/LF/CRLF */
export class CsvParser {
  constructor(delim = ',') { this.d = delim; this.field = ''; this.row = []; this.q = false; this.afterQ = false; this.cr = false; this.any = false; }
  push(text) {
    const rows = [], d = this.d, n = text.length;
    let i = 0, start = 0;
    let { field, row, q, afterQ, cr, any } = this;
    while (i < n) {
      if (q) {
        const j = text.indexOf('"', i);
        if (j < 0) { field += text.slice(i); i = n; break; }
        field += text.slice(i, j);
        if (j + 1 < n) { if (text[j + 1] === '"') { field += '"'; i = j + 2; } else { q = false; afterQ = true; i = j + 1; } }
        else { q = false; afterQ = true; this.pendingQuote = true; i = n; }
        continue;
      }
      const ch = text[i];
      if (this.pendingQuote) { this.pendingQuote = false; if (ch === '"') { field += '"'; q = true; afterQ = false; i++; continue; } }
      if (cr) { cr = false; if (ch === '\n') { i++; continue; } }
      if (ch === '"' && field === '' && !afterQ) { q = true; any = true; i++; continue; }
      if (ch === d) { row.push(field); field = ''; afterQ = false; any = true; i++; continue; }
      if (ch === '\n' || ch === '\r') {
        if (any || field !== '' || row.length) { row.push(field); rows.push(row); }
        else rows.push([]);
        row = []; field = ''; afterQ = false; any = false; cr = ch === '\r'; i++; continue;
      }
      // 普通字符：一次吃到下一个特殊字符为止
      start = i;
      while (i < n) { const c = text[i]; if (c === '\n' || c === '\r' || c === d) break; i++; }
      field += text.slice(start, i); any = true;
    }
    Object.assign(this, { field, row, q, afterQ, cr, any });
    return rows;
  }
  end() {
    this.pendingQuote = false;
    if (this.any || this.field !== '' || this.row.length) { this.row.push(this.field); const r = this.row; this.row = []; this.field = ''; this.any = false; return [r]; }
    return [];
  }
}

export function parseCsv(text, delim) {
  const p = new CsvParser(delim || detectDelimiter(text.slice(0, 65536)));
  const rows = p.push(text);
  for (const r of p.end()) rows.push(r);
  return rows;
}

const DANGER = /^[=+\-@\t\r]/;
/** 字段转义；guard 为真时给可能被当作公式执行的文本加单引号前缀（CSV 注入防护） */
export function csvField(s, delim, guard) {
  if (guard && DANGER.test(s)) s = "'" + s;
  if (s.includes('"') || s.includes(delim) || s.includes('\n') || s.includes('\r')) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
/** rows: 字符串二维数组（可含 {t:文本, raw:true} 表示数字等无需防护的字段） */
export function toCsv(rows, delim = ',', guard = false) {
  const out = [];
  for (const row of rows) {
    let line = '';
    for (let i = 0; i < row.length; i++) {
      if (i) line += delim;
      const f = row[i];
      line += typeof f === 'object' && f !== null ? csvField(f.t, delim, false) : csvField(f ?? '', delim, guard);
    }
    out.push(line);
  }
  return out.join('\r\n') + (out.length ? '\r\n' : '');
}
