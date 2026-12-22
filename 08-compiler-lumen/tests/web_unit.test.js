// 前端静态资源的单元测试（纯 Node，无第三方依赖）：
// 界面文案三语键集合一致、占位符一致；高亮分词器不丢字符；示例清单完整。
"use strict";
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
let pass = 0, fail = 0;
function check(cond, name) {
  if (cond) { pass++; } else { fail++; console.log("FAIL: " + name); }
}

const i18n = require(path.join(root, "web", "i18n.js"));
const langs = Object.keys(i18n).sort();
check(JSON.stringify(langs) === JSON.stringify(["en", "ja", "zh"]), "exactly three UI languages");
const keys = Object.keys(i18n.en).sort();
const holders = (s) => (s.match(/\{[a-z]+\}/g) || []).sort().join(",");
for (const l of ["zh", "ja"]) {
  check(JSON.stringify(Object.keys(i18n[l]).sort()) === JSON.stringify(keys), "UI keys of " + l + " match en");
  for (const k of keys) {
    check(typeof i18n[l][k] === "string" && i18n[l][k].length > 0, l + "." + k + " is non-empty");
    check(holders(i18n[l][k] || "") === holders(i18n.en[k]), "placeholders of " + l + "." + k);
  }
}
// 页面和脚本里引用到的文案键都必须存在
const html = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");
const used = new Set();
for (const m of html.matchAll(/data-i18n="([a-zA-Z]+)"/g)) used.add(m[1]);
for (const m of app.matchAll(/(?:setStatus|\bt)\("([a-zA-Z]+)"/g)) used.add(m[1]);
for (const k of used) check(keys.includes(k), "UI key '" + k + "' is defined");
for (const k of keys) check(used.has(k), "UI key '" + k + "' is used");
// 严格 CSP 下不能有内联脚本、内联样式或 innerHTML
check(!/<script(?![^>]*\ssrc=)[^>]*>/.test(html), "no inline <script>");
check(!/\sstyle=/.test(html) && !/<style/.test(html), "no inline styles");
check(!/\son[a-z]+=/.test(html), "no inline event handlers");
check(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(app), "app.js never injects HTML");

const hl = require(path.join(root, "web", "highlight.js"));
function roundtrip(src) { return hl.tokenize(src).map((t) => t.text).join("") === src; }
const samples = [
  "", "let x = 1", "// c\nlet s = \"a ${b + \"n${c}\"} d\" /* x */", "\"unterminated", "\"${", "\"${a", "`raw ${x}\n`",
  "1.5e-3 0xFF 1..5 a.b(c)", "变量 = \"値\" + 'x'", "}{)(][ \\ @ # $", "\"a\\", "/* open", "fn f() { return \"${x}\" }",
];
for (const f of fs.readdirSync(path.join(root, "examples"))) {
  if (f.endsWith(".lm")) samples.push(fs.readFileSync(path.join(root, "examples", f), "utf8"));
}
for (const s of samples) check(roundtrip(s), "highlighter keeps every character: " + JSON.stringify(s.slice(0, 30)));
let seed = 12345;
function rnd(n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; }
const alphabet = "ab1 \n\"'`${}()/*\\.=+中";
for (let i = 0; i < 2000; i++) {
  let s = "";
  for (let k = rnd(40); k > 0; k--) s += alphabet[rnd(alphabet.length)];
  if (!roundtrip(s)) { check(false, "highlighter fuzz: " + JSON.stringify(s)); break; }
}
check(true, "highlighter fuzz (2000 random inputs)");
const toks = hl.tokenize("let x = fn(a) => \"s${a}\" // c");
check(toks[0].type === "kw" && toks.some((t) => t.type === "str") && toks[toks.length - 1].type === "com", "token classes");

const index = JSON.parse(fs.readFileSync(path.join(root, "examples", "index.json"), "utf8"));
check(index.length >= 10, "at least 10 playground examples");
for (const ex of index) {
  check(fs.existsSync(path.join(root, "examples", ex.file)), "example file exists: " + ex.file);
  check(ex.title && ex.title.zh && ex.title.ja && ex.title.en, "example has three titles: " + ex.file);
}

console.log("[web-unit] " + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
