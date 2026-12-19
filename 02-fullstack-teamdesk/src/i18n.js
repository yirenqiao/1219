'use strict';
/** 接口错误信息的三语文案：[中文, 日本語, English]。语言由请求的 Accept-Language 决定。 */
const LANGS = ['zh', 'ja', 'en'];

const MESSAGES = {
  invalid_string: ['{field} 必须为字符串', '{field} は文字列で指定してください', '{field} must be a string'],
  invalid_length: ['{field} 长度需在 {min}-{max} 之间', '{field} は {min}〜{max} 文字で入力してください',
    '{field} must be {min}-{max} characters long'],
  invalid_choice: ['{field} 必须为 {allowed} 之一', '{field} は {allowed} のいずれかを指定してください',
    '{field} must be one of {allowed}'],
  unauthorized: ['未登录或令牌已失效', 'ログインしていないか、トークンが無効です', 'Not signed in or the token has expired'],
  admin_required: ['需要管理员权限', '管理者権限が必要です', 'Administrator permission required'],
  assignee_missing: ['指派的用户不存在', '担当者に指定したユーザーが存在しません', 'The assigned user does not exist'],
  invalid_email: ['email 格式不正确', 'メールアドレスの形式が正しくありません', 'Invalid email format'],
  email_taken: ['该邮箱已注册', 'このメールアドレスは登録済みです', 'This email is already registered'],
  too_many_attempts: ['失败次数过多，请稍后再试', '失敗回数が多すぎます。しばらくしてからお試しください',
    'Too many failed attempts, please try again later'],
  bad_credentials: ['邮箱或密码错误', 'メールアドレスまたはパスワードが違います', 'Incorrect email or password'],
  user_not_found: ['用户不存在', 'ユーザーが存在しません', 'User not found'],
  last_admin: ['不能移除最后一名管理员', '最後の管理者は外せません', 'Cannot remove the last administrator'],
  ticket_not_found: ['工单不存在', 'チケットが存在しません', 'Ticket not found'],
  version_required: ['必须携带 version（乐观锁）', 'version が必要です（楽観ロック）', 'version is required (optimistic locking)'],
  version_conflict: ['工单已被他人修改，请刷新后重试', 'チケットは他のユーザーに変更されました。再読み込みしてください',
    'The ticket was modified by someone else, please refresh and retry'],
  bad_transition: ['不允许从 {from} 流转到 {to}', '{from} から {to} へは移動できません', 'Cannot move from {from} to {to}'],
  reopen_forbidden: ['只有管理员可以重新打开已完成的工单', '完了したチケットを再開できるのは管理者のみです',
    'Only administrators can reopen a completed ticket'],
  delete_forbidden: ['只有管理员或创建人可以删除工单', 'チケットを削除できるのは管理者または作成者のみです',
    'Only administrators or the reporter can delete a ticket'],
  not_found: ['未找到', '見つかりません', 'Not found'],
  no_route: ['接口不存在', 'API が存在しません', 'No such endpoint'],
  method_not_allowed: ['方法不允许', '許可されていないメソッドです', 'Method not allowed'],
  json_required: ['Content-Type 必须为 application/json', 'Content-Type は application/json にしてください',
    'Content-Type must be application/json'],
  body_too_large: ['请求体过大', 'リクエストボディが大きすぎます', 'Request body too large'],
  bad_json: ['JSON 格式错误', 'JSON の形式が正しくありません', 'Malformed JSON'],
  invalid_chars: ['{field} 含有不允许的控制字符', '{field} に使用できない制御文字が含まれています',
    '{field} contains control characters that are not allowed'],
  invalid_date: ['{field} 必须是 YYYY-MM-DD 格式的有效日期', '{field} は YYYY-MM-DD 形式の有効な日付で指定してください',
    '{field} must be a valid date in YYYY-MM-DD format'],
  invalid_boolean: ['{field} 必须为 true 或 false', '{field} は true または false で指定してください',
    '{field} must be true or false'],
  invalid_integer: ['{field} 必须为非负整数', '{field} は 0 以上の整数で指定してください',
    '{field} must be a non-negative integer'],
  signup_closed: ['已关闭自助注册，请联系管理员开通账号', '新規登録は受け付けていません。管理者にアカウントの発行を依頼してください',
    'Self sign-up is disabled. Ask an administrator to create an account for you'],
  account_disabled: ['账号已停用，请联系管理员', 'このアカウントは無効化されています。管理者にお問い合わせください',
    'This account has been deactivated. Please contact an administrator'],
  wrong_password: ['当前密码不正确', '現在のパスワードが正しくありません', 'The current password is incorrect'],
  same_password: ['新密码不能与当前密码相同', '新しいパスワードは現在のパスワードと異なるものにしてください',
    'The new password must be different from the current one'],
  self_deactivate: ['不能停用自己的账号', '自分のアカウントは無効化できません', 'You cannot deactivate your own account'],
  self_reset: ['请通过“修改密码”更改自己的密码', '自分のパスワードは「パスワード変更」から変更してください',
    'Use "Change password" to change your own password'],
  comment_not_found: ['评论不存在', 'コメントが存在しません', 'Comment not found'],
  comment_delete_forbidden: ['只有评论作者或管理员可以删除评论', 'コメントを削除できるのは投稿者または管理者のみです',
    'Only the author or an administrator can delete a comment'],
  too_many_streams: ['同一账号的实时连接过多，请关闭多余的页面', '同じアカウントのリアルタイム接続が多すぎます。不要なタブを閉じてください',
    'Too many live connections for this account. Close some tabs and retry'],
  bad_request: ['请求格式不正确', 'リクエストの形式が正しくありません', 'Malformed request'],
  internal: ['服务器内部错误', 'サーバー内部エラー', 'Internal server error'],
};

