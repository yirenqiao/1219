// Excel 1900 日期系统：序列值 1 = 1900-01-01，60 = 并不存在的 1900-02-29（兼容 Lotus 的闰年缺陷）
const BASE = Date.UTC(1899, 11, 30) / 86400000;

function utcDays(y, m, d) {
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return Math.round(dt.getTime() / 86400000);
}

/** 年月日 → 序列值（月、日可越界，自动进位）；超出范围返回 NaN */
export function ymdToSerial(y, m, d) {
  if (y === 1900 && m === 2 && d === 29) return 60;
  let n = utcDays(y, m, d) - BASE;
  if (n < 61) n -= 1; // 1900-03-01 之前要扣掉虚构的 2 月 29 日
  if (n < 0 || n > 2958465) return NaN;
  return n;
}

/** 序列值 → {y,m,d}（60 → 1900-02-29，0 → 1900-01-00） */
export function serialToYmd(serial) {
  let n = Math.floor(serial);
  if (n === 60) return { y: 1900, m: 2, d: 29 };
  if (n === 0) return { y: 1900, m: 1, d: 0 };
  if (n < 60) n += 1;
  const dt = new Date((n + BASE) * 86400000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** 星期：0=周日 … 6=周六（沿用 Excel 约定：序列 1 视为周日） */
export function weekdayOf(serial) {
  const n = Math.floor(serial);
  return ((n - 1) % 7 + 7) % 7;
}

/** 序列值小数部分 → {h,mi,s}（四舍五入到秒，可能进位到 24:00 由调用方处理） */
export function serialToHms(serial) {
  let secs = Math.round((serial - Math.floor(serial)) * 86400);
  if (secs >= 86400) secs = 86399;
  return { h: Math.floor(secs / 3600), mi: Math.floor(secs / 60) % 60, s: secs % 60 };
}

export function jsDateToSerial(dt) {
  return ymdToSerial(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()) +
    (dt.getHours() * 3600 + dt.getMinutes() * 60 + dt.getSeconds()) / 86400;
}

export function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
export function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
