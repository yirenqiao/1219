'use strict';
/* 界面三语文案：[中文, 日本語, English]。所选语言保存在 localStorage，并随请求的 Accept-Language 发给后端。 */
const I18N = (() => {
  const LANGS = ['zh', 'ja', 'en'];
  const NAMES = { zh: '中文', ja: '日本語', en: 'English' };
  const M = {
    'app.title': ['TeamDesk 工单看板', 'TeamDesk チケットボード', 'TeamDesk Ticket Board'],
    'app.tagline': ['企业内部工单与看板协作系统', '社内向けチケット・カンバン管理システム', 'Internal ticketing and kanban collaboration'],
    'lang.label': ['语言', '言語', 'Language'],
    'login.email': ['邮箱', 'メールアドレス', 'Email'],
    'login.name': ['姓名', '氏名', 'Name'],
    'login.password': ['密码', 'パスワード', 'Password'],
    'login.submit': ['登录', 'ログイン', 'Sign in'],
    'login.register': ['注册', '登録', 'Sign up'],
    'login.to_register': ['没有账号？注册', 'アカウントをお持ちでない方は登録', 'No account? Sign up'],
    'login.to_login': ['已有账号？登录', 'アカウントをお持ちの方はログイン', 'Have an account? Sign in'],
    'header.search': ['搜索工单…', 'チケットを検索…', 'Search tickets…'],
    'header.all_assignees': ['全部负责人', 'すべての担当者', 'All assignees'],
    'header.live': ['实时连接状态', 'リアルタイム接続の状態', 'Live connection status'],
    'header.audit': ['审计日志', '監査ログ', 'Audit log'],
    'header.new': ['新建工单', 'チケット作成', 'New ticket'],
    'header.logout': ['退出', 'ログアウト', 'Sign out'],
    'role.admin': ['管理员', '管理者', 'Admin'],
    'role.member': ['成员', 'メンバー', 'Member'],
    'status.todo': ['待处理', '未着手', 'To do'],
    'status.in_progress': ['进行中', '進行中', 'In progress'],
    'status.review': ['评审中', 'レビュー中', 'In review'],
    'status.done': ['已完成', '完了', 'Done'],
    'priority.urgent': ['紧急', '緊急', 'Urgent'],
    'priority.high': ['高', '高', 'High'],
    'priority.medium': ['中', '中', 'Medium'],
    'priority.low': ['低', '低', 'Low'],
    'ticket.unassigned': ['未指派', '未割り当て', 'Unassigned'],
    'ticket.title': ['标题', 'タイトル', 'Title'],
    'ticket.description': ['描述', '説明', 'Description'],
    'ticket.priority': ['优先级', '優先度', 'Priority'],
    'ticket.assignee': ['负责人', '担当者', 'Assignee'],
    'ticket.created_by': ['{name} 创建于 {time} UTC', '{name} が {time} UTC に作成', 'Created by {name} at {time} UTC'],
    'ticket.confirm_delete': ['确定删除该工单？', 'このチケットを削除しますか？', 'Delete this ticket?'],
    'action.delete': ['删除', '削除', 'Delete'],
    'action.cancel': ['取消', 'キャンセル', 'Cancel'],
    'action.save': ['保存', '保存', 'Save'],
    'comment.heading': ['评论', 'コメント', 'Comments'],
    'comment.placeholder': ['写下评论…', 'コメントを入力…', 'Write a comment…'],
    'comment.submit': ['发表评论', 'コメントを投稿', 'Post comment'],
    'stats.total': ['工单总数', 'チケット総数', 'Total tickets'],
    'stats.open': ['未完成', '未完了', 'Open'],
    'stats.hot': ['紧急 / 高优先级', '緊急 / 高優先度', 'Urgent / high priority'],
    'stats.avg': ['平均解决时长', '平均解決時間', 'Avg. resolution time'],
    'stats.busiest': ['当前负载最高', '最も負荷の高い担当者', 'Busiest assignee'],
    'audit.time': ['时间', '日時', 'Time'],
    'audit.actor': ['操作人', '操作者', 'Actor'],
    'audit.action': ['动作', '操作', 'Action'],
    'audit.entity': ['对象', '対象', 'Entity'],
    'audit.detail': ['详情', '詳細', 'Detail'],
    'error.request': ['请求失败', 'リクエストに失敗しました', 'Request failed'],
  };

  function initial() {
    const saved = localStorage.getItem('lang');
    if (LANGS.includes(saved)) return saved;
    const nav = (navigator.language || '').slice(0, 2).toLowerCase();
    return LANGS.includes(nav) ? nav : 'en';
  }
  let lang = initial();

  function t(key, params = {}) {
    const entry = M[key];
    const text = entry ? entry[LANGS.indexOf(lang)] : key;
    return text.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
  }

  /** 把带 data-i18n* 属性的静态元素替换为当前语言。 */
  function applyStatic() {
    document.documentElement.lang = lang;
    document.title = t('app.title');
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
    document.querySelectorAll('.lang-select').forEach((el) => { el.value = lang; });
  }

  function setLang(next) {
    if (!LANGS.includes(next)) return;
    lang = next;
    localStorage.setItem('lang', next);
    applyStatic();
  }

  return { LANGS, NAMES, t, applyStatic, setLang, get lang() { return lang; }, keys: Object.keys(M), table: M };
})();
