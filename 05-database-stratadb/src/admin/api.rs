//! 管理接口的路由与处理函数。

use super::http::{Request, Response};
use crate::engine::format::{prefix_end, MAX_KEY_LEN};
use crate::i18n::{Error, Lang};
use crate::server::resp::{split_inline, Reply};
use crate::server::{execute, ConnState, Shared};
use crate::util::codec::{base64_decode, base64_encode};
use crate::util::json::Json;
use crate::util::sha256::secret_eq;
use crate::util::{escape_bytes, human_bytes};
use std::sync::atomic::Ordering;

const INDEX_HTML: &str = include_str!("../../web/index.html");
const APP_JS: &str = include_str!("../../web/app.js");
const APP_CSS: &str = include_str!("../../web/app.css");
const I18N_JS: &str = include_str!("../../web/i18n.js");

/// 键浏览器里单个值最多返回这么多字节。
const VALUE_PREVIEW: usize = 256 * 1024;
/// 控制台输出的上限。
const CONSOLE_LIMIT: usize = 256 * 1024;

fn err(status: u16, code: &str, lang: Lang, key: &str) -> Response {
    Response::error(status, code, lang, key, &[])
}

/// 把引擎 / 配置层的错误映射成 HTTP 应答。
fn from_error(e: &Error, lang: Lang) -> Response {
    let status = match e.code {
        "invalid_argument" => 400,
        "conflict" => 409,
        "busy" => 409,
        "not_found" => 404,
        "readonly" | "shutdown" => 503,
        _ => 500,
    };
    Response::json(status, &Json::obj(vec![("error", Json::str(e.localized(lang))), ("code", Json::str(e.code))]))
}

/// Host 头只接受 IP 字面量、localhost 和配置里列出的域名（防 DNS 重绑定）。
fn host_allowed(sh: &Shared, host: Option<&str>) -> bool {
    let host = match host {
        Some(h) => h.trim().to_ascii_lowercase(),
        None => return false,
    };
    let name = if let Some(rest) = host.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inner, _)) => inner.to_string(),
            None => return false,
        }
    } else {
        host.rsplit_once(':').map(|(h, p)| if p.bytes().all(|b| b.is_ascii_digit()) { h.to_string() } else { host.clone() }).unwrap_or(host.clone())
    };
    name == "localhost" || name.parse::<std::net::IpAddr>().is_ok() || sh.cfg.allowed_hosts.contains(&name)
}

fn authorized(sh: &Shared, req: &Request) -> Result<(), Response> {
    if !sh.limiter.allowed(req.peer) {
        return Err(err(429, "rate_limited", req.lang, "api.rate_limited"));
    }
    let token = req.header("authorization").and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer "))).map(|t| t.trim());
    match token {
        Some(t) if secret_eq(t.as_bytes(), sh.admin_token.as_bytes()) => {
            sh.limiter.succeeded(req.peer);
            Ok(())
        }
        other => {
            if other.is_some() {
                // 只有“给了错误的令牌”才计入失败次数；没带令牌只是未登录
                sh.limiter.failed(req.peer);
                sh.metrics.auth_failures.fetch_add(1, Ordering::Relaxed);
            }
            let mut r = err(401, "unauthorized", req.lang, "api.unauthorized");
            r.headers.push(("WWW-Authenticate", "Bearer".into()));
            Err(r)
        }
    }
}

fn json_body(req: &Request) -> Result<Json, Response> {
    let ct = req.header("content-type").unwrap_or("").to_ascii_lowercase();
    if !ct.starts_with("application/json") {
        return Err(err(415, "unsupported_media_type", req.lang, "api.need_json"));
    }
    let text = std::str::from_utf8(&req.body).map_err(|_| err(400, "bad_request", req.lang, "api.bad_json"))?;
    let v = Json::parse(text).map_err(|_| err(400, "bad_request", req.lang, "api.bad_json"))?;
    if !matches!(v, Json::Obj(_)) {
        return Err(err(400, "bad_request", req.lang, "api.bad_json"));
    }
    Ok(v)
}

fn b64_param(req: &Request, name: &str) -> Result<Option<Vec<u8>>, Response> {
    match req.query(name) {
        None => Ok(None),
        Some(v) => base64_decode(v).map(Some).ok_or_else(|| Response::error(400, "bad_request", req.lang, "api.bad_param", &[("name", &name)])),
    }
}

