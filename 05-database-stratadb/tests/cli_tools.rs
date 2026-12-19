//! 命令行：语言选择、用法错误、客户端、离线工具（备份 / 恢复 / 校验 / 合并 / 导出 / 导入 / 统计）、
//! 压测，以及真实进程在“文件写不进去”（磁盘写满的等价物）时的表现。

mod common;
use common::*;
use std::io::Write;
use std::process::{Command, Stdio};
use stratadb::engine::testutil::TempDir;
use stratadb::server::resp::Reply;

#[test]
fn language_selection_and_usage_errors() {
    // --lang、STRATADB_LANG、系统语言环境、默认中文
    let (code, out, _) = run_cli(&["help"], &[]);
    assert_eq!(code, 0);
    assert!(out.contains("用法：stratadb"), "默认应为中文：{out}");
    let (_, out, _) = run_cli(&["--lang", "ja", "help"], &[]);
    assert!(out.contains("使い方：stratadb"));
    let (_, out, _) = run_cli(&["help", "--lang=en"], &[]);
    assert!(out.contains("Usage: stratadb"));
    let (_, out, _) = run_cli(&["help"], &[("STRATADB_LANG", "en")]);
    assert!(out.contains("Usage: stratadb"));
    let (_, out, _) = run_cli(&["help"], &[("LANG", "ja_JP.UTF-8")]);
    assert!(out.contains("使い方"));
    let (_, out, _) = run_cli(&["help"], &[("LANG", "ja_JP.UTF-8"), ("STRATADB_LANG", "zh")]);
    assert!(out.contains("用法"));
    let (_, out, _) = run_cli(&["--lang", "en", "help"], &[("STRATADB_LANG", "ja")]);
    assert!(out.contains("Usage"));
    let (_, out, _) = run_cli(&["help"], &[("LANG", "fr_FR.UTF-8")]);
    assert!(out.contains("用法"), "不支持的系统语言回退到中文");
    let (code, _, err) = run_cli(&["--lang", "xx", "help"], &[]);
    assert_eq!(code, 2);
    assert!(err.contains("xx"));
    let (code, _, err) = run_cli(&["help"], &[("STRATADB_LANG", "klingon")]);
    assert_eq!(code, 2);
    assert!(err.contains("klingon"));
    // 帮助里列出了全部子命令
    let (_, out, _) = run_cli(&["--lang", "en", "help"], &[]);
    for sub in ["server", "cli", "bench", "backup", "restore", "verify", "compact", "dump", "load", "stats", "version"] {
        assert!(out.contains(&format!("  {sub}")), "帮助里缺少 {sub}");
    }
    let (code, out, _) = run_cli(&["version"], &[]);
    assert_eq!((code, out.trim()), (0, concat!("stratadb ", env!("CARGO_PKG_VERSION"))));
    // 用法错误：退出码 2，三种语言都有提示
    let (code, _, _) = run_cli(&[], &[]);
    assert_eq!(code, 2);
    for (lang, needle) in [("zh", "未知的命令"), ("ja", "不明なコマンド"), ("en", "Unknown command")] {
        let (code, _, err) = run_cli(&["--lang", lang, "frobnicate"], &[]);
        assert_eq!(code, 2);
        assert!(err.contains(needle) && err.contains("frobnicate"), "{err}");
    }
    for (lang, needle) in [("zh", "未知的选项"), ("ja", "不明なオプション"), ("en", "Unknown option")] {
        let (code, _, err) = run_cli(&["--lang", lang, "verify", "--bogus"], &[]);
        assert_eq!(code, 2, "{err}");
        assert!(err.contains(needle) && err.contains("--bogus"), "{err}");
    }
    let (code, _, err) = run_cli(&["--lang", "en", "server", "--port", "99999"], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("--port") && err.contains("99999"), "{err}");
    let (code, _, err) = run_cli(&["--lang", "en", "server", "--config", "/nonexistent/x.conf"], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("/nonexistent/x.conf"));
    let (code, _, err) = run_cli(&["--lang", "en", "restore", "only-one"], &[]);
    assert_eq!(code, 2);
    assert!(err.contains("Missing argument"));
    let (code, _, err) = run_cli(&["--lang", "en", "bench", "--clients", "0"], &[]);
    assert_eq!(code, 2);
    assert!(err.contains("--clients"));
    // 离线工具不会悄悄新建数据库
    let t = TempDir::new("cli-nodb");
    for sub in ["stats", "compact", "dump"] {
        let (code, _, err) = run_cli(&["--lang", "en", sub, "--dir", &t.path().join("nope").display().to_string()], &[]);
        assert_eq!(code, 1, "{sub}");
        assert!(err.contains("is not a StrataDB data directory"), "{sub}: {err}");
        assert!(!t.path().join("nope").exists());
    }
    let (code, _, err) = run_cli(&["--lang", "en", "cli", "-p", "1", "PING"], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("Cannot connect to 127.0.0.1:1"), "{err}");
}

