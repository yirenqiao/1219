'use strict';
/* TeamDesk 前端：原生 JS 单页应用。所有用户内容都通过 textContent 写入，不拼接 HTML。 */
const STATUSES = ['todo', 'in_progress', 'review', 'done'];
const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const LOCALES = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };
const t = I18N.t;
const state = {
  token: sessionStorage.getItem('token'), user: null, users: [], tickets: new Map(),
  stream: null, loaded: false, open: null, config: { allow_signup: true }, loadSeq: 0, pending: null,
};
const $ = (sel) => document.querySelector(sel);

/** 创建元素的小工具：h('div', {class:'x', onclick}, child1, 'text') */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'role' || k.startsWith('aria-')) el.setAttribute(k, v);
    else el[k] = v;
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}

const pad = (n) => String(n).padStart(2, '0');
/** 浏览器本地时区的今天（YYYY-MM-DD）。不能用 toISOString：那是 UTC 日期，在东八/东九区的凌晨会差一天。 */
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** 服务端时间戳是 UTC 的 'YYYY-MM-DD HH:MM:SS'，转成本地时区并按界面语言格式化。 */
function fmtTime(s) {
  const d = new Date(String(s).replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return String(s);
  return d.toLocaleString(LOCALES[I18N.lang], { dateStyle: 'medium', timeStyle: 'short' });
}
const isOverdue = (tk) => !!tk.due_date && tk.status !== 'done' && tk.due_date < today();

function setOffline(off) {
  $('#offline').classList.toggle('hidden', !off);
}

/** 把接口错误转成界面语言的提示；状态流转错误用本地化的状态名，而不是原始 id。 */
function errorMessage(data) {
  if (data && data.code === 'bad_transition' && data.from && data.to) {
    return t('error.bad_transition', { from: t('status.' + data.from), to: t('status.' + data.to) });
  }
  return (data && data.error) || t('error.request');
}

async function rawFetch(method, path, body) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}),
        'Accept-Language': I18N.lang, // 让后端按所选语言返回错误信息
        ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    setOffline(true);
    throw Object.assign(new Error(t('error.network')), { network: true });
  }
  setOffline(false);
  return res;
}

async function api(method, path, body) {
  const res = await rawFetch(method, path, body);
  let data = null;
  if (res.status !== 204) {
    try { data = await res.json(); } catch { data = null; } // 反向代理的 502 页面等非 JSON 响应
  }
  if (res.ok) return data;
  const err = Object.assign(new Error(errorMessage(data)), { status: res.status, data: data || {} });
  if (res.status === 401 && state.user) {
    // 会话过期（令牌到期、已改密、账号被停用）：回到登录页并说明原因
    err.sessionExpired = true;
    logout(t('login.expired'));
  }
  throw err;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 4000);
}
/** 统一的错误提示；会话过期已经在登录页给出说明，不再重复弹出。 */
function report(err) {
  if (!err.sessionExpired) toast(err.message);
}
/** 请求进行期间禁用按钮，防止重复提交。 */
async function busy(button, fn) {
  if (button.disabled) return;
  button.disabled = true;
  try { await fn(); } catch (err) { report(err); } finally { button.disabled = false; }
}

// ---------- 登录 ----------
let registerMode = false;
function renderLoginMode() {
  const open = state.config.allow_signup;
  if (!open) registerMode = false;
  document.querySelector('.register-only').classList.toggle('hidden', !registerMode);
  const form = $('#login-form');
  form.elements.name.required = registerMode;
  form.elements.password.minLength = registerMode ? 8 : 1;
  form.elements.password.autocomplete = registerMode ? 'new-password' : 'current-password';
  $('#login-submit').textContent = t(registerMode ? 'login.register' : 'login.submit');
  $('#toggle-mode').textContent = t(registerMode ? 'login.to_login' : 'login.to_register');
  $('#toggle-mode').classList.toggle('hidden', !open);
  $('#signup-closed').classList.toggle('hidden', open);
}
async function loadConfig() {
  try { state.config = await api('GET', '/config'); } catch { /* 取不到配置时保持默认，离线横幅已提示 */ }
  renderLoginMode();
}
$('#toggle-mode').addEventListener('click', () => {
  registerMode = !registerMode;
  $('#login-error').textContent = '';
  renderLoginMode();
});
$('#login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const payload = registerMode ? f : { email: f.email, password: f.password };
  $('#login-error').textContent = '';
  busy($('#login-submit'), async () => {
    try {
      const data = await api('POST', registerMode ? '/auth/register' : '/auth/login', payload);
      state.token = data.token;
      sessionStorage.setItem('token', data.token);
      e.target.reset();
      await boot();
    } catch (err) {
      $('#login-error').textContent = err.message;
      if (err.data && err.data.code === 'signup_closed') loadConfig();
    }
  });
});
function showLogin(message = '') {
  registerMode = false; // 注册后退出再回到登录页时应是“登录”而不是停留在“注册”表单
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-error').textContent = message;
  loadConfig();
}
function logout(message = '') {
  sessionStorage.removeItem('token');
  state.token = state.user = null;
  state.loaded = false;
  state.tickets = new Map();
  state.users = [];
  if (state.stream) state.stream.abort();
  if (dialog.open) dialog.close();
  showLogin(typeof message === 'string' ? message : '');
}
$('#btn-logout').addEventListener('click', () => logout());

