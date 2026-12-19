'use strict';
/* 自动化：定时报告与阈值告警。 */

(() => {
  const OPS = ['>', '>=', '<', '<=', '==', '!='];
  const tzList = () => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'America/New_York', 'Europe/London']; } };
  const stateBadge = (s) => badge(t('state.' + (s || 'unknown')), s === 'firing' || s === 'error' ? 'bad' : s === 'ok' ? 'good' : s === 'partial' ? 'warn' : '');
  const webhookField = (input) => field(t('auto.webhook'), h('div', { class: 'filter-row' }, input,
    h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => {
      if (!input.value.trim()) throw new Error(t('auto.webhook_empty'));
      const r = await api('POST', '/api/webhooks/test', { url: input.value.trim() });
      toast(t('auto.webhook_ok', { status: r.status }));
    }) }, t('auto.webhook_test'))), t('auto.webhook_hint'));

  function scheduleDialog(s, dashboards, done) {
    const name = h('input', { type: 'text', maxLength: 120, required: true, value: s ? s.name : '' });
    const dash = select(dashboards.map((d) => ({ value: d.id, label: d.name })), s && s.dashboard_id);
    const freq = select(['daily', 'weekly', 'monthly'].map((f) => ({ value: f, label: t('freq.' + f) })), s ? s.frequency : 'daily');
    const time = h('input', { type: 'time', required: true, value: s ? s.time_of_day : '08:00' });
    const weekday = select([0, 1, 2, 3, 4, 5, 6].map((n) => ({ value: n, label: t('weekday.' + n) })), s ? s.weekday : 0);
    const dom = h('input', { type: 'number', min: 1, max: 31, value: s ? s.day_of_month : 1, class: 'narrow' });
    const tz = h('input', { type: 'text', value: s ? s.timezone : (session.settings.default_timezone || 'UTC'), list: 'tz-list', maxLength: 64, required: true });
    const lang = select(I18N.LANGS.map((l) => ({ value: l, label: I18N.NAMES[l] })), s ? s.lang : I18N.lang);
    const html = h('input', { type: 'checkbox', checked: s ? s.save_html : true });
    const hook = h('input', { type: 'url', value: s ? s.webhook_url : '', maxLength: 2000, placeholder: 'https://' });
    const enabled = h('input', { type: 'checkbox', checked: s ? s.enabled : true });
    const wdField = field(t('auto.weekday'), weekday);
    const domField = field(t('auto.day_of_month'), dom, t('auto.day_of_month_hint'));
    const sync = () => { wdField.classList.toggle('hidden', freq.value !== 'weekly'); domField.classList.toggle('hidden', freq.value !== 'monthly'); };
    freq.addEventListener('change', sync);
    modal(t(s ? 'auto.edit_schedule' : 'auto.new_schedule'), [
      field(t('common.name'), name), field(t('auto.dashboard'), dash, dashboards.length ? null : t('auto.no_dashboards')),
      h('div', { class: 'row' }, field(t('auto.frequency'), freq), field(t('auto.time'), time), wdField, domField),
      h('div', { class: 'row' }, field(t('auto.timezone'), tz), field(t('auto.report_lang'), lang)),
      h('datalist', { id: 'tz-list' }, tzList().map((z) => h('option', { value: z }))),
      h('label', { class: 'check' }, html, ' ', t('auto.save_html')), webhookField(hook),
      h('label', { class: 'check' }, enabled, ' ', t('auto.enabled'))], [
      { label: t('action.cancel') },
      { label: t('action.save'), primary: true, run: async () => {
        const body = { name: name.value.trim(), dashboard_id: Number(dash.value), frequency: freq.value, time_of_day: time.value, weekday: Number(weekday.value),
          day_of_month: Number(dom.value) || 1, timezone: tz.value.trim(), lang: lang.value, save_html: html.checked, webhook_url: hook.value.trim(), enabled: enabled.checked };
        if (s) await api('PUT', '/api/schedules/' + s.id, body); else await api('POST', '/api/schedules', body);
        toast(t('common.saved'));
        done();
      } }], { wide: true });
    sync();
  }

  async function runsDialog(s) {
    const { runs } = await api('GET', `/api/schedules/${s.id}/runs`);
    const rows = runs.map((r) => h('tr', null, h('td', null, fmtTime(r.started_at)), h('td', null, stateBadge(r.status)), h('td', null, r.message || ''),
      h('td', null, r.file_name ? h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, () => apiDownload('GET', '/api/reports/' + r.file_name, undefined, r.file_name)) }, t('auto.download')) : '')));
    modal(t('auto.runs_title', { name: s.name }), [runs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, ['auto.run_time', 'auto.status', 'auto.message', 'auto.report'].map((k) => h('th', { scope: 'col' }, t(k))))), h('tbody', null, rows)))
      : h('p', { class: 'empty' }, t('auto.no_runs'))], [{ label: t('action.close') }], { wide: true });
  }

  function alertDialog(a, queries, done) {
    const name = h('input', { type: 'text', maxLength: 120, required: true, value: a ? a.name : '' });
    const q = select(queries.map((x) => ({ value: x.id, label: x.name })), a && a.query_id);
    const op = select(OPS.map((o) => ({ value: o, label: o })), a ? a.op : '>', { 'aria-label': t('auto.condition') });
    const thr = h('input', { type: 'number', step: 'any', required: true, value: a ? a.threshold : '', 'aria-label': t('auto.threshold') });
    const interval = select([5, 15, 60, 360, 1440].map((n) => ({ value: n, label: t('auto.every_minutes', { n: fmtNum(n) }) })), a ? a.interval_minutes : 60);
    const lang = select(I18N.LANGS.map((l) => ({ value: l, label: I18N.NAMES[l] })), a ? a.lang : I18N.lang);
    const hook = h('input', { type: 'url', value: a ? a.webhook_url : '', maxLength: 2000, placeholder: 'https://' });
    const enabled = h('input', { type: 'checkbox', checked: a ? a.enabled : true });
    modal(t(a ? 'auto.edit_alert' : 'auto.new_alert'), [
      field(t('common.name'), name), field(t('auto.query'), q, queries.length ? t('auto.query_hint') : t('auto.no_queries')),
      field(t('auto.condition'), h('div', { class: 'filter-row' }, h('span', null, t('auto.value_is')), op, thr)),
      h('div', { class: 'row' }, field(t('auto.interval'), interval), field(t('auto.message_lang'), lang)),
      webhookField(hook), h('label', { class: 'check' }, enabled, ' ', t('auto.enabled'))], [
      { label: t('action.cancel') },
      { label: t('action.save'), primary: true, run: async () => {
        if (thr.value === '' || Number.isNaN(Number(thr.value))) throw new Error(t('auto.threshold_required'));
        const body = { name: name.value.trim(), query_id: Number(q.value), op: op.value, threshold: Number(thr.value), interval_minutes: Number(interval.value),
          lang: lang.value, webhook_url: hook.value.trim(), enabled: enabled.checked };
        if (a) await api('PUT', '/api/alerts/' + a.id, body); else await api('POST', '/api/alerts', body);
        toast(t('common.saved'));
        done();
      } }], { wide: true });
  }

  async function eventsDialog(a) {
    const { events } = await api('GET', `/api/alerts/${a.id}/events`);
    modal(t('auto.events_title', { name: a.name }), [events.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, ['auto.run_time', 'auto.status', 'auto.value', 'auto.message'].map((k) => h('th', { scope: 'col' }, t(k))))),
      h('tbody', null, events.map((e) => h('tr', null, h('td', null, fmtTime(e.ts)), h('td', null, stateBadge(e.state)), h('td', { class: 'num' }, e.value == null ? '–' : fmtNum(e.value)), h('td', null, e.message || ''))))))
      : h('p', { class: 'empty' }, t('auto.no_events'))], [{ label: t('action.close') }], { wide: true });
  }

  Views.automation = async (view) => {
    put(view, loading());
    const [sRes, aRes, dRes, qRes] = await Promise.all([api('GET', '/api/schedules'), api('GET', '/api/alerts'), api('GET', '/api/dashboards'), api('GET', '/api/queries')]);
    clear(view);
    const reload = () => App.route();
    const del = async (btn, url, name) => {
      if (!await confirmBox(t('auto.delete_confirm', { name }), t('action.delete'), true)) return;
      busy(btn, async () => { await api('DELETE', url); toast(t('common.deleted')); reload(); });
    };
    const when = (s) => t('freq.' + s.frequency) + (s.frequency === 'weekly' ? ' · ' + t('weekday.' + s.weekday) : s.frequency === 'monthly' ? ' · ' + t('auto.day_n', { n: s.day_of_month }) : '') + ' ' + s.time_of_day + ' (' + s.timezone + ')';
    put(view, pageHeader(t('nav.automation')),
      h('section', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', null, t('auto.schedules')),
        h('button', { type: 'button', class: 'btn btn-primary', id: 'new-schedule', onclick: () => scheduleDialog(null, dRes.dashboards, reload) }, t('auto.new_schedule'))),
      h('p', { class: 'hint' }, t('auto.schedules_hint')),
      sRes.schedules.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, ['common.name', 'auto.dashboard', 'auto.when', 'auto.next_run', 'auto.last_status', 'common.actions'].map((k) => h('th', { scope: 'col' }, t(k))))),
        h('tbody', null, sRes.schedules.map((s) => h('tr', null, h('td', null, s.name, s.enabled ? null : [' ', badge(t('auto.disabled'))]), h('td', null, s.dashboard), h('td', null, when(s)),
          h('td', null, s.enabled ? fmtTime(s.next_run_at) : '–'), h('td', null, s.last_status ? [stateBadge(s.last_status), ' ', fmtTime(s.last_run_at)] : '–'),
          h('td', { class: 'row-actions' },
            h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => { const r = await api('POST', `/api/schedules/${s.id}/run`, {}); toast(t('auto.ran', { status: t('state.' + r.run.status) }) + (r.run.message ? ' ' + r.run.message : ''), r.run.status === 'error' ? 'error' : ''); reload(); }) }, t('auto.run_now')),
            h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, () => runsDialog(s)) }, t('auto.history')),
            h('button', { type: 'button', class: 'btn btn-small', onclick: () => scheduleDialog(s, dRes.dashboards, reload) }, t('action.edit')),
            h('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: (e) => del(e.currentTarget, '/api/schedules/' + s.id, s.name) }, t('action.delete'))))))))
        : h('p', { class: 'empty' }, t('auto.no_schedules'))),
      h('section', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', null, t('auto.alerts')),
        h('button', { type: 'button', class: 'btn btn-primary', id: 'new-alert', onclick: () => alertDialog(null, qRes.queries, reload) }, t('auto.new_alert'))),
      h('p', { class: 'hint' }, t('auto.alerts_hint')),
      aRes.alerts.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, ['common.name', 'auto.query', 'auto.condition', 'auto.status', 'auto.last_value', 'auto.last_checked', 'common.actions'].map((k) => h('th', { scope: 'col' }, t(k))))),
        h('tbody', null, aRes.alerts.map((a) => h('tr', null, h('td', null, a.name, a.enabled ? null : [' ', badge(t('auto.disabled'))]), h('td', null, a.query), h('td', null, h('code', null, `${a.op} ${fmtNum(a.threshold)}`)),
          h('td', null, stateBadge(a.state)), h('td', { class: 'num' }, a.last_value == null ? '–' : fmtNum(a.last_value)), h('td', null, a.last_checked_at ? fmtTime(a.last_checked_at) : '–'),
          h('td', { class: 'row-actions' },
            h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, async () => { const r = await api('POST', `/api/alerts/${a.id}/check`, {}); toast(r.result.message, r.result.state === 'ok' ? '' : 'error'); reload(); }) }, t('auto.check_now')),
            h('button', { type: 'button', class: 'btn btn-small', onclick: (e) => busy(e.currentTarget, () => eventsDialog(a)) }, t('auto.history')),
            h('button', { type: 'button', class: 'btn btn-small', onclick: () => alertDialog(a, qRes.queries, reload) }, t('action.edit')),
            h('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: (e) => del(e.currentTarget, '/api/alerts/' + a.id, a.name) }, t('action.delete'))))))))
        : h('p', { class: 'empty' }, t('auto.no_alerts'))));
  };
})();
