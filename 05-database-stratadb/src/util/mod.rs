//! 通用工具：校验和、变长整数、随机数、编码、JSON、通配符匹配。

pub mod codec;
pub mod crc32c;
pub mod glob;
pub mod json;
pub mod rng;
pub mod sha256;

use std::time::{SystemTime, UNIX_EPOCH};

/// 当前系统墙上时钟（Unix 毫秒）。
pub fn system_now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 解析形如 `64mb`、`4kb`、`1gb`、`1024` 的大小。
pub fn parse_size(s: &str) -> Option<u64> {
    let t = s.trim().to_ascii_lowercase();
    if t.is_empty() {
        return None;
    }
    let (num, mul) = if let Some(n) = t.strip_suffix("gb") {
        (n, 1u64 << 30)
    } else if let Some(n) = t.strip_suffix("mb") {
        (n, 1u64 << 20)
    } else if let Some(n) = t.strip_suffix("kb") {
        (n, 1u64 << 10)
    } else if let Some(n) = t.strip_suffix('g') {
        (n, 1u64 << 30)
    } else if let Some(n) = t.strip_suffix('m') {
        (n, 1u64 << 20)
    } else if let Some(n) = t.strip_suffix('k') {
        (n, 1u64 << 10)
    } else if let Some(n) = t.strip_suffix('b') {
        (n, 1)
    } else {
        (t.as_str(), 1)
    };
    let num = num.trim();
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    num.parse::<u64>().ok()?.checked_mul(mul)
}

/// 把字节数格式化成人类可读的形式。
pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{} B", n)
    } else {
        format!("{:.2} {}", v, UNITS[i])
    }
}

/// 把任意字节显示成可打印文本：不可打印字节写成 `\xNN`。
pub fn escape_bytes(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len());
    let mut rest = b;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(txt) => {
                push_escaped(&mut s, txt);
                break;
            }
            Err(e) => {
                let (ok, bad) = rest.split_at(e.valid_up_to());
                push_escaped(&mut s, std::str::from_utf8(ok).unwrap_or(""));
                let n = e.error_len().unwrap_or(bad.len()).max(1);
                for x in &bad[..n] {
                    s.push_str(&format!("\\x{:02x}", x));
                }
                rest = &bad[n..];
            }
        }
    }
    s
}

fn push_escaped(out: &mut String, txt: &str) {
    for c in txt.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\x{:02x}", c as u32)),
            c => out.push(c),
        }
    }
}

/// 常数时间比较（长度不同也不提前返回）。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = (a.len() ^ b.len()) as u8 | ((a.len() ^ b.len()) >> 8) as u8 | ((a.len() ^ b.len()) >> 16) as u8;
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = if i < a.len() { a[i] } else { 0 };
        let y = if i < b.len() { b[i] } else { 0xff };
        diff |= x ^ y;
    }
    // black_box 防止编译器把循环优化成提前返回
    std::hint::black_box(diff) == 0 && a.len() == b.len()
}

/// 把 Unix 毫秒格式化成 UTC 的 `YYYY-MM-DD HH:MM:SS`。
pub fn format_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    // 民用历算法（Howard Hinnant）
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes() {
        assert_eq!(parse_size("64mb"), Some(64 << 20));
        assert_eq!(parse_size("4KB"), Some(4096));
        assert_eq!(parse_size("1g"), Some(1 << 30));
        assert_eq!(parse_size("123"), Some(123));
        assert_eq!(parse_size("12 mb"), Some(12 << 20));
        assert_eq!(parse_size(""), None);
        assert_eq!(parse_size("-1"), None);
        assert_eq!(parse_size("mb"), None);
        assert_eq!(parse_size("1.5mb"), None);
        assert_eq!(parse_size("99999999999999999999"), None);
        assert_eq!(parse_size("99999999999gb"), None);
    }

    #[test]
    fn escape() {
        assert_eq!(escape_bytes(b"abc"), "abc");
        assert_eq!(escape_bytes(b"a\x00\xffb\n"), "a\\x00\\xffb\\n");
        assert_eq!(escape_bytes("中文".as_bytes()), "中文");
        assert_eq!(escape_bytes(b"\xe4\xb8"), "\\xe4\\xb8");
    }

    #[test]
    fn ct_eq() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secret1"));
        assert!(!constant_time_eq(b"", b"x"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn utc() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00");
        assert_eq!(format_utc(1_700_000_000_000), "2023-11-14 22:13:20");
        assert_eq!(format_utc(951_782_400_000), "2000-02-29 00:00:00");
    }
}
