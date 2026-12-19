'use strict';
/* TeamDesk 前端：原生 JS 单页应用。所有用户内容都通过 textContent 写入，不拼接 HTML。 */
const STATUSES = ['todo', 'in_progress', 'review', 'done'];
const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const t = I18N.t;
const state = { token: sessionStorage.getItem('token'), user: null, users: [], tickets: new Map(), stream: null };
const $ = (sel) => document.querySelector(sel);

/** 创建元素的小工具：h('div', {class:'x', onclick}, child1, 'text') */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v !== false && v != null) el[k] = v;
  }
  el.append(...children.filter((c) => c != null));
  return el;
}

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}),
      'Accept-Language': I18N.lang, // 让后端按所选语言返回错误信息
      ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  if (res.status === 401 && state.user) logout();
  if (!res.ok) throw Object.assign(new Error(data.error || t('error.request')), { status: res.status, data });
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3000);
}

// ---------- 登录 ----------
let registerMode = false;
function renderLoginMode() {
  document.querySelector('.register-only').classList.toggle('hidden', !registerMode);
  $('#login-submit').textContent = t(registerMode ? 'login.register' : 'login.submit');
  $('#toggle-mode').textContent = t(registerMode ? 'login.to_login' : 'login.to_register');
}
$('#toggle-mode').addEventListener('click', () => { registerMode = !registerMode; renderLoginMode(); });
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try {
    const data = await api('POST', registerMode ? '/auth/register' : '/auth/login', f);
    state.token = data.token;
    sessionStorage.setItem('token', data.token);
    await boot();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
function logout() {
  sessionStorage.removeItem('token');
  state.token = state.user = null;
  if (state.stream) state.stream.abort();
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
}
$('#btn-logout').addEventListener('click', logout);

// ---------- 看板 ----------
function visible(tk) {
  const q = $('#search').value.trim().toLowerCase();
  const a = $('#filter-assignee').value;
  return (!q || (tk.title + ' ' + tk.description).toLowerCase().includes(q)) &&
         (!a || String(tk.assignee_id) === a);
}

function renderBoard() {
  const board = $('#board');
  board.replaceChildren(...STATUSES.map((status) => {
    const items = [...state.tickets.values()].filter((tk) => tk.status === status && visible(tk));
    const col = h('div', { class: 'column' },
      h('h2', {}, t('status.' + status), h('span', {}, String(items.length))),
      ...items.map((tk) => h('div', {
        class: 'card p-' + tk.priority, draggable: true,
        onclick: () => openTicket(tk.id),
        ondragstart: (e) => { e.dataTransfer.setData('text/plain', tk.id); e.target.classList.add('dragging'); },
        ondragend: (e) => e.target.classList.remove('dragging'),
      },
      h('div', { class: 'title' }, `#${tk.id} ${tk.title}`),
      h('div', { class: 'meta' },
        h('span', {}, t('priority.' + tk.priority) + (tk.comment_count ? ` · 💬${tk.comment_count}` : '')),
        h('span', {}, tk.assignee_name || t('ticket.unassigned'))))));
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', (e) => {
      e.preventDefault();
      col.classList.remove('over');
      moveTicket(Number(e.dataTransfer.getData('text/plain')), status);
    });
    return col;
  }));
}

async function moveTicket(id, status) {
  const tk = state.tickets.get(id);
  if (!tk || tk.status === status) return;
  try {
    const { ticket } = await api('PATCH', `/tickets/${id}`, { status, version: tk.version });
    state.tickets.set(id, ticket);
  } catch (err) {
    if (err.data && err.data.ticket) state.tickets.set(id, err.data.ticket); // 409：采用服务端最新版本
    toast(err.message);
  }
  renderBoard();
  loadStats();
}

