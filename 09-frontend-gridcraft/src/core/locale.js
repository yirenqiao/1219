// 三种语言的区域数据（月份、星期、默认日期格式等），供数字格式化、输入解析、填充序列共用
const en = {
  id: 'en', tag: 'en-US',
  monthsLong: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  monthsShort: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  daysLong: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  daysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  am: 'AM', pm: 'PM',
  date: 'm/d/yyyy', longDate: 'mmmm d, yyyy', time: 'h:mm:ss AM/PM', datetime: 'm/d/yyyy h:mm',
  currency: '"$"#,##0.00', mdy: true,
};
const zh = {
  id: 'zh', tag: 'zh-CN',
  monthsLong: ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'],
  monthsShort: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  daysLong: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
  daysShort: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
  am: '上午', pm: '下午',
  date: 'yyyy/m/d', longDate: 'yyyy"年"m"月"d"日"', time: 'h:mm:ss', datetime: 'yyyy/m/d h:mm',
  currency: '"¥"#,##0.00', mdy: false,
};
const ja = {
  id: 'ja', tag: 'ja-JP',
  monthsLong: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  monthsShort: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  daysLong: ['日曜日', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日'],
  daysShort: ['日', '月', '火', '水', '木', '金', '土'],
  am: '午前', pm: '午後',
  date: 'yyyy/m/d', longDate: 'yyyy"年"m"月"d"日"', time: 'h:mm:ss', datetime: 'yyyy/m/d h:mm',
  currency: '"¥"#,##0', mdy: false,
};
export const LOCALES = { en, zh, ja };
export const getLocale = (id) => LOCALES[id] || en;

/** 货币格式预设（与界面语言无关，可显式选择） */
export const CURRENCY_FORMATS = {
  CNY: '"¥"#,##0.00;[Red]-"¥"#,##0.00',
  JPY: '"¥"#,##0;[Red]-"¥"#,##0',
  USD: '"$"#,##0.00;[Red]-"$"#,##0.00',
};
