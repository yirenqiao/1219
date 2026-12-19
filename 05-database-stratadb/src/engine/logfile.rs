//! 带校验的记录日志，WAL 与 MANIFEST 共用。
//!
//! 文件头（16 字节）：魔数 8 字节 | 格式版本 u32 | 前 12 字节的 CRC-32C。
//! 每条记录：长度 u32 | 长度字段的 CRC-32C | 负载的 CRC-32C | 负载。
//! 长度字段单独校验，所以“长度被翻转一位”不会被误判成“文件尾部写了一半”。

use super::env::{Faults, WFile};
use crate::i18n::{Error, Result};
use crate::util::crc32c::crc32c;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

pub const FILE_HEADER: usize = 16;
pub const REC_HEADER: usize = 12;
pub const FORMAT_VERSION: u32 = 1;
/// 单条记录的上限（1 GiB），防止损坏的长度字段导致巨量分配。
pub const MAX_RECORD: u32 = 1 << 30;

const LEN_CRC_SALT: u32 = 0x5354_5241; // "STRA"

fn len_crc(len: u32) -> u32 {
    crc32c(&len.to_le_bytes()) ^ LEN_CRC_SALT
}

pub fn file_header(magic: &[u8; 8]) -> [u8; FILE_HEADER] {
    let mut h = [0u8; FILE_HEADER];
    h[..8].copy_from_slice(magic);
    h[8..12].copy_from_slice(&FORMAT_VERSION.to_le_bytes());
    let c = crc32c(&h[..12]);
    h[12..].copy_from_slice(&c.to_le_bytes());
    h
}

pub fn encode_record(payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(REC_HEADER + payload.len());
    let len = payload.len() as u32;
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(&len_crc(len).to_le_bytes());
    buf.extend_from_slice(&crc32c(payload).to_le_bytes());
    buf.extend_from_slice(payload);
    buf
}

pub struct LogWriter {
    f: WFile,
    /// 写入失败且无法把文件截回完好状态时置位：之后的追加一律拒绝。
    broken: bool,
}

impl LogWriter {
    pub fn create(path: &Path, magic: &[u8; 8], faults: Option<Arc<Faults>>) -> Result<LogWriter> {
        let mut f = WFile::create(path, faults).map_err(|e| Error::io(path.display(), e))?;
        if let Err(e) = f.write_all(&file_header(magic)) {
            let _ = std::fs::remove_file(path);
            return Err(Error::io(path.display(), e));
        }
        Ok(LogWriter { f, broken: false })
    }

    pub fn len(&self) -> u64 {
        self.f.len()
    }

    pub fn is_empty(&self) -> bool {
        self.f.len() <= FILE_HEADER as u64
    }

    pub fn is_broken(&self) -> bool {
        self.broken
    }

    /// 追加一条记录，返回记录结束处的文件偏移。
    /// 失败时把文件截回追加前的长度，保证日志里不会留下半条记录。
    pub fn append(&mut self, payload: &[u8]) -> Result<u64> {
        if self.broken {
            return Err(Error::new("io", "err.log_broken", vec![("file", self.f.path().display().to_string())]));
        }
        if payload.len() as u64 > MAX_RECORD as u64 {
            return Err(Error::invalid("err.batch_too_large", vec![("max", MAX_RECORD.to_string())]));
        }
        let before = self.f.len();
        let rec = encode_record(payload);
        match self.f.write_all(&rec) {
            Ok(()) => Ok(self.f.len()),
            Err(e) => {
                if self.f.truncate_to(before).is_err() {
                    self.broken = true;
                }
                Err(Error::io(self.f.path().display(), e))
            }
        }
    }

    pub fn sync(&self) -> Result<()> {
        self.f.sync().map_err(|e| Error::io(self.f.path().display(), e))
    }

    pub fn try_clone_file(&self) -> std::io::Result<std::fs::File> {
        self.f.try_clone_file()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TailMode {
    /// 任何异常都算损坏。
    Strict,
    /// 允许最后一条记录写了一半（崩溃时正在追加）。
    TornTail,
    /// 抢救模式：遇到第一处异常就停止，保留之前的记录。
    Salvage,
}

pub struct LogContents {
    pub data: Vec<u8>,
    /// 每条完好记录的负载在 `data` 中的范围。
    pub records: Vec<Range<usize>>,
    /// 完好内容的结束偏移。
    pub valid_len: u64,
    /// 被丢弃的尾部字节数（写了一半的记录或抢救模式下跳过的内容）。
    pub dropped: u64,
}

impl std::fmt::Debug for LogContents {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "LogContents {{ records: {}, valid_len: {}, dropped: {} }}", self.records.len(), self.valid_len, self.dropped)
    }
}

