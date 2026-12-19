//! `stratadb server`：加载配置、打开数据库、启动监听、等待信号后优雅停机。

use super::args;
use crate::admin::Admin;
use crate::config::{Config, KEYS};
use crate::engine::Db;
use crate::i18n::{Error, Result};
use crate::server::{log, Listener, Shared};
use crate::tr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// 读取或生成管理令牌。没有设置 requirepass 时，令牌保存在数据目录的 `admin.token`（权限 0600）。
fn admin_token(cfg: &Config) -> Result<(String, bool)> {
    if let Some(p) = &cfg.requirepass {
        return Ok((p.clone(), false));
    }
    let path = cfg.dir.join("admin.token");
    if let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim().to_string();
        if t.len() >= 32 {
            return Ok((t, false));
        }
    }
    let mut raw = [0u8; 32];
    {
        use std::io::Read;
        let mut f = std::fs::File::open("/dev/urandom").map_err(|e| Error::io("/dev/urandom", e))?;
        f.read_exact(&mut raw).map_err(|e| Error::io("/dev/urandom", e))?;
    }
    let token = crate::util::codec::hex_encode(&raw);
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let _ = std::fs::remove_file(&path);
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).map_err(|e| Error::io(path.display(), e))?;
        f.write_all(format!("{}\n", token).as_bytes()).map_err(|e| Error::io(path.display(), e))?;
    }
    Ok((token, true))
}

pub fn load_config(argv: &[String]) -> Result<Config> {
    let mut value_opts: Vec<&str> = KEYS.iter().map(|(k, _)| *k).filter(|k| *k != "requirepass").collect();
    value_opts.push("config");
    let p = args::parse(argv, &value_opts, &[], &[], false)?;
    if let Some(extra) = p.positional.first() {
        return Err(Error::invalid("cli.unexpected_argument", vec![("arg", extra.clone())]));
    }
    let mut cfg = Config::default();
    if let Some(file) = p.get("config") {
        cfg.load_file(Path::new(file))?;
    }
    cfg.load_env(&|k| std::env::var(k).ok())?;
    for (k, v) in &p.values {
        if k != "config" {
            cfg.set(k, v).map_err(|e| Error::invalid("cfg.at_flag", vec![("option", format!("--{k}")), ("detail", e.to_string())]))?;
        }
    }
    cfg.validate()?;
    Ok(cfg)
}

pub fn run(argv: &[String]) -> Result<i32> {
    // 口令不允许通过命令行传入：会出现在进程列表里
    if argv.iter().any(|a| a == "--requirepass" || a.starts_with("--requirepass=")) {
        return Err(Error::invalid("cli.password_flag", vec![]));
    }
    let cfg = load_config(argv)?;
    crate::signal::install();
    log("INFO", &tr!("log.starting", version = crate::VERSION, pid = std::process::id()));

    let mut opts = cfg.engine_options();
    opts.on_bg_error = Some(Arc::new(|task: &str, e: &Error| {
        log("ERROR", &tr!("log.bg_error", task = task, detail = e));
    }));
    let db = Db::open(&cfg.dir, opts)?;
    let info = db.recovery_info().clone();
    if info.fresh {
        log("INFO", &tr!("log.fresh", dir = cfg.dir.display()));
    } else {
        log("INFO", &tr!("log.recovered", tables = info.tables, wals = info.wal_files, records = info.wal_records, ms = info.duration_ms));
    }
    if info.wal_dropped_bytes > 0 && !info.salvaged {
        log("WARN", &tr!("log.torn_tail", bytes = info.wal_dropped_bytes));
    }
    if info.salvaged {
        log("WARN", &tr!("log.salvaged", bytes = info.wal_dropped_bytes));
    }
    let (token, created) = admin_token(&cfg)?;
    let shared = Arc::new(Shared::new(db, cfg.clone(), token.clone()));
    let mut listener = Listener::start(shared.clone())?;
    log("INFO", &tr!("log.listening_resp", addr = listener.addr));
    let mut admin = match Admin::start(shared.clone()) {
        Ok(a) => a,
        Err(e) => {
            listener.stop(Duration::from_secs(0));
            let _ = shared.db.close();
            return Err(e);
        }
    };
    if let Some(a) = &admin {
        log("INFO", &tr!("log.listening_admin", addr = a.addr));
        if cfg.requirepass.is_some() {
            log("INFO", &tr!("log.admin_token_is_password"));
        } else if created {
            log("INFO", &tr!("log.admin_token_created", path = cfg.dir.join("admin.token").display(), token = token));
        } else {
            log("INFO", &tr!("log.admin_token_file", path = cfg.dir.join("admin.token").display()));
        }
    }
    if cfg.requirepass.is_none() {
        log("WARN", &tr!("log.no_password"));
    }
    log("INFO", &tr!("log.ready", sync = cfg.get("sync").unwrap_or_default()));

    while !crate::signal::requested() {
        std::thread::sleep(Duration::from_millis(50));
    }
    log("INFO", &tr!("log.shutdown_begin", grace = cfg.shutdown_grace));
    let forced = listener.stop(Duration::from_secs(cfg.shutdown_grace));
    if forced > 0 {
        log("WARN", &tr!("log.shutdown_forced", count = forced));
    }
    if let Some(a) = &mut admin {
        a.stop();
    }
    match shared.db.close() {
        Ok(()) => {
            log("INFO", &tr!("log.shutdown_done"));
            Ok(super::EXIT_OK)
        }
        Err(e) => {
            log("ERROR", &tr!("log.shutdown_failed", detail = e));
            Ok(super::EXIT_FAIL)
        }
    }
}
