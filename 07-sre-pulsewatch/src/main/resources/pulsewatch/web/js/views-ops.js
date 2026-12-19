// 事件、告警（渠道 / 规则 / 投递日志）、维护窗口。
import { t, reason, LANGS } from './i18n.js';
import { h, clear, toast, confirmDialog, modal, fmtTime, fmtDuration, field, showFormError, emptyState } from './dom.js';
import { api, can } from './api.js';
import { pageHead, incidentTable } from './views-main.js';

// ---------- 事件 ----------

export async function incidents(el) {
  const sel = h('select', { 'aria-label': t('inc.filter') },
    h('option', { value: '' }, t('inc.all')), h('option', { value: 'open' }, t('inc.open')), h('option', { value: 'closed' }, t('inc.closed')));
  const body = h('div');
  el.append(pageHead(t('nav.incidents')), h('div', { class: 'toolbar' }, sel), body);
  async function refresh() {
    const d = await api('GET', '/api/incidents?limit=200' + (sel.value ? '&status=' + sel.value : ''));
    clear(body).appendChild(d.incidents.length ? incidentTable(d.incidents) : emptyState(t('inc.empty')));
  }
  sel.addEventListener('change', refresh);
  await refresh();
  return { refresh };
}

export async function incidentDetail(el, [id]) {
  const info = h('div');
  const notes = h('div');
  const ta = h('textarea', { name: 'text', rows: 3, maxlength: 2000, required: true, 'aria-label': t('inc.note_placeholder'), placeholder: t('inc.note_placeholder') });
  const form = h('form', { class: 'form', novalidate: true }, h('div', { class: 'field' }, ta, h('div', { class: 'field-error', role: 'alert' })),
    h('button', { class: 'btn primary', type: 'submit' }, t('inc.add_note')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/incidents/' + id + '/notes', { text: ta.value }); ta.value = ''; await refresh(); } catch (err) { showFormError(form, err); }
  });
  el.append(info, h('h2', null, t('inc.notes')), notes, can.edit() ? form : null);
  async function refresh() {
    const i = await api('GET', '/api/incidents/' + id);
    const dur = i.status === 'open' ? Date.now() - i.startedAt : i.durationMs;
    const ackBtn = can.edit() && i.status === 'open' ? h('button', { class: 'btn ' + (i.ackAt ? '' : 'primary'), type: 'button', id: 'ack-btn', onclick: async () => {
      try { await api('POST', '/api/incidents/' + id + '/ack', { ack: !i.ackAt }); await refresh(); } catch (e) { toast(e.message, 'error'); }
    } }, i.ackAt ? t('inc.unack') : t('inc.acknowledge')) : null;
    clear(info).append(
      h('nav', { class: 'crumbs', 'aria-label': t('common.breadcrumb') }, h('a', { href: '#/incidents' }, t('nav.incidents')), ' / ', h('span', null, '#' + i.id)),
      h('div', { class: 'page-head' }, h('h1', null, i.monitorName, ' ',
        h('span', { class: 'badge inc-' + i.status }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('inc.' + i.status))),
        h('div', { class: 'actions' }, ackBtn, h('a', { class: 'btn', href: '#/monitors/' + i.monitorId }, t('inc.view_monitor')))),
      h('dl', { class: 'kv card' },
        h('dt', null, t('inc.started')), h('dd', null, fmtTime(i.startedAt)),
        h('dt', null, t('inc.ended')), h('dd', null, i.endedAt ? fmtTime(i.endedAt) : t('inc.ongoing')),
        h('dt', null, t('inc.duration')), h('dd', null, fmtDuration(dur)),
        h('dt', null, t('inc.cause')), h('dd', null, reason(i.cause)),
        h('dt', null, t('inc.ack')), h('dd', { id: 'ack-state' }, i.ackAt ? t('inc.acked_by', { user: i.ackBy }) + ' · ' + fmtTime(i.ackAt) : t('inc.not_acked')),
        i.demo ? h('dt', null, t('common.demo')) : null, i.demo ? h('dd', null, t('inc.demo_note')) : null));
    clear(notes).appendChild((i.notes || []).length ? h('ul', { class: 'notes' }, i.notes.map((n) => h('li', null,
      h('div', { class: 'note-meta' }, h('b', null, n.user), ' · ', fmtTime(n.at)), h('div', { class: 'note-text' }, n.text)))) : h('p', { class: 'muted' }, t('inc.no_notes')));
  }
  await refresh();
  return { refresh };
}