// ---------- 看板 ----------
function visible(tk) {
  const q = $('#search').value.trim().toLowerCase();
  const a = $('#filter-assignee').value;
  const p = $('#filter-priority').value;
  return (!q || tk.title.toLowerCase().includes(q) || tk.description.toLowerCase().includes(q)) &&
         (!a || (a === 'none' ? tk.assignee_id == null : String(tk.assignee_id) === a)) &&
         (!p || tk.priority === p) &&
         (!$('#filter-mine').checked || tk.assignee_id === state.user.id);
}
const filtersActive = () => !!($('#search').value.trim() || $('#filter-assignee').value ||
  $('#filter-priority').value || $('#filter-mine').checked);
function clearFilters() {
  $('#search').value = '';
  $('#filter-assignee').value = '';
  $('#filter-priority').value = '';
  $('#filter-mine').checked = false;
  renderBoard();
}
const sortTickets = (a, b) =>
  PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || b.id - a.id;

function cardNode(tk) {
  const overdue = isOverdue(tk);
  return h('div', {
    class: `card p-${tk.priority}${overdue ? ' overdue' : ''}`, draggable: true, tabIndex: 0, role: 'button',
    onclick: () => openTicket(tk.id),
    onkeydown: (e) => {
      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openTicket(tk.id); }
    },
    ondragstart: (e) => { e.dataTransfer.setData('text/plain', tk.id); e.target.classList.add('dragging'); },
    ondragend: (e) => e.target.classList.remove('dragging'),
  },
  h('div', { class: 'title' }, `#${tk.id} ${tk.title}`),
  tk.due_date ? h('div', { class: 'due' }, t(overdue ? 'ticket.overdue' : 'ticket.due', { date: tk.due_date })) : null,
  h('div', { class: 'meta' },
    h('span', {}, t('priority.' + tk.priority) + (tk.comment_count ? ` · 💬${tk.comment_count}` : '')),
    h('span', {}, tk.assignee_name || t('ticket.unassigned'))));
}

