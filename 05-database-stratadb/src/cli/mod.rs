//! 命令行：`server`、`cli`、`bench`、`backup`、`restore`、`verify`、`compact`、`dump`、`load`、`stats`、`version`。

pub mod args;
pub mod bench;
pub mod client;
pub mod serve;
pub mod tools;

use crate::i18n::{self, Error};
use crate::tr;

/// 退出码：0 成功，1 运行失败，2 用法错误。
pub const EXIT_OK: i32 = 0;
pub const EXIT_FAIL: i32 = 1;
pub const EXIT_USAGE: i32 = 2;

pub fn print_error(e: &Error) {
    eprintln!("{}", tr!("cli.error", detail = e));
}

fn help() -> String {
    let mut s = String::new();
    for key in [
        "help.title",
        "help.usage",
        "help.commands",
        "help.server",
        "help.cli",
        "help.bench",
        "help.backup",
        "help.restore",
        "help.verify",
        "help.compact",
        "help.dump",
        "help.load",
        "help.stats",
        "help.version",
        "help.global",
        "help.lang",
        "help.env",
        "help.more",
    ] {
        s.push_str(&i18n::t(key, &[("version", &crate::VERSION)]));
        s.push('\n');
    }
    s
}

/// 入口。`argv` 不含程序名。
pub fn run(argv: Vec<String>) -> i32 {
    // --lang 可以出现在任何位置（`cli` 的命令参数里除外）
    let mut rest = Vec::new();
    let mut lang_flag: Option<String> = None;
    let mut i = 0;
    let mut passthrough = false;
    let mut sub_seen: Option<String> = None;
    while i < argv.len() {
        let a = &argv[i];
        if !passthrough {
            if a == "--lang" {
                match argv.get(i + 1) {
                    Some(v) => {
                        lang_flag = Some(v.clone());
                        i += 2;
                        continue;
                    }
                    None => {
                        i18n::set_lang(i18n::detect(None, &|k| std::env::var(k).ok()).unwrap_or(i18n::Lang::Zh));
                        eprintln!("{}", tr!("cli.option_needs_value", option = "--lang"));
                        return EXIT_USAGE;
                    }
                }
            }
            if let Some(v) = a.strip_prefix("--lang=") {
                lang_flag = Some(v.to_string());
                i += 1;
                continue;
            }
            if !a.starts_with('-') {
                match &sub_seen {
                    None => sub_seen = Some(a.clone()),
                    // `cli` 子命令遇到第一个位置参数后，其余都是要发给服务端的命令
                    Some(s) if s == "cli" => passthrough = true,
                    _ => {}
                }
            } else if sub_seen.as_deref() == Some("cli") && matches!(a.as_str(), "-h" | "-p" | "-a" | "--host" | "--port" | "--password") {
                // 带值的选项：把值一并跳过，免得被当成位置参数
                rest.push(a.clone());
                if let Some(v) = argv.get(i + 1) {
                    rest.push(v.clone());
                }
                i += 2;
                continue;
            }
        }
        rest.push(a.clone());
        i += 1;
    }
    match i18n::detect(lang_flag.as_deref(), &|k| std::env::var(k).ok()) {
        Ok(l) => i18n::set_lang(l),
        Err(bad) => {
            i18n::set_lang(i18n::Lang::Zh);
            eprintln!("{}", tr!("cli.bad_lang", value = bad));
            return EXIT_USAGE;
        }
    }
    let (sub, sub_args) = match rest.split_first() {
        Some((s, a)) => (s.as_str(), a.to_vec()),
        None => {
            print!("{}", help());
            return EXIT_USAGE;
        }
    };
    let result = match sub {
        "server" => serve::run(&sub_args),
        "cli" => tools::cli(&sub_args),
        "bench" => bench::run(&sub_args),
        "backup" => tools::backup(&sub_args),
        "restore" => tools::restore(&sub_args),
        "verify" => tools::verify(&sub_args),
        "compact" => tools::compact(&sub_args),
        "dump" => tools::dump(&sub_args),
        "load" => tools::load(&sub_args),
        "stats" => tools::stats(&sub_args),
        "version" | "--version" | "-V" => {
            println!("stratadb {}", crate::VERSION);
            Ok(EXIT_OK)
        }
        "help" | "--help" | "-h" => {
            print!("{}", help());
            Ok(EXIT_OK)
        }
        other => {
            eprintln!("{}", tr!("cli.unknown_command", command = other));
            eprintln!("{}", tr!("cli.see_help"));
            return EXIT_USAGE;
        }
    };
    match result {
        Ok(code) => code,
        Err(e) => {
            print_error(&e);
            // 用法错误（参数写错了）退出码 2；其余运行失败退出码 1
            const USAGE: [&str; 9] = [
                "cli.unknown_option",
                "cli.option_needs_value",
                "cli.switch_takes_no_value",
                "cli.bad_option_value",
                "cli.unexpected_argument",
                "cli.missing_argument",
                "cli.password_flag",
                "bench.too_few_requests",
                "bench.unknown_test",
            ];
            if USAGE.contains(&e.key) {
                eprintln!("{}", tr!("cli.see_help"));
                EXIT_USAGE
            } else {
                EXIT_FAIL
            }
        }
    }
}