async function loadStats() {
  const s = await api('GET', '/stats');
  const total = Object.values(s.by_status).reduce((a, b) => a + b, 0);
  const meter = h('div', { class: 'meter' }, ...STATUSES.map((k) => {
    const seg = h('i', { class: 'bg-' + k, title: t('status.' + k) });
    seg.style.width = (total ? (s.by_status[k] || 0) * 100 / total : 0) + '%';
    return seg;
  }));
  const stat = (label, value, extra) => h('div', { class: 'stat' }, label, h('b', {}, String(value)), extra);
  const busiest = s.workload[0];
  $('#stats').replaceChildren(
    stat(t('stats.total'), total, meter),
    stat(t('stats.open'), total - (s.by_status.done || 0)),
    stat(t('stats.hot'), (s.by_priority.urgent || 0) + (s.by_priority.high || 0)),
    stat(t('stats.avg'), s.avg_resolution_hours == null ? '—' : s.avg_resolution_hours + ' h'),
    stat(t('stats.busiest'), busiest ? `${busiest.name} (${busiest.open_tickets})` : '—'));
}

// ---------- 工单详情 / 新建 ----------
const dialog = $('#dialog');
function showDialog(...nodes) {
  $('#dialog-body').replaceChildren(...nodes);
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

function select(name, options, value) {
  return h('select', { name }, ...options.map(([v, label]) => h('option', { value: v, selected: String(v) === String(value ?? '') }, label)));
}
const userOptions = () => [['', t('ticket.unassigned')], ...state.users.map((u) => [u.id, u.name])];

function ticketForm(tk, onSubmit) {
  const form = h('form', { class: 'ticket-form', onsubmit: (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    onSubmit({ title: f.title, description: f.description, priority: f.priority,
      assignee_id: f.assignee_id ? Number(f.assignee_id) : null });
  } },
  h('label', {}, t('ticket.title'), h('input', { name: 'title', required: true, maxLength: 140, value: tk.title || '' })),
  h('label', {}, t('ticket.description'), h('textarea', { name: 'description', maxLength: 5000, value: tk.description || '' })),
  h('div', { class: 'row' },
    h('label', {}, t('ticket.priority'), select('priority', PRIORITIES.map((p) => [p, t('priority.' + p)]), tk.priority || 'medium')),
    h('label', {}, t('ticket.assignee'), select('assignee_id', userOptions(), tk.assignee_id))),
  h('div', { class: 'actions' },
    tk.id ? h('button', { type: 'button', class: 'danger', onclick: () => deleteTicket(tk.id) }, t('action.delete')) : null,
    h('button', { type: 'button', onclick: () => dialog.close() }, t('action.cancel')),
    h('button', { type: 'submit' }, t('action.save'))));
  return form;
}

$('#btn-new').addEventListener('click', () => {
  showDialog(h('h3', {}, t('header.new')), ticketForm({}, async (data) => {
    try {
      const { ticket } = await api('POST', '/tickets', data);
      state.tickets.set(ticket.id, ticket);
      dialog.close(); renderBoard(); loadStats();
    } catch (err) { toast(err.message); }
  }));
});

async function openTicket(id) {
  const { ticket, comments } = await api('GET', `/tickets/${id}`);
  state.tickets.set(id, ticket);
  const list = h('div', {}, ...comments.map(commentNode));
  const input = h('textarea', { placeholder: t('comment.placeholder'), maxLength: 2000 });
  showDialog(
    h('h3', {}, `#${ticket.id} · ${t('status.' + ticket.status)}`),
    h('small', { class: 'muted' }, t('ticket.created_by', { name: ticket.reporter_name, time: ticket.created_at })),
    ticketForm(ticket, async (data) => {
      try {
        const res = await api('PATCH', `/tickets/${id}`, { ...data, version: state.tickets.get(id).version });
        state.tickets.set(id, res.ticket);
        dialog.close(); renderBoard(); loadStats();
      } catch (err) {
        toast(err.message);
        if (err.status === 409) openTicket(id);
      }
    }),
    h('h3', {}, t('comment.heading')), list, input,
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: async () => {
      if (!input.value.trim()) return;
      try {
        const { comment } = await api('POST', `/tickets/${id}/comments`, { body: input.value });
        list.append(commentNode(comment));
        input.value = '';
      } catch (err) { toast(err.message); }
    } }, t('comment.submit'))));
}
const commentNode = (c) => h('div', { class: 'comment' }, h('small', {}, `${c.author_name} · ${c.created_at}`), c.body);