function renderBoard() {
  const board = $('#board');
  const note = $('#board-note');
  if (!state.loaded) {
    note.classList.add('hidden');
    board.replaceChildren(h('p', { class: 'placeholder' }, t('state.loading')));
    return;
  }
  const shown = [...state.tickets.values()].filter(visible).sort(sortTickets);
  if (shown.length === 0) {
    const filtered = state.tickets.size > 0 && filtersActive();
    note.replaceChildren(t(filtered ? 'board.no_match' : 'board.no_tickets'),
      filtered ? h('button', { class: 'link', onclick: clearFilters }, t('board.clear_filters')) : null);
  }
  note.classList.toggle('hidden', shown.length > 0);
  board.replaceChildren(...STATUSES.map((status) => {
    const items = shown.filter((tk) => tk.status === status);
    const col = h('div', { class: 'column' },
      h('h2', {}, t('status.' + status), h('span', {}, String(items.length))),
      ...(items.length ? items.map(cardNode) : [h('p', { class: 'empty' }, t('board.empty'))]));
    col.dataset.status = status;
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
    putTicket(ticket);
  } catch (err) {
    if (err.data && err.data.ticket) putTicket(err.data.ticket); // 409：采用服务端最新版本
    report(err);
  }
  refresh();
}

/** 只接受不比本地旧的版本：接口响应与 SSE 事件到达的先后顺序不固定。 */
function putTicket(ticket) {
  const cur = state.tickets.get(ticket.id);
  if (!cur || ticket.version >= cur.version) state.tickets.set(ticket.id, ticket);
}
function refresh() {
  if (!state.user) return;
  renderBoard();
  loadStats();
}

async function loadStats() {
  let s;
  try { s = await api('GET', '/stats'); } catch { return; } // 统计失败不打断看板，离线横幅会提示
  const total = Object.values(s.by_status).reduce((a, b) => a + b, 0);
  const meter = h('div', { class: 'meter' }, ...STATUSES.map((k) => {
    const seg = h('i', { class: 'bg-' + k, title: t('status.' + k) });
    seg.style.width = (total ? (s.by_status[k] || 0) * 100 / total : 0) + '%';
    return seg;
  }));
  const stat = (label, value, extra, cls = '') => h('div', { class: 'stat ' + cls }, label, h('b', {}, String(value)), extra);
  const busiest = s.workload[0];
  const overdue = [...state.tickets.values()].filter(isOverdue).length;
  $('#stats').replaceChildren(
    stat(t('stats.total'), total, meter),
    stat(t('stats.open'), total - (s.by_status.done || 0)),
    stat(t('stats.hot'), (s.by_priority.urgent || 0) + (s.by_priority.high || 0)),
    stat(t('stats.overdue'), overdue, null, overdue ? 'warn' : ''),
    stat(t('stats.avg'), s.avg_resolution_hours == null ? '—' : s.avg_resolution_hours + ' h'),
    stat(t('stats.busiest'), busiest && busiest.open_tickets ? `${busiest.name} (${busiest.open_tickets})` : '—'));
}

// ---------- 对话框 ----------
const dialog = $('#dialog');
function showDialog(...nodes) {
  $('#dialog-body').replaceChildren(
    h('button', { class: 'dialog-close', type: 'button', 'aria-label': t('action.close'), title: t('action.close'),
      onclick: () => dialog.close() }, '×'),
    ...nodes.filter((n) => n != null && n !== false));
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
dialog.addEventListener('close', () => { state.open = null; });

function select(name, options, value, extra = {}) {
  return h('select', { name, ...extra }, ...options.map(([v, label]) =>
    h('option', { value: v, selected: String(v) === String(value ?? '') }, label)));
}
const userName = (id) => {
  const u = state.users.find((x) => x.id === id);
  return u ? u.name : t('history.unknown_user');
};
/** 负责人下拉只列出在职用户；当前负责人即使已停用也保留，避免保存时被悄悄改掉。 */
function assigneeOptions(currentId) {
  return [['', t('ticket.unassigned')], ...state.users
    .filter((u) => u.active || u.id === currentId)
    .map((u) => [u.id, u.active ? u.name : t('ticket.deactivated_suffix', { name: u.name })])];
}

// ---------- 工单详情 / 新建 ----------
function ticketForm(tk, transitions, onSubmit) {
  const submit = h('button', { type: 'submit' }, t('action.save'));
  const form = h('form', { class: 'ticket-form', onsubmit: (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const data = { title: f.title, description: f.description, priority: f.priority,
      assignee_id: f.assignee_id ? Number(f.assignee_id) : null, due_date: f.due_date || null };
    if (tk.id && f.status && f.status !== tk.status) data.status = f.status;
    busy(submit, () => onSubmit(data));
  } },
  h('label', {}, t('ticket.title'), h('input', { name: 'title', required: true, maxLength: 140, value: tk.title || '' })),
  h('label', {}, t('ticket.description'), h('textarea', { name: 'description', maxLength: 5000, value: tk.description || '' })),
  h('div', { class: 'row' },
    // 状态下拉只提供当前状态和允许流转到的状态：键盘与触屏用户无需拖拽也能推进工单
    tk.id ? h('label', {}, t('ticket.status'),
      select('status', [tk.status, ...transitions].map((s) => [s, t('status.' + s)]), tk.status,
        { disabled: transitions.length === 0, title: transitions.length === 0 ? t('ticket.reopen_hint') : '' })) : null,
    h('label', {}, t('ticket.priority'), select('priority', PRIORITIES.map((p) => [p, t('priority.' + p)]), tk.priority || 'medium'))),
  h('div', { class: 'row' },
    h('label', {}, t('ticket.assignee'), select('assignee_id', assigneeOptions(tk.assignee_id), tk.assignee_id)),
    h('label', {}, t('ticket.due_date'), h('input', { name: 'due_date', type: 'date', min: '1970-01-01', max: '9999-12-31', value: tk.due_date || '' }))),
  h('div', { class: 'actions' },
    tk.id ? h('button', { type: 'button', class: 'danger', onclick: () => deleteTicket(tk.id) }, t('action.delete')) : null,
    h('button', { type: 'button', onclick: () => dialog.close() }, t('action.cancel')),
    submit));
  return form;
}

$('#btn-new').addEventListener('click', () => {
  showDialog(h('h3', {}, t('header.new')), ticketForm({}, [], async (data) => {
    const { ticket } = await api('POST', '/tickets', data);
    putTicket(ticket);
    dialog.close();
    refresh();
  }));
});

function historyText(entry) {
  if (entry.action === 'ticket.create') return [t('history.created')];
  if (entry.action === 'comment.delete') return [t('history.comment_deleted')];
  if (entry.action !== 'ticket.update') return [entry.action];
  const show = (field, v) => {
    if (v === null || v === undefined || v === '') return t('history.none');
    if (field === 'status' || field === 'priority') return t(`${field}.${v}`);
    if (field === 'assignee_id') return userName(v);
    const s = String(v);
    return s.length > 60 ? s.slice(0, 60) + '…' : s;
  };
  return Object.entries(entry.detail || {}).map(([field, change]) => {
    if (field === 'description') return t('history.changed_description');
    const name = t('ticket.' + (field === 'assignee_id' ? 'assignee' : field));
    return t('history.changed', { field: name, from: show(field, change && change.from), to: show(field, change && change.to) });
  });
}

async function openTicket(id, notice) {
  let detail;
  try {
    detail = await api('GET', `/tickets/${id}`);
  } catch (err) {
    if (err.status === 404) { state.tickets.delete(id); if (dialog.open) dialog.close(); refresh(); }
    return report(err);
  }
  const { ticket, comments, history, transitions } = detail;
  putTicket(ticket);
  const emptyNote = h('p', { class: 'muted empty-comments' }, t('comment.empty'));
  const list = h('div', { class: 'comments' });
  const syncEmpty = () => emptyNote.classList.toggle('hidden', list.children.length > 0);
  const addComment = (c) => {
    if (list.querySelector(`[data-comment-id="${Number(c.id)}"]`)) return; // 自己发表的评论还会经 SSE 再到一次
    list.append(commentNode(id, c, removeComment));
    syncEmpty();
  };
  const removeComment = (cid) => {
    const node = list.querySelector(`[data-comment-id="${Number(cid)}"]`);
    if (node) node.remove();
    syncEmpty();
  };
  comments.forEach(addComment);
  syncEmpty();
  const input = h('textarea', { placeholder: t('comment.placeholder'), maxLength: 2000, 'aria-label': t('comment.placeholder') });
  const post = h('button', { class: 'primary', type: 'button', onclick: () => busy(post, async () => {
    if (!input.value.trim()) return;
    const { comment } = await api('POST', `/tickets/${id}/comments`, { body: input.value });
    addComment(comment);
    input.value = '';
  }) }, t('comment.submit'));
  const historyList = history.length
    ? h('ul', { class: 'history' }, ...history.map((e) => h('li', {},
      h('small', {}, `${fmtTime(e.created_at)} · ${e.actor_name || t('history.unknown_user')}`),
      ...historyText(e).map((line) => h('div', {}, line)))))
    : h('p', { class: 'muted' }, t('history.empty'));
  showDialog(
    h('h3', {}, `#${ticket.id} · ${t('status.' + ticket.status)}`),
    h('small', { class: 'muted' }, t('ticket.created_by', { name: ticket.reporter_name, time: fmtTime(ticket.created_at) })),
    notice ? h('p', { class: 'notice' }, notice) : null,
    ticketForm(ticket, transitions, async (data) => {
      try {
        const res = await api('PATCH', `/tickets/${id}`, { ...data, version: ticket.version });
        putTicket(res.ticket);
        dialog.close();
        refresh();
      } catch (err) {
        if (err.status === 409 && err.data.ticket) {
          // 版本冲突：载入最新内容并提示，由用户决定是否重新修改
          putTicket(err.data.ticket);
          refresh();
          return openTicket(id, t('ticket.changed_elsewhere'));
        }
        throw err;
      }
    }),
    h('h3', {}, t('comment.heading')), emptyNote, list, input,
    h('div', { class: 'actions' }, post),
    h('details', { class: 'history-box' }, h('summary', {}, `${t('history.heading')} (${history.length})`), historyList));
  state.open = { id, addComment, removeComment };
}

function commentNode(ticketId, c, onRemoved) {
  const canDelete = state.user && (state.user.role === 'admin' || c.author_id === state.user.id);
  const del = canDelete ? h('button', { class: 'link danger comment-delete', type: 'button', onclick: () => busy(del, async () => {
    if (!confirm(t('comment.confirm_delete'))) return;
    try {
      await api('DELETE', `/tickets/${ticketId}/comments/${c.id}`);
    } catch (err) {
      if (err.status !== 404) throw err; // 已被别人删掉：按成功处理
    }
    onRemoved(c.id);
  }) }, t('comment.delete')) : null;
  const node = h('div', { class: 'comment' },
    h('div', { class: 'comment-head' }, h('small', {}, `${c.author_name} · ${fmtTime(c.created_at)}`), del),
    h('div', { class: 'comment-body' }, c.body));
  node.dataset.commentId = c.id;
  return node;
}

async function deleteTicket(id) {
  if (!confirm(t('ticket.confirm_delete'))) return;
  try {
    await api('DELETE', `/tickets/${id}`);
    state.tickets.delete(id);
    dialog.close();
    refresh();
  } catch (err) { report(err); }
}

// ---------- 导出 ----------
$('#btn-export').addEventListener('click', () => busy($('#btn-export'), async () => {
  // 把看板当前的筛选条件原样交给服务端，导出的就是眼前看到的这些工单
  const params = new URLSearchParams();
  if ($('#search').value.trim()) params.set('q', $('#search').value.trim());
  if ($('#filter-assignee').value) params.set('assignee', $('#filter-assignee').value);
  if ($('#filter-priority').value) params.set('priority', $('#filter-priority').value);
  if ($('#filter-mine').checked) params.set('mine', '1');
  const res = await rawFetch('GET', '/tickets/export.csv?' + params);
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 错误响应 */ }
    if (res.status === 401) { logout(t('login.expired')); return; }
    throw new Error(errorMessage(data));
  }
  const total = Number(res.headers.get('X-Total-Count'));
  const count = Number(res.headers.get('X-Exported-Count'));
  if (total > count && !confirm(t('header.export_partial', { total, count }))) {
    await res.body?.cancel();
    return;
  }
  const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'teamdesk-tickets.csv';
  const url = URL.createObjectURL(await res.blob());
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}));

// ---------- 账号设置 ----------
$('#btn-account').addEventListener('click', () => {
  const saveName = h('button', { type: 'submit' }, t('account.save_name'));
  const nameForm = h('form', { class: 'ticket-form', id: 'name-form', onsubmit: (e) => {
    e.preventDefault();
    busy(saveName, async () => {
      const { user } = await api('PATCH', '/me', { name: nameForm.elements.name.value });
      state.user = user;
      await loadData();
      toast(t('account.name_saved'));
    });
  } },
  h('label', {}, t('account.name'), h('input', { name: 'name', required: true, maxLength: 60, value: state.user.name, autocomplete: 'name' })),
  h('div', { class: 'actions' }, saveName));

  const savePw = h('button', { type: 'submit' }, t('account.change_password'));
  const pwError = h('p', { class: 'error', role: 'alert' });
  const pwForm = h('form', { class: 'ticket-form', id: 'password-form', onsubmit: (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(pwForm));
    pwError.textContent = '';
    if (f.new_password !== f.confirm_password) { pwError.textContent = t('error.password_mismatch'); return; }
    busy(savePw, async () => {
      try {
        const data = await api('POST', '/auth/password', { current_password: f.current_password, new_password: f.new_password });
        // 旧令牌已全部失效：换上新令牌并重建事件流
        state.token = data.token;
        sessionStorage.setItem('token', data.token);
        restartStream();
        pwForm.reset();
        toast(t('account.password_changed'));
      } catch (err) {
        if (err.sessionExpired) throw err;
        pwError.textContent = err.message;
      }
    });
  } },
  // 隐藏的用户名字段：帮助密码管理器把新密码关联到正确的账号
  h('input', { type: 'email', name: 'username', autocomplete: 'username', value: state.user.email, class: 'hidden', tabIndex: -1 }),
  h('label', {}, t('account.current_password'), h('input', { name: 'current_password', type: 'password', required: true, maxLength: 128, autocomplete: 'current-password' })),
  h('label', {}, t('account.new_password'), h('input', { name: 'new_password', type: 'password', required: true, minLength: 8, maxLength: 128, autocomplete: 'new-password' })),
  h('label', {}, t('account.confirm_password'), h('input', { name: 'confirm_password', type: 'password', required: true, minLength: 8, maxLength: 128, autocomplete: 'new-password' })),
  pwError,
  h('div', { class: 'actions' }, savePw));

  showDialog(
    h('h3', {}, t('header.account')),
    h('small', { class: 'muted' }, `${state.user.email} · ${t('role.' + state.user.role)}`),
    h('h4', {}, t('account.profile')), nameForm,
    h('h4', {}, t('account.password')), pwForm);
});

