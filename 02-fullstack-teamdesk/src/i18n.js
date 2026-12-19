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
  internal: ['服务器内部错误', 'サーバー内部エラー', 'Internal server error'],
};

/** 从 Accept-Language 中取第一个受支持的语言，默认中文。 */
function pickLang(header) {
  for (const part of String(header || '').split(',')) {
    const tag = part.trim().slice(0, 2).toLowerCase();
    if (LANGS.includes(tag)) return tag;
  }
  return 'zh';
}

function translate(lang, code, params = {}) {
  const entry = MESSAGES[code] || MESSAGES.internal;
  return entry[LANGS.indexOf(lang)].replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
}

module.exports = { LANGS, MESSAGES, pickLang, translate };
