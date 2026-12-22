// 数字格式与输入解析（三种语言）
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatValue, generalText, roundTo, isDateFormat, changeDecimals } from '../../src/core/numfmt.js';
import { parseInput, parseNumberText, parseDateText } from '../../src/core/parseinput.js';
import { ymdToSerial, serialToYmd, weekdayOf } from '../../src/core/dates.js';
import { CURRENCY_FORMATS } from '../../src/core/locale.js';

const F = (v, f, l) => formatValue(v, f, l).text;

test('常规格式消除浮点尾差', () => {
  assert.equal(generalText(0.1 + 0.2), '0.3');
  assert.equal(generalText(1.1 * 3), '3.3');
  assert.equal(generalText(1 / 3), '0.333333333333333');
  assert.equal(generalText(1e15), '1E+15');
  assert.equal(generalText(123456789012345), '123456789012345');
  assert.equal(generalText(0.0000001), '1E-07');
  assert.equal(generalText(-0), '0');
  assert.equal(generalText(1.5e-10), '1.5E-10');
  assert.equal(generalText(100), '100');
});

test('roundTo 十进制舍入', () => {
  assert.equal(roundTo(1.005, 2), 1.01); assert.equal(roundTo(2.675, 2), 2.68); assert.equal(roundTo(-2.5, 0), -3);
  assert.equal(roundTo(1234.5, -2), 1200); assert.equal(roundTo(0.5, 0), 1); assert.equal(roundTo(1e21, 2), 1e21);
});

const NUM = [
  [1234.567, '0', '1235'], [1234.567, '0.00', '1234.57'], [1234.567, '#,##0', '1,235'], [1234.567, '#,##0.00', '1,234.57'], [0.5, '0%', '50%'], [0.1234, '0.00%', '12.34%'],
  [-5, '0.00', '-5.00'], [0, '0.00', '0.00'], [5, '000', '005'], [0.5, '#.##', '.5'], [1.5, '#.00', '1.50'], [12, '#,##0.0#', '12.0'], [1234567, '#,##0,', '1,235'], [1234567, '0.0,,"M"', '1.2M'],
  [12345, '0.00E+00', '1.23E+04'], [0.00012, '0.0E+00', '1.2E-04'], [-5, '0;(0)', '(5)'], [0, '0;-0;"zero"', 'zero'], [5, '"$"#,##0.00', '$5.00'], [1234.5, CURRENCY_FORMATS.JPY, '¥1,235'],
  [-1234.5, CURRENCY_FORMATS.CNY, '-¥1,234.50'], [1234.5, CURRENCY_FORMATS.USD, '$1,234.50'], [1234.5, '[$€-407]#,##0.00', '€1,234.50'], [5551234, '000-0000', '555-1234'], [0.25, '# ?/?', '1/4'],
  [2.5, '# ?/?', '2 1/2'], [3, '0 "kg"', '3 kg'], [1.005, '0.00', '1.01'], [999.995, '#,##0.00', '1,000.00'], [0.05, '0.0', '0.1'], [150, '[>100]"big";"small"', 'big'], [50, '[>100]"big";"small"', 'small'],
  [42, 'General', '42'], [42, '@', '42'], [1e10, '#,##0', '10,000,000,000'], [-0.001, '0.00', '-0.00'], [7, '\\#0', '#7'], [3.14159, '0.###', '3.142'], [3, '0.###', '3.'],
];
test(`数字格式用例（${NUM.length} 条）`, () => { for (const [v, f, want] of NUM) assert.equal(F(v, f), want, `${v} / ${f}`); });

test('负数颜色段', () => { assert.equal(formatValue(-5, '0;[Red]-0').color, '#d00000'); assert.equal(formatValue(5, '0;[Red]-0').color, null); });

