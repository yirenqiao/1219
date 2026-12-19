'use strict';
/* 仪表盘：列表、查看、编辑（拖动排序、拖动缩放、筛选器）、分享链接、导出报告。 */

(() => {
  const FILTER_KINDS = ['select', 'text', 'date_range', 'number_range'];
  const uid = () => Math.random().toString(36).slice(2, 10);

  async function list(view) {
    put(view, loading());
    const { dashboards } = await api('GET', '/api/dashboards');
    clear(view);
    const actions = [];
    if (canEdit()) {
      actions.push(h('button', { type: 'button', class: 'btn btn-primary', id: 'new-dashboard', onclick: () => {
        const name = h('input', { type: 'text', maxLength: 120, required: true });
        modal(t('dash.new'), [field(t('common.name'), name)], [{ label: t('action.cancel') }, { label: t('action.create'), primary: true, run: async () => {
          const res = await api('POST', '/api/dashboards', { name: name.value.trim() });
          App.go(`#/dashboards/${res.dashboard.id}?edit=1`);
        } }]);
      } }, t('dash.new')));
    }
    put(view, pageHeader(t('nav.dashboards'), ...actions));
    if (!dashboards.length) {
      put(view, h('div', { class: 'card empty-state' }, h('h2', null, t('dash.empty_title')), h('p', null, t(canEdit() ? 'dash.empty_editor' : 'dash.empty_viewer')),
        canEdit() ? h('p', null, h('a', { class: 'btn', href: '#/datasets' }, t('nav.datasets'))) : null));
      return;
    }
    put(view, h('div', { class: 'card-grid' }, dashboards.map((d) => h('a', { class: 'card dash-card', href: '#/dashboards/' + d.id },
      h('h2', null, d.name), d.description ? h('p', null, d.description) : null,
      h('p', { class: 'muted' }, t('dash.tiles_n', { n: fmtNum(d.tile_count) }), ' · ', t('vis.' + d.visibility), d.shared ? [' · ', badge(t('dash.shared'))] : null),
      h('p', { class: 'muted' }, d.owner || '–', ' · ', fmtTime(d.updated_at))))));
  }

  // ---------- 分享 ----------
  function shareDialog(d) {
    const box = h('div');
    const draw = (token) => {
      clear(box);
      if (token) {
        const url = location.origin + '/s/' + token;
        const input = h('input', { type: 'text', readOnly: true, value: url, id: 'share-url', 'aria-label': t('dash.share_link') });
        put(box, h('p', { class: 'ok' }, t('dash.share_created')), h('div', { class: 'filter-row' }, input,
          h('button', { type: 'button', class: 'btn', onclick: async () => { input.select(); try { await navigator.clipboard.writeText(url); toast(t('dash.copied')); } catch { document.execCommand('copy'); } } }, t('dash.copy'))),
        h('p', { class: 'hint' }, t('dash.share_once')));
      } else {
        put(box, h('p', null, t(d.shared ? 'dash.share_exists' : 'dash.share_none', { time: fmtTime(d.share_created_at) })), h('p', { class: 'hint' }, t('dash.share_hint')));
      }
      put(box, h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', id: 'share-create', onclick: (e) => busy(e.currentTarget, async () => {
          if (d.shared && !await confirmBox(t('dash.share_regen_confirm'), t('dash.share_regen'))) return;
          const res = await api('POST', `/api/dashboards/${d.id}/share`, {});
          d.shared = true; d.share_created_at = new Date().toISOString();
          draw(res.token);
        }) }, t(d.shared ? 'dash.share_regen' : 'dash.share_create')),
        d.shared ? h('button', { type: 'button', class: 'btn btn-danger', id: 'share-revoke', onclick: (e) => busy(e.currentTarget, async () => {
          await api('DELETE', `/api/dashboards/${d.id}/share`);
          d.shared = false; toast(t('dash.share_revoked')); draw(null);
        }) }, t('dash.share_revoke')) : null));
    };
    draw(null);
    modal(t('dash.share'), [box], [{ label: t('action.close') }]);
  }

  // ---------- 查看 ----------
  async function show(view, id, query) {
    put(view, loading());
    const { dashboard: d } = await api('GET', '/api/dashboards/' + encodeURIComponent(id));
    if (query.edit && d.can_edit) return edit(view, d);
    clear(view);
    let handle = null;
    const actions = [
      h('button', { type: 'button', class: 'btn btn-small', onclick: () => handle && handle.reload() }, t('dash.refresh')),
      h('button', { type: 'button', class: 'btn btn-small', id: 'dash-export', onclick: (e) => busy(e.currentTarget, () => {
        const qs = new URLSearchParams({ lang: I18N.lang });
        if (handle && Object.keys(handle.values).length) qs.set('f', JSON.stringify(handle.values));
        return apiDownload('GET', `/api/dashboards/${d.id}/report?${qs}`, undefined, d.name + '.html');
      }) }, t('dash.export_html')),
      h('button', { type: 'button', class: 'btn btn-small', onclick: () => window.print() }, t('dash.print')),
    ];
    if (d.can_edit) {
      actions.push(h('button', { type: 'button', class: 'btn btn-small', id: 'dash-share', onclick: () => shareDialog(d) }, t('dash.share')),
        h('a', { class: 'btn btn-small btn-primary', id: 'dash-edit', href: `#/dashboards/${d.id}?edit=1` }, t('action.edit')));
    }
    put(view, h('p', { class: 'crumbs no-print' }, h('a', { href: '#/dashboards' }, t('nav.dashboards'))),
      pageHeader(d.name, ...actions),
      d.description ? h('p', { class: 'muted' }, d.description) : null,
      d.refresh_seconds ? h('p', { class: 'muted no-print' }, t('dash.auto_refresh', { n: fmtNum(d.refresh_seconds) })) : null);
    const box = h('div');
    put(view, box);
    handle = DashView.mount(box, d, {
      tileUrl: (tid) => `/api/dashboards/${d.id}/tiles/${tid}`,
      optionsUrl: (fid) => `/api/dashboards/${d.id}/filters/${fid}/options`,
      tileTools: (tile) => (tile.chart_id && canEdit() ? [h('a', { class: 'btn btn-small', href: '#/explore?chart=' + tile.chart_id }, t('dash.open_chart'))] : []),
    });
    return () => handle.destroy();
  }

  // ---------- 编辑 ----------
  async function edit(view, d) {
    const [{ charts }, { datasets }] = await Promise.all([api('GET', '/api/charts'), api('GET', '/api/datasets')]);
    clear(view);
    const draft = { name: d.name, description: d.description || '', visibility: d.visibility, refresh_seconds: d.refresh_seconds,
      tiles: d.tiles.map((x) => Object.assign({}, x)), filters: d.filters.map((x) => Object.assign({}, x)) };
    const grid = h('div', { class: 'dash-grid editing', id: 'edit-grid' });
    const filterList = h('div', { class: 'filter-defs' });
    let dragId = null;

    const move = (i, delta) => { const j = i + delta; if (j < 0 || j >= draft.tiles.length) return; const [x] = draft.tiles.splice(i, 1); draft.tiles.splice(j, 0, x); drawGrid(); focusTile(x.id); };
    const focusTile = (tid) => { const el = grid.querySelector(`[data-tile="${tid}"] .tile-move`); if (el) el.focus(); };
    const resize = (tile, dw, dh) => { tile.w = Math.max(2, Math.min(12, tile.w + dw)); tile.h = Math.max(1, Math.min(6, tile.h + dh)); drawGrid(); };

    function tileDialog(tile) {
      const isNew = !tile;
      const type = tile ? tile.type : 'chart';
      const title = h('input', { type: 'text', maxLength: 120, value: tile ? tile.title || '' : '' });
      const chartSel = select(charts.map((c) => ({ value: c.id, label: `${c.name} (${t('charttype.' + c.type)})` })), tile && tile.chart_id);
      const text = h('textarea', { rows: 8, maxLength: 20000 }, tile && tile.text ? tile.text : '');
      const kind = select([{ value: 'chart', label: t('dash.tile_chart') }, { value: 'text', label: t('dash.tile_text') }], type);
      const chartBox = field(t('dash.tile_chart'), chartSel, charts.length ? null : t('dash.no_charts'));
      const textBox = field(t('dash.tile_text'), text, t('dash.markdown_hint'));
      const sync = () => { chartBox.classList.toggle('hidden', kind.value !== 'chart'); textBox.classList.toggle('hidden', kind.value !== 'text'); };
      kind.addEventListener('change', sync);
      kind.disabled = !isNew;
      modal(t(isNew ? 'dash.add_tile' : 'dash.edit_tile'), [field(t('dash.tile_type'), kind), chartBox, textBox, field(t('dash.tile_title'), title, t('dash.tile_title_hint'))], [
        { label: t('action.cancel') },
        { label: t('action.ok'), primary: true, run: () => {
          if (kind.value === 'chart' && !chartSel.value) { toast(t('dash.no_charts'), 'error'); return false; }
          const target = tile || { id: uid(), type: kind.value, w: kind.value === 'text' ? 12 : 6, h: kind.value === 'text' ? 1 : 3 };
          target.title = title.value.trim();
          if (target.type === 'chart') { target.chart_id = Number(chartSel.value); const c = charts.find((x) => x.id === target.chart_id); target.chart_name = c ? c.name : ''; target.chart_type = c ? c.type : ''; } else target.text = text.value;
          if (isNew) draft.tiles.push(target);
          drawGrid();
          return true;
        } }]);
      sync();
    }

    function drawGrid() {
      clear(grid);
      draft.tiles.forEach((tile, i) => {
        const label = tile.title || (tile.type === 'chart' ? tile.chart_name || t('dash.tile_chart') : t('dash.tile_text'));
        const btn = (text, aria, fn, cls) => h('button', { type: 'button', class: 'icon-btn ' + (cls || ''), 'aria-label': aria, title: aria, onclick: fn }, text);
        const handle = h('span', { class: 'resize-handle', title: t('dash.drag_resize'), 'aria-hidden': 'true' });
        const sec = h('section', { class: `tile w-${tile.w} h-${tile.h} tile-edit`, draggable: true, dataset: { tile: tile.id } },
          h('header', null, h('h3', null, label), h('div', { class: 'tile-tools' },
            btn('←', t('dash.move_earlier'), () => move(i, -1), 'tile-move'), btn('→', t('dash.move_later'), () => move(i, 1)),
            btn('↔−', t('dash.narrower'), () => resize(tile, -1, 0)), btn('↔+', t('dash.wider'), () => resize(tile, 1, 0)),
            btn('↕−', t('dash.shorter'), () => resize(tile, 0, -1)), btn('↕+', t('dash.taller'), () => resize(tile, 0, 1)),
            btn('✎', t('action.edit'), () => tileDialog(tile)), btn('×', t('action.remove'), () => { draft.tiles.splice(i, 1); drawGrid(); }))),
          h('div', { class: 'tile-body placeholder' }, tile.type === 'chart' ? t('charttype.' + (tile.chart_type || 'table')) : (tile.text || '').slice(0, 200),
            h('span', { class: 'size-tag' }, `${tile.w} × ${tile.h}`)), handle);
        // 拖动排序（HTML5 拖放）；不方便拖动时用标题栏里的 ← → 按钮
        sec.addEventListener('dragstart', (e) => { dragId = tile.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', tile.id); sec.classList.add('dragging'); });
        sec.addEventListener('dragend', () => { dragId = null; sec.classList.remove('dragging'); grid.querySelectorAll('.drop-target').forEach((n) => n.classList.remove('drop-target')); });
        sec.addEventListener('dragover', (e) => { if (dragId && dragId !== tile.id) { e.preventDefault(); sec.classList.add('drop-target'); } });
        sec.addEventListener('dragleave', () => sec.classList.remove('drop-target'));
        sec.addEventListener('drop', (e) => {
          e.preventDefault();
          const from = draft.tiles.findIndex((x) => x.id === dragId);
          const to = draft.tiles.findIndex((x) => x.id === tile.id);
          if (from < 0 || to < 0 || from === to) return;
          const [x] = draft.tiles.splice(from, 1);
          draft.tiles.splice(to, 0, x);
          drawGrid();
        });
        // 拖动右下角缩放：按网格的列宽和行高取整
        handle.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          handle.setPointerCapture(e.pointerId);
          sec.draggable = false;
          const start = { x: e.clientX, y: e.clientY, w: tile.w, h: tile.h };
          const colW = grid.clientWidth / 12;
          const onMove = (ev) => {
            const w = Math.max(2, Math.min(12, Math.round(start.w + (ev.clientX - start.x) / colW)));
            const hh = Math.max(1, Math.min(6, Math.round(start.h + (ev.clientY - start.y) / 120)));
            if (w !== tile.w || hh !== tile.h) {
              sec.classList.remove(`w-${tile.w}`, `h-${tile.h}`);
              tile.w = w; tile.h = hh;
              sec.classList.add(`w-${w}`, `h-${hh}`);
              sec.querySelector('.size-tag').textContent = `${w} × ${hh}`;
            }
          };
          const onUp = () => { handle.removeEventListener('pointermove', onMove); handle.removeEventListener('pointerup', onUp); handle.removeEventListener('pointercancel', onUp); sec.draggable = true; };
          handle.addEventListener('pointermove', onMove);
          handle.addEventListener('pointerup', onUp);
          handle.addEventListener('pointercancel', onUp);
        });
        put(grid, sec);
      });
      if (!draft.tiles.length) put(grid, h('p', { class: 'empty' }, t('dash.empty_edit')));
    }

    function drawFilters() {
      clear(filterList);
      draft.filters.forEach((f, i) => {
        const label = h('input', { type: 'text', value: f.label || '', maxLength: 80, placeholder: t('dash.filter_label'), 'aria-label': t('dash.filter_label') });
        label.addEventListener('input', () => { f.label = label.value; });
        const column = h('input', { type: 'text', value: f.column || '', maxLength: 100, placeholder: t('dash.filter_column'), 'aria-label': t('dash.filter_column'), list: 'all-columns' });
        column.addEventListener('input', () => { f.column = column.value; });
        const kind = select(FILTER_KINDS.map((k) => ({ value: k, label: t('filterkind.' + k) })), f.kind, { 'aria-label': t('dash.filter_kind') });
        kind.addEventListener('change', () => { f.kind = kind.value; delete f.default; drawFilters(); });
        const ds = select([{ value: '', label: t('dash.filter_no_options') }].concat(datasets.map((x) => ({ value: x.id, label: x.name }))), f.dataset_id || '', { 'aria-label': t('dash.filter_options_from') });
        ds.addEventListener('change', () => { if (ds.value) f.dataset_id = Number(ds.value); else delete f.dataset_id; });
        put(filterList, h('div', { class: 'filter-row' }, label, column, kind, f.kind === 'select' ? ds : null,
          h('button', { type: 'button', class: 'icon-btn', 'aria-label': t('action.remove'), onclick: () => { draft.filters.splice(i, 1); drawFilters(); } }, '×')));
      });
      if (!draft.filters.length) put(filterList, h('p', { class: 'muted' }, t('dash.no_filters')));
    }

    const name = h('input', { type: 'text', value: draft.name, maxLength: 120, required: true, id: 'dash-name' });
    const desc = h('input', { type: 'text', value: draft.description, maxLength: 2000 });
    const vis = visibilitySelect(draft.visibility);
    const refresh = select([0, 30, 60, 300, 900, 3600].map((n) => ({ value: n, label: n ? t('dash.refresh_every', { n: fmtNum(n) }) : t('dash.refresh_off') })), draft.refresh_seconds);
    const columnNames = Array.from(new Set(datasets.flatMap((x) => x.columns.map((c) => c.name)))).slice(0, 500);
    const save = async () => {
      const body = { name: name.value.trim(), description: desc.value, visibility: vis.value, refresh_seconds: Number(refresh.value),
        tiles: draft.tiles.map((x) => ({ id: x.id, type: x.type, w: x.w, h: x.h, title: x.title || '', chart_id: x.chart_id, text: x.text })),
        filters: draft.filters.filter((f) => f.column && f.column.trim()).map((f) => ({ id: f.id, kind: f.kind, column: f.column.trim(), label: f.label || '', dataset_id: f.kind === 'select' ? f.dataset_id : undefined, default: f.default })) };
      await api('PUT', '/api/dashboards/' + d.id, body);
      toast(t('common.saved'));
      App.go('#/dashboards/' + d.id);
    };
    put(view, h('p', { class: 'crumbs' }, h('a', { href: '#/dashboards' }, t('nav.dashboards'))),
      pageHeader(t('dash.editing', { name: d.name }),
        h('a', { class: 'btn', href: '#/dashboards/' + d.id }, t('action.cancel')),
        h('button', { type: 'button', class: 'btn btn-primary', id: 'dash-save', onclick: (e) => busy(e.currentTarget, save) }, t('action.save'))),
      h('div', { class: 'card' }, h('div', { class: 'row' }, field(t('common.name'), name), field(t('common.description'), desc), field(t('common.visibility'), vis), field(t('dash.auto_refresh_label'), refresh))),
      h('div', { class: 'card' }, h('h2', null, t('dash.filters')), h('p', { class: 'hint' }, t('dash.filters_hint')), filterList,
        h('datalist', { id: 'all-columns' }, columnNames.map((n) => h('option', { value: n }))),
        h('button', { type: 'button', class: 'btn btn-small', id: 'add-dash-filter', onclick: () => { draft.filters.push({ id: uid(), kind: 'select', column: '', label: '' }); drawFilters(); } }, t('dash.add_filter'))),
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'btn', id: 'add-tile', onclick: () => tileDialog(null) }, t('dash.add_tile')),
        h('span', { class: 'hint' }, t('dash.edit_hint'))),
      grid,
      h('div', { class: 'card danger-zone' }, h('button', { type: 'button', class: 'btn btn-danger', onclick: async (e) => {
        if (!await confirmBox(t('dash.delete_confirm', { name: d.name }), t('action.delete'), true)) return;
        busy(e.currentTarget, async () => { await api('DELETE', '/api/dashboards/' + d.id); toast(t('common.deleted')); App.go('#/dashboards'); });
      } }, t('dash.delete'))));
    drawGrid();
    drawFilters();
    return undefined;
  }

  Views.dashboards = (view, args, query) => (args[0] ? show(view, args[0], query) : list(view));
})();
