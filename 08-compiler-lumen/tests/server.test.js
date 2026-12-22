// Playground 服务器的接口测试与滥用测试（纯 Node，无第三方依赖）。
// 用法：node tests/server.test.js <lumen 可执行文件>
"use strict";
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const bin = path.resolve(process.argv[2] || "./lumen");
let port = 0;
let pass = 0, fail = 0;
function check(cond, name, detail) {
  if (cond) { pass++; } else { fail++; console.log("FAIL: " + name + (detail ? " -- " + String(detail).slice(0, 300) : "")); }
}

function request(method, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({}, headers || {});
    if (body !== undefined && body !== null) h["Content-Length"] = Buffer.byteLength(body);
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(40000, () => req.destroy(new Error("client timeout")));
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}
async function api(action, code, lang) {
  const r = await request("POST", "/api/" + action + "?lang=" + (lang || "en"), code, { "Content-Type": "text/plain" });
  let json = null;
  try { json = JSON.parse(r.body); } catch (e) { json = null; }
  return { status: r.status, json, raw: r.body };
}
// 发送原始字节并读取响应，用于构造畸形请求
function raw(data, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    const started = Date.now();
    sock.on("connect", () => { if (data) sock.write(data); if (opts.end) sock.end(); });
    sock.on("data", (c) => { buf += c.toString("latin1"); });
    const done = () => resolve({ text: buf, ms: Date.now() - started });
    sock.on("close", done);
    sock.on("error", done);
    sock.setTimeout(opts.timeout || 20000, () => { sock.destroy(); });
  });
}

