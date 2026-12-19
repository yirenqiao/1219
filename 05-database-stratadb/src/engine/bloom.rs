//! 布隆过滤器：每个 SSTable 一个，建立在用户键上。

/// 64 位哈希（FNV-1a 加一轮雪崩混合）。
pub fn hash_key(key: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in key {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

/// 构建过滤器。布局：位数组 | 探测次数 k（1 字节）。
pub fn build(hashes: &[u64], bits_per_key: usize) -> Vec<u8> {
    let bits_per_key = bits_per_key.clamp(1, 64);
    let k = ((bits_per_key as f64 * 0.69) as usize).clamp(1, 30);
    let bits = (hashes.len() * bits_per_key).max(64);
    let bytes = bits.div_ceil(8);
    let bits = bytes * 8;
    let mut out = vec![0u8; bytes + 1];
    for &h in hashes {
        let mut x = h;
        let delta = h.rotate_left(17) | 1;
        for _ in 0..k {
            let pos = (x % bits as u64) as usize;
            out[pos / 8] |= 1 << (pos % 8);
            x = x.wrapping_add(delta);
        }
    }
    out[bytes] = k as u8;
    out
}

/// 可能包含返回 true；一定不包含返回 false。格式异常时保守地返回 true。
pub fn may_contain(filter: &[u8], h: u64) -> bool {
    if filter.len() < 2 {
        return true;
    }
    let bytes = filter.len() - 1;
    let k = filter[bytes] as usize;
    if k == 0 || k > 30 {
        return true;
    }
    let bits = (bytes * 8) as u64;
    let mut x = h;
    let delta = h.rotate_left(17) | 1;
    for _ in 0..k {
        let pos = (x % bits) as usize;
        if filter[pos / 8] & (1 << (pos % 8)) == 0 {
            return false;
        }
        x = x.wrapping_add(delta);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_false_negatives_and_low_false_positive_rate() {
        for n in [1usize, 10, 1000, 100_000] {
            let hashes: Vec<u64> = (0..n).map(|i| hash_key(format!("key-{i}").as_bytes())).collect();
            let f = build(&hashes, 10);
            for h in &hashes {
                assert!(may_contain(&f, *h));
            }
            let probes = 100_000;
            let fp = (0..probes).filter(|i| may_contain(&f, hash_key(format!("absent-{i}").as_bytes()))).count();
            let rate = fp as f64 / probes as f64;
            // 每键 10 位、k=6 的理论误判率约 0.8%
            assert!(rate < 0.02, "n={n} 误判率 {rate}");
        }
    }

    #[test]
    fn degenerate_filters() {
        assert!(may_contain(&[], 1));
        assert!(may_contain(&[0], 1));
        assert!(may_contain(&[0, 0, 0, 99], 1)); // k 不合法：保守处理
        let f = build(&[], 10);
        assert!(!may_contain(&f, hash_key(b"x")));
    }
}
