//! 命令行参数解析：`--name value`、`--name=value`、布尔开关、短选项别名、位置参数。

use crate::i18n::{Error, Result};
use std::collections::HashMap;

pub struct Parsed {
    pub values: HashMap<String, String>,
    pub switches: Vec<String>,
    pub positional: Vec<String>,
}

impl Parsed {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.values.get(name).map(|s| s.as_str())
    }
    pub fn has(&self, name: &str) -> bool {
        self.switches.iter().any(|s| s == name)
    }
    pub fn num<T: std::str::FromStr>(&self, name: &str, default: T, valid: impl Fn(&T) -> bool) -> Result<T> {
        match self.get(name) {
            None => Ok(default),
            Some(v) => v.parse::<T>().ok().filter(|n| valid(n)).ok_or_else(|| Error::invalid("cli.bad_option_value", vec![("option", format!("--{name}")), ("value", v.to_string())])),
        }
    }
}

/// `value_opts`：带值的选项；`switch_opts`：布尔开关；`aliases`：短选项到长选项的映射（如 `-p` → `port`）。
/// `stop_at_positional` 为 true 时，遇到第一个位置参数后其余全部当作位置参数（`cli GET -1` 这样的用法）。
pub fn parse(argv: &[String], value_opts: &[&str], switch_opts: &[&str], aliases: &[(&str, &str)], stop_at_positional: bool) -> Result<Parsed> {
    let mut p = Parsed { values: HashMap::new(), switches: Vec::new(), positional: Vec::new() };
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--" {
            p.positional.extend(argv[i + 1..].iter().cloned());
            break;
        }
        let (name, inline): (Option<String>, Option<String>) = if let Some(long) = a.strip_prefix("--") {
            match long.split_once('=') {
                Some((n, v)) => (Some(n.to_string()), Some(v.to_string())),
                None => (Some(long.to_string()), None),
            }
        } else if a.len() == 2 && a.starts_with('-') && aliases.iter().any(|(s, _)| *s == a) {
            (aliases.iter().find(|(s, _)| *s == a).map(|(_, l)| l.to_string()), None)
        } else {
            (None, None)
        };
        match name {
            Some(n) if value_opts.contains(&n.as_str()) => {
                let v = match inline {
                    Some(v) => v,
                    None => {
                        i += 1;
                        argv.get(i).cloned().ok_or_else(|| Error::invalid("cli.option_needs_value", vec![("option", a.clone())]))?
                    }
                };
                p.values.insert(n, v);
            }
            Some(n) if switch_opts.contains(&n.as_str()) => {
                if inline.is_some() {
                    return Err(Error::invalid("cli.switch_takes_no_value", vec![("option", format!("--{n}"))]));
                }
                p.switches.push(n);
            }
            Some(_) => return Err(Error::invalid("cli.unknown_option", vec![("option", a.clone())])),
            None => {
                if stop_at_positional {
                    p.positional.extend(argv[i..].iter().cloned());
                    break;
                }
                p.positional.push(a.clone());
            }
        }
        i += 1;
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parsing() {
        let p = parse(&v(&["--port", "7000", "-h", "::1", "--raw", "--size=64", "x", "y"]), &["port", "host", "size"], &["raw"], &[("-h", "host"), ("-p", "port")], false).unwrap();
        assert_eq!(p.get("port"), Some("7000"));
        assert_eq!(p.get("host"), Some("::1"));
        assert_eq!(p.get("size"), Some("64"));
        assert!(p.has("raw"));
        assert_eq!(p.positional, v(&["x", "y"]));
        assert_eq!(p.num("port", 1u16, |_| true).unwrap(), 7000);
        assert_eq!(p.num("missing", 5u32, |_| true).unwrap(), 5);
        assert!(p.num("host", 0u32, |_| true).is_err());
        assert!(p.num("port", 0u32, |n| *n < 100).is_err());
    }

    #[test]
    fn errors_and_passthrough() {
        assert!(parse(&v(&["--nope"]), &[], &[], &[], false).is_err());
        assert!(parse(&v(&["--port"]), &["port"], &[], &[], false).is_err());
        assert!(parse(&v(&["--raw=1"]), &[], &["raw"], &[], false).is_err());
        // 命令的参数里可以有负数和以 - 开头的内容
        let p = parse(&v(&["-p", "1", "GETRANGE", "k", "0", "-1", "--weird"]), &["port"], &[], &[("-p", "port")], true).unwrap();
        assert_eq!(p.positional, v(&["GETRANGE", "k", "0", "-1", "--weird"]));
        let p = parse(&v(&["--", "--port", "x"]), &["port"], &[], &[], false).unwrap();
        assert_eq!(p.positional, v(&["--port", "x"]));
    }
}
