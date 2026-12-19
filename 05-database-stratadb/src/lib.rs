//! StrataDB：基于 LSM 树的持久化键值数据库，兼容 Redis 协议。只使用 Rust 标准库。
#![deny(unsafe_code)]

pub mod admin;
pub mod cli;
pub mod config;
pub mod engine;
pub mod i18n;
pub mod server;
pub mod signal;
pub mod util;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
