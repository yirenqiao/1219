//! 文案目录：键 → [中文, 日本語, English]。
//! 新增文案时三种语言必须同时提供，占位符（`{name}`）必须一致——测试会检查。

pub static CATALOG: &[(&str, [&str; 3])] = &[
    // ───── 引擎错误 ─────
    ("err.io", ["读写失败（{what}）：{detail}", "入出力に失敗しました（{what}）：{detail}", "I/O error ({what}): {detail}"]),
    (
        "err.locked",
        [
            "数据目录 {dir} 正被另一个进程使用（例如正在运行的服务）。请先停止它。",
            "データディレクトリ {dir} は別のプロセス（実行中のサーバーなど）が使用しています。先に停止してください。",
            "Data directory {dir} is in use by another process (for example a running server). Stop it first.",
        ],
    ),
    (
        "err.fatal",
        [
            "存储出现不可恢复的错误，数据库已转为只读，请检查磁盘后重启：{detail}",
            "ストレージで回復できないエラーが発生したため、データベースは読み取り専用になりました。ディスクを確認して再起動してください：{detail}",
            "The storage hit an unrecoverable error and the database is now read-only; check the disk and restart: {detail}",
        ],
    ),
    (
        "err.write_stalled",
        [
            "写入被拒绝：后台刷盘 / 合并持续失败（磁盘可能已满）：{detail}",
            "書き込みを拒否しました：バックグラウンドのフラッシュ／コンパクションが失敗し続けています（ディスクがいっぱいの可能性があります）：{detail}",
            "Write rejected: background flush/compaction keeps failing (the disk may be full): {detail}",
        ],
    ),
    ("err.shutting_down", ["数据库正在关闭", "データベースは停止処理中です", "The database is shutting down"]),
    ("err.key_too_large", ["键太长（最多 {max} 字节）", "キーが長すぎます（最大 {max} バイト）", "Key is too long (at most {max} bytes)"]),
    ("err.batch_too_large", ["写批次太大（最多 {max} 字节）", "書き込みバッチが大きすぎます（最大 {max} バイト）", "Write batch is too large (at most {max} bytes)"]),
    ("err.seq_exhausted", ["序列号已用尽", "シーケンス番号を使い切りました", "Sequence numbers are exhausted"]),
    ("err.internal", ["内部错误：{detail}", "内部エラー：{detail}", "Internal error: {detail}"]),
    (
        "err.log_broken",
        [
            "日志文件 {file} 在一次失败的写入后无法恢复到完好状态，已停止写入",
            "ログファイル {file} は書き込み失敗のあと正常な状態に戻せなかったため、書き込みを停止しました",
            "Log file {file} could not be restored to a clean state after a failed write; writes are disabled",
        ],
    ),
    ("err.wal_sync", ["预写日志 {file} 落盘（fsync）失败：{detail}", "先行書き込みログ {file} の fsync に失敗しました：{detail}", "fsync of write-ahead log {file} failed: {detail}"]),
    (
        "err.sst_version",
        ["表文件 {file} 的格式版本 {version} 不受支持", "テーブルファイル {file} のフォーマットバージョン {version} には対応していません", "Table file {file} has unsupported format version {version}"],
    ),
    (
        "err.corrupt.log_header",
        ["数据损坏：日志文件 {file} 的文件头无效", "データ破損：ログファイル {file} のヘッダーが不正です", "Corruption: log file {file} has an invalid header"],
    ),
    (
        "err.corrupt.log_record",
        [
            "数据损坏：日志文件 {file} 偏移 {offset} 处的记录校验失败",
            "データ破損：ログファイル {file} のオフセット {offset} にあるレコードのチェックサムが一致しません",
            "Corruption: record at offset {offset} of log file {file} failed its checksum",
        ],
    ),
    (
        "err.corrupt.wal_batch",
        [
            "数据损坏：预写日志 {file} 偏移 {offset} 处的批次无法解码或序列号不连续",
            "データ破損：先行書き込みログ {file} のオフセット {offset} にあるバッチをデコードできないか、シーケンス番号が連続していません",
            "Corruption: batch at offset {offset} of write-ahead log {file} cannot be decoded or breaks the sequence",
        ],
    ),
    (
        "err.corrupt.sst_footer",
        ["数据损坏：表文件 {file} 的文件尾无效或文件被截断", "データ破損：テーブルファイル {file} のフッターが不正か、ファイルが途中で切れています", "Corruption: table file {file} has an invalid footer or is truncated"],
    ),
    (
        "err.corrupt.sst_block",
        [
            "数据损坏：表文件 {file} 偏移 {offset} 处的数据块校验失败",
            "データ破損：テーブルファイル {file} のオフセット {offset} にあるブロックのチェックサムが一致しません",
            "Corruption: block at offset {offset} of table file {file} failed its checksum",
        ],
    ),
    (
        "err.corrupt.sst_content",
        ["数据损坏：表文件 {file} 的内容不一致（{detail}）", "データ破損：テーブルファイル {file} の内容に矛盾があります（{detail}）", "Corruption: table file {file} is inconsistent ({detail})"],
    ),
    (
        "err.corrupt.size_mismatch",
        [
            "数据损坏：{file} 的大小应为 {expected} 字节，实际为 {actual} 字节",
            "データ破損：{file} のサイズは {expected} バイトのはずですが、実際は {actual} バイトです",
            "Corruption: {file} should be {expected} bytes but is {actual} bytes",
        ],
    ),
    ("err.corrupt.missing_file", ["数据损坏：缺少文件 {file}", "データ破損：ファイル {file} が見つかりません", "Corruption: file {file} is missing"]),
    (
        "err.corrupt.manifest",
        ["数据损坏：清单文件 {file} 无效（{detail}）", "データ破損：マニフェスト {file} が不正です（{detail}）", "Corruption: manifest {file} is invalid ({detail})"],
    ),
    (
        "err.corrupt.current",
        [
            "数据损坏：{file} 文件缺失或内容无效（目录里有数据文件，不能当作新库打开）",
            "データ破損：{file} ファイルが存在しないか内容が不正です（データファイルがあるため、新規データベースとしては開けません）",
            "Corruption: the {file} file is missing or invalid (data files exist, so this cannot be opened as a new database)",
        ],
    ),
    ("err.dest_not_empty", ["目标目录 {dir} 已存在且不为空", "出力先ディレクトリ {dir} は既に存在し、空ではありません", "Destination directory {dir} already exists and is not empty"]),
    ("err.dir_not_found", ["目录 {dir} 不存在", "ディレクトリ {dir} が存在しません", "Directory {dir} does not exist"]),
    ("err.not_a_database", ["{dir} 不是 StrataDB 的数据目录", "{dir} は StrataDB のデータディレクトリではありません", "{dir} is not a StrataDB data directory"]),
    (
        "err.backup_name",
        [
            "备份名称只能包含字母、数字、点、连字符和下划线，最长 64 个字符，且不能以点开头",
            "バックアップ名に使えるのは英数字・ピリオド・ハイフン・アンダースコアのみで、64 文字以内、先頭にピリオドは使えません",
            "Backup names may only contain letters, digits, dots, hyphens and underscores (up to 64 characters, not starting with a dot)",
        ],
    ),
    ("err.backup_busy", ["已有一个备份正在进行", "別のバックアップが実行中です", "Another backup is already in progress"]),
    ("err.backup_exists", ["名为 {name} 的备份已经存在", "{name} という名前のバックアップは既に存在します", "A backup named {name} already exists"]),
    ("err.reply_too_large", ["应答超过了输出缓冲上限，事务未提交", "応答が出力バッファの上限を超えたため、トランザクションはコミットされませんでした", "The reply exceeds the output buffer limit; the transaction was not committed"]),
    // ───── 配置 ─────
    ("cfg.unknown_key", ["未知的配置项 {key}", "不明な設定項目です：{key}", "Unknown configuration key {key}"]),
    ("cfg.bad_value", ["配置项 {key} 的值 {value} 无效：{hint}", "設定項目 {key} の値 {value} は無効です：{hint}", "Invalid value {value} for {key}: {hint}"]),
    (
        "cfg.bad_range",
        ["配置项 {key} 的值 {value} 无效：应为 {min} 到 {max} 之间的整数", "設定項目 {key} の値 {value} は無効です：{min} から {max} までの整数を指定してください", "Invalid value {value} for {key}: expected an integer between {min} and {max}"],
    ),
    (
        "cfg.bad_size",
        [
            "配置项 {key} 的值 {value} 无效：应为 {min} 到 {max} 之间的大小（如 64mb、4kb）",
            "設定項目 {key} の値 {value} は無効です：{min} から {max} までのサイズ（例：64mb、4kb）を指定してください",
            "Invalid value {value} for {key}: expected a size between {min} and {max} (for example 64mb, 4kb)",
        ],
    ),
    ("cfg.hint_bool", ["应为 yes 或 no", "yes または no を指定してください", "expected yes or no"]),
    ("cfg.hint_ip", ["应为 IP 地址，如 127.0.0.1 或 ::1", "127.0.0.1 や ::1 のような IP アドレスを指定してください", "expected an IP address such as 127.0.0.1 or ::1"]),
    ("cfg.hint_path", ["路径不能为空", "パスを空にすることはできません", "the path must not be empty"]),
    ("cfg.hint_password", ["口令不能包含控制字符", "パスワードに制御文字は使えません", "the password must not contain control characters"]),
    (
        "cfg.hint_sync",
        ["应为 always、everysec、never 或形如 200ms 的间隔", "always、everysec、never、または 200ms のような間隔を指定してください", "expected always, everysec, never or an interval such as 200ms"],
    ),
    ("cfg.hint_hosts", ["应为逗号分隔的域名列表", "カンマ区切りのホスト名を指定してください", "expected a comma-separated list of host names"]),
    ("cfg.hint_recovery", ["应为 strict 或 salvage", "strict または salvage を指定してください", "expected strict or salvage"]),
    ("cfg.at_line", ["配置文件 {file} 第 {line} 行：{detail}", "設定ファイル {file} の {line} 行目：{detail}", "Config file {file}, line {line}: {detail}"]),
    ("cfg.at_env", ["环境变量 {name}：{detail}", "環境変数 {name}：{detail}", "Environment variable {name}: {detail}"]),
    ("cfg.at_flag", ["命令行选项 {option}：{detail}", "コマンドラインオプション {option}：{detail}", "Command-line option {option}: {detail}"]),
    ("cfg.no_equals", ["应为 “键 = 值” 的形式", "「キー = 値」の形式で指定してください", "expected the form \"key = value\""]),
    ("cfg.after_quote", ["引号结束之后只能跟注释", "引用符の後ろに書けるのはコメントだけです", "only a comment may follow the closing quote"]),
    ("cfg.duplicate_key", ["配置项 {key} 重复出现", "設定項目 {key} が重複しています", "Configuration key {key} appears more than once"]),
    ("cfg.request_lt_value", ["max-request-size 不能小于 max-value-size", "max-request-size を max-value-size より小さくすることはできません", "max-request-size must not be smaller than max-value-size"]),
    (
        "cfg.public_needs_password",
        [
            "{key} = {addr} 不是本机回环地址：必须先设置至少 12 个字符的 requirepass，否则拒绝启动",
            "{key} = {addr} はループバックアドレスではありません：12 文字以上の requirepass を設定しないと起動できません",
            "{key} = {addr} is not a loopback address: set a requirepass of at least 12 characters first, otherwise the server refuses to start",
        ],
    ),
    ("cfg.same_port", ["port 和 admin-port 不能同为 {port}", "port と admin-port の両方に {port} を指定することはできません", "port and admin-port cannot both be {port}"]),
    // ───── 命令行 ─────
    ("cli.error", ["错误：{detail}", "エラー：{detail}", "Error: {detail}"]),
    ("cli.unknown_command", ["未知的命令：{command}", "不明なコマンドです：{command}", "Unknown command: {command}"]),
    ("cli.see_help", ["运行 “stratadb help” 查看用法。", "使い方は「stratadb help」で確認できます。", "Run \"stratadb help\" for usage."]),
    ("cli.bad_lang", ["不支持的语言 {value}（可选 zh、ja、en）", "対応していない言語です：{value}（zh、ja、en のいずれか）", "Unsupported language {value} (choose zh, ja or en)"]),
    ("cli.unknown_option", ["未知的选项 {option}", "不明なオプションです：{option}", "Unknown option {option}"]),
    ("cli.option_needs_value", ["选项 {option} 需要一个值", "オプション {option} には値が必要です", "Option {option} needs a value"]),
    ("cli.switch_takes_no_value", ["选项 {option} 不接受值", "オプション {option} に値は指定できません", "Option {option} does not take a value"]),
    ("cli.bad_option_value", ["选项 {option} 的值 {value} 无效", "オプション {option} の値 {value} は無効です", "Invalid value {value} for option {option}"]),
    ("cli.unexpected_argument", ["多余的参数：{arg}", "余分な引数です：{arg}", "Unexpected argument: {arg}"]),
    ("cli.missing_argument", ["缺少参数：{name}", "引数が足りません：{name}", "Missing argument: {name}"]),
    (
        "cli.password_flag",
        [
            "不能用命令行选项传递口令（会出现在进程列表里）。请写在配置文件中，或使用环境变量 STRATADB_REQUIREPASS。",
            "パスワードはコマンドラインオプションでは指定できません（プロセス一覧に表示されてしまいます）。設定ファイルに書くか、環境変数 STRATADB_REQUIREPASS を使ってください。",
            "The password cannot be passed as a command-line option (it would show up in the process list). Put it in the config file or use the STRATADB_REQUIREPASS environment variable.",
        ],
    ),
    ("cli.connect_failed", ["无法连接到 {addr}：{detail}", "{addr} に接続できません：{detail}", "Cannot connect to {addr}: {detail}"]),
    ("cli.auth_failed", ["认证失败：{detail}", "認証に失敗しました：{detail}", "Authentication failed: {detail}"]),
    ("cli.connection_lost", ["与服务端的连接已断开：{detail}", "サーバーとの接続が切れました：{detail}", "Connection to the server was lost: {detail}"]),
    (
        "cli.repl_welcome",
        ["已连接到 {addr}。输入命令后回车；quit 或 Ctrl-D 退出。", "{addr} に接続しました。コマンドを入力して Enter を押してください。quit または Ctrl-D で終了します。", "Connected to {addr}. Type a command and press Enter; quit or Ctrl-D exits."],
    ),
    ("cli.unbalanced_quotes", ["引号不配对", "引用符が閉じられていません", "Unbalanced quotes"]),
    (
        "cli.backup_done",
        ["备份完成：{dest}（{files} 个文件，{size}，{entries} 条记录，耗时 {ms} 毫秒）", "バックアップが完了しました：{dest}（{files} ファイル、{size}、{entries} レコード、{ms} ミリ秒）", "Backup complete: {dest} ({files} files, {size}, {entries} entries, {ms} ms)"],
    ),
    (
        "cli.backup_online_done",
        ["在线备份完成：{name}（{files} 个文件，{size}，耗时 {ms} 毫秒）", "オンラインバックアップが完了しました：{name}（{files} ファイル、{size}、{ms} ミリ秒）", "Online backup complete: {name} ({files} files, {size}, {ms} ms)"],
    ),
    (
        "cli.restore_done",
        ["已把 {src} 恢复到 {dest}（{files} 个文件，{size}，耗时 {ms} 毫秒）", "{src} を {dest} に復元しました（{files} ファイル、{size}、{ms} ミリ秒）", "Restored {src} to {dest} ({files} files, {size}, {ms} ms)"],
    ),
    (
        "cli.compact_done",
        [
            "合并完成：{before_files} 个文件 / {before_size} → {after_files} 个文件 / {after_size}，剩余 {entries} 条记录，耗时 {ms} 毫秒",
            "コンパクションが完了しました：{before_files} ファイル / {before_size} → {after_files} ファイル / {after_size}、残り {entries} レコード、{ms} ミリ秒",
            "Compaction complete: {before_files} files / {before_size} → {after_files} files / {after_size}, {entries} entries remain, {ms} ms",
        ],
    ),
    ("cli.dump_done", ["已导出 {count} 个键到 {output}", "{count} 個のキーを {output} にエクスポートしました", "Exported {count} keys to {output}"]),
    (
        "cli.load_done",
        ["已导入 {loaded} 个键到 {dir}（文件共 {total} 条，其中 {expired} 条已过期被跳过）", "{loaded} 個のキーを {dir} にインポートしました（ファイル内 {total} 件、うち {expired} 件は期限切れのためスキップ）", "Imported {loaded} keys into {dir} ({total} records in the file, {expired} skipped as already expired)"],
    ),
    ("cli.load_bad_header", ["{file} 不是 StrataDB 的导出文件", "{file} は StrataDB のエクスポートファイルではありません", "{file} is not a StrataDB dump file"]),
    ("cli.load_bad_line", ["导出文件 {file} 第 {line} 行无效", "エクスポートファイル {file} の {line} 行目が不正です", "Dump file {file} has an invalid record on line {line}"]),
    ("cli.load_trailing", ["导出文件 {file} 在结束标记之后还有内容（第 {line} 行）", "エクスポートファイル {file} の終了マーカーの後に余分な内容があります（{line} 行目）", "Dump file {file} has content after the end marker (line {line})"]),
    ("cli.load_checksum", ["导出文件 {file} 的条数或校验和不匹配，内容可能被改动过", "エクスポートファイル {file} の件数またはチェックサムが一致しません。内容が変更された可能性があります", "Dump file {file} fails its count/checksum check; it may have been modified"]),
    ("cli.load_truncated", ["导出文件 {file} 不完整（缺少结束标记）", "エクスポートファイル {file} は不完全です（終了マーカーがありません）", "Dump file {file} is incomplete (the end marker is missing)"]),
    // ───── 帮助 ─────
    ("help.title", ["StrataDB {version} — 基于 LSM 树的持久化键值数据库，兼容 Redis 协议", "StrataDB {version} — LSM ツリーによる永続キーバリューデータベース（Redis プロトコル互換）", "StrataDB {version} — a persistent LSM-tree key-value database that speaks the Redis protocol"]),
    ("help.usage", ["\n用法：stratadb [--lang zh|ja|en] <命令> [选项]", "\n使い方：stratadb [--lang zh|ja|en] <コマンド> [オプション]", "\nUsage: stratadb [--lang zh|ja|en] <command> [options]"]),
    ("help.commands", ["\n命令：", "\nコマンド：", "\nCommands:"]),
    (
        "help.server",
        [
            "  server  [--config 文件] [--port N] [--dir 目录] [--sync always|everysec|never] …\n          启动服务端。任何配置项都可以写成 --<名称> <值>",
            "  server  [--config ファイル] [--port N] [--dir ディレクトリ] [--sync always|everysec|never] …\n          サーバーを起動します。設定項目はすべて --<名前> <値> の形でも指定できます",
            "  server  [--config FILE] [--port N] [--dir DIR] [--sync always|everysec|never] ...\n          Start the server. Every configuration key can be given as --<name> <value>",
        ],
    ),
    (
        "help.cli",
        [
            "  cli     [-h 主机] [-p 端口] [-a 口令] [命令 参数…]\n          客户端：带命令时执行一次，否则进入交互模式",
            "  cli     [-h ホスト] [-p ポート] [-a パスワード] [コマンド 引数…]\n          クライアント：コマンドを付けると 1 回だけ実行し、省略すると対話モードになります",
            "  cli     [-h HOST] [-p PORT] [-a PASSWORD] [COMMAND ARGS...]\n          Client: run one command, or start an interactive session",
        ],
    ),
    (
        "help.bench",
        [
            "  bench   [-h 主机] [-p 端口] [-c 连接数] [-n 请求数] [-d 值大小] [-r 键空间] [-P 流水线] [-t set,get,…] [--csv]\n          压测一个运行中的服务端，报告吞吐与延迟分位数",
            "  bench   [-h ホスト] [-p ポート] [-c 接続数] [-n リクエスト数] [-d 値サイズ] [-r キー空間] [-P パイプライン] [-t set,get,…] [--csv]\n          実行中のサーバーに負荷をかけ、スループットとレイテンシのパーセンタイルを表示します",
            "  bench   [-h HOST] [-p PORT] [-c CLIENTS] [-n REQUESTS] [-d SIZE] [-r KEYSPACE] [-P PIPELINE] [-t set,get,...] [--csv]\n          Load-test a running server; reports throughput and latency percentiles",
        ],
    ),
    (
        "help.backup",
        [
            "  backup  [--dir 数据目录] <目标目录>        离线备份（服务端需已停止）\n  backup  --online [-h -p -a] [名称]        让运行中的服务端做一次在线备份",
            "  backup  [--dir データディレクトリ] <出力先>  オフラインバックアップ（サーバー停止中に実行）\n  backup  --online [-h -p -a] [名前]         実行中のサーバーにオンラインバックアップを依頼",
            "  backup  [--dir DATA_DIR] <DEST_DIR>       Offline backup (the server must be stopped)\n  backup  --online [-h -p -a] [NAME]        Ask a running server for an online backup",
        ],
    ),
    ("help.restore", ["  restore <备份目录> <数据目录>            校验备份并恢复到一个新的数据目录", "  restore <バックアップ> <データディレクトリ>  バックアップを検証し、新しいデータディレクトリに復元", "  restore <BACKUP_DIR> <DATA_DIR>           Verify a backup and restore it into a new data directory"]),
    ("help.verify", ["  verify  [--dir 数据目录]                  检查每一个校验和；发现损坏时退出码为 1", "  verify  [--dir データディレクトリ]          すべてのチェックサムを検証（破損があれば終了コード 1）", "  verify  [--dir DATA_DIR]                  Check every checksum; exits with 1 if corruption is found"]),
    ("help.compact", ["  compact [--dir 数据目录]                  全量合并，清除删除标记、过期的键和旧版本", "  compact [--dir データディレクトリ]          全体をコンパクションし、削除マーカー・期限切れキー・古いバージョンを取り除く", "  compact [--dir DATA_DIR]                  Full compaction: drops tombstones, expired keys and old versions"]),
    ("help.dump", ["  dump    [--dir 数据目录] [-o 文件]        导出为可移植的 JSON Lines（默认写到标准输出）", "  dump    [--dir データディレクトリ] [-o ファイル]  移植可能な JSON Lines 形式でエクスポート（既定は標準出力）", "  dump    [--dir DATA_DIR] [-o FILE]        Export as portable JSON Lines (stdout by default)"]),
    ("help.load", ["  load    [--dir 数据目录] [--replace] <文件>  导入 dump 的输出；--replace 先清空", "  load    [--dir データディレクトリ] [--replace] <ファイル>  dump の出力をインポート（--replace で先に全削除）", "  load    [--dir DATA_DIR] [--replace] <FILE>  Import a dump; --replace clears the database first"]),
    ("help.stats", ["  stats   [--dir 数据目录]                  显示键数量、各层文件和磁盘占用", "  stats   [--dir データディレクトリ]          キー数、各レベルのファイル、ディスク使用量を表示", "  stats   [--dir DATA_DIR]                  Show key counts, per-level files and disk usage"]),
    ("help.version", ["  version                                   显示版本", "  version                                   バージョンを表示", "  version                                   Print the version"]),
    ("help.global", ["\n通用：", "\n共通：", "\nGeneral:"]),
    (
        "help.lang",
        [
            "  --lang zh|ja|en   界面语言。未指定时依次看 STRATADB_LANG、系统语言环境，默认中文",
            "  --lang zh|ja|en   表示言語。省略時は STRATADB_LANG、システムのロケールの順に参照し、既定は中国語です",
            "  --lang zh|ja|en   Interface language. Falls back to STRATADB_LANG, then the system locale, then Chinese",
        ],
    ),
    (
        "help.env",
        [
            "  环境变量：STRATADB_<配置项>（如 STRATADB_PORT、STRATADB_REQUIREPASS）、STRATADB_DIR、STRATADB_PASSWORD（客户端口令）",
            "  環境変数：STRATADB_<設定項目>（例：STRATADB_PORT、STRATADB_REQUIREPASS）、STRATADB_DIR、STRATADB_PASSWORD（クライアント用パスワード）",
            "  Environment: STRATADB_<KEY> (for example STRATADB_PORT, STRATADB_REQUIREPASS), STRATADB_DIR, STRATADB_PASSWORD (client password)",
        ],
    ),
    ("help.more", ["\n完整的配置项与命令列表见 README.md。", "\n設定項目とコマンドの一覧は README.md を参照してください。", "\nSee README.md for the full list of configuration keys and commands."]),
    // ───── 运维日志 ─────
    ("log.starting", ["StrataDB {version} 正在启动（进程号 {pid}）", "StrataDB {version} を起動しています（PID {pid}）", "StrataDB {version} starting (pid {pid})"]),
    ("log.fresh", ["数据目录 {dir} 是空的，已创建新数据库", "データディレクトリ {dir} は空のため、新しいデータベースを作成しました", "Data directory {dir} was empty; created a new database"]),
    (
        "log.recovered",
        [
            "恢复完成：{tables} 个表文件，回放了 {wals} 个日志文件中的 {records} 条记录，耗时 {ms} 毫秒",
            "リカバリが完了しました：テーブルファイル {tables} 個、ログファイル {wals} 個から {records} レコードを再生、{ms} ミリ秒",
            "Recovery complete: {tables} table files, replayed {records} records from {wals} log files in {ms} ms",
        ],
    ),
    (
        "log.torn_tail",
        [
            "日志末尾有 {bytes} 字节是上次崩溃时没写完的记录，已丢弃（这些写入从未被确认）",
            "ログ末尾の {bytes} バイトは前回のクラッシュで書きかけになったレコードのため破棄しました（これらの書き込みは確認応答を返していません）",
            "Discarded {bytes} bytes at the end of the log: a record left half-written by the last crash (those writes were never acknowledged)",
        ],
    ),
    (
        "log.salvaged",
        [
            "抢救模式：日志中有损坏，已丢弃损坏点之后的 {bytes} 字节。部分已确认的写入可能丢失！",
            "サルベージモード：ログに破損があり、破損箇所以降の {bytes} バイトを破棄しました。確認済みの書き込みの一部が失われた可能性があります！",
            "Salvage mode: the log was corrupt; discarded {bytes} bytes after the damage. Some acknowledged writes may have been lost!",
        ],
    ),
    ("log.listening_resp", ["Redis 协议（RESP）服务监听于 {addr}", "Redis プロトコル（RESP）を {addr} で待ち受けています", "Redis protocol (RESP) listening on {addr}"]),
    ("log.listening_admin", ["管理界面：http://{addr}/", "管理画面：http://{addr}/", "Admin UI: http://{addr}/"]),
    ("log.admin_token_is_password", ["管理界面的令牌就是 requirepass 设置的口令", "管理画面のトークンは requirepass で設定したパスワードと同じです", "The admin token is the password set with requirepass"]),
    (
        "log.admin_token_created",
        [
            "已生成管理令牌并保存到 {path}（只显示这一次）：{token}",
            "管理用トークンを生成し、{path} に保存しました（表示はこの 1 回のみ）：{token}",
            "Generated an admin token and saved it to {path} (shown only this once): {token}",
        ],
    ),
    ("log.admin_token_file", ["管理令牌保存在 {path}", "管理用トークンは {path} に保存されています", "The admin token is stored in {path}"]),
    (
        "log.no_password",
        [
            "未设置 requirepass：本机上的任何程序都可以读写数据。对外提供服务前请设置口令。",
            "requirepass が設定されていません：このマシン上のどのプログラムからでも読み書きできます。外部に公開する前にパスワードを設定してください。",
            "requirepass is not set: any program on this machine can read and write the data. Set a password before exposing the server.",
        ],
    ),
    ("log.ready", ["就绪，可以接受连接（落盘策略：{sync}）", "準備完了、接続を受け付けます（同期ポリシー：{sync}）", "Ready to accept connections (sync policy: {sync})"]),
    ("log.bg_error", ["后台任务 {task} 失败，稍后重试：{detail}", "バックグラウンドタスク {task} が失敗しました。後で再試行します：{detail}", "Background task {task} failed and will be retried: {detail}"]),
    (
        "log.shutdown_begin",
        ["收到停止信号：不再接受新连接，等待进行中的命令完成（最多 {grace} 秒）", "停止シグナルを受信しました：新しい接続の受け付けを止め、実行中のコマンドの完了を待ちます（最大 {grace} 秒）", "Stop signal received: no longer accepting connections, waiting for in-flight commands (up to {grace} s)"],
    ),
    ("log.shutdown_forced", ["等待超时，强制断开了 {count} 个连接", "待ち時間を超えたため、{count} 件の接続を強制的に切断しました", "Grace period expired; forcibly closed {count} connections"]),
    ("log.shutdown_done", ["日志已落盘，已安全退出", "ログをディスクに書き出し、安全に終了しました", "Log synced to disk; shut down cleanly"]),
    ("log.shutdown_failed", ["退出时落盘失败：{detail}", "終了時のディスク書き出しに失敗しました：{detail}", "Failed to sync on shutdown: {detail}"]),
    // ───── 校验与统计 ─────
    (
        "verify.summary",
        [
            "{dir}：检查了 {tables} 个表文件、{blocks} 个数据块、{entries} 条记录（{size}），耗时 {ms} 毫秒",
            "{dir}：テーブルファイル {tables} 個、ブロック {blocks} 個、レコード {entries} 件（{size}）を検証しました（{ms} ミリ秒）",
            "{dir}: checked {tables} table files, {blocks} blocks, {entries} entries ({size}) in {ms} ms",
        ],
    ),
    ("verify.wal", ["预写日志：{files} 个文件，{records} 条完好的记录", "先行書き込みログ：{files} ファイル、正常なレコード {records} 件", "Write-ahead log: {files} files, {records} intact records"]),
    (
        "verify.torn_tail",
        ["提示：日志末尾有 {bytes} 字节没写完（崩溃所致，下次启动时会被丢弃，不算损坏）", "注意：ログ末尾に書きかけのデータが {bytes} バイトあります（クラッシュによるもので、次回起動時に破棄されます。破損ではありません）", "Note: {bytes} bytes at the end of the log are a half-written record (from a crash; dropped on next start, not corruption)"],
    ),
    ("verify.ok", ["一切完好：所有校验和都通过。", "問題なし：すべてのチェックサムが一致しました。", "All good: every checksum passed."]),
    ("verify.problem", ["  问题：{detail}", "  問題：{detail}", "  Problem: {detail}"]),
    ("verify.failed", ["发现 {count} 处问题。", "{count} 件の問題が見つかりました。", "Found {count} problem(s)."]),
    ("stats.title", ["数据目录 {dir}", "データディレクトリ {dir}", "Data directory {dir}"]),
    ("stats.keys", ["存活的键：{live} 个（其中 {ttl} 个带过期时间），键值共 {size}", "有効なキー：{live} 個（うち {ttl} 個は有効期限付き）、キーと値の合計 {size}", "Live keys: {live} ({ttl} with a TTL), {size} of keys and values"]),
    ("stats.disk", ["磁盘占用：{size}；{files} 个表文件，{entries} 条记录；最新序列号 {seq}", "ディスク使用量：{size}、テーブルファイル {files} 個、レコード {entries} 件、最新シーケンス番号 {seq}", "Disk usage: {size}; {files} table files, {entries} entries; latest sequence {seq}"]),
    ("stats.levels_header", ["  层   文件数          大小        记录数", "  レベル ファイル数      サイズ    レコード数", "  Lvl  Files          Size       Entries"]),
    ("stats.recovery", ["本次打开回放了 {records} 条日志记录，耗时 {ms} 毫秒", "今回のオープンではログレコード {records} 件を再生しました（{ms} ミリ秒）", "This open replayed {records} log records in {ms} ms"]),
    // ───── 压测 ─────
    (
        "bench.header",
        [
            "压测 {addr}：{clients} 个连接，每项 {requests} 次请求，值 {size} 字节，键空间 {keyspace}，流水线 {pipeline}",
            "{addr} をベンチマーク：接続 {clients}、各テスト {requests} リクエスト、値 {size} バイト、キー空間 {keyspace}、パイプライン {pipeline}",
            "Benchmarking {addr}: {clients} clients, {requests} requests per test, {size}-byte values, keyspace {keyspace}, pipeline {pipeline}",
        ],
    ),
    ("bench.col_test", ["测试项", "テスト", "test"]),
    ("bench.col_ops", ["请求/秒", "リクエスト/秒", "requests/s"]),
    ("bench.col_errors", ["错误", "エラー", "errors"]),
    ("bench.pipeline_note", ["注：延迟按一次往返（{pipeline} 条命令的批次）统计。", "注：レイテンシは 1 往復（{pipeline} コマンドのバッチ）単位で計測しています。", "Note: latency is measured per round trip (a batch of {pipeline} commands)."]),
    ("bench.too_few_requests", ["请求数不能少于连接数", "リクエスト数を接続数より少なくすることはできません", "The number of requests must not be smaller than the number of clients"]),
    ("bench.unknown_test", ["未知的测试项 {test}（可选：{known}）", "不明なテストです：{test}（指定できるのは {known}）", "Unknown test {test} (available: {known})"]),
    // ───── 管理接口 ─────
    ("api.unauthorized", ["需要有效的访问令牌", "有効なアクセストークンが必要です", "A valid access token is required"]),
    ("api.rate_limited", ["失败次数过多，请一分钟后再试", "失敗回数が多すぎます。1 分後にもう一度お試しください", "Too many failed attempts; try again in a minute"]),
    ("api.forbidden_host", ["不允许通过这个主机名访问", "このホスト名でのアクセスは許可されていません", "Access through this host name is not allowed"]),
    ("api.not_found", ["没有这个接口", "この API は存在しません", "No such endpoint"]),
    ("api.method_not_allowed", ["这个接口不支持该请求方法", "この API ではそのメソッドは使えません", "Method not allowed for this endpoint"]),
    ("api.bad_request", ["请求格式不正确", "リクエストの形式が正しくありません", "Malformed request"]),
    ("api.bad_json", ["请求体不是有效的 JSON 对象", "リクエストボディが有効な JSON オブジェクトではありません", "The request body is not a valid JSON object"]),
    ("api.need_json", ["请求体必须是 application/json", "リクエストボディは application/json で送ってください", "The request body must be application/json"]),
    ("api.bad_param", ["参数 {name} 缺失或无效", "パラメーター {name} がないか、値が不正です", "Parameter {name} is missing or invalid"]),
    ("api.body_too_large", ["请求体太大", "リクエストボディが大きすぎます", "The request body is too large"]),
    ("api.header_too_large", ["请求头太大", "リクエストヘッダーが大きすぎます", "The request headers are too large"]),
    ("api.timeout", ["读取请求超时", "リクエストの読み取りがタイムアウトしました", "Timed out reading the request"]),
    ("api.no_chunked", ["不支持分块传输编码", "チャンク転送エンコーディングには対応していません", "Chunked transfer encoding is not supported"]),
    ("api.busy", ["管理连接过多，请稍后再试", "管理用の接続が多すぎます。しばらくしてからお試しください", "Too many admin connections; try again shortly"]),
    ("api.internal", ["服务器内部错误", "サーバー内部でエラーが発生しました", "Internal server error"]),
    ("api.key_not_found", ["键不存在（可能已被删除或已过期）", "キーが存在しません（削除されたか、期限切れの可能性があります）", "The key does not exist (it may have been deleted or expired)"]),
    ("api.key_exists", ["键已经存在", "そのキーは既に存在します", "The key already exists"]),
    ("api.key_too_large", ["键太长（最多 {max} 字节）", "キーが長すぎます（最大 {max} バイト）", "The key is too long (at most {max} bytes)"]),
    ("api.value_too_large", ["值太大（最多 {max}）", "値が大きすぎます（最大 {max}）", "The value is too large (at most {max})"]),
    ("api.bad_quotes", ["命令里的引号不配对", "コマンドの引用符が閉じられていません", "Unbalanced quotes in the command"]),
    ("api.empty_command", ["命令为空", "コマンドが空です", "The command is empty"]),
];
