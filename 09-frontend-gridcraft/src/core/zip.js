// ZIP 读写（仅 stored / deflate），压缩与解压使用平台自带的 CompressionStream / DecompressionStream。
// 读取时对条目数、单条目大小、总解压大小设上限，流式解压过程中超限立即中止（防 zip 炸弹）。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pump(stream, data, limit) {
  const w = stream.writable.getWriter();
  w.write(data).catch(() => {}); w.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (limit && total > limit) { reader.cancel().catch(() => {}); throw new Error('zip.tooLarge'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
export const deflateRaw = (data) => pump(new CompressionStream('deflate-raw'), data);
export const inflateRaw = (data, limit) => pump(new DecompressionStream('deflate-raw'), data, limit);
export const gzip = (data) => pump(new CompressionStream('gzip'), data);
export const gunzip = (data, limit) => pump(new DecompressionStream('gzip'), data, limit);

export const ZIP_LIMITS = { maxEntries: 5000, maxEntry: 400 * 1024 * 1024, maxTotal: 800 * 1024 * 1024 };

/** 解析 ZIP 目录，返回 Map(文件名 → {size, read()})；read 时才解压 */
export function unzip(buf, limits = ZIP_LIMITS) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip.invalid');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || off === 0xffffffff) throw new Error('zip.zip64');
  if (count > limits.maxEntries) throw new Error('zip.tooMany');
  const files = new Map();
  const state = { total: 0 };
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || dv.getUint32(off, true) !== 0x02014b50) throw new Error('zip.invalid');
    const flags = dv.getUint16(off + 8, true), method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true), usize = dv.getUint32(off + 24, true);
    const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = dec.decode(buf.subarray(off + 46, off + 46 + nlen));
    off += 46 + nlen + elen + clen;
    if (flags & 1) throw new Error('zip.encrypted');
    if (name.endsWith('/')) continue;
    files.set(name, {
      size: usize,
      async read() {
        if (lho + 30 > buf.length || dv.getUint32(lho, true) !== 0x04034b50) throw new Error('zip.invalid');
        const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
        if (start + csize > buf.length) throw new Error('zip.invalid');
        const data = buf.subarray(start, start + csize);
        const room = Math.min(limits.maxEntry, limits.maxTotal - state.total);
        let out;
        if (method === 0) { if (data.length > room) throw new Error('zip.tooLarge'); out = data; }
        else if (method === 8) out = await inflateRaw(data, room);
        else throw new Error('zip.method');
        state.total += out.length;
        return out;
      },
    });
  }
  return files;
}

/** 生成 ZIP。files: [{name, data: Uint8Array}] */
export async function zip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const comp = await deflateRaw(f.data);
    const useDeflate = comp.length < f.data.length;
    const body = useDeflate ? comp : f.data;
    const crc = crc32(f.data);
    const lh = new Uint8Array(30 + name.length);
    const v = new DataView(lh.buffer);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, useDeflate ? 8 : 0, true);
    v.setUint16(10, 0, true); v.setUint16(12, 0x21, true); // 固定时间戳 1980-01-01，保证输出可复现
    v.setUint32(14, crc, true); v.setUint32(18, body.length, true); v.setUint32(22, f.data.length, true); v.setUint16(26, name.length, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length);
    const c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, useDeflate ? 8 : 0, true);
    c.setUint16(12, 0, true); c.setUint16(14, 0x21, true);
    c.setUint32(16, crc, true); c.setUint32(20, body.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    ch.set(name, 46);
    parts.push(lh, body); central.push(ch);
    offset += lh.length + body.length;
  }
  const csize = central.reduce((a, b) => a + b.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, offset, true);
  const out = new Uint8Array(offset + csize + 22);
  let o = 0;
  for (const p of [...parts, ...central, end]) { out.set(p, o); o += p.length; }
  return out;
}
