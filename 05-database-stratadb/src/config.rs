//! 配置：默认值、配置文件（`key = value`）、环境变量（`STRATADB_*`）、命令行选项，以及校验。
//! 优先级：命令行 > 环境变量 > 配置文件 > 默认值。

use crate::engine::{Options, SyncPolicy};
use crate::i18n::{Error, Result};
use crate::util::parse_size;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct Config {
    pub bind: String,
    pub port: u16,
    pub admin_bind: String,
    /// None 表示不启动管理端口。
    pub admin_port: Option<u16>,
    pub dir: PathBuf,
    pub backup_dir: PathBuf,
    pub requirepass: Option<String>,
    pub sync: SyncPolicy,
    pub maxclients: usize,
    /// 空闲连接超时（秒），0 表示不超时。
    pub timeout: u64,
    /// 一条请求从收到第一个字节到收全的时限（秒），0 表示不限。防慢速发送（slow loris）。
    pub request_timeout: u64,
    /// 向客户端写应答的超时（秒）：客户端迟迟不收数据时断开它。
    pub write_timeout: u64,
    pub max_request_size: usize,
    pub max_value_size: usize,
    pub output_buffer_limit: usize,
    pub memtable_size: usize,
    pub block_cache_size: usize,
    pub block_size: usize,
    pub target_file_size: u64,
    pub level_base_size: u64,
    /// 超过多少毫秒记入慢日志；负数表示不记录。
    pub slowlog_threshold_ms: i64,
    pub slowlog_max_len: usize,
    pub allowed_hosts: Vec<String>,
    pub wal_recovery_salvage: bool,
    /// 停机时等待连接处理完的时间（秒）。
    pub shutdown_grace: u64,
    pub access_log: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            bind: "127.0.0.1".into(),
            port: 6380,
            admin_bind: "127.0.0.1".into(),
            admin_port: Some(6381),
            dir: PathBuf::from("./data"),
            backup_dir: PathBuf::from("./backups"),
            requirepass: None,
            sync: SyncPolicy::Always,
            maxclients: 1024,
            timeout: 0,
            request_timeout: 60,
            write_timeout: 10,
            max_request_size: 64 << 20,
            max_value_size: 32 << 20,
            output_buffer_limit: 256 << 20,
            memtable_size: 16 << 20,
            block_cache_size: 64 << 20,
            block_size: 4096,
            target_file_size: 16 << 20,
            level_base_size: 64 << 20,
            slowlog_threshold_ms: 10,
            slowlog_max_len: 128,
            allowed_hosts: Vec::new(),
            wal_recovery_salvage: false,
            shutdown_grace: 10,
            access_log: false,
        }
    }
}

/// 所有配置项：(名称, 是否敏感)。CONFIG GET、帮助和文档都以它为准。
pub const KEYS: &[(&str, bool)] = &[
    ("bind", false),
    ("port", false),
    ("admin-bind", false),
    ("admin-port", false),
    ("dir", false),
    ("backup-dir", false),
    ("requirepass", true),
    ("sync", false),
    ("maxclients", false),
    ("timeout", false),
    ("request-timeout", false),
    ("write-timeout", false),
    ("max-request-size", false),
    ("max-value-size", false),
    ("output-buffer-limit", false),
    ("memtable-size", false),
    ("block-cache-size", false),
    ("block-size", false),
    ("target-file-size", false),
    ("level-base-size", false),
    ("slowlog-threshold-ms", false),
    ("slowlog-max-len", false),
    ("allowed-hosts", false),
    ("wal-recovery", false),
    ("shutdown-grace", false),
    ("access-log", false),
];

fn bad(key: &str, value: &str, hint_key: &'static str) -> Error {
    Error::invalid("cfg.bad_value", vec![("key", key.to_string()), ("value", value.to_string()), ("hint", crate::i18n::t(hint_key, &[]))])
}