#[test]
fn config_file_env_and_flag_precedence() {
    let t = TempDir::new("cli-config");
    let conf = t.path().join("stratadb.conf");
    std::fs::write(&conf, "# 示例\nmaxclients = 77\nsync = everysec\nslowlog-max-len = 5\ntimeout = 0\n").unwrap();
    let s = Server::start_with(ServerOpts {
        env: vec![("STRATADB_MAXCLIENTS".into(), "88".into()), ("STRATADB_SLOWLOG_MAX_LEN".into(), "6".into())],
        ..opts(&["--config", &conf.display().to_string(), "--slowlog-max-len", "7"])
    })
    .unwrap();
    let mut c = s.client();
    assert_eq!(c.cmd(&["CONFIG", "GET", "maxclients"]).unwrap(), arr(&["maxclients", "88"]), "环境变量覆盖配置文件");
    assert_eq!(c.cmd(&["CONFIG", "GET", "slowlog-max-len"]).unwrap(), arr(&["slowlog-max-len", "7"]), "命令行覆盖环境变量");
    assert_eq!(c.cmd(&["CONFIG", "GET", "sync"]).unwrap(), arr(&["sync", "everysec"]));
    drop(s);
    // 配置文件出错时指出文件和行号，并且用所选语言
    std::fs::write(&conf, "maxclients = 77\nsync = whenever\n").unwrap();
    for (lang, needle) in [("zh", "第 2 行"), ("ja", "2 行目"), ("en", "line 2")] {
        let (code, _, err) = run_cli(&["--lang", lang, "server", "--config", &conf.display().to_string()], &[]);
        assert_eq!(code, 1);
        assert!(err.contains(needle) && err.contains("whenever") && err.contains("stratadb.conf"), "{lang}: {err}");
    }
    let (code, _, err) = run_cli(&["--lang", "en", "server"], &[("STRATADB_PORT", "notaport")]);
    assert_eq!(code, 1);
    assert!(err.contains("STRATADB_PORT") && err.contains("notaport"), "{err}");
    // 仓库里的示例配置文件必须是有效的
    let sample = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("stratadb.conf.example");
    let mut cfg = stratadb::config::Config::default();
    cfg.load_file(&sample).unwrap();
    cfg.validate().unwrap();
}