fn storage_state(st: &crate::engine::DbStats) -> &'static str {
    if st.fatal_error.is_some() {
        "readonly"
    } else if st.flush_error.is_some() || st.compaction_error.is_some() {
        "degraded"
    } else {
        "ok"
    }
}

pub fn route(sh: &Shared, req: &Request) -> Response {
    let lang = req.lang;
    if !host_allowed(sh, req.header("host")) {
        return err(403, "forbidden_host", lang, "api.forbidden_host");
    }
    let m = req.method.as_str();
    let get = m == "GET" || m == "HEAD";
    // 公开的部分：静态文件和健康检查
    match req.path.as_str() {
        "/" | "/index.html" if get => return Response::text(200, "text/html; charset=utf-8", INDEX_HTML),
        "/app.js" if get => return Response::text(200, "text/javascript; charset=utf-8", APP_JS),
        "/i18n.js" if get => return Response::text(200, "text/javascript; charset=utf-8", I18N_JS),
        "/app.css" if get => return Response::text(200, "text/css; charset=utf-8", APP_CSS),
        "/favicon.ico" if get => return Response::text(204, "image/x-icon", Vec::new()),
        "/health" if get => {
            let st = sh.db.stats();
            let state = storage_state(&st);
            return Response::json(if state == "readonly" { 503 } else { 200 }, &Json::obj(vec![("status", Json::str(state))]));
        }
        "/" | "/index.html" | "/app.js" | "/i18n.js" | "/app.css" | "/health" | "/favicon.ico" => {
            return err(405, "method_not_allowed", lang, "api.method_not_allowed");
        }
        _ => {}
    }
    let known = matches!(
        req.path.as_str(),
        "/metrics"
            | "/api/overview"
            | "/api/keys"
            | "/api/key"
            | "/api/console"
            | "/api/slowlog"
            | "/api/slowlog/reset"
            | "/api/backups"
            | "/api/compact"
            | "/api/flush"
            | "/api/config"
            | "/api/session"
            | "/api/verify"
    );
    if !known {
        return err(404, "not_found", lang, "api.not_found");
    }
    if let Err(r) = authorized(sh, req) {
        return r;
    }
    let result = match (m, req.path.as_str()) {
        ("GET", "/metrics") => Ok(Response::text(200, "text/plain; version=0.0.4; charset=utf-8", prometheus(sh))),
        ("GET", "/api/session") => Ok(Response::json(200, &Json::obj(vec![("ok", Json::Bool(true)), ("version", Json::str(crate::VERSION))]))),
        ("GET", "/api/overview") => Ok(Response::json(200, &overview(sh, lang))),
        ("GET", "/api/config") => Ok(Response::json(
            200,
            &Json::obj(vec![(
                "config",
                Json::Arr(crate::config::KEYS.iter().map(|(k, _)| Json::obj(vec![("key", Json::str(*k)), ("value", Json::str(sh.cfg.get(k).unwrap_or_default()))])).collect()),
            )]),
        )),
        ("GET", "/api/keys") => list_keys(sh, req),
        ("GET", "/api/key") => get_key(sh, req),
        ("PUT", "/api/key") => put_key(sh, req),
        ("DELETE", "/api/key") => delete_key(sh, req),
        ("POST", "/api/console") => console(sh, req),
        ("GET", "/api/slowlog") => Ok(slowlog(sh)),
        ("POST", "/api/slowlog/reset") => {
            sh.metrics.slowlog_reset();
            Ok(Response::json(200, &Json::obj(vec![("ok", Json::Bool(true))])))
        }
        ("GET", "/api/backups") => Ok(list_backups(sh)),
        ("POST", "/api/backups") => create_backup(sh, req),
        ("POST", "/api/compact") => sh.db.compact_all().map(|_| Response::json(200, &Json::obj(vec![("ok", Json::Bool(true))]))).map_err(|e| from_error(&e, lang)),
        ("POST", "/api/flush") => sh.db.flush().map(|_| Response::json(200, &Json::obj(vec![("ok", Json::Bool(true))]))).map_err(|e| from_error(&e, lang)),
        ("POST", "/api/verify") => {
            let rep = sh.db.verify_live();
            Ok(Response::json(
                200,
                &Json::obj(vec![
                    ("ok", Json::Bool(rep.ok())),
                    ("tables", Json::uint(rep.tables)),
                    ("blocks", Json::uint(rep.blocks)),
                    ("entries", Json::uint(rep.entries)),
                    ("bytes", Json::uint(rep.bytes)),
                    ("errors", Json::Arr(rep.errors.iter().map(|e| Json::str(e.localized(lang))).collect())),
                ]),
            ))
        }
        _ => Err(err(405, "method_not_allowed", lang, "api.method_not_allowed")),
    };
    match result {
        Ok(r) | Err(r) => r,
    }
}

