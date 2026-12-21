// 仪表盘、监控列表、监控详情、监控表单。
import { t, reason } from './i18n.js';
import { h, clear, toast, confirmDialog, statusBadge, fmtTime, fmtAgo, fmtPct, fmtMs, fmtDuration, field, showFormError, emptyState } from './dom.js';
import { api, can, session } from './api.js';
import { latencyChart, uptimeBar, uptimeLegend } from './chart.js';

export function pageHead(title, ...actions) {
  return h('div', { class: 'page-head' }, h('h1', null, title), h('div', { class: 'actions' }, actions));
}

function tile(label, value, cls) {
  return h('div', { class: 'tile ' + (cls || '') }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value));
}

function tagChips(tags) {
  return h('span', { class: 'chips' }, (tags || []).map((x) => h('span', { class: 'chip' }, x)));
}

export function incidentRow(i) {
  const dur = i.status === 'open' ? Date.now() - i.startedAt : i.durationMs;
  return h('tr', null,
    h('td', { 'data-label': t('inc.status') }, h('span', { class: 'badge inc-' + i.status }, h('span', { class: 'dot', 'aria-hidden': 'true' }), t('inc.' + i.status))),
    h('td', { 'data-label': t('inc.monitor') }, h('a', { href: '#/incidents/' + i.id }, i.monitorName)),
    h('td', { 'data-label': t('inc.started') }, fmtTime(i.startedAt)),
    h('td', { 'data-label': t('inc.duration') }, fmtDuration(dur)),
    h('td', { 'data-label': t('inc.cause') }, reason(i.cause)),
    h('td', { 'data-label': t('inc.ack') }, i.ackAt ? t('inc.acked_by', { user: i.ackBy }) : (i.status === 'open' ? t('inc.not_acked') : '—')));
}

export function incidentTable(list) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, [t('inc.status'), t('inc.monitor'), t('inc.started'), t('inc.duration'), t('inc.cause'), t('inc.ack')]
      .map((x) => h('th', { scope: 'col' }, x)))),
    h('tbody', null, list.map(incidentRow))));
}

// ---------- 仪表盘 ----------

export async function dashboard(el) {
  const body = h('div');
  el.append(pageHead(t('nav.dashboard'),
    can.edit() ? h('a', { class: 'btn primary', href: '#/monitors/new' }, t('mon.add')) : null), body);
  async function refresh() {
    const [d, m] = await Promise.all([api('GET', '/api/dashboard'), api('GET', '/api/monitors')]);
    const frag = document.createDocumentFragment();
    frag.appendChild(h('div', { class: 'tiles' },
      tile(t('dash.total'), d.total),
      tile(t('status.up'), d.counts.up, 'good'),
      tile(t('status.down'), d.counts.down, d.counts.down ? 'bad' : ''),
      tile(t('status.degraded'), d.counts.degraded, d.counts.degraded ? 'warn' : ''),
      tile(t('status.paused'), d.counts.paused),
      tile(t('dash.uptime24h'), fmtPct(d.uptime24h)),
      tile(t('dash.uptime7d'), fmtPct(d.uptime7d)),
      tile(t('dash.uptime30d'), fmtPct(d.uptime30d))));
    if (d.activeMaintenance.length) {
      frag.appendChild(h('div', { class: 'banner info' }, t('dash.maintenance_active', { names: d.activeMaintenance.map((w) => w.name).join(', ') })));
    }
    frag.appendChild(h('h2', null, t('dash.open_incidents')));
    frag.appendChild(d.openIncidents.length ? incidentTable(d.openIncidents) : h('div', { class: 'banner ok' }, t('dash.all_clear')));
    frag.appendChild(h('h2', null, t('dash.monitors')));
    if (!m.monitors.length) {
      frag.appendChild(emptyState(t('mon.empty'), can.edit() ? h('a', { class: 'btn primary', href: '#/monitors/new' }, t('mon.add')) : null));
    } else {
      const order = { down: 0, degraded: 1, unknown: 2, up: 3, paused: 4 };
      const sorted = m.monitors.slice().sort((a, b) => (order[a.state.status] - order[b.state.status]) || a.name.localeCompare(b.name));
      const shown = sorted.slice(0, 120);
      frag.appendChild(h('div', { class: 'mon-grid' }, shown.map((x) => h('a', { class: 'mon-card st-' + x.state.status, href: '#/monitors/' + x.id },
        h('div', { class: 'mon-card-top' }, h('span', { class: 'mon-name' }, x.name), statusBadge(x.state.status)),
        h('div', { class: 'mon-card-meta' },
          h('span', null, t('mon.latency') + ': ' + fmtMs(x.state.lastLatency)),
          h('span', null, t('mon.uptime24h') + ': ' + fmtPct(x.uptime24h)))))));
      if (sorted.length > shown.length) {
        frag.appendChild(h('p', { class: 'muted' }, h('a', { href: '#/monitors' }, t('dash.more', { n: sorted.length - shown.length }))));
      }
    }
    if (d.recentIncidents.length) {
      frag.appendChild(h('h2', null, t('dash.recent_incidents')));
      frag.appendChild(incidentTable(d.recentIncidents));
    }
    clear(body).appendChild(frag);
  }
  await refresh();
  return { refresh };
}

