// 公开状态页：不需要登录，只展示管理员选择公开的监控。
import { t, setLang, detectLang, lang, LANGS } from './i18n.js';
import { h, fmtTime, fmtDuration, fmtPct } from './dom.js';
import { uptimeBar, uptimeLegend } from './chart.js';

const root = document.getElementById('status-root');
let timer = null;
let loadSeq = 0;

function langSelect() {
  const sel = h('select', { class: 'lang-select', 'aria-label': t('common.language'), id: 'lang-select' });
  for (const [code, name] of LANGS) sel.appendChild(h('option', { value: code, selected: code === lang() }, name));
  sel.addEventListener('change', async () => { await setLang(sel.value); load(); });
  return sel;
}

function badge(status) {
  const key = status === 'maintenance' ? 'sp.maintenance' : 'status.' + status;
  return h('span', { class: 'badge st-' + (status === 'maintenance' ? 'paused' : status) }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t(key));
}

async function load() {
  const seq = ++loadSeq;
  let res, d;
  try {
    res = await fetch('/api/public/status', { headers: { 'Accept-Language': lang() }, cache: 'no-store' });
    if (res.ok) d = await res.json();
  } catch (e) {
    res = null;
  }
  // 等到数据准备好再替换页面，避免语言切换时出现空白或旧请求覆盖新内容。
  if (seq !== loadSeq) return;
  if (!res || !res.ok) {
    document.title = t('sp.page_title');
    root.replaceChildren(h('main', { class: 'status-page' }, h('div', { class: 'status-top' }, h('h1', null, t('sp.page_title')), langSelect()),
      h('div', { class: 'banner info' }, res && res.status === 404 ? t('sp.disabled') : t('common.load_failed'))));
    return;
  }
  document.title = d.title;
  const main = h('main', { class: 'status-page' },
    h('div', { class: 'status-top' }, h('h1', null, d.title), langSelect()),
    d.description ? h('p', { class: 'muted' }, d.description) : null,
    h('div', { class: 'overall ov-' + d.overall, id: 'overall' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('sp.overall_' + d.overall)));
  for (const sec of d.sections) {
    if (!sec.monitors.length) continue;
    main.appendChild(h('section', { class: 'card' }, h('h2', null, sec.name), sec.monitors.map((m) => h('div', { class: 'sp-row' },
      h('div', { class: 'sp-row-head' }, h('span', { class: 'strong' }, m.name), badge(m.status)),
      uptimeBar(m.days, true),
      h('div', { class: 'sp-row-foot muted' }, t('sp.uptime90') + ': ' + fmtPct(m.uptime90))))));
  }
  if (d.sections.some((x) => x.monitors.length)) main.appendChild(uptimeLegend());
  main.appendChild(h('h2', null, t('sp.history')));
  main.appendChild(d.incidents.length ? h('ul', { class: 'sp-incidents' }, d.incidents.map((i) => h('li', null,
    h('span', { class: 'badge inc-' + i.status }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('inc.' + i.status)), ' ',
    h('span', { class: 'strong' }, i.monitor), ' · ', fmtTime(i.startedAt), ' · ',
    i.status === 'open' ? t('inc.ongoing') : t('sp.lasted', { d: fmtDuration(i.durationMs) })))) : h('p', { class: 'muted' }, t('sp.no_incidents')));
  main.appendChild(h('footer', { class: 'status-foot muted' }, t('sp.updated', { time: fmtTime(d.generatedAt) }), ' · ', t('sp.powered')));
  root.replaceChildren(main);
}

(async () => {
  await setLang(detectLang());
  await load();
  timer = setInterval(() => { if (!document.hidden) load(); }, 60000);
  void timer;
})();
