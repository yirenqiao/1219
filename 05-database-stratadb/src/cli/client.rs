//! RESP 客户端：命令行客户端、压测工具和测试共用。

use crate::server::resp::{encode_command, parse_reply, Reply};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub struct Client {
    stream: TcpStream,
    buf: Vec<u8>,
    pos: usize,
}

impl Client {
    pub fn connect(addr: &str, timeout: Duration) -> std::io::Result<Client> {
        let mut last = std::io::Error::new(std::io::ErrorKind::InvalidInput, "no address");
        for a in addr.to_socket_addrs()? {
            match TcpStream::connect_timeout(&a, timeout) {
                Ok(stream) => {
                    stream.set_nodelay(true)?;
                    stream.set_read_timeout(Some(Duration::from_secs(60)))?;
                    stream.set_write_timeout(Some(Duration::from_secs(60)))?;
                    return Ok(Client { stream, buf: Vec::new(), pos: 0 });
                }
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    pub fn set_timeout(&mut self, d: Duration) {
        let _ = self.stream.set_read_timeout(Some(d));
        let _ = self.stream.set_write_timeout(Some(d));
    }

    pub fn stream(&self) -> &TcpStream {
        &self.stream
    }

    /// 发送原始字节（测试畸形输入时使用）。
    pub fn send_raw(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.stream.write_all(data)
    }

    pub fn send(&mut self, args: &[Vec<u8>]) -> std::io::Result<()> {
        let mut out = Vec::new();
        encode_command(args, &mut out);
        self.stream.write_all(&out)
    }

    /// 读取一条应答。
    pub fn read_reply(&mut self) -> std::io::Result<Reply> {
        loop {
            match parse_reply(&self.buf[self.pos..], 0) {
                Ok(Some((r, used))) => {
                    self.pos += used;
                    if self.pos == self.buf.len() {
                        self.buf.clear();
                        self.pos = 0;
                    } else if self.pos > 1 << 20 {
                        self.buf.drain(..self.pos);
                        self.pos = 0;
                    }
                    return Ok(r);
                }
                Ok(None) => {}
                Err(e) => return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            }
            let mut chunk = [0u8; 16 * 1024];
            let n = self.stream.read(&mut chunk)?;
            if n == 0 {
                return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "connection closed by server"));
            }
            self.buf.extend_from_slice(&chunk[..n]);
        }
    }

    pub fn command(&mut self, args: &[Vec<u8>]) -> std::io::Result<Reply> {
        self.send(args)?;
        self.read_reply()
    }

    /// 便捷形式：字符串参数。
    pub fn cmd(&mut self, args: &[&str]) -> std::io::Result<Reply> {
        let v: Vec<Vec<u8>> = args.iter().map(|a| a.as_bytes().to_vec()).collect();
        self.command(&v)
    }

    /// 流水线：一次发出多条命令，再依次读取应答。
    pub fn pipeline(&mut self, cmds: &[Vec<Vec<u8>>]) -> std::io::Result<Vec<Reply>> {
        let mut out = Vec::new();
        for c in cmds {
            encode_command(c, &mut out);
        }
        self.stream.write_all(&out)?;
        let mut replies = Vec::with_capacity(cmds.len());
        for _ in cmds {
            replies.push(self.read_reply()?);
        }
        Ok(replies)
    }
}