// ---------- 监控列表 ----------

export async function monitors(el) {
  const search = h('input', { type: 'search', placeholder: t('mon.search'), 'aria-label': t('mon.search'), id: 'mon-search' });
  const statusSel = h('select', { 'aria-label': t('mon.filter_status') }, h('option', { value: '' }, t('mon.all_statuses')),
    ['up', 'down', 'degraded', 'paused', 'unknown'].map((x) => h('option', { value: x }, t('status.' + x))));
  const tagSel = h('select', { 'aria-label': t('mon.filter_tag') });
  const body = h('div');
  const count = h('span', { class: 'muted' });
  el.append(pageHead(t('nav.monitors'), can.edit() ? h('a', { class: 'btn primary', href: '#/monitors/new', id: 'add-monitor' }, t('mon.add')) : null),
    h('div', { class: 'toolbar' }, search, statusSel, tagSel, count), body);
  let all = [];
  function draw() {
    const q = search.value.trim().toLowerCase();
    const list = all.filter((m) => (!q || m.name.toLowerCase().includes(q) || String(m.target).toLowerCase().includes(q) || (m.tags || []).some((x) => x.toLowerCase().includes(q)))
      && (!statusSel.value || m.state.status === statusSel.value)
      && (!tagSel.value || (m.tags || []).includes(tagSel.value)));
    count.textContent = t('mon.count', { n: list.length, total: all.length });
    if (!all.length) { clear(body).appendChild(emptyState(t('mon.empty'), can.edit() ? h('a', { class: 'btn primary', href: '#/monitors/new' }, t('mon.add')) : null)); return; }
    if (!list.length) { clear(body).appendChild(emptyState(t('mon.no_match'))); return; }
    const rows = list.map((m) => h('tr', null,
      h('td', { 'data-label': t('mon.status') }, statusBadge(m.state.status), m.inMaintenance ? h('span', { class: 'chip maint' }, t('mon.in_maintenance')) : null),
      h('td', { 'data-label': t('mon.name') }, h('a', { href: '#/monitors/' + m.id, class: 'strong' }, m.name), ' ', tagChips(m.tags)),
      h('td', { 'data-label': t('mon.type') }, t('type.' + m.type)),
      h('td', { 'data-label': t('mon.target'), class: 'mono wrap' }, m.target),
      h('td', { 'data-label': t('mon.latency'), class: 'num' }, fmtMs(m.state.lastLatency)),
      h('td', { 'data-label': t('mon.uptime24h'), class: 'num' }, fmtPct(m.uptime24h)),
      h('td', { 'data-label': t('mon.uptime30d'), class: 'num' }, fmtPct(m.uptime30d)),
      h('td', { 'data-label': t('mon.last_check') }, fmtAgo(m.state.lastCheckAt))));
    clear(body).appendChild(h('div', { class: 'table-wrap' }, h('table', { class: 'table cards' },
      h('thead', null, h('tr', null, [t('mon.status'), t('mon.name'), t('mon.type'), t('mon.target'), t('mon.latency'), t('mon.uptime24h'), t('mon.uptime30d'), t('mon.last_check')]
        .map((x) => h('th', { scope: 'col' }, x)))),
      h('tbody', null, rows))));
  }
  async function refresh() {
    all = (await api('GET', '/api/monitors')).monitors;
    all.sort((a, b) => a.name.localeCompare(b.name));
    const tags = [...new Set(all.flatMap((m) => m.tags || []))].sort();
    const cur = tagSel.value;
    clear(tagSel).append(h('option', { value: '' }, t('mon.all_tags')), ...tags.map((x) => h('option', { value: x, selected: x === cur }, x)));
    draw();
  }
  search.addEventListener('input', draw);
  statusSel.addEventListener('change', draw);
  tagSel.addEventListener('change', draw);
  await refresh();
  return { refresh };
}