// ---------- 作用范围编辑（规则和维护窗口共用） ----------

function scopeEditor(obj, monitors) {
  const sel = h('select', { name: 'scope' }, ['all', 'monitor', 'tag'].map((x) => h('option', { value: x, selected: (obj.scope || 'all') === x }, t('scope.' + x))));
  const picked = new Set(obj.monitorIds || []);
  const monBox = h('div', { class: 'checklist', role: 'group', 'aria-label': t('scope.monitor') }, monitors.length ? monitors.map((m) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', value: m.id, checked: picked.has(m.id), name: 'monitorIds' }), m.name)) : h('span', { class: 'muted' }, t('mon.empty')));
  const tagInp = h('input', { name: 'tags', placeholder: 'prod, api' });
  tagInp.value = (obj.tags || []).join(', ');
  const monField = h('div', { class: 'field' }, h('span', { class: 'label' }, t('scope.pick_monitors')), monBox, h('div', { class: 'field-error', role: 'alert' }));
  const tagField = field(t('scope.tags'), tagInp);
  const sync = () => { monField.hidden = sel.value !== 'monitor'; tagField.hidden = sel.value !== 'tag'; };
  sel.addEventListener('change', sync);
  sync();
  return {
    el: h('div', null, field(t('scope.label'), sel), monField, tagField),
    value: () => ({ scope: sel.value,
      monitorIds: [...monBox.querySelectorAll('input:checked')].map((x) => Number(x.value)),
      tags: tagInp.value.split(/[,，、]/).map((x) => x.trim()).filter(Boolean) }),
  };
}

function scopeText(o, monitors) {
  if (o.scope === 'monitor') {
    const names = (o.monitorIds || []).map((id) => (monitors.find((m) => m.id === id) || {}).name || '#' + id);
    return t('scope.monitor') + ': ' + names.join(', ');
  }
  if (o.scope === 'tag') return t('scope.tag') + ': ' + (o.tags || []).join(', ');
  return t('scope.all');
}

function formModal(title, form, onSubmit) {
  const m = modal(title, form, [
    { label: t('common.cancel'), action: (c) => c() },
    { label: t('common.save'), kind: 'primary', action: () => form.requestSubmit() },
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await onSubmit(); m.close(); toast(t('common.saved'), 'ok'); } catch (err) { showFormError(form, err); }
  });
  const first = form.querySelector('input,select,textarea');
  if (first) first.focus();
  return m;
}

async function removeItem(path, name, refresh) {
  if (!await confirmDialog(t('common.delete_confirm', { name }), t('common.delete'), true)) return;
  try { await api('DELETE', path); toast(t('common.deleted'), 'ok'); await refresh(); } catch (e) { toast(e.message, 'error'); }
}

function simpleTable(headers, rows) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, headers.map((x) => h('th', { scope: 'col' }, x)))), h('tbody', null, rows)));
}

// ---------- 告警 ----------

