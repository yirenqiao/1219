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
    'header.all_priorities': ['全部优先级', 'すべての優先度', 'All priorities'],
    'header.mine': ['只看我负责的', '自分の担当のみ', 'Assigned to me'],
    'header.export_partial': ['共匹配 {total} 条，只能导出前 {count} 条。继续下载吗？', '全 {total} 件のうち先頭 {count} 件のみ出力します。続けますか？', 'Only the first {count} of {total} matching tickets will be exported. Continue?'],
    'header.export': ['导出 CSV', 'CSV エクスポート', 'Export CSV'],
    'header.users': ['用户管理', 'ユーザー管理', 'Users'],
    'header.account': ['账号设置', 'アカウント設定', 'Account settings'],
    'header.filter_assignee': ['按负责人筛选', '担当者で絞り込み', 'Filter by assignee'],
    'header.filter_priority': ['按优先级筛选', '優先度で絞り込み', 'Filter by priority'],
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
    'ticket.created_by': ['{name} 创建于 {time}', '{name} が {time} に作成', 'Created by {name} on {time}'],
    'ticket.status': ['状态', 'ステータス', 'Status'],
    'ticket.due_date': ['截止日期', '期限', 'Due date'],
    'ticket.due': ['截止 {date}', '期限 {date}', 'Due {date}'],
    'ticket.overdue': ['已逾期 · {date}', '期限超過 · {date}', 'Overdue · {date}'],
    'ticket.comments_count': ['{n} 条评论', 'コメント {n} 件', '{n} comments'],
    'ticket.deactivated_suffix': ['{name}（已停用）', '{name}（無効）', '{name} (deactivated)'],
    'ticket.removed': ['该工单已被删除', 'このチケットは削除されました', 'This ticket has been deleted'],
    'ticket.changed_elsewhere': ['该工单已被他人修改，已为你载入最新内容', 'このチケットは他のユーザーに変更されたため、最新の内容を読み込みました',
      'This ticket was changed by someone else; the latest version has been loaded'],
    'ticket.saved': ['已保存', '保存しました', 'Saved'],
    'ticket.reopen_hint': ['已完成的工单只有管理员可以重新打开', '完了したチケットを再開できるのは管理者のみです',
      'Only administrators can reopen a completed ticket'],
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
    'error.network': ['无法连接服务器，请检查网络', 'サーバーに接続できません。ネットワークを確認してください',
      'Cannot reach the server. Check your connection'],
    'error.offline_banner': ['无法连接服务器，正在自动重试…', 'サーバーに接続できません。自動的に再試行しています…',
      'Cannot reach the server. Retrying automatically…'],
    'error.bad_transition': ['不能从「{from}」直接流转到「{to}」，只能移动到相邻的阶段',
      '「{from}」から「{to}」へは直接移動できません。隣の段階にのみ移動できます',
      'Cannot move directly from "{from}" to "{to}". Tickets can only move to an adjacent stage'],
    'error.password_mismatch': ['两次输入的新密码不一致', '新しいパスワードが一致しません', 'The new passwords do not match'],
    'error.too_many_streams': ['此账号打开的页面过多，实时更新已暂停', 'このアカウントで開いているタブが多すぎるため、リアルタイム更新を停止しています',
      'Too many tabs are open for this account; live updates are paused'],
    'login.expired': ['登录已过期，请重新登录', 'セッションの有効期限が切れました。もう一度ログインしてください',
      'Your session has expired. Please sign in again'],
    'login.signup_closed': ['自助注册已关闭，请联系管理员开通账号', '新規登録は受け付けていません。管理者にお問い合わせください',
      'Sign-up is disabled. Ask an administrator for an account'],
    'state.loading': ['加载中…', '読み込み中…', 'Loading…'],
    'board.empty': ['暂无工单', 'チケットはありません', 'No tickets'],
    'board.no_tickets': ['还没有任何工单，点击“新建工单”创建第一张', 'チケットはまだありません。「チケット作成」から最初のチケットを作成しましょう',
      'There are no tickets yet. Use "New ticket" to create the first one'],
    'board.no_match': ['没有符合筛选条件的工单', '条件に一致するチケットはありません', 'No tickets match the current filters'],
    'board.clear_filters': ['清除筛选', '絞り込みを解除', 'Clear filters'],
    'stats.overdue': ['已逾期', '期限超過', 'Overdue'],
    'action.close': ['关闭', '閉じる', 'Close'],
    'action.copy': ['复制', 'コピー', 'Copy'],
    'action.copied': ['已复制', 'コピーしました', 'Copied'],
    'comment.empty': ['暂无评论', 'コメントはまだありません', 'No comments yet'],
    'comment.delete': ['删除评论', 'コメントを削除', 'Delete comment'],
    'comment.confirm_delete': ['确定删除这条评论？', 'このコメントを削除しますか？', 'Delete this comment?'],
    'history.heading': ['活动记录', 'アクティビティ', 'Activity'],
    'history.empty': ['暂无活动记录', 'アクティビティはまだありません', 'No activity yet'],
    'history.created': ['创建了工单', 'チケットを作成しました', 'created the ticket'],
    'history.changed': ['将{field}从「{from}」改为「{to}」', '{field}を「{from}」から「{to}」に変更しました',
      'changed {field} from "{from}" to "{to}"'],
    'history.changed_description': ['修改了描述', '説明を編集しました', 'edited the description'],
    'history.comment_deleted': ['删除了一条评论', 'コメントを削除しました', 'deleted a comment'],
    'history.none': ['无', 'なし', 'none'],
    'history.unknown_user': ['未知用户', '不明なユーザー', 'Unknown user'],
    'account.profile': ['个人资料', 'プロフィール', 'Profile'],
    'account.name': ['显示名称', '表示名', 'Display name'],
    'account.save_name': ['保存名称', '表示名を保存', 'Save name'],
    'account.name_saved': ['显示名称已更新', '表示名を更新しました', 'Display name updated'],
    'account.password': ['修改密码', 'パスワード変更', 'Change password'],
    'account.current_password': ['当前密码', '現在のパスワード', 'Current password'],
    'account.new_password': ['新密码（至少 8 位）', '新しいパスワード（8 文字以上）', 'New password (at least 8 characters)'],
    'account.confirm_password': ['再次输入新密码', '新しいパスワード（確認）', 'Confirm new password'],
    'account.change_password': ['更新密码', 'パスワードを更新', 'Update password'],
    'account.password_changed': ['密码已更新，其他设备上的登录已失效', 'パスワードを更新しました。他の端末のログインは無効になりました',
      'Password updated. Sessions on other devices have been signed out'],
    'users.name': ['姓名', '氏名', 'Name'],
    'users.email': ['邮箱', 'メールアドレス', 'Email'],
    'users.role': ['角色', 'ロール', 'Role'],
    'users.status': ['状态', '状態', 'Status'],
    'users.actions': ['操作', '操作', 'Actions'],
    'users.active': ['正常', '有効', 'Active'],
    'users.inactive': ['已停用', '無効', 'Deactivated'],
    'users.you': ['（我）', '（自分）', '(you)'],
    'users.deactivate': ['停用', '無効化', 'Deactivate'],
    'users.reactivate': ['启用', '有効化', 'Reactivate'],
    'users.reset_password': ['重置密码', 'パスワードをリセット', 'Reset password'],
    'users.confirm_deactivate': ['确定停用 {name}？该用户将立即无法登录。', '{name} を無効化しますか？このユーザーはすぐにログインできなくなります。',
      'Deactivate {name}? They will be signed out immediately and unable to sign in.'],
    'users.confirm_reset': ['确定重置 {name} 的密码？其当前密码和登录状态将立即失效。', '{name} のパスワードをリセットしますか？現在のパスワードとログイン状態はすぐに無効になります。',
      'Reset the password for {name}? Their current password and sessions stop working immediately.'],
    'users.temp_password': ['{name} 的临时密码（仅显示这一次，请转告本人并提醒其登录后修改）：',
      '{name} の仮パスワード（表示はこの一度だけです。本人に伝え、ログイン後に変更するよう案内してください）：',
      'Temporary password for {name} (shown only once — pass it on and ask them to change it after signing in):'],
    'users.add': ['添加用户', 'ユーザーを追加', 'Add user'],
    'users.create': ['创建账号', 'アカウントを作成', 'Create account'],
    'users.role_changed': ['角色已更新', 'ロールを更新しました', 'Role updated'],
    'audit.empty': ['暂无记录', '記録はありません', 'No entries'],
    'audit.more': ['加载更多', 'さらに読み込む', 'Load more'],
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
    document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => { el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel)); });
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