fn hist_json(h: &crate::server::metrics::HistSnapshot) -> Json {
    Json::obj(vec![
        ("count", Json::uint(h.count)),
        ("p50", Json::uint(h.percentile(50.0))),
        ("p95", Json::uint(h.percentile(95.0))),
        ("p99", Json::uint(h.percentile(99.0))),
        ("p999", Json::uint(h.percentile(99.9))),
        ("max", Json::uint(h.max)),
        ("mean", Json::Num((h.mean() * 10.0).round() / 10.0)),
    ])
}

fn overview(sh: &Shared, lang: Lang) -> Json {
    let st = sh.db.stats();
    let m = &sh.metrics;
    let load = |a: &std::sync::atomic::AtomicU64| a.load(Ordering::Relaxed);
    let lookups = st.cache_hits + st.cache_misses;
    let opt_err = |e: &Option<Error>| e.as_ref().map(|e| Json::str(e.localized(lang))).unwrap_or(Json::Null);
    let samples: Vec<Json> = m
        .samples()
        .iter()
        .rev()
        .take(120)
        .rev()
        .map(|s| Json::Arr(vec![Json::uint(s.unix_ms), Json::uint(s.ops), Json::uint(s.p99_us), Json::uint(s.clients), Json::uint(s.net_in), Json::uint(s.net_out)]))
        .collect();
    let mut cmds = m.per_command();
    cmds.sort_by_key(|c| std::cmp::Reverse(c.1));
    let clients: Vec<Json> = {
        let g = sh.clients.lock().unwrap_or_else(|e| e.into_inner());
        let mut v: Vec<_> = g.values().collect();
        v.sort_by_key(|c| c.id);
        v.iter()
            .take(200)
            .map(|c| {
                let last = c.last_cmd.lock().unwrap_or_else(|e| e.into_inner());
                Json::obj(vec![
                    ("id", Json::uint(c.id)),
                    ("addr", Json::str(c.addr.clone())),
                    ("name", Json::str(c.name.lock().unwrap_or_else(|e| e.into_inner()).clone())),
                    ("age_s", Json::uint(c.connected.elapsed().as_secs())),
                    ("idle_s", Json::uint(last.1.elapsed().as_secs())),
                    ("cmd", Json::str(last.0.clone())),
                ])
            })
            .collect()
    };
    Json::obj(vec![
        ("version", Json::str(crate::VERSION)),
        ("run_id", Json::str(sh.run_id.clone())),
        ("uptime_s", Json::uint(m.started.elapsed().as_secs())),
        ("now_ms", Json::uint(crate::util::system_now_ms())),
        (
            "server",
            Json::obj(vec![
                ("resp_addr", Json::str(sh.resp_addr.lock().unwrap_or_else(|e| e.into_inner()).clone())),
                ("sync", Json::str(sh.cfg.get("sync").unwrap_or_default())),
                ("maxclients", Json::uint(sh.cfg.maxclients as u64)),
                ("clients", Json::uint(sh.client_count() as u64)),
                ("auth", Json::Bool(sh.cfg.requirepass.is_some())),
                ("max_value_size", Json::uint(sh.cfg.max_value_size as u64)),
            ]),
        ),
        (
            "ops",
            Json::obj(vec![
                ("total", Json::uint(load(&m.commands))),
                ("per_sec", Json::uint(m.ops_per_sec())),
                ("errors", Json::uint(load(&m.errors))),
                ("hits", Json::uint(load(&m.keyspace_hits))),
                ("misses", Json::uint(load(&m.keyspace_misses))),
                ("net_in", Json::uint(load(&m.net_in))),
                ("net_out", Json::uint(load(&m.net_out))),
                ("connections", Json::uint(load(&m.connections_total))),
                ("rejected", Json::uint(load(&m.connections_rejected))),
                ("auth_failures", Json::uint(load(&m.auth_failures))),
                ("protocol_errors", Json::uint(load(&m.protocol_errors))),
            ]),
        ),
        ("latency", hist_json(&m.recent_latency())),
        ("latency_total", hist_json(&m.latency_total.snapshot())),
        (
            "memory",
            Json::obj(vec![
                ("rss", Json::uint(crate::server::core::rss_bytes())),
                ("memtable", Json::uint(st.memtable_bytes as u64)),
                ("immutable", Json::uint(st.imm_bytes as u64)),
                ("cache_used", Json::uint(st.cache_used as u64)),
                ("cache_capacity", Json::uint(st.cache_capacity as u64)),
                ("index_filter", Json::uint(st.index_filter_bytes as u64)),
            ]),
        ),
        (
            "disk",
            Json::obj(vec![("total", Json::uint(st.disk_bytes)), ("sst_bytes", Json::uint(st.sst_bytes)), ("wal_bytes", Json::uint(st.wal_bytes)), ("sst_files", Json::uint(st.sst_files as u64))]),
        ),
        (
            "levels",
            Json::Arr(
                st.levels
                    .iter()
                    .map(|l| {
                        Json::obj(vec![
                            ("level", Json::uint(l.level as u64)),
                            ("files", Json::uint(l.files as u64)),
                            ("bytes", Json::uint(l.bytes)),
                            ("entries", Json::uint(l.entries)),
                            ("target", Json::uint(l.target_bytes)),
                        ])
                    })
                    .collect(),
            ),
        ),
        (
            "compaction",
            Json::obj(vec![
                ("running", Json::Bool(st.compaction_running)),
                ("count", Json::uint(st.compactions)),
                ("trivial_moves", Json::uint(st.trivial_moves)),
                ("bytes_in", Json::uint(st.compaction_bytes_in)),
                ("bytes_out", Json::uint(st.compaction_bytes_out)),
                ("dropped", Json::uint(st.compaction_dropped)),
                ("last_ms", Json::uint(st.compaction_last_ms)),
                ("total_ms", Json::uint(st.compaction_total_ms)),
                ("flushes", Json::uint(st.flushes)),
                ("flush_bytes", Json::uint(st.flush_bytes)),
                ("stalls", Json::uint(st.stalls)),
                ("stall_ms", Json::uint(st.stall_ms)),
                ("l0_trigger", Json::uint(sh.db.options().l0_compaction_trigger as u64)),
            ]),
        ),
        (
            "cache",
            Json::obj(vec![
                ("hits", Json::uint(st.cache_hits)),
                ("misses", Json::uint(st.cache_misses)),
                ("evictions", Json::uint(st.cache_evictions)),
                ("hit_rate", if lookups == 0 { Json::Null } else { Json::Num((st.cache_hits as f64 / lookups as f64 * 1000.0).round() / 10.0) }),
            ]),
        ),
        ("keys", Json::obj(vec![("approx", Json::uint(st.approx_keys)), ("last_seq", Json::uint(st.last_seq))])),
        (
            "status",
            Json::obj(vec![
                ("state", Json::str(storage_state(&st))),
                ("flush_error", opt_err(&st.flush_error)),
                ("compaction_error", opt_err(&st.compaction_error)),
                ("fatal_error", opt_err(&st.fatal_error)),
            ]),
        ),
        ("samples", Json::Arr(samples)),
        ("commands", Json::Arr(cmds.iter().take(12).map(|(n, c, u)| Json::obj(vec![("name", Json::str(*n)), ("calls", Json::uint(*c)), ("usec", Json::uint(*u))])).collect())),
        ("clients", Json::Arr(clients)),
    ])
}

