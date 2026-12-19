'use strict';
/* 界面三语文案：键 → [中文, 日本語, English]。所选语言保存在 localStorage，并随请求的 Accept-Language 发给后端。 */
const I18N = (() => {
  const LANGS = ['zh', 'ja', 'en'];
  const NAMES = { zh: '中文', ja: '日本語', en: 'English' };
  const M = {
    'app.tagline': ['工作流调度与任务编排平台', 'ワークフロースケジューリング／タスクオーケストレーション基盤', 'Workflow scheduling and task orchestration'],
    'a11y.skip': ['跳到主要内容', 'メインコンテンツへ移動', 'Skip to main content'],
    'lang.label': ['语言', '言語', 'Language'],
    'login.token': ['访问令牌', 'アクセストークン', 'Access token'],
    'login.hint': ['令牌在服务首次启动时打印，并保存在数据目录的 token 文件中；也可以用环境变量 FLOWFORGE_TOKEN 指定。', 'トークンはサーバーの初回起動時に表示され、データディレクトリの token ファイルに保存されます。環境変数 FLOWFORGE_TOKEN で指定することもできます。', 'The token is printed when the server first starts and stored in the token file in the data directory; it can also be set with FLOWFORGE_TOKEN.'],
    'login.remember': ['在这台设备上记住令牌', 'この端末にトークンを保存する', 'Remember the token on this device'],
    'login.submit': ['登录', 'サインイン', 'Sign in'],
    'login.expired': ['令牌已失效，请重新登录', 'トークンが無効になりました。もう一度サインインしてください', 'The token is no longer valid; please sign in again'],
    'nav.label': ['主导航', 'メインナビゲーション', 'Main navigation'],
    'nav.dashboard': ['仪表盘', 'ダッシュボード', 'Dashboard'],
    'nav.workflows': ['工作流', 'ワークフロー', 'Workflows'],
    'nav.runs': ['运行记录', '実行履歴', 'Runs'],
    'nav.logout': ['退出', 'サインアウト', 'Sign out'],
    'live.on': ['实时更新中', 'リアルタイム更新中', 'Live'],
    'live.off': ['实时连接已断开', 'リアルタイム接続が切れています', 'Live updates disconnected'],
    'common.loading': ['加载中…', '読み込み中…', 'Loading…'],
    'common.yes': ['是', 'はい', 'Yes'],
    'common.no': ['否', 'いいえ', 'No'],
    'error.network': ['无法连接服务器', 'サーバーに接続できません', 'Cannot reach the server'],
    'error.offline_banner': ['无法连接 FlowForge 服务，正在重试…', 'FlowForge サーバーに接続できません。再試行しています…', 'Cannot reach the FlowForge server; retrying…'],
    'error.request': ['请求失败（HTTP {status}）', 'リクエストに失敗しました（HTTP {status}）', 'Request failed (HTTP {status})'],
    'error.load_failed': ['加载失败：{detail}', '読み込みに失敗しました: {detail}', 'Failed to load: {detail}'],
    'notfound.title': ['页面不存在', 'ページが見つかりません', 'Page not found'],
    'notfound.back': ['返回仪表盘', 'ダッシュボードへ戻る', 'Back to the dashboard'],

    'action.trigger': ['触发运行', '実行する', 'Trigger run'],
    'action.pause': ['暂停调度', 'スケジュールを停止', 'Pause schedule'],
    'action.resume': ['恢复调度', 'スケジュールを再開', 'Resume schedule'],
    'action.cancel': ['取消运行', '実行をキャンセル', 'Cancel run'],
    'action.retry_failed': ['重试失败的任务', '失敗したタスクを再試行', 'Retry failed tasks'],
    'action.view_log': ['查看日志', 'ログを表示', 'View log'],
    'action.close': ['关闭', '閉じる', 'Close'],
    'action.reload': ['重新加载', '再読み込み', 'Reload'],

    'status.queued': ['排队中', '待機中', 'Queued'],
    'status.pending': ['等待中', '未実行', 'Pending'],
    'status.running': ['运行中', '実行中', 'Running'],
    'status.retrying': ['等待重试', '再試行待ち', 'Retrying'],
    'status.success': ['成功', '成功', 'Success'],
    'status.failed': ['失败', '失敗', 'Failed'],
    'status.timeout': ['超时', 'タイムアウト', 'Timed out'],
    'status.cancelled': ['已取消', 'キャンセル', 'Cancelled'],
    'status.skipped': ['已跳过', 'スキップ', 'Skipped'],
    'status.interrupted': ['被中断', '中断', 'Interrupted'],
    'skip.upstream_failed': ['上游任务未成功', '上流タスクが成功しなかったため', 'An upstream task did not succeed'],
    'skip.condition_unmet': ['执行条件不满足', '実行条件を満たさないため', 'Its run condition was not met'],
    'skip.run_timeout': ['运行整体超时', '実行全体がタイムアウトしたため', 'The run timed out'],
    'skip.interrupted': ['服务停止时尚未开始', 'サーバー停止時に未開始だったため', 'Not started when the server stopped'],
    'trigger.manual': ['手动', '手動', 'Manual'],
    'trigger.schedule': ['定时', 'スケジュール', 'Schedule'],
    'trigger.catchup': ['补跑', 'キャッチアップ', 'Catch-up'],
    'trigger.retry': ['重试', '再試行', 'Retry'],
    'trigger.cli': ['命令行', 'コマンドライン', 'Command line'],
    'when.on_success': ['上游全部成功时执行', '上流がすべて成功した場合に実行', 'Runs when all upstream tasks succeed'],
    'when.on_failure': ['上游有失败时执行', '上流に失敗がある場合に実行', 'Runs when an upstream task fails'],
    'when.always': ['上游结束后总是执行', '上流の終了後に必ず実行', 'Always runs after upstream tasks end'],
    'concurrency.allow': ['允许并行运行', '同時実行を許可', 'Allow overlapping runs'],
    'concurrency.skip': ['有运行未结束时跳过新的触发', '実行中は新しい起動をスキップ', 'Skip new triggers while a run is active'],
    'concurrency.queue': ['排队，逐个运行', 'キューに入れて順番に実行', 'Queue and run one at a time'],

    'col.run': ['运行', '実行', 'Run'],
    'col.workflow': ['工作流', 'ワークフロー', 'Workflow'],
    'col.status': ['状态', '状態', 'Status'],
    'col.trigger': ['触发方式', '起動方法', 'Trigger'],
    'col.created': ['创建时间', '作成日時', 'Created'],
    'col.duration': ['耗时', '所要時間', 'Duration'],
    'col.tasks': ['任务', 'タスク', 'Tasks'],
    'col.task': ['任务', 'タスク', 'Task'],
    'col.schedule': ['定时', 'スケジュール', 'Schedule'],
    'col.next': ['下次运行', '次回実行', 'Next run'],
    'col.last': ['最近一次', '直近の実行', 'Last run'],
    'col.actions': ['操作', '操作', 'Actions'],
    'col.type': ['类型', '種類', 'Type'],
    'col.depends': ['依赖', '依存先', 'Depends on'],
    'col.policy': ['执行策略', '実行ポリシー', 'Policy'],
    'col.definition': ['命令 / 请求', 'コマンド／リクエスト', 'Command / request'],
    'col.attempts': ['尝试', '試行', 'Attempts'],
    'col.detail': ['说明', '詳細', 'Details'],
    'col.log': ['日志', 'ログ', 'Log'],

    'filter.search': ['搜索', '検索', 'Search'],
    'filter.search_ph': ['名称或 id', '名前または ID', 'Name or id'],
    'filter.run_search_ph': ['运行 id 或工作流', '実行 ID またはワークフロー', 'Run id or workflow'],
    'filter.show': ['显示', '表示', 'Show'],
    'filter.all': ['全部', 'すべて', 'All'],
    'filter.kind.all': ['全部工作流', 'すべてのワークフロー', 'All workflows'],
    'filter.kind.scheduled': ['有定时的', 'スケジュールあり', 'Scheduled'],
    'filter.kind.paused': ['已暂停的', '一時停止中', 'Paused'],
    'filter.kind.failing': ['最近一次未成功的', '直近の実行が成功していないもの', 'Last run not successful'],
    'pager.prev': ['上一页', '前へ', 'Previous'],
    'pager.next': ['下一页', '次へ', 'Next'],
    'pager.page': ['第 {page} / {pages} 页', '{page} / {pages} ページ', 'Page {page} of {pages}'],

    'dashboard.workflows': ['工作流', 'ワークフロー', 'Workflows'],
    'dashboard.active': ['正在运行', '実行中', 'Running now'],
    'dashboard.queued': ['排队中', '待機中', 'Queued'],
    'dashboard.rate_24h': ['成功率（24 小时）', '成功率（24 時間）', 'Success rate (24 h)'],
    'dashboard.rate_7d': ['成功率（7 天）', '成功率（7 日間）', 'Success rate (7 d)'],
    'dashboard.failed_24h': ['未成功（24 小时）', '成功以外（24 時間）', 'Not successful (24 h)'],
    'dashboard.recent': ['最近的运行', '最近の実行', 'Recent runs'],
    'dashboard.daily': ['最近 14 天的运行结果', '直近 14 日間の実行結果', 'Run results over the last 14 days'],
    'dashboard.not_success': ['未成功', '成功以外', 'Not successful'],
    'dashboard.upcoming': ['即将运行', '今後の実行予定', 'Upcoming runs'],
    'dashboard.no_upcoming': ['没有启用中的定时工作流', '有効なスケジュールのワークフローはありません', 'No active scheduled workflows'],
    'dashboard.no_runs': ['还没有运行记录。到“工作流”页面触发一次试试。', 'まだ実行履歴がありません。「ワークフロー」ページから実行してみてください。', 'No runs yet. Trigger one from the Workflows page.'],
    'dashboard.storage_degraded': ['数据目录最近出现读写错误，运行记录可能没有完整保存，请检查磁盘空间和权限。', 'データディレクトリで読み書きエラーが発生しました。実行記録が完全に保存されていない可能性があります。ディスク容量と権限を確認してください。', 'The data directory recently had read/write errors; run records may be incomplete. Check disk space and permissions.'],

    'workflows.hint': ['工作流定义是工作流目录里的 JSON 文件，修改后会自动重新加载。', 'ワークフロー定義はワークフローディレクトリ内の JSON ファイルです。変更は自動的に再読み込みされます。', 'Workflows are JSON files in the workflow directory; changes are reloaded automatically.'],
    'workflows.empty': ['工作流目录里还没有任何工作流文件。', 'ワークフローディレクトリにワークフローファイルがありません。', 'There are no workflow files in the workflow directory yet.'],
    'workflows.no_match': ['没有符合筛选条件的工作流。', '条件に一致するワークフローはありません。', 'No workflows match the filter.'],
    'workflows.manual_only': ['仅手动触发', '手動実行のみ', 'Manual only'],
    'workflows.paused': ['已暂停', '一時停止中', 'Paused'],
    'workflows.never_run': ['从未运行', '未実行', 'Never run'],
    'workflows.paused_done': ['已暂停“{name}”的定时调度', '「{name}」のスケジュールを停止しました', 'Paused the schedule of "{name}"'],
    'workflows.resumed': ['已恢复“{name}”的定时调度', '「{name}」のスケジュールを再開しました', 'Resumed the schedule of "{name}"'],
    'workflows.kept_previous': ['仍在使用上一个有效的版本', '直前の有効なバージョンを引き続き使用しています', 'the last valid version is still in effect'],
    'workflows.load_errors': ['{n} 个工作流文件加载失败', '{n} 件のワークフローファイルを読み込めませんでした', '{n} workflow file(s) failed to load'],

    'workflow.warnings': ['{n} 条安全提示', 'セキュリティ上の注意 {n} 件', '{n} safety note(s)'],
    'workflow.dag': ['任务依赖图', 'タスク依存グラフ', 'Task graph'],
    'workflow.dag_latest': ['颜色表示最近一次运行（{id}）中各任务的状态。', '色は直近の実行（{id}）での各タスクの状態を表します。', 'Colours show task states in the latest run ({id}).'],
    'workflow.dag_never': ['这个工作流还没有运行过。', 'このワークフローはまだ実行されていません。', 'This workflow has not run yet.'],
    'workflow.settings': ['配置', '設定', 'Settings'],
    'workflow.timezone': ['时区', 'タイムゾーン', 'Time zone'],
    'workflow.server_tz': ['服务器本机时区', 'サーバーのローカルタイムゾーン', 'Server local time zone'],
    'workflow.next_runs': ['接下来的调度', '今後のスケジュール', 'Next scheduled runs'],
    'workflow.concurrency': ['并发策略', '同時実行ポリシー', 'Concurrency'],
    'workflow.max_parallel': ['任务并行度', 'タスクの並列数', 'Max parallel tasks'],
    'workflow.timeout': ['运行超时', '実行タイムアウト', 'Run timeout'],
    'workflow.no_timeout': ['不限', 'なし', 'None'],
    'workflow.catchup': ['停机后补跑', '停止後のキャッチアップ', 'Catch up after downtime'],
    'workflow.file': ['定义文件', '定義ファイル', 'Definition file'],
    'workflow.params': ['参数', 'パラメータ', 'Parameters'],
    'workflow.no_params': ['无', 'なし', 'None'],
    'workflow.required': ['（必填）', '（必須）', '(required)'],
    'workflow.tasks': ['任务（{n}）', 'タスク（{n}）', 'Tasks ({n})'],
    'workflow.retries': ['失败后最多重试 {n} 次，首次间隔 {delay}', '失敗時は最大 {n} 回再試行（初回の間隔 {delay}）', 'Up to {n} retries, first delay {delay}'],
    'workflow.task_timeout': ['超时 {timeout}', 'タイムアウト {timeout}', 'Timeout {timeout}'],
    'workflow.recent_runs': ['最近的运行', '最近の実行', 'Recent runs'],
    'workflow.no_runs': ['这个工作流还没有运行记录。', 'このワークフローの実行履歴はまだありません。', 'This workflow has no runs yet.'],
    'workflow.all_runs': ['查看全部 {n} 条运行记录', '全 {n} 件の実行履歴を表示', 'View all {n} runs'],

    'trigger.title': ['触发“{name}”', '「{name}」を実行', 'Trigger "{name}"'],
    'trigger.with_params': ['可以修改本次运行的参数，留空的使用空值。', '今回の実行のパラメータを変更できます。空欄は空の値として扱われます。', 'Adjust the parameters for this run; blank fields are passed as empty values.'],
    'trigger.no_params': ['这个工作流没有参数，确认后立即开始运行。', 'このワークフローにパラメータはありません。確定するとすぐに実行されます。', 'This workflow has no parameters; it starts as soon as you confirm.'],
    'trigger.done': ['已创建运行 {id}', '実行 {id} を作成しました', 'Created run {id}'],

    'runs.empty': ['还没有运行记录。', 'まだ実行履歴がありません。', 'No runs yet.'],
    'runs.no_match': ['没有符合筛选条件的运行记录。', '条件に一致する実行はありません。', 'No runs match the filter.'],
    'runs.total': ['共 {n} 条', '全 {n} 件', '{n} in total'],
    'runs.failed_tasks': ['{n} 个失败', '失敗 {n} 件', '{n} failed'],

    'run.tasks': ['任务', 'タスク', 'Tasks'],
    'run.dag_hint': ['点击节点查看该任务的日志；状态会实时更新。', 'ノードをクリックするとそのタスクのログを表示します。状態はリアルタイムで更新されます。', 'Click a node to view that task\'s log; states update live.'],
    'run.scheduled_at': ['计划时间', '予定時刻', 'Scheduled for'],
    'run.started_at': ['开始时间', '開始日時', 'Started'],
    'run.finished_at': ['结束时间', '終了日時', 'Finished'],
    'run.retry_of': ['重试自 {id}', '{id} の再試行', 'retry of {id}'],
    'run.reused': ['沿用了上一次运行的成功结果，没有重新执行', '前回の実行の成功結果を再利用しました（再実行していません）', 'Reused the successful result from the previous run; not re-executed'],
    'run.next_retry': ['下次重试：{when}', '次の再試行: {when}', 'Next retry: {when}'],
    'run.output': ['输出：', '出力:', 'Output:'],
    'run.exit_code': ['退出码 {code}', '終了コード {code}', 'Exit code {code}'],
    'run.cancel_requested': ['已请求取消，正在终止任务进程…', 'キャンセルを要求しました。タスクのプロセスを終了しています…', 'Cancellation requested; terminating task processes…'],
    'run.retry_created': ['已创建重试运行 {id}', '再試行の実行 {id} を作成しました', 'Created retry run {id}'],
    'confirm.cancel_title': ['取消这次运行？', 'この実行をキャンセルしますか？', 'Cancel this run?'],
    'confirm.cancel_text': ['运行 {id} 中正在执行的任务会被终止，尚未开始的任务不再执行。', '実行 {id} で実行中のタスクは終了され、未開始のタスクは実行されません。', 'Tasks currently running in {id} will be terminated and pending tasks will not start.'],

    'dag.label': ['任务依赖图', 'タスク依存グラフ', 'Task dependency graph'],
    'dag.not_run': ['未运行', '未実行', 'Not run'],

    'log.title': ['日志', 'ログ', 'Log'],
    'log.title_task': ['日志：{task}', 'ログ: {task}', 'Log: {task}'],
    'log.follow': ['自动滚动', '自動スクロール', 'Auto-scroll'],
    'log.earlier': ['加载更早的内容', '以前の内容を読み込む', 'Load earlier output'],
    'log.download': ['下载完整日志', 'ログ全体をダウンロード', 'Download full log'],
    'log.live': ['实时输出中…', 'リアルタイム出力中…', 'Streaming live…'],
    'log.ended': ['任务已结束，日志共 {size}', 'タスクは終了しました（ログサイズ: {size}）', 'Task ended; log size {size}'],
    'log.truncated': ['日志超过大小上限，后面的输出没有保存', 'ログがサイズ上限を超えたため、以降の出力は保存されていません', 'The log hit its size limit; later output was not kept'],
    'log.trimmed': ['内容较多，窗口里只保留最近的部分，完整内容请下载', '内容が多いため、最新の部分のみ表示しています。全体はダウンロードしてください', 'Only the most recent part is shown here; download the log for everything'],
    'log.stream_error': ['日志连接中断，正在重试：{detail}', 'ログの接続が切れました。再試行しています: {detail}', 'Log stream interrupted; retrying: {detail}'],
  };

  function initial() {
    let saved = null;
    try { saved = localStorage.getItem('ff_lang'); } catch { saved = null; }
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
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => { el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel)); });
    document.querySelectorAll('.lang-select').forEach((el) => { el.value = lang; });
  }

  function setLang(next) {
    if (!LANGS.includes(next)) return;
    lang = next;
    try { localStorage.setItem('ff_lang', next); } catch { /* 隐私模式下无法保存，仅本次有效 */ }
    applyStatic();
  }

  return { LANGS, NAMES, t, applyStatic, setLang, get lang() { return lang; }, keys: Object.keys(M), table: M };
})();