// ---------- 用户管理（管理员） ----------
async function openUsers(result) {
  try {
    state.users = (await api('GET', '/users')).users;
  } catch (err) { return report(err); }
  renderUserBits();
  const act = (button, fn) => busy(button, async () => { openUsers(await fn()); });
  const rows = state.users.map((u) => {
    const self = u.id === state.user.id;
    const role = select('role', [['admin', t('role.admin')], ['member', t('role.member')]], u.role, { 'aria-label': t('users.role') });
    role.addEventListener('change', () => act(role, async () => {
      try {
        await api('PATCH', `/users/${u.id}/role`, { role: role.value });
        toast(t('users.role_changed'));
      } catch (err) { report(err); }
    }));
    const toggle = h('button', { type: 'button', class: u.active ? 'danger' : '', disabled: self, onclick: () => act(toggle, async () => {
      if (u.active && !confirm(t('users.confirm_deactivate', { name: u.name }))) return;
      await api('PATCH', `/users/${u.id}/active`, { active: !u.active });
    }) }, t(u.active ? 'users.deactivate' : 'users.reactivate'));
    const reset = h('button', { type: 'button', disabled: self, onclick: () => act(reset, async () => {
      if (!confirm(t('users.confirm_reset', { name: u.name }))) return;
      const data = await api('POST', `/users/${u.id}/reset-password`, {});
      return { name: u.name, password: data.temp_password };
    }) }, t('users.reset_password'));
    const row = h('tr', { class: u.active ? '' : 'inactive' },
      h('td', {}, u.name + (self ? ' ' + t('users.you') : '')),
      h('td', {}, u.email),
      h('td', {}, role),
      h('td', {}, t(u.active ? 'users.active' : 'users.inactive')),
      h('td', { class: 'cell-actions' }, toggle, reset));
    row.dataset.userId = u.id;
    return row;
  });

  const create = h('button', { type: 'submit' }, t('users.create'));
  const form = h('form', { class: 'ticket-form', id: 'user-form', onsubmit: (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    act(create, async () => {
      const data = await api('POST', '/users', { email: f.email, name: f.name, role: f.role });
      return { name: data.user.name, password: data.temp_password };
    });
  } },
  h('div', { class: 'row' },
    h('label', {}, t('users.email'), h('input', { name: 'email', type: 'email', required: true, maxLength: 120, autocomplete: 'off' })),
    h('label', {}, t('users.name'), h('input', { name: 'name', required: true, maxLength: 60, autocomplete: 'off' })),
    h('label', {}, t('users.role'), select('role', [['member', t('role.member')], ['admin', t('role.admin')]], 'member'))),
  h('div', { class: 'actions' }, create));

  let secret = null;
  if (result && result.password) {
    const copy = h('button', { type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(result.password); copy.textContent = t('action.copied'); } catch { /* 剪贴板不可用时手动选择复制 */ }
    } }, t('action.copy'));
    secret = h('div', { class: 'notice temp-password' }, t('users.temp_password', { name: result.name }),
      h('div', { class: 'secret' }, h('code', {}, result.password), copy));
  }
  showDialog(
    h('h3', {}, t('header.users')), secret,
    h('div', { class: 'table-wrap' }, h('table', { class: 'users-table' },
      h('thead', {}, h('tr', {}, ...['name', 'email', 'role', 'status', 'actions'].map((k) => h('th', {}, t('users.' + k))))),
      h('tbody', {}, ...rows))),
    h('h4', {}, t('users.add')), form);
}
$('#btn-users').addEventListener('click', () => openUsers());

