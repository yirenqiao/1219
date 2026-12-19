//! 写批次：一组原子生效的写入 / 删除，对应 WAL 里的一条记录。

use super::format::{KIND_DEL, KIND_PUT};
use crate::util::codec::{put_len_prefixed, put_varint, Reader};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Op {
    Put { key: Vec<u8>, value: Vec<u8>, expire: u64 },
    Del { key: Vec<u8> },
}

impl Op {
    pub fn key(&self) -> &[u8] {
        match self {
            Op::Put { key, .. } | Op::Del { key } => key,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct WriteBatch {
    pub ops: Vec<Op>,
    bytes: usize,
}

impl WriteBatch {
    pub fn new() -> WriteBatch {
        WriteBatch::default()
    }

    /// `expire` 是过期时间（Unix 毫秒），0 表示永不过期。
    pub fn put(&mut self, key: &[u8], value: &[u8], expire: u64) {
        self.bytes += key.len() + value.len() + 24;
        self.ops.push(Op::Put { key: key.to_vec(), value: value.to_vec(), expire });
    }

    pub fn delete(&mut self, key: &[u8]) {
        self.bytes += key.len() + 16;
        self.ops.push(Op::Del { key: key.to_vec() });
    }

    pub fn len(&self) -> usize {
        self.ops.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    pub fn approx_bytes(&self) -> usize {
        self.bytes
    }

    /// 编码成 WAL 负载：起始序列号 u64 | 操作数 u32 | 操作…
    /// 第 i 个操作的序列号是 `seq + i`。
    pub fn encode(&self, seq: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.bytes + 12);
        out.extend_from_slice(&seq.to_le_bytes());
        out.extend_from_slice(&(self.ops.len() as u32).to_le_bytes());
        for op in &self.ops {
            match op {
                Op::Put { key, value, expire } => {
                    out.push(KIND_PUT);
                    put_len_prefixed(&mut out, key);
                    put_varint(&mut out, *expire);
                    put_len_prefixed(&mut out, value);
                }
                Op::Del { key } => {
                    out.push(KIND_DEL);
                    put_len_prefixed(&mut out, key);
                }
            }
        }
        out
    }

    /// 解码；格式不对返回 None（不会 panic，也不会按声明的长度预分配）。
    pub fn decode(payload: &[u8]) -> Option<(u64, Vec<Op>)> {
        let mut r = Reader::new(payload);
        let seq = r.u64()?;
        let count = r.u32()? as usize;
        // 每个操作至少 2 字节，据此拒绝荒谬的计数
        if count > r.remaining() / 2 + 1 {
            return None;
        }
        let mut ops = Vec::with_capacity(count.min(1 << 16));
        for _ in 0..count {
            match r.u8()? {
                KIND_PUT => {
                    let key = r.len_prefixed()?.to_vec();
                    let expire = r.varint()?;
                    let value = r.len_prefixed()?.to_vec();
                    ops.push(Op::Put { key, value, expire });
                }
                KIND_DEL => ops.push(Op::Del { key: r.len_prefixed()?.to_vec() }),
                _ => return None,
            }
        }
        if !r.is_empty() {
            return None;
        }
        Some((seq, ops))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::rng::Rng;

    #[test]
    fn roundtrip() {
        let mut b = WriteBatch::new();
        b.put(b"k1", b"v1", 0);
        b.delete(b"k2");
        b.put(b"", b"", 1_700_000_000_000);
        b.put(&[0u8, 255, 10, 13], &vec![0xab; 5000], 5);
        let enc = b.encode(42);
        let (seq, ops) = WriteBatch::decode(&enc).unwrap();
        assert_eq!(seq, 42);
        assert_eq!(ops, b.ops);
        assert_eq!(WriteBatch::decode(&WriteBatch::new().encode(7)), Some((7, vec![])));
    }

    #[test]
    fn decode_rejects_damage_without_panic() {
        let mut b = WriteBatch::new();
        b.put(b"key", b"value", 9);
        b.delete(b"gone");
        let enc = b.encode(1);
        for cut in 0..enc.len() {
            assert!(WriteBatch::decode(&enc[..cut]).is_none(), "cut={cut}");
        }
        let mut extra = enc.clone();
        extra.push(0);
        assert!(WriteBatch::decode(&extra).is_none());
        // 随机垃圾：只要求不 panic
        let mut rng = Rng::new(7);
        for _ in 0..20_000 {
            let n = rng.below(64) as usize;
            let _ = WriteBatch::decode(&rng.bytes(n));
        }
        // 声明 40 亿个操作
        let mut huge = 1u64.to_le_bytes().to_vec();
        huge.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(WriteBatch::decode(&huge).is_none());
    }
}
