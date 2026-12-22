// Lumen Playground 前端逻辑。所有程序输出都通过 textContent 写入页面，绝不把字符串当作 HTML 插入。
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var codeEl = $("code"), hlEl = $("highlight"), gutterEl = $("gutter");
  var outputEl = $("output"), errorEl = $("error"), diagEl = $("diagnostics");
  var bytecodeEl = $("bytecode"), statusEl = $("status");
  var langEl = $("lang"), examplesEl = $("examples");
  var buttons = [$("run"), $("format"), $("disasm"), $("share")];

  var MAX_SHARE = 60000;
  var lang = "en";
  var examples = [];
  var errorLines = {};
  var busy = false;
  var lastStatus = null;

  // ---------- 语言 ----------

  function detectLang() {
    var saved = null;
    try { saved = window.localStorage.getItem("lumen.lang"); } catch (e) { saved = null; }
    if (saved && LUMEN_I18N[saved]) return saved;
    var nav = (navigator.language || "en").toLowerCase();
    if (nav.indexOf("zh") === 0) return "zh";
    if (nav.indexOf("ja") === 0) return "ja";
    return "en";
  }

  function t(key, vars) {
    var s = (LUMEN_I18N[lang] && LUMEN_I18N[lang][key]) || LUMEN_I18N.en[key] || key;
    if (vars) {
      Object.keys(vars).forEach(function (k) { s = s.split("{" + k + "}").join(String(vars[k])); });
    }
    return s;
  }

  function setStatus(key, vars, cls) {
    lastStatus = key ? { key: key, vars: vars, cls: cls } : null;
    statusEl.textContent = key ? t(key, vars) : "";
    statusEl.className = "status" + (cls ? " " + cls : "");
  }

  function applyLang() {
    document.documentElement.lang = lang;
    var nodes = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute("data-i18n"));
    langEl.value = lang;
    renderExamples();
    if (lastStatus) setStatus(lastStatus.key, lastStatus.vars, lastStatus.cls);
  }

  // ---------- 编辑器 ----------

  function renderHighlight() {
    var src = codeEl.value;
    var tokens = LumenHighlight.tokenize(src);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      if (tok.type === "ws" || tok.type === "id" || tok.type === "punct") {
        frag.appendChild(document.createTextNode(tok.text));
      } else {
        var span = document.createElement("span");
        span.className = "tok-" + tok.type;
        span.textContent = tok.text;
        frag.appendChild(span);
      }
    }
    // 末尾补一个换行，保证最后一行空行也有高度
    frag.appendChild(document.createTextNode("\n"));
    hlEl.textContent = "";
    hlEl.appendChild(frag);
    renderGutter();
    syncScroll();
  }

  function renderGutter() {
    var lines = codeEl.value.split("\n").length;
    var frag = document.createDocumentFragment();
    for (var i = 1; i <= lines; i++) {
      var d = document.createElement("div");
      d.textContent = String(i);
      if (errorLines[i]) {
        d.className = "err";
        d.title = errorLines[i];
        d.setAttribute("data-error-line", String(i));
      }
      frag.appendChild(d);
    }
    gutterEl.textContent = "";
    gutterEl.appendChild(frag);
  }

  function syncScroll() {
    hlEl.scrollTop = codeEl.scrollTop;
    hlEl.scrollLeft = codeEl.scrollLeft;
    gutterEl.scrollTop = codeEl.scrollTop;
  }

  function setCode(text) {
    codeEl.value = text;
    clearMarks();
    renderHighlight();
  }

  function clearMarks() {
    errorLines = {};
  }

  function jumpTo(line, col) {
    var lines = codeEl.value.split("\n");
    var pos = 0;
    for (var i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    // 列号按码点计，而 JS 字符串按 UTF-16 计：逐码点前进
    var target = lines[line - 1] || "";
    var cp = 1, off = 0;
    while (cp < col && off < target.length) {
      var code = target.charCodeAt(off);
      off += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
      cp++;
    }
    codeEl.focus();
    codeEl.setSelectionRange(pos + off, pos + off);
  }

  codeEl.addEventListener("input", function () {
    if (Object.keys(errorLines).length) clearMarks();
    renderHighlight();
  });
  codeEl.addEventListener("scroll", syncScroll);
  codeEl.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      run();
      return;
    }
    if (ev.key === "Tab" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      ev.preventDefault();
      var s = codeEl.selectionStart, e = codeEl.selectionEnd;
      codeEl.value = codeEl.value.slice(0, s) + "    " + codeEl.value.slice(e);
      codeEl.setSelectionRange(s + 4, s + 4);
      renderHighlight();
    }
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey) && ev.target !== codeEl) {
      ev.preventDefault();
      run();
    }
  });

  // ---------- 与服务器交互 ----------

  function setBusy(flag) {
    busy = flag;
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = flag;
  }

  function api(path, code) {
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
    return fetch(path + "?lang=" + encodeURIComponent(lang), {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: code,
      signal: controller ? controller.signal : undefined
    }).then(function (resp) {
      return resp.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { data = null; }
        if (!data) throw new Error("bad response " + resp.status);
        return data;
      });
    }).finally(function () { if (timer) clearTimeout(timer); });
  }

  function showDiagnostics(list) {
    diagEl.textContent = "";
    clearMarks();
    (list || []).forEach(function (d) {
      var li = document.createElement("li");
      li.textContent = t("diagLine", { line: d.line, col: d.column }) + "  [" + d.code + "] " + d.message;
      li.setAttribute("data-line", String(d.line));
      li.addEventListener("click", function () { jumpTo(d.line, d.column); });
      diagEl.appendChild(li);
      if (!errorLines[d.line]) errorLines[d.line] = "[" + d.code + "] " + d.message;
    });
  }

  function showTab(name) {
    $("panel-output").hidden = name !== "output";
    $("panel-bytecode").hidden = name !== "bytecode";
    $("tab-output").className = "tab" + (name === "output" ? " active" : "");
    $("tab-bytecode").className = "tab" + (name === "bytecode" ? " active" : "");
  }

  function resetOutput() {
    outputEl.textContent = "";
    errorEl.textContent = "";
    errorEl.hidden = true;
    diagEl.textContent = "";
    clearMarks();
  }

  function handleFailure(err) {
    setStatus("networkError", null, "fail");
    if (window.console && err && err.name !== "AbortError" && err.name !== "TypeError") {
      errorEl.hidden = false;
      errorEl.textContent = String(err.message || err);
    }
  }

  function run() {
    if (busy) return;
    setBusy(true);
    showTab("output");
    resetOutput();
    renderGutter();
    setStatus("running");
    api("/api/run", codeEl.value).then(function (data) {
      outputEl.textContent = data.output || "";
      showDiagnostics(data.diagnostics);
      if (data.error) {
        errorEl.hidden = false;
        errorEl.textContent = data.error.message;
        if (data.error.line > 0 && !errorLines[data.error.line]) {
          errorLines[data.error.line] = data.error.message.split("\n")[0];
        }
      }
      renderGutter();
      if (data.diagnostics && data.diagnostics.length) {
        setStatus("compileErrors", { n: data.diagnostics.length }, "fail");
      } else if (data.error) {
        setStatus("failed", null, "fail");
      } else {
        if (!data.output) outputEl.textContent = t("noOutput");
        var st = data.stats || {};
        setStatus("done", { ms: st.ms !== undefined ? st.ms : "?", n: st.instructions !== undefined ? st.instructions : "?" }, "ok");
      }
    }).catch(handleFailure).finally(function () { setBusy(false); });
  }

  function format() {
    if (busy) return;
    setBusy(true);
    setStatus("working");
    var before = codeEl.value;
    api("/api/format", before).then(function (data) {
      if (data.ok && typeof data.code === "string") {
        resetOutput();
        if (data.code !== before) {
          setCode(data.code);
          setStatus("formatted", null, "ok");
        } else {
          renderGutter();
          setStatus("formatUnchanged", null, "ok");
        }
      } else {
        showTab("output");
        resetOutput();
        showDiagnostics(data.diagnostics);
        renderGutter();
        setStatus("compileErrors", { n: (data.diagnostics || []).length }, "fail");
      }
    }).catch(handleFailure).finally(function () { setBusy(false); });
  }

  function disasm() {
    if (busy) return;
    setBusy(true);
    setStatus("working");
    api("/api/disasm", codeEl.value).then(function (data) {
      if (data.ok) {
        bytecodeEl.textContent = data.listing || "";
        resetOutput();
        renderGutter();
        showTab("bytecode");
        setStatus("disasmDone", null, "ok");
      } else {
        showTab("output");
        resetOutput();
        showDiagnostics(data.diagnostics);
        renderGutter();
        setStatus("compileErrors", { n: (data.diagnostics || []).length }, "fail");
      }
    }).catch(handleFailure).finally(function () { setBusy(false); });
  }

  // ---------- 分享链接：代码以 base64url(UTF-8) 放在 # 后面 ----------

  function encodeShare(text) {
    var bytes = new TextEncoder().encode(text);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decodeShare(s) {
    var b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  function share() {
    var enc = encodeShare(codeEl.value);
    if (enc.length > MAX_SHARE) {
      setStatus("tooLong", null, "fail");
      return;
    }
    var url = location.origin + location.pathname + "#code=" + enc;
    history.replaceState(null, "", "#code=" + enc);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        setStatus("shared", null, "ok");
      }, function () {
        setStatus("sharedNoClipboard", null, "ok");
      });
    } else {
      setStatus("sharedNoClipboard", null, "ok");
    }
  }

  function loadFromHash() {
    var h = location.hash || "";
    if (h.indexOf("#code=") !== 0) return false;
    try {
      setCode(decodeShare(h.slice(6)));
      setStatus("loadedShared", null, "ok");
      return true;
    } catch (e) {
      setStatus("badShare", null, "fail");
      return false;
    }
  }

  // ---------- 示例 ----------

  function renderExamples() {
    var current = examplesEl.value;
    examplesEl.textContent = "";
    examples.forEach(function (ex) {
      var opt = document.createElement("option");
      opt.value = ex.file;
      opt.textContent = (ex.title && (ex.title[lang] || ex.title.en)) || ex.file;
      examplesEl.appendChild(opt);
    });
    if (current) examplesEl.value = current;
  }

  function loadExample(file) {
    return fetch("/examples/" + encodeURIComponent(file)).then(function (r) {
      if (!r.ok) throw new Error("example " + r.status);
      return r.text();
    }).then(function (text) {
      setCode(text);
      resetOutput();
      renderGutter();
      setStatus(null);
      if (location.hash) history.replaceState(null, "", location.pathname);
    }).catch(handleFailure);
  }

  // ---------- 启动 ----------

  $("run").addEventListener("click", run);
  $("format").addEventListener("click", format);
  $("disasm").addEventListener("click", disasm);
  $("share").addEventListener("click", share);
  $("tab-output").addEventListener("click", function () { showTab("output"); });
  $("tab-bytecode").addEventListener("click", function () { showTab("bytecode"); });
  examplesEl.addEventListener("change", function () { loadExample(examplesEl.value); });
  langEl.addEventListener("change", function () {
    lang = langEl.value;
    try { window.localStorage.setItem("lumen.lang", lang); } catch (e) { /* 隐私模式下忽略 */ }
    applyLang();
  });
  window.addEventListener("hashchange", loadFromHash);

  lang = detectLang();
  applyLang();
  renderHighlight();
  fetch("/examples/index.json").then(function (r) { return r.json(); }).then(function (list) {
    examples = list;
    renderExamples();
    if (!loadFromHash() && examples.length) return loadExample(examples[0].file);
    return null;
  }).catch(handleFailure).finally(function () {
    document.body.setAttribute("data-ready", "1");
  });
})();