fn key_json(k: &[u8]) -> Vec<(&'static str, Json)> {
    vec![("key", Json::str(base64_encode(k))), ("text", Json::str(escape_bytes(k))), ("binary", Json::Bool(std::str::from_utf8(k).is_err() || k.iter().any(|b| *b < 0x20)))]
}

fn list_keys(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let prefix = b64_param(req, "prefix")?.unwrap_or_default();
    let after = b64_param(req, "after")?;
    let limit = match req.query("limit") {
        None => 50,
        Some(v) => v.parse::<usize>().ok().filter(|n| (1..=500).contains(n)).ok_or_else(|| Response::error(400, "bad_request", req.lang, "api.bad_param", &[("name", &"limit")]))?,
    };
    let snap = sh.db.snapshot();
    let now = snap.now();
    let mut start = prefix.clone();
    if let Some(a) = after {
        let mut next = a;
        next.push(0);
        if next > start {
            start = next;
        }
    }
    let end = prefix_end(&prefix);
    let mut it = snap.iter(&start, end.as_deref());
    let mut keys = Vec::new();
    let mut next: Option<Vec<u8>> = None;
    loop {
        match it.next() {
            Ok(Some((k, v, x))) => {
                if keys.len() == limit {
                    next = keys_last(&keys);
                    break;
                }
                let mut o = key_json(&k);
                o.push(("size", Json::uint(v.len() as u64)));
                o.push(("ttl_ms", if x == 0 { Json::num(-1) } else { Json::uint(x.saturating_sub(now)) }));
                keys.push((k, Json::obj(o)));
            }
            Ok(None) => break,
            Err(e) => return Err(from_error(&e, req.lang)),
        }
    }
    Ok(Response::json(200, &Json::obj(vec![("keys", Json::Arr(keys.into_iter().map(|(_, j)| j).collect())), ("next", next.map(|k| Json::str(base64_encode(&k))).unwrap_or(Json::Null))])))
}