// ---------- 审计日志（管理员） ----------
$('#btn-audit').addEventListener('click', async () => {
  const PAGE = 100;
  const body = h('tbody', {});
  let loaded = 0;
  const more = h('button', { type: 'button', onclick: () => busy(more, load) }, t('audit.more'));
  async function load() {
    const { entries, total } = await api('GET', `/audit?limit=${PAGE}&offset=${loaded}`);
    loaded += entries.length;
    body.append(...entries.map((e) => {
      const detail = JSON.stringify(e.detail);
      return h('tr', {}, ...[fmtTime(e.created_at), e.actor_name || '—', e.action,
        `${e.entity}#${e.entity_id ?? ''}`, detail.length > 300 ? detail.slice(0, 300) + '…' : detail]
        .map((cell) => h('td', {}, cell)));
    }));
    if (loaded === 0) body.append(h('tr', {}, h('td', { colSpan: 5, class: 'muted' }, t('audit.empty'))));
    more.classList.toggle('hidden', entries.length === 0 || loaded >= total);
  }
  try { await load(); } catch (err) { return report(err); }
  showDialog(h('h3', {}, t('header.audit')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'audit-table' },
      h('thead', {}, h('tr', {}, ...['time', 'actor', 'action', 'entity', 'detail'].map((k) => h('th', {}, t('audit.' + k))))),
      body)),
    h('div', { class: 'actions' }, more));
});