async function deleteTicket(id) {
  if (!confirm(t('ticket.confirm_delete'))) return;
  try {
    await api('DELETE', `/tickets/${id}`);
    state.tickets.delete(id);
    dialog.close(); renderBoard(); loadStats();
  } catch (err) { toast(err.message); }
}

$('#btn-audit').addEventListener('click', async () => {
  const { entries } = await api('GET', '/audit?limit=100');
  showDialog(h('h3', {}, t('header.audit')), h('table', {},
    h('tr', {}, ...['time', 'actor', 'action', 'entity', 'detail'].map((k) => h('th', {}, t('audit.' + k)))),
    ...entries.map((e) => h('tr', {}, ...[e.created_at, e.actor_name || '—', e.action,
      `${e.entity}#${e.entity_id ?? ''}`, JSON.stringify(e.detail)].map((cell) => h('td', {}, cell))))));
});

// ---------- 实时同步：用 fetch 流读取 SSE，以便携带 Authorization 头 ----------
async function subscribe() {
  const ctrl = new AbortController();
  state.stream = ctrl;
  try {
    const res = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + state.token }, signal: ctrl.signal });
    if (!res.ok) return;
    $('#live').classList.add('on');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const type = (frame.match(/^event: (.+)$/m) || [])[1];
        const data = (frame.match(/^data: (.+)$/m) || [])[1];
        if (type && data) onEvent(type, JSON.parse(data));
      }
    }
  } catch { /* 断线后重连 */ }
  $('#live').classList.remove('on');
  if (!ctrl.signal.aborted) setTimeout(subscribe, 3000);
}

function onEvent(type, data) {
  if (type === 'ticket.created' || type === 'ticket.updated') state.tickets.set(data.id, data);
  else if (type === 'ticket.deleted') state.tickets.delete(data.id);
  else if (type === 'comment.created') {
    const tk = state.tickets.get(data.ticket_id);
    if (tk) tk.comment_count += 1;
  }
  renderBoard();
  loadStats();
}

// ---------- 启动 ----------
async function boot() {
  if (!state.token) return logout();
  try {
    state.user = (await api('GET', '/me')).user;
  } catch { return logout(); }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderUserBits();
  $('#btn-audit').classList.toggle('hidden', state.user.role !== 'admin');
  const [{ users }, { tickets }] = await Promise.all([api('GET', '/users'), api('GET', '/tickets')]);
  state.users = users;
  state.tickets = new Map(tickets.map((tk) => [tk.id, tk]));
  renderUserBits();
  renderBoard();
  loadStats();
  subscribe();
}
/** 与语言相关、又依赖当前用户数据的界面片段。 */
function renderUserBits() {
  if (!state.user) return;
  $('#whoami').textContent = `${state.user.name} (${t('role.' + state.user.role)})`;
  const filter = $('#filter-assignee');
  const selected = filter.value;
  filter.replaceChildren(h('option', { value: '' }, t('header.all_assignees')),
    ...state.users.map((u) => h('option', { value: u.id }, u.name)));
  filter.value = selected;
}

// ---------- 语言切换 ----------
document.querySelectorAll('.lang-select').forEach((sel) => {
  sel.replaceChildren(...I18N.LANGS.map((l) => h('option', { value: l }, I18N.NAMES[l])));
  sel.addEventListener('change', () => {
    I18N.setLang(sel.value);
    if (dialog.open) dialog.close();
    renderLoginMode();
    $('#login-error').textContent = '';
    if (state.user) { renderUserBits(); renderBoard(); loadStats(); }
  });
});
I18N.applyStatic();
renderLoginMode();

$('#search').addEventListener('input', renderBoard);
$('#filter-assignee').addEventListener('change', renderBoard);
boot();
