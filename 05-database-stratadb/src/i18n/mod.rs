//! 三语文案（中文 / 日本語 / English）、语言协商与可本地化的错误类型。

mod catalog;

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

pub use catalog::CATALOG;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    Zh = 0,
    Ja = 1,
    En = 2,
}

impl Lang {
    pub fn code(self) -> &'static str {
        match self {
            Lang::Zh => "zh",
            Lang::Ja => "ja",
            Lang::En => "en",
        }
    }

    /// 解析 `zh` / `ja` / `en`，也接受 `zh-CN`、`ja_JP.UTF-8` 这样的写法。
    pub fn parse(s: &str) -> Option<Lang> {
        let t = s.trim().to_ascii_lowercase();
        let head: String = t.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
        match head.as_str() {
            "zh" | "cn" | "chinese" => Some(Lang::Zh),
            "ja" | "jp" | "japanese" => Some(Lang::Ja),
            "en" | "english" => Some(Lang::En),
            _ => None,
        }
    }
}

static CURRENT: AtomicU8 = AtomicU8::new(0);

/// 设置进程级语言（命令行输出与运维日志使用）。
pub fn set_lang(lang: Lang) {
    CURRENT.store(lang as u8, Ordering::Relaxed);
}

pub fn lang() -> Lang {
    match CURRENT.load(Ordering::Relaxed) {
        1 => Lang::Ja,
        2 => Lang::En,
        _ => Lang::Zh,
    }
}

/// 按 `--lang` → `STRATADB_LANG` → 系统语言环境 → 中文 的顺序决定语言。
/// 返回 Err 表示显式给出的值无法识别。
pub fn detect(flag: Option<&str>, env: &dyn Fn(&str) -> Option<String>) -> std::result::Result<Lang, String> {
    if let Some(f) = flag {
        return Lang::parse(f).ok_or_else(|| f.to_string());
    }
    if let Some(v) = env("STRATADB_LANG") {
        if !v.trim().is_empty() {
            return Lang::parse(&v).ok_or(v);
        }
    }
    for name in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(v) = env(name) {
            if v.trim().is_empty() {
                continue;
            }
            // 第一个非空的变量说了算；认不出的（如 C / POSIX / fr_FR）回退到默认
            return Ok(Lang::parse(&v).unwrap_or(Lang::Zh));
        }
    }
    Ok(Lang::Zh)
}

/// 解析 HTTP `Accept-Language`（支持 q 值），没有可用的语言时返回 None。
pub fn from_accept_language(header: &str) -> Option<Lang> {
    let mut best: Option<(f32, Lang)> = None;
    for part in header.split(',').take(32) {
        let mut it = part.trim().split(';');
        let tag = it.next().unwrap_or("").trim();
        let mut q = 1.0f32;
        for p in it {
            if let Some(v) = p.trim().strip_prefix("q=") {
                q = v.trim().parse::<f32>().unwrap_or(0.0);
            }
        }
        if !(q > 0.0 && q <= 1.0) {
            continue;
        }
        if let Some(l) = Lang::parse(tag) {
            if best.map(|(bq, _)| q > bq).unwrap_or(true) {
                best = Some((q, l));
            }
        }
    }
    best.map(|(_, l)| l)
}