#[test]
fn interactive_client_and_one_shot_commands() {
    let s = Server::start(&[]);
    let port = s.resp.rsplit(':').next().unwrap().to_string();
    let (code, out, _) = run_cli(&["cli", "-p", &port, "SET", "greeting", "hello world"], &[]);
    assert_eq!((code, out.trim()), (0, "OK"));
    let (code, out, _) = run_cli(&["cli", "-p", &port, "GET", "greeting"], &[]);
    assert_eq!((code, out.trim()), (0, "\"hello world\""));
    // 参数里的负数和以 -- 开头的内容原样传给服务端
    let (_, out, _) = run_cli(&["cli", "-p", &port, "GETRANGE", "greeting", "0", "-7"], &[]);
    assert_eq!(out.trim(), "\"hello\"");
    let (_, out, _) = run_cli(&["cli", "-p", &port, "SET", "--lang", "ja"], &[]);
    assert_eq!(out.trim(), "OK");
    let (_, out, _) = run_cli(&["cli", "-p", &port, "GET", "--lang"], &[]);
    assert_eq!(out.trim(), "\"ja\"");
    // 错误应答：退出码 1
    let (code, out, _) = run_cli(&["cli", "-p", &port, "INCR", "greeting"], &[]);
    assert_eq!(code, 1);
    assert!(out.contains("(error) ERR value is not an integer"));
    // 交互模式（管道输入）
    let mut child = Command::new(BIN).args(["cli", "-p", &port]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.as_mut().unwrap().write_all(b"SET k \"quoted value\"\n\nMGET k nope\n\"unbalanced\nINCR counter\nkeys *\nquit\nSET after-quit 1\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0));
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(text.contains("OK\n1) \"quoted value\"\n2) (nil)\n"), "{text}");
    assert!(text.contains("引号不配对"));
    assert!(text.contains("(integer) 1"));
    assert_eq!(s.client().cmd(&["EXISTS", "after-quit"]).unwrap(), Reply::Int(0));
    // 带口令：-a 和环境变量
    let p = Server::start_with(ServerOpts { env: vec![("STRATADB_REQUIREPASS".into(), "a-long-password-123".into())], ..opts(&[]) }).unwrap();
    let pport = p.resp.rsplit(':').next().unwrap().to_string();
    let (code, out, _) = run_cli(&["cli", "-p", &pport, "PING"], &[]);
    assert_eq!(code, 1);
    assert!(out.contains("NOAUTH"));
    let (code, out, _) = run_cli(&["cli", "-p", &pport, "-a", "a-long-password-123", "PING"], &[]);
    assert_eq!((code, out.trim()), (0, "PONG"));
    let (code, out, _) = run_cli(&["cli", "-p", &pport, "PING"], &[("STRATADB_PASSWORD", "a-long-password-123")]);
    assert_eq!((code, out.trim()), (0, "PONG"));
    let (code, _, err) = run_cli(&["--lang", "en", "cli", "-p", &pport, "-a", "wrong", "PING"], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("Authentication failed"));
    // 压测工具
    let (code, out, err) = run_cli(&["--lang", "en", "bench", "-p", &port, "-n", "3000", "-c", "8", "-t", "set,get,incr,mset,setex,del,mixed", "-P", "4", "--csv"], &[]);
    assert_eq!(code, 0, "{err}");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 8);
    for l in &lines[1..] {
        let f: Vec<&str> = l.split(',').collect();
        assert_eq!(f.len(), 9);
        assert_eq!(f[1], "3000");
        assert_eq!(f[2], "0", "压测不应出现错误应答：{l}");
        assert!(f[4].parse::<f64>().unwrap() > 100.0);
    }
    let (code, out, _) = run_cli(&["--lang", "ja", "bench", "-p", &port, "-n", "500", "-c", "4", "-t", "get"], &[]);
    assert_eq!(code, 0);
    assert!(out.contains("ベンチマーク") && out.contains("リクエスト/秒"));
    let (code, _, err) = run_cli(&["--lang", "en", "bench", "-p", &port, "-t", "nope"], &[]);
    assert_eq!(code, 2);
    assert!(err.contains("Unknown test nope"));
}

#[test]
fn offline_tools_backup_restore_verify_compact_dump_load_stats() {
    let t = TempDir::new("cli-tools");
    let dir = t.path().join("data");
    let d = dir.display().to_string();
    let mut s = Server::start_in(&dir, &["--sync", "never", "--memtable-size", "64kb"]);
    let mut c = s.client();
    let mut cmds = Vec::new();
    for i in 0..5000 {
        cmds.push(vec![b"SET".to_vec(), format!("key:{i:05}").into_bytes(), format!("value {i} {}", "z".repeat(i % 50)).into_bytes()]);
    }
    c.pipeline(&cmds).unwrap();
    c.command(&[b"SET".to_vec(), vec![0, 255, 10, 13, b'"'], (0..=255u8).collect()]).unwrap();
    c.cmd(&["SET", "with-ttl", "t", "EX", "100000"]).unwrap();
    c.cmd(&["SET", "soon-gone", "t", "PX", "300"]).unwrap();
    for i in 0..2000 {
        c.send(&[b"DEL".to_vec(), format!("key:{i:05}").into_bytes()]).unwrap();
    }
    for _ in 0..2000 {
        c.read_reply().unwrap();
    }
    // 服务端运行时离线工具被锁挡住（三种语言）
    for (lang, needle) in [("zh", "正被另一个进程使用"), ("ja", "別のプロセス"), ("en", "in use by another process")] {
        let (code, _, err) = run_cli(&["--lang", lang, "verify", "--dir", &d], &[]);
        assert_eq!(code, 1);
        assert!(err.contains(needle), "{err}");
    }
    // 在线备份
    let port = s.resp.rsplit(':').next().unwrap().to_string();
    let (code, out, err) = run_cli(&["--lang", "en", "backup", "--online", "-p", &port, "online-1"], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("Online backup complete: online-1"));
    let online_dir = t.path().join("backups").join("online-1");
    assert!(online_dir.join("CURRENT").exists());
    let (code, out, _) = run_cli(&["--lang", "en", "backup", "--online", "-p", &port, "online-1"], &[]);
    assert_eq!(code, 1);
    assert!(out.is_empty());
    drop(c);
    assert_eq!(s.terminate(), Some(0));
    std::thread::sleep(std::time::Duration::from_millis(350)); // 让 soon-gone 过期

    // verify
    let (code, out, err) = run_cli(&["--lang", "en", "verify", "--dir", &d], &[]);
    assert_eq!(code, 0, "{out}{err}");
    assert!(out.contains("All good: every checksum passed."));
    let (_, out, _) = run_cli(&["--lang", "zh", "verify", "--dir", &d], &[]);
    assert!(out.contains("一切完好"));
    let (_, out, _) = run_cli(&["--lang", "ja", "verify", "--dir", &d], &[]);
    assert!(out.contains("問題なし"));

    // stats
    let (code, out, _) = run_cli(&["--lang", "en", "stats", "--dir", &d], &[]);
    assert_eq!(code, 0);
    assert!(out.contains("Live keys: 3002 (1 with a TTL)"), "{out}");

    // dump（到文件与到标准输出）
    let dump = t.path().join("dump.jsonl");
    let (code, _, err) = run_cli(&["--lang", "en", "dump", "--dir", &d, "-o", &dump.display().to_string()], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(err.contains("Exported 3002 keys"));
    let text = std::fs::read_to_string(&dump).unwrap();
    assert_eq!(text.lines().count(), 3004);
    assert!(text.lines().next().unwrap().contains("\"stratadb_dump\":1"));
    assert!(text.lines().last().unwrap().contains("\"count\":3002"));
    let (code, out, _) = run_cli(&["dump", "--dir", &d], &[]);
    assert_eq!(code, 0);
    assert_eq!(out.lines().count(), 3004);
    // 写不进去（/dev/full）时报错而不是假装成功
    if std::path::Path::new("/dev/full").exists() {
        let (code, _, err) = run_cli(&["--lang", "en", "dump", "--dir", &d, "-o", "/dev/full"], &[]);
        assert_eq!(code, 1, "写满的设备上导出必须失败");
        assert!(err.contains("/dev/full"), "{err}");
    }

    // load 到一个新目录
    let d2 = t.path().join("loaded").display().to_string();
    let (code, out, err) = run_cli(&["--lang", "en", "load", "--dir", &d2, &dump.display().to_string()], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("Imported 3002 keys"), "{out}");
    let s2 = Server::start_in(std::path::Path::new(&d2), &[]);
    let mut c2 = s2.client();
    assert_eq!(c2.cmd(&["DBSIZE"]).unwrap(), Reply::Int(3002));
    assert_eq!(c2.cmd(&["GET", "key:04999"]).unwrap(), b(&format!("value 4999 {}", "z".repeat(4999 % 50))));
    assert_eq!(c2.cmd(&["GET", "key:00000"]).unwrap(), Reply::Nil);
    assert_eq!(c2.command(&[b"GET".to_vec(), vec![0, 255, 10, 13, b'"']]).unwrap(), Reply::Bulk((0..=255u8).collect()));
    assert!(matches!(c2.cmd(&["TTL", "with-ttl"]).unwrap(), Reply::Int(n) if n > 99_000), "导入保留过期时间");
    drop(c2);
    drop(s2);
    // --replace 先清空；不带则合并
    std::fs::write(
        t.path().join("small.jsonl"),
        "{\"stratadb_dump\":1}\n{\"k\":\"b25seQ==\",\"v\":\"MQ==\",\"x\":0}\n{\"k\":\"b2xk\",\"v\":\"MQ==\",\"x\":1000}\n{\"end\":true,\"count\":2,\"crc32c\":0}\n",
    )
    .unwrap();
    let (code, _, err) = run_cli(&["--lang", "en", "load", "--dir", &d2, &t.path().join("small.jsonl").display().to_string()], &[]);
    assert_eq!(code, 1, "校验和不对的文件必须被拒绝");
    assert!(err.contains("checksum"), "{err}");
    // 损坏 / 截断 / 被改动的导出文件：一个字节都不导入
    let lines: Vec<&str> = text.lines().collect();
    let variants: Vec<(String, &str)> = vec![
        (lines[..lines.len() - 1].join("\n"), "incomplete"),
        (lines[1..].join("\n"), "not a StrataDB dump"),
        (text.replacen("\"x\":0", "\"x\":5", 1), "checksum"),
        (
            {
                let mut l = lines.clone();
                l.remove(10);
                l.join("\n")
            },
            "checksum",
        ),
        (
            {
                let mut l = lines.clone();
                l[20] = "{\"k\":\"!!!\",\"v\":\"\"}";
                l.join("\n")
            },
            "line 21",
        ),
        (format!("{text}{{\"k\":\"YQ==\",\"v\":\"YQ==\",\"x\":0}}\n"), "after the end marker"),
        (String::from_utf8_lossy(&text.as_bytes()[..text.len() / 2]).to_string(), "line"),
    ];
    let d3 = t.path().join("rejected").display().to_string();
    for (content, needle) in variants {
        let f = t.path().join("bad.jsonl");
        std::fs::write(&f, content).unwrap();
        let (code, _, err) = run_cli(&["--lang", "en", "load", "--dir", &d3, &f.display().to_string()], &[]);
        assert_eq!(code, 1, "{needle}: {err}");
        assert!(err.contains(needle), "期望 {needle:?}：{err}");
        assert!(!std::path::Path::new(&d3).exists(), "校验失败时不能创建数据库");
    }
    let (code, _, err) = run_cli(&["--lang", "en", "load", "--dir", &d3, "/nonexistent.jsonl"], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("/nonexistent.jsonl"));

    // compact：清掉 2000 个删除标记和旧版本
    let (code, out, err) = run_cli(&["--lang", "en", "compact", "--dir", &d], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("3002 entries remain"), "{out}");

    // backup → 破坏源库 → restore
    let bk = t.path().join("offline-bk").display().to_string();
    let (code, out, err) = run_cli(&["--lang", "en", "backup", "--dir", &d, &bk], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("Backup complete"));
    let (code, _, err) = run_cli(&["--lang", "en", "backup", "--dir", &d, &bk], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("not empty"), "{err}");
    let (code, _, _) = run_cli(&["verify", "--dir", &bk], &[]);
    assert_eq!(code, 0);
    // 把源库的一个表文件弄坏：verify 以退出码 1 报告，服务端拒绝启动
    let sst = std::fs::read_dir(&dir).unwrap().flatten().find(|e| e.file_name().to_string_lossy().ends_with(".sst")).unwrap().path();
    let mut bytes = std::fs::read(&sst).unwrap();
    let mid = bytes.len() / 2;
    bytes[mid] ^= 0x01;
    std::fs::write(&sst, &bytes).unwrap();
    for (lang, needle) in [("zh", "数据损坏"), ("ja", "データ破損"), ("en", "Corruption")] {
        let (code, out, err) = run_cli(&["--lang", lang, "verify", "--dir", &d], &[]);
        assert_eq!(code, 1, "{out}{err}");
        assert!(err.contains(needle), "{lang}: {err}");
    }
    let restored = t.path().join("restored").display().to_string();
    let (code, out, err) = run_cli(&["--lang", "en", "restore", &bk, &restored], &[]);
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("Restored"));
    let (code, _, err) = run_cli(&["--lang", "en", "restore", &bk, &restored], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("not empty"));
    let s3 = Server::start_in(std::path::Path::new(&restored), &[]);
    assert_eq!(s3.client().cmd(&["DBSIZE"]).unwrap(), Reply::Int(3002));
    drop(s3);
    // 在线备份同样可以恢复，内容是备份那一刻的状态（soon-gone 当时还在，现在已过期）
    let restored2 = t.path().join("restored2").display().to_string();
    let (code, _, err) = run_cli(&["restore", &online_dir.display().to_string(), &restored2], &[]);
    assert_eq!(code, 0, "{err}");
    let s4 = Server::start_in(std::path::Path::new(&restored2), &[]);
    assert_eq!(s4.client().cmd(&["DBSIZE"]).unwrap(), Reply::Int(3002));
    drop(s4);
    // 从损坏的目录恢复被拒绝
    let (code, _, err) = run_cli(&["--lang", "en", "restore", &d, &t.path().join("from-broken").display().to_string()], &[]);
    assert_eq!(code, 1);
    assert!(err.contains("Corruption"), "{err}");
    assert!(!t.path().join("from-broken").exists());
}

/// 用 `ulimit -f` 限制单个文件的大小，让真实的服务端进程在写 WAL / 表文件时得到 EFBIG——
/// 效果等同于磁盘写满。要求：不崩溃、不 panic，写入返回错误，已确认的数据都还在，读取照常，重启后完好。
#[test]
fn real_process_survives_file_size_limit_like_a_full_disk() {
    let t = TempDir::new("cli-efbig");
    let dir = t.path().join("data");
    // 512 个 512 字节的块 = 256 KB 的单文件上限；内存表 1 MB，所以 WAL 会先撞到上限
    let mut s = Server::start_with(ServerOpts { dir: Some(dir.clone()), shell_prefix: Some("ulimit -f 512;".into()), ..opts(&["--sync", "always", "--memtable-size", "1mb"]) }).unwrap();
    let mut c = s.client();
    let mut acked = Vec::new();
    let mut failed = 0;
    let value = "v".repeat(1000);
    for i in 0..600 {
        match c.cmd(&["SET", &format!("k{i:04}"), &value]) {
            Ok(Reply::Simple(_)) => acked.push(i),
            Ok(Reply::Error(e)) => {
                failed += 1;
                assert!(e.starts_with("ERR") || e.starts_with("READONLY"), "{e}");
            }
            other => panic!("第 {i} 次写入：{other:?}（服务端日志：\n{}）", s.log_text()),
        }
    }
    assert!(acked.len() > 100, "上限之前的写入应当成功（成功 {}）", acked.len());
    assert!(failed > 100, "超过文件大小上限后写入应当失败（失败 {failed}）");
    // 进程还活着，读取照常，已确认的数据都在
    assert!(s.child.as_mut().unwrap().try_wait().unwrap().is_none(), "服务端不应退出\n{}", s.log_text());
    for i in &acked {
        assert_eq!(c.cmd(&["GET", &format!("k{i:04}")]).unwrap(), b(&value));
    }
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(acked.len() as i64));
    assert!(!s.log_text().contains("panicked"));
    let health = http(&s.admin, "GET", "/health", None, None, &[]);
    assert!(health.status == 200 || health.status == 503);
    drop(c);
    s.kill9();
    // 不带限制重启：已确认的数据完好，可以继续写
    assert!(stratadb::engine::verify_dir(&dir).unwrap().ok());
    let s2 = Server::start_in(&dir, &[]);
    let mut c = s2.client();
    for i in &acked {
        assert_eq!(c.cmd(&["GET", &format!("k{i:04}")]).unwrap(), b(&value), "k{i:04}");
    }
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(acked.len() as i64), "被拒绝的写入不能在重启后冒出来");
    assert_eq!(c.cmd(&["SET", "after", "ok"]).unwrap(), Reply::ok());
}
