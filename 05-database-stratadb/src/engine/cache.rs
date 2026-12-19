//! 数据块缓存：按字节预算淘汰的分片 LRU。

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// 解析好的数据块：原始字节 + 每条记录的起始偏移。
pub struct Block {
    pub data: Vec<u8>,
    pub offsets: Vec<u32>,
}

impl Block {
    pub fn charge(&self) -> usize {
        self.data.len() + self.offsets.len() * 4 + 96
    }
}

struct Shard {
    map: HashMap<(u64, u64), (Arc<Block>, u64)>,
    order: BTreeMap<u64, (u64, u64)>,
    used: usize,
    tick: u64,
}

pub struct BlockCache {
    shards: Vec<Mutex<Shard>>,
    capacity_per_shard: usize,
    pub hits: AtomicU64,
    pub misses: AtomicU64,
    pub evictions: AtomicU64,
}

const SHARDS: usize = 16;

impl BlockCache {
    pub fn new(capacity_bytes: usize) -> BlockCache {
        BlockCache {
            shards: (0..SHARDS).map(|_| Mutex::new(Shard { map: HashMap::new(), order: BTreeMap::new(), used: 0, tick: 0 })).collect(),
            capacity_per_shard: capacity_bytes / SHARDS,
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
            evictions: AtomicU64::new(0),
        }
    }

    fn shard(&self, file: u64, offset: u64) -> &Mutex<Shard> {
        let h = (file.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ offset.wrapping_mul(0xC2B2_AE3D_27D4_EB4F)) >> 32;
        &self.shards[h as usize % SHARDS]
    }

    pub fn get(&self, file: u64, offset: u64) -> Option<Arc<Block>> {
        let mut s = self.shard(file, offset).lock().unwrap_or_else(|e| e.into_inner());
        s.tick += 1;
        let tick = s.tick;
        let hit = match s.map.get_mut(&(file, offset)) {
            Some((b, t)) => {
                let old = *t;
                *t = tick;
                Some((b.clone(), old))
            }
            None => None,
        };
        match hit {
            Some((b, old)) => {
                s.order.remove(&old);
                s.order.insert(tick, (file, offset));
                self.hits.fetch_add(1, Ordering::Relaxed);
                Some(b)
            }
            None => {
                self.misses.fetch_add(1, Ordering::Relaxed);
                None
            }
        }
    }

    pub fn insert(&self, file: u64, offset: u64, block: Arc<Block>) {
        let charge = block.charge();
        if charge > self.capacity_per_shard {
            return; // 比整个分片还大的块不缓存
        }
        let mut s = self.shard(file, offset).lock().unwrap_or_else(|e| e.into_inner());
        s.tick += 1;
        let tick = s.tick;
        if let Some((old, t)) = s.map.insert((file, offset), (block, tick)) {
            s.order.remove(&t);
            s.used -= old.charge();
        }
        s.order.insert(tick, (file, offset));
        s.used += charge;
        while s.used > self.capacity_per_shard {
            let Some((&t, &key)) = s.order.iter().next() else { break };
            s.order.remove(&t);
            if let Some((b, _)) = s.map.remove(&key) {
                s.used -= b.charge();
                self.evictions.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// 文件被删除后丢弃它的缓存块。
    pub fn evict_file(&self, file: u64) {
        for sh in &self.shards {
            let mut s = sh.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<(u64, u64)> = s.map.keys().filter(|k| k.0 == file).cloned().collect();
            for k in keys {
                if let Some((b, t)) = s.map.remove(&k) {
                    s.order.remove(&t);
                    s.used -= b.charge();
                }
            }
        }
    }

    pub fn used_bytes(&self) -> usize {
        self.shards.iter().map(|s| s.lock().unwrap_or_else(|e| e.into_inner()).used).sum()
    }

    pub fn capacity(&self) -> usize {
        self.capacity_per_shard * SHARDS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blk(n: usize) -> Arc<Block> {
        Arc::new(Block { data: vec![0; n], offsets: vec![0] })
    }

    #[test]
    fn respects_budget_and_lru_order() {
        let c = BlockCache::new(16 * 10_000);
        for i in 0..10_000u64 {
            c.insert(1, i * 4096, blk(1000));
            assert!(c.used_bytes() <= c.capacity());
        }
        assert!(c.evictions.load(Ordering::Relaxed) > 0);
        assert!(c.used_bytes() > c.capacity() / 2);
        // 最近插入的还在
        assert!(c.get(1, 9999 * 4096).is_some());
        assert!(c.get(1, 0).is_none());
        c.evict_file(1);
        assert_eq!(c.used_bytes(), 0);
        assert!(c.get(1, 9999 * 4096).is_none());
    }

    #[test]
    fn touch_protects_from_eviction() {
        // 找出落在同一分片的若干键，验证“最近访问的不被淘汰”
        let c = BlockCache::new(16 * 3500);
        let target = c.shard(7, 0) as *const _;
        let same: Vec<u64> = (0..10_000u64).filter(|o| std::ptr::eq(c.shard(7, *o), target)).take(4).collect();
        c.insert(7, same[0], blk(1000));
        c.insert(7, same[1], blk(1000));
        c.insert(7, same[2], blk(1000));
        assert!(c.get(7, same[0]).is_some()); // 访问最旧的
        c.insert(7, same[3], blk(1000)); // 触发淘汰：应淘汰 same[1]
        assert!(c.get(7, same[0]).is_some());
        assert!(c.get(7, same[1]).is_none());
        assert!(c.get(7, same[3]).is_some());
    }

    #[test]
    fn oversized_block_not_cached_and_replace_updates_usage() {
        let c = BlockCache::new(16 * 1000);
        c.insert(1, 0, blk(5000));
        assert_eq!(c.used_bytes(), 0);
        c.insert(1, 0, blk(100));
        let u = c.used_bytes();
        c.insert(1, 0, blk(100));
        assert_eq!(c.used_bytes(), u);
    }
}
