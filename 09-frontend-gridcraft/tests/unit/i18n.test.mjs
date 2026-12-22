// 国际化完整性：三张消息表键集合一致、占位符一致、代码中用到的键全部存在；Service Worker 预缓存清单与文件一致
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zh from '../../src/i18n/zh.js';
import ja from '../../src/i18n/ja.js';
import en from '../../src/i18n/en.js';
import { FUNCS } from '../../src/core/formula/functions/index.js';
import { TEMPLATE_IDS, buildTemplate } from '../../src/core/templates.js';
import { CHART_TYPES } from '../../src/core/chart.js';
import { Engine } from '../../src/core/formula/engine.js';
import { parseDoc, serializeDoc } from '../../src/core/docformat.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const srcFiles = walk(path.join(root, 'src')).filter((f) => f.endsWith('.js'));
const tables = { zh, ja, en };
/** 键排序后的规范 JSON（忽略对象键顺序差异） */
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]])) : x));

test('三种语言的键集合完全一致', () => {
  const keys = Object.keys(en).sort();
  assert.ok(keys.length > 600);
  for (const [lang, tb] of Object.entries(tables)) assert.deepEqual(Object.keys(tb).sort(), keys, lang);
});

test('占位符在三种语言中一致，且没有空字符串', () => {
  const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join(',');
  for (const k of Object.keys(en)) {
    for (const [lang, tb] of Object.entries(tables)) {
      assert.equal(typeof tb[k], 'string', `${lang}:${k}`);
      assert.ok(tb[k].trim().length > 0, `${lang}:${k} 为空`);
      assert.equal(ph(tb[k]), ph(en[k]), `${lang}:${k} 占位符不一致`);
    }
  }
});

test('中文/日文消息确实是译文（抽查不应与英文完全相同）', () => {
  let sameZh = 0, sameJa = 0;
  const keys = Object.keys(en).filter((k) => /[a-z]{4}/.test(en[k]));
  for (const k of keys) { if (zh[k] === en[k]) sameZh++; if (ja[k] === en[k]) sameJa++; }
  assert.ok(sameZh < keys.length * 0.02, `zh 与 en 相同的条目过多：${sameZh}`);
  assert.ok(sameJa < keys.length * 0.02, `ja 与 en 相同的条目过多：${sameJa}`);
  for (const k of keys) { assert.ok(!/[\u3040-\u30ff]/.test(zh[k]), `zh 中出现假名：${k}`); }
});

test('代码里出现的所有 i18n 键都存在', () => {
  const prefixes = ['act', 'menu', 'dlg', 'msg', 'err', 'ferr', 'errhelp', 'find', 'sort', 'filter', 'cond', 'val', 'cf', 'fmt', 'names', 'paste', 'import', 'export', 'ver', 'print', 'chart', 'keys', 'fn', 'fncat', 'welcome', 'tpl', 'about', 'a11y', 'ac', 'status', 'state', 'tip', 'doc', 'sheet', 'border', 'zip', 'xml', 'xlsx', 'warn'];
  const re = new RegExp(`['"\`]((?:${prefixes.join('|')})\\.[A-Za-z0-9_#/!?.]+)['"\`]`, 'g');
  const missing = new Set();
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const m of html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)) if (!(m[1] in en)) missing.add('index.html:' + m[1]);
  for (const f of srcFiles) {
    if (f.includes(`${path.sep}i18n${path.sep}`)) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(re)) {
      const k = m[1];
      if (k.endsWith('.') || /\.(js|mjs|css|json|html|xml|svg|png|rels|webmanifest)$/.test(k) || k.startsWith('xl/')) continue; // 前缀拼接或文件名
      if (!(k in en)) missing.add(path.relative(root, f) + ':' + k);
    }
  }
  assert.deepEqual([...missing], []);
});

