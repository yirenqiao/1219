'use strict';
/* 仪表盘的只读渲染：筛选栏 + 磁贴网格。登录后的仪表盘页面和匿名分享页共用这一份代码。 */

const DashView = (() => {
  const SAFE_URL = /^(https?:\/\/|mailto:)/i;
  const PRESETS = [['', null], ['last7', { mode: 'last', n: 7, unit: 'day' }], ['last30', { mode: 'last', n: 30, unit: 'day' }],
    ['this_month', { mode: 'this', n: 1, unit: 'month' }], ['prev_month', { mode: 'previous', n: 1, unit: 'month' }], ['this_year', { mode: 'this', n: 1, unit: 'year' }]];

  function inline(nodes) {
    return (nodes || []).map((n) => {
      if (n.t === 'text') return document.createTextNode(n.s);
      if (n.t === 'code') return h('code', null, n.s);
      if (n.t === 'b') return h('strong', null, inline(n.c));
      if (n.t === 'i') return h('em', null, inline(n.c));
      if (n.t === 'a' && SAFE_URL.test(n.href)) return h('a', { href: n.href, target: '_blank', rel: 'noopener noreferrer' }, inline(n.c));
      return document.createTextNode('');
    });
  }
  /** 把服务端解析好的“类 Markdown”语法树渲染成 DOM（全部是文本节点，不解析任何 HTML）。 */
  function blocks(list) {
    return (list || []).map((b) => {
      if (b.t === 'h') return h('h' + Math.min(4, (b.level || 1) + 2), null, inline(b.c));
      if (b.t === 'p') return h('p', null, inline(b.c));
      if (b.t === 'ul' || b.t === 'ol') return h(b.t, null, b.items.map((it) => h('li', null, inline(it))));
      if (b.t === 'hr') return h('hr');
      if (b.t === 'code') return h('pre', { class: 'code' }, b.s);
      return null;
    });
  }

  function filterControl(f, values, onChange, optionsUrl) {
    const set = (v) => { values[f.id] = v == null ? '' : v; onChange(); };   // 空字符串表示“不过滤”，会覆盖筛选器的默认值
    const cur = values[f.id] !== undefined ? values[f.id] : f.default;
    if (f.kind === 'select') {
      const sel = h('select', null, h('option', { value: '' }, t('dash.filter_all')));
      if (typeof cur === 'string' || typeof cur === 'number') { put(sel, h('option', { value: String(cur) }, String(cur))); sel.value = String(cur); }
      sel.addEventListener('change', () => set(sel.value === '' ? '' : sel.value));
      if (f.dataset_id || f.has_options) {
        api('GET', optionsUrl(f.id)).then((res) => {
          const keep = sel.value;
          put(clear(sel), h('option', { value: '' }, t('dash.filter_all')));
          res.options.forEach((o) => put(sel, h('option', { value: String(o) }, String(o))));
          if (keep && !res.options.map(String).includes(keep)) put(sel, h('option', { value: keep }, keep));
          sel.value = keep;
        }).catch(() => { /* 取不到候选值时仍可使用“全部” */ });
      }
      return field(f.label, sel);
    }
    if (f.kind === 'text') {
      const input = h('input', { type: 'search', value: typeof cur === 'string' ? cur : '', maxLength: 200 });
      input.addEventListener('input', debounce(() => set(input.value.trim()), 400));
      return field(f.label, input);
    }
    if (f.kind === 'date_range') {
      const rel = cur && cur.relative ? cur.relative : null;
      const preset = select(PRESETS.map(([k]) => ({ value: k, label: t('dash.preset_' + (k || 'custom')) })),
        rel ? (PRESETS.find(([, v]) => v && v.mode === rel.mode && v.n === rel.n && v.unit === rel.unit) || [''])[0] : '', { 'aria-label': f.label });
      const from = h('input', { type: 'date', value: cur && cur.from ? cur.from : '', 'aria-label': f.label + ' ' + t('dash.from') });
      const to = h('input', { type: 'date', value: cur && cur.to ? cur.to : '', 'aria-label': f.label + ' ' + t('dash.to') });
      const sync = () => { const custom = preset.value === ''; from.disabled = !custom; to.disabled = !custom; };
      preset.addEventListener('change', () => {
        sync();
        const p = PRESETS.find(([k]) => k === preset.value)[1];
        set(p ? { relative: p } : (from.value || to.value ? { from: from.value, to: to.value } : ''));
      });
      const range = () => set(from.value || to.value ? { from: from.value, to: to.value } : '');
      from.addEventListener('change', range);
      to.addEventListener('change', range);
      sync();
      return h('div', { class: 'field' }, h('label', { for: (preset.id = 'flt-' + f.id) }, f.label), h('div', { class: 'filter-row' }, preset, from, to));
    }
    const min = h('input', { type: 'number', step: 'any', value: cur && cur.min != null ? cur.min : '', placeholder: t('dash.min'), 'aria-label': f.label + ' ' + t('dash.min'), class: 'narrow' });
    const max = h('input', { type: 'number', step: 'any', value: cur && cur.max != null ? cur.max : '', placeholder: t('dash.max'), 'aria-label': f.label + ' ' + t('dash.max'), class: 'narrow' });
    const range = debounce(() => set(min.value === '' && max.value === '' ? '' : { min: min.value === '' ? null : Number(min.value), max: max.value === '' ? null : Number(max.value) }), 400);
    min.addEventListener('input', range);
    max.addEventListener('input', range);
    return h('div', { class: 'field' }, h('span', { class: 'label' }, f.label), h('div', { class: 'filter-row' }, min, max));
  }

  /**
   * dash: {tiles, filters, refresh_seconds}；opts: {tileUrl(id), optionsUrl(fid), tileTools(tile, result)}
   * 返回 {reload, destroy, values}。
   */
  function mount(container, dash, opts) {
    const values = {};
    let seq = 0;
    let timer = null;
    let alive = true;
    const grid = h('div', { class: 'dash-grid' });
    const bodies = new Map();
    dash.tiles.forEach((tile) => {
      const title = h('h3', null, tile.title || '');
      const body = h('div', { class: 'tile-body' }, loading());
      const sec = h('section', { class: `tile w-${tile.w} h-${tile.h} tile-${tile.type}`, dataset: { tile: tile.id } }, h('header', null, title), body);
      bodies.set(tile.id, { body, title, sec });
      put(grid, sec);
    });

    async function loadTile(tile, mySeq) {
      const { body, title, sec } = bodies.get(tile.id);
      const width = Math.max(220, Math.min(1600, body.clientWidth || 400));
      const qs = new URLSearchParams({ w: String(width) });
      if (Object.keys(values).length) qs.set('f', JSON.stringify(values));
      sec.classList.add('is-loading');
      let res;
      try { res = await api('GET', opts.tileUrl(tile.id) + '?' + qs); } catch (err) {
        if (mySeq !== seq || !alive) return;
        sec.classList.remove('is-loading');
        put(clear(body), h('p', { class: 'form-error', role: 'alert' }, err.message));
        return;
      }
      if (mySeq !== seq || !alive) return;
      sec.classList.remove('is-loading');
      title.textContent = res.title || '';
      title.classList.toggle('hidden', !res.title);
      clear(body);
      if (res.error) { put(body, h('p', { class: 'form-error', role: 'alert' }, res.error)); return; }
      if (res.type === 'text') { put(body, h('div', { class: 'md' }, blocks(res.blocks))); return; }
      put(body, Charts.panel(res, { title: res.title, maxRows: 200, tools: opts.tileTools ? opts.tileTools(tile, res) : [] }));
    }
    function reload() {
      const mySeq = ++seq;
      dash.tiles.forEach((tile) => loadTile(tile, mySeq));
    }
    const changed = debounce(reload, 150);
    if (dash.filters && dash.filters.length) {
      const bar = h('div', { class: 'card filter-bar', role: 'group', 'aria-label': t('dash.filters') },
        dash.filters.map((f) => filterControl(f, values, changed, opts.optionsUrl)),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => remount() }, t('dash.reset')));
      put(container, bar);
    }
    function remount() { destroy(); clear(container); const m = mount(container, dash, opts); Object.assign(handle, m); }
    put(container, grid);
    if (!dash.tiles.length) put(grid, h('p', { class: 'empty' }, t('dash.empty')));
    if (dash.refresh_seconds >= 10) {
      timer = setInterval(() => { if (!document.hidden) reload(); }, dash.refresh_seconds * 1000);
    }
    const onResize = debounce(reload, 500);
    let lastWidth = window.innerWidth;
    const resizeHandler = () => { if (window.innerWidth !== lastWidth) { lastWidth = window.innerWidth; onResize(); } };
    window.addEventListener('resize', resizeHandler);
    function destroy() { alive = false; if (timer) clearInterval(timer); window.removeEventListener('resize', resizeHandler); }
    const handle = { reload, destroy, values };
    // 等浏览器完成布局后再量宽度、取数
    requestAnimationFrame(reload);
    return handle;
  }

  return { mount, blocks };
})();