fn keys_last(keys: &[(Vec<u8>, Json)]) -> Option<Vec<u8>> {
    keys.last().map(|(k, _)| k.clone())
}

fn get_key(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let key = b64_param(req, "k")?.ok_or_else(|| Response::error(400, "bad_request", req.lang, "api.bad_param", &[("name", &"k")]))?;
    let now = sh.db.now();
    match sh.db.get_entry(&key).map_err(|e| from_error(&e, req.lang))? {
        None => Err(err(404, "key_not_found", req.lang, "api.key_not_found")),
        Some(e) => {
            let shown = &e.value[..e.value.len().min(VALUE_PREVIEW)];
            let mut o = key_json(&key);
            o.push(("size", Json::uint(e.value.len() as u64)));
            o.push(("ttl_ms", if e.expire == 0 { Json::num(-1) } else { Json::uint(e.expire.saturating_sub(now)) }));
            o.push(("value", Json::str(base64_encode(shown))));
            o.push(("truncated", Json::Bool(shown.len() < e.value.len())));
            o.push(("utf8", Json::Bool(std::str::from_utf8(&e.value).is_ok())));
            Ok(Response::json(200, &Json::obj(o)))
        }
    }
}

fn put_key(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let lang = req.lang;
    let body = json_body(req)?;
    let field = |name: &'static str| -> Result<Vec<u8>, Response> {
        body.get(name).and_then(|v| v.as_str()).and_then(base64_decode).ok_or_else(|| Response::error(400, "bad_request", lang, "api.bad_param", &[("name", &name)]))
    };
    let key = field("key")?;
    let value = field("value")?;
    if key.len() > MAX_KEY_LEN {
        return Err(Response::error(413, "key_too_large", lang, "api.key_too_large", &[("max", &MAX_KEY_LEN)]));
    }
    if value.len() > sh.cfg.max_value_size {
        return Err(Response::error(413, "value_too_large", lang, "api.value_too_large", &[("max", &human_bytes(sh.cfg.max_value_size as u64))]));
    }
    // ttl_ms：正数 = 多少毫秒后过期；null / 缺省 = 永不过期；"keep" = 保留原来的过期时间
    let ttl = body.get("ttl_ms");
    let keep_ttl = ttl.and_then(|t| t.as_str()) == Some("keep");
    let ttl_ms: Option<u64> = match ttl {
        None | Some(Json::Null) => None,
        Some(_) if keep_ttl => None,
        Some(t) => Some(t.as_u64().filter(|n| *n >= 1 && *n <= 1000 * 86_400 * 365 * 100).ok_or_else(|| Response::error(400, "bad_request", lang, "api.bad_param", &[("name", &"ttl_ms")]))?),
    };
    let create_only = body.get("mode").and_then(|m| m.as_str()) == Some("create");
    let created = sh
        .db
        .update(|t| {
            let old = t.get(&key)?;
            if create_only && old.is_some() {
                return Ok(None);
            }
            let expire = match (ttl_ms, keep_ttl) {
                (Some(ms), _) => t.now() + ms,
                (None, true) => old.as_ref().map(|e| e.expire).unwrap_or(0),
                (None, false) => 0,
            };
            t.put(&key, &value, expire);
            Ok(Some(old.is_none()))
        })
        .map_err(|e| from_error(&e, lang))?;
    match created {
        None => Err(err(409, "key_exists", lang, "api.key_exists")),
        Some(c) => Ok(Response::json(if c { 201 } else { 200 }, &Json::obj(vec![("ok", Json::Bool(true)), ("created", Json::Bool(c))]))),
    }
}

