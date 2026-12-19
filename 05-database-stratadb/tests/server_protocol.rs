//! 协议一致性：逐条命令对照 Redis 的行为（返回值、错误消息、边界情况）。

mod common;
use common::*;
use stratadb::server::resp::Reply;

fn ok() -> Reply {
    Reply::ok()
}

#[test]
fn strings_and_basic_commands() {
    let s = Server::start(&[]);
    let mut c = s.client();
    assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()));
    assert_eq!(c.cmd(&["ping", "hello"]).unwrap(), b("hello"));
    assert_eq!(c.cmd(&["ECHO", "héllo 世界"]).unwrap(), b("héllo 世界"));
    assert_eq!(c.cmd(&["SELECT", "0"]).unwrap(), ok());
    assert_eq!(err_text(&c.cmd(&["SELECT", "1"]).unwrap()), "ERR DB index is out of range");
    assert_eq!(err_text(&c.cmd(&["SELECT", "x"]).unwrap()), "ERR value is not an integer or out of range");

    assert_eq!(c.cmd(&["GET", "nope"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["SET", "k", "v"]).unwrap(), ok());
    assert_eq!(c.cmd(&["GET", "k"]).unwrap(), b("v"));
    assert_eq!(c.cmd(&["TYPE", "k"]).unwrap(), Reply::Simple("string".into()));
    assert_eq!(c.cmd(&["TYPE", "nope"]).unwrap(), Reply::Simple("none".into()));
    assert_eq!(c.cmd(&["STRLEN", "k"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["STRLEN", "nope"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXISTS", "k", "k", "nope"]).unwrap(), Reply::Int(2));
    assert_eq!(c.cmd(&["APPEND", "k", "alue"]).unwrap(), Reply::Int(5));
    assert_eq!(c.cmd(&["APPEND", "fresh", "x"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["GET", "k"]).unwrap(), b("value"));

    // SET 的选项
    assert_eq!(c.cmd(&["SET", "k", "2", "NX"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["SET", "new", "1", "NX"]).unwrap(), ok());
    assert_eq!(c.cmd(&["SET", "absent", "1", "XX"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["SET", "k", "3", "XX"]).unwrap(), ok());
    assert_eq!(c.cmd(&["SET", "k", "4", "GET"]).unwrap(), b("3"));
    assert_eq!(c.cmd(&["SET", "absent2", "4", "GET"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["GET", "absent2"]).unwrap(), b("4"));
    assert_eq!(c.cmd(&["SET", "k", "5", "NX", "GET"]).unwrap(), b("4"));
    assert_eq!(c.cmd(&["GET", "k"]).unwrap(), b("4"));
    assert_eq!(c.cmd(&["set", "k", "6", "ex", "100"]).unwrap(), ok());
    assert_eq!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(100));
    assert_eq!(c.cmd(&["SET", "k", "7", "KEEPTTL"]).unwrap(), ok());
    assert!(matches!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(n) if (99..=100).contains(&n)));
    assert_eq!(c.cmd(&["SET", "k", "8"]).unwrap(), ok());
    assert_eq!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(-1));
    assert_eq!(c.cmd(&["SET", "k", "9", "PX", "50000"]).unwrap(), ok());
    assert!(matches!(c.cmd(&["PTTL", "k"]).unwrap(), Reply::Int(n) if n > 49_000 && n <= 50_000));
    for bad in [
        vec!["SET", "k", "v", "NX", "XX"],
        vec!["SET", "k", "v", "EX"],
        vec!["SET", "k", "v", "EX", "10", "PX", "10"],
        vec!["SET", "k", "v", "KEEPTTL", "EX", "10"],
        vec!["SET", "k", "v", "BOGUS"],
        vec!["SET", "k", "v", "EX", "10", "KEEPTTL"],
    ] {
        assert_eq!(err_text(&c.cmd(&bad).unwrap()), "ERR syntax error", "{bad:?}");
    }
    assert_eq!(err_text(&c.cmd(&["SET", "k", "v", "EX", "0"]).unwrap()), "ERR invalid expire time in 'set' command");
    assert_eq!(err_text(&c.cmd(&["SET", "k", "v", "PX", "-5"]).unwrap()), "ERR invalid expire time in 'set' command");
    assert_eq!(err_text(&c.cmd(&["SET", "k", "v", "EX", "abc"]).unwrap()), "ERR value is not an integer or out of range");
    assert_eq!(err_text(&c.cmd(&["SET", "k", "v", "EX", "9223372036854775807"]).unwrap()), "ERR invalid expire time in 'set' command");
    // 出错的 SET 不能改动数据
    assert_eq!(c.cmd(&["GET", "k"]).unwrap(), b("9"));

    assert_eq!(c.cmd(&["SETNX", "k", "x"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["SETNX", "nx1", "x"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["SETEX", "se", "10", "v"]).unwrap(), ok());
    assert_eq!(c.cmd(&["TTL", "se"]).unwrap(), Reply::Int(10));
    assert_eq!(c.cmd(&["PSETEX", "pse", "10000", "v"]).unwrap(), ok());
    assert!(matches!(c.cmd(&["PTTL", "pse"]).unwrap(), Reply::Int(n) if n > 9000 && n <= 10_000));
    assert_eq!(err_text(&c.cmd(&["SETEX", "se", "0", "v"]).unwrap()), "ERR invalid expire time in 'setex' command");
    assert_eq!(err_text(&c.cmd(&["PSETEX", "se", "-1", "v"]).unwrap()), "ERR invalid expire time in 'psetex' command");
    assert_eq!(c.cmd(&["GETSET", "gs", "a"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["GETSET", "gs", "b"]).unwrap(), b("a"));
    assert_eq!(c.cmd(&["GETDEL", "gs"]).unwrap(), b("b"));
    assert_eq!(c.cmd(&["GETDEL", "gs"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["GET", "gs"]).unwrap(), Reply::Nil);
    // GETSET 清除过期时间
    c.cmd(&["SET", "gs2", "a", "EX", "100"]).unwrap();
    c.cmd(&["GETSET", "gs2", "b"]).unwrap();
    assert_eq!(c.cmd(&["TTL", "gs2"]).unwrap(), Reply::Int(-1));
    // GETEX
    c.cmd(&["SET", "gx", "v"]).unwrap();
    assert_eq!(c.cmd(&["GETEX", "gx", "EX", "50"]).unwrap(), b("v"));
    assert_eq!(c.cmd(&["TTL", "gx"]).unwrap(), Reply::Int(50));
    assert_eq!(c.cmd(&["GETEX", "gx", "PERSIST"]).unwrap(), b("v"));
    assert_eq!(c.cmd(&["TTL", "gx"]).unwrap(), Reply::Int(-1));
    assert_eq!(c.cmd(&["GETEX", "nope"]).unwrap(), Reply::Nil);
    assert_eq!(err_text(&c.cmd(&["GETEX", "gx", "WAT"]).unwrap()), "ERR syntax error");

    // MSET / MGET / DEL / UNLINK
    assert_eq!(c.cmd(&["MSET", "a", "1", "b", "2", "c", "3"]).unwrap(), ok());
    assert_eq!(c.cmd(&["MGET", "a", "nope", "c", "a"]).unwrap(), Reply::Array(vec![b("1"), Reply::Nil, b("3"), b("1")]));
    assert_eq!(err_text(&c.cmd(&["MSET", "a", "1", "b"]).unwrap()), "ERR wrong number of arguments for 'mset' command");
    assert_eq!(c.cmd(&["MSETNX", "a", "9", "zz", "9"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["GET", "zz"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["MSETNX", "y1", "9", "y2", "9"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["DEL", "a", "a", "nope", "b"]).unwrap(), Reply::Int(2));
    assert_eq!(c.cmd(&["UNLINK", "c", "nope"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["MGET", "a", "b", "c"]).unwrap(), Reply::Array(vec![Reply::Nil, Reply::Nil, Reply::Nil]));
}

#[test]
fn counters_and_numeric_edge_cases() {
    let s = Server::start(&[]);
    let mut c = s.client();
    assert_eq!(c.cmd(&["INCR", "n"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["INCRBY", "n", "41"]).unwrap(), Reply::Int(42));
    assert_eq!(c.cmd(&["DECR", "n"]).unwrap(), Reply::Int(41));
    assert_eq!(c.cmd(&["DECRBY", "n", "50"]).unwrap(), Reply::Int(-9));
    assert_eq!(c.cmd(&["GET", "n"]).unwrap(), b("-9"));
    assert_eq!(c.cmd(&["DECR", "fresh"]).unwrap(), Reply::Int(-1));
    let not_int = "ERR value is not an integer or out of range";
    c.cmd(&["SET", "s", "abc"]).unwrap();
    assert_eq!(err_text(&c.cmd(&["INCR", "s"]).unwrap()), not_int);
    for v in [" 1", "1 ", "+1", "01", "1.0", "", "-0", "0x1"] {
        c.cmd(&["SET", "s", v]).unwrap();
        assert_eq!(err_text(&c.cmd(&["INCR", "s"]).unwrap()), not_int, "{v:?}");
        assert_eq!(c.cmd(&["GET", "s"]).unwrap(), b(v), "失败的 INCR 不能改动值");
    }
    assert_eq!(err_text(&c.cmd(&["INCRBY", "n", "1.5"]).unwrap()), not_int);
    assert_eq!(err_text(&c.cmd(&["INCRBY", "n", "99999999999999999999"]).unwrap()), not_int);
    // 溢出
    c.cmd(&["SET", "big", "9223372036854775807"]).unwrap();
    assert_eq!(err_text(&c.cmd(&["INCR", "big"]).unwrap()), "ERR increment or decrement would overflow");
    assert_eq!(c.cmd(&["GET", "big"]).unwrap(), b("9223372036854775807"));
    c.cmd(&["SET", "small", "-9223372036854775808"]).unwrap();
    assert_eq!(err_text(&c.cmd(&["DECR", "small"]).unwrap()), "ERR increment or decrement would overflow");
    assert_eq!(err_text(&c.cmd(&["INCRBY", "small", "-1"]).unwrap()), "ERR increment or decrement would overflow");
    assert_eq!(err_text(&c.cmd(&["DECRBY", "n", "-9223372036854775808"]).unwrap()), "ERR decrement would overflow");
    assert_eq!(c.cmd(&["INCRBY", "small", "9223372036854775807"]).unwrap(), Reply::Int(-1));
    // INCR 保留过期时间
    c.cmd(&["SET", "t", "1", "EX", "100"]).unwrap();
    c.cmd(&["INCR", "t"]).unwrap();
    assert!(matches!(c.cmd(&["TTL", "t"]).unwrap(), Reply::Int(n) if n > 90));

    // 浮点
    assert_eq!(c.cmd(&["INCRBYFLOAT", "f", "10.5"]).unwrap(), b("10.5"));
    assert_eq!(c.cmd(&["INCRBYFLOAT", "f", "-0.5"]).unwrap(), b("10"));
    assert_eq!(c.cmd(&["INCRBYFLOAT", "f", "5e3"]).unwrap(), b("5010"));
    assert_eq!(c.cmd(&["GET", "f"]).unwrap(), b("5010"));
    assert_eq!(c.cmd(&["INCR", "f"]).unwrap(), Reply::Int(5011));
    assert_eq!(err_text(&c.cmd(&["INCRBYFLOAT", "f", "abc"]).unwrap()), "ERR value is not a valid float");
    assert_eq!(err_text(&c.cmd(&["INCRBYFLOAT", "f", "nan"]).unwrap()), "ERR value is not a valid float");
    assert_eq!(err_text(&c.cmd(&["INCRBYFLOAT", "s", "1"]).unwrap()), "ERR value is not a valid float");
    c.cmd(&["SET", "huge", "1e308"]).unwrap();
    assert_eq!(err_text(&c.cmd(&["INCRBYFLOAT", "huge", "1e308"]).unwrap()), "ERR increment would produce NaN or Infinity");
    assert_eq!(err_text(&c.cmd(&["INCRBYFLOAT", "f", "inf"]).unwrap()), "ERR increment would produce NaN or Infinity");

    // GETRANGE / SUBSTR / SETRANGE
    c.cmd(&["SET", "r", "Hello, World"]).unwrap();
    let cases = [
        ("0", "4", "Hello"),
        ("-5", "-1", "World"),
        ("0", "-1", "Hello, World"),
        ("7", "100", "World"),
        ("5", "2", ""),
        ("100", "200", ""),
        ("-100", "4", "Hello"),
        ("-1", "-5", ""),
        ("0", "0", "H"),
        ("-1", "-1", "d"),
    ];
    for (a, z, want) in cases {
        assert_eq!(c.cmd(&["GETRANGE", "r", a, z]).unwrap(), b(want), "GETRANGE {a} {z}");
        assert_eq!(c.cmd(&["SUBSTR", "r", a, z]).unwrap(), b(want));
    }
    assert_eq!(c.cmd(&["GETRANGE", "nope", "0", "-1"]).unwrap(), b(""));
    assert_eq!(c.cmd(&["GETRANGE", "r", "-9223372036854775808", "9223372036854775807"]).unwrap(), b("Hello, World"));
    assert_eq!(err_text(&c.cmd(&["GETRANGE", "r", "a", "1"]).unwrap()), not_int);
    assert_eq!(c.cmd(&["SETRANGE", "r", "7", "Redis"]).unwrap(), Reply::Int(12));
    assert_eq!(c.cmd(&["GET", "r"]).unwrap(), b("Hello, Redis"));
    assert_eq!(c.cmd(&["SETRANGE", "pad", "3", "x"]).unwrap(), Reply::Int(4));
    assert_eq!(c.cmd(&["GET", "pad"]).unwrap(), Reply::Bulk(vec![0, 0, 0, b'x']));
    assert_eq!(err_text(&c.cmd(&["SETRANGE", "r", "-1", "x"]).unwrap()), "ERR offset is out of range");
    assert!(err_text(&c.cmd(&["SETRANGE", "r", "999999999999", "x"]).unwrap()).contains("maximum allowed size"));
}

#[test]
fn expiry_commands() {
    let s = Server::start(&[]);
    let mut c = s.client();
    assert_eq!(c.cmd(&["TTL", "nope"]).unwrap(), Reply::Int(-2));
    assert_eq!(c.cmd(&["PTTL", "nope"]).unwrap(), Reply::Int(-2));
    assert_eq!(c.cmd(&["EXPIRE", "nope", "10"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["PERSIST", "nope"]).unwrap(), Reply::Int(0));
    c.cmd(&["SET", "k", "v"]).unwrap();
    assert_eq!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(-1));
    assert_eq!(c.cmd(&["PERSIST", "k"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXPIRE", "k", "100"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(100));
    assert_eq!(c.cmd(&["PEXPIRE", "k", "200000"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(200));
    // 条件选项
    assert_eq!(c.cmd(&["EXPIRE", "k", "10", "NX"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXPIRE", "k", "10", "GT"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXPIRE", "k", "300", "GT"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["EXPIRE", "k", "400", "LT"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXPIRE", "k", "50", "LT"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["EXPIRE", "k", "60", "XX"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["PERSIST", "k"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["EXPIRE", "k", "60", "XX"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["EXPIRE", "k", "60", "GT"]).unwrap(), Reply::Int(0), "没有过期时间视为无穷大");
    assert_eq!(c.cmd(&["EXPIRE", "k", "60", "LT"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["PERSIST", "k"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["EXPIRE", "k", "60", "NX"]).unwrap(), Reply::Int(1));
    assert!(err_text(&c.cmd(&["EXPIRE", "k", "60", "NX", "XX"]).unwrap()).contains("not compatible"));
    assert!(err_text(&c.cmd(&["EXPIRE", "k", "60", "GT", "LT"]).unwrap()).contains("not compatible"));
    assert_eq!(err_text(&c.cmd(&["EXPIRE", "k", "60", "ZZ"]).unwrap()), "ERR Unsupported option ZZ");
    assert_eq!(err_text(&c.cmd(&["EXPIRE", "k", "abc"]).unwrap()), "ERR value is not an integer or out of range");
    assert_eq!(err_text(&c.cmd(&["EXPIRE", "k", "9223372036854775807"]).unwrap()), "ERR invalid expire time in 'expire' command");
    assert_eq!(err_text(&c.cmd(&["PEXPIRE", "k", "9223372036854775807"]).unwrap()), "ERR invalid expire time in 'pexpire' command");
    // 绝对时间
    let now_s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    assert_eq!(c.cmd(&["EXPIREAT", "k", &(now_s + 1000).to_string()]).unwrap(), Reply::Int(1));
    assert!(matches!(c.cmd(&["TTL", "k"]).unwrap(), Reply::Int(n) if (998..=1000).contains(&n)));
    assert_eq!(c.cmd(&["EXPIRETIME", "k"]).unwrap(), Reply::Int((now_s + 1000) as i64));
    assert_eq!(c.cmd(&["PEXPIREAT", "k", &((now_s + 2000) * 1000).to_string()]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["PEXPIRETIME", "k"]).unwrap(), Reply::Int(((now_s + 2000) * 1000) as i64));
    assert_eq!(c.cmd(&["EXPIRETIME", "nope"]).unwrap(), Reply::Int(-2));
    c.cmd(&["SET", "p", "v"]).unwrap();
    assert_eq!(c.cmd(&["EXPIRETIME", "p"]).unwrap(), Reply::Int(-1));
    // 过去的时间 / 负数：立即删除
    assert_eq!(c.cmd(&["EXPIRE", "p", "-1"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["EXISTS", "p"]).unwrap(), Reply::Int(0));
    c.cmd(&["SET", "p", "v"]).unwrap();
    assert_eq!(c.cmd(&["EXPIREAT", "p", "1"]).unwrap(), Reply::Int(1));
    assert_eq!(c.cmd(&["GET", "p"]).unwrap(), Reply::Nil);
    // 真实过期
    c.cmd(&["SET", "short", "v", "PX", "150"]).unwrap();
    assert_eq!(c.cmd(&["GET", "short"]).unwrap(), b("v"));
    std::thread::sleep(std::time::Duration::from_millis(250));
    assert_eq!(c.cmd(&["GET", "short"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["TTL", "short"]).unwrap(), Reply::Int(-2));
    assert_eq!(c.cmd(&["EXISTS", "short"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["SETNX", "short", "again"]).unwrap(), Reply::Int(1), "过期的键可以被 SETNX 重新创建");
    assert_eq!(c.cmd(&["TTL", "short"]).unwrap(), Reply::Int(-1));
    // APPEND 到已过期的键：从空开始
    c.cmd(&["SET", "ap", "old", "PX", "50"]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(120));
    assert_eq!(c.cmd(&["APPEND", "ap", "new"]).unwrap(), Reply::Int(3));
    assert_eq!(c.cmd(&["KEYS", "sh*"]).unwrap(), arr(&["short"]));
}

#[test]
fn keys_scan_dbsize_flush_and_range_extension() {
    let s = Server::start(&[]);
    let mut c = s.client();
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["KEYS", "*"]).unwrap(), Reply::Array(vec![]));
    assert_eq!(c.cmd(&["SCAN", "0"]).unwrap(), Reply::Array(vec![b("0"), Reply::Array(vec![])]));
    let mut cmds = Vec::new();
    for i in 0..250 {
        cmds.push(vec![b"SET".to_vec(), format!("user:{:03}", i).into_bytes(), b"u".to_vec()]);
        cmds.push(vec![b"SET".to_vec(), format!("order:{:03}", i).into_bytes(), format!("o{i}").into_bytes()]);
    }
    cmds.push(vec![b"SET".to_vec(), b"h?llo".to_vec(), b"x".to_vec()]);
    cmds.push(vec![b"SET".to_vec(), b"hello".to_vec(), b"x".to_vec()]);
    cmds.push(vec![b"SET".to_vec(), b"hallo".to_vec(), b"x".to_vec()]);
    cmds.push(vec![b"SET".to_vec(), b"temp".to_vec(), b"x".to_vec(), b"PX".to_vec(), b"1".to_vec()]);
    assert!(c.pipeline(&cmds).unwrap().iter().all(|r| *r == ok()));
    std::thread::sleep(std::time::Duration::from_millis(20));
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(503));
    assert_eq!(c.cmd(&["KEYS", "h?llo"]).unwrap(), arr(&["h?llo", "hallo", "hello"]));
    assert_eq!(c.cmd(&["KEYS", "h\\?llo"]).unwrap(), arr(&["h?llo"]));
    assert_eq!(c.cmd(&["KEYS", "h[ae]llo"]).unwrap(), arr(&["hallo", "hello"]));
    assert_eq!(c.cmd(&["KEYS", "h[^e]llo"]).unwrap(), arr(&["h?llo", "hallo"]));
    assert_eq!(c.cmd(&["KEYS", "user:00[0-2]"]).unwrap(), arr(&["user:000", "user:001", "user:002"]));
    match c.cmd(&["KEYS", "order:*"]).unwrap() {
        Reply::Array(a) => assert_eq!(a.len(), 250),
        o => panic!("{o:?}"),
    }
    assert_eq!(c.cmd(&["KEYS", "temp"]).unwrap(), Reply::Array(vec![]), "过期的键不出现在 KEYS 里");

    // SCAN：完整遍历恰好返回每个键一次
    let mut seen = std::collections::BTreeSet::new();
    let mut cursor = "0".to_string();
    let mut rounds = 0;
    loop {
        let r = c.cmd(&["SCAN", &cursor, "COUNT", "37"]).unwrap();
        let (next, keys) = match r {
            Reply::Array(mut v) => {
                let keys = v.pop().unwrap();
                let next = v.pop().unwrap();
                (next, keys)
            }
            o => panic!("{o:?}"),
        };
        if let Reply::Array(ks) = keys {
            assert!(ks.len() <= 37);
            for k in ks {
                if let Reply::Bulk(k) = k {
                    assert!(seen.insert(k), "SCAN 返回了重复的键");
                }
            }
        }
        cursor = match next {
            Reply::Bulk(n) => String::from_utf8(n).unwrap(),
            o => panic!("{o:?}"),
        };
        assert!(cursor.parse::<u64>().is_ok(), "游标必须是整数（客户端库会按整数解析）");
        rounds += 1;
        if cursor == "0" {
            break;
        }
        assert!(rounds < 100);
    }
    assert_eq!(seen.len(), 503);
    assert!(rounds >= 14);
    // MATCH + COUNT
    let mut matched = 0;
    let mut cursor = "0".to_string();
    loop {
        match c.cmd(&["SCAN", &cursor, "MATCH", "user:1*", "COUNT", "30"]).unwrap() {
            Reply::Array(v) => {
                if let Reply::Array(ks) = &v[1] {
                    matched += ks.len();
                }
                cursor = match &v[0] {
                    Reply::Bulk(n) => String::from_utf8(n.clone()).unwrap(),
                    o => panic!("{o:?}"),
                };
            }
            o => panic!("{o:?}"),
        }
        if cursor == "0" {
            break;
        }
    }
    assert_eq!(matched, 100);
    assert_eq!(c.cmd(&["SCAN", "0", "TYPE", "hash"]).unwrap(), Reply::Array(vec![b("0"), Reply::Array(vec![])]));
    assert_eq!(err_text(&c.cmd(&["SCAN", "notanumber"]).unwrap()), "ERR invalid cursor");
    assert_eq!(err_text(&c.cmd(&["SCAN", "999999999"]).unwrap()), "ERR invalid cursor");
    assert_eq!(err_text(&c.cmd(&["SCAN", "0", "COUNT", "0"]).unwrap()), "ERR syntax error");
    assert_eq!(err_text(&c.cmd(&["SCAN", "0", "COUNT"]).unwrap()), "ERR syntax error");
    assert_eq!(err_text(&c.cmd(&["SCAN", "0", "BOGUS", "1"]).unwrap()), "ERR syntax error");

    // 有序范围扩展命令
    assert_eq!(c.cmd(&["STRATA.RANGE", "order:010", "order:013"]).unwrap(), arr(&["order:010", "o10", "order:011", "o11", "order:012", "o12"]));
    assert_eq!(c.cmd(&["STRATA.RANGE", "order:010", "order:013", "KEYSONLY", "LIMIT", "2"]).unwrap(), arr(&["order:010", "order:011"]));
    assert_eq!(c.cmd(&["STRATA.RANGE", "user:248", ""]).unwrap(), arr(&["user:248", "u", "user:249", "u"]));
    assert_eq!(c.cmd(&["STRATA.RANGE", "z", "a"]).unwrap(), Reply::Array(vec![]));
    assert_eq!(c.cmd(&["STRATA.PREFIX", "order:24", "KEYSONLY"]).unwrap(), Reply::Array((240..250).map(|i| b(&format!("order:{i}"))).collect()));
    assert_eq!(c.cmd(&["STRATA.PREFIX", "user:", "LIMIT", "0"]).unwrap(), Reply::Array(vec![]));
    match c.cmd(&["STRATA.PREFIX", ""]).unwrap() {
        Reply::Array(a) => assert_eq!(a.len(), 1006),
        o => panic!("{o:?}"),
    }
    assert_eq!(err_text(&c.cmd(&["STRATA.PREFIX", "a", "LIMIT", "x"]).unwrap()), "ERR value is not an integer or out of range");
    assert_eq!(err_text(&c.cmd(&["STRATA.PREFIX", "a", "WAT"]).unwrap()), "ERR syntax error");

    assert_eq!(c.cmd(&["FLUSHDB"]).unwrap(), ok());
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(0));
    assert_eq!(c.cmd(&["GET", "hello"]).unwrap(), Reply::Nil);
    c.cmd(&["SET", "after", "1"]).unwrap();
    assert_eq!(c.cmd(&["FLUSHALL", "ASYNC"]).unwrap(), ok());
    assert_eq!(c.cmd(&["KEYS", "*"]).unwrap(), Reply::Array(vec![]));
    assert_eq!(err_text(&c.cmd(&["FLUSHDB", "NOW"]).unwrap()), "ERR syntax error");
}

#[test]
fn arity_unknown_commands_and_case_insensitivity() {
    let s = Server::start(&[]);
    let mut c = s.client();
    let wrong = |name: &str| format!("ERR wrong number of arguments for '{name}' command");
    let cases: Vec<(Vec<&str>, &str)> = vec![
        (vec!["GET"], "get"),
        (vec!["GET", "a", "b"], "get"),
        (vec!["SET", "a"], "set"),
        (vec!["SETNX", "a"], "setnx"),
        (vec!["SETEX", "a", "1"], "setex"),
        (vec!["PSETEX", "a", "1"], "psetex"),
        (vec!["GETSET", "a"], "getset"),
        (vec!["GETDEL"], "getdel"),
        (vec!["MGET"], "mget"),
        (vec!["MSET", "a"], "mset"),
        (vec!["DEL"], "del"),
        (vec!["UNLINK"], "unlink"),
        (vec!["EXISTS"], "exists"),
        (vec!["INCR"], "incr"),
        (vec!["INCR", "a", "b"], "incr"),
        (vec!["DECR"], "decr"),
        (vec!["INCRBY", "a"], "incrby"),
        (vec!["DECRBY", "a"], "decrby"),
        (vec!["INCRBYFLOAT", "a"], "incrbyfloat"),
        (vec!["APPEND", "a"], "append"),
        (vec!["STRLEN"], "strlen"),
        (vec!["GETRANGE", "a", "1"], "getrange"),
        (vec!["EXPIRE", "a"], "expire"),
        (vec!["PEXPIRE", "a"], "pexpire"),
        (vec!["EXPIREAT", "a"], "expireat"),
        (vec!["PERSIST"], "persist"),
        (vec!["TTL"], "ttl"),
        (vec!["PTTL", "a", "b"], "pttl"),
        (vec!["TYPE"], "type"),
        (vec!["KEYS"], "keys"),
        (vec!["KEYS", "a", "b"], "keys"),
        (vec!["SCAN"], "scan"),
        (vec!["DBSIZE", "x"], "dbsize"),
        (vec!["ECHO"], "echo"),
        (vec!["ECHO", "a", "b"], "echo"),
        (vec!["SELECT"], "select"),
        (vec!["MULTI", "x"], "multi"),
        (vec!["EXEC", "x"], "exec"),
        (vec!["DISCARD", "x"], "discard"),
        (vec!["PING", "a", "b"], "ping"),
        (vec!["CONFIG"], "config"),
        (vec!["CLIENT"], "client"),
        (vec!["WATCH"], "watch"),
        (vec!["STRATA.RANGE", "a"], "strata.range"),
    ];
    for (cmd, name) in cases {
        assert_eq!(err_text(&c.cmd(&cmd).unwrap()), wrong(name), "{cmd:?}");
    }
    assert_eq!(err_text(&c.cmd(&["FOOBAR", "a", "b"]).unwrap()), "ERR unknown command 'FOOBAR', with args beginning with: 'a' 'b' ");
    assert_eq!(err_text(&c.cmd(&["nope"]).unwrap()), "ERR unknown command 'nope', with args beginning with: ");
    // 很长 / 二进制的命令名不会破坏应答帧
    let long = "X".repeat(5000);
    assert!(err_text(&c.cmd(&[&long, "a"]).unwrap()).starts_with("ERR unknown command 'XXXX"));
    let r = c.command(&[vec![0xff, b'\r', b'\n', b'+', b'O', b'K'], b"a\r\nb".to_vec()]).unwrap();
    assert!(err_text(&r).starts_with("ERR unknown command"));
    assert_eq!(c.cmd(&["PING"]).unwrap(), Reply::Simple("PONG".into()), "错误应答之后连接仍然同步");
    // 大小写不敏感
    assert_eq!(c.cmd(&["sEt", "Case", "v"]).unwrap(), ok());
    assert_eq!(c.cmd(&["get", "Case"]).unwrap(), b("v"));
    assert_eq!(c.cmd(&["GET", "case"]).unwrap(), Reply::Nil, "键区分大小写");
}

#[test]
fn inline_commands_pipelining_and_binary_safety() {
    let s = Server::start(&[]);
    let mut c = s.client();
    // 内联命令（telnet 风格），LF 与 CRLF 都接受
    c.send_raw(b"SET inline \"hello world\"\r\nGET inline\nPING\r\n\r\n   \r\nECHO 'a b'\r\n").unwrap();
    assert_eq!(c.read_reply().unwrap(), ok());
    assert_eq!(c.read_reply().unwrap(), b("hello world"));
    assert_eq!(c.read_reply().unwrap(), Reply::Simple("PONG".into()));
    assert_eq!(c.read_reply().unwrap(), b("a b"));
    // 二进制安全：键和值里可以有任何字节
    let key: Vec<u8> = vec![0, 1, 2, b'\r', b'\n', 255, b'*', b'$'];
    let val: Vec<u8> = (0..=255u8).cycle().take(70_000).collect();
    assert_eq!(c.command(&[b"SET".to_vec(), key.clone(), val.clone()]).unwrap(), ok());
    assert_eq!(c.command(&[b"GET".to_vec(), key.clone()]).unwrap(), Reply::Bulk(val.clone()));
    assert_eq!(c.command(&[b"STRLEN".to_vec(), key.clone()]).unwrap(), Reply::Int(70_000));
    assert_eq!(c.command(&[b"KEYS".to_vec(), vec![0, b'*']]).unwrap(), Reply::Array(vec![Reply::Bulk(key.clone())]));
    // 空键、空值
    assert_eq!(c.cmd(&["SET", "", ""]).unwrap(), ok());
    assert_eq!(c.cmd(&["GET", ""]).unwrap(), b(""));
    assert_eq!(c.cmd(&["EXISTS", ""]).unwrap(), Reply::Int(1));
    // 大流水线：5 万条命令一次发出，应答顺序一一对应
    let cmds: Vec<Vec<Vec<u8>>> = (0..50_000).map(|i| vec![b"INCRBY".to_vec(), b"pipe".to_vec(), i.to_string().into_bytes()]).collect();
    let replies = c.pipeline(&cmds).unwrap();
    let mut sum = 0i64;
    for (i, r) in replies.iter().enumerate() {
        sum += i as i64;
        assert_eq!(*r, Reply::Int(sum));
    }
    // 流水线中间有错误不影响后面的命令
    let rs = c.pipeline(&[vec![b"SET".to_vec(), b"a".to_vec()], vec![b"NOPE".to_vec()], vec![b"SET".to_vec(), b"a".to_vec(), b"1".to_vec()], vec![b"GET".to_vec(), b"a".to_vec()]]).unwrap();
    assert!(rs[0].is_error() && rs[1].is_error());
    assert_eq!(rs[2], ok());
    assert_eq!(rs[3], b("1"));
    // QUIT：回复 OK 后关闭
    assert_eq!(c.cmd(&["QUIT"]).unwrap(), ok());
    assert!(c.cmd(&["PING"]).is_err());
}

#[test]
fn transactions() {
    let s = Server::start(&[]);
    let mut c = s.client();
    let mut other = s.client();
    assert_eq!(err_text(&c.cmd(&["EXEC"]).unwrap()), "ERR EXEC without MULTI");
    assert_eq!(err_text(&c.cmd(&["DISCARD"]).unwrap()), "ERR DISCARD without MULTI");
    assert_eq!(c.cmd(&["MULTI"]).unwrap(), ok());
    assert_eq!(err_text(&c.cmd(&["MULTI"]).unwrap()), "ERR MULTI calls can not be nested");
    let q = Reply::Simple("QUEUED".into());
    assert_eq!(c.cmd(&["SET", "a", "1"]).unwrap(), q);
    assert_eq!(c.cmd(&["INCR", "a"]).unwrap(), q);
    assert_eq!(c.cmd(&["GET", "a"]).unwrap(), q);
    assert_eq!(c.cmd(&["INCR", "text"]).unwrap(), q);
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), q);
    assert_eq!(c.cmd(&["KEYS", "*"]).unwrap(), q);
    assert_eq!(c.cmd(&["PING"]).unwrap(), q);
    assert_eq!(c.cmd(&["DEL", "a"]).unwrap(), q);
    assert_eq!(c.cmd(&["EXISTS", "a"]).unwrap(), q);
    // 提交之前别的连接什么都看不到
    other.cmd(&["SET", "text", "abc"]).unwrap();
    assert_eq!(other.cmd(&["GET", "a"]).unwrap(), Reply::Nil);
    let r = c.cmd(&["EXEC"]).unwrap();
    match r {
        Reply::Array(v) => {
            assert_eq!(v[0], ok());
            assert_eq!(v[1], Reply::Int(2));
            assert_eq!(v[2], b("2"), "事务里读到自己未提交的写入");
            assert_eq!(err_text(&v[3]), "ERR value is not an integer or out of range");
            assert_eq!(v[4], Reply::Int(2));
            assert_eq!(v[5], arr(&["a", "text"]));
            assert_eq!(v[6], Reply::Simple("PONG".into()));
            assert_eq!(v[7], Reply::Int(1));
            assert_eq!(v[8], Reply::Int(0));
        }
        o => panic!("{o:?}"),
    }
    // 运行期错误不回滚其他命令（与 Redis 一致）；最终 a 被删除
    assert_eq!(other.cmd(&["GET", "a"]).unwrap(), Reply::Nil);
    assert_eq!(other.cmd(&["GET", "text"]).unwrap(), b("abc"));

    // 排队阶段的错误：整个事务作废
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "b", "1"]).unwrap();
    assert!(c.cmd(&["NOSUCH"]).unwrap().is_error());
    assert_eq!(c.cmd(&["SET", "c", "1"]).unwrap(), q);
    assert_eq!(err_text(&c.cmd(&["EXEC"]).unwrap()), "EXECABORT Transaction discarded because of previous errors.");
    assert_eq!(c.cmd(&["EXISTS", "b", "c"]).unwrap(), Reply::Int(0));
    c.cmd(&["MULTI"]).unwrap();
    assert!(c.cmd(&["GET"]).unwrap().is_error());
    assert!(err_text(&c.cmd(&["EXEC"]).unwrap()).starts_with("EXECABORT"));
    c.cmd(&["MULTI"]).unwrap();
    assert!(err_text(&c.cmd(&["FLUSHDB"]).unwrap()).contains("not supported inside MULTI"));
    assert!(err_text(&c.cmd(&["EXEC"]).unwrap()).starts_with("EXECABORT"));

    // DISCARD
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "d", "1"]).unwrap();
    assert_eq!(c.cmd(&["DISCARD"]).unwrap(), ok());
    assert_eq!(c.cmd(&["GET", "d"]).unwrap(), Reply::Nil);
    // 空事务
    c.cmd(&["MULTI"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::Array(vec![]));

    // WATCH：被别人改过则 EXEC 返回空
    c.cmd(&["SET", "w", "1"]).unwrap();
    assert_eq!(c.cmd(&["WATCH", "w", "w2"]).unwrap(), ok());
    other.cmd(&["SET", "w", "2"]).unwrap();
    c.cmd(&["MULTI"]).unwrap();
    assert_eq!(err_text(&c.cmd(&["WATCH", "x"]).unwrap()), "ERR WATCH inside MULTI is not allowed");
    c.cmd(&["SET", "w", "mine"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::NilArray);
    assert_eq!(c.cmd(&["GET", "w"]).unwrap(), b("2"));
    // 没被改过则成功；之后监视自动解除
    c.cmd(&["WATCH", "w"]).unwrap();
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "w", "mine"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::Array(vec![ok()]));
    other.cmd(&["SET", "w", "3"]).unwrap();
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "w", "4"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::Array(vec![ok()]));
    // 监视一个不存在的键，别人创建了它
    c.cmd(&["WATCH", "ghost"]).unwrap();
    other.cmd(&["SET", "ghost", "boo"]).unwrap();
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["SET", "ghost", "mine"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::NilArray);
    // UNWATCH
    c.cmd(&["WATCH", "w"]).unwrap();
    other.cmd(&["SET", "w", "9"]).unwrap();
    assert_eq!(c.cmd(&["UNWATCH"]).unwrap(), ok());
    c.cmd(&["MULTI"]).unwrap();
    c.cmd(&["GET", "w"]).unwrap();
    assert_eq!(c.cmd(&["EXEC"]).unwrap(), Reply::Array(vec![b("9")]));
    // 连接断开时未提交的事务自动丢弃
    let mut tmp = s.client();
    tmp.cmd(&["MULTI"]).unwrap();
    tmp.cmd(&["SET", "never", "1"]).unwrap();
    drop(tmp);
    std::thread::sleep(std::time::Duration::from_millis(50));
    assert_eq!(c.cmd(&["GET", "never"]).unwrap(), Reply::Nil);
}

#[test]
fn server_commands_for_client_libraries() {
    let s = Server::start(&[]);
    let mut c = s.client();
    // HELLO
    match c.cmd(&["HELLO"]).unwrap() {
        Reply::Array(v) => {
            assert_eq!(v.len(), 14);
            assert_eq!(v[0], b("server"));
            assert_eq!(v[4], b("proto"));
            assert_eq!(v[5], Reply::Int(2));
        }
        o => panic!("{o:?}"),
    }
    assert!(matches!(c.cmd(&["HELLO", "2", "SETNAME", "lib"]).unwrap(), Reply::Array(_)));
    assert_eq!(c.cmd(&["CLIENT", "GETNAME"]).unwrap(), b("lib"));
    assert!(err_text(&c.cmd(&["HELLO", "3"]).unwrap()).starts_with("NOPROTO"));
    assert!(err_text(&c.cmd(&["HELLO", "x"]).unwrap()).contains("Protocol version is not an integer"));
    assert!(err_text(&c.cmd(&["HELLO", "2", "AUTH", "default", "pw"]).unwrap()).contains("no password is set"));
    assert!(err_text(&c.cmd(&["AUTH", "pw"]).unwrap()).contains("no password is set"));
    // CLIENT
    assert_eq!(c.cmd(&["CLIENT", "SETNAME", "worker-1"]).unwrap(), ok());
    assert_eq!(c.cmd(&["CLIENT", "GETNAME"]).unwrap(), b("worker-1"));
    assert!(err_text(&c.cmd(&["CLIENT", "SETNAME", "has space"]).unwrap()).contains("cannot contain spaces"));
    assert!(matches!(c.cmd(&["CLIENT", "ID"]).unwrap(), Reply::Int(n) if n > 0));
    assert_eq!(c.cmd(&["CLIENT", "SETINFO", "LIB-NAME", "redis-py"]).unwrap(), ok());
    match c.cmd(&["CLIENT", "LIST"]).unwrap() {
        Reply::Bulk(t) => assert!(String::from_utf8_lossy(&t).contains("name=worker-1")),
        o => panic!("{o:?}"),
    }
    assert!(err_text(&c.cmd(&["CLIENT", "KILL", "x"]).unwrap()).contains("unknown subcommand"));
    let mut fresh = s.client();
    assert_eq!(fresh.cmd(&["CLIENT", "GETNAME"]).unwrap(), Reply::Nil);
    // COMMAND
    match c.cmd(&["COMMAND"]).unwrap() {
        Reply::Array(v) => {
            assert!(v.len() > 50);
            let get = v.iter().find(|e| matches!(e, Reply::Array(x) if x[0] == b("get"))).expect("COMMAND 里应有 get");
            if let Reply::Array(x) = get {
                assert_eq!(x[1], Reply::Int(2));
                assert_eq!((&x[3], &x[4], &x[5]), (&Reply::Int(1), &Reply::Int(1), &Reply::Int(1)));
            }
        }
        o => panic!("{o:?}"),
    }
    assert!(matches!(c.cmd(&["COMMAND", "COUNT"]).unwrap(), Reply::Int(n) if n > 50));
    assert_eq!(c.cmd(&["COMMAND", "DOCS"]).unwrap(), Reply::Array(vec![]));
    match c.cmd(&["COMMAND", "INFO", "set", "nosuch"]).unwrap() {
        Reply::Array(v) => {
            assert!(matches!(&v[0], Reply::Array(x) if x[0] == b("set")));
            assert_eq!(v[1], Reply::NilArray);
        }
        o => panic!("{o:?}"),
    }
    assert_eq!(c.cmd(&["COMMAND", "GETKEYS", "MSET", "a", "1", "b", "2"]).unwrap(), arr(&["a", "b"]));
    // CONFIG GET
    assert_eq!(c.cmd(&["CONFIG", "GET", "maxclients"]).unwrap(), arr(&["maxclients", "1024"]));
    match c.cmd(&["CONFIG", "GET", "*"]).unwrap() {
        Reply::Array(v) => {
            assert!(v.len() >= 40 && v.len() % 2 == 0);
            let i = v.iter().position(|x| *x == b("requirepass")).unwrap();
            assert_eq!(v[i + 1], b(""));
        }
        o => panic!("{o:?}"),
    }
    assert_eq!(c.cmd(&["CONFIG", "GET", "nosuch"]).unwrap(), Reply::Array(vec![]));
    assert!(err_text(&c.cmd(&["CONFIG", "SET", "maxclients", "1"]).unwrap()).contains("not supported"));
    // INFO
    match c.cmd(&["INFO"]).unwrap() {
        Reply::Bulk(t) => {
            let t = String::from_utf8(t).unwrap();
            for needle in ["# Server", "redis_version:", "# Clients", "connected_clients:", "# Memory", "# Persistence", "# Stats", "# Keyspace", "role:master"] {
                assert!(t.contains(needle), "INFO 缺少 {needle}");
            }
            // 每一行都是 key:value 或 # 标题，客户端库才能解析
            for line in t.split("\r\n").filter(|l| !l.is_empty()) {
                assert!(line.starts_with('#') || line.contains(':'), "{line:?}");
            }
        }
        o => panic!("{o:?}"),
    }
    match c.cmd(&["INFO", "keyspace"]).unwrap() {
        Reply::Bulk(t) => assert!(String::from_utf8_lossy(&t).starts_with("# Keyspace")),
        o => panic!("{o:?}"),
    }
    // TIME / SLOWLOG / RESET / 管理扩展
    match c.cmd(&["TIME"]).unwrap() {
        Reply::Array(v) => assert_eq!(v.len(), 2),
        o => panic!("{o:?}"),
    }
    assert!(matches!(c.cmd(&["SLOWLOG", "LEN"]).unwrap(), Reply::Int(_)));
    assert!(matches!(c.cmd(&["SLOWLOG", "GET", "5"]).unwrap(), Reply::Array(_)));
    assert_eq!(c.cmd(&["SLOWLOG", "RESET"]).unwrap(), ok());
    assert_eq!(c.cmd(&["STRATA.FLUSH"]).unwrap(), ok());
    assert_eq!(c.cmd(&["STRATA.COMPACT"]).unwrap(), ok());
    assert!(matches!(c.cmd(&["STRATA.VERIFY"]).unwrap(), Reply::Array(_)));
    assert!(matches!(c.cmd(&["STRATA.STATS"]).unwrap(), Reply::Array(_)));
    assert_eq!(c.cmd(&["RESET"]).unwrap(), Reply::Simple("RESET".into()));
    assert_eq!(c.cmd(&["CLIENT", "GETNAME"]).unwrap(), Reply::Nil);
}

#[test]
fn data_survives_graceful_restart_and_sigterm_exits_cleanly() {
    let tmp = stratadb::engine::testutil::TempDir::new("restart");
    let dir = tmp.path().join("data");
    let mut s = Server::start_in(&dir, &["--sync", "never"]);
    let mut c = s.client();
    let cmds: Vec<Vec<Vec<u8>>> = (0..20_000).map(|i| vec![b"SET".to_vec(), format!("key{i}").into_bytes(), format!("val{i}").into_bytes()]).collect();
    assert!(c.pipeline(&cmds).unwrap().iter().all(|r| *r == ok()));
    c.cmd(&["SET", "ttl", "v", "EX", "1000"]).unwrap();
    c.cmd(&["DEL", "key7"]).unwrap();
    // 一个空闲连接和一个停在半条命令上的连接，都不能阻止停机
    let _idle = s.client();
    let mut half = s.client();
    half.send_raw(b"*3\r\n$3\r\nSET\r\n$1\r\nx").unwrap();
    let started = std::time::Instant::now();
    assert_eq!(s.terminate(), Some(0), "SIGTERM 应当干净退出\n{}", s.log_text());
    assert!(started.elapsed().as_secs() < 8, "停机太慢：{:?}", started.elapsed());
    assert!(s.log_text().contains("shut down cleanly"));
    assert!(c.cmd(&["PING"]).is_err());

    let mut s = Server::start_in(&dir, &[]);
    let mut c = s.client();
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(20_000));
    assert_eq!(c.cmd(&["GET", "key19999"]).unwrap(), b("val19999"));
    assert_eq!(c.cmd(&["GET", "key7"]).unwrap(), Reply::Nil);
    assert_eq!(c.cmd(&["GET", "x"]).unwrap(), Reply::Nil, "没发完的命令不能生效");
    assert!(matches!(c.cmd(&["TTL", "ttl"]).unwrap(), Reply::Int(n) if n > 990));
    // SIGINT 同样优雅退出
    let pid = s.pid();
    std::process::Command::new("kill").arg("-INT").arg(pid.to_string()).status().unwrap();
    let code = s.child.take().unwrap().wait().unwrap().code();
    assert_eq!(code, Some(0));
    // 第二个进程不能打开同一个目录
    let s1 = Server::start_in(&dir, &[]);
    let e = Server::start_with(ServerOpts { dir: Some(dir.clone()), ..opts(&[]) }).err().expect("同一目录的第二个服务端必须启动失败");
    assert!(e.contains("in use by another process"), "{e}");
    drop(s1);
}
