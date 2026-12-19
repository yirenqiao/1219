//! 网页界面的静态检查：文案三语齐全、占位符一致、界面用到的键都存在、没有危险的写法。

use std::collections::{BTreeSet, HashSet};
use stratadb::i18n::placeholders;
use stratadb::util::json::Json;

fn read(name: &str) -> String {
    std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("web").join(name)).unwrap()
}

fn table() -> std::collections::BTreeMap<String, Vec<String>> {
    let src = read("i18n.js");
    let start = src.find('{').unwrap();
    let end = src.rfind('}').unwrap();
    assert_eq!(src[..start].trim(), "window.STRATA_I18N =");
    assert_eq!(src[end + 1..].trim(), ";");
    match Json::parse(&src[start..=end]).expect("i18n.js 的主体必须是合法的 JSON") {
        Json::Obj(m) => m
            .into_iter()
            .map(|(k, v)| {
                let arr: Vec<String> = v.as_arr().unwrap_or_else(|| panic!("{k} 不是数组")).iter().map(|s| s.as_str().unwrap_or_else(|| panic!("{k} 里有非字符串")).to_string()).collect();
                (k, arr)
            })
            .collect(),
        _ => panic!("i18n.js 不是对象"),
    }
}

#[test]
fn ui_strings_have_three_complete_translations() {
    let t = table();
    assert!(t.len() > 120);
    let cjk = |s: &str| s.chars().any(|c| ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{4e00}'..='\u{9fff}').contains(&c));
    for (key, tr) in &t {
        assert_eq!(tr.len(), 3, "{key} 必须恰好有三种语言");
        for (i, s) in tr.iter().enumerate() {
            assert!(!s.trim().is_empty(), "{key} 的第 {i} 种语言为空");
        }
        assert_eq!(placeholders(&tr[0]), placeholders(&tr[1]), "{key}：中文与日文的占位符不一致");
        assert_eq!(placeholders(&tr[0]), placeholders(&tr[2]), "{key}：中文与英文的占位符不一致");
        assert!(cjk(&tr[0]), "{key}：中文文案里没有汉字");
        assert!(cjk(&tr[1]), "{key}：日文文案里没有假名或汉字");
        assert!(!cjk(&tr[2]), "{key}：英文文案里混进了中日文字符");
        assert_ne!(tr[0], tr[2], "{key}");
        assert_ne!(tr[1], tr[2], "{key}");
    }
}

/// 从源码里找出所有形如 'section.name' 的字符串字面量。
fn literals(src: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let b = src.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\'' || b[i] == b'"' {
            let q = b[i];
            let mut j = i + 1;
            while j < b.len() && b[j] != q && b[j] != b'\n' {
                j += 1;
            }
            if j < b.len() && b[j] == q {
                let lit = &src[i + 1..j];
                let ok = lit.contains('.') && !lit.starts_with('.') && !lit.ends_with('.') && lit.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_');
                if ok {
                    out.insert(lit.to_string());
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

#[test]
fn every_key_used_by_the_ui_exists_and_every_key_is_used() {
    let t = table();
    let known: HashSet<&str> = t.keys().map(|k| k.as_str()).collect();
    let js = read("app.js");
    let html = read("index.html");
    let mut used: BTreeSet<String> = BTreeSet::new();
    // HTML：data-i18n 属性
    for part in html.split("data-i18n=\"").skip(1) {
        used.insert(part[..part.find('"').unwrap()].to_string());
    }
    // JS：t('…') 调用和其他键形状的字面量；'status.' + 状态名 是动态拼出来的
    let prefixes: HashSet<&str> = t.keys().map(|k| k.split('.').next().unwrap()).collect();
    for lit in literals(&js) {
        let head = lit.split('.').next().unwrap();
        if prefixes.contains(head) && !lit.starts_with("stratadb.") {
            used.insert(lit);
        }
    }
    for s in ["status.ok", "status.degraded", "status.readonly"] {
        used.insert(s.to_string());
    }
    let missing: Vec<&String> = used.iter().filter(|k| !known.contains(k.as_str())).collect();
    assert!(missing.is_empty(), "界面用到但 i18n.js 里没有的键：{missing:?}");
    let unused: Vec<&&str> = known.iter().filter(|k| !used.contains(**k)).collect();
    assert!(unused.is_empty(), "i18n.js 里有但界面没用到的键：{unused:?}");
}

#[test]
fn no_dangerous_dom_apis_inline_code_or_external_resources() {
    let js = read("app.js");
    let code: String = js.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    for banned in ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "setAttribute('style'", "setAttribute(\"style\"", "javascript:", ".cookie"] {
        assert!(!code.contains(banned), "app.js 里出现了 {banned}");
    }
    let html = read("index.html");
    for banned in ["<script>", "<style", "style=\"", "onclick=", "onload=", "onerror=", "http://", "https://", "//cdn", "javascript:"] {
        assert!(!html.contains(banned), "index.html 里出现了 {banned}");
    }
    let css = read("app.css");
    for banned in ["@import", "url(", "http://", "https://", "expression("] {
        assert!(!css.contains(banned), "app.css 里出现了 {banned}");
    }
    // 页面上没有写死的可见文字：都来自 i18n（品牌名和 noscript 除外）
    let body = &html[html.find("<body>").unwrap()..];
    let mut text = String::new();
    let mut in_tag = false;
    for c in body.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => text.push(c),
            _ => {}
        }
    }
    let leftover: String = text.split_whitespace().filter(|w| *w != "StrataDB").collect::<Vec<_>>().join(" ");
    let noscript = "StrataDB admin needs JavaScript. / 管理界面需要启用 JavaScript。/ 管理画面には JavaScript が必要です。";
    let expected: String = noscript.split_whitespace().filter(|w| *w != "StrataDB").collect::<Vec<_>>().join(" ");
    assert_eq!(leftover, expected, "index.html 里有没走 i18n 的可见文字");
}
