// 公式语法分析：递归下降，运算符优先级与 Excel 一致（比较 < & < 加减 < 乘除 < 乘方 < 一元负号 < 百分号）
import { tokenize, FormulaSyntaxError } from './lexer.js';
import { ERR_BY_CODE } from '../values.js';

const MAX_DEPTH = 200;
const MAX_LEN = 8192;
const CMP = new Set(['=', '<>', '<', '>', '<=', '>=']);

/** 解析公式（可带或不带前导 "="）→ AST；语法错误抛出 FormulaSyntaxError */
export function parseFormula(text) {
  if (text[0] === '=') text = text.slice(1);
  if (text.length > MAX_LEN) throw new FormulaSyntaxError('ferr.tooLong', MAX_LEN);
  const toks = tokenize(text);
  let p = 0, depth = 0;
  const peek = () => toks[p];
  const isOp = (v) => { const t = toks[p]; return t && t.t === 'op' && t.v === v; };
  const end = () => (toks.length ? toks[toks.length - 1].e : 0);
  const enter = () => { if (++depth > MAX_DEPTH) throw new FormulaSyntaxError('ferr.tooDeep', peek() ? peek().s : end()); };

  function cmp() {
    let l = concat();
    for (let t = peek(); t && t.t === 'op' && CMP.has(t.v); t = peek()) { p++; l = { t: 'bin', op: t.v, l, r: concat() }; }
    return l;
  }
  function concat() {
    let l = add();
    while (isOp('&')) { p++; l = { t: 'bin', op: '&', l, r: add() }; }
    return l;
  }
  function add() {
    let l = mul();
    while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: mul() }; }
    return l;
  }
  function mul() {
    let l = pow();
    while (isOp('*') || isOp('/')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: pow() }; }
    return l;
  }
  function pow() {
    let l = unary();
    while (isOp('^')) { p++; l = { t: 'bin', op: '^', l, r: unary() }; }
    return l;
  }
  function unary() {
    if (isOp('-') || isOp('+')) {
      enter();
      const op = toks[p++].v;
      const x = unary();
      depth--;
      return op === '-' ? { t: 'un', x } : { t: 'pos', x };
    }
    let x = primary();
    while (isOp('%')) { p++; x = { t: 'pct', x }; }
    return x;
  }
  function primary() {
    const t = toks[p];
    if (!t) throw new FormulaSyntaxError('ferr.incomplete', end());
    switch (t.t) {
      case 'num': p++; return { t: 'num', v: t.v };
      case 'str': p++; return { t: 'str', v: t.v };
      case 'err': p++; return { t: 'err', v: ERR_BY_CODE[t.v] };
      case 'ref': p++; return t;
      case 'lp': {
        p++; enter();
        const x = cmp();
        depth--;
        if (!peek() || peek().t !== 'rp') throw new FormulaSyntaxError('ferr.missingParen', peek() ? peek().s : end());
        p++;
        return x;
      }
      case 'lb': return arrayLit();
      case 'name': {
        p++;
        if (peek() && peek().t === 'lp') {
          p++; enter();
          const args = [];
          if (peek() && peek().t === 'rp') { p++; depth--; return { t: 'call', name: t.v.toUpperCase(), args }; }
          for (;;) {
            const n = peek();
            if (!n) throw new FormulaSyntaxError('ferr.missingParen', end());
            if (n.t === 'comma') { args.push({ t: 'empty' }); p++; if (peek() && peek().t === 'rp') { args.push({ t: 'empty' }); p++; break; } continue; }
            args.push(cmp());
            const a = peek();
            if (a && a.t === 'comma') { p++; if (peek() && peek().t === 'rp') { args.push({ t: 'empty' }); p++; break; } continue; }
            if (a && a.t === 'rp') { p++; break; }
            throw new FormulaSyntaxError(a ? 'ferr.unexpected' : 'ferr.missingParen', a ? a.s : end());
          }
          depth--;
          if (args.length > 255) throw new FormulaSyntaxError('ferr.tooManyArgs', t.s);
          return { t: 'call', name: t.v.toUpperCase(), args };
        }
        const u = t.v.toUpperCase();
        if (u === 'TRUE') return { t: 'bool', v: true };
        if (u === 'FALSE') return { t: 'bool', v: false };
        return { t: 'name', v: t.v };
      }
      default: throw new FormulaSyntaxError('ferr.unexpected', t.s);
    }
  }
  function arrayLit() {
    const start = toks[p++];
    const rows = [[]];
    for (;;) {
      let t = toks[p];
      if (!t) throw new FormulaSyntaxError('ferr.missingBrace', end());
      let neg = false;
      if (t.t === 'op' && (t.v === '-' || t.v === '+')) { neg = t.v === '-'; t = toks[++p]; if (!t) throw new FormulaSyntaxError('ferr.missingBrace', end()); }
      let v;
      if (t.t === 'num') v = neg ? -t.v : t.v;
      else if (t.t === 'str' && !neg) v = t.v;
      else if (t.t === 'err' && !neg) v = ERR_BY_CODE[t.v];
      else if (t.t === 'name' && !neg && /^(true|false)$/i.test(t.v)) v = t.v.toUpperCase() === 'TRUE';
      else throw new FormulaSyntaxError('ferr.arrayConst', t.s);
      rows[rows.length - 1].push(v);
      p++;
      t = toks[p];
      if (!t) throw new FormulaSyntaxError('ferr.missingBrace', end());
      if (t.t === 'comma') p++;
      else if (t.t === 'semi') { rows.push([]); p++; }
      else if (t.t === 'rb') { p++; break; }
      else throw new FormulaSyntaxError('ferr.arrayConst', t.s);
    }
    const w = rows[0].length;
    if (rows.some((r) => r.length !== w)) throw new FormulaSyntaxError('ferr.arrayConst', start.s);
    return { t: 'arr', v: rows };
  }

  if (!toks.length) throw new FormulaSyntaxError('ferr.incomplete', 0);
  const ast = cmp();
  if (p < toks.length) throw new FormulaSyntaxError('ferr.unexpected', toks[p].s);
  return ast;
}