fn delete_key(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let key = b64_param(req, "k")?.ok_or_else(|| Response::error(400, "bad_request", req.lang, "api.bad_param", &[("name", &"k")]))?;
    let existed = sh
        .db
        .update(|t| {
            let e = t.get(&key)?.is_some();
            if e {
                t.delete(&key);
            }
            Ok(e)
        })
        .map_err(|e| from_error(&e, req.lang))?;
    if existed {
        Ok(Response::json(200, &Json::obj(vec![("ok", Json::Bool(true))])))
    } else {
        Err(err(404, "key_not_found", req.lang, "api.key_not_found"))
    }
}

/// 按 redis-cli 的样式把应答渲染成文本。输出超过上限时截断。
pub fn render_reply(r: &Reply, indent: usize, out: &mut String) {
    if out.len() > CONSOLE_LIMIT {
        return;
    }
    match r {
        Reply::Simple(s) => out.push_str(s),
        Reply::Error(s) => {
            out.push_str("(error) ");
            out.push_str(s);
        }
        Reply::Int(i) => out.push_str(&format!("(integer) {}", i)),
        Reply::Nil | Reply::NilArray => out.push_str("(nil)"),
        Reply::Bulk(b) => {
            out.push('"');
            let shown = &b[..b.len().min(CONSOLE_LIMIT)];
            out.push_str(&escape_bytes(shown).replace('"', "\\\""));
            out.push('"');
            if shown.len() < b.len() {
                out.push_str(&format!("... ({} bytes total)", b.len()));
            }
        }
        Reply::Array(items) => {
            if items.is_empty() {
                out.push_str("(empty array)");
                return;
            }
            let width = items.len().to_string().len();
            for (i, it) in items.iter().enumerate() {
                if out.len() > CONSOLE_LIMIT {
                    out.push_str("\n... (truncated)");
                    return;
                }
                if i > 0 {
                    out.push('\n');
                    out.push_str(&" ".repeat(indent));
                }
                out.push_str(&format!("{:>width$}) ", i + 1, width = width));
                render_reply(it, indent + width + 2, out);
            }
        }
    }
}

fn console(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let lang = req.lang;
    let body = json_body(req)?;
    let line = body.get("command").and_then(|v| v.as_str()).ok_or_else(|| Response::error(400, "bad_request", lang, "api.bad_param", &[("name", &"command")]))?;
    if line.len() > 1 << 20 {
        return Err(err(413, "payload_too_large", lang, "api.body_too_large"));
    }
    let args = split_inline(line.as_bytes()).ok_or_else(|| err(400, "bad_command", lang, "api.bad_quotes"))?;
    if args.is_empty() {
        return Err(err(400, "bad_command", lang, "api.empty_command"));
    }
    let mut conn = ConnState::new(0, format!("web-console:{}", req.peer), req.peer);
    conn.authed = true;
    conn.console = true;
    let started = std::time::Instant::now();
    let reply = execute(sh, &mut conn, args);
    let micros = started.elapsed().as_micros() as u64;
    let mut text = String::new();
    render_reply(&reply, 0, &mut text);
    Ok(Response::json(200, &Json::obj(vec![("text", Json::str(text)), ("error", Json::Bool(reply.is_error())), ("duration_us", Json::uint(micros))])))
}

fn slowlog(sh: &Shared) -> Response {
    let entries: Vec<Json> = sh
        .metrics
        .slowlog_get(sh.cfg.slowlog_max_len.max(1))
        .into_iter()
        .map(|e| {
            let mut cmd = String::new();
            for (i, a) in e.args.iter().enumerate() {
                if i > 0 {
                    cmd.push(' ');
                }
                let t = escape_bytes(a);
                if t.is_empty() || t.contains(' ') {
                    cmd.push_str(&format!("\"{}\"", t.replace('"', "\\\"")));
                } else {
                    cmd.push_str(&t);
                }
            }
            if e.total_args > e.args.len() {
                cmd.push_str(&format!(" ... (+{})", e.total_args - e.args.len()));
            }
            Json::obj(vec![
                ("id", Json::uint(e.id)),
                ("time_ms", Json::uint(e.unix_ms)),
                ("micros", Json::uint(e.micros)),
                ("command", Json::str(cmd)),
                ("name", Json::str(e.name)),
                ("client", Json::str(e.client)),
            ])
        })
        .collect();
    Response::json(200, &Json::obj(vec![("entries", Json::Arr(entries)), ("threshold_ms", Json::num(sh.cfg.slowlog_threshold_ms as f64)), ("max_len", Json::uint(sh.cfg.slowlog_max_len as u64))]))
}

