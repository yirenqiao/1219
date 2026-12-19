//! 内部键与值的编码。
//!
//! 内部键 = 用户键 ++ 8 字节尾部。尾部是 `!((seq << 8) | kind)` 的大端表示，
//! 所以同一个用户键的多个版本按序列号**从新到旧**排列。
//! 值 = varint(过期时间，Unix 毫秒，0 表示永不过期) ++ 原始字节；删除标记的值为空。

use crate::util::codec::{get_varint, put_varint};
use std::cmp::Ordering;

pub const KIND_DEL: u8 = 0;
pub const KIND_PUT: u8 = 1;
/// 序列号占 56 位。
pub const MAX_SEQ: u64 = (1 << 56) - 1;
pub const TRAILER: usize = 8;

/// 键长度上限（字节）。
pub const MAX_KEY_LEN: usize = 64 * 1024;

#[inline]
pub fn pack(seq: u64, kind: u8) -> u64 {
    (seq << 8) | kind as u64
}

pub fn make_ikey(user: &[u8], seq: u64, kind: u8) -> Vec<u8> {
    let mut v = Vec::with_capacity(user.len() + TRAILER);
    v.extend_from_slice(user);
    v.extend_from_slice(&(!pack(seq, kind)).to_be_bytes());
    v
}

/// 查找用的内部键：排在该用户键所有 seq <= 给定值的版本之前。
pub fn seek_ikey(user: &[u8], seq: u64) -> Vec<u8> {
    make_ikey(user, seq, 0xff)
}

#[inline]
pub fn user_key(ikey: &[u8]) -> &[u8] {
    &ikey[..ikey.len() - TRAILER]
}

/// 拆出 (用户键, 序列号, 类型)。调用方保证长度 >= 8。
#[inline]
pub fn split_ikey(ikey: &[u8]) -> (&[u8], u64, u8) {
    let n = ikey.len() - TRAILER;
    let mut t = [0u8; 8];
    t.copy_from_slice(&ikey[n..]);
    let packed = !u64::from_be_bytes(t);
    (&ikey[..n], packed >> 8, packed as u8)
}

/// 内部键比较：先比用户键，再比尾部（新版本在前）。
#[inline]
pub fn cmp_ikey(a: &[u8], b: &[u8]) -> Ordering {
    let (ua, ta) = a.split_at(a.len() - TRAILER);
    let (ub, tb) = b.split_at(b.len() - TRAILER);
    ua.cmp(ub).then_with(|| ta.cmp(tb))
}

pub fn encode_value(expire: u64, value: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(value.len() + 10);
    put_varint(&mut v, expire);
    v.extend_from_slice(value);
    v
}

/// 解出 (过期时间, 原始值)。
pub fn decode_value(enc: &[u8]) -> Option<(u64, &[u8])> {
    let (exp, n) = get_varint(enc)?;
    Some((exp, &enc[n..]))
}

/// 大于等于所有以 `prefix` 开头的键的最小上界；全是 0xff 时没有上界。
pub fn prefix_end(prefix: &[u8]) -> Option<Vec<u8>> {
    let mut v = prefix.to_vec();
    while let Some(last) = v.pop() {
        if last != 0xff {
            v.push(last + 1);
            return Some(v);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordering() {
        let a5 = make_ikey(b"a", 5, KIND_PUT);
        let a9 = make_ikey(b"a", 9, KIND_PUT);
        let ab = make_ikey(b"ab", 1, KIND_PUT);
        let b1 = make_ikey(b"b", 1, KIND_DEL);
        assert_eq!(cmp_ikey(&a9, &a5), Ordering::Less); // 新版本在前
        assert_eq!(cmp_ikey(&a5, &ab), Ordering::Less); // "a" < "ab"，与尾部字节无关
        assert_eq!(cmp_ikey(&ab, &b1), Ordering::Less);
        assert_eq!(split_ikey(&a9), (&b"a"[..], 9, KIND_PUT));
        assert_eq!(split_ikey(&b1), (&b"b"[..], 1, KIND_DEL));
        // 查找键排在同序列号的记录之前、更高序列号之后
        let s = seek_ikey(b"a", 7);
        assert_eq!(cmp_ikey(&a9, &s), Ordering::Less);
        assert_eq!(cmp_ikey(&s, &a5), Ordering::Less);
        let s5 = seek_ikey(b"a", 5);
        assert_ne!(cmp_ikey(&s5, &a5), Ordering::Greater);
        // 用户键包含 0xff 时也不能乱序
        let x = make_ikey(b"a\xff", 1, KIND_PUT);
        assert_eq!(cmp_ikey(&a5, &x), Ordering::Less);
        assert_eq!(split_ikey(&make_ikey(b"", MAX_SEQ, KIND_PUT)), (&b""[..], MAX_SEQ, KIND_PUT));
    }

    #[test]
    fn values_and_prefix() {
        let e = encode_value(1234567890123, b"hello");
        assert_eq!(decode_value(&e), Some((1234567890123, &b"hello"[..])));
        assert_eq!(decode_value(&encode_value(0, b"")), Some((0, &b""[..])));
        assert_eq!(decode_value(&[]), None);
        assert_eq!(prefix_end(b"abc"), Some(b"abd".to_vec()));
        assert_eq!(prefix_end(b"a\xff\xff"), Some(b"b".to_vec()));
        assert_eq!(prefix_end(b"\xff\xff"), None);
        assert_eq!(prefix_end(b""), None);
    }
}