export async function alerting(el) {
  let tab = 'channels';
  const body = h('div');
  const tabs = h('div', { class: 'tabs', role: 'tablist' }, ['channels', 'rules', 'deliveries'].map((x) =>
    h('button', { type: 'button', role: 'tab', 'aria-selected': String(x === tab), class: x === tab ? 'active' : '', dataset: { tab: x }, onclick: async (e) => {
      tab = x;
      for (const b of tabs.children) { b.classList.toggle('active', b === e.currentTarget); b.setAttribute('aria-selected', String(b === e.currentTarget)); }
      await refresh();
    } }, t('alert.tab_' + x))));
  el.append(pageHead(t('nav.alerting')), tabs, body);

  function channelForm(c) {
    const typeSel = h('select', { name: 'type', disabled: !!c.id }, ['webhook', 'slack', 'file'].map((x) => h('option', { value: x, selected: c.type === x }, t('chan.type_' + x))));
    const name = h('input', { name: 'name', required: true, maxlength: 80, value: c.name || '' });
    const url = h('input', { name: 'url', type: 'url', value: c.url || '', placeholder: 'https://hooks.example.internal/…' });
    const file = h('input', { name: 'file', value: c.file || '', placeholder: 'alerts.log' });
    const hdr = h('textarea', { name: 'headers', rows: 2, spellcheck: 'false', placeholder: 'Authorization: Bearer …' });
    hdr.value = Object.entries(c.headers || {}).map(([k, v]) => k + ': ' + v).join('\n');
    const langSel = h('select', { name: 'lang' }, h('option', { value: '' }, t('chan.lang_default')), LANGS.map(([code, n]) => h('option', { value: code, selected: c.lang === code }, n)));
    const enabled = h('input', { type: 'checkbox', name: 'enabled', checked: c.enabled !== false });
    const fUrl = field(t('chan.url'), url, t('chan.url_hint')), fFile = field(t('chan.file'), file, t('chan.file_hint')), fHdr = field(t('chan.headers'), hdr, t('form.headers_hint'));
    const sync = () => { fUrl.hidden = typeSel.value === 'file'; fFile.hidden = typeSel.value !== 'file'; fHdr.hidden = typeSel.value !== 'webhook'; };
    typeSel.addEventListener('change', sync);
    sync();
    const form = h('form', { class: 'form', novalidate: true }, field(t('mon.name'), name), field(t('mon.type'), typeSel), fUrl, fHdr, fFile,
      field(t('chan.lang'), langSel), h('label', { class: 'check' }, enabled, t('common.enabled')));
    formModal(c.id ? t('chan.edit') : t('chan.add'), form, async () => {
      const b = { name: name.value, type: typeSel.value, lang: langSel.value, enabled: enabled.checked };
      if (c.id) b.version = c.version;
      if (b.type === 'file') b.file = file.value;
      else {
        b.url = url.value;
        if (b.type === 'webhook') {
          b.headers = {};
          for (const line of hdr.value.split('\n')) {
            if (!line.trim()) continue;
            const i = line.indexOf(':');
            if (i <= 0) { const e = new Error(t('form.bad_header', { line: line.trim() })); e.field = 'headers'; throw e; }
            b.headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
          }
        }
      }
      if (c.id) await api('PUT', '/api/channels/' + c.id, b); else await api('POST', '/api/channels', b);
      await refresh();
    });
  }

  function ruleForm(r, monitors, channels) {
    const name = h('input', { name: 'name', required: true, maxlength: 80, value: r.name || '' });
    const scope = scopeEditor(r, monitors);
    const ev = r.events || { down: true, recovery: true };
    const evBox = h('div', { class: 'checklist', role: 'group', 'aria-label': t('rule.events') }, ['down', 'recovery', 'cert', 'slow'].map((x) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', value: x, checked: !!ev[x], name: 'events' }), t('event.' + x))));
    const slow = h('input', { name: 'slowMinutes', type: 'number', min: 1, max: 1440, value: r.slowMinutes || 5 });
    const ren = h('input', { name: 'renotifyMinutes', type: 'number', min: 0, max: 10080, value: r.renotifyMinutes || 0 });
    const picked = new Set(r.channelIds || []);
    const chBox = h('div', { class: 'checklist', role: 'group', 'aria-label': t('rule.channels') }, channels.length ? channels.map((c) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', value: c.id, checked: picked.has(c.id), name: 'channelIds' }), c.name)) : h('span', { class: 'muted' }, t('chan.empty')));
    const enabled = h('input', { type: 'checkbox', name: 'enabled', checked: r.enabled !== false });
    const form = h('form', { class: 'form', novalidate: true }, field(t('mon.name'), name), scope.el,
      h('div', { class: 'field' }, h('span', { class: 'label' }, t('rule.events')), evBox, h('div', { class: 'field-error', role: 'alert' })),
      h('div', { class: 'grid2' }, field(t('rule.slow_minutes'), slow, t('rule.slow_hint')), field(t('rule.renotify'), ren, t('rule.renotify_hint'))),
      h('div', { class: 'field' }, h('span', { class: 'label' }, t('rule.channels')), chBox, h('div', { class: 'field-error', role: 'alert' })),
      h('label', { class: 'check' }, enabled, t('common.enabled')));
    formModal(r.id ? t('rule.edit') : t('rule.add'), form, async () => {
      const events = {};
      for (const c of evBox.querySelectorAll('input')) events[c.value] = c.checked;
      const b = Object.assign({ name: name.value, enabled: enabled.checked, events, slowMinutes: Number(slow.value || 5), renotifyMinutes: Number(ren.value || 0),
        channelIds: [...chBox.querySelectorAll('input:checked')].map((x) => Number(x.value)) }, scope.value());
      if (r.id) b.version = r.version;
      if (r.id) await api('PUT', '/api/rules/' + r.id, b); else await api('POST', '/api/rules', b);
      await refresh();
    });
  }

  async function refresh() {
    if (tab === 'channels') {
      const d = await api('GET', '/api/channels');
      const frag = document.createDocumentFragment();
      if (can.admin()) frag.appendChild(h('div', { class: 'toolbar' }, h('button', { class: 'btn primary', type: 'button', id: 'add-channel', onclick: () => channelForm({ type: 'webhook' }) }, t('chan.add'))));
      else frag.appendChild(h('p', { class: 'hint' }, t('chan.admin_only')));
      frag.appendChild(d.channels.length ? simpleTable([t('mon.name'), t('mon.type'), t('chan.destination'), t('common.state'), ''], d.channels.map((c) => h('tr', null,
        h('td', { 'data-label': t('mon.name') }, c.name), h('td', { 'data-label': t('mon.type') }, t('chan.type_' + c.type)),
        h('td', { 'data-label': t('chan.destination'), class: 'mono wrap' }, c.type === 'file' ? c.file : c.url),
        h('td', { 'data-label': t('common.state') }, c.enabled ? t('common.enabled') : t('common.disabled')),
        h('td', { class: 'row-actions' }, can.admin() ? [
          h('button', { class: 'btn', type: 'button', onclick: async () => {
            try { const r = await api('POST', '/api/channels/' + c.id + '/test'); toast(r.ok ? t('chan.test_ok') : t('chan.test_failed', { error: r.error }), r.ok ? 'ok' : 'error'); } catch (e) { toast(e.message, 'error'); }
          } }, t('chan.test')),
          h('button', { class: 'btn', type: 'button', onclick: () => channelForm(c) }, t('common.edit')),
          h('button', { class: 'btn danger', type: 'button', onclick: () => removeItem('/api/channels/' + c.id, c.name, refresh) }, t('common.delete'))] : null)))) : emptyState(t('chan.empty')));
      clear(body).appendChild(frag);
    } else if (tab === 'rules') {
      const [d, m, c] = await Promise.all([api('GET', '/api/rules'), api('GET', '/api/monitors'), api('GET', '/api/channels')]);
      const frag = document.createDocumentFragment();
      if (can.edit()) frag.appendChild(h('div', { class: 'toolbar' }, h('button', { class: 'btn primary', type: 'button', id: 'add-rule', onclick: () => ruleForm({}, m.monitors, c.channels) }, t('rule.add'))));
      frag.appendChild(d.rules.length ? simpleTable([t('mon.name'), t('scope.label'), t('rule.events'), t('rule.channels'), t('common.state'), ''], d.rules.map((r) => h('tr', null,
        h('td', { 'data-label': t('mon.name') }, r.name), h('td', { 'data-label': t('scope.label') }, scopeText(r, m.monitors)),
        h('td', { 'data-label': t('rule.events') }, Object.keys(r.events).filter((k) => r.events[k]).map((k) => t('event.' + k)).join(', ')),
        h('td', { 'data-label': t('rule.channels') }, r.channelIds.map((id) => (c.channels.find((x) => x.id === id) || {}).name || '#' + id).join(', ')),
        h('td', { 'data-label': t('common.state') }, r.enabled ? t('common.enabled') : t('common.disabled')),
        h('td', { class: 'row-actions' }, can.edit() ? [
          h('button', { class: 'btn', type: 'button', onclick: () => ruleForm(r, m.monitors, c.channels) }, t('common.edit')),
          h('button', { class: 'btn danger', type: 'button', onclick: () => removeItem('/api/rules/' + r.id, r.name, refresh) }, t('common.delete'))] : null)))) : emptyState(t('rule.empty')));
      clear(body).appendChild(frag);
    } else {
      const d = await api('GET', '/api/deliveries?limit=200');
      clear(body).appendChild(d.deliveries.length ? simpleTable([t('det.time'), t('rule.event'), t('inc.monitor'), t('alert.channel'), t('common.state'), t('alert.attempts'), t('alert.detail')], d.deliveries.map((x) => h('tr', null,
        h('td', { 'data-label': t('det.time') }, fmtTime(x.createdAt)), h('td', { 'data-label': t('rule.event') }, t('event.' + x.event)),
        h('td', { 'data-label': t('inc.monitor') }, x.monitorName || '—'), h('td', { 'data-label': t('alert.channel') }, x.channelName || '—'),
        h('td', { 'data-label': t('common.state') }, h('span', { class: 'badge dl-' + x.status }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('dstatus.' + x.status))),
        h('td', { 'data-label': t('alert.attempts'), class: 'num' }, x.attempts),
        h('td', { 'data-label': t('alert.detail'), class: 'wrap' }, x.status === 'suppressed' ? t('suppress.' + x.reason) : (x.lastError || ''))))) : emptyState(t('alert.no_deliveries')));
    }
  }
  await refresh();
  return { refresh: () => (tab === 'deliveries' ? refresh() : null) };
}

// ---------- 维护窗口 ----------

const ZONES = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Australia/Sydney'];

export async function maintenance(el) {
  const body = h('div');
  el.append(pageHead(t('nav.maintenance'), can.edit() ? h('button', { class: 'btn primary', type: 'button', id: 'add-window', onclick: () => edit({}) }, t('mw.add')) : null),
    h('p', { class: 'hint' }, t('mw.intro')), body);
  let monitors = [];

  function edit(w) {
    const name = h('input', { name: 'name', required: true, maxlength: 80, value: w.name || '' });
    const typeSel = h('select', { name: 'type' }, ['once', 'weekly'].map((x) => h('option', { value: x, selected: (w.type || 'once') === x }, t('mw.type_' + x))));
    let browserTz = 'UTC';
    try { browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { /* 用 UTC */ }
    const tz = h('input', { name: 'timezone', required: true, list: 'tz-list', value: w.timezone || browserTz });
    const dl = h('datalist', { id: 'tz-list' }, [...new Set([browserTz, ...ZONES])].map((z) => h('option', { value: z })));
    const start = h('input', { name: 'start', type: 'datetime-local', value: w.start || '' });
    const end = h('input', { name: 'end', type: 'datetime-local', value: w.end || '' });
    const days = new Set(w.days || []);
    const dayBox = h('div', { class: 'checklist row', role: 'group', 'aria-label': t('mw.days') }, [1, 2, 3, 4, 5, 6, 7].map((d) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', value: d, checked: days.has(d), name: 'days' }), t('day.' + d))));
    const st = h('input', { name: 'startTime', type: 'time', value: w.startTime || '02:00' });
    const dur = h('input', { name: 'durationMin', type: 'number', min: 1, max: 1440, value: w.durationMin || 60 });
    const scope = scopeEditor(w, monitors);
    const enabled = h('input', { type: 'checkbox', name: 'enabled', checked: w.enabled !== false });
    const once = h('div', { class: 'grid2' }, field(t('mw.start'), start), field(t('mw.end'), end));
    const weekly = h('div', null, h('div', { class: 'field' }, h('span', { class: 'label' }, t('mw.days')), dayBox, h('div', { class: 'field-error', role: 'alert' })),
      h('div', { class: 'grid2' }, field(t('mw.start_time'), st), field(t('mw.duration'), dur)));
    const sync = () => { once.hidden = typeSel.value !== 'once'; weekly.hidden = typeSel.value !== 'weekly'; };
    typeSel.addEventListener('change', sync);
    sync();
    const form = h('form', { class: 'form', novalidate: true }, field(t('mon.name'), name), h('div', { class: 'grid2' }, field(t('mon.type'), typeSel), field(t('mw.timezone'), tz, t('mw.timezone_hint'))), dl,
      once, weekly, scope.el, h('label', { class: 'check' }, enabled, t('common.enabled')));
    formModal(w.id ? t('mw.edit') : t('mw.add'), form, async () => {
      const b = Object.assign({ name: name.value, type: typeSel.value, timezone: tz.value, enabled: enabled.checked }, scope.value());
      if (w.id) b.version = w.version;
      if (b.type === 'once') { b.start = start.value; b.end = end.value; }
      else { b.days = [...dayBox.querySelectorAll('input:checked')].map((x) => Number(x.value)); b.startTime = st.value; b.durationMin = Number(dur.value || 60); }
      if (w.id) await api('PUT', '/api/maintenance/' + w.id, b); else await api('POST', '/api/maintenance', b);
      await refresh();
    });
  }

  function when(w) {
    if (w.type === 'weekly') return t('mw.weekly_text', { days: (w.days || []).map((d) => t('day.' + d)).join(' '), time: w.startTime, min: w.durationMin, tz: w.timezone });
    return (w.start || '').replace('T', ' ') + ' → ' + (w.end || '').replace('T', ' ') + ' (' + w.timezone + ')';
  }

  async function refresh() {
    const [d, m] = await Promise.all([api('GET', '/api/maintenance'), api('GET', '/api/monitors')]);
    monitors = m.monitors;
    clear(body).appendChild(d.maintenance.length ? simpleTable([t('mon.name'), t('mw.when'), t('scope.label'), t('common.state'), ''], d.maintenance.map((w) => h('tr', null,
      h('td', { 'data-label': t('mon.name') }, w.name), h('td', { 'data-label': t('mw.when') }, when(w)),
      h('td', { 'data-label': t('scope.label') }, scopeText(w, monitors)),
      h('td', { 'data-label': t('common.state') }, w.active ? h('span', { class: 'badge st-degraded' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('mw.active')) : (w.enabled ? t('common.enabled') : t('common.disabled'))),
      h('td', { class: 'row-actions' }, can.edit() ? [
        h('button', { class: 'btn', type: 'button', onclick: () => edit(w) }, t('common.edit')),
        h('button', { class: 'btn danger', type: 'button', onclick: () => removeItem('/api/maintenance/' + w.id, w.name, refresh) }, t('common.delete'))] : null)))) : emptyState(t('mw.empty')));
  }
  await refresh();
  return null;
}

export { formModal, simpleTable, removeItem };
