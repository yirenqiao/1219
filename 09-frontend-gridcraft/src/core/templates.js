// 内置模板：预算、销售报表（带图表）、项目进度、成绩册、贷款计算。内容随界面语言本地化。
import { Workbook, applyOp } from './model.js';
import * as C from './commands.js';
import { CURRENCY_FORMATS, getLocale } from './locale.js';
import { setParseLocale, getParseLocale } from './parseinput.js';

export const TEMPLATE_IDS = ['budget', 'sales', 'schedule', 'gradebook', 'loan'];
const HEAD = { b: true, bg: '#1a7f5a', fc: '#ffffff', al: 'center' };
const TOTAL = { b: true, bg: '#e8f3ee' };

/** 构造模板工作簿。返回 {name, wb} */
export function buildTemplate(id, lang) {
  const L = (zh, ja, en) => (lang === 'zh' ? zh : lang === 'ja' ? ja : en);
  const cur = lang === 'zh' ? CURRENCY_FORMATS.CNY : lang === 'ja' ? CURRENCY_FORMATS.JPY : CURRENCY_FORMATS.USD;
  const k = lang === 'ja' ? 100 : lang === 'zh' ? 5 : 1; // 金额量级随币种调整
  const wb = new Workbook();
  const tx = { wb, do(op) { return applyOp(wb, op, false); } };
  const prev = getParseLocale();
  setParseLocale('en');
  const sheet = (name) => wb.addSheet(name);
  const put = (sh, r, c, v) => { if (v !== null && v !== undefined && v !== '') C.setInput(tx, sh, r, c, typeof v === 'number' ? String(v) : v, 'en'); };
  const rows = (sh, r0, data) => data.forEach((row, i) => row.forEach((v, j) => put(sh, r0 + i, j, v)));
  const style = (sh, g, st) => C.styleRanges(tx, sh, [{ r1: g[0], c1: g[1], r2: g[2], c2: g[3] }], st);
  const widths = (sh, ws) => ws.forEach((w, c) => { if (w) C.resizeAxis(tx, sh, 'col', [c], w); });
  const rg = (a) => ({ r1: a[0], c1: a[1], r2: a[2], c2: a[3] });
  let name;
  try {
    if (id === 'budget') {
      name = L('月度预算', '月次予算', 'Monthly Budget');
      const sh = sheet(L('预算', '予算', 'Budget'));
      const cats = [[L('住房', '住居費', 'Housing'), 1200, 1200], [L('餐饮', '食費', 'Groceries'), 600, 655], [L('交通', '交通費', 'Transport'), 200, 172], [L('水电燃气', '水道光熱費', 'Utilities'), 180, 201], [L('通讯', '通信費', 'Phone & Internet'), 90, 90], [L('娱乐', '娯楽費', 'Entertainment'), 150, 236], [L('医疗', '医療費', 'Healthcare'), 100, 45], [L('储蓄', '貯蓄', 'Savings'), 500, 500]];
      put(sh, 0, 0, L('月度预算表', '月次予算表', 'Monthly Budget'));
      style(sh, [0, 0, 0, 0], { b: true, fs: 16 }); C.resizeAxis(tx, sh, 'row', [0], 33);
      rows(sh, 2, [[L('类别', '項目', 'Category'), L('预算', '予算', 'Budget'), L('实际', '実績', 'Actual'), L('差额', '差額', 'Difference'), L('执行率', '消化率', 'Used')]]);
      cats.forEach((cRow, i) => rows(sh, 3 + i, [[cRow[0], cRow[1] * k, cRow[2] * k, `=B${4 + i}-C${4 + i}`, `=IF(B${4 + i}=0,0,C${4 + i}/B${4 + i})`]]));
      const end = 3 + cats.length;
      rows(sh, end, [[L('合计', '合計', 'Total'), `=SUM(B4:B${end})`, `=SUM(C4:C${end})`, `=B${end + 1}-C${end + 1}`, `=C${end + 1}/B${end + 1}`]]);
      rows(sh, end + 2, [[L('月收入', '月収', 'Monthly income'), 3400 * k], [L('结余', '残高', 'Balance'), `=B${end + 3}-C${end + 1}`], [L('最大超支项', '最大の超過項目', 'Largest overspend'), `=INDEX(A4:A${end},MATCH(MIN(D4:D${end}),D4:D${end},0))`]]);
      style(sh, [2, 0, 2, 4], HEAD); style(sh, [end, 0, end, 4], TOTAL); style(sh, [3, 1, end + 3, 3], { nf: cur }); style(sh, [3, 4, end, 4], { nf: '0%' });
      style(sh, [end + 2, 0, end + 4, 0], { b: true });
      widths(sh, [150, 110, 110, 110, 90]);
      C.setMeta(tx, sh, 'cf', [{ type: 'bar', color: '#5b9bd5', ranges: [rg([3, 4, end - 1, 4])] }, { type: 'cell', op: 'lt', a: 0, b: null, style: { fc: '#c00000', b: true }, ranges: [rg([3, 3, end, 3])] }]);
      C.setMeta(tx, sh, 'freeze', { r: 3, c: 0 });
      C.setMeta(tx, sh, 'charts', [{ id: 'budget1', type: 'donut', range: rg([2, 0, end - 1, 2]), x: 620, y: 30, w: 420, h: 300, title: L('预算与实际', '予算と実績', 'Budget vs. Actual'), stacked: false, headerRow: true, headerCol: true, byRow: false, legend: true, xTitle: '', yTitle: '' },
        { id: 'budget2', type: 'bar', range: rg([2, 0, end - 1, 2]), x: 620, y: 350, w: 420, h: 300, title: L('各类别对比', '項目別比較', 'By category'), stacked: false, headerRow: true, headerCol: true, byRow: false, legend: true, xTitle: '', yTitle: '' }]);
    } else if (id === 'sales') {
      name = L('销售报表', '売上レポート', 'Sales Report');
      const sh = sheet(L('销售', '売上', 'Sales'));
      const months = getLocale(lang).monthsShort;
      const prods = [L('笔记本', 'ノートPC', 'Laptops'), L('平板', 'タブレット', 'Tablets'), L('配件', 'アクセサリ', 'Accessories')];
      const data = [[42, 18, 9], [45, 20, 11], [51, 19, 12], [48, 23, 14], [55, 25, 13], [61, 24, 16], [58, 28, 17], [63, 27, 19], [70, 30, 18], [74, 33, 21], [82, 35, 26], [95, 41, 31]];
      put(sh, 0, 0, L('年度销售报表（单位：千）', '年間売上レポート（単位：千）', 'Annual Sales Report (thousands)'));
      style(sh, [0, 0, 0, 0], { b: true, fs: 16 }); C.resizeAxis(tx, sh, 'row', [0], 33);
      rows(sh, 2, [[L('月份', '月', 'Month'), ...prods, L('合计', '合計', 'Total'), L('环比', '前月比', 'MoM')]]);
      data.forEach((d, i) => rows(sh, 3 + i, [[months[i], d[0] * k, d[1] * k, d[2] * k, `=SUM(B${4 + i}:D${4 + i})`, i ? `=E${4 + i}/E${3 + i}-1` : '']]));
      rows(sh, 15, [[L('全年', '年間', 'Year'), '=SUM(B4:B15)', '=SUM(C4:C15)', '=SUM(D4:D15)', '=SUM(E4:E15)', '']]);
      rows(sh, 17, [[L('月均销售额', '月平均売上', 'Average per month'), '=AVERAGE(E4:E15)'], [L('最佳月份', '最高の月', 'Best month'), '=INDEX(A4:A15,MATCH(MAX(E4:E15),E4:E15,0))'], [L('最畅销产品', '最も売れた製品', 'Top product'), '=INDEX(B3:D3,MATCH(MAX(B16:D16),B16:D16,0))'], [L('下半年占比', '下半期の割合', 'Second-half share'), '=SUM(E10:E15)/E16']]);
      style(sh, [2, 0, 2, 5], HEAD); style(sh, [15, 0, 15, 5], TOTAL); style(sh, [3, 1, 17, 4], { nf: '#,##0' }); style(sh, [3, 5, 14, 5], { nf: '0.0%' }); style(sh, [20, 1, 20, 1], { nf: '0.0%' }); style(sh, [17, 0, 20, 0], { b: true });
      widths(sh, [170, 100, 100, 110, 100, 80]);
      C.setMeta(tx, sh, 'cf', [{ type: 'scale', min: '#f8696b', max: '#63be7b', ranges: [rg([3, 4, 14, 4])] }, { type: 'cell', op: 'lt', a: 0, b: null, style: { fc: '#c00000' }, ranges: [rg([4, 5, 14, 5])] }]);
      C.setMeta(tx, sh, 'freeze', { r: 3, c: 0 });
      C.setMeta(tx, sh, 'filter', { range: rg([2, 0, 14, 5]), cols: {} });
      C.setMeta(tx, sh, 'charts', [{ id: 'sales1', type: 'column', range: rg([2, 0, 14, 3]), x: 700, y: 30, w: 520, h: 300, title: L('各产品月度销售额', '製品別月間売上', 'Monthly sales by product'), stacked: true, headerRow: true, headerCol: true, byRow: false, legend: true, xTitle: '', yTitle: '' },
        { id: 'sales2', type: 'line', range: rg([2, 4, 14, 4]), x: 700, y: 350, w: 520, h: 260, title: L('月度合计趋势', '月間合計の推移', 'Total trend'), stacked: false, headerRow: true, headerCol: false, byRow: false, legend: false, xTitle: '', yTitle: '' }]);
    } else if (id === 'schedule') {
      name = L('项目进度表', 'プロジェクト工程表', 'Project Schedule');
      const sh = sheet(L('进度', '工程', 'Schedule'));
      const team = [L('王芳', '佐藤', 'Alice'), L('李强', '鈴木', 'Bob'), L('张伟', '高橋', 'Carol')];
      const done = L('已完成', '完了', 'Done'), late = L('延期', '遅延', 'Late'), going = L('进行中', '進行中', 'In progress'), todo = L('未开始', '未着手', 'Not started');
      const tasks = [[L('需求调研', '要件調査', 'Requirements'), 0, '2025-03-03', 5, 1], [L('方案设计', '設計', 'Design'), 1, '2025-03-10', 8, 1], [L('前端开发', 'フロントエンド開発', 'Frontend build'), 2, '2025-03-20', 15, 0.6], [L('后端开发', 'バックエンド開発', 'Backend build'), 1, '2025-03-20', 18, 0.45], [L('联调测试', '結合テスト', 'Integration testing'), 0, '2025-04-15', 7, 0], [L('用户验收', 'ユーザー受入', 'User acceptance'), 2, '2025-04-24', 4, 0], [L('上线发布', 'リリース', 'Release'), 0, '2025-04-30', 1, 0]];
      put(sh, 0, 0, L('项目进度表', 'プロジェクト工程表', 'Project Schedule'));
      style(sh, [0, 0, 0, 0], { b: true, fs: 16 }); C.resizeAxis(tx, sh, 'row', [0], 33);
      rows(sh, 2, [[L('任务', 'タスク', 'Task'), L('工期（工作日）', '工期（営業日）', 'Workdays'), L('进度', '進捗', 'Progress'), L('负责人', '担当者', 'Owner'), L('开始日期', '開始日', 'Start'), L('结束日期', '終了日', 'End'), L('状态', '状態', 'Status')]]);
      tasks.forEach((tk, i) => { const n = 4 + i; rows(sh, 3 + i, [[tk[0], tk[3], tk[4], team[tk[1]], tk[2], `=WORKDAY(E${n},B${n}-1)`, `=IF(C${n}>=1,"${done}",IF(C${n}=0,IF(TODAY()>E${n},"${late}","${todo}"),IF(TODAY()>F${n},"${late}","${going}")))`]]); });
      const end = 3 + tasks.length;
      rows(sh, end + 1, [[L('总工期（工作日）', '総工期（営業日）', 'Total workdays'), `=SUM(B4:B${end})`], [L('整体进度', '全体の進捗', 'Overall progress'), `=SUMPRODUCT(B4:B${end},C4:C${end})/SUM(B4:B${end})`], [L('项目历时（日历日）', 'プロジェクト期間（暦日）', 'Calendar days'), `=MAX(F4:F${end})-MIN(E4:E${end})+1`]]);
      style(sh, [2, 0, 2, 6], HEAD); style(sh, [3, 4, end - 1, 5], { nf: '@date' }); style(sh, [3, 2, end - 1, 2], { nf: '0%' }); style(sh, [end + 2, 1, end + 2, 1], { nf: '0%' }); style(sh, [end + 1, 0, end + 3, 0], { b: true }); style(sh, [3, 6, end - 1, 6], { al: 'center' });
      widths(sh, [190, 120, 90, 100, 110, 110, 100]);
      C.setMeta(tx, sh, 'cf', [{ type: 'bar', color: '#63be7b', ranges: [rg([3, 2, end - 1, 2])] }, { type: 'text', op: 'contains', a: late, b: null, style: { fc: '#9c0006', bg: '#ffc7ce' }, ranges: [rg([3, 6, end - 1, 6])] }, { type: 'text', op: 'contains', a: done, b: null, style: { fc: '#006100', bg: '#c6efce' }, ranges: [rg([3, 6, end - 1, 6])] }]);
      C.setMeta(tx, sh, 'validations', [{ ranges: [rg([3, 3, end - 1, 3])], rule: { type: 'list', source: team.join(','), allowBlank: true } }, { ranges: [rg([3, 2, end - 1, 2])], rule: { type: 'number', op: 'between', a: 0, b: 1, allowBlank: true } }]);
      C.setMeta(tx, sh, 'freeze', { r: 3, c: 0 });
      C.setMeta(tx, sh, 'charts', [{ id: 'sch1', type: 'bar', range: rg([2, 0, end - 1, 1]), x: 860, y: 40, w: 460, h: 300, title: L('各任务工期（工作日）', 'タスク別の工期（営業日）', 'Workdays per task'), stacked: false, headerRow: true, headerCol: true, byRow: false, legend: false, xTitle: '', yTitle: '' }]);
    } else if (id === 'gradebook') {
      name = L('成绩册', '成績表', 'Gradebook');
      const sh = sheet(L('成绩', '成績', 'Grades'));
      const subs = [L('语文', '国語', 'English'), L('数学', '数学', 'Math'), L('英语', '英語', 'Science'), L('物理', '理科', 'History')];
      const studs = [[L('陈晨', '田中 陽菜', 'Emma Clark'), 88, 95, 91, 84], [L('刘洋', '山本 蓮', 'Liam Turner'), 76, 68, 82, 71], [L('赵敏', '中村 結衣', 'Olivia Reed'), 93, 89, 97, 90], [L('孙浩', '小林 大翔', 'Noah Hayes'), 59, 72, 64, 55], [L('周婷', '加藤 葵', 'Ava Morgan'), 81, 77, 85, 88], [L('吴磊', '吉田 悠真', 'Lucas Price'), 67, 91, 73, 79], [L('郑爽', '山田 さくら', 'Mia Foster'), 98, 94, 92, 96], [L('冯军', '松本 颯', 'Ethan Brooks'), 72, 58, 69, 63]];
      put(sh, 0, 0, L('期末成绩册', '期末成績表', 'Final Gradebook'));
      style(sh, [0, 0, 0, 0], { b: true, fs: 16 }); C.resizeAxis(tx, sh, 'row', [0], 33);
      rows(sh, 2, [[L('姓名', '氏名', 'Student'), ...subs, L('总分', '合計', 'Total'), L('平均分', '平均', 'Average'), L('名次', '順位', 'Rank'), L('等级', '評価', 'Grade')]]);
      const end = 3 + studs.length;
      studs.forEach((s, i) => { const n = 4 + i; rows(sh, 3 + i, [[...s, `=SUM(B${n}:E${n})`, `=AVERAGE(B${n}:E${n})`, `=RANK(F${n},F$4:F$${end})`, `=IFS(G${n}>=90,"A",G${n}>=80,"B",G${n}>=70,"C",G${n}>=60,"D",TRUE,"F")`]]); });
      rows(sh, end, [[L('平均分', '平均', 'Average'), ...['B', 'C', 'D', 'E', 'F', 'G'].map((c) => `=AVERAGE(${c}4:${c}${end})`)], [L('最高分', '最高点', 'Highest'), ...['B', 'C', 'D', 'E', 'F', 'G'].map((c) => `=MAX(${c}4:${c}${end})`)], [L('最低分', '最低点', 'Lowest'), ...['B', 'C', 'D', 'E', 'F', 'G'].map((c) => `=MIN(${c}4:${c}${end})`)], [L('及格人数', '合格者数', 'Passing (≥60)'), ...['B', 'C', 'D', 'E'].map((c) => `=COUNTIF(${c}4:${c}${end},">=60")`)]]);
      style(sh, [2, 0, 2, 8], HEAD); style(sh, [end, 0, end + 3, 8], TOTAL); style(sh, [3, 6, end + 2, 6], { nf: '0.0' }); style(sh, [end, 1, end, 5], { nf: '0.0' }); style(sh, [3, 7, end - 1, 8], { al: 'center' });
      widths(sh, [150, 80, 80, 80, 80, 80, 90, 70, 70]);
      C.setMeta(tx, sh, 'cf', [{ type: 'scale', min: '#f8696b', max: '#63be7b', ranges: [rg([3, 6, end - 1, 6])] }, { type: 'cell', op: 'lt', a: 60, b: null, style: { fc: '#c00000', b: true }, ranges: [rg([3, 1, end - 1, 4])] }, { type: 'top', n: 1, bottom: false, style: { bg: '#fff2cc', b: true }, ranges: [rg([3, 5, end - 1, 5])] }]);
      C.setMeta(tx, sh, 'validations', [{ ranges: [rg([3, 1, end - 1, 4])], rule: { type: 'number', op: 'between', a: 0, b: 100, allowBlank: true } }]);
      C.setMeta(tx, sh, 'freeze', { r: 3, c: 0 });
      C.setMeta(tx, sh, 'charts', [{ id: 'grade1', type: 'column', range: rg([2, 0, end - 1, 4]), x: 880, y: 30, w: 520, h: 320, title: L('各科成绩', '科目別成績', 'Scores by subject'), stacked: false, headerRow: true, headerCol: true, byRow: false, legend: true, xTitle: '', yTitle: '' }]);
    } else if (id === 'loan') {
      name = L('贷款计算器', 'ローン計算', 'Loan Calculator');
      const sh = sheet(L('贷款', 'ローン', 'Loan'));
      put(sh, 0, 0, L('等额本息贷款计算器', '元利均等ローン計算', 'Loan Amortization Calculator'));
      style(sh, [0, 0, 0, 0], { b: true, fs: 16 }); C.resizeAxis(tx, sh, 'row', [0], 33);
      rows(sh, 2, [[L('贷款金额', '借入額', 'Loan amount'), 200000 * k], [L('年利率', '年利', 'Annual rate'), '4.2%'], [L('期限（年）', '期間（年）', 'Term (years)'), 20], [L('每月还款', '毎月の返済額', 'Monthly payment'), '=-PMT(B4/12,B5*12,B3)'], [L('还款总额', '返済総額', 'Total paid'), '=B6*B5*12'], [L('利息总额', '利息総額', 'Total interest'), '=B7-B3']]);
      rows(sh, 9, [[L('期数', '回', 'Period'), L('月供', '返済額', 'Payment'), L('本金', '元金', 'Principal'), L('利息', '利息', 'Interest'), L('剩余本金', '残高', 'Balance')]]);
      for (let i = 1; i <= 24; i++) { const n = 10 + i; rows(sh, 9 + i, [[i, '=$B$6', `=-PPMT($B$4/12,A${n},$B$5*12,$B$3)`, `=-IPMT($B$4/12,A${n},$B$5*12,$B$3)`, i === 1 ? `=$B$3-C${n}` : `=E${n - 1}-C${n}`]]); }
      style(sh, [2, 0, 7, 0], { b: true }); style(sh, [2, 1, 2, 1], { nf: cur, bg: '#fff2cc' }); style(sh, [3, 1, 3, 1], { nf: '0.00%', bg: '#fff2cc' }); style(sh, [4, 1, 4, 1], { bg: '#fff2cc' }); style(sh, [5, 1, 7, 1], { nf: cur }); style(sh, [9, 0, 9, 4], HEAD); style(sh, [10, 1, 33, 4], { nf: cur });
      widths(sh, [170, 130, 120, 120, 140]);
      C.setMeta(tx, sh, 'validations', [{ ranges: [rg([3, 1, 3, 1])], rule: { type: 'number', op: 'between', a: 0, b: 1, allowBlank: false } }, { ranges: [rg([4, 1, 4, 1])], rule: { type: 'number', op: 'between', a: 1, b: 50, integer: true, allowBlank: false } }]);
      C.setMeta(tx, sh, 'freeze', { r: 10, c: 0 });
      C.setMeta(tx, sh, 'charts', [{ id: 'loan1', type: 'area', range: rg([9, 2, 33, 3]), x: 720, y: 30, w: 500, h: 300, title: L('前 24 期本金与利息', '最初の24回の元金と利息', 'Principal vs. interest (first 24 payments)'), stacked: true, headerRow: true, headerCol: false, byRow: false, legend: true, xTitle: '', yTitle: '' }]);
    } else throw new Error('unknown template');
  } finally { setParseLocale(prev); }
  wb.newStyles = wb.styles.length;
  return { name, wb };
}
