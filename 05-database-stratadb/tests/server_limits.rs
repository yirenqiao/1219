//! 各种上限与滥用场景：连接数、请求大小、空闲超时、慢速客户端、畸形输入、资源泄漏。

mod common;
use common::*;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};
use stratadb::server::resp::Reply;
use stratadb::util::rng::Rng;

fn assert_no_panic(s: &Server) {
    let log = s.log_text();
    assert!(!log.contains("panicked"), "服务端出现了 panic：\n{log}");
}

/// 读到连接关闭为止，返回收到的全部内容。
fn read_until_closed(conn: &mut TcpStream, max: Duration) -> (Vec<u8>, bool) {
    conn.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
    let deadline = Instant::now() + max;
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match conn.read(&mut buf) {
            Ok(0) => return (out, true),
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                if Instant::now() > deadline {
                    return (out, false);
                }
            }
            Err(_) => return (out, true),
        }
    }
}

#[test]
fn max_clients_is_enforced_and_slots_are_released() {
    let s = Server::start(&["--maxclients", "5"]);
    let mut clients: Vec<_> = (0..5).map(|_| s.client()).collect();
    for c in &mut clients {
        assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
    }
    let mut extra = TcpStream::connect(&s.resp).unwrap();
    let (data, closed) = read_until_closed(&mut extra, Duration::from_secs(5));
    assert_eq!(String::from_utf8_lossy(&data), "-ERR max number of clients reached\r\n");
    assert!(closed);
    // 已有的连接不受影响
    assert_eq!(clients[0].cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
    // 释放一个名额后可以再连
    clients.pop();
    let mut ok = false;
    for _ in 0..100 {
        let mut c = s.client();
        if matches!(c.cmd(&["PING"]), Ok(Reply::Simple(_))) {
            ok = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(ok, "断开一个连接后名额应当被归还");
    let info = match clients[0].cmd(&["INFO", "stats"]).unwrap() {
        Reply::Bulk(b) => String::from_utf8(b).unwrap(),
        o => panic!("{o:?}"),
    };
    assert!(info.contains("rejected_connections:") && !info.contains("rejected_connections:0"));
}

#[test]
fn oversized_requests_are_rejected_by_limits_without_buffering_them() {
    let s = Server::start(&[]);
    let before = rss_kb(s.pid());
    // 声明一个 100 MB 的值：只看头部就拒绝，不等数据，也不分配
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    conn.write_all(b"*3\r\n$3\r\nSET\r\n$3\r\nbig\r\n$104857600\r\n").unwrap();
    let (data, closed) = read_until_closed(&mut conn, Duration::from_secs(5));
    assert_eq!(String::from_utf8_lossy(&data), "-ERR Protocol error: invalid bulk length\r\n");
    assert!(closed, "协议错误之后必须断开");
    // 真的把 100 MB 发过去：服务端在头部就断开了，写入会失败或被丢弃，内存不增长
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    conn.set_write_timeout(Some(Duration::from_secs(10))).unwrap();
    let _ = conn.write_all(b"*3\r\n$3\r\nSET\r\n$3\r\nbig\r\n$104857600\r\n");
    let chunk = vec![b'x'; 1 << 20];
    for _ in 0..100 {
        if conn.write_all(&chunk).is_err() {
            break;
        }
    }
    let after = rss_kb(s.pid());
    assert!(after < before + 30_000, "RSS 从 {before} KB 涨到 {after} KB");
    let mut c = s.client();
    assert_eq!(c.cmd(&["EXISTS", "big"]).unwrap(), Reply::Int(0));

    // 其他非法的长度声明
    let cases: Vec<(&[u8], &str)> = vec![
        (b"*3\r\n$3\r\nSET\r\n$-5\r\n", "invalid bulk length"),
        (b"*-5\r\n$3\r\nGET\r\n", "expected"), // *-5 被忽略，之后的 $3 作为内联命令 "$3" → 未知命令
        (b"*99999999999\r\n", "invalid multibulk length"),
        (b"*1048577\r\n", "invalid multibulk length"),
        (b"*2\r\n$3\r\nGET\r\n*1\r\n", "expected '$', got '*'"),
        (b"*1\r\n$3\r\nGETXX\r\n", "not terminated by CRLF"),
        (b"*1\r\n$18446744073709551616\r\n", "invalid bulk length"),
        (b"*1\r\n$ 3\r\nGET\r\n", "invalid bulk length"),
    ];
    for (input, expect) in cases {
        let mut conn = TcpStream::connect(&s.resp).unwrap();
        conn.write_all(input).unwrap();
        let (data, _) = read_until_closed(&mut conn, Duration::from_secs(2));
        let text = String::from_utf8_lossy(&data).to_string();
        if expect == "expected" {
            assert!(text.starts_with("-ERR unknown command '$3'"), "{text}");
        } else {
            assert!(text.contains(expect), "{:?} → {text:?}", String::from_utf8_lossy(input));
        }
    }
    // 十万层嵌套数组
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    let nested: Vec<u8> = b"*1\r\n".repeat(100_000);
    let _ = conn.write_all(&nested);
    let (data, closed) = read_until_closed(&mut conn, Duration::from_secs(5));
    assert!(String::from_utf8_lossy(&data).contains("expected '$', got '*'"));
    assert!(closed);
    // 超长的内联命令
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    let _ = conn.write_all(&vec![b'a'; 200_000]);
    let (data, closed) = read_until_closed(&mut conn, Duration::from_secs(5));
    assert!(String::from_utf8_lossy(&data).contains("too big inline request"));
    assert!(closed);
    assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
    assert_no_panic(&s);
}

#[test]
fn configured_value_and_request_limits() {
    let s = Server::start(&["--max-value-size", "1mb", "--max-request-size", "3mb", "--output-buffer-limit", "64kb"]);
    let mut c = s.client();
    let exactly = vec![b'v'; 1 << 20];
    assert_eq!(c.command(&[b"SET".to_vec(), b"max".to_vec(), exactly.clone()]).unwrap(), Reply::ok());
    assert_eq!(c.cmd(&["STRLEN", "max"]).unwrap(), Reply::Int(1 << 20));
    // APPEND / SETRANGE 不能把值撑过上限
    assert!(err_text(&c.cmd(&["APPEND", "max", "x"]).unwrap()).contains("maximum allowed size"));
    assert!(err_text(&c.cmd(&["SETRANGE", "max", "1048576", "x"]).unwrap()).contains("maximum allowed size"));
    assert_eq!(c.cmd(&["STRLEN", "max"]).unwrap(), Reply::Int(1 << 20));
    // 应答超过输出缓冲上限：返回错误而不是把连接撑爆
    assert!(err_text(&c.cmd(&["GET", "max"]).unwrap()).contains("output-buffer-limit"));
    assert!(err_text(&c.cmd(&["MGET", "max", "max"]).unwrap()).contains("output-buffer-limit"));
    for i in 0..3000 {
        c.send(&[b"SET".to_vec(), format!("key-with-a-long-name-{i:05}").into_bytes(), b"1".to_vec()]).unwrap();
    }
    for _ in 0..3000 {
        assert_eq!(c.read_reply().unwrap(), Reply::ok());
    }
    assert!(err_text(&c.cmd(&["KEYS", "*"]).unwrap()).contains("output-buffer-limit"));
    assert!(err_text(&c.cmd(&["STRATA.PREFIX", "key", "LIMIT", "100000"]).unwrap()).contains("output-buffer-limit"));
    assert!(matches!(c.cmd(&["KEYS", "key-with-a-long-name-0000*"]).unwrap(), Reply::Array(a) if a.len() == 10));
    // 事务的应答同样受限，而且超限时整个事务不生效
    // 事务里单条命令的应答超限：那一条返回错误，其余照常（与 Redis 的“运行期错误不回滚”一致）
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "in-tx", "1"]).unwrap();
    c.cmd(&["KEYS", "*"]).unwrap();
    match c.cmd(&["EXEC"]).unwrap() {
        Reply::Array(v) => {
            assert_eq!(v[0], Reply::ok());
            assert!(err_text(&v[1]).contains("output-buffer-limit"));
        }
        o => panic!("{o:?}"),
    }
    assert_eq!(c.cmd(&["EXISTS", "in-tx"]).unwrap(), Reply::Int(1));
    // 每条都不超限、但合起来超限：整个事务不提交
    c.cmd(&["SET", "mid", &"m".repeat(30_000)]).unwrap();
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "in-tx2", "1"]).unwrap();
    for _ in 0..4 {
        c.cmd(&["GET", "mid"]).unwrap();
    }
    assert!(err_text(&c.cmd(&["EXEC"]).unwrap()).contains("transaction was not committed"));
    assert_eq!(c.cmd(&["EXISTS", "in-tx2"]).unwrap(), Reply::Int(0));
    // 单个参数超过 max-value-size
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    conn.write_all(b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1048577\r\n").unwrap();
    let (data, closed) = read_until_closed(&mut conn, Duration::from_secs(5));
    assert!(String::from_utf8_lossy(&data).contains("invalid bulk length") && closed);
    // 一条请求的总大小超过 max-request-size（4 个 1MB 的参数）
    let mut conn = TcpStream::connect(&s.resp).unwrap();
    let mut req = b"*5\r\n$4\r\nMSET\r\n".to_vec();
    for _ in 0..4 {
        req.extend_from_slice(b"$1000000\r\n");
        req.extend_from_slice(&vec![b'z'; 1_000_000]);
        req.extend_from_slice(b"\r\n");
    }
    let _ = conn.write_all(&req);
    let (data, closed) = read_until_closed(&mut conn, Duration::from_secs(5));
    assert!(String::from_utf8_lossy(&data).contains("request too large") && closed);
    // 事务排队的总量也受 max-request-size 约束
    let big = "y".repeat(900_000);
    c.cmd(&["MULTI"]).unwrap();
    let mut rejected = false;
    for i in 0..6 {
        let r = c.cmd(&["SET", &format!("tx{i}"), &big]).unwrap();
        if r.is_error() {
            assert!(err_text(&r).contains("transaction is too large"));
            rejected = true;
            break;
        }
    }
    assert!(rejected);
    assert!(err_text(&c.cmd(&["EXEC"]).unwrap()).starts_with("EXECABORT"));
    assert_eq!(c.cmd(&["EXISTS", "tx0"]).unwrap(), Reply::Int(0));
    // 过长的键
    let long_key = "k".repeat(70_000);
    assert!(err_text(&c.cmd(&["SET", &long_key, "v"]).unwrap()).contains("key is too long"));
    assert!(err_text(&c.cmd(&["MSET", "ok", "1", &long_key, "v"]).unwrap()).contains("key is too long"));
    assert_eq!(c.cmd(&["EXISTS", "ok"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["GET", &long_key]).unwrap(), Reply::Nil, "读一个过长的键只是查不到");
    assert_no_panic(&s);
}

#[test]
fn idle_and_slow_loris_connections_are_dropped() {
    let s = Server::start(&["--timeout", "1", "--request-timeout", "1"]);
    // 完全空闲
    let mut idle = TcpStream::connect(&s.resp).unwrap();
    let t = Instant::now();
    let (_, closed) = read_until_closed(&mut idle, Duration::from_secs(5));
    assert!(closed, "空闲连接应在超时后被关闭");
    assert!(t.elapsed() >= Duration::from_millis(900) && t.elapsed() < Duration::from_secs(4), "{:?}", t.elapsed());
    // slow loris：一条命令每 150 毫秒发一个字节，永远发不完
    let mut slow = TcpStream::connect(&s.resp).unwrap();
    let payload = b"*3\r\n$3\r\nSET\r\n$4\r\nslow\r\n$1000\r\n";
    let t = Instant::now();
    let mut cut = false;
    'outer: for round in 0..200 {
        let byte = if round < payload.len() { payload[round] } else { b'x' };
        if slow.write_all(&[byte]).is_err() {
            cut = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
        let mut probe = [0u8; 16];
        slow.set_read_timeout(Some(Duration::from_millis(1))).unwrap();
        match slow.read(&mut probe) {
            Ok(0) => {
                cut = true;
                break 'outer;
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => {
                cut = true;
                break 'outer;
            }
        }
    }
    assert!(cut, "慢速发送半条命令的连接应当被断开");
    assert!(t.elapsed() < Duration::from_secs(6), "{:?}", t.elapsed());
    // 活跃的连接不受影响：每 400 毫秒一条命令，持续 2.5 秒
    let mut c = s.client();
    for _ in 0..6 {
        assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
        std::thread::sleep(Duration::from_millis(400));
    }
    assert_eq!(c.cmd(&["EXISTS", "slow"]).unwrap(), Reply::Int(0));
    // 管理端口上的 slow loris：请求头迟迟不来，到点返回 408 或断开；期间其他请求照常
    let mut h = TcpStream::connect(&s.admin).unwrap();
    h.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n").unwrap();
    assert_eq!(http(&s.admin, "GET", "/health", None, None, &[]).status, 200);
    let (data, closed) = read_until_closed(&mut h, Duration::from_secs(25));
    assert!(closed);
    assert!(data.is_empty() || String::from_utf8_lossy(&data).starts_with("HTTP/1.1 408"));
    assert_no_panic(&s);

    // 默认配置：空闲连接不会被断开（连接池里的连接要能长期保持），但半条请求仍然有时限
    let d = Server::start(&["--request-timeout", "1"]);
    let mut pooled = d.client();
    pooled.cmd(&["PING"]).unwrap();
    let mut loris = TcpStream::connect(&d.resp).unwrap();
    loris.write_all(b"*2\r\n$3\r\nGET\r\n").unwrap();
    let t = Instant::now();
    let (_, closed) = read_until_closed(&mut loris, Duration::from_secs(5));
    assert!(closed && t.elapsed() >= Duration::from_millis(900), "半条请求应在 request-timeout 后被断开：{:?}", t.elapsed());
    assert_eq!(pooled.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()), "空闲了 1 秒以上的连接仍然可用");
    assert_eq!(pooled.cmd(&["CONFIG", "GET", "timeout"]).unwrap(), arr(&["timeout", "0"]));
}

#[test]
fn client_that_never_reads_is_disconnected_and_memory_stays_bounded() {
    let s = Server::start(&["--write-timeout", "1", "--sync", "never"]);
    let mut c = s.client();
    let big = vec![b'B'; 4 << 20];
    assert_eq!(c.command(&[b"SET".to_vec(), b"big".to_vec(), big]).unwrap(), Reply::ok());
    let before = rss_kb(s.pid());
    // 请求 300 次 4MB 的值（1.2 GB 的应答），但一个字节都不读
    let mut greedy = TcpStream::connect(&s.resp).unwrap();
    let mut req = Vec::new();
    for _ in 0..300 {
        req.extend_from_slice(b"*2\r\n$3\r\nGET\r\n$3\r\nbig\r\n");
    }
    greedy.write_all(&req).unwrap();
    let t = Instant::now();
    let mut peak = before;
    let mut gone = false;
    while t.elapsed() < Duration::from_secs(15) {
        std::thread::sleep(Duration::from_millis(100));
        peak = peak.max(rss_kb(s.pid()));
        let count = match c.cmd(&["INFO", "clients"]).unwrap() {
            Reply::Bulk(b) => String::from_utf8_lossy(&b).lines().find(|l| l.starts_with("connected_clients:")).and_then(|l| l[18..].trim().parse::<u32>().ok()).unwrap(),
            o => panic!("{o:?}"),
        };
        if count == 1 {
            gone = true;
            break;
        }
    }
    assert!(gone, "不读应答的客户端应当在写超时后被断开");
    assert!(peak < before + 120_000, "输出缓冲必须有界：RSS 从 {before} KB 最高到 {peak} KB");
    assert_eq!(c.cmd(&["STRLEN", "big"]).unwrap(), Reply::Int(4 << 20));
    drop(greedy);
    assert_no_panic(&s);
}

#[test]
fn fuzzing_a_live_server_never_kills_it() {
    let s = Server::start(&["--sync", "never", "--max-value-size", "64kb", "--max-request-size", "256kb"]);
    let mut rng = Rng::new(0xF00D);
    let valid: Vec<&[u8]> = vec![
        b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$5\r\nvalue\r\n",
        b"*2\r\n$3\r\nGET\r\n$1\r\nk\r\n",
        b"*1\r\n$5\r\nMULTI\r\n",
        b"*1\r\n$4\r\nEXEC\r\n",
        b"*2\r\n$4\r\nKEYS\r\n$1\r\n*\r\n",
        b"*4\r\n$4\r\nSCAN\r\n$1\r\n0\r\n$5\r\nCOUNT\r\n$2\r\n10\r\n",
        b"*3\r\n$6\r\nEXPIRE\r\n$1\r\nk\r\n$2\r\n10\r\n",
        b"INCR counter\r\n",
        b"*2\r\n$5\r\nWATCH\r\n$1\r\nk\r\n",
        b"*3\r\n$12\r\nSTRATA.RANGE\r\n$0\r\n\r\n$0\r\n\r\n",
    ];
    let alphabet: &[u8] = b"*$\r\n-+:0123456789 \"'\\\x00\xffSETGKYMULIXC.";
    for round in 0..1500 {
        let mut input: Vec<u8> = Vec::new();
        match round % 4 {
            0 => {
                let n = rng.below(300) as usize;
                input = rng.bytes(n);
            }
            1 => {
                for _ in 0..rng.range(1, 6) {
                    let mut m = valid[rng.below(valid.len() as u64) as usize].to_vec();
                    for _ in 0..rng.below(4) {
                        let i = rng.below(m.len() as u64) as usize;
                        match rng.below(3) {
                            0 => m[i] = alphabet[rng.below(alphabet.len() as u64) as usize],
                            1 => {
                                m.remove(i);
                            }
                            _ => m.insert(i, alphabet[rng.below(alphabet.len() as u64) as usize]),
                        }
                    }
                    input.extend_from_slice(&m);
                }
            }
            2 => {
                let n = rng.below(200) as usize;
                input = (0..n).map(|_| alphabet[rng.below(alphabet.len() as u64) as usize]).collect();
            }
            _ => {
                // 合法命令配上随机的参数（包括数字边界值）
                let cmds = [
                    "SET",
                    "GET",
                    "INCRBY",
                    "GETRANGE",
                    "SETRANGE",
                    "EXPIRE",
                    "PEXPIREAT",
                    "APPEND",
                    "SCAN",
                    "KEYS",
                    "MGET",
                    "MSET",
                    "DEL",
                    "SETEX",
                    "INCRBYFLOAT",
                    "STRATA.PREFIX",
                    "CLIENT",
                    "CONFIG",
                    "HELLO",
                    "COMMAND",
                    "SLOWLOG",
                    "INFO",
                    "GETEX",
                    "SELECT",
                ];
                let nums = ["0", "-1", "1", "9223372036854775807", "-9223372036854775808", "99999999999999999999", "1e308", "-0", "abc", "", "NX", "EX", "MATCH", "COUNT", "*", "[", "\\"];
                let mut args = vec![cmds[rng.below(cmds.len() as u64) as usize].as_bytes().to_vec()];
                for _ in 0..rng.below(6) {
                    if rng.chance(1, 4) {
                        let n = rng.below(20) as usize;
                        args.push(rng.bytes(n));
                    } else {
                        args.push(nums[rng.below(nums.len() as u64) as usize].as_bytes().to_vec());
                    }
                }
                stratadb::server::resp::encode_command(&args, &mut input);
            }
        }
        let mut conn = TcpStream::connect(&s.resp).unwrap();
        conn.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
        // 随机分片发送，偶尔中途断开
        let mut off = 0;
        while off < input.len() {
            let n = (rng.range(1, 80) as usize).min(input.len() - off);
            if conn.write_all(&input[off..off + n]).is_err() {
                break;
            }
            off += n;
            if rng.chance(1, 60) {
                break;
            }
        }
        if rng.chance(1, 2) {
            conn.set_read_timeout(Some(Duration::from_millis(5))).unwrap();
            let mut sink = [0u8; 4096];
            let _ = conn.read(&mut sink);
        }
    }
    // 服务端活着、可用、没有 panic、连接都释放了
    let mut c = s.client();
    assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
    c.cmd(&["SET", "after-fuzz", "ok"]).unwrap();
    assert_eq!(c.cmd(&["GET", "after-fuzz"]).unwrap(), b("ok"));
    assert!(matches!(c.cmd(&["STRATA.VERIFY"]).unwrap(), Reply::Array(_)));
    assert_no_panic(&s);
    for _ in 0..100 {
        if fd_and_threads(s.pid()).1 < 20 {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(fd_and_threads(s.pid()).1 < 20, "模糊测试之后连接线程没有全部退出");
    // 管理端口也来一轮
    for _ in 0..300 {
        let n = rng.below(400) as usize;
        let mut junk: Vec<u8> = if rng.chance(1, 2) { b"GET /api/".to_vec() } else { Vec::new() };
        junk.extend(rng.bytes(n));
        if let Ok(mut conn) = TcpStream::connect(&s.admin) {
            let _ = conn.write_all(&junk);
        }
    }
    assert_eq!(http(&s.admin, "GET", "/health", None, None, &[]).status, 200);
    assert_no_panic(&s);
}

#[test]
fn no_fd_or_thread_leak_after_ten_thousand_connections() {
    let s = Server::start(&["--sync", "never"]);
    // 预热：让延迟初始化的东西先发生
    for _ in 0..200 {
        let mut c = s.client();
        c.cmd(&["PING"]).unwrap();
    }
    std::thread::sleep(Duration::from_millis(300));
    let (fd0, th0) = fd_and_threads(s.pid());
    let rss0 = rss_kb(s.pid());
    let addr = s.resp.clone();
    let workers: Vec<_> = (0..8u64)
        .map(|w| {
            let addr = addr.clone();
            std::thread::spawn(move || {
                let mut rng = Rng::new(w);
                for i in 0..1250u32 {
                    let mut c = match stratadb::cli::client::Client::connect(&addr, Duration::from_secs(5)) {
                        Ok(c) => c,
                        Err(e) => panic!("第 {i} 次连接失败：{e}"),
                    };
                    match rng.below(6) {
                        0 => {} // 连上就断
                        1 => {
                            c.cmd(&["SET", &format!("w{w}"), "v"]).unwrap();
                        }
                        2 => {
                            // 停在半条命令上断开
                            c.send_raw(b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$100\r\nabc").unwrap();
                        }
                        3 => {
                            // 事务进行到一半断开
                            c.cmd(&["MULTI"]).unwrap();
                            c.cmd(&["SET", "never-committed", "1"]).unwrap();
                        }
                        4 => {
                            // 发了命令不读应答就断开
                            c.send(&[b"KEYS".to_vec(), b"*".to_vec()]).unwrap();
                        }
                        _ => {
                            c.cmd(&["WATCH", "a", "b"]).unwrap();
                            c.cmd(&["PING"]).unwrap();
                        }
                    }
                }
            })
        })
        .collect();
    for w in workers {
        w.join().unwrap();
    }
    // 给服务端一点时间回收
    let mut last = (0, 0);
    for _ in 0..100 {
        last = fd_and_threads(s.pid());
        if last.0 <= fd0 + 2 && last.1 <= th0 + 1 {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let rss1 = rss_kb(s.pid());
    eprintln!("10000 次连接：fd {fd0} → {}，线程 {th0} → {}，RSS {rss0} KB → {rss1} KB", last.0, last.1);
    assert!(last.0 <= fd0 + 2, "文件描述符泄漏：{fd0} → {}", last.0);
    assert!(last.1 <= th0 + 1, "线程泄漏：{th0} → {}", last.1);
    assert!(rss1 < rss0 + 40_000, "内存增长过多：{rss0} KB → {rss1} KB");
    let mut c = s.client();
    assert_eq!(c.cmd(&["EXISTS", "never-committed"]).unwrap(), Reply::Int(0));
    match c.cmd(&["INFO", "stats"]).unwrap() {
        Reply::Bulk(b) => {
            let t = String::from_utf8_lossy(&b).to_string();
            let n: u64 = t.lines().find(|l| l.starts_with("total_connections_received:")).unwrap()[27..].trim().parse().unwrap();
            assert!(n >= 10_200);
        }
        o => panic!("{o:?}"),
    }
    // 管理端口：2000 次请求之后也不泄漏
    let (fd_a, th_a) = fd_and_threads(s.pid());
    for i in 0..2000 {
        let r = http(&s.admin, "GET", if i % 2 == 0 { "/health" } else { "/api/overview" }, None, None, &[]);
        assert!(r.status == 200 || r.status == 401);
    }
    std::thread::sleep(Duration::from_millis(300));
    let (fd_b, th_b) = fd_and_threads(s.pid());
    assert!(fd_b <= fd_a + 2 && th_b <= th_a + 1, "管理端口泄漏：fd {fd_a} → {fd_b}，线程 {th_a} → {th_b}");
    assert_no_panic(&s);
}
