// 前端三语支持：语言表按需加载，选择保存在 localStorage，默认取浏览器语言。
export const LANGS = [['zh', '中文'], ['ja', '日本語'], ['en', 'English']];
const LOCALES = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };
let table = {};
let current = 'en';

export function detectLang() {
  let saved = null;
  try { saved = localStorage.getItem('pw_lang'); } catch (e) { /* 隐私模式下可能不可用 */ }
  if (saved && LOCALES[saved]) return saved;
  for (const l of (navigator.languages || [navigator.language || 'en'])) {
    const s = String(l).toLowerCase();
    if (s.startsWith('zh')) return 'zh';
    if (s.startsWith('ja')) return 'ja';
    if (s.startsWith('en')) return 'en';
  }
  return 'en';
}

export async function setLang(lang) {
  if (!LOCALES[lang]) lang = 'en';
  const res = await fetch('/i18n/' + lang + '.json');
  if (!res.ok) throw new Error('cannot load language ' + lang);
  table = await res.json();
  current = lang;
  try { localStorage.setItem('pw_lang', lang); } catch (e) { /* 忽略 */ }
  document.documentElement.lang = LOCALES[lang];
}

export function lang() { return current; }
export function locale() { return LOCALES[current]; }

// 取文案并替换 {name} 占位符；缺失时返回键名本身，便于发现遗漏。
export function t(key, vars) {
  let s = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key;
  if (vars) for (const k of Object.keys(vars)) s = s.split('{' + k + '}').join(String(vars[k]));
  return s;
}

export function has(key) { return Object.prototype.hasOwnProperty.call(table, key); }

// 把服务端的 "原因码: 细节" 翻译成当前语言。
export function reason(message) {
  if (!message) return t('reason.unknown');
  const i = message.indexOf(':');
  const code = (i < 0 ? message : message.slice(0, i)).trim();
  const detail = i < 0 ? '' : message.slice(i + 1).trim();
  if (!has('reason.' + code)) return message;
  return detail ? t('reason.' + code) + ' (' + detail + ')' : t('reason.' + code);
}
