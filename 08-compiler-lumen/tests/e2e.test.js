// Playground 的浏览器端到端测试（使用预装的 Playwright；未安装时干净地跳过）。
// 用法：node tests/e2e.test.js <lumen 可执行文件>
"use strict";
const path = require("path");
const { spawn } = require("child_process");

let chromium = null;
try { chromium = require("playwright").chromium; } catch (e) { chromium = null; }
if (!chromium) {
  console.log("[e2e] SKIPPED: playwright is not installed");
  process.exit(0);
}

const bin = path.resolve(process.argv[2] || "./lumen");
let pass = 0, fail = 0, step = 0;
function check(cond, name, detail) {
  step++;
  if (cond) { pass++; console.log("  ok " + step + " - " + name); }
  else { fail++; console.log("  FAIL " + step + " - " + name + (detail !== undefined ? " -- " + String(detail).slice(0, 400) : "")); }
}

function startServer(port) {
  return new Promise((resolve) => {
    const child = spawn(bin, ["--lang", "en", "serve", "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", settled = false;
    child.stdout.on("data", (c) => { out += c.toString(); if (!settled && out.includes("listening")) { settled = true; resolve(child); } });
    child.on("exit", () => { if (!settled) { settled = true; resolve(null); } });
  });
}

async function main() {
  let server = null, port = 0;
  for (let p = 3950; p <= 3999 && !server; p++) { server = await startServer(p); if (server) port = p; }
  if (!server) { console.log("FAIL: could not start server"); process.exit(1); }
  const base = "http://127.0.0.1:" + port + "/";
  let browser = null;
  try {
    browser = await chromium.launch();
  } catch (e) {
    console.log("[e2e] SKIPPED: chromium could not be launched: " + String(e.message).split("\n")[0]);
    server.kill("SIGTERM");
    process.exit(0);
  }
  const problems = [];
  async function newPage(locale) {
    const context = await browser.newContext({ locale });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
    const page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") problems.push("console " + m.type() + ": " + m.text()); });
    page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
    await page.addInitScript(() => {
      window.__csp = [];
      document.addEventListener("securitypolicyviolation", (e) => window.__csp.push(e.violatedDirective + " " + e.blockedURI));
    });
    return page;
  }
  async function ready(page) { await page.waitForSelector("body[data-ready='1']", { timeout: 15000 }); }
  async function setCode(page, code) {
    await page.fill("#code", code);
  }
  async function runAndWait(page, how) {
    if (how === "keyboard") { await page.focus("#code"); await page.keyboard.press("Control+Enter"); }
    else await page.click("#run");
    await page.waitForFunction(() => !document.getElementById("run").disabled && document.getElementById("status").textContent !== "" &&
      !/运行……|実行中|Running/.test(document.getElementById("status").textContent), null, { timeout: 20000 });
  }
  const text = (page, sel) => page.$eval(sel, (el) => el.textContent);

  try {
    // 1. 默认语言取自浏览器语言
    const page = await newPage("zh-CN");
    await page.goto(base);
    await ready(page);
    check(await text(page, "#run span") === "运行", "default UI language follows the browser (zh)");
    check((await page.title()) === "Lumen Playground", "page title");
    const initial = await page.inputValue("#code");
    check(initial.includes("你好") && initial.length > 100, "first example is loaded into the editor");
    check(await page.$$eval("#examples option", (o) => o.length) >= 10, "example picker lists at least 10 examples");
    check(await page.$$eval("#highlight span.tok-kw", (s) => s.length) > 3, "syntax highlighting produced keyword spans");
    const lines = initial.split("\n").length;
    check(await page.$$eval("#gutter div", (d) => d.length) === lines, "line numbers match the number of lines");
    check((await text(page, "#highlight")).trimEnd() === initial.trimEnd(), "highlight layer mirrors the code exactly");

    // 2. 运行示例
    await runAndWait(page, "click");
    let out = await text(page, "#output");
    check(out.includes("你好，世界！") && out.includes("42 是偶数"), "running the example shows its output", out);
    check(await page.$eval("#status", (el) => el.className.includes("ok")), "status shows success");

    // 3. 选择另一个示例并用 Ctrl+Enter 运行
    await page.selectOption("#examples", "02_closures.lm");
    await page.waitForFunction(() => document.getElementById("code").value.includes("make_counter"));
    await runAndWait(page, "keyboard");
    out = await text(page, "#output");
    check(out.startsWith("1 2 3\n110 120\n"), "Ctrl+Enter runs the selected example", out);

    // 4. 语法错误：本地化诊断 + 行标记
    await setCode(page, 'print("ok")\nlet x = )\n');
    await runAndWait(page, "click");
    let diag = await text(page, "#diagnostics");
    check(diag.includes("E0109") && diag.includes("此处需要表达式") && diag.includes("第 2 行"), "syntax error shows a localized diagnostic", diag);
    check(await page.$("#gutter div.err[data-error-line='2']") !== null, "the error line is marked in the gutter");
    check(await page.$$eval("#gutter div.err", (d) => d.length) === 1, "only the offending line is marked");
    await page.click("#diagnostics li");
    check(await page.evaluate(() => document.activeElement.id === "code" && document.getElementById("code").selectionStart === 20), "clicking a diagnostic jumps to the position");
    await page.keyboard.type(" ");
    check(await page.$$eval("#gutter div.err", (d) => d.length) === 0, "editing clears the error marker");

    // 5. 运行时错误：保留已有输出并标记行
    await setCode(page, 'print("before")\nlet v = [1, 2][5]\n');
    await runAndWait(page, "click");
    check((await text(page, "#output")) === "before\n", "output before a runtime error is kept");
    let err = await text(page, "#error");
    check(err.includes("E0307") && err.includes("越界") && err.includes("main.lm:2:"), "runtime error is localized and has a stack trace", err);
    check(await page.$("#gutter div.err[data-error-line='2']") !== null, "runtime error line is marked");

    // 6. 死循环：得到限制错误，界面恢复可用
    await page.selectOption("#examples", "12_limits.lm");
    await page.waitForFunction(() => document.getElementById("code").value.includes("while true"));
    const t0 = Date.now();
    await runAndWait(page, "click");
    err = await text(page, "#error");
    check(/E040[15]/.test(err) && /超出(指令数|时间)限制/.test(err), "infinite loop ends with a localized limit error", err);
    check(Date.now() - t0 < 12000, "the limit error arrives promptly", Date.now() - t0);
    check((await text(page, "#output")).includes("开始一个停不下来的循环"), "output printed before the limit is shown");
    check(await page.$eval("#run", (b) => !b.disabled), "run button is enabled again");
    await setCode(page, "print(6 * 7)");
    await runAndWait(page, "click");
    check((await text(page, "#output")) === "42\n" && (await page.$eval("#error", (e) => e.hidden)), "the UI recovers and runs the next program");

    // 7. 切换到日语 / 英语
    await page.selectOption("#lang", "ja");
    check(await text(page, "#run span") === "実行" && await text(page, "#format") === "整形", "switching to Japanese updates the UI");
    check((await page.$eval("#examples option", (o) => o.textContent)).includes("入門"), "example titles are localized");
    check(await page.evaluate(() => document.documentElement.lang) === "ja", "html lang attribute follows");
    await setCode(page, "let x = )");
    await runAndWait(page, "click");
    diag = await text(page, "#diagnostics");
    check(diag.includes("式が必要です"), "diagnostics come back in Japanese", diag);
    await page.selectOption("#lang", "en");
    check(await text(page, "#run span") === "Run", "switching to English updates the UI");
    await runAndWait(page, "click");
    diag = await text(page, "#diagnostics");
    check(diag.includes("expected an expression") && diag.includes("line 1, column 9"), "diagnostics come back in English", diag);
    await page.reload();
    await ready(page);
    check(await text(page, "#run span") === "Run" && await page.inputValue("#lang") === "en", "the chosen language is remembered after reload");

    // 8. 格式化按钮
    await setCode(page, "let   x=[1,2 ,3]\nif x.len()>2{print( x )}");
    await page.click("#format");
    await page.waitForFunction(() => document.getElementById("code").value.includes("let x = [1, 2, 3]"), null, { timeout: 10000 });
    check(await page.inputValue("#code") === "let x = [1, 2, 3]\nif x.len() > 2 {\n    print(x)\n}\n", "format button rewrites the code");
    await setCode(page, "let x = (");
    await page.click("#format");
    await page.waitForFunction(() => document.getElementById("diagnostics").children.length > 0, null, { timeout: 10000 });
    check(await page.inputValue("#code") === "let x = (", "format leaves broken code untouched and reports the error");

    // 9. 字节码视图
    await setCode(page, "fn add(a, b) { return a + b }\nprint(add(1, 2))");
    await page.click("#disasm");
    await page.waitForFunction(() => document.getElementById("bytecode").textContent.includes("RETURN"), null, { timeout: 10000 });
    const listing = await text(page, "#bytecode");
    check(listing.includes("== add") && listing.includes("ADD") && !(await page.$eval("#panel-bytecode", (p) => p.hidden)), "bytecode view shows the listing");
    await page.click("#tab-output");
    check(await page.$eval("#panel-bytecode", (p) => p.hidden), "tabs switch back to output");

    // 10. 分享链接往返（含中日文与特殊字符）
    const shared = 'let 名前 = "世界 🌍 <b>&amp;</b>"\nprint("こんにちは、${名前}")\n';
    await setCode(page, shared);
    await page.click("#share");
    await page.waitForFunction(() => location.hash.indexOf("#code=") === 0);
    const url = await page.evaluate(() => location.href);
    const page2 = await newPage("ja-JP");
    await page2.goto(url);
    await ready(page2);
    check(await page2.inputValue("#code") === shared, "share URL restores the exact code in a fresh browser context");
    check(await text(page2, "#run span") === "実行", "second context defaults to Japanese from its browser language");
    await runAndWait(page2, "click");
    check((await text(page2, "#output")) === "こんにちは、世界 🌍 <b>&amp;</b>\n", "shared program runs and prints its text verbatim");
    await page2.goto(base + "#code=%%%not-base64");
    await ready(page2);
    check((await page2.inputValue("#code")).length > 0 && await page2.$eval("#status", (s) => s.className.includes("fail")), "a corrupt share link is ignored with a message");

    // 11. XSS：程序输出、错误消息和分享链接里的 HTML 都必须保持惰性
    const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script><svg onload="window.__xss=3">';
    await setCode(page, "print('" + payload + "')\nthrow '" + payload + "'");
    await runAndWait(page, "click");
    check((await text(page, "#output")).includes(payload) && (await text(page, "#error")).includes(payload), "payload is shown as text in output and error panels");
    check(await page.$$eval("#output *, #error *, #diagnostics img, #diagnostics script", (n) => n.length) === 0, "no elements were created from program output");
    await setCode(page, "let x = " + payload);
    await runAndWait(page, "click");
    check(await page.$$eval("#diagnostics li *", (n) => n.length) === 0, "diagnostics contain text only");
    check(await page.$$eval("#highlight img, #highlight script, #highlight svg, #gutter img", (n) => n.length) === 0, "editor layers contain no injected elements");
    await page.waitForTimeout(300);
    check(await page.evaluate(() => window.__xss === undefined), "XSS payload never executed");
    check(await page2.evaluate(() => window.__xss === undefined), "XSS payload never executed (second page)");

    // 12. 没有控制台错误，也没有 CSP 违规
    const csp1 = await page.evaluate(() => window.__csp), csp2 = await page2.evaluate(() => window.__csp);
    check(csp1.length === 0 && csp2.length === 0, "no CSP violations", JSON.stringify(csp1.concat(csp2)));
    check(problems.length === 0, "no console errors or warnings", problems.join(" | "));
  } catch (e) {
    check(false, "unexpected exception", e && e.stack);
  }
  await browser.close();
  const code = await new Promise((resolve) => { server.on("exit", (c) => resolve(c)); server.kill("SIGTERM"); setTimeout(() => server.kill("SIGKILL"), 5000); });
  check(code === 0, "server exits cleanly");
  console.log("[e2e] " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}
main();