// ---------- 监控详情 ----------

export async function monitorDetail(el, [id]) {
  let range = '24h';
  let chartRequest = 0;
  const head = h('div');
  const stats = h('div');
  const chartBox = h('div', { class: 'card' });
  const upBox = h('div', { class: 'card' });
  const checksBox = h('div');
  const incBox = h('div');
  const rangeBtns = h('div', { class: 'segmented', role: 'group', 'aria-label': t('det.range') },
    ['1h', '24h', '7d', '30d'].map((r) => h('button', { type: 'button', class: r === range ? 'active' : '', 'aria-pressed': String(r === range), dataset: { range: r },
      onclick: async (e) => {
        range = r;
        for (const b of rangeBtns.children) { b.classList.toggle('active', b === e.currentTarget); b.setAttribute('aria-pressed', String(b === e.currentTarget)); }
        await drawChart();
      } }, t('range.' + r))));
  el.append(head, stats, h('div', { class: 'section-head' }, h('h2', null, t('det.response_time')), rangeBtns), chartBox,
    h('h2', null, t('det.uptime90')), upBox, h('h2', null, t('det.recent_checks')), checksBox, h('h2', null, t('det.incidents')), incBox);

  async function act(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, 'ok'); await refresh(); } catch (e) { toast(e.message, 'error'); }
  }

  async function drawChart() {
    const request = ++chartRequest;
    const data = await api('GET', '/api/monitors/' + id + '/series?range=' + range);
    if (request !== chartRequest) return;
    // 同一时间范围的后台刷新不打断键盘操作和正在阅读的悬浮提示。
    if (chartBox.dataset.range === range && chartBox.querySelector('.chart-svg:focus, .chart-tip:not([hidden])')) return;
    chartBox.dataset.range = range;
    const sm = data.summary;
    clear(chartBox).append(latencyChart(data),
      h('div', { class: 'mini-stats' },
        h('span', null, t('chart.avg') + ': ', h('b', null, fmtMs(sm.avg))),
        h('span', null, t('chart.p95') + ': ', h('b', null, fmtMs(sm.p95))),
        h('span', null, t('chart.minmax') + ': ', h('b', null, fmtMs(sm.min) + ' – ' + fmtMs(sm.max))),
        h('span', null, t('chart.uptime') + ': ', h('b', null, fmtPct(sm.uptime))),
        h('span', null, t('chart.checks') + ': ', h('b', null, sm.checks))),
      h('p', { class: 'hint' }, t('chart.note')));
  }

  async function refresh() {
    const [m, up, ck, inc] = await Promise.all([
      api('GET', '/api/monitors/' + id), api('GET', '/api/monitors/' + id + '/uptime?days=90'),
      api('GET', '/api/monitors/' + id + '/checks?limit=20'), api('GET', '/api/incidents?monitorId=' + id + '&limit=20')]);
    document.title = m.name + ' · PulseWatch';
    const st = m.state;
    const actions = [];
    if (can.edit()) {
      if (m.type !== 'push' && !m.paused) actions.push(h('button', { class: 'btn', type: 'button', id: 'check-now',
        onclick: () => act(() => api('POST', '/api/monitors/' + id + '/check'), t('det.checked')) }, t('det.check_now')));
      actions.push(h('button', { class: 'btn', type: 'button', id: 'pause-toggle',
        onclick: () => act(() => api('POST', '/api/monitors/' + id + (m.paused ? '/resume' : '/pause'))) }, m.paused ? t('det.resume') : t('det.pause')));
      actions.push(h('a', { class: 'btn', href: '#/monitors/' + id + '/edit' }, t('common.edit')));
      actions.push(h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!await confirmDialog(t('det.delete_confirm', { name: m.name }), t('common.delete'), true)) return;
        try { await api('DELETE', '/api/monitors/' + id); toast(t('common.deleted'), 'ok'); location.hash = '#/monitors'; } catch (e) { toast(e.message, 'error'); }
      } }, t('common.delete')));
    }
    clear(head).append(
      h('nav', { class: 'crumbs', 'aria-label': t('common.breadcrumb') }, h('a', { href: '#/monitors' }, t('nav.monitors')), ' / ', h('span', null, m.name)),
      h('div', { class: 'page-head' },
        h('div', null, h('h1', null, m.name, ' ', statusBadge(st.status)),
          h('div', { class: 'sub' }, h('span', { class: 'chip' }, t('type.' + m.type)), ' ', h('span', { class: 'mono wrap' }, m.type === 'push' ? '' : m.target), ' ', tagChips(m.tags),
            m.demo ? h('span', { class: 'chip demo' }, t('common.demo')) : null,
            m.inMaintenance ? h('span', { class: 'chip maint' }, t('mon.in_maintenance')) : null,
            st.flapping ? h('span', { class: 'chip maint' }, t('det.flapping')) : null)),
        h('div', { class: 'actions' }, actions)));
    const tilesEl = h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('det.last_result')), h('div', { class: 'tile-value small' }, st.lastCheckAt ? reason(st.lastMessage) : '—'),
        h('div', { class: 'tile-sub' }, st.lastCheckAt ? fmtAgo(st.lastCheckAt) : t('det.never_checked'))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('mon.latency')), h('div', { class: 'tile-value' }, fmtMs(st.lastLatency))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('mon.uptime24h')), h('div', { class: 'tile-value' }, fmtPct(m.uptime24h))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('det.uptime7d')), h('div', { class: 'tile-value' }, fmtPct(m.uptime7d))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('mon.uptime30d')), h('div', { class: 'tile-value' }, fmtPct(m.uptime30d))),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, t('det.interval')), h('div', { class: 'tile-value small' }, t('det.every', { s: m.intervalSec })),
        h('div', { class: 'tile-sub' }, t('det.retries', { n: m.retries }))));
    if (st.certDays >= 0) {
      tilesEl.appendChild(h('div', { class: 'tile ' + (st.certDays <= (m.certWarnDays || 0) ? 'warn' : '') }, h('div', { class: 'tile-label' }, t('det.cert')),
        h('div', { class: 'tile-value small' }, t('det.cert_days', { n: st.certDays })), h('div', { class: 'tile-sub' }, st.certNotAfter ? fmtTime(st.certNotAfter) : '')));
    }
    clear(stats).appendChild(tilesEl);
    if (m.type === 'push') {
      const url = location.origin + '/api/push/' + (m.token || '');
      stats.appendChild(h('div', { class: 'card push-box' }, h('h3', null, t('det.push_title')),
        m.token ? h('div', { class: 'copy-row' }, h('code', { class: 'mono wrap', id: 'push-url' }, url),
          h('button', { class: 'btn', type: 'button', onclick: async () => {
            try { await navigator.clipboard.writeText(url); toast(t('common.copied'), 'ok'); } catch (e) { toast(t('common.copy_failed'), 'error'); }
          } }, t('common.copy'))) : h('p', { class: 'muted' }, t('det.push_hidden')),
        h('p', { class: 'hint' }, t('det.push_hint', { s: m.intervalSec, g: m.graceSec })),
        h('p', { class: 'hint' }, t('det.push_last') + ': ' + (st.lastHeartbeatAt ? fmtTime(st.lastHeartbeatAt) : '—'))));
    }
    clear(upBox).append(uptimeBar(up.days), uptimeLegend());
    clear(checksBox).appendChild(ck.checks.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, [t('det.time'), t('mon.status'), t('mon.latency'), t('det.http_code'), t('det.result')].map((x) => h('th', { scope: 'col' }, x)))),
      h('tbody', null, ck.checks.map((c) => h('tr', null,
        h('td', { 'data-label': t('det.time') }, fmtTime(c.ts)), h('td', { 'data-label': t('mon.status') }, statusBadge(c.status)),
        h('td', { 'data-label': t('mon.latency'), class: 'num' }, fmtMs(c.latency)), h('td', { 'data-label': t('det.http_code'), class: 'num' }, c.code > 0 ? c.code : '—'),
        h('td', { 'data-label': t('det.result') }, reason(c.message))))))) : emptyState(t('det.no_checks')));
    clear(incBox).appendChild(inc.incidents.length ? incidentTable(inc.incidents) : emptyState(t('inc.empty')));
    await drawChart();
  }
  await refresh();
  return { refresh };
}

