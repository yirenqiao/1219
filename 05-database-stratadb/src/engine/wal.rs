//! 预写日志（WAL）：每个内存表对应一个日志文件；支持成组 fsync。

use super::env::Faults;
use super::logfile::{LogWriter, FILE_HEADER};
use crate::i18n::{Error, Result};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

pub const WAL_MAGIC: &[u8; 8] = b"STRATWAL";

struct SyncState {
    /// 已经 fsync 到的偏移。
    synced: u64,
    /// 是否有线程正在 fsync。
    syncing: bool,
    /// fsync 失败后不可恢复（内核可能已经丢弃了脏页），之后的同步一律失败。
    failed: Option<Error>,
}

pub struct Wal {
    pub number: u64,
    path: PathBuf,
    writer: Mutex<LogWriter>,
    sync_file: File,
    faults: Option<Arc<Faults>>,
    written: AtomicU64,
    state: Mutex<SyncState>,
    cv: Condvar,
}

impl Wal {
    pub fn create(dir: &Path, number: u64, faults: Option<Arc<Faults>>) -> Result<Wal> {
        let path = dir.join(wal_name(number));
        let writer = LogWriter::create(&path, WAL_MAGIC, faults.clone())?;
        let sync_file = writer.try_clone_file().map_err(|e| Error::io(path.display(), e))?;
        // 文件头和目录项都要落盘，否则断电后整个日志文件可能消失
        let res = Faults::check_sync(&faults).and_then(|_| sync_file.sync_all()).and_then(|_| super::env::sync_dir(dir));
        if let Err(e) = res {
            let _ = std::fs::remove_file(&path);
            return Err(Error::io(path.display(), e));
        }
        Ok(Wal {
            number,
            path,
            writer: Mutex::new(writer),
            sync_file,
            faults,
            written: AtomicU64::new(FILE_HEADER as u64),
            state: Mutex::new(SyncState { synced: FILE_HEADER as u64, syncing: false, failed: None }),
            cv: Condvar::new(),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn size(&self) -> u64 {
        self.written.load(Ordering::Acquire)
    }

    /// 追加一条记录（已交给操作系统，但不保证落盘），返回结束偏移。
    pub fn append(&self, payload: &[u8]) -> Result<u64> {
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let end = w.append(payload)?;
        self.written.store(end, Ordering::Release);
        Ok(end)
    }

    pub fn is_broken(&self) -> bool {
        self.writer.lock().unwrap_or_else(|e| e.into_inner()).is_broken()
    }

    /// 是否有尚未 fsync 的数据。
    pub fn dirty(&self) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.synced < self.written.load(Ordering::Acquire)
    }

    /// 保证偏移 `upto` 之前的内容已经 fsync。并发调用会合并成一次 fsync（成组提交）。
    pub fn sync_upto(&self, upto: u64) -> Result<()> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(e) = &st.failed {
                return Err(e.clone());
            }
            if st.synced >= upto {
                return Ok(());
            }
            if st.syncing {
                st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                continue;
            }
            st.syncing = true;
            drop(st);
            // 先读出“已写入”的位置再 fsync：fsync 覆盖的范围只会更大
            let target = self.written.load(Ordering::Acquire);
            let res = Faults::check_sync(&self.faults).and_then(|_| self.sync_file.sync_data());
            st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.syncing = false;
            match res {
                Ok(()) => st.synced = st.synced.max(target),
                Err(e) => st.failed = Some(Error::new("io", "err.wal_sync", vec![("file", self.path.display().to_string()), ("detail", e.to_string())])),
            }
            self.cv.notify_all();
        }
    }

    pub fn sync_all(&self) -> Result<()> {
        self.sync_upto(self.written.load(Ordering::Acquire))
    }
}

pub fn wal_name(number: u64) -> String {
    format!("{:06}.wal", number)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::logfile::{read_log, TailMode};
    use crate::engine::testutil::TempDir;

    #[test]
    fn group_sync_from_many_threads() {
        let d = TempDir::new("wal-group");
        let wal = Arc::new(Wal::create(d.path(), 3, None).unwrap());
        let mut hs = Vec::new();
        for t in 0..8u8 {
            let wal = wal.clone();
            hs.push(std::thread::spawn(move || {
                for i in 0..200u32 {
                    let mut p = vec![t];
                    p.extend_from_slice(&i.to_le_bytes());
                    let end = wal.append(&p).unwrap();
                    wal.sync_upto(end).unwrap();
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        assert!(!wal.dirty());
        let c = read_log(wal.path(), WAL_MAGIC, TailMode::Strict).unwrap();
        assert_eq!(c.records.len(), 1600);
        // 每个线程自己的记录保持顺序
        let mut next = [0u32; 8];
        for r in &c.records {
            let p = &c.data[r.clone()];
            let i = u32::from_le_bytes([p[1], p[2], p[3], p[4]]);
            assert_eq!(i, next[p[0] as usize]);
            next[p[0] as usize] += 1;
        }
    }

    #[test]
    fn sync_failure_is_sticky() {
        let d = TempDir::new("wal-syncfail");
        let faults = Arc::new(Faults::default());
        let wal = Wal::create(d.path(), 1, Some(faults.clone())).unwrap();
        let end = wal.append(b"x").unwrap();
        faults.fail_sync.store(true, Ordering::SeqCst);
        assert!(wal.sync_upto(end).is_err());
        faults.fail_sync.store(false, Ordering::SeqCst);
        // fsync 失败后不能假装后续的 fsync 能补救
        assert!(wal.sync_upto(end).is_err());
    }
}