/// 读取并校验整个日志文件。
pub fn read_log(path: &Path, magic: &[u8; 8], mode: TailMode) -> Result<LogContents> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let data = std::fs::read(path).map_err(|e| Error::io(path.display(), e))?;
    let bad_header = || Error::corruption("err.corrupt.log_header", vec![("file", name.clone())]);
    let bad_record = |off: usize| Error::corruption("err.corrupt.log_record", vec![("file", name.clone()), ("offset", off.to_string())]);

    if data.len() < FILE_HEADER {
        // 文件头都没写完：只有“正在创建时崩溃”才会这样
        let all_prefix = data.iter().zip(file_header(magic).iter()).all(|(a, b)| a == b);
        if mode != TailMode::Strict && (all_prefix || data.iter().all(|b| *b == 0)) {
            let dropped = data.len() as u64;
            return Ok(LogContents { data, records: Vec::new(), valid_len: 0, dropped });
        }
        if mode == TailMode::Salvage {
            let dropped = data.len() as u64;
            return Ok(LogContents { data, records: Vec::new(), valid_len: 0, dropped });
        }
        return Err(bad_header());
    }
    if data[..FILE_HEADER] != file_header(magic) {
        return Err(bad_header());
    }

    let mut records = Vec::new();
    let mut off = FILE_HEADER;
    let total = data.len();
    let mut problem: Option<usize> = None;
    while off < total {
        let rem = total - off;
        if rem < REC_HEADER {
            // 记录头不完整：只可能是尾部写了一半
            problem = Some(off);
            if mode == TailMode::Strict {
                return Err(bad_record(off));
            }
            break;
        }
        let len = u32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
        let lcrc = u32::from_le_bytes([data[off + 4], data[off + 5], data[off + 6], data[off + 7]]);
        let pcrc = u32::from_le_bytes([data[off + 8], data[off + 9], data[off + 10], data[off + 11]]);
        if lcrc != len_crc(len) || len > MAX_RECORD {
            // 长度字段不可信。只有“剩余部分全是 0”（文件被预先延长但数据没落盘）才算写了一半
            let zeros = data[off..].iter().all(|b| *b == 0);
            if (mode == TailMode::TornTail && zeros) || mode == TailMode::Salvage {
                problem = Some(off);
                break;
            }
            return Err(bad_record(off));
        }
        let end = off + REC_HEADER + len as usize;
        if end > total {
            // 负载没写完
            if mode == TailMode::Strict {
                return Err(bad_record(off));
            }
            problem = Some(off);
            break;
        }
        if crc32c(&data[off + REC_HEADER..end]) != pcrc {
            // 负载校验失败：只有它是文件里最后一条记录时才可能是“写了一半”
            if (mode == TailMode::TornTail && end == total) || mode == TailMode::Salvage {
                problem = Some(off);
                break;
            }
            return Err(bad_record(off));
        }
        records.push(off + REC_HEADER..end);
        off = end;
    }
    let valid_len = problem.unwrap_or(off) as u64;
    let dropped = total as u64 - valid_len;
    Ok(LogContents { data, records, valid_len, dropped })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::testutil::TempDir;

    const MAGIC: &[u8; 8] = b"TESTLOG1";

    fn write_log(path: &Path, payloads: &[Vec<u8>]) {
        let mut w = LogWriter::create(path, MAGIC, None).unwrap();
        for p in payloads {
            w.append(p).unwrap();
        }
        w.sync().unwrap();
    }

    fn payloads() -> Vec<Vec<u8>> {
        vec![b"first".to_vec(), vec![], vec![7u8; 1000], b"last record".to_vec()]
    }

    #[test]
    fn roundtrip() {
        let d = TempDir::new("log-rt");
        let p = d.path().join("a.log");
        write_log(&p, &payloads());
        let c = read_log(&p, MAGIC, TailMode::Strict).unwrap();
        let got: Vec<Vec<u8>> = c.records.iter().map(|r| c.data[r.clone()].to_vec()).collect();
        assert_eq!(got, payloads());
        assert_eq!(c.dropped, 0);
        assert_eq!(c.valid_len, std::fs::metadata(&p).unwrap().len());
        // 魔数不同必须拒绝
        assert!(read_log(&p, b"OTHERLOG", TailMode::Salvage).unwrap_err().is_corruption());
    }

    /// 在每一个字节处截断：TornTail 模式下总能恢复出一个完整的前缀，Strict 模式下除了记录边界都报损坏。
    #[test]
    fn truncate_at_every_offset() {
        let d = TempDir::new("log-trunc");
        let p = d.path().join("a.log");
        write_log(&p, &payloads());
        let full = std::fs::read(&p).unwrap();
        let mut boundaries = vec![FILE_HEADER];
        for pl in payloads() {
            boundaries.push(boundaries.last().unwrap() + REC_HEADER + pl.len());
        }
        for cut in 0..=full.len() {
            let q = d.path().join("cut.log");
            std::fs::write(&q, &full[..cut]).unwrap();
            let c = read_log(&q, MAGIC, TailMode::TornTail).unwrap_or_else(|e| panic!("cut={cut}: {e}"));
            let expect = boundaries.iter().filter(|b| **b <= cut).count().saturating_sub(1);
            assert_eq!(c.records.len(), expect, "cut={cut}");
            for (r, pl) in c.records.iter().zip(payloads()) {
                assert_eq!(&c.data[r.clone()], &pl[..]);
            }
            let strict = read_log(&q, MAGIC, TailMode::Strict);
            if boundaries.contains(&cut) {
                assert_eq!(strict.unwrap().records.len(), expect);
            } else {
                assert!(strict.unwrap_err().is_corruption(), "cut={cut}");
            }
        }
    }

    /// 翻转每一个比特：要么报损坏，要么（仅限最后一条记录的负载）被当作写了一半而丢弃；
    /// 绝不能返回与原始内容不同的记录。
    #[test]
    fn bit_flip_everywhere() {
        let d = TempDir::new("log-flip");
        let p = d.path().join("a.log");
        write_log(&p, &payloads());
        let full = std::fs::read(&p).unwrap();
        let orig = payloads();
        let last_start = full.len() - (REC_HEADER + orig.last().unwrap().len());
        for byte in 0..full.len() {
            for bit in [0u8, 3, 7] {
                let mut m = full.clone();
                m[byte] ^= 1 << bit;
                let q = d.path().join("flip.log");
                std::fs::write(&q, &m).unwrap();
                for mode in [TailMode::Strict, TailMode::TornTail, TailMode::Salvage] {
                    match read_log(&q, MAGIC, mode) {
                        Err(e) => assert!(e.is_corruption()),
                        Ok(c) => {
                            assert!(mode != TailMode::Strict, "Strict 模式不应接受翻转 byte={byte}");
                            // 返回的记录必须是原始记录的前缀
                            assert!(c.records.len() < orig.len(), "byte={byte} bit={bit}");
                            for (r, pl) in c.records.iter().zip(&orig) {
                                assert_eq!(&c.data[r.clone()], &pl[..]);
                            }
                            if mode == TailMode::TornTail {
                                // 只有最后一条记录的“负载或负载校验”被破坏才允许静默丢弃
                                assert!(byte >= last_start + 8, "TornTail 接受了中间的损坏 byte={byte}");
                                assert_eq!(c.records.len(), orig.len() - 1);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn zero_extended_tail_is_torn_not_corrupt() {
        let d = TempDir::new("log-zero");
        let p = d.path().join("a.log");
        write_log(&p, &payloads());
        let mut full = std::fs::read(&p).unwrap();
        full.extend_from_slice(&[0u8; 4096]);
        std::fs::write(&p, &full).unwrap();
        let c = read_log(&p, MAGIC, TailMode::TornTail).unwrap();
        assert_eq!(c.records.len(), 4);
        assert_eq!(c.dropped, 4096);
        assert!(read_log(&p, MAGIC, TailMode::Strict).is_err());
        // 尾部是非零垃圾：TornTail 必须报损坏，Salvage 保留前面的记录
        let n = full.len();
        full[n - 100] = 0x5a;
        std::fs::write(&p, &full).unwrap();
        assert!(read_log(&p, MAGIC, TailMode::TornTail).unwrap_err().is_corruption());
        assert_eq!(read_log(&p, MAGIC, TailMode::Salvage).unwrap().records.len(), 4);
    }

    #[test]
    fn failed_append_leaves_no_partial_record() {
        let d = TempDir::new("log-full");
        let p = d.path().join("a.log");
        let faults = Arc::new(Faults::default());
        let mut w = LogWriter::create(&p, MAGIC, Some(faults.clone())).unwrap();
        w.append(b"one").unwrap();
        faults.write_budget.store(10, std::sync::atomic::Ordering::SeqCst);
        assert!(w.append(&[9u8; 100]).is_err());
        faults.write_budget.store(-1, std::sync::atomic::Ordering::SeqCst);
        w.append(b"two").unwrap();
        let c = read_log(&p, MAGIC, TailMode::Strict).unwrap();
        let got: Vec<&[u8]> = c.records.iter().map(|r| &c.data[r.clone()]).collect();
        assert_eq!(got, vec![&b"one"[..], &b"two"[..]]);
    }
}