fn list_backups(sh: &Shared) -> Response {
    let mut items: Vec<(u64, Json)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&sh.cfg.backup_dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let meta = match e.metadata() {
                Ok(m) if m.is_dir() => m,
                _ => continue,
            };
            // 只列出完整的备份（有 CURRENT），跳过进行中的 .partial
            if name.ends_with(".partial") || !e.path().join("CURRENT").exists() {
                continue;
            }
            let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            let (mut bytes, mut files) = (0u64, 0u64);
            if let Ok(inner) = std::fs::read_dir(e.path()) {
                for f in inner.flatten() {
                    if let Ok(m) = f.metadata() {
                        if m.is_file() {
                            bytes += m.len();
                            files += 1;
                        }
                    }
                }
            }
            items.push((mtime, Json::obj(vec![("name", Json::str(name)), ("bytes", Json::uint(bytes)), ("files", Json::uint(files)), ("time_ms", Json::uint(mtime))])));
        }
    }
    items.sort_by_key(|i| std::cmp::Reverse(i.0));
    Response::json(200, &Json::obj(vec![("backups", Json::Arr(items.into_iter().take(500).map(|(_, j)| j).collect()))]))
}

fn create_backup(sh: &Shared, req: &Request) -> Result<Response, Response> {
    let name = if req.body.is_empty() {
        None
    } else {
        let body = json_body(req)?;
        match body.get("name") {
            None | Some(Json::Null) => None,
            Some(Json::Str(s)) if s.is_empty() => None,
            Some(Json::Str(s)) => Some(s.clone()),
            Some(_) => return Err(Response::error(400, "bad_request", req.lang, "api.bad_param", &[("name", &"name")])),
        }
    };
    let (name, info) = sh.backup(name.as_deref()).map_err(|e| from_error(&e, req.lang))?;
    Ok(Response::json(
        201,
        &Json::obj(vec![
            ("name", Json::str(name)),
            ("files", Json::uint(info.files)),
            ("bytes", Json::uint(info.bytes)),
            ("entries", Json::uint(info.entries)),
            ("duration_ms", Json::uint(info.duration_ms)),
        ]),
    ))
}