/** 状态、优先级与 CSV 表头的三语名称（用于错误信息和导出文件）。 */
const LABELS = {
  'status.todo': ['待处理', '未着手', 'To do'],
  'status.in_progress': ['进行中', '進行中', 'In progress'],
  'status.review': ['评审中', 'レビュー中', 'In review'],
  'status.done': ['已完成', '完了', 'Done'],
  'priority.urgent': ['紧急', '緊急', 'Urgent'],
  'priority.high': ['高', '高', 'High'],
  'priority.medium': ['中', '中', 'Medium'],
  'priority.low': ['低', '低', 'Low'],
  'csv.id': ['编号', '番号', 'ID'],
  'csv.title': ['标题', 'タイトル', 'Title'],
  'csv.status': ['状态', 'ステータス', 'Status'],
  'csv.priority': ['优先级', '優先度', 'Priority'],
  'csv.assignee': ['负责人', '担当者', 'Assignee'],
  'csv.reporter': ['创建人', '作成者', 'Reporter'],
  'csv.due_date': ['截止日期', '期限', 'Due date'],
  'csv.created_at': ['创建时间 (UTC)', '作成日時 (UTC)', 'Created (UTC)'],
  'csv.updated_at': ['更新时间 (UTC)', '更新日時 (UTC)', 'Updated (UTC)'],
  'csv.closed_at': ['完成时间 (UTC)', '完了日時 (UTC)', 'Closed (UTC)'],
  'csv.comments': ['评论数', 'コメント数', 'Comments'],
  'csv.description': ['描述', '説明', 'Description'],
};

/** 按 q 值从 Accept-Language 中取权重最高的受支持语言（q=0 表示明确拒绝），默认中文。 */
function pickLang(header) {
  let best = null;
  let bestQ = 0;
  for (const part of String(header || '').slice(0, 500).split(',')) {
    const [range, ...attrs] = part.trim().split(';');
    const tag = range.trim().slice(0, 2).toLowerCase();
    if (!LANGS.includes(tag)) continue;
    const qAttr = attrs.map((a) => a.trim()).find((a) => /^q=/i.test(a));
    const q = qAttr ? Number(qAttr.slice(2)) : 1;
    if (Number.isFinite(q) && q > bestQ) { best = tag; bestQ = q; }
  }
  return best || 'zh';
}

function label(lang, key) {
  const entry = LABELS[key];
  return entry ? entry[LANGS.indexOf(lang)] : key;
}

function translate(lang, code, params = {}) {
  const entry = MESSAGES[code] || MESSAGES.internal;
  return entry[LANGS.indexOf(lang)].replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
}

module.exports = { LANGS, MESSAGES, LABELS, pickLang, translate, label };
