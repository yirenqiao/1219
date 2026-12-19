//! 运行指标：命令计数、延迟直方图、每秒吞吐采样、慢查询日志。

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

const BUCKETS: usize = 160;

/// 对数刻度的延迟直方图（单位微秒），每个 2 的幂分成 4 档，相对误差约 19%。
pub struct Histogram {
    buckets: Vec<AtomicU64>,
    count: AtomicU64,
    sum: AtomicU64,
    max: AtomicU64,
}

impl Default for Histogram {
    fn default() -> Self {
        Histogram { buckets: (0..BUCKETS).map(|_| AtomicU64::new(0)).collect(), count: AtomicU64::new(0), sum: AtomicU64::new(0), max: AtomicU64::new(0) }
    }
}

fn bucket_of(v: u64) -> usize {
    if v < 4 {
        return v as usize;
    }
    let lz = 63 - v.leading_zeros() as usize; // 最高位的位置，>= 2
    let idx = (lz - 1) * 4 + ((v >> (lz - 2)) & 3) as usize;
    idx.min(BUCKETS - 1)
}

/// 桶的上界（含）。
fn bucket_upper(idx: usize) -> u64 {
    if idx < 4 {
        return idx as u64;
    }
    let lz = idx / 4 + 1;
    let sub = (idx % 4) as u64;
    ((4 + sub + 1) << (lz - 2)) - 1
}