/// Prometheus 文本格式的指标。
fn prometheus(sh: &Shared) -> String {
    let st = sh.db.stats();
    let m = &sh.metrics;
    let load = |a: &std::sync::atomic::AtomicU64| a.load(Ordering::Relaxed);
    let mut o = String::new();
    let mut metric = |name: &str, kind: &str, help: &str, lines: Vec<(String, f64)>| {
        o.push_str(&format!("# HELP stratadb_{} {}\n# TYPE stratadb_{} {}\n", name, help, name, kind));
        for (labels, v) in lines {
            let val = if v.fract() == 0.0 && v.abs() < 1e15 { format!("{}", v as i64) } else { format!("{}", v) };
            o.push_str(&format!("stratadb_{}{} {}\n", name, labels, val));
        }
    };
    let one = |v: f64| vec![(String::new(), v)];
    metric("up", "gauge", "1 if the server is running.", one(1.0));
    metric("uptime_seconds", "gauge", "Seconds since the server started.", one(m.started.elapsed().as_secs() as f64));
    metric("commands_total", "counter", "Commands processed.", one(load(&m.commands) as f64));
    metric("command_errors_total", "counter", "Commands that returned an error reply.", one(load(&m.errors) as f64));
    metric("connections_total", "counter", "Connections accepted.", one(load(&m.connections_total) as f64));
    metric("connections_rejected_total", "counter", "Connections rejected because maxclients was reached.", one(load(&m.connections_rejected) as f64));
    metric("connected_clients", "gauge", "Currently connected clients.", one(sh.client_count() as f64));
    metric("auth_failures_total", "counter", "Failed authentication attempts.", one(load(&m.auth_failures) as f64));
    metric("protocol_errors_total", "counter", "Connections closed because of protocol errors.", one(load(&m.protocol_errors) as f64));
    metric("net_input_bytes_total", "counter", "Bytes received from clients.", one(load(&m.net_in) as f64));
    metric("net_output_bytes_total", "counter", "Bytes sent to clients.", one(load(&m.net_out) as f64));
    metric("keyspace_hits_total", "counter", "GET lookups that found a key.", one(load(&m.keyspace_hits) as f64));
    metric("keyspace_misses_total", "counter", "GET lookups that found nothing.", one(load(&m.keyspace_misses) as f64));
    let lat = m.latency_total.snapshot();
    metric(
        "command_duration_microseconds",
        "summary",
        "Command latency since start.",
        vec![
            ("{quantile=\"0.5\"}".into(), lat.percentile(50.0) as f64),
            ("{quantile=\"0.95\"}".into(), lat.percentile(95.0) as f64),
            ("{quantile=\"0.99\"}".into(), lat.percentile(99.0) as f64),
            ("{quantile=\"0.999\"}".into(), lat.percentile(99.9) as f64),
        ],
    );
    metric("command_duration_microseconds_sum", "counter", "Total time spent executing commands.", one(lat.sum as f64));
    metric("command_duration_microseconds_count", "counter", "Number of timed commands.", one(lat.count as f64));
    metric("memory_rss_bytes", "gauge", "Resident set size of the process.", one(crate::server::core::rss_bytes() as f64));
    metric("memtable_bytes", "gauge", "Approximate size of the active and immutable memtables.", one((st.memtable_bytes + st.imm_bytes) as f64));
    metric("block_cache_bytes", "gauge", "Bytes used by the block cache.", one(st.cache_used as f64));
    metric("block_cache_hits_total", "counter", "Block cache hits.", one(st.cache_hits as f64));
    metric("block_cache_misses_total", "counter", "Block cache misses.", one(st.cache_misses as f64));
    metric("disk_bytes", "gauge", "Bytes used by the data directory.", one(st.disk_bytes as f64));
    metric("wal_bytes", "gauge", "Size of the active write-ahead log.", one(st.wal_bytes as f64));
    metric("level_files", "gauge", "SSTable files per level.", st.levels.iter().map(|l| (format!("{{level=\"{}\"}}", l.level), l.files as f64)).collect());
    metric("level_bytes", "gauge", "SSTable bytes per level.", st.levels.iter().map(|l| (format!("{{level=\"{}\"}}", l.level), l.bytes as f64)).collect());
    metric("flushes_total", "counter", "Memtable flushes.", one(st.flushes as f64));
    metric("compactions_total", "counter", "Compactions completed.", one(st.compactions as f64));
    metric("compaction_bytes_read_total", "counter", "Bytes read by compactions.", one(st.compaction_bytes_in as f64));
    metric("compaction_bytes_written_total", "counter", "Bytes written by compactions.", one(st.compaction_bytes_out as f64));
    metric("compaction_running", "gauge", "1 while a compaction is running.", one(st.compaction_running as u8 as f64));
    metric("write_stalls_total", "counter", "Times writers had to wait for flush or compaction.", one(st.stalls as f64));
    metric("last_sequence", "gauge", "Latest sequence number.", one(st.last_seq as f64));
    metric("storage_healthy", "gauge", "1 if no background or fatal storage error is present.", one((storage_state(&st) == "ok") as u8 as f64));
    o
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_rendering() {
        let mut s = String::new();
        render_reply(
            &Reply::Array(vec![Reply::bulk("a\"b\n"), Reply::Int(5), Reply::Nil, Reply::Array(vec![Reply::Simple("OK".into()), Reply::Error("ERR x".into())]), Reply::Array(vec![])]),
            0,
            &mut s,
        );
        assert_eq!(s, "1) \"a\\\"b\\n\"\n2) (integer) 5\n3) (nil)\n4) 1) OK\n   2) (error) ERR x\n5) (empty array)");
        let mut s = String::new();
        render_reply(&Reply::Bulk(vec![0xff, 0x00, b'<']), 0, &mut s);
        assert_eq!(s, "\"\\xff\\x00<\"");
        // 巨大的应答被截断
        let mut s = String::new();
        render_reply(&Reply::Array((0..100_000).map(|_| Reply::bulk("xxxxxxxxxx")).collect()), 0, &mut s);
        assert!(s.len() < CONSOLE_LIMIT + 1024);
        assert!(s.ends_with("(truncated)"));
    }
}