// ---------- 实时同步：用 fetch 流读取 SSE，以便携带 Authorization 头 ----------
async function subscribe() {
  if (!state.token) return;
  const ctrl = new AbortController();
  state.stream = ctrl;
  let retryMs = 3000;
  try {
    const res = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + state.token }, signal: ctrl.signal });
    if (res.status === 401) {
      if (!ctrl.signal.aborted && state.user) logout(t('login.expired'));
      return;
    }
    if (res.status === 429) { toast(t('error.too_many_streams')); retryMs = 30000; }
    if (res.ok) {
      setOffline(false);
      $('#live').classList.add('on');
      // 每次（重新）连上都拉一次全量数据：断线期间错过的事件不会补发
      loadData();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
          // 只按 \n 分行：正则的 . 和 $ 会把 U+2028/U+2029 当成换行，标题里带这类字符时 JSON 会被截断
          const lines = frame.split('\n');
          const field = (name) => { const l = lines.find((x) => x.startsWith(name + ': ')); return l && l.slice(name.length + 2); };
          const type = field('event');
          const data = field('data');
          if (type && data) {
            try { onEvent(type, JSON.parse(data)); } catch (err) { console.error(err); }
          }
        }
      }
    }
  } catch { /* 断线后重连 */ }
  $('#live').classList.remove('on');
  if (!ctrl.signal.aborted && state.stream === ctrl) setTimeout(() => { if (state.stream === ctrl) subscribe(); }, retryMs);
}
function restartStream() {
  if (state.stream) state.stream.abort();
  subscribe();
}

