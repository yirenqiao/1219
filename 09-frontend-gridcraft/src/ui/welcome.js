// 欢迎页 / 文档管理：新建、模板、导入、最近文档（打开、重命名、复制、删除）
import { h, $, clear } from './dom.js';
import { t, LANGS, getLang } from '../i18n/index.js';
import { buildTemplate, TEMPLATE_IDS } from '../core/templates.js';
import * as store from './storage.js';
import { importDialog, prompt, confirm } from './dialogs.js';
import { icon } from './menus.js';

export function hideWelcome() { const w = $('#welcome'); w.hidden = true; clear(w); document.body.classList.remove('welcoming'); }

export async function showWelcome(app) {
  const w = clear($('#welcome'));
  w.hidden = false;
  document.body.classList.add('welcoming');
  const langSel = h('select', { 'aria-label': t('welcome.language') }, LANGS.map(([id, name]) => h('option', { value: id, text: name })));
  langSel.value = getLang();
  langSel.addEventListener('change', () => app.setLanguage(langSel.value));
  const canClose = !!app.doc;
  const closeBtn = canClose ? h('button', { class: 'btn', text: t('welcome.back'), onclick: () => { hideWelcome(); app.focusGrid(); } }) : null;
  const head = h('header', { class: 'welcome-head' }, h('img', { src: 'icons/icon.svg', alt: '', width: 48, height: 48 }), h('div', null, h('h1', { text: 'GridCraft' }), h('p', { text: t('welcome.tagline') })), h('div', { class: 'spacer' }), langSel, closeBtn);
  const card = (label, desc, ic, fn, id) => { const b = h('button', { class: 'card', id, type: 'button' }, h('span', { class: 'card-icon' }, icon(ic)), h('span', { class: 'card-title', text: label }), h('span', { class: 'card-desc', text: desc })); b.addEventListener('click', fn); return b; };
  const start = h('div', { class: 'cards' },
    card(t('welcome.blank'), t('welcome.blankDesc'), 'plus', () => app.createDoc(t('doc.untitled'), app.blankWorkbook()), 'new-blank'),
    card(t('welcome.import'), t('welcome.importDesc'), 'menu', () => importDialog(app), 'new-import'));
  const tpl = h('div', { class: 'cards' });
  const tplIcon = { budget: 'currency', sales: 'chart', schedule: 'freeze', gradebook: 'autosum', loan: 'percent' };
  for (const id of TEMPLATE_IDS) {
    tpl.append(card(t('tpl.' + id), t('tpl.' + id + 'Desc'), tplIcon[id], async () => { const { name, wb } = buildTemplate(id, app.loc); await app.createDoc(name, wb); }, 'tpl-' + id));
  }
  const recent = h('div', { class: 'doc-list', role: 'list' });
  const usage = h('p', { class: 'field-hint' });
  const fmtTime = (ts) => new Date(ts).toLocaleString(app.loc === 'zh' ? 'zh-CN' : app.loc === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
  const refresh = async () => {
    clear(recent);
    let docs = [];
    try { docs = await store.listDocs(); } catch { recent.append(h('p', { class: 'field-hint', text: t('welcome.noStorage') })); return; }
    if (!docs.length) recent.append(h('p', { class: 'field-hint', text: t('welcome.noDocs') }));
    for (const d of docs) {
      const open = h('button', { class: 'doc-open', type: 'button' }, h('span', { class: 'doc-name-text', text: d.name }), h('span', { class: 'doc-time', text: fmtTime(d.modified) }));
      open.addEventListener('click', () => app.openDoc(d.id));
      const act = (label, fn, cls = '') => h('button', { class: 'btn small ' + cls, type: 'button', text: label, onclick: fn });
      recent.append(h('div', { class: 'doc-row', role: 'listitem', dataset: { doc: d.id } }, open,
        act(t('welcome.rename'), async () => { const v = await prompt(app, t('welcome.rename'), t('welcome.docName'), d.name); if (v !== null && v.trim()) { await store.touchDoc(d.id, { name: v.trim().slice(0, 120) }); if (app.doc && app.doc.id === d.id) { app.doc.name = v.trim().slice(0, 120); $('#doc-name').value = app.doc.name; } refresh(); } }),
        act(t('welcome.duplicate'), async () => { const res = await store.loadDoc(d.id); if (!res) return; const info = { id: store.newId(), name: t('sheet.copyOf', { name: d.name }).slice(0, 120), created: Date.now() }; await store.saveDoc(info, res.wb, null, 0); refresh(); }),
        act(t('welcome.delete'), async () => {
          if (!(await confirm(app, t('welcome.delete'), t('welcome.deleteConfirm', { name: d.name })))) return;
          const wasOpen = app.doc && app.doc.id === d.id;
          if (wasOpen) { app.releaseLock(); app.doc = null; clearTimeout(app.saveTimer); app.dirty = new Map(); }
          await store.deleteDoc(d.id);
          if (app.channel) app.channel.postMessage({ type: 'deleted', doc: d.id, from: app.tabId });
          try { if (localStorage.getItem('gc.lastDoc') === d.id) localStorage.removeItem('gc.lastDoc'); } catch { /* 忽略 */ }
          if (wasOpen) { app.openWorkbook(app.blankWorkbook(), null, 0); showWelcome(app); } else refresh();
        }, 'danger')));
    }
    const est = await store.storageEstimate();
    if (est.quota) usage.textContent = t('about.storage', { used: (est.usage / 1048576).toFixed(1) + ' MB', quota: (est.quota / 1048576).toFixed(0) + ' MB' });
  };
  const inner = h('div', { class: 'welcome-inner' }, head, h('h2', { text: t('welcome.start') }), start, h('h2', { text: t('welcome.templates') }), tpl, h('h2', { text: t('welcome.recent') }), recent, usage, h('p', { class: 'field-hint', text: t('about.privacy') }));
  w.append(inner);
  // 拖放文件导入
  w.ondragover = (e) => { e.preventDefault(); };
  w.ondrop = (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) app.importFile(f).catch(() => {}); };
  w.onkeydown = (e) => { if (e.key === 'Escape' && canClose) { hideWelcome(); app.focusGrid(); } e.stopPropagation(); };
  await refresh();
  const first = w.querySelector('#new-blank');
  if (first && !w.hidden && !document.querySelector('.dialog-backdrop')) first.focus();
}