fn index() -> &'static HashMap<&'static str, &'static [&'static str; 3]> {
    static IDX: OnceLock<HashMap<&'static str, &'static [&'static str; 3]>> = OnceLock::new();
    IDX.get_or_init(|| CATALOG.iter().map(|(k, v)| (*k, v)).collect())
}

/// 用指定语言渲染一条文案；`{name}` 占位符由 args 填充。未知的键原样返回键名。
pub fn tl(lang: Lang, key: &str, args: &[(&str, &dyn fmt::Display)]) -> String {
    let tpl = match index().get(key) {
        Some(v) => v[lang as usize],
        None => return key.to_string(),
    };
    if args.is_empty() || !tpl.contains('{') {
        return tpl.to_string();
    }
    let mut out = String::with_capacity(tpl.len() + 32);
    let mut rest = tpl;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) => {
                let name = &after[..close];
                match args.iter().find(|(n, _)| *n == name) {
                    Some((_, v)) => out.push_str(&v.to_string()),
                    None => {
                        out.push('{');
                        out.push_str(name);
                        out.push('}');
                    }
                }
                rest = &after[close + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// 用进程级语言渲染。
pub fn t(key: &str, args: &[(&str, &dyn fmt::Display)]) -> String {
    tl(lang(), key, args)
}

/// `tr!("key", name = value, ...)`：用进程级语言渲染文案。
#[macro_export]
macro_rules! tr {
    ($key:expr $(, $name:ident = $val:expr)* $(,)?) => {
        $crate::i18n::t($key, &[$((stringify!($name), &$val as &dyn std::fmt::Display)),*])
    };
}

/// 可本地化的错误：`code` 是稳定的机器可读错误码，`key` + `args` 用来渲染三语文案。
#[derive(Clone, Debug)]
pub struct Error {
    pub code: &'static str,
    pub key: &'static str,
    pub args: Vec<(&'static str, String)>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: &'static str, key: &'static str, args: Vec<(&'static str, String)>) -> Error {
        Error { code, key, args }
    }

    /// I/O 错误：`what` 说明正在做什么（通常是文件路径）。
    pub fn io(what: impl fmt::Display, e: std::io::Error) -> Error {
        Error::new("io", "err.io", vec![("what", what.to_string()), ("detail", e.to_string())])
    }

    pub fn corruption(key: &'static str, args: Vec<(&'static str, String)>) -> Error {
        Error::new("corruption", key, args)
    }

    pub fn invalid(key: &'static str, args: Vec<(&'static str, String)>) -> Error {
        Error::new("invalid_argument", key, args)
    }

    pub fn is_corruption(&self) -> bool {
        self.code == "corruption"
    }

    pub fn localized(&self, lang: Lang) -> String {
        let args: Vec<(&str, &dyn fmt::Display)> = self.args.iter().map(|(k, v)| (*k, v as &dyn fmt::Display)).collect();
        tl(lang, self.key, &args)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.localized(lang()))
    }
}

impl std::error::Error for Error {}

