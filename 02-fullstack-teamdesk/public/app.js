'use strict';
/* TeamDesk 前端：原生 JS 单页应用。所有用户内容都通过 textContent 写入，不拼接 HTML。 */
const COLUMNS = [['todo', '待处理'], ['in_progress', '进行中'], ['review', '评审中'], ['done', '已完成']];
const PRIORITY = { urgent: '紧急', high: '高', medium: '中', low: '低' };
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
      ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  if (res.status === 401 && state.user) logout();
  if (!res.ok) throw Object.assign(new Error(data.error || '请求失败'), { status: res.status, data });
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
$('#toggle-mode').addEventListener('click', () => {
  registerMode = !registerMode;
  document.querySelector('.register-only').classList.toggle('hidden', !registerMode);
  $('#login-submit').textContent = registerMode ? '注册' : '登录';
  $('#toggle-mode').textContent = registerMode ? '已有账号？登录' : '没有账号？注册';
});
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
function visible(t) {
  const q = $('#search').value.trim().toLowerCase();
  const a = $('#filter-assignee').value;
  return (!q || (t.title + ' ' + t.description).toLowerCase().includes(q)) &&
         (!a || String(t.assignee_id) === a);
}

function renderBoard() {
  const board = $('#board');
  board.replaceChildren(...COLUMNS.map(([status, label]) => {
    const items = [...state.tickets.values()].filter((t) => t.status === status && visible(t));
    const col = h('div', { class: 'column' },
      h('h2', {}, label, h('span', {}, String(items.length))),
      ...items.map((t) => h('div', {
        class: 'card p-' + t.priority, draggable: true,
        onclick: () => openTicket(t.id),
        ondragstart: (e) => { e.dataTransfer.setData('text/plain', t.id); e.target.classList.add('dragging'); },
        ondragend: (e) => e.target.classList.remove('dragging'),
      },
      h('div', { class: 'title' }, `#${t.id} ${t.title}`),
      h('div', { class: 'meta' },
        h('span', {}, PRIORITY[t.priority] + (t.comment_count ? ` · 💬${t.comment_count}` : '')),
        h('span', {}, t.assignee_name || '未指派')))));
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
  const t = state.tickets.get(id);
  if (!t || t.status === status) return;
  try {
    const { ticket } = await api('PATCH', `/tickets/${id}`, { status, version: t.version });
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
  const meter = h('div', { class: 'meter' }, ...COLUMNS.map(([k]) => {
    const seg = h('i', { class: 'bg-' + k, title: k });
    seg.style.width = (total ? (s.by_status[k] || 0) * 100 / total : 0) + '%';
    return seg;
  }));
  const stat = (label, value, extra) => h('div', { class: 'stat' }, label, h('b', {}, String(value)), extra);
  const busiest = s.workload[0];
  $('#stats').replaceChildren(
    stat('工单总数', total, meter),
    stat('未完成', total - (s.by_status.done || 0)),
    stat('紧急 / 高优先级', (s.by_priority.urgent || 0) + (s.by_priority.high || 0)),
    stat('平均解决时长', s.avg_resolution_hours == null ? '—' : s.avg_resolution_hours + ' h'),
    stat('当前负载最高', busiest ? `${busiest.name} (${busiest.open_tickets})` : '—'));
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
const userOptions = () => [['', '未指派'], ...state.users.map((u) => [u.id, u.name])];

function ticketForm(t, onSubmit) {
  const form = h('form', { class: 'ticket-form', onsubmit: (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    onSubmit({ title: f.title, description: f.description, priority: f.priority,
      assignee_id: f.assignee_id ? Number(f.assignee_id) : null });
  } },
  h('label', {}, '标题', h('input', { name: 'title', required: true, maxLength: 140, value: t.title || '' })),
  h('label', {}, '描述', h('textarea', { name: 'description', maxLength: 5000, value: t.description || '' })),
  h('div', { class: 'row' },
    h('label', {}, '优先级', select('priority', Object.entries(PRIORITY), t.priority || 'medium')),
    h('label', {}, '负责人', select('assignee_id', userOptions(), t.assignee_id))),
  h('div', { class: 'actions' },
    t.id ? h('button', { type: 'button', class: 'danger', onclick: () => deleteTicket(t.id) }, '删除') : null,
    h('button', { type: 'button', onclick: () => dialog.close() }, '取消'),
    h('button', { type: 'submit' }, '保存')));
  return form;
}

$('#btn-new').addEventListener('click', () => {
  showDialog(h('h3', {}, '新建工单'), ticketForm({}, async (data) => {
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
  const input = h('textarea', { placeholder: '写下评论…', maxLength: 2000 });
  showDialog(
    h('h3', {}, `#${ticket.id} · ${COLUMNS.find(([k]) => k === ticket.status)[1]}`),
    h('small', { class: 'muted' }, `${ticket.reporter_name} 创建于 ${ticket.created_at} UTC`),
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
    h('h3', {}, '评论'), list, input,
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: async () => {
      if (!input.value.trim()) return;
      try {
        const { comment } = await api('POST', `/tickets/${id}/comments`, { body: input.value });
        list.append(commentNode(comment));
        input.value = '';
      } catch (err) { toast(err.message); }
    } }, '发表评论')));
}
const commentNode = (c) => h('div', { class: 'comment' }, h('small', {}, `${c.author_name} · ${c.created_at}`), c.body);

async function deleteTicket(id) {
  if (!confirm('确定删除该工单？')) return;
  try {
    await api('DELETE', `/tickets/${id}`);
    state.tickets.delete(id);
    dialog.close(); renderBoard(); loadStats();
  } catch (err) { toast(err.message); }
}

$('#btn-audit').addEventListener('click', async () => {
  const { entries } = await api('GET', '/audit?limit=100');
  showDialog(h('h3', {}, '审计日志'), h('table', {},
    h('tr', {}, ...['时间', '操作人', '动作', '对象', '详情'].map((t) => h('th', {}, t))),
    ...entries.map((e) => h('tr', {}, ...[e.created_at, e.actor_name || '—', e.action,
      `${e.entity}#${e.entity_id ?? ''}`, JSON.stringify(e.detail)].map((t) => h('td', {}, t))))));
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
    const t = state.tickets.get(data.ticket_id);
    if (t) t.comment_count += 1;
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
  $('#whoami').textContent = `${state.user.name}（${state.user.role === 'admin' ? '管理员' : '成员'}）`;
  $('#btn-audit').classList.toggle('hidden', state.user.role !== 'admin');
  const [{ users }, { tickets }] = await Promise.all([api('GET', '/users'), api('GET', '/tickets')]);
  state.users = users;
  state.tickets = new Map(tickets.map((t) => [t.id, t]));
  $('#filter-assignee').replaceChildren(h('option', { value: '' }, '全部负责人'),
    ...users.map((u) => h('option', { value: u.id }, u.name)));
  renderBoard();
  loadStats();
  subscribe();
}
$('#search').addEventListener('input', renderBoard);
$('#filter-assignee').addEventListener('change', renderBoard);
boot();
