'use strict';
/* 匿名的只读分享页。只调用 /api/share/<令牌>/… 这一组接口。 */

(async () => {
  const token = location.pathname.split('/').pop();
  const view = $('#view');
  try { await I18N.load(); } catch { view.textContent = 'Failed to load language files.'; return; }
  const top = $('#lang-top');
  I18N.LANGS.forEach((l) => put(top, h('option', { value: l }, I18N.NAMES[l])));
  top.value = I18N.lang;
  let handle = null;
  let seq = 0;
  async function render() {
    const mine = ++seq;     // 连续切换语言时，只有最后一次渲染生效
    I18N.applyStatic();
    if (handle) handle.destroy();
    put(clear(view), loading());
    let res;
    try { res = await api('GET', '/api/share/' + encodeURIComponent(token)); } catch (err) {
      if (mine !== seq) return;
      put(clear(view), h('div', { class: 'card error-card', role: 'alert' }, h('h1', null, t('share.unavailable')), h('p', null, err.message)));
      return;
    }
    if (mine !== seq) return;
    const d = res.dashboard;
    $('#brand').textContent = res.site_name || 'InsightDesk';
    document.title = d.name + ' · ' + (res.site_name || 'InsightDesk');
    put(clear(view), pageHeader(d.name, h('button', { type: 'button', class: 'btn btn-small no-print', onclick: () => window.print() }, t('dash.print'))),
      d.description ? h('p', { class: 'muted' }, d.description) : null);
    const box = h('div');
    put(view, box);
    handle = DashView.mount(box, d, {
      tileUrl: (id) => `/api/share/${encodeURIComponent(token)}/tiles/${id}`,
      optionsUrl: (fid) => `/api/share/${encodeURIComponent(token)}/filters/${fid}/options`,
    });
  }
  top.addEventListener('change', () => { if (I18N.setLang(top.value)) render(); });
  render();
})();
