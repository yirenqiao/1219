//! 存储引擎：LSM 树。
//!
//! 写入先追加到 WAL，再进入内存表；内存表写满后冻结并刷成 L0 的 SSTable；
//! 后台线程做分层合并（leveled compaction），丢弃被覆盖的旧版本、删除标记和过期的键。

pub mod backup;
pub mod batch;
pub mod bloom;
pub mod cache;
pub mod compaction;
pub mod db;
pub mod env;
pub mod format;
pub mod iter;
pub mod logfile;
pub mod memtable;
pub mod sstable;
#[doc(hidden)]
pub mod testutil;
pub mod version;
pub mod wal;

pub use backup::{restore, verify_dir, BackupInfo, VerifyReport};
pub use batch::WriteBatch;
pub use db::{Db, DbIter, DbStats, Entry, Item, LevelStats, Options, RecoveryInfo, ScanFn, Snapshot, SyncPolicy, Txn};