impl Histogram {
    pub fn record(&self, micros: u64) {
        self.buckets[bucket_of(micros)].fetch_add(1, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
        self.sum.fetch_add(micros, Ordering::Relaxed);
        self.max.fetch_max(micros, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> HistSnapshot {
        HistSnapshot {
            buckets: self.buckets.iter().map(|b| b.load(Ordering::Relaxed)).collect(),
            count: self.count.load(Ordering::Relaxed),
            sum: self.sum.load(Ordering::Relaxed),
            max: self.max.load(Ordering::Relaxed),
        }
    }

    pub fn reset(&self) {
        for b in &self.buckets {
            b.store(0, Ordering::Relaxed);
        }
        self.count.store(0, Ordering::Relaxed);
        self.sum.store(0, Ordering::Relaxed);
        self.max.store(0, Ordering::Relaxed);
    }
}

#[derive(Clone, Debug, Default)]
pub struct HistSnapshot {
    pub buckets: Vec<u64>,
    pub count: u64,
    pub sum: u64,
    pub max: u64,
}

impl HistSnapshot {
    pub fn merge(&mut self, other: &HistSnapshot) {
        if self.buckets.len() < other.buckets.len() {
            self.buckets.resize(other.buckets.len(), 0);
        }
        for (a, b) in self.buckets.iter_mut().zip(&other.buckets) {
            *a += b;
        }
        self.count += other.count;
        self.sum += other.sum;
        self.max = self.max.max(other.max);
    }

    /// 分位数（微秒）。没有样本时返回 0。
    pub fn percentile(&self, p: f64) -> u64 {
        let total: u64 = self.buckets.iter().sum();
        if total == 0 {
            return 0;
        }
        let rank = ((p / 100.0) * total as f64).ceil().max(1.0) as u64;
        let mut acc = 0;
        for (i, c) in self.buckets.iter().enumerate() {
            acc += c;
            if acc >= rank {
                return bucket_upper(i).min(self.max.max(1));
            }
        }
        self.max
    }

    pub fn mean(&self) -> f64 {
        if self.count == 0 {
            0.0
        } else {
            self.sum as f64 / self.count as f64
        }
    }
}

/// 一秒钟的采样。
#[derive(Clone, Copy, Debug, Default)]
pub struct Sample {
    pub unix_ms: u64,
    pub ops: u64,
    pub net_in: u64,
    pub net_out: u64,
    pub p99_us: u64,
    pub clients: u64,
}

#[derive(Clone, Debug)]
pub struct SlowEntry {
    pub id: u64,
    pub unix_ms: u64,
    pub micros: u64,
    /// 截断后的参数（最多 8 个，每个最多 64 字节）。
    pub args: Vec<Vec<u8>>,
    pub total_args: usize,
    pub client: String,
    pub name: String,
}

pub struct Metrics {
    pub started: Instant,
    pub started_unix_ms: u64,
    pub commands: AtomicU64,
    pub errors: AtomicU64,
    pub connections_total: AtomicU64,
    pub connections_rejected: AtomicU64,
    pub net_in: AtomicU64,
    pub net_out: AtomicU64,
    pub auth_failures: AtomicU64,
    pub protocol_errors: AtomicU64,
    pub keyspace_hits: AtomicU64,
    pub keyspace_misses: AtomicU64,
    /// 启动以来的全部延迟。
    pub latency_total: Histogram,
    /// 最近窗口：当前桶与上一个桶，每 30 秒轮换。
    latency_cur: Histogram,
    latency_prev: Mutex<HistSnapshot>,
    /// 采样线程上次看到的计数。
    last: Mutex<(u64, u64, u64, u32)>,
    samples: Mutex<VecDeque<Sample>>,
    per_command: Mutex<BTreeMap<&'static str, (u64, u64)>>,
    slowlog: Mutex<(u64, VecDeque<SlowEntry>)>,
    sec_hist: Histogram,
}

pub const SAMPLE_CAPACITY: usize = 300;

impl Default for Metrics {
    fn default() -> Self {
        Metrics {
            started: Instant::now(),
            started_unix_ms: crate::util::system_now_ms(),
            commands: AtomicU64::new(0),
            errors: AtomicU64::new(0),
            connections_total: AtomicU64::new(0),
            connections_rejected: AtomicU64::new(0),
            net_in: AtomicU64::new(0),
            net_out: AtomicU64::new(0),
            auth_failures: AtomicU64::new(0),
            protocol_errors: AtomicU64::new(0),
            keyspace_hits: AtomicU64::new(0),
            keyspace_misses: AtomicU64::new(0),
            latency_total: Histogram::default(),
            latency_cur: Histogram::default(),
            latency_prev: Mutex::new(HistSnapshot::default()),
            last: Mutex::new((0, 0, 0, 0)),
            samples: Mutex::new(VecDeque::new()),
            per_command: Mutex::new(BTreeMap::new()),
            slowlog: Mutex::new((0, VecDeque::new())),
            sec_hist: Histogram::default(),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Metrics {
    pub fn record_command(&self, name: &'static str, micros: u64, is_error: bool) {
        self.commands.fetch_add(1, Ordering::Relaxed);
        if is_error {
            self.errors.fetch_add(1, Ordering::Relaxed);
        }
        self.latency_total.record(micros);
        self.latency_cur.record(micros);
        self.sec_hist.record(micros);
        let mut pc = lock(&self.per_command);
        let e = pc.entry(name).or_insert((0, 0));
        e.0 += 1;
        e.1 += micros;
    }

    pub fn per_command(&self) -> Vec<(&'static str, u64, u64)> {
        lock(&self.per_command).iter().map(|(k, v)| (*k, v.0, v.1)).collect()
    }

    /// 最近约 30–60 秒的延迟分布。
    pub fn recent_latency(&self) -> HistSnapshot {
        let mut s = lock(&self.latency_prev).clone();
        s.merge(&self.latency_cur.snapshot());
        s
    }

    /// 每秒由采样线程调用一次。
    pub fn tick(&self, clients: u64) {
        let cmds = self.commands.load(Ordering::Relaxed);
        let nin = self.net_in.load(Ordering::Relaxed);
        let nout = self.net_out.load(Ordering::Relaxed);
        let mut last = lock(&self.last);
        let sec = self.sec_hist.snapshot();
        self.sec_hist.reset();
        let sample = Sample {
            unix_ms: crate::util::system_now_ms(),
            ops: cmds.saturating_sub(last.0),
            net_in: nin.saturating_sub(last.1),
            net_out: nout.saturating_sub(last.2),
            p99_us: sec.percentile(99.0),
            clients,
        };
        last.0 = cmds;
        last.1 = nin;
        last.2 = nout;
        last.3 += 1;
        if last.3 >= 30 {
            last.3 = 0;
            let cur = self.latency_cur.snapshot();
            self.latency_cur.reset();
            *lock(&self.latency_prev) = cur;
        }
        drop(last);
        let mut s = lock(&self.samples);
        s.push_back(sample);
        while s.len() > SAMPLE_CAPACITY {
            s.pop_front();
        }
    }

    pub fn samples(&self) -> Vec<Sample> {
        lock(&self.samples).iter().cloned().collect()
    }

    /// 最近一秒的吞吐。
    pub fn ops_per_sec(&self) -> u64 {
        lock(&self.samples).back().map(|s| s.ops).unwrap_or(0)
    }

    pub fn slowlog_add(&self, max_len: usize, micros: u64, args: &[Vec<u8>], client: &str, name: &str) {
        if max_len == 0 {
            return;
        }
        let mut sl = lock(&self.slowlog);
        let id = sl.0;
        sl.0 += 1;
        let short: Vec<Vec<u8>> = args
            .iter()
            .take(8)
            .map(|a| {
                if a.len() > 64 {
                    let mut t = a[..64].to_vec();
                    t.extend_from_slice(format!("... ({} more bytes)", a.len() - 64).as_bytes());
                    t
                } else {
                    a.clone()
                }
            })
            .collect();
        sl.1.push_front(SlowEntry { id, unix_ms: crate::util::system_now_ms(), micros, args: short, total_args: args.len(), client: client.to_string(), name: name.to_string() });
        while sl.1.len() > max_len {
            sl.1.pop_back();
        }
    }

    pub fn slowlog_get(&self, n: usize) -> Vec<SlowEntry> {
        lock(&self.slowlog).1.iter().take(n).cloned().collect()
    }

    pub fn slowlog_len(&self) -> usize {
        lock(&self.slowlog).1.len()
    }

    pub fn slowlog_reset(&self) {
        lock(&self.slowlog).1.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_bounds_are_consistent() {
        let mut prev_upper = None;
        for idx in 0..BUCKETS - 1 {
            let up = bucket_upper(idx);
            assert_eq!(bucket_of(up), idx, "idx={idx} upper={up}");
            assert_eq!(bucket_of(up + 1), idx + 1, "idx={idx}");
            if let Some(p) = prev_upper {
                assert!(up > p);
            }
            prev_upper = Some(up);
        }
        assert_eq!(bucket_of(u64::MAX), BUCKETS - 1);
    }

    #[test]
    fn percentiles() {
        let h = Histogram::default();
        assert_eq!(h.snapshot().percentile(99.0), 0);
        for v in 1..=1000u64 {
            h.record(v);
        }
        let s = h.snapshot();
        let within = |got: u64, want: f64| (got as f64) >= want * 0.99 && (got as f64) <= want * 1.26;
        assert!(within(s.percentile(50.0), 500.0), "p50={}", s.percentile(50.0));
        assert!(within(s.percentile(99.0), 990.0), "p99={}", s.percentile(99.0));
        assert_eq!(s.percentile(100.0), 1000);
        assert_eq!(s.max, 1000);
        assert!((s.mean() - 500.5).abs() < 0.01);
        // 只有一个样本时各分位数都等于它
        let h = Histogram::default();
        h.record(77);
        assert_eq!(h.snapshot().percentile(50.0), 77);
        assert_eq!(h.snapshot().percentile(99.9), 77);
    }

    #[test]
    fn slowlog_is_bounded_and_truncates() {
        let m = Metrics::default();
        for i in 0..300u64 {
            m.slowlog_add(128, i, &[b"SET".to_vec(), vec![b'k'; 200], vec![1; 3]], "127.0.0.1:1", "set");
        }
        assert_eq!(m.slowlog_len(), 128);
        let e = &m.slowlog_get(1)[0];
        assert_eq!(e.id, 299);
        assert!(e.args[1].len() < 100);
        assert_eq!(e.total_args, 3);
        let many: Vec<Vec<u8>> = (0..100).map(|i| vec![i as u8]).collect();
        m.slowlog_add(128, 1, &many, "c", "mset");
        assert_eq!(m.slowlog_get(1)[0].args.len(), 8);
        assert_eq!(m.slowlog_get(1)[0].total_args, 100);
        m.slowlog_reset();
        assert_eq!(m.slowlog_len(), 0);
        m.slowlog_add(0, 1, &many, "c", "x");
        assert_eq!(m.slowlog_len(), 0);
    }

    #[test]
    fn ticks_produce_bounded_samples() {
        let m = Metrics::default();
        for i in 0..SAMPLE_CAPACITY + 50 {
            for _ in 0..3 {
                m.record_command("get", 10, false);
            }
            m.tick(i as u64);
        }
        let s = m.samples();
        assert_eq!(s.len(), SAMPLE_CAPACITY);
        assert!(s.iter().all(|x| x.ops == 3));
        assert_eq!(m.ops_per_sec(), 3);
        assert!(m.recent_latency().count > 0);
        assert_eq!(m.per_command(), vec![("get", (SAMPLE_CAPACITY as u64 + 50) * 3, (SAMPLE_CAPACITY as u64 + 50) * 30)]);
    }
}
