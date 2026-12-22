// 国际化：三种语言的消息表 + 占位符替换 + DOM 属性自动翻译
import zh from './zh.js';
import ja from './ja.js';
import en from './en.js';

export const MESSAGES = { zh, ja, en };
export const LANGS = [['zh', '中文'], ['ja', '日本語'], ['en', 'English']];
let lang = 'en';
const listeners = new Set();

/** 根据浏览器语言选择默认语言 */
export function detectLang() {
  const list = (typeof navigator !== 'undefined' && (navigator.languages || [navigator.language])) || [];
  for (const l of list) { const p = String(l).toLowerCase().slice(0, 2); if (MESSAGES[p]) return p; }
  return 'en';
}
export function getLang() { return lang; }
export function setLang(l) {
  if (!MESSAGES[l]) l = 'en';
  lang = l;
  if (typeof document !== 'undefined') { document.documentElement.lang = l === 'zh' ? 'zh-CN' : l; applyI18n(document); }
  for (const fn of listeners) fn(l);
}
export function onLangChange(fn) { listeners.add(fn); }

/** 取消息并替换 {name} 占位符；缺失的键原样返回键名（便于发现遗漏） */
export function t(key, params) {
  let s = MESSAGES[lang][key];
  if (s === undefined) s = MESSAGES.en[key];
  if (s === undefined) return key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? String(params[k]) : m));
  return s;
}
export const has = (key) => MESSAGES.en[key] !== undefined;

/** 翻译带 data-i18n / data-i18n-title / data-i18n-aria / data-i18n-ph 属性的元素 */
export function applyI18n(root) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
}
