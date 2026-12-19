// StrataDB 管理界面。
// 约定：所有来自服务端或用户的内容都只通过 textContent / 文本节点 / setAttribute 写入页面，
// 全文件不使用 innerHTML、insertAdjacentHTML、document.write 和内联事件处理。
(function () {
  'use strict';

  var I18N = window.STRATA_I18N || {};
  var LANGS = ['zh', 'ja', 'en'];
  var LANG_NAMES = { zh: '中文', ja: '日本語', en: 'English' };
  var state = {
    lang: 'en',
    token: null,
    tab: 'dashboard',
    timer: null,
    overview: null,
    failures: 0,
    keys: { prefix: '', after: null, next: null, items: [] },
    editing: null, // { keyB64, isNew, binaryKey }
    history: [],
    historyPos: -1,
    busy: {}
  };

  function $(id) { return document.getElementById(id); }

  // ───── 语言 ─────
  function pickLang() {
    var saved = null;
    try { saved = localStorage.getItem('stratadb.lang'); } catch (e) { /* 隐私模式 */ }
    if (LANGS.indexOf(saved) >= 0) return saved;
    var prefs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || 'en'];
    for (var i = 0; i < prefs.length; i++) {
      var p = String(prefs[i]).toLowerCase();
      if (p.indexOf('zh') === 0) return 'zh';
      if (p.indexOf('ja') === 0) return 'ja';
      if (p.indexOf('en') === 0) return 'en';
    }
    return 'en';
  }

  function t(key, params) {
    var entry = I18N[key];
    var s = entry ? entry[LANGS.indexOf(state.lang)] : key;
    if (params) {
      s = s.replace(/\{(\w+)\}/g, function (m, name) {
        return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m;
      });
    }
    return s;
  }

  function applyLang() {
    document.documentElement.lang = state.lang;
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
    var selects = document.querySelectorAll('.lang-select');
    for (var j = 0; j < selects.length; j++) selects[j].value = state.lang;
    // 重新渲染当前页里由脚本生成的内容
    if (state.token) {
      if (state.overview) renderOverview(state.overview);
      renderKeys();
      if (state.editing) describeEditor();
      if (state.tab === 'slowlog') loadSlowlog();
      if (state.tab === 'backups') loadBackups();
    }
  }

  function setLang(lang) {
    if (LANGS.indexOf(lang) < 0) return;
    state.lang = lang;
    try { localStorage.setItem('stratadb.lang', lang); } catch (e) { /* 忽略 */ }
    applyLang();
  }

  // ───── 字节与编码 ─────
  function b64FromBytes(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function bytesFromB64(b64) {
    var s = atob(b64);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function b64Url(b64) { return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function utf8Bytes(text) { return new TextEncoder().encode(text); }
  function utf8Text(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { return null; }
  }
  function hexFromBytes(bytes) {
    var parts = [];
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      parts.push(h.length === 1 ? '0' + h : h);
    }
    // 每 16 字节一行，便于阅读
    var lines = [];
    for (var j = 0; j < parts.length; j += 16) lines.push(parts.slice(j, j + 16).join(' '));
    return lines.join('\n');
  }
  function bytesFromHex(text) {
    var clean = text.replace(/\s+/g, '');
    if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return null;
    var out = new Uint8Array(clean.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  // ───── 格式化 ─────
  function fmtInt(n) {
    try { return Number(n).toLocaleString(state.lang === 'zh' ? 'zh-CN' : state.lang === 'ja' ? 'ja-JP' : 'en-US'); } catch (e) { return String(n); }
  }
  function fmtBytes(n) {
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var v = Number(n), i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(v) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + units[i];
  }
  function fmtMs(us) {
    if (us < 1000) return Math.round(us) + ' µs';
    var ms = us / 1000;
    return (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2)) + ' ms';
  }
  function fmtDuration(sec) {
    sec = Math.floor(sec);
    var d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (d > 0) return t('unit.days', { d: d, h: h });
    if (h > 0) return t('unit.hours', { h: h, m: m });
    if (m > 0) return t('unit.minutes', { m: m, s: s });
    return t('unit.secs', { s: s });
  }
  function fmtTime(ms) {
    var d = new Date(ms);
    function p(n) { return n < 10 ? '0' + n : String(n); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function fmtTtl(ms) {
    if (ms < 0) return t('common.never');
    return t('common.seconds', { n: fmtInt(Math.ceil(ms / 1000)) });
  }

  // ───── DOM 小工具 ─────
  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function show(node, on) { node.hidden = !on; }
  function setMsg(id, text) {
    var n = $(id);
    n.textContent = text || '';
    n.hidden = !text;
  }
  function tableHead(table, cols) {
    clear(table);
    var thead = el('thead'), tr = el('tr');
    cols.forEach(function (c) {
      var th = el('th', c.num ? 'num' : '', c.label);
      th.scope = 'col';
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = el('tbody');
    table.appendChild(tbody);
    return tbody;
  }
  function row(tbody, cells) {
    var tr = el('tr');
    cells.forEach(function (c) {
      var td = el('td', c.cls || '');
      if (c.node) td.appendChild(c.node); else td.textContent = c.text === undefined ? '' : String(c.text);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
    return tr;
  }

  function confirmDialog(text, yesLabel) {
    return new Promise(function (resolve) {
      var dlg = $('confirm');
      $('confirm-text').textContent = text;
      $('confirm-yes').textContent = yesLabel;
      function done() {
        dlg.removeEventListener('close', done);
        resolve(dlg.returnValue === 'yes');
      }
      dlg.addEventListener('close', done);
      dlg.returnValue = 'no';
      dlg.showModal();
      $('confirm-no').focus();
    });
  }

  // ───── 接口 ─────
  function ApiError(status, code, message) {
    this.status = status;
    this.code = code;
    this.message = message;
  }

  function api(method, path, body) {
    var headers = { 'Accept-Language': state.lang, 'Accept': 'application/json' };
    if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
    var opts = { method: method, headers: headers, cache: 'no-store', credentials: 'omit', redirect: 'error' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (res.ok) return data;
        if (res.status === 401 && state.token) {
          signOut(t('login.expired'));
        }
        if (data && typeof data.error === 'string') throw new ApiError(res.status, data.code || '', data.error);
        throw new ApiError(res.status, 'unexpected', t('err.unexpected', { status: res.status }));
      });
    }, function () {
      throw new ApiError(0, 'network', t('err.network'));
    });
  }

  // ───── 登录 ─────
  function loadToken() {
    try {
      return sessionStorage.getItem('stratadb.token') || localStorage.getItem('stratadb.token');
    } catch (e) { return null; }
  }
  function storeToken(token, remember) {
    try {
      sessionStorage.setItem('stratadb.token', token);
      if (remember) localStorage.setItem('stratadb.token', token); else localStorage.removeItem('stratadb.token');
    } catch (e) { /* 忽略 */ }
  }
  function forgetToken() {
    try {
      sessionStorage.removeItem('stratadb.token');
      localStorage.removeItem('stratadb.token');
    } catch (e) { /* 忽略 */ }
  }

  function signOut(message) {
    state.token = null;
    forgetToken();
    stopPolling();
    state.overview = null;
    state.editing = null;
    show($('app'), false);
    show($('login'), true);
    setMsg('login-error', message || '');
    $('login-token').value = '';
    $('login-token').focus();
  }

  function enterApp() {
    show($('login'), false);
    show($('app'), true);
    selectTab(state.tab);
    startPolling();
  }

  function trySignIn(token, remember) {
    state.token = token;
    return api('GET', '/api/session').then(function () {
      storeToken(token, remember);
      enterApp();
    }, function (err) {
      state.token = null;
      throw err;
    });
  }

  // ───── 标签页 ─────
  function selectTab(name) {
    state.tab = name;
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute('data-tab') === name;
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
      tabs[i].tabIndex = on ? 0 : -1;
      show($('tab-' + tabs[i].getAttribute('data-tab')), on);
    }
    if (name === 'keys') loadKeys(true);
    if (name === 'slowlog') loadSlowlog();
    if (name === 'backups') loadBackups();
    if (name === 'console') $('console-input').focus();
    if (name === 'dashboard') refreshOverview();
  }

  // ───── 仪表盘 ─────
  function startPolling() {
    stopPolling();
    refreshOverview();
    state.timer = setInterval(refreshOverview, 2000);
  }
  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function refreshOverview() {
    if (!state.token || document.hidden) return;
    api('GET', '/api/overview').then(function (o) {
      state.failures = 0;
      show($('conn-warning'), false);
      state.overview = o;
      renderOverview(o);
    }, function (err) {
      if (err.status === 401) return;
      state.failures++;
      if (state.failures >= 2) {
        $('conn-warning').textContent = t('status.unreachable');
        show($('conn-warning'), true);
      }
    });
  }

  function tile(parent, label, value, sub) {
    var d = el('div', 'tile');
    d.appendChild(el('div', 'tile-label', label));
    d.appendChild(el('div', 'tile-value', value));
    if (sub) d.appendChild(el('div', 'tile-sub', sub));
    parent.appendChild(d);
  }

  function renderOverview(o) {
    // 状态
    var pill = $('status-pill');
    var stateName = o.status.state;
    pill.className = 'pill ' + (stateName === 'ok' ? 'good' : stateName === 'degraded' ? 'warn' : 'bad');
    pill.textContent = t('status.' + stateName);
    var alerts = [];
    if (o.status.fatal_error) alerts.push(t('status.fatal_error', { detail: o.status.fatal_error }));
    if (o.status.flush_error) alerts.push(t('status.flush_error', { detail: o.status.flush_error }));
    if (o.status.compaction_error) alerts.push(t('status.compaction_error', { detail: o.status.compaction_error }));
    var alertBox = $('storage-alert');
    clear(alertBox);
    alerts.forEach(function (a) { alertBox.appendChild(el('div', '', a)); });
    show(alertBox, alerts.length > 0);

    // 指标卡
    var tiles = $('tiles');
    clear(tiles);
    var lat = o.latency;
    var hasLat = lat.count > 0;
    tile(tiles, t('tile.ops'), fmtInt(o.ops.per_sec), t('tile.ops_total', { n: fmtInt(o.ops.total) }));
    tile(tiles, t('tile.clients'), fmtInt(o.server.clients), t('tile.clients_max', { n: fmtInt(o.server.maxclients) }));
    tile(tiles, t('tile.p50'), hasLat ? fmtMs(lat.p50) : '–', hasLat ? t('tile.recent') : t('tile.na'));
    tile(tiles, t('tile.p99'), hasLat ? fmtMs(lat.p99) : '–', hasLat ? t('tile.recent') : t('tile.na'));
    tile(tiles, t('tile.keys'), fmtInt(o.keys.approx), t('tile.keys_sub'));
    tile(tiles, t('tile.memory'), fmtBytes(o.memory.rss));
    tile(tiles, t('tile.disk'), fmtBytes(o.disk.total), t('tile.disk_sub', { n: fmtInt(o.disk.sst_files) }));
    tile(tiles, t('tile.cache'), o.cache.hit_rate === null ? '–' : o.cache.hit_rate + '%', t('tile.cache_sub', { used: fmtBytes(o.memory.cache_used), cap: fmtBytes(o.memory.cache_capacity) }));
    tile(tiles, t('tile.uptime'), fmtDuration(o.uptime_s), t('tile.sync', { mode: o.server.sync }));

    // 折线图（各自一个纵轴）
    var opsPoints = o.samples.map(function (s) { return { t: s[0], v: s[1] }; });
    var p99Points = o.samples.map(function (s) { return { t: s[0], v: s[2] / 1000 }; });
    drawChart($('chart-ops'), opsPoints, function (v) { return fmtInt(Math.round(v)); });
    drawChart($('chart-p99'), p99Points, function (v) { return (v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ms'; });
    $('chart-ops-now').textContent = opsPoints.length ? '· ' + fmtInt(opsPoints[opsPoints.length - 1].v) : '';
    $('chart-p99-now').textContent = p99Points.length ? '· ' + p99Points[p99Points.length - 1].v.toFixed(2) + ' ms' : '';

    // 各层
    var tb = tableHead($('levels'), [
      { label: t('dash.level') }, { label: t('dash.files'), num: true }, { label: t('dash.size'), num: true },
      { label: t('dash.entries'), num: true }, { label: t('dash.fill') }
    ]);
    o.levels.forEach(function (l) {
      var ratio = l.level === 0 ? l.files / Math.max(1, o.compaction.l0_trigger) : (l.target > 0 ? l.bytes / l.target : 0);
      var wrap = el('div', 'bar-wrap');
      var bar = el('div', 'bar');
      bar.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
      wrap.appendChild(bar);
      wrap.title = Math.round(ratio * 100) + '%';
      row(tb, [
        { text: 'L' + l.level }, { text: fmtInt(l.files), cls: 'num' }, { text: fmtBytes(l.bytes), cls: 'num' },
        { text: fmtInt(l.entries), cls: 'num' }, { node: wrap }
      ]);
    });

    // 合并
    var c = o.compaction;
    kv($('compaction'), [
      [t('dash.c_running'), c.running ? t('common.yes') : t('common.no')],
      [t('dash.c_flushes'), fmtInt(c.flushes) + ' · ' + fmtBytes(c.flush_bytes)],
      [t('dash.c_count'), fmtInt(c.count)],
      [t('dash.c_written'), fmtBytes(c.bytes_in) + ' / ' + fmtBytes(c.bytes_out)],
      [t('dash.c_dropped'), fmtInt(c.dropped)],
      [t('dash.c_last'), t('dash.ms', { n: fmtInt(c.last_ms) })],
      [t('dash.c_stalls'), t('dash.c_stalls_value', { n: fmtInt(c.stalls), ms: fmtInt(c.stall_ms) })]
    ]);
    kv($('memory'), [
      [t('dash.m_memtable'), fmtBytes(o.memory.memtable + o.memory.immutable)],
      [t('dash.m_cache'), fmtBytes(o.memory.cache_used) + ' / ' + fmtBytes(o.memory.cache_capacity)],
      [t('dash.m_index'), fmtBytes(o.memory.index_filter)],
      [t('dash.m_wal'), fmtBytes(o.disk.wal_bytes)],
      [t('dash.m_seq'), fmtInt(o.keys.last_seq)]
    ]);

    // 延迟
    var lb = tableHead($('latency'), [
      { label: t('dash.window') }, { label: 'p50', num: true }, { label: 'p95', num: true }, { label: 'p99', num: true },
      { label: 'p99.9', num: true }, { label: t('dash.max'), num: true }
    ]);
    [[t('dash.w_recent'), o.latency], [t('dash.w_total'), o.latency_total]].forEach(function (pair) {
      var h = pair[1];
      var f = function (v) { return h.count > 0 ? fmtMs(v) : '–'; };
      row(lb, [{ text: pair[0] }, { text: f(h.p50), cls: 'num' }, { text: f(h.p95), cls: 'num' }, { text: f(h.p99), cls: 'num' }, { text: f(h.p999), cls: 'num' }, { text: f(h.max), cls: 'num' }]);
    });

    // 命令
    var cb = tableHead($('commands'), [{ label: t('dash.cmd') }, { label: t('dash.calls'), num: true }, { label: t('dash.avg'), num: true }]);
    if (!o.commands.length) row(cb, [{ text: t('dash.no_commands'), cls: 'muted' }, { text: '' }, { text: '' }]);
    o.commands.forEach(function (cmd) {
      row(cb, [{ text: cmd.name.toUpperCase(), cls: 'mono' }, { text: fmtInt(cmd.calls), cls: 'num' }, { text: fmtMs(cmd.usec / Math.max(1, cmd.calls)), cls: 'num' }]);
    });

    // 客户端
    $('clients-count').textContent = '· ' + fmtInt(o.server.clients);
    var clb = tableHead($('clients'), [
      { label: 'ID', num: true }, { label: t('dash.addr') }, { label: t('dash.name') }, { label: t('dash.age'), num: true },
      { label: t('dash.idle'), num: true }, { label: t('dash.last_cmd') }
    ]);
    if (!o.clients.length) row(clb, [{ text: '' }, { text: t('dash.no_clients'), cls: 'muted' }, { text: '' }, { text: '' }, { text: '' }, { text: '' }]);
    o.clients.forEach(function (cl) {
      row(clb, [
        { text: cl.id, cls: 'num' }, { text: cl.addr, cls: 'mono' }, { text: cl.name, cls: 'mono' },
        { text: fmtDuration(cl.age_s), cls: 'num' }, { text: fmtDuration(cl.idle_s), cls: 'num' }, { text: cl.cmd.toUpperCase(), cls: 'mono' }
      ]);
    });
  }

  function kv(dl, pairs) {
    clear(dl);
    pairs.forEach(function (p) {
      dl.appendChild(el('dt', '', p[0]));
      dl.appendChild(el('dd', '', p[1]));
    });
  }

  // 单序列折线图：2px 线、弱化的网格、悬停十字线 + 提示。
  var SVG = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs) {
    var e = document.createElementNS(SVG, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    return e;
  }
  function niceMax(v) {
    if (v <= 0) return 1;
    var pow = Math.pow(10, Math.floor(Math.log10(v)));
    var n = v / pow;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
  }
  function drawChart(host, points, fmt) {
    var W = Math.max(240, host.clientWidth || 480), H = 150;
    var padL = 46, padR = 8, padT = 8, padB = 20;
    clear(host);
    var root = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', preserveAspectRatio: 'none' });
    var maxV = niceMax(points.reduce(function (m, p) { return Math.max(m, p.v); }, 0));
    var x = function (i) { return padL + (points.length <= 1 ? 0 : i * (W - padL - padR) / (points.length - 1)); };
    var y = function (v) { return padT + (H - padT - padB) * (1 - v / maxV); };
    [0, 0.5, 1].forEach(function (f) {
      var yy = y(maxV * f);
      root.appendChild(svg('line', { 'class': 'grid', x1: padL, x2: W - padR, y1: yy, y2: yy }));
      var label = svg('text', { 'class': 'axis', x: padL - 6, y: yy + 4, 'text-anchor': 'end' });
      label.textContent = fmt(maxV * f);
      root.appendChild(label);
    });
    if (points.length > 1) {
      var d = '', area = '';
      points.forEach(function (p, i) { d += (i ? ' L' : 'M') + x(i).toFixed(1) + ' ' + y(p.v).toFixed(1); });
      area = d + ' L' + x(points.length - 1).toFixed(1) + ' ' + y(0) + ' L' + x(0).toFixed(1) + ' ' + y(0) + ' Z';
      root.appendChild(svg('path', { 'class': 'area', d: area }));
      root.appendChild(svg('path', { 'class': 'line', d: d }));
      var first = svg('text', { 'class': 'axis', x: padL, y: H - 4, 'text-anchor': 'start' });
      first.textContent = fmtTime(points[0].t).slice(11);
      var last = svg('text', { 'class': 'axis', x: W - padR, y: H - 4, 'text-anchor': 'end' });
      last.textContent = fmtTime(points[points.length - 1].t).slice(11);
      root.appendChild(first);
      root.appendChild(last);
      var cross = svg('line', { 'class': 'cross', y1: padT, y2: H - padB, visibility: 'hidden' });
      var dot = svg('circle', { 'class': 'dot', r: 4, visibility: 'hidden' });
      root.appendChild(cross);
      root.appendChild(dot);
      var tip = $('chart-tip');
      var move = function (ev) {
        var rect = root.getBoundingClientRect();
        var px = (ev.clientX - rect.left) * (W / Math.max(1, rect.width));
        var i = Math.round((px - padL) / ((W - padL - padR) / (points.length - 1)));
        i = Math.max(0, Math.min(points.length - 1, i));
        cross.setAttribute('x1', x(i));
        cross.setAttribute('x2', x(i));
        cross.setAttribute('visibility', 'visible');
        dot.setAttribute('cx', x(i));
        dot.setAttribute('cy', y(points[i].v));
        dot.setAttribute('visibility', 'visible');
        tip.textContent = fmtTime(points[i].t).slice(11) + '  ' + fmt(points[i].v);
        tip.hidden = false;
        var left = Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, ev.clientX + 12));
        tip.style.left = left + 'px';
        tip.style.top = Math.max(8, ev.clientY - 34) + 'px';
      };
      var leave = function () {
        cross.setAttribute('visibility', 'hidden');
        dot.setAttribute('visibility', 'hidden');
        tip.hidden = true;
      };
      root.addEventListener('pointermove', move);
      root.addEventListener('pointerleave', leave);
    }
    host.appendChild(root);
  }

  // ───── 键浏览器 ─────
  // keepMessages：刷新列表但保留刚显示的提示（例如“键不存在”）
  function loadKeys(reset, keepMessages) {
    if (reset) {
      state.keys.after = null;
    }
    var q = '?limit=50';
    var prefixBytes = utf8Bytes(state.keys.prefix);
    if (prefixBytes.length) q += '&prefix=' + b64Url(b64FromBytes(prefixBytes));
    if (state.keys.after) q += '&after=' + b64Url(state.keys.after);
    if (!keepMessages) {
      setMsg('keys-error', '');
      setMsg('keys-ok', '');
    }
    return api('GET', '/api/keys' + q).then(function (res) {
      state.keys.items = res.keys;
      state.keys.next = res.next;
      renderKeys();
    }, function (err) {
      if (err.status !== 401) setMsg('keys-error', err.message);
    });
  }

  function renderKeys() {
    var items = state.keys.items;
    var tb = tableHead($('keys-table'), [{ label: t('keys.col_key') }, { label: t('keys.col_size'), num: true }, { label: t('keys.col_ttl'), num: true }]);
    items.forEach(function (k) {
      var btn = el('button', 'linkish mono', k.text === '' ? '""' : k.text);
      btn.type = 'button';
      btn.addEventListener('click', function () { openKey(k.key); });
      var cell = el('span');
      cell.appendChild(btn);
      if (k.binary) cell.appendChild(el('span', 'badge', t('keys.binary')));
      var tr = row(tb, [{ node: cell }, { text: fmtBytes(k.size), cls: 'num' }, { text: fmtTtl(k.ttl_ms), cls: 'num' }]);
      if (state.editing && state.editing.keyB64 === k.key) tr.className = 'selected';
    });
    show($('keys-empty'), items.length === 0);
    $('keys-count').textContent = items.length ? t('keys.count', { n: items.length }) : '';
    $('keys-next').disabled = !state.keys.next;
    $('keys-first').disabled = !state.keys.after;
  }

  function describeEditor() {
    var ed = state.editing;
    if (!ed) return;
    $('editor-title').textContent = ed.isNew ? t('keys.title_new') : t('keys.title_edit');
    $('editor-meta').textContent = ed.isNew ? '' : t('keys.meta', { size: fmtBytes(ed.size), ttl: ed.ttlMs < 0 ? t('common.never') : t('keys.ttl_left', { n: fmtInt(Math.ceil(ed.ttlMs / 1000)) }) });
    var notes = [];
    if (ed.truncated) notes.push(t('keys.truncated', { size: fmtBytes(ed.size) }));
    if (ed.forcedHex) notes.push(t('keys.not_utf8'));
    if (ed.binaryKey) notes.push(t('keys.binary_key'));
    setMsg('editor-note', notes.join(' '));
  }

  function openEditor(ed) {
    state.editing = ed;
    show($('key-editor'), true);
    $('editor-key').value = ed.keyText;
    $('editor-key').readOnly = !ed.isNew;
    $('editor-mode').value = ed.mode;
    $('editor-value').value = ed.mode === 'hex' ? hexFromBytes(ed.bytes) : (utf8Text(ed.bytes) || '');
    $('editor-value').readOnly = !!ed.truncated;
    $('editor-ttl').value = ed.ttlMs >= 0 ? String(Math.ceil(ed.ttlMs / 1000)) : '';
    $('editor-save').disabled = !!ed.truncated;
    show($('editor-delete'), !ed.isNew);
    setMsg('editor-error', '');
    setMsg('editor-ok', '');
    describeEditor();
    renderKeys();
  }

  function openKey(keyB64) {
    setMsg('keys-error', '');
    api('GET', '/api/key?k=' + b64Url(keyB64)).then(function (res) {
      var bytes = bytesFromB64(res.value);
      var isText = res.utf8 && utf8Text(bytes) !== null;
      openEditor({
        keyB64: res.key, keyText: res.text, isNew: false, binaryKey: res.binary, bytes: bytes,
        mode: isText ? 'text' : 'hex', forcedHex: !isText, truncated: res.truncated, size: res.size, ttlMs: res.ttl_ms
      });
      $('editor-value').focus();
    }, function (err) {
      if (err.status === 401) return;
      setMsg('keys-error', err.message);
      if (err.status === 404) loadKeys(false, true);
    });
  }

  function editorBytes() {
    var raw = $('editor-value').value;
    if ($('editor-mode').value === 'hex') return bytesFromHex(raw);
    return utf8Bytes(raw);
  }

  function saveKey() {
    var ed = state.editing;
    if (!ed) return;
    setMsg('editor-error', '');
    setMsg('editor-ok', '');
    var keyB64 = ed.keyB64;
    if (ed.isNew) {
      var name = $('editor-key').value;
      if (name === '') { setMsg('editor-error', t('keys.need_key')); return; }
      keyB64 = b64FromBytes(utf8Bytes(name));
    }
    var bytes = editorBytes();
    if (bytes === null) { setMsg('editor-error', t('keys.bad_hex')); return; }
    var ttlText = $('editor-ttl').value.trim();
    var ttl = null;
    if (ttlText !== '') {
      if (!/^[0-9]{1,10}$/.test(ttlText) || Number(ttlText) < 1) { setMsg('editor-error', t('keys.bad_ttl')); return; }
      ttl = Number(ttlText) * 1000;
    }
    var body = { key: keyB64, value: b64FromBytes(bytes), ttl_ms: ttl };
    if (ed.isNew) body.mode = 'create';
    $('editor-save').disabled = true;
    api('PUT', '/api/key', body).then(function (res) {
      $('editor-save').disabled = false;
      var created = res && res.created;
      return loadKeys(false).then(function () {
        return api('GET', '/api/key?k=' + b64Url(keyB64)).then(function (fresh) {
          var b = bytesFromB64(fresh.value);
          openEditor({
            keyB64: fresh.key, keyText: fresh.text, isNew: false, binaryKey: fresh.binary, bytes: b,
            mode: $('editor-mode').value, forcedHex: false, truncated: fresh.truncated, size: fresh.size, ttlMs: fresh.ttl_ms
          });
          setMsg('editor-ok', created ? t('keys.created') : t('keys.saved'));
        });
      });
    }).catch(function (err) {
      $('editor-save').disabled = false;
      if (err.status !== 401) setMsg('editor-error', err.message);
    });
  }

  function deleteKey() {
    var ed = state.editing;
    if (!ed || ed.isNew) return;
    confirmDialog(t('keys.confirm_delete', { key: ed.keyText }), t('common.delete')).then(function (yes) {
      if (!yes) return;
      api('DELETE', '/api/key?k=' + b64Url(ed.keyB64)).then(function () {
        closeEditor();
        loadKeys(false).then(function () { setMsg('keys-ok', t('keys.deleted')); });
      }, function (err) {
        if (err.status === 401) return;
        if (err.status === 404) {
          // 键已经在别处被删掉或过期：关掉编辑器，在列表上方说明
          closeEditor();
          setMsg('keys-error', err.message);
          loadKeys(false, true);
        } else {
          setMsg('editor-error', err.message);
        }
      });
    });
  }

  function closeEditor() {
    state.editing = null;
    show($('key-editor'), false);
    renderKeys();
  }

  // ───── 控制台 ─────
  function consoleAppend(command, text, isError, micros) {
    var out = $('console-out');
    out.appendChild(el('div', 'cmd', '> ' + command));
    var pre = el('pre', 'out' + (isError ? ' err' : ''), text);
    out.appendChild(pre);
    if (micros !== null) out.appendChild(el('div', 'took', t('console.took', { ms: (micros / 1000).toFixed(2) })));
    // 只保留最近的输出，避免页面无限增长
    while (out.childNodes.length > 600) out.removeChild(out.firstChild);
    out.scrollTop = out.scrollHeight;
  }

  function runConsole(command) {
    var first = command.trim().split(/\s+/)[0].toUpperCase();
    var go = function () {
      return api('POST', '/api/console', { command: command }).then(function (res) {
        consoleAppend(command, res.text, res.error, res.duration_us);
      }, function (err) {
        if (err.status !== 401) consoleAppend(command, err.message, true, null);
      });
    };
    if (first === 'FLUSHDB' || first === 'FLUSHALL') {
      return confirmDialog(t('console.confirm_flush', { cmd: first }), t('console.confirm_yes')).then(function (yes) {
        if (yes) return go();
      });
    }
    return go();
  }

  // ───── 慢查询 ─────
  function loadSlowlog() {
    api('GET', '/api/slowlog').then(function (res) {
      $('slowlog-info').textContent = res.threshold_ms < 0 ? t('slowlog.disabled') : t('slowlog.info', { ms: res.threshold_ms, max: res.max_len });
      var tb = tableHead($('slowlog-table'), [
        { label: 'ID', num: true }, { label: t('slowlog.col_time') }, { label: t('slowlog.col_duration'), num: true },
        { label: t('slowlog.col_command') }, { label: t('slowlog.col_client') }
      ]);
      res.entries.forEach(function (e) {
        row(tb, [{ text: e.id, cls: 'num' }, { text: fmtTime(e.time_ms) }, { text: fmtMs(e.micros), cls: 'num' }, { text: e.command, cls: 'mono' }, { text: e.client, cls: 'mono' }]);
      });
      show($('slowlog-empty'), res.entries.length === 0);
      show($('slowlog-table'), res.entries.length > 0);
    }, function () { /* 顶栏会提示连接问题 */ });
  }

  // ───── 备份与维护 ─────
  function loadBackups() {
    api('GET', '/api/backups').then(function (res) {
      var tb = tableHead($('backup-table'), [
        { label: t('backup.col_name') }, { label: t('backup.col_time') }, { label: t('backup.col_size'), num: true }, { label: t('backup.col_files'), num: true }
      ]);
      res.backups.forEach(function (b) {
        row(tb, [{ text: b.name, cls: 'mono' }, { text: fmtTime(b.time_ms) }, { text: fmtBytes(b.bytes), cls: 'num' }, { text: fmtInt(b.files), cls: 'num' }]);
      });
      show($('backup-empty'), res.backups.length === 0);
      show($('backup-table'), res.backups.length > 0);
    }, function () { /* 同上 */ });
  }

  function withBusy(button, fn) {
    if (button.disabled) return;
    button.disabled = true;
    var done = function () { button.disabled = false; };
    fn().then(done, done);
  }

  function maint(button, path, onOk) {
    withBusy(button, function () {
      var started = Date.now();
      $('maint-result').className = 'muted';
      $('maint-result').textContent = t('common.working');
      return api('POST', path).then(function (res) {
        $('maint-result').className = 'ok';
        $('maint-result').textContent = onOk(res, Date.now() - started);
      }, function (err) {
        $('maint-result').className = 'error';
        $('maint-result').textContent = err.status === 401 ? '' : err.message;
      });
    });
  }

  // ───── 事件绑定 ─────
  function init() {
    state.lang = pickLang();
    var selects = document.querySelectorAll('.lang-select');
    for (var i = 0; i < selects.length; i++) {
      LANGS.forEach(function (code) {
        var opt = el('option', '', LANG_NAMES[code]);
        opt.value = code;
        selects[i].appendChild(opt);
      });
      selects[i].addEventListener('change', function (ev) { setLang(ev.target.value); });
    }
    applyLang();

    $('login-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var token = $('login-token').value;
      if (!token) return;
      setMsg('login-error', '');
      $('login-submit').disabled = true;
      trySignIn(token, $('login-remember').checked).then(function () {
        $('login-submit').disabled = false;
        $('login-token').value = '';
      }, function (err) {
        $('login-submit').disabled = false;
        setMsg('login-error', err.status === 401 ? t('login.bad_token') : err.message);
      });
    });
    $('logout').addEventListener('click', function () { signOut(''); });

    var tabs = document.querySelectorAll('.tab');
    for (var j = 0; j < tabs.length; j++) {
      tabs[j].addEventListener('click', function (ev) { selectTab(ev.currentTarget.getAttribute('data-tab')); });
      tabs[j].addEventListener('keydown', function (ev) {
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        var list = Array.prototype.slice.call(document.querySelectorAll('.tab'));
        var idx = list.indexOf(ev.currentTarget) + (ev.key === 'ArrowRight' ? 1 : -1);
        var next = list[(idx + list.length) % list.length];
        next.focus();
        selectTab(next.getAttribute('data-tab'));
      });
    }

    $('keys-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      state.keys.prefix = $('keys-prefix').value;
      loadKeys(true);
    });
    $('keys-next').addEventListener('click', function () {
      if (!state.keys.next) return;
      state.keys.after = state.keys.next;
      loadKeys(false);
    });
    $('keys-first').addEventListener('click', function () { loadKeys(true); });
    $('keys-new').addEventListener('click', function () {
      openEditor({ keyB64: null, keyText: '', isNew: true, binaryKey: false, bytes: new Uint8Array(0), mode: 'text', forcedHex: false, truncated: false, size: 0, ttlMs: -1 });
      $('editor-key').focus();
    });
    $('key-editor').addEventListener('submit', function (ev) { ev.preventDefault(); saveKey(); });
    $('editor-delete').addEventListener('click', deleteKey);
    $('editor-close').addEventListener('click', closeEditor);
    $('editor-mode').addEventListener('change', function () {
      // 切换显示方式时按当前内容转换；内容无法转换时保持原样并提示
      var ed = state.editing;
      if (!ed) return;
      var target = $('editor-mode').value;
      var raw = $('editor-value').value;
      setMsg('editor-error', '');
      if (target === 'hex') {
        $('editor-value').value = hexFromBytes(utf8Bytes(raw));
      } else {
        var bytes = bytesFromHex(raw);
        var text = bytes === null ? null : utf8Text(bytes);
        if (bytes === null) { setMsg('editor-error', t('keys.bad_hex')); $('editor-mode').value = 'hex'; return; }
        if (text === null) { setMsg('editor-error', t('keys.not_utf8')); $('editor-mode').value = 'hex'; return; }
        $('editor-value').value = text;
      }
    });

    $('console-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var input = $('console-input');
      var command = input.value;
      if (!command.trim()) return;
      state.history.push(command);
      if (state.history.length > 200) state.history.shift();
      state.historyPos = state.history.length;
      input.value = '';
      runConsole(command);
    });
    $('console-input').addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      if (!state.history.length) return;
      ev.preventDefault();
      state.historyPos = Math.max(0, Math.min(state.history.length, state.historyPos + (ev.key === 'ArrowUp' ? -1 : 1)));
      ev.target.value = state.historyPos < state.history.length ? state.history[state.historyPos] : '';
    });
    $('console-clear').addEventListener('click', function () { clear($('console-out')); });

    $('slowlog-refresh').addEventListener('click', loadSlowlog);
    $('slowlog-reset').addEventListener('click', function () {
      confirmDialog(t('slowlog.confirm_reset'), t('slowlog.reset')).then(function (yes) {
        if (yes) api('POST', '/api/slowlog/reset').then(loadSlowlog, loadSlowlog);
      });
    });

    $('backup-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      withBusy($('backup-create'), function () {
        setMsg('backup-error', '');
        setMsg('backup-ok', t('common.working'));
        var name = $('backup-name').value.trim();
        return api('POST', '/api/backups', name ? { name: name } : {}).then(function (res) {
          setMsg('backup-ok', t('backup.done', { name: res.name, files: fmtInt(res.files), size: fmtBytes(res.bytes), ms: fmtInt(res.duration_ms) }));
          $('backup-name').value = '';
          loadBackups();
        }, function (err) {
          setMsg('backup-ok', '');
          if (err.status !== 401) setMsg('backup-error', err.message);
        });
      });
    });
    $('maint-compact').addEventListener('click', function () {
      maint($('maint-compact'), '/api/compact', function (res, ms) { return t('maint.compact_done', { ms: fmtInt(ms) }); });
    });
    $('maint-flush').addEventListener('click', function () {
      maint($('maint-flush'), '/api/flush', function () { return t('maint.flush_done'); });
    });
    $('maint-verify').addEventListener('click', function () {
      maint($('maint-verify'), '/api/verify', function (res) {
        if (res.ok) return t('maint.verify_ok', { tables: fmtInt(res.tables), blocks: fmtInt(res.blocks), entries: fmtInt(res.entries) });
        $('maint-result').className = 'error';
        return t('maint.verify_bad', { detail: res.errors.join('; ') });
      });
    });

    document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshOverview(); });
    window.addEventListener('resize', function () { if (state.overview && state.tab === 'dashboard') renderOverview(state.overview); });

    // 已保存的令牌：先验证再进入
    var saved = loadToken();
    if (saved) {
      var remembered = false;
      try { remembered = localStorage.getItem('stratadb.token') === saved; } catch (e) { /* 忽略 */ }
      trySignIn(saved, remembered).catch(function () { signOut(''); });
    } else {
      show($('login'), true);
      $('login-token').focus();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
