//! 信号处理。标准库没有提供信号接口，这里用最少量的 `extern "C"` 声明直接调用 libc 的 `signal`。
//! 全工程只有这个模块使用 `unsafe`。
#![allow(unsafe_code)]

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

static STOP: AtomicBool = AtomicBool::new(false);
static COUNT: AtomicU32 = AtomicU32::new(0);

const SIGINT: i32 = 2;
const SIGPIPE: i32 = 13;
const SIGTERM: i32 = 15;
/// Linux（x86 / ARM）上的 SIGXFSZ。
const SIGXFSZ: i32 = 25;
const SIG_IGN: usize = 1;

extern "C" {
    fn signal(signum: i32, handler: usize) -> usize;
}

/// 信号处理函数里只能做异步信号安全的事：这里只写两个原子变量。
extern "C" fn on_signal(_sig: i32) {
    STOP.store(true, Ordering::SeqCst);
    COUNT.fetch_add(1, Ordering::SeqCst);
}

/// 安装处理函数：SIGINT / SIGTERM 触发优雅停机；
/// 忽略 SIGPIPE（对端断开时写操作返回错误而不是杀死进程）和
/// SIGXFSZ（文件超过大小限制时写操作返回 EFBIG 而不是杀死进程）。
pub fn install() {
    let handler = on_signal as extern "C" fn(i32) as usize;
    // SAFETY: `signal` 是 POSIX 标准函数；处理函数只访问原子变量，是异步信号安全的。
    unsafe {
        signal(SIGINT, handler);
        signal(SIGTERM, handler);
        signal(SIGPIPE, SIG_IGN);
        signal(SIGXFSZ, SIG_IGN);
    }
}

/// 是否已经收到停机信号。
pub fn requested() -> bool {
    STOP.load(Ordering::SeqCst)
}

/// 收到的停机信号个数（第二次信号表示“立即退出”）。
pub fn count() -> u32 {
    COUNT.load(Ordering::SeqCst)
}

/// 测试用：模拟收到信号。
pub fn trigger_for_test() {
    on_signal(SIGTERM);
}