function onEvent(type, data) {
  if (!state.user) return;
  // 全量加载进行中收到的事件先记下来，加载完成后重放，避免被稍旧的列表结果覆盖
  if (state.pending) state.pending.push([type, data]);
  if (type === 'ticket.created' || type === 'ticket.updated') putTicket(data);
  else if (type === 'ticket.deleted') {
    state.tickets.delete(data.id);
    if (state.open && state.open.id === data.id) { dialog.close(); toast(t('ticket.removed')); }
  } else if (type === 'comment.created' || type === 'comment.deleted') {
    const tk = state.tickets.get(data.ticket_id);
    if (tk) tk.comment_count = data.comment_count;
    if (state.open && state.open.id === data.ticket_id) {
      if (type === 'comment.created') state.open.addComment(data.comment);
      else state.open.removeComment(data.comment_id);
    }
  } else if (type === 'users.changed') {
    loadData(); // 用户改名、角色或状态变化：刷新用户列表与工单上的姓名
    return;
  }
  refresh();
}

// ---------- 启动与数据加载 ----------
/** 拉取用户与全部工单（分页直到取完），并发调用时只采用最后一次的结果。 */
async function loadData() {
  const seq = ++state.loadSeq;
  state.pending = [];
  try {
    const { users } = await api('GET', '/users');
    const tickets = [];
    let before = 0;
    do {
      const page = await api('GET', `/tickets?limit=500&before=${before}`);
      if (seq !== state.loadSeq || !state.user) return;
      tickets.push(...page.tickets);
      before = page.nextBefore;
    } while (before);
    if (seq !== state.loadSeq || !state.user) return;
    state.users = users;
    state.tickets = new Map(tickets.map((tk) => [tk.id, tk]));
    state.loaded = true;
    const me = users.find((u) => u.id === state.user.id);
    if (me) state.user = me; // 自己的角色或名称被管理员修改后立即反映到界面
    const replay = state.pending.filter(([type]) => type !== 'users.changed');
    state.pending = null;
    renderUserBits();
    replay.forEach(([type, data]) => onEvent(type, data));
    refresh();
  } catch (err) {
    if (seq === state.loadSeq) state.pending = null;
    if (seq === state.loadSeq && state.user && !err.sessionExpired && !state.loaded) {
      setTimeout(() => { if (state.user && !state.loaded) loadData(); }, 3000);
    }
  }
}