const D = ymdToSerial(2024, 3, 5) + (14 * 3600 + 7 * 60 + 9) / 86400; // 2024-03-05 14:07:09 周二
const DATES = [
  ['yyyy-mm-dd', 'en', '2024-03-05'], ['yy/m/d', 'en', '24/3/5'], ['mmm d, yyyy', 'en', 'Mar 5, 2024'], ['mmmm', 'en', 'March'], ['dddd', 'en', 'Tuesday'], ['ddd', 'en', 'Tue'],
  ['h:mm:ss', 'en', '14:07:09'], ['hh:mm AM/PM', 'en', '02:07 PM'], ['yyyy-mm-dd hh:mm', 'en', '2024-03-05 14:07'], ['m/d/yyyy h:mm', 'en', '3/5/2024 14:07'], ['[h]:mm', 'en', '1088558:07'],
  ['mm:ss', 'en', '07:09'], ['@date', 'en', '3/5/2024'], ['@date', 'zh', '2024/3/5'], ['@date', 'ja', '2024/3/5'], ['@longdate', 'en', 'March 5, 2024'], ['@longdate', 'zh', '2024年3月5日'], ['@longdate', 'ja', '2024年3月5日'],
  ['dddd', 'zh', '星期二'], ['ddd', 'zh', '周二'], ['aaaa', 'ja', '火曜日'], ['aaa', 'ja', '火'], ['mmm', 'zh', '3月'], ['mmmm', 'zh', '三月'], ['mmmm', 'ja', '3月'], ['h:mm AM/PM', 'zh', '2:07 下午'], ['AM/PM h:mm', 'ja', '午後 2:07'],
  ['yyyy"年"m"月"d"日" dddd', 'ja', '2024年3月5日 火曜日'], ['@datetime', 'en', '3/5/2024 14:07'], ['@time', 'zh', '14:07:09'], ['@time', 'en', '2:07:09 PM'],
];
test(`日期格式用例（${DATES.length} 条，三种语言）`, () => { for (const [f, l, want] of DATES) assert.equal(F(D, f, l), want, `${f} / ${l}`); });

test('1900 日期系统与闰年缺陷', () => {
  assert.equal(ymdToSerial(1900, 1, 1), 1); assert.equal(ymdToSerial(1900, 2, 28), 59); assert.equal(ymdToSerial(1900, 2, 29), 60); assert.equal(ymdToSerial(1900, 3, 1), 61);
  assert.deepEqual(serialToYmd(60), { y: 1900, m: 2, d: 29 }); assert.deepEqual(serialToYmd(59), { y: 1900, m: 2, d: 28 }); assert.deepEqual(serialToYmd(61), { y: 1900, m: 3, d: 1 });
  assert.deepEqual(serialToYmd(45306), { y: 2024, m: 1, d: 15 }); assert.deepEqual(serialToYmd(2958465), { y: 9999, m: 12, d: 31 });
  assert.equal(weekdayOf(45306), 1); assert.equal(weekdayOf(1), 0);
  assert.equal(F(60, 'yyyy-mm-dd'), '1900-02-29'); assert.equal(F(-1, 'yyyy-mm-dd'), '########');
  for (let s = 1; s < 3000; s += 7) { const { y, m, d } = serialToYmd(s); assert.equal(ymdToSerial(y, m, d), s); }
  for (let s = 40000; s < 50000; s += 13) { const { y, m, d } = serialToYmd(s); assert.equal(ymdToSerial(y, m, d), s); }
});

test('文本与其它类型', () => {
  assert.equal(F('abc', '0.00'), 'abc'); assert.equal(F('abc', '"<"@">"'), '<abc>'); assert.equal(F(true, '0.00'), 'TRUE');
  assert.equal(F({ e: '#DIV/0!' }, '0'), '#DIV/0!'); assert.equal(F(null, '0'), '');
  assert.equal(isDateFormat('yyyy-mm-dd'), true); assert.equal(isDateFormat('0.00'), false); assert.equal(isDateFormat('@date'), true); assert.equal(isDateFormat('"day"0'), false);
  assert.equal(changeDecimals('0.00', 1), '0.000'); assert.equal(changeDecimals('General', 1), '0.0'); assert.equal(changeDecimals('#,##0.00;[Red]-#,##0.00', -1), '#,##0.0;[Red]-#,##0.0'); assert.equal(changeDecimals('0%', 1), '0.0%');
});