test('动态拼接的键：动作、菜单、函数、图表类型、模板、错误说明', async () => {
  const actionsSrc = fs.readFileSync(path.join(root, 'src/ui/actions.js'), 'utf8');
  const ids = new Set([...actionsSrc.matchAll(/\bdef\('(\w+)'[,)]/g)].map((m) => m[1]));
  for (const m of actionsSrc.matchAll(/(?:toggle|fmt|freeze|fillDir)\('(\w+)'/g)) ids.add(m[1]);
  for (const m of actionsSrc.matchAll(/\[\['(\w+)', '(?:left|center|right|top|middle|bottom)'\]/g)) ids.add(m[1]);
  for (const id of ['alignLeft', 'alignCenter', 'alignRight', 'valignTop', 'valignMiddle', 'valignBottom', 'borderAll', 'borderOuter', 'borderInner', 'borderTop', 'borderBottom', 'borderLeft', 'borderRight', 'borderNone']) ids.add(id);
  assert.ok(ids.size > 90, String(ids.size));
  for (const id of ids) assert.ok('act.' + id in en, 'act.' + id);
  const menusSrc = fs.readFileSync(path.join(root, 'src/ui/menus.js'), 'utf8');
  const block = menusSrc.slice(menusSrc.indexOf('const MENUS'), menusSrc.indexOf('export const PALETTE'));
  for (const m of block.matchAll(/'([a-zA-Z0-9]+)'/g)) { const id = m[1]; if (id.length === 1 || ['cell', 'colhdr', 'rowhdr', 'corner', 'tab', 'sheetColorPick'].includes(id)) continue; assert.ok('act.' + id in en || 'menu.' + id in en, '菜单项 ' + id); }
  for (const name of FUNCS.keys()) assert.ok('fn.' + name in en, 'fn.' + name);
  for (const k of Object.keys(en)) if (k.startsWith('fn.') && k !== 'fn.search') assert.ok(FUNCS.has(k.slice(3)), '多余的函数说明 ' + k);
  for (const f of FUNCS.values()) { assert.ok('fncat.' + f.cat in en, f.name + ' 分类 ' + f.cat); assert.equal(typeof f.sig, 'string', f.name + ' 缺少参数提示'); }
  for (const c of CHART_TYPES) assert.ok('chart.' + c in en);
  for (const id of TEMPLATE_IDS) { assert.ok('tpl.' + id in en); assert.ok('tpl.' + id + 'Desc' in en); }
  for (const code of ['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#N/A', '#NUM!', '#NULL!', '#CIRC!', '#SPILL!', '#ERROR!']) assert.ok('errhelp.' + code in en, code);
});

test('模板在三种语言下都能生成，公式无错误，且可通过文档格式往返', () => {
  for (const lang of ['zh', 'ja', 'en']) {
    for (const id of TEMPLATE_IDS) {
      const { name, wb } = buildTemplate(id, lang);
      assert.ok(name.length > 0);
      const eng = new Engine(wb, lang);
      eng.ctx.now = new Date(2025, 3, 1);
      eng.recalc();
      let formulas = 0;
      wb.eachFormula((sh, r, c, s) => { formulas++; assert.ok(!(s.c && s.c.e), `${lang}/${id} ${sh.name}!R${r + 1}C${c + 1} ${s.f} → ${s.c && s.c.e}`); });
      assert.ok(formulas >= 8, `${lang}/${id} 公式太少`);
      assert.ok(wb.sheets[0].charts.length >= 1, `${lang}/${id} 没有图表`);
      const back = parseDoc(JSON.parse(JSON.stringify(serializeDoc(wb))));
      assert.equal(canon(back.toJSON()), canon(wb.toJSON()), `${lang}/${id} 往返不一致`);
    }
  }
});

test('Service Worker 预缓存清单覆盖全部静态资源且不含不存在的文件', () => {
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const list = new Set([...sw.slice(sw.indexOf('const ASSETS'), sw.indexOf('];')).matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const need = ['index.html', 'manifest.webmanifest', ...['css', 'icons', 'src'].flatMap((d) => walk(path.join(root, d)).map((f) => path.relative(root, f).split(path.sep).join('/')))];
  for (const f of need) assert.ok(list.has(f), '未预缓存：' + f);
  for (const f of list) if (f !== './') assert.ok(fs.existsSync(path.join(root, f)), '清单中的文件不存在：' + f);
});

test('页面带有严格的 CSP，且没有内联脚本/样式/事件属性', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(csp, /default-src 'none'/); assert.match(csp, /script-src 'self'(;|$)/); assert.match(csp, /style-src 'self'(;|$)/);
  assert.ok(!/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), csp);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), '存在内联脚本');
  assert.ok(!/<style|\sstyle=|\son[a-z]+=/.test(html), '存在内联样式或事件属性');
  for (const f of srcFiles) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(text), path.relative(root, f) + ' 使用了危险的 DOM/代码执行 API');
    assert.ok(!/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts/.test(text), path.relative(root, f) + ' 含有网络请求 API');
  }
});
