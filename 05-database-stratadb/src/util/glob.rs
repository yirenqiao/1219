//! Redis 风格的通配符匹配：`*`、`?`、`[abc]`、`[^a]`、`[a-z]`、`\` 转义。
//! 采用单星号回溯的迭代算法，最坏复杂度 O(n·m)，不会因为 `a*a*a*…b` 这类模式指数爆炸。

/// 尝试在 `p[pi..]` 处匹配一个字节 `c`；返回 (是否匹配, 模式前进后的位置)。
fn match_one(p: &[u8], pi: usize, c: u8) -> (bool, usize) {
    match p[pi] {
        b'?' => (true, pi + 1),
        b'[' => {
            let mut i = pi + 1;
            let neg = i < p.len() && p[i] == b'^';
            if neg {
                i += 1;
            }
            let mut matched = false;
            loop {
                if i >= p.len() {
                    // 没有闭合的 ]：与 Redis 一样按已到末尾处理
                    break;
                }
                if p[i] == b']' {
                    i += 1;
                    break;
                }
                if p[i] == b'\\' && i + 1 < p.len() {
                    i += 1;
                    if p[i] == c {
                        matched = true;
                    }
                    i += 1;
                } else if i + 2 < p.len() && p[i + 1] == b'-' && p[i + 2] != b']' {
                    let (mut lo, mut hi) = (p[i], p[i + 2]);
                    if lo > hi {
                        std::mem::swap(&mut lo, &mut hi);
                    }
                    if c >= lo && c <= hi {
                        matched = true;
                    }
                    i += 3;
                } else {
                    if p[i] == c {
                        matched = true;
                    }
                    i += 1;
                }
            }
            (matched != neg, i)
        }
        b'\\' if pi + 1 < p.len() => (p[pi + 1] == c, pi + 2),
        x => (x == c, pi + 1),
    }
}

pub fn glob_match(pattern: &[u8], text: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None; // (星号之后的模式位置, 回溯时的文本位置)
    while ti < text.len() {
        if pi < pattern.len() && pattern[pi] == b'*' {
            while pi < pattern.len() && pattern[pi] == b'*' {
                pi += 1;
            }
            if pi == pattern.len() {
                return true;
            }
            star = Some((pi, ti));
            continue;
        }
        if pi < pattern.len() {
            let (ok, next) = match_one(pattern, pi, text[ti]);
            if ok {
                pi = next;
                ti += 1;
                continue;
            }
        }
        match star {
            Some((sp, st)) => {
                pi = sp;
                ti = st + 1;
                star = Some((sp, st + 1));
            }
            None => return false,
        }
    }
    while pi < pattern.len() && pattern[pi] == b'*' {
        pi += 1;
    }
    pi == pattern.len()
}

/// 模式中第一个通配符之前的字面前缀（用来把 KEYS/SCAN 收窄成前缀扫描）。
pub fn literal_prefix(pattern: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < pattern.len() {
        match pattern[i] {
            b'*' | b'?' | b'[' => break,
            b'\\' if i + 1 < pattern.len() => {
                out.push(pattern[i + 1]);
                i += 2;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(p: &str, t: &str) -> bool {
        glob_match(p.as_bytes(), t.as_bytes())
    }

    #[test]
    fn basics() {
        assert!(m("*", ""));
        assert!(m("*", "anything"));
        assert!(m("h?llo", "hello"));
        assert!(!m("h?llo", "hllo"));
        assert!(m("h*llo", "hllo"));
        assert!(m("h*llo", "heeeello"));
        assert!(m("h[ae]llo", "hallo"));
        assert!(!m("h[ae]llo", "hillo"));
        assert!(m("h[^e]llo", "hallo"));
        assert!(!m("h[^e]llo", "hello"));
        assert!(m("h[a-c]llo", "hbllo"));
        assert!(m("h[c-a]llo", "hbllo"));
        assert!(!m("h[a-c]llo", "hdllo"));
        assert!(m("a\\*b", "a*b"));
        assert!(!m("a\\*b", "axb"));
        assert!(m("user:*:name", "user:42:name"));
        assert!(!m("user:*:name", "user:42:age"));
        assert!(m("", ""));
        assert!(!m("", "a"));
        assert!(m("a**", "a"));
        assert!(m("*a*b*c*", "xxaxxbxxcxx"));
        assert!(!m("*a*b*c*", "xxaxxcxxbxx"));
        assert!(m("[\\]]", "]"));
        assert!(m("a[b-]", "a-"));
        assert!(!m("abc", "ab"));
        assert!(!m("ab", "abc"));
    }

    #[test]
    fn no_exponential_blowup() {
        let pattern = "a*".repeat(40) + "b";
        let text = "a".repeat(5000);
        let t = std::time::Instant::now();
        assert!(!m(&pattern, &text));
        assert!(t.elapsed().as_secs() < 2);
    }

    #[test]
    fn unterminated_class_does_not_panic() {
        assert!(!m("[", "a"));
        assert!(!m("[a", "b"));
        let _ = m("[a-", "a");
        let _ = m("[^", "a");
        let _ = m("\\", "\\");
        let _ = m("[\\", "a");
    }

    #[test]
    fn prefix() {
        assert_eq!(literal_prefix(b"user:*"), b"user:");
        assert_eq!(literal_prefix(b"*"), b"");
        assert_eq!(literal_prefix(b"a\\*b?"), b"a*b");
        assert_eq!(literal_prefix(b"plain"), b"plain");
    }
}