/// 文案里出现的占位符名称集合（测试用）。
pub fn placeholders(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) => {
                out.push(after[..close].to_string());
                rest = &after[close + 1..];
            }
            None => break,
        }
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_complete_and_placeholders_match() {
        let mut seen = std::collections::HashSet::new();
        assert!(CATALOG.len() > 100);
        for (key, tr) in CATALOG {
            assert!(seen.insert(*key), "重复的键：{key}");
            for (i, s) in tr.iter().enumerate() {
                assert!(!s.trim().is_empty(), "{key} 的第 {i} 种语言为空");
            }
            let p0 = placeholders(tr[0]);
            assert_eq!(p0, placeholders(tr[1]), "{key}：中文与日文的占位符不一致");
            assert_eq!(p0, placeholders(tr[2]), "{key}：中文与英文的占位符不一致");
            // 中文、日文不应该是英文的原样拷贝（纯符号 / 专有名词除外）
            let has_letters = tr[2].chars().filter(|c| c.is_ascii_alphabetic()).count() > 12;
            if has_letters && !key.starts_with("raw.") {
                assert_ne!(tr[0], tr[2], "{key}：中文与英文相同");
                assert_ne!(tr[1], tr[2], "{key}：日文与英文相同");
            }
        }
    }

    #[test]
    fn japanese_and_chinese_use_native_script() {
        for (key, tr) in CATALOG {
            if key.starts_with("raw.") {
                continue;
            }
            let cjk = |s: &str| s.chars().any(|c| ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{4e00}'..='\u{9fff}').contains(&c));
            assert!(cjk(tr[0]), "{key}：中文文案里没有汉字");
            assert!(cjk(tr[1]), "{key}：日文文案里没有假名或汉字");
        }
    }

    /// 源码里用到的每个文案键都必须在目录里；目录里的每个键也都必须被用到。
    #[test]
    fn keys_used_in_source_exist() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut sources = String::new();
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            for e in std::fs::read_dir(&dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().map(|x| x == "rs").unwrap_or(false) && !p.ends_with("i18n/catalog.rs") {
                    sources.push_str(&std::fs::read_to_string(&p).unwrap());
                    sources.push('\n');
                }
            }
        }
        const PREFIXES: [&str; 9] = ["err.", "cli.", "log.", "api.", "bench.", "verify.", "cfg.", "help.", "stats."];
        let mut used = std::collections::HashSet::new();
        let bytes = sources.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                let start = i + 1;
                let mut j = start;
                while j < bytes.len() && bytes[j] != b'"' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'"' {
                    let lit = &sources[start..j];
                    let shape_ok = lit.len() > 4 && lit.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_') && !lit.ends_with('.');
                    if shape_ok && PREFIXES.iter().any(|p| lit.starts_with(p)) {
                        used.insert(lit.to_string());
                    }
                    i = j + 1;
                    continue;
                }
            }
            i += 1;
        }
        let known: std::collections::HashSet<&str> = CATALOG.iter().map(|(k, _)| *k).collect();
        let mut missing: Vec<&String> = used.iter().filter(|k| !known.contains(k.as_str())).collect();
        missing.sort();
        assert!(missing.is_empty(), "源码用到但目录里没有的键：{missing:?}");
        let mut unused: Vec<&&str> = known.iter().filter(|k| !used.contains(**k)).collect();
        unused.sort();
        assert!(unused.is_empty(), "目录里有但源码没用到的键：{unused:?}");
    }

    #[test]
    fn render_and_fallbacks() {
        assert_eq!(tl(Lang::En, "no.such.key", &[]), "no.such.key");
        let e = Error::io("/x/y", std::io::Error::other("boom"));
        assert!(e.localized(Lang::En).contains("/x/y") && e.localized(Lang::En).contains("boom"));
        assert!(e.localized(Lang::Zh).contains("/x/y"));
        assert!(e.localized(Lang::Ja).contains("/x/y"));
        assert_ne!(e.localized(Lang::Zh), e.localized(Lang::Ja));
        assert_eq!(e.code, "io");
    }

    #[test]
    fn language_detection_order() {
        let env = |pairs: &'static [(&'static str, &'static str)]| move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string());
        assert_eq!(detect(Some("ja"), &env(&[("STRATADB_LANG", "en")])), Ok(Lang::Ja));
        assert_eq!(detect(None, &env(&[("STRATADB_LANG", "en"), ("LANG", "ja_JP.UTF-8")])), Ok(Lang::En));
        assert_eq!(detect(None, &env(&[("LANG", "ja_JP.UTF-8")])), Ok(Lang::Ja));
        assert_eq!(detect(None, &env(&[("LC_ALL", "en_US.UTF-8"), ("LANG", "ja_JP.UTF-8")])), Ok(Lang::En));
        assert_eq!(detect(None, &env(&[("LANG", "C")])), Ok(Lang::Zh));
        assert_eq!(detect(None, &env(&[("LANG", "fr_FR.UTF-8")])), Ok(Lang::Zh));
        assert_eq!(detect(None, &env(&[])), Ok(Lang::Zh));
        assert_eq!(detect(None, &env(&[("STRATADB_LANG", ""), ("LANG", "zh_CN.UTF-8")])), Ok(Lang::Zh));
        assert!(detect(Some("xx"), &env(&[])).is_err());
        assert!(detect(None, &env(&[("STRATADB_LANG", "klingon")])).is_err());
    }

    #[test]
    fn accept_language() {
        assert_eq!(from_accept_language("ja,en;q=0.8"), Some(Lang::Ja));
        assert_eq!(from_accept_language("fr;q=0.9, en;q=0.8, zh;q=0.85"), Some(Lang::Zh));
        assert_eq!(from_accept_language("zh-CN,zh;q=0.9"), Some(Lang::Zh));
        assert_eq!(from_accept_language("fr, de"), None);
        assert_eq!(from_accept_language(""), None);
        assert_eq!(from_accept_language("en;q=0, ja;q=0.1"), Some(Lang::Ja));
        assert_eq!(from_accept_language("en;q=abc"), None);
        assert_eq!(from_accept_language("en;q=NaN,ja;q=5"), None);
    }
}