let bootTimer;
async function boot() {
  clearTimeout(bootTimer);
  if (!state.token) return showLogin();
  try {
    state.user = (await api('GET', '/me')).user;
  } catch (err) {
    if (err.status === 401) return logout(t('login.expired'));
    // 服务器暂时不可达：保留令牌，稍后自动重试，而不是把用户踢回登录页
    setOffline(true);
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderBoard();
    bootTimer = setTimeout(boot, 3000);
    return;
  }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderUserBits();
  renderBoard();
  await loadData();
  restartStream();
}

/** 与语言相关、又依赖当前用户数据的界面片段。 */
function renderUserBits() {
  if (!state.user) return;
  $('#btn-account').textContent = `${state.user.name} (${t('role.' + state.user.role)})`;
  const admin = state.user.role === 'admin';
  $('#btn-audit').classList.toggle('hidden', !admin);
  $('#btn-users').classList.toggle('hidden', !admin);
  const assignee = $('#filter-assignee');
  const selected = assignee.value;
  assignee.replaceChildren(h('option', { value: '' }, t('header.all_assignees')),
    h('option', { value: 'none' }, t('ticket.unassigned')),
    ...state.users.map((u) => h('option', { value: u.id }, u.active ? u.name : t('ticket.deactivated_suffix', { name: u.name }))));
  assignee.value = selected;
  if (assignee.selectedIndex < 0) assignee.value = '';
  const priority = $('#filter-priority');
  const p = priority.value;
  priority.replaceChildren(h('option', { value: '' }, t('header.all_priorities')),
    ...PRIORITIES.map((k) => h('option', { value: k }, t('priority.' + k))));
  priority.value = p;
}

// ---------- 语言切换 ----------
document.querySelectorAll('.lang-select').forEach((sel) => {
  sel.replaceChildren(...I18N.LANGS.map((l) => h('option', { value: l }, I18N.NAMES[l])));
  sel.addEventListener('change', () => {
    I18N.setLang(sel.value);
    if (dialog.open) dialog.close();
    renderLoginMode();
    $('#login-error').textContent = '';
    if (state.user) { renderUserBits(); refresh(); }
  });
});
I18N.applyStatic();
renderLoginMode();

$('#search').addEventListener('input', renderBoard);
$('#filter-assignee').addEventListener('change', renderBoard);
$('#filter-priority').addEventListener('change', renderBoard);
$('#filter-mine').addEventListener('change', renderBoard);
// 页面跨过午夜后“已逾期”的判断会变化，每分钟按需重绘一次
let lastDay = today();
setInterval(() => { if (today() !== lastDay) { lastDay = today(); refresh(); } }, 60000);
boot();
