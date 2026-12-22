// 极简 XML 处理：SAX 式扫描 + 实体解码/转义。不解析 DTD、不展开自定义实体（天然免疫 XXE / 实体膨胀攻击）
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,30});/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0) return '';
      return String.fromCodePoint(cp);
    }
    return ENT[e] ?? ''; // 未知实体一律丢弃
  });
}

export function escapeXml(s) {
  return String(s).replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'))
    // XML 1.0 不允许的控制字符直接去掉
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
}

const local = (n) => { const i = n.indexOf(':'); return i < 0 ? n : n.slice(i + 1); };

/** 解析属性串 → 对象（属性名去掉命名空间前缀，值已解码） */
export function parseAttrs(str) {
  const o = {};
  if (!str) return o;
  const re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(str))) o[local(m[1])] = decodeXml(m[2] !== undefined ? m[2] : m[3]);
  return o;
}

/**
 * SAX 扫描。h.open(name, attrText) / h.close(name) / h.text(rawText, isCdata)
 * 遇到 DOCTYPE 或 ENTITY 声明直接拒绝。
 */
export function parseXml(s, h) {
  if (/<!DOCTYPE/i.test(s.slice(0, 4096)) || s.indexOf('<!ENTITY') >= 0) throw new Error('xml.doctype');
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i && h.text) h.text(s.slice(i, lt), false);
    const c1 = s.charCodeAt(lt + 1);
    if (c1 === 33) { // <!
      if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); if (e < 0) break; i = e + 3; continue; }
      if (s.startsWith('<![CDATA[', lt)) { const e = s.indexOf(']]>', lt + 9); if (e < 0) break; if (h.text) h.text(s.slice(lt + 9, e), true); i = e + 3; continue; }
      const e = s.indexOf('>', lt); if (e < 0) break; i = e + 1; continue;
    }
    if (c1 === 63) { const e = s.indexOf('?>', lt); if (e < 0) break; i = e + 2; continue; } // <?
    const gt = s.indexOf('>', lt);
    if (gt < 0) break;
    if (c1 === 47) { if (h.close) h.close(local(s.slice(lt + 2, gt).trim())); } else {
      const self = s.charCodeAt(gt - 1) === 47;
      const body = s.slice(lt + 1, self ? gt - 1 : gt);
      const sp = body.search(/\s/);
      const name = local(sp < 0 ? body : body.slice(0, sp));
      if (h.open) h.open(name, sp < 0 ? '' : body.slice(sp));
      if (self && h.close) h.close(name);
    }
    i = gt + 1;
  }
}