function startServer(tryPort) {
  return new Promise((resolve) => {
    const child = spawn(bin, ["--lang", "en", "serve", "--port", String(tryPort)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    child.stdout.on("data", (c) => {
      out += c.toString();
      if (!settled && out.includes("listening")) { settled = true; resolve(child); }
    });
    child.stderr.on("data", (c) => { out += c.toString(); });
    child.on("exit", () => { if (!settled) { settled = true; resolve(null); } });
  });
}

async function main() {
  let server = null;
  for (let p = 3920; p <= 3989 && !server; p++) {
    server = await startServer(p);
    if (server) port = p;
  }
  if (!server) { console.log("FAIL: could not start server on ports 3920-3989"); process.exit(1); }
  let exited = false;
  server.on("exit", () => { exited = true; });
  try {
    // ---- 静态资源与安全响应头 ----
    let r = await request("GET", "/");
    check(r.status === 200 && r.body.includes("<title>Lumen Playground</title>"), "GET / serves the page");
    const csp = r.headers["content-security-policy"] || "";
    check(csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && !csp.includes("unsafe"), "strict CSP header", csp);
    check(r.headers["x-content-type-options"] === "nosniff" && r.headers["x-frame-options"] === "DENY", "hardening headers");
    for (const p of ["/app.js", "/style.css", "/i18n.js", "/highlight.js", "/examples/index.json", "/examples/01_hello.lm"]) {
      r = await request("GET", p);
      check(r.status === 200 && r.body.length > 50, "GET " + p);
    }
    r = await request("GET", "/examples/index.json");
    check(JSON.parse(r.body).length >= 10, "example index lists at least 10 examples");
    r = await request("HEAD", "/");
    check(r.status === 200 && r.body === "" && Number(r.headers["content-length"]) > 100, "HEAD has no body");
    for (const p of ["/nope", "/../src/main.c", "/..%2f..%2fetc/passwd", "/examples/../../Makefile", "/api/run"]) {
      r = await request("GET", p);
      check(r.status === 404, "GET " + p + " is 404", r.status);
    }

    // ---- 运行、诊断与三种语言 ----
    let a = await api("run", 'print("hi", 1 + 2)\nprint("世界")');
    check(a.status === 200 && a.json && a.json.ok === true && a.json.output === "hi 3\n世界\n", "run prints output", a.raw);
    check(a.json && a.json.stats && a.json.stats.instructions >= 0, "run returns stats");
    a = await api("run", "print(1)\nlet x = )", "zh");
    check(a.json && a.json.ok === false && a.json.diagnostics.length >= 1 && a.json.diagnostics[0].code === "E0109" &&
          a.json.diagnostics[0].line === 2 && a.json.diagnostics[0].message.includes("此处需要表达式"), "syntax error localized (zh)", a.raw);
    a = await api("run", "print(1)\nlet x = )", "ja");
    check(a.json && a.json.diagnostics[0].message.includes("式が必要です"), "syntax error localized (ja)", a.raw);
    a = await api("run", "print(1)\nlet x = )", "en");
    check(a.json && a.json.diagnostics[0].message.includes("expected an expression"), "syntax error localized (en)", a.raw);
    a = await api("run", 'print("before")\nlet v = [1][3]', "ja");
    check(a.json && a.json.ok === false && a.json.output === "before\n" && a.json.error.code === "E0307" && a.json.error.line === 2 &&
          a.json.error.message.includes("範囲外"), "runtime error keeps output, has code/line, localized", a.raw);
    a = await api("run", "throw {a: 1}");
    check(a.json && a.json.error && a.json.error.code === "E0315", "uncaught non-error value", a.raw);
    a = await api("run", "", "en");
    check(a.json && a.json.ok === true && a.json.output === "", "empty program");
    a = await api("run", 'print("<img src=x onerror=alert(1)><script>alert(2)</script>")');
    check(a.json && a.json.output.includes("<script>alert(2)</script>") && !a.raw.includes("<script>alert(2)</script>\n\"") , "HTML in output is returned as JSON text");

    // ---- 其他接口 ----
    a = await api("format", "let   x=1\nif x>0{print( x )}");
    check(a.json && a.json.ok && a.json.code === "let x = 1\nif x > 0 {\n    print(x)\n}\n", "format", a.raw);
    a = await api("format", "let x = (", "zh");
    check(a.json && a.json.ok === false && a.json.code === null && a.json.diagnostics.length >= 1, "format reports syntax errors", a.raw);
    a = await api("disasm", "fn f(a) { return a + 1 }\nprint(f(2))");
    check(a.json && a.json.ok && a.json.listing.includes("== f") && a.json.listing.includes("RETURN"), "disasm", a.raw);
    a = await api("check", "print(undefined_name)");
    check(a.json && a.json.ok === false && a.json.diagnostics[0].code === "E0201", "check", a.raw);
    a = await api("check", 'print("SIDE EFFECT")');
    check(a.json && a.json.ok === true && !a.raw.includes("SIDE EFFECT\\n"), "check does not run code");

    // ---- 沙箱：恶意程序 ----
    let t0 = Date.now();
    a = await api("run", "while true { }", "zh");
    check(a.json && a.json.ok === false && a.json.error && a.json.error.limit === true && /E040[15]/.test(a.json.error.code) &&
          Date.now() - t0 < 9000, "infinite loop is stopped with a limit error", a.raw);
    check(a.json && /超出(指令数|时间)限制/.test(a.json.error.message), "limit error localized", a.raw);
    a = await api("run", "let xs = []\nwhile true { xs.push(\"x\" * 1000 + str(xs.len())) }");
    check(a.json && a.json.error && a.json.error.code === "E0403", "memory bomb hits heap limit", a.raw.slice(0, 300));
    a = await api("run", 'let s = "ab"\nwhile true { s = s + s }');
    check(a.json && a.json.error && a.json.error.code === "E0403", "string doubling hits heap limit", a.raw.slice(0, 300));
    a = await api("run", 'while true { print("flood flood flood flood flood flood flood flood") }');
    check(a.json && a.json.error && a.json.error.code === "E0404" && a.json.output.length <= 256 * 1024 && a.json.output.length > 200000,
          "output flood is cut at the limit", a.raw.slice(0, 200));
    a = await api("run", "fn f(n) { return f(n + 1) }\nf(0)");
    check(a.json && a.json.error && a.json.error.code === "E0402", "deep recursion", a.raw.slice(0, 300));
    a = await api("run", "while true { try { while true { } } catch e { } }");
    check(a.json && a.json.error && a.json.error.limit === true, "limit errors cannot be caught", a.raw.slice(0, 300));
    const denied = ['fs.read("/etc/passwd")', 'fs.write("/tmp/lumen_pwned", "x")', 'fs.list_dir("/")', 'fs.remove("/tmp/x")',
      'os.env("PATH")', "os.exit(1)", "os.args()", "os.cwd()", 'import "/etc/passwd"', "time.sleep(60)", 'fs.mkdir("/tmp/lumen_pwned_dir")',
      'fs.exists("/")', 'fs.append("/tmp/lumen_pwned", "x")', 'fs.is_dir("/")'];
    for (const code of denied) {
      a = await api("run", code);
      check(a.json && a.json.error && a.json.error.code === "E0420", "sandbox denies: " + code, a.raw.slice(0, 200));
    }
    a = await api("run", 'print(input(), type(fs), type(os))');
    check(a.json && a.json.ok && a.json.output === "nil module module\n", "input() returns nil in the sandbox", a.raw);
    // 语言里根本没有创建进程的接口
    for (const name of ["system", "exec", "spawn", "fork", "popen", "run", "shell"]) {
      a = await api("run", "print(os." + name + ")");
      check(a.json && a.json.error && a.json.error.code === "E0504", "os." + name + " does not exist", a.raw.slice(0, 200));
    }
    a = await api("run", 'print(re.test("^(a+)+$", "a" * 5000 + "!"))');
    check(a.json && a.json.ok && a.json.output === "false\n", "regex bomb finishes", a.raw.slice(0, 200));
    t0 = Date.now();
    a = await api("run", 'let h = "a" * 3000000\nprint(h.replace("a" * 1500000 + "b", "x").len())');
    check(a.json && a.json.error && a.json.error.limit === true && Date.now() - t0 < 9000, "a native call that never returns to the VM is killed by the parent", a.raw.slice(0, 200));
    a = await api("run", "(".repeat(100000));
    check(a.json && a.json.ok === false && a.json.diagnostics.length >= 1, "100k parens give diagnostics", a.raw.slice(0, 200));
    a = await api("format", "[".repeat(100000));
    check(a.json && a.json.ok === false, "100k brackets in format", a.raw.slice(0, 200));
    a = await api("run", Buffer.from([0x6c, 0x65, 0x74, 0x20, 0xff, 0xfe, 0x3d, 0x31]));
    check(a.json && a.json.diagnostics.length === 1 && a.json.diagnostics[0].code === "E0102", "invalid UTF-8 body", a.raw.slice(0, 200));
    a = await api("run", 'print("still alive")');
    check(a.json && a.json.output === "still alive\n", "server still works after abuse");

    // ---- 畸形 / 超大请求 ----
    let x = await raw("GARBAGE\r\n\r\n");
    check(/^HTTP\/1\.1 400/.test(x.text), "garbage request line -> 400", x.text.slice(0, 60));
    x = await raw("PUT /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
    check(/^HTTP\/1\.1 405/.test(x.text), "PUT -> 405", x.text.slice(0, 60));
    x = await raw("POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: 99999999\r\n\r\n");
    check(/^HTTP\/1\.1 413/.test(x.text), "huge Content-Length -> 413", x.text.slice(0, 60));
    x = await raw("POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: 99999999999999999999\r\n\r\n");
    check(/^HTTP\/1\.1 413/.test(x.text), "overflowing Content-Length -> 413", x.text.slice(0, 60));
    x = await raw("POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: -5\r\n\r\n");
    check(/^HTTP\/1\.1 400/.test(x.text), "negative Content-Length -> 400", x.text.slice(0, 60));
    x = await raw("POST /api/run HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
    check(/^HTTP\/1\.1 400/.test(x.text), "chunked body -> 400", x.text.slice(0, 60));
    x = await raw("GET / HTTP/1.1\r\nX-Big: " + "a".repeat(20000) + "\r\n\r\n");
    check(/^HTTP\/1\.1 431/.test(x.text), "oversized headers -> 431", x.text.slice(0, 60));
    x = await raw("GET /" + "a".repeat(5000) + " HTTP/1.1\r\n\r\n");
    check(/^HTTP\/1\.1 (400|404)/.test(x.text), "very long path", x.text.slice(0, 60));
    r = await request("POST", "/api/run", "x".repeat(300 * 1024), { "Content-Type": "text/plain" }).catch((e) => ({ status: 413, err: e }));
    check(r.status === 413, "300 KiB body -> 413", r.status);
    r = await request("POST", "/api/run", 'print("a".len())\n// ' + "x".repeat(200 * 1024));
    check(r.status === 200 && JSON.parse(r.body).output === "1\n", "200 KiB body is accepted");
    r = await request("POST", "/api/run", "print(1)", { Origin: "http://evil.example" });
    check(r.status === 403, "cross-origin POST -> 403", r.status);
    r = await request("POST", "/api/run", "print(1)", { Origin: "http://127.0.0.1:" + port });
    check(r.status === 200, "same-origin POST allowed", r.status);
    r = await request("POST", "/api/nothing", "x");
    check(r.status === 404, "unknown API -> 404");
    x = await raw("", { end: true });
    check(x.text === "", "connect-and-close does not break anything");
    x = await raw("\0\0\0\0\r\n\r\n");
    check(/^HTTP\/1\.1 400/.test(x.text), "NUL bytes -> 400", x.text.slice(0, 40));

    // ---- 慢客户端：只发一半请求头，不应拖住其他请求，最终收到 408 ----
    const slow = raw("POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Le", { timeout: 20000 });
    const slowBody = raw("POST /api/run HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nprint(", { timeout: 20000 });
    t0 = Date.now();
    a = await api("run", "print(6 * 7)");
    check(a.json && a.json.output === "42\n" && Date.now() - t0 < 3000, "other clients are served while a slow client stalls");
    const s1 = await slow, s2 = await slowBody;
    check(/^HTTP\/1\.1 408/.test(s1.text) && s1.ms >= 8000 && s1.ms < 15000, "slow header client gets 408 after the timeout", s1.ms + "ms " + s1.text.slice(0, 40));
    check(/^HTTP\/1\.1 408/.test(s2.text), "slow body client gets 408", s2.text.slice(0, 40));

    // ---- 并发：200 个同时运行的请求 ----
    t0 = Date.now();
    const jobs = [];
    for (let i = 0; i < 200; i++) {
      const code = i % 20 === 7 ? "while true { }" : "let n = " + i + "\nprint(n * 2, [n].map(fn(x) => x + 1))";
      jobs.push(api("run", code).then((res) => ({ i, res }), (err) => ({ i, err })));
    }
    const results = await Promise.all(jobs);
    let good = 0, limited = 0;
    for (const { i, res, err } of results) {
      if (err || !res.json) continue;
      if (i % 20 === 7) { if (res.json.error && res.json.error.limit) limited++; }
      else if (res.json.ok && res.json.output === i * 2 + " [" + (i + 1) + "]\n") good++;
    }
    check(good === 190 && limited === 10, "200 concurrent runs (10 of them infinite loops) all answered correctly", good + " ok, " + limited + " limited, " + (Date.now() - t0) + "ms");
    // 同时开 300 个空闲连接也不影响服务
    const idle = [];
    for (let i = 0; i < 300; i++) { const s = net.connect(port, "127.0.0.1"); s.on("error", () => {}); idle.push(s); }
    await new Promise((res) => setTimeout(res, 300));
    a = await api("run", "print(1)");
    check(a.json && a.json.output === "1\n", "served while 300 idle connections are open");
    idle.forEach((s) => s.destroy());
    await new Promise((res) => setTimeout(res, 200));
    a = await api("run", "print(2)");
    check(a.json && a.json.output === "2\n", "served after idle connections closed");
    check(!require("fs").existsSync("/tmp/lumen_pwned") && !require("fs").existsSync("/tmp/lumen_pwned_dir"), "sandboxed programs created no files");
    check(!exited, "server process survived the whole test");
  } catch (e) {
    check(false, "unexpected exception", e && e.stack);
  }
  // ---- 干净退出 ----
  const code = await new Promise((resolve) => {
    if (exited) return resolve(-1);
    server.on("exit", (c) => resolve(c));
    server.kill("SIGTERM");
    setTimeout(() => { server.kill("SIGKILL"); }, 5000);
  });
  check(code === 0, "server exits cleanly on SIGTERM", code);
  console.log("[server] " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}
main();
