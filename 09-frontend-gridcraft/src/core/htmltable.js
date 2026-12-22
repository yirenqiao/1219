// 从剪贴板 HTML 中提取表格文本。
// 故意不走浏览器的 HTML 解析器：不可信的 HTML 一旦交给浏览器解析，就可能触发资源加载或内联事件处理器（即便被 CSP 拦下也会留下违规记录）。
// 这里只做纯字符串扫描：识别 tr / td / th / br，跳过 script / style，其余标签一律丢弃，文本经实体解码后原样返回。
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|<!--[\s\S]*?-->|<![^>]*>/g;
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', yen: '¥', euro: '€', pound: '£', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', times: '×', divide: '÷', deg: '°', plusmn: '±', middot: '·' };

export function decodeHtml(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,30});?/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!(cp > 0) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
      return String.fromCodePoint(cp);
    }
    return NAMED[e] !== undefined ? NAMED[e] : m;
  });
}

/** 返回第一张表格的文本矩阵（行数组）；没有表格返回 null。maxCells 限制规模 */
export function parseHtmlTable(html, maxCells = 4000000) {
  if (typeof html !== 'string') return null;
  const start = html.search(/<table[\s>]/i);
  if (start < 0) return null;
  const rows = [];
  let row = null, cell = null, skip = 0, depth = 0, last = start, cells = 0, span = 1;
  const flushText = (to) => { if (cell !== null && !skip && to > last) cell += html.slice(last, to); };
  const endCell = () => {
    if (cell === null) return;
    const text = decodeHtml(cell).replace(/\u00a0/g, ' ').replace(/[ \t\r\f]*\n[ \t\r\f]*/g, '\n').replace(/[ \t\r\f]+/g, ' ').trim();
    row.push(text);
    for (let i = 1; i < span; i++) row.push('');
    cells += span; cell = null; span = 1;
  };
  const endRow = () => { endCell(); if (row && row.length) rows.push(row); row = null; };
  TAG.lastIndex = start;
  let m, done = false;
  while ((m = TAG.exec(html))) {
    flushText(m.index);
    last = TAG.lastIndex;
    if (m[2] === undefined) continue; // 注释或声明
    const name = m[2].toLowerCase(), close = m[1] === '/';
    if (name === 'script' || name === 'style') { skip = close ? Math.max(0, skip - 1) : skip + 1; continue; }
    if (skip) continue;
    if (name === 'table') { if (close) { depth--; if (depth <= 0) { done = true; break; } } else depth++; continue; }
    if (depth !== 1) { if (name === 'br' && cell !== null) cell += '\n'; continue; } // 嵌套表格的内容并入外层单元格
    if (name === 'tr') { endRow(); if (!close) row = []; }
    else if (name === 'td' || name === 'th') {
      endCell();
      if (!close) {
        if (!row) row = [];
        cell = '';
        const cs = /\bcolspan\s*=\s*["']?(\d{1,3})/i.exec(m[3] || '');
        span = cs ? Math.max(1, Math.min(100, Number(cs[1]))) : 1;
      }
    } else if (name === 'br') { if (cell !== null) cell += '\n'; }
    else if ((name === 'p' || name === 'div') && close && cell !== null && cell !== '') cell += '\n';
    if (cells > maxCells) { done = true; break; }
  }
  if (!done) flushText(html.length); // 表格未闭合：收下末尾残留的文本
  endRow();
  return rows.length ? rows : null;
}