pub fn is_loopback(addr: &str) -> bool {
    addr.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

impl Config {
    /// 设置一个配置项。`key` 用连字符形式（`max-value-size`）。
    pub fn set(&mut self, key: &str, value: &str) -> Result<()> {
        let v = value.trim();
        let int = |min: u64, max: u64| -> Result<u64> {
            v.parse::<u64>()
                .ok()
                .filter(|n| *n >= min && *n <= max)
                .ok_or_else(|| Error::invalid("cfg.bad_range", vec![("key", key.to_string()), ("value", v.to_string()), ("min", min.to_string()), ("max", max.to_string())]))
        };
        let size = |min: u64, max: u64| -> Result<u64> {
            parse_size(v)
                .filter(|n| *n >= min && *n <= max)
                .ok_or_else(|| Error::invalid("cfg.bad_size", vec![("key", key.to_string()), ("value", v.to_string()), ("min", crate::util::human_bytes(min)), ("max", crate::util::human_bytes(max))]))
        };
        let boolean = || -> Result<bool> {
            match v.to_ascii_lowercase().as_str() {
                "yes" | "true" | "on" | "1" => Ok(true),
                "no" | "false" | "off" | "0" => Ok(false),
                _ => Err(bad(key, v, "cfg.hint_bool")),
            }
        };
        match key {
            "bind" | "admin-bind" => {
                if v.parse::<IpAddr>().is_err() {
                    return Err(bad(key, v, "cfg.hint_ip"));
                }
                if key == "bind" {
                    self.bind = v.to_string();
                } else {
                    self.admin_bind = v.to_string();
                }
            }
            "port" => self.port = int(0, 65535)? as u16,
            "admin-port" => {
                self.admin_port = if matches!(v.to_ascii_lowercase().as_str(), "off" | "none" | "disabled") { None } else { Some(int(0, 65535)? as u16) };
            }
            "dir" => {
                if v.is_empty() {
                    return Err(bad(key, v, "cfg.hint_path"));
                }
                self.dir = PathBuf::from(v);
            }
            "backup-dir" => {
                if v.is_empty() {
                    return Err(bad(key, v, "cfg.hint_path"));
                }
                self.backup_dir = PathBuf::from(v);
            }
            "requirepass" => {
                if v.bytes().any(|b| b < 0x20 || b == 0x7f) {
                    return Err(bad(key, "***", "cfg.hint_password"));
                }
                self.requirepass = if v.is_empty() { None } else { Some(v.to_string()) };
            }
            "sync" => {
                self.sync = match v.to_ascii_lowercase().as_str() {
                    "always" => SyncPolicy::Always,
                    "everysec" => SyncPolicy::Interval(1000),
                    "never" | "no" => SyncPolicy::Never,
                    other => match other.strip_suffix("ms").and_then(|n| n.trim().parse::<u64>().ok()) {
                        Some(n) if (1..=3_600_000).contains(&n) => SyncPolicy::Interval(n),
                        _ => return Err(bad(key, v, "cfg.hint_sync")),
                    },
                };
            }
            "maxclients" => self.maxclients = int(1, 100_000)? as usize,
            "timeout" => self.timeout = int(0, 86_400 * 30)?,
            "request-timeout" => self.request_timeout = int(0, 86_400)?,
            "write-timeout" => self.write_timeout = int(1, 3600)?,
            "max-request-size" => self.max_request_size = size(1024, 1 << 30)? as usize,
            "max-value-size" => self.max_value_size = size(1024, 512 << 20)? as usize,
            "output-buffer-limit" => self.output_buffer_limit = size(64 * 1024, 4 << 30)? as usize,
            "memtable-size" => self.memtable_size = size(64 * 1024, 4 << 30)? as usize,
            "block-cache-size" => self.block_cache_size = size(0, 1 << 40)? as usize,
            "block-size" => self.block_size = size(256, 4 << 20)? as usize,
            "target-file-size" => self.target_file_size = size(64 * 1024, 4 << 30)?,
            "level-base-size" => self.level_base_size = size(256 * 1024, 1 << 40)?,
            "slowlog-threshold-ms" => {
                self.slowlog_threshold_ms = v
                    .parse::<i64>()
                    .ok()
                    .filter(|n| *n >= -1 && *n <= 3_600_000)
                    .ok_or_else(|| Error::invalid("cfg.bad_range", vec![("key", key.to_string()), ("value", v.to_string()), ("min", "-1".into()), ("max", "3600000".into())]))?;
            }
            "slowlog-max-len" => self.slowlog_max_len = int(0, 100_000)? as usize,
            "allowed-hosts" => {
                let mut hosts = Vec::new();
                for h in v.split(',').map(|h| h.trim().to_ascii_lowercase()).filter(|h| !h.is_empty()) {
                    if !h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') {
                        return Err(bad(key, v, "cfg.hint_hosts"));
                    }
                    hosts.push(h);
                }
                self.allowed_hosts = hosts;
            }
            "wal-recovery" => {
                self.wal_recovery_salvage = match v.to_ascii_lowercase().as_str() {
                    "strict" => false,
                    "salvage" => true,
                    _ => return Err(bad(key, v, "cfg.hint_recovery")),
                };
            }
            "shutdown-grace" => self.shutdown_grace = int(0, 3600)?,
            "access-log" => self.access_log = boolean()?,
            _ => return Err(Error::invalid("cfg.unknown_key", vec![("key", key.to_string())])),
        }
        Ok(())
    }

    /// 读取配置文件：每行 `key = value`，`#` 开头是注释。错误信息带文件名和行号。
    pub fn load_file(&mut self, path: &Path) -> Result<()> {
        let text = std::fs::read_to_string(path).map_err(|e| Error::io(path.display(), e))?;
        self.load_str(&text, &path.display().to_string())
    }

    pub fn load_str(&mut self, text: &str, origin: &str) -> Result<()> {
        let mut seen = std::collections::HashSet::new();
        for (i, raw) in text.lines().enumerate() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let at = |e: Error| Error::invalid("cfg.at_line", vec![("file", origin.to_string()), ("line", (i + 1).to_string()), ("detail", e.to_string())]);
            let (k, v) = line.split_once('=').ok_or_else(|| at(Error::invalid("cfg.no_equals", vec![])))?;
            let k = k.trim().to_ascii_lowercase().replace('_', "-");
            let mut v = v.trim();
            // 值可以加一层引号（引号里的内容原样保留）；不加引号时，“空白 + #”之后是行尾注释
            let quote = v.chars().next().filter(|c| *c == '"' || *c == '\'');
            match quote.and_then(|q| v[1..].find(q).map(|end| (q, end + 1))) {
                Some((_, end)) => {
                    let rest = v[end + 1..].trim();
                    if !rest.is_empty() && !rest.starts_with('#') {
                        return Err(at(Error::invalid("cfg.after_quote", vec![])));
                    }
                    v = &v[1..end];
                }
                None => {
                    if let Some(i) = v.find(" #").or_else(|| v.find("\t#")) {
                        v = v[..i].trim_end();
                    }
                }
            }
            if !seen.insert(k.clone()) {
                return Err(at(Error::invalid("cfg.duplicate_key", vec![("key", k)])));
            }
            self.set(&k, v).map_err(at)?;
        }
        Ok(())
    }

    /// 读取 `STRATADB_<KEY>` 形式的环境变量。
    pub fn load_env(&mut self, env: &dyn Fn(&str) -> Option<String>) -> Result<()> {
        for (key, _) in KEYS {
            let name = format!("STRATADB_{}", key.to_ascii_uppercase().replace('-', "_"));
            if let Some(v) = env(&name) {
                self.set(key, &v).map_err(|e| Error::invalid("cfg.at_env", vec![("name", name.clone()), ("detail", e.to_string())]))?;
            }
        }
        Ok(())
    }

    /// 跨字段校验。
    pub fn validate(&self) -> Result<()> {
        if self.max_request_size < self.max_value_size {
            return Err(Error::invalid("cfg.request_lt_value", vec![]));
        }
        let pass_ok = self.requirepass.as_ref().map(|p| p.len() >= 12).unwrap_or(false);
        for (key, addr, enabled) in [("bind", &self.bind, true), ("admin-bind", &self.admin_bind, self.admin_port.is_some())] {
            if enabled && !is_loopback(addr) && !pass_ok {
                return Err(Error::invalid("cfg.public_needs_password", vec![("key", key.to_string()), ("addr", addr.to_string())]));
            }
        }
        if let Some(ap) = self.admin_port {
            if ap != 0 && ap == self.port && self.bind == self.admin_bind {
                return Err(Error::invalid("cfg.same_port", vec![("port", ap.to_string())]));
            }
        }
        Ok(())
    }

    /// 配置项的当前值（CONFIG GET 使用）。口令不外泄。
    pub fn get(&self, key: &str) -> Option<String> {
        let size = |n: u64| n.to_string();
        Some(match key {
            "bind" => self.bind.clone(),
            "port" => self.port.to_string(),
            "admin-bind" => self.admin_bind.clone(),
            "admin-port" => self.admin_port.map(|p| p.to_string()).unwrap_or_else(|| "off".into()),
            "dir" => self.dir.display().to_string(),
            "backup-dir" => self.backup_dir.display().to_string(),
            "requirepass" => if self.requirepass.is_some() { "***" } else { "" }.to_string(),
            "sync" => match self.sync {
                SyncPolicy::Always => "always".into(),
                SyncPolicy::Interval(1000) => "everysec".into(),
                SyncPolicy::Interval(n) => format!("{n}ms"),
                SyncPolicy::Never => "never".into(),
            },
            "maxclients" => self.maxclients.to_string(),
            "timeout" => self.timeout.to_string(),
            "request-timeout" => self.request_timeout.to_string(),
            "write-timeout" => self.write_timeout.to_string(),
            "max-request-size" => size(self.max_request_size as u64),
            "max-value-size" => size(self.max_value_size as u64),
            "output-buffer-limit" => size(self.output_buffer_limit as u64),
            "memtable-size" => size(self.memtable_size as u64),
            "block-cache-size" => size(self.block_cache_size as u64),
            "block-size" => size(self.block_size as u64),
            "target-file-size" => size(self.target_file_size),
            "level-base-size" => size(self.level_base_size),
            "slowlog-threshold-ms" => self.slowlog_threshold_ms.to_string(),
            "slowlog-max-len" => self.slowlog_max_len.to_string(),
            "allowed-hosts" => self.allowed_hosts.join(","),
            "wal-recovery" => if self.wal_recovery_salvage { "salvage" } else { "strict" }.to_string(),
            "shutdown-grace" => self.shutdown_grace.to_string(),
            "access-log" => if self.access_log { "yes" } else { "no" }.to_string(),
            _ => return None,
        })
    }

    pub fn engine_options(&self) -> Options {
        Options {
            memtable_size: self.memtable_size,
            block_size: self.block_size,
            block_cache_bytes: self.block_cache_size,
            sync: self.sync,
            target_file_size: self.target_file_size,
            level_base_bytes: self.level_base_size,
            salvage_wal: self.wal_recovery_salvage,
            ..Options::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_parsing_and_precedence() {
        let mut c = Config::default();
        c.load_str("# 注释\n\nport = 7000\nSYNC = everysec\nmax_value_size = \"1mb\"\nallowed-hosts = db.example.com, Admin.Example.com\n", "t.conf").unwrap();
        assert_eq!(c.port, 7000);
        assert_eq!(c.sync, SyncPolicy::Interval(1000));
        assert_eq!(c.max_value_size, 1 << 20);
        assert_eq!(c.allowed_hosts, vec!["db.example.com", "admin.example.com"]);
        // 行尾注释与引号
        let mut q = Config::default();
        q.load_str("port = 7100   # 注释\nrequirepass = \"pass # word 12\"  # 引号里的 # 不是注释\ndir = /tmp/a b\t# x\nbackup-dir = 'x #y'\n", "t.conf").unwrap();
        assert_eq!(q.port, 7100);
        assert_eq!(q.requirepass.as_deref(), Some("pass # word 12"));
        assert_eq!(q.dir, PathBuf::from("/tmp/a b"));
        assert_eq!(q.backup_dir, PathBuf::from("x #y"));
        assert!(Config::default().load_str("dir = \"a\" trailing", "t.conf").is_err());
        c.load_env(&|k| if k == "STRATADB_PORT" { Some("7001".into()) } else { None }).unwrap();
        assert_eq!(c.port, 7001);
        c.set("port", "7002").unwrap();
        assert_eq!(c.get("port").as_deref(), Some("7002"));
        c.validate().unwrap();
    }

    #[test]
    fn every_key_is_settable_and_gettable() {
        let c = Config::default();
        for (k, _) in KEYS {
            let v = c.get(k).unwrap_or_else(|| panic!("{k} 没有 get"));
            if *k == "requirepass" {
                continue;
            }
            let mut c2 = Config::default();
            c2.set(k, &v).unwrap_or_else(|e| panic!("{k}={v}: {e}"));
            assert_eq!(c2.get(k), Some(v));
        }
        assert!(c.get("nope").is_none());
    }

    #[test]
    fn rejects_bad_values_with_location() {
        let cases = [
            ("port = 70000", "port"),
            ("port = abc", "port"),
            ("bind = not-an-ip", "bind"),
            ("sync = sometimes", "sync"),
            ("sync = 0ms", "sync"),
            ("max-value-size = 12xb", "max-value-size"),
            ("max-value-size = 1", "max-value-size"),
            ("maxclients = 0", "maxclients"),
            ("unknown-key = 1", "unknown-key"),
            ("no equals sign", "t.conf"),
            ("port = 1\nport = 2", "port"),
            ("wal-recovery = maybe", "wal-recovery"),
            ("access-log = perhaps", "access-log"),
            ("allowed-hosts = a b", "allowed-hosts"),
            ("dir = ", "dir"),
        ];
        for (text, needle) in cases {
            let mut c = Config::default();
            let e = c.load_str(text, "t.conf").unwrap_err();
            assert_eq!(e.code, "invalid_argument");
            for lang in [crate::i18n::Lang::Zh, crate::i18n::Lang::Ja, crate::i18n::Lang::En] {
                let msg = e.localized(lang);
                assert!(msg.contains("t.conf"), "{msg}");
                assert!(msg.contains(needle), "{text:?} → {msg}");
            }
        }
    }

    #[test]
    fn public_bind_requires_strong_password() {
        let mut c = Config::default();
        c.set("bind", "0.0.0.0").unwrap();
        assert!(c.validate().is_err());
        c.set("requirepass", "short").unwrap();
        assert!(c.validate().is_err(), "太短的口令不足以对外开放");
        c.set("requirepass", "a-long-enough-password").unwrap();
        c.validate().unwrap();
        // 口令不出现在 CONFIG GET 里
        assert_eq!(c.get("requirepass").as_deref(), Some("***"));
        let mut c = Config::default();
        c.set("admin-bind", "::").unwrap();
        assert!(c.validate().is_err());
        c.set("admin-port", "off").unwrap();
        c.validate().unwrap();
        let mut c = Config::default();
        c.set("bind", "::1").unwrap();
        c.validate().unwrap();
        // 两个端口不能相同；请求上限不能小于值上限
        let mut c = Config::default();
        c.set("admin-port", "6380").unwrap();
        assert!(c.validate().is_err());
        let mut c = Config::default();
        c.set("max-request-size", "1mb").unwrap();
        assert!(c.validate().is_err());
        // 口令里的控制字符
        let mut c = Config::default();
        assert!(c.set("requirepass", "a\nb").is_err());
    }
}