test('畸形格式代码不抛异常', () => {
  for (const f of ['[', '"abc', '0.0.0', ';;;', '[$', '\\', '##,,', 'E+', '0E+0', '[>x]0', 'yyyy[', '*', '_', '?/?', '0/', '[Red', '@@@@', 'hh:mm:ss.000', 'General;General', ''.padEnd(300, '0')]) {
    assert.doesNotThrow(() => formatValue(1234.5, f)); assert.doesNotThrow(() => formatValue('x', f)); assert.doesNotThrow(() => formatValue(-1, f));
  }
});

test('输入解析：数字、百分比、货币、布尔、文本', () => {
  assert.deepEqual(parseInput('42'), { v: 42 }); assert.deepEqual(parseInput(' -3.5 '), { v: -3.5 }); assert.deepEqual(parseInput('1e3'), { v: 1000 });
  assert.deepEqual(parseInput('1,234.5'), { v: 1234.5, nf: '#,##0.0' }); assert.deepEqual(parseInput('50%'), { v: 0.5, nf: '0%' }); assert.deepEqual(parseInput('12.5%'), { v: 0.125, nf: '0.0%' });
  assert.equal(parseInput('$1,000').v, 1000); assert.equal(parseInput('$1,000').nf, CURRENCY_FORMATS.USD);
  assert.equal(parseInput('¥500', 'ja').nf, CURRENCY_FORMATS.JPY); assert.equal(parseInput('¥500', 'zh').nf, CURRENCY_FORMATS.CNY); assert.equal(parseInput('￥500', 'zh').v, 500);
  assert.deepEqual(parseInput('(5)'), { v: -5 }); assert.deepEqual(parseInput('true'), { v: true }); assert.deepEqual(parseInput('FALSE'), { v: false });
  assert.deepEqual(parseInput("'123"), { v: '123' }); assert.deepEqual(parseInput('=A1'), { f: '=A1' }); assert.deepEqual(parseInput('='), { v: '=' });
  assert.deepEqual(parseInput('hello'), { v: 'hello' }); assert.deepEqual(parseInput(''), { v: null }); assert.deepEqual(parseInput('1,23'), { v: '1,23' });
  assert.deepEqual(parseInput('1 2'), { v: '1 2' }); assert.deepEqual(parseInput('+'), { v: '+' }); assert.deepEqual(parseInput('.5'), { v: 0.5 }); assert.deepEqual(parseInput('1.2.3'), { v: '1.2.3' });
  assert.equal(parseNumberText('1e999'), null); assert.equal(parseNumberText('１２'), null);
});

test('输入解析：日期与时间（三种语言）', () => {
  const d = ymdToSerial(2024, 3, 5);
  assert.deepEqual(parseInput('2024-03-05'), { v: d, nf: '@date' }); assert.deepEqual(parseInput('2024/3/5', 'zh'), { v: d, nf: '@date' });
  assert.deepEqual(parseInput('2024年3月5日', 'ja'), { v: d, nf: '@date' }); assert.deepEqual(parseInput('3/5/2024', 'en'), { v: d, nf: '@date' });
  assert.deepEqual(parseInput('Mar 5, 2024'), { v: d, nf: '@date' }); assert.deepEqual(parseInput('5-Mar-2024'), { v: d, nf: '@date' });
  assert.deepEqual(parseInput('14:30'), { v: 14.5 / 24, nf: '@time' }); assert.deepEqual(parseInput('2:30 PM'), { v: 14.5 / 24, nf: '@time' }); assert.deepEqual(parseInput('午後 2:30'), { v: '午後 2:30' });
  assert.equal(parseInput('2024-03-05 12:00').v, d + 0.5); assert.equal(parseInput('2024-03-05 12:00').nf, '@datetime');
  assert.deepEqual(parseInput('2024-02-30'), { v: '2024-02-30' }); assert.deepEqual(parseInput('2023-02-29'), { v: '2023-02-29' }); assert.deepEqual(parseInput('25:00'), { v: '25:00' });
  assert.equal(parseDateText('1900-02-29').n, 60); assert.equal(parseDateText('13/45/2024'), null); assert.equal(parseDateText('abc'), null);
});
