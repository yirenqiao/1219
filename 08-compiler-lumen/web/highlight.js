// Lumen 语法高亮用的分词器（纯手写，不依赖任何库）
// tokenize(src) 返回 [{type, text}]，所有 text 拼起来恰好等于 src
var LumenHighlight = (function () {
  var KEYWORDS = {};
  "let const fn return if else while for in break continue match class this super try catch finally throw import as yield is".split(" ").forEach(function (k) { KEYWORDS[k] = true; });
  var CONSTS = { "true": true, "false": true, "nil": true };
  var BUILTINS = {};
  "print write len type str repr int float bool range assert assert_eq assert_throws chr ord input min max abs sorted Error math json time re fs os".split(" ").forEach(function (k) { BUILTINS[k] = true; });

  function isIdentStart(c) { return c === "_" || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c > "\x7f"; }
  function isDigit(c) { return c >= "0" && c <= "9"; }
  function isIdentChar(c) { return isIdentStart(c) || isDigit(c); }

  function tokenize(src) {
    var out = [];
    var i = 0, n = src.length;
    function push(type, text) { if (text) out.push({ type: type, text: text }); }

    // 扫描字符串；遇到 ${ 时递归分词直到配对的 }
    function scanString(quote) {
      var start = i;
      i++;
      while (i < n) {
        var c = src[i];
        if (c === "\\") { i += 2; continue; }
        if (c === quote) { i++; break; }
        if (c === "\n" && quote !== "`") break;
        if (c === "$" && src[i + 1] === "{" && quote !== "`") {
          push("str", src.slice(start, i));
          push("op", "${");
          i += 2;
          scanCode(true);
          if (src[i] === "}") { push("op", "}"); i++; }
          start = i;
          continue;
        }
        i++;
      }
      if (i > n) i = n;
      push("str", src.slice(start, i));
    }

    function scanCode(inInterp) {
      var depth = 0;
      while (i < n) {
        var c = src[i];
        if (inInterp) {
          if (c === "{") depth++;
          if (c === "}") { if (depth === 0) return; depth--; }
          if (c === "\n") return;
        }
        if (c === "/" && src[i + 1] === "/") {
          var e = src.indexOf("\n", i);
          if (e < 0) e = n;
          push("com", src.slice(i, e));
          i = e;
        } else if (c === "/" && src[i + 1] === "*") {
          var e2 = src.indexOf("*/", i + 2);
          e2 = e2 < 0 ? n : e2 + 2;
          push("com", src.slice(i, e2));
          i = e2;
        } else if (c === '"' || c === "'" || c === "`") {
          scanString(c);
        } else if (isDigit(c)) {
          var s = i;
          i++;
          while (i < n && (isIdentChar(src[i]) || (src[i] === "." && isDigit(src[i + 1] || "")) ||
                 ((src[i] === "+" || src[i] === "-") && (src[i - 1] === "e" || src[i - 1] === "E") && !/^0[xX]/.test(src.slice(s, s + 2))))) i++;
          push("num", src.slice(s, i));
        } else if (isIdentStart(c)) {
          var s2 = i;
          while (i < n && isIdentChar(src[i])) i++;
          var word = src.slice(s2, i);
          var type = "id";
          if (KEYWORDS[word]) type = "kw";
          else if (CONSTS[word]) type = "const";
          else if (BUILTINS[word] && src[s2 - 1] !== ".") type = "builtin";
          else if (src[i] === "(") type = "fn";
          push(type, word);
        } else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
          var s3 = i;
          while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r")) {
            if (inInterp && src[i] === "\n") break;
            i++;
          }
          if (i === s3) return;
          push("ws", src.slice(s3, i));
        } else if ("+-*/%=<>!&|^~?.:,;".indexOf(c) >= 0) {
          push("op", c);
          i++;
        } else {
          push("punct", c);
          i++;
        }
      }
    }

    while (i < n) {
      var before = i;
      scanCode(false);
      if (i === before) { push("punct", src[i]); i++; }
    }
    return out;
  }

  return { tokenize: tokenize };
})();
if (typeof module !== "undefined") { module.exports = LumenHighlight; }