// ---------- 监控表单 ----------

function parseHeaders(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new Error(line.trim());
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export async function monitorForm(el, [id]) {
  if (!can.edit()) { el.appendChild(emptyState(t('common.forbidden'))); return null; }
  const m = id ? await api('GET', '/api/monitors/' + id) : { type: 'http', intervalSec: 60, timeoutSec: 10, retries: 2, method: 'GET',
    expectedStatus: '200-299', keywordMode: 'contains', followRedirects: true, tlsVerify: true, certWarnDays: 14, graceSec: 60, tags: [], headers: {} };
  const minIv = session.info.minIntervalSec || 5;
  const inp = (name, attrs) => h('input', Object.assign({ name, value: m[name] === undefined || m[name] === null ? '' : String(m[name]) }, attrs || {}));
  const num = (name, min, max) => inp(name, { type: 'number', min, max, step: 1, inputmode: 'numeric' });
  const chk = (name) => h('input', { name, type: 'checkbox', checked: !!m[name] });
  const typeSel = h('select', { name: 'type', disabled: !!id }, ['http', 'tcp', 'dns', 'push'].map((x) => h('option', { value: x, selected: m.type === x }, t('type.' + x))));
  const methodSel = h('select', { name: 'method' }, ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((x) => h('option', { value: x, selected: m.method === x }, x)));
  const kwMode = h('select', { name: 'keywordMode' }, ['contains', 'absent', 'regex'].map((x) => h('option', { value: x, selected: m.keywordMode === x }, t('form.kw_' + x))));
  const headersTa = h('textarea', { name: 'headers', rows: 3, spellcheck: 'false', placeholder: 'Authorization: Bearer …' });
  headersTa.value = Object.entries(m.headers || {}).map(([k, v]) => k + ': ' + v).join('\n');
  const bodyTa = h('textarea', { name: 'body', rows: 3, spellcheck: 'false' });
  bodyTa.value = m.body || '';
  const tags = inp('tags', { placeholder: 'prod, api' });
  tags.value = (m.tags || []).join(', ');

  const sections = {
    http: h('fieldset', null, h('legend', null, t('form.http')),
      field(t('form.url'), inp('url', { type: 'url', placeholder: 'https://example.internal/health', required: true })),
      h('div', { class: 'grid2' }, field(t('form.method'), methodSel), field(t('form.expected_status'), inp('expectedStatus'), t('form.expected_status_hint'))),
      field(t('form.headers'), headersTa, t('form.headers_hint')),
      field(t('form.body'), bodyTa),
      h('div', { class: 'grid2' }, field(t('form.keyword_mode'), kwMode), field(t('form.keyword'), inp('keyword'), t('form.keyword_hint'))),
      h('div', { class: 'grid2' }, field(t('form.max_response'), num('maxResponseMs', 0, 600000), t('form.max_response_hint')),
        field(t('form.cert_warn'), num('certWarnDays', 0, 365), t('form.cert_warn_hint'))),
      h('label', { class: 'check' }, chk('followRedirects'), t('form.follow_redirects')),
      h('label', { class: 'check' }, chk('tlsVerify'), t('form.tls_verify'))),
    tcp: h('fieldset', null, h('legend', null, t('form.tcp')),
      h('div', { class: 'grid2' }, field(t('form.host'), inp('host', { required: true })), field(t('form.port'), num('port', 1, 65535))),
      field(t('form.max_response'), num('maxResponseMs', 0, 600000), t('form.max_response_hint'))),
    dns: h('fieldset', null, h('legend', null, t('form.dns')),
      field(t('form.host'), inp('host', { required: true })),
      field(t('form.expected_address'), inp('expectedAddress'), t('form.expected_address_hint'))),
    push: h('fieldset', null, h('legend', null, t('form.push')),
      h('p', { class: 'hint' }, t('form.push_intro')),
      field(t('form.grace'), num('graceSec', 0, 86400), t('form.grace_hint'))),
  };
  const typeBox = h('div');
  const showType = () => { clear(typeBox).appendChild(sections[typeSel.value]); };
  typeSel.addEventListener('change', showType);
  showType();

  const form = h('form', { class: 'form card', novalidate: true, id: 'monitor-form' },
    h('fieldset', null, h('legend', null, t('form.general')),
      field(t('mon.name'), inp('name', { required: true, maxlength: 100 })),
      h('div', { class: 'grid2' }, field(t('mon.type'), typeSel, id ? t('form.type_fixed') : null), field(t('form.tags'), tags, t('form.tags_hint'))),
      h('div', { class: 'grid3' }, field(t('form.interval'), num('intervalSec', minIv, 86400), t('form.interval_hint', { min: minIv })),
        field(t('form.timeout'), num('timeoutSec', 1, 120)), field(t('form.retries'), num('retries', 0, 10), t('form.retries_hint')))),
    typeBox,
    session.info.denyPrivateTargets ? h('p', { class: 'hint' }, t('form.private_denied')) : h('p', { class: 'hint' }, t('form.private_allowed')),
    h('div', { class: 'form-actions' }, h('a', { class: 'btn', href: id ? '#/monitors/' + id : '#/monitors' }, t('common.cancel')),
      h('button', { class: 'btn primary', type: 'submit' }, id ? t('common.save') : t('mon.create'))));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = typeSel.value;
    const val = (name) => { const x = form.querySelector('[name="' + name + '"]'); return x ? x.value : undefined; };
    const n = (name) => { const v = val(name); return v === undefined || v === '' ? undefined : Number(v); };
    const body = { name: val('name'), type, intervalSec: n('intervalSec'), timeoutSec: n('timeoutSec'), retries: n('retries'),
      tags: tags.value.split(/[,，、]/).map((x) => x.trim()).filter(Boolean) };
    if (id) body.version = m.version;
    try {
      if (type === 'http') {
        let hdr;
        try { hdr = parseHeaders(headersTa.value); } catch (ex) { showFormError(form, { field: 'headers', message: t('form.bad_header', { line: ex.message }) }); return; }
        Object.assign(body, { url: val('url'), method: methodSel.value, expectedStatus: val('expectedStatus'), headers: hdr, body: bodyTa.value,
          keyword: val('keyword'), keywordMode: kwMode.value, maxResponseMs: n('maxResponseMs'), certWarnDays: n('certWarnDays'),
          followRedirects: form.querySelector('[name=followRedirects]').checked, tlsVerify: form.querySelector('[name=tlsVerify]').checked });
      } else if (type === 'tcp') {
        Object.assign(body, { host: val('host'), port: n('port'), maxResponseMs: n('maxResponseMs') });
      } else if (type === 'dns') {
        Object.assign(body, { host: val('host'), expectedAddress: val('expectedAddress') });
      } else {
        Object.assign(body, { graceSec: n('graceSec') });
      }
      for (const k of Object.keys(body)) if (body[k] === undefined || (typeof body[k] === 'number' && Number.isNaN(body[k]))) delete body[k];
      const saved = id ? await api('PUT', '/api/monitors/' + id, body) : await api('POST', '/api/monitors', body);
      toast(t('common.saved'), 'ok');
      location.hash = '#/monitors/' + saved.id;
    } catch (err) { showFormError(form, err); }
  });
  el.append(h('nav', { class: 'crumbs', 'aria-label': t('common.breadcrumb') }, h('a', { href: '#/monitors' }, t('nav.monitors')), ' / ', h('span', null, id ? m.name : t('mon.add'))),
    pageHead(id ? t('form.edit_title') : t('mon.add')), form);
  form.querySelector('[name=name]').focus();
  return null;
}
