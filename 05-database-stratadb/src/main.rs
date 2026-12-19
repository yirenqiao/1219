//! StrataDB 可执行文件入口。子命令见 `stratadb help`。

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let code = stratadb::cli::run(argv);
    std::process::exit(code);
}
