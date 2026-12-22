// 公式引擎：表驱动的大量用例（运算符、强制转换、错误传播、各类函数、Excel 兼容性边界）
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBook, near } from './helper.mjs';
import { FUNCS } from '../../src/core/formula/eval.js';

const b = makeBook();
const data = {
  A1: 10, A2: 20, A3: 30, A4: 40, A5: 50,
  B1: 'apple', B2: 'Banana', B3: 'cherry', B4: 'apple',
  C1: 1.5, C2: '7', C3: true, C5: '=NA()',
  D1: 45306, D2: 45351, D3: 45291,
  E1: 1, E2: 3, E3: 5, E4: 7, F1: 'one', F2: 'three', F3: 'five', F4: 'seven',
  G1: -100, G2: 30, G3: 40, G4: 50, G5: 20,
  H1: '日本語テキスト', H2: '中文文本', H3: '😀👍🏽x',
};
for (const [k, v] of Object.entries(data)) b.set(k, v);

const CASES = [
  // ---- 运算符与优先级
  ['=1+2*3', 7], ['=(1+2)*3', 9], ['=2^3^2', 64], ['=-2^2', 4], ['=-(2^2)', -4], ['=2*-3', -6], ['=10/4', 2.5], ['=1-1-1', -1],
  ['=50%', 0.5], ['=200*10%', 20], ['=2^-1', 0.5], ['=1+2&3', '33'], ['="a"&"b"&1', 'ab1'], ['=1=1', true], ['=1<>1', false],
  ['=2>1', true], ['=2>=2', true], ['=1<=0', false], ['=+5', 5], ['=--"3"', 3], ['=1+-+-1', 2], ['=3-2=1', true], ['=1&2=12', false], ['=1&2="12"', true],
  ['=4^0.5', 2], ['=0^0', '#NUM!'], ['=(-8)^(1/3)', '#NUM!'], ['=1E3', 1000], ['=1.5e-1', 0.15], ['=.5+.5', 1],
  // ---- 浮点
  ['=0.1+0.2', 0.3], ['=0.1+0.2=0.3', true], ['=0.1+0.2-0.3', 0], ['=1.1*3', 3.3], ['=0.1*3', 0.3], ['=1-0.9', 0.1], ['=100*1.1', 110],
  // ---- 强制转换
  ['="3"+4', 7], ['="3"*"4"', 12], ['="a"+1', '#VALUE!'], ['=TRUE+1', 2], ['=FALSE*5', 0], ['=""+1', '#VALUE!'], ['="5%"+1', 1.05],
  ['="1,000"+1', 1001], ['="2024-01-15"+0', 45306], ['=A1+Z1', 10], ['=Z1&"x"', 'x'], ['=Z1=0', true], ['=Z1=""', true], ['=Z1', 0],
  ['="a"="A"', true], ['="a"<"b"', true], ['=1<"a"', true], ['="a"<TRUE', true], ['=TRUE>99', true], ['="10"<"9"', true], ['=C2+1', 8], ['=C3+1', 2],
  // ---- 错误
  ['=1/0', '#DIV/0!'], ['=NOSUCH(1)', '#NAME?'], ['=nosuchname', '#NAME?'], ['=#REF!+1', '#REF!'], ['=1+#N/A', '#N/A'], ['=#DIV/0!&"x"', '#DIV/0!'],
  ['=C5+1', '#N/A'], ['=SUM(C1:C5)', '#N/A'], ['=IFERROR(1/0,"e")', 'e'], ['=IFERROR(5,"e")', 5], ['=IFNA(NA(),"n")', 'n'], ['=IFNA(1/0,"n")', '#DIV/0!'],
  ['=ISERROR(1/0)', true], ['=ISERR(NA())', false], ['=ISNA(NA())', true], ['=ERROR.TYPE(1/0)', 2], ['=ERROR.TYPE(NA())', 7], ['=ERROR.TYPE(1)', '#N/A'],
  ['=SQRT(-1)', '#NUM!'], ['=LN(0)', '#NUM!'], ['=1E308*10', '#NUM!'], ['=Sheet9!A1', '#REF!'], ['=IF(1/0,1,2)', '#DIV/0!'], ['=IF(TRUE,1,1/0)', 1],
  ['=AND(TRUE,1/0)', '#DIV/0!'], ['=SUM(1,"x")', '#VALUE!'], ['=1+', '#ERROR!'], ['=(1', '#ERROR!'], ['=SUM(1,,2)', 3], ['=ABS()', '#N/A'], ['=PI(1)', '#N/A'],
  // ---- 数学
  ['=SUM(A1:A5)', 150], ['=SUM(A:A)', 150], ['=SUM(1:1)', 10 + 1.5 + 45306 + 1 - 100], ['=SUM(A1:A5,5,"5")', 160], ['=SUM(B1:B4)', 0], ['=SUM(C1:C4)', 1.5], ['=SUM(TRUE,TRUE)', 2],
  ['=SUM(A1:A2,A4:A5)', 120], ['=SUM({1,2;3,4})', 10], ['=PRODUCT(A1:A3)', 6000], ['=PRODUCT(2,3,4)', 24], ['=SUMSQ(3,4)', 25], ['=SUMPRODUCT(A1:A3,E1:E3)', 220],
  ['=SUMPRODUCT((A1:A5>20)*A1:A5)', 120], ['=SUMIF(A1:A5,">25")', 120], ['=SUMIF(B1:B4,"apple",A1:A4)', 50], ['=SUMIF(B1:B4,"a*",A1:A4)', 50], ['=SUMIF(B1:B4,"<>apple",A1:A4)', 50],
  ['=SUMIF(A1:A5,30)', 30], ['=SUMIFS(A1:A5,A1:A5,">10",A1:A5,"<50")', 90], ['=SUMIFS(A1:A4,B1:B4,"apple",A1:A4,">10")', 40], ['=SUMIF(B:B,"banana",A:A)', 20],
  ['=ABS(-3.5)', 3.5], ['=SIGN(-2)', -1], ['=SQRT(16)', 4], ['=POWER(2,10)', 1024], ['=EXP(0)', 1], ['=LN(EXP(2))', 2], ['=LOG(100)', 2], ['=LOG(8,2)', 3], ['=LOG10(1000)', 3],
  ['=MOD(10,3)', 1], ['=MOD(-10,3)', 2], ['=MOD(10,-3)', -2], ['=MOD(5,0)', '#DIV/0!'], ['=MOD(5.5,2)', 1.5], ['=QUOTIENT(7,2)', 3], ['=QUOTIENT(-7,2)', -3], ['=INT(-2.5)', -3], ['=INT(2.9)', 2],
  ['=TRUNC(-2.9)', -2], ['=TRUNC(3.14159,2)', 3.14], ['=ROUND(2.5,0)', 3], ['=ROUND(-2.5,0)', -3], ['=ROUND(1.005,2)', 1.01], ['=ROUND(2.675,2)', 2.68], ['=ROUND(1234.567,-2)', 1200],
  ['=ROUND(0.5,0)', 1], ['=ROUND(1.45,1)', 1.5], ['=ROUNDUP(2.1,0)', 3], ['=ROUNDUP(-2.1,0)', -3], ['=ROUNDUP(2.341,2)', 2.35], ['=ROUNDDOWN(2.99,0)', 2], ['=ROUNDDOWN(-2.99,1)', -2.9],
  ['=ROUNDUP(1234,-2)', 1300], ['=MROUND(10,3)', 9], ['=MROUND(11,3)', 12], ['=MROUND(-10,3)', '#NUM!'], ['=CEILING(2.1,1)', 3], ['=CEILING(2.5,0.2)', 2.6], ['=CEILING(-2.5,-1)', -3],
  ['=CEILING(-2.5,1)', -2], ['=CEILING(2.5,-1)', '#NUM!'], ['=FLOOR(2.9,1)', 2], ['=FLOOR(0.3,0.1)', 0.3], ['=FLOOR(-2.5,1)', -3], ['=FLOOR(2,0)', '#DIV/0!'], ['=CEILING.MATH(-2.5)', -2],
  ['=CEILING.MATH(-2.5,1,1)', -3], ['=FLOOR.MATH(-2.5)', -3], ['=EVEN(3)', 4], ['=EVEN(-3)', -4], ['=ODD(2)', 3], ['=ODD(0)', 1], ['=GCD(12,18)', 6], ['=LCM(4,6)', 12], ['=FACT(5)', 120],
  ['=FACT(0)', 1], ['=FACT(-1)', '#NUM!'], ['=COMBIN(5,2)', 10], ['=PERMUT(5,2)', 20], ['=ROUND(PI(),4)', 3.1416], ['=SIN(0)', 0], ['=COS(0)', 1], ['=ROUND(TAN(PI()/4),10)', 1],
  ['=ASIN(2)', '#NUM!'], ['=ROUND(DEGREES(PI()),6)', 180], ['=ROUND(RADIANS(180),6)', 3.141593], ['=ATAN2(1,1)', Math.PI / 4], ['=SUBTOTAL(9,A1:A5)', 150], ['=SUBTOTAL(1,A1:A5)', 30],
  ['=SUBTOTAL(2,A1:C5)', 6], ['=SUBTOTAL(3,B1:B5)', 4], ['=SUBTOTAL(104,A1:A5)', 50], ['=RAND()>=0', true], ['=RANDBETWEEN(3,3)', 3],
  // ---- 统计
  ['=AVERAGE(A1:A5)', 30], ['=AVERAGE(B1:B4)', '#DIV/0!'], ['=AVERAGE(1,2,"3")', 2], ['=AVERAGEA(C1:C3)', (1.5 + 0 + 1) / 3], ['=COUNT(A1:C5)', 6], ['=COUNT(1,"2","x",TRUE)', 3],
  ['=COUNTA(A1:C5)', 13], ['=COUNTBLANK(A1:C5)', 2], ['=COUNTIF(A1:A5,">=30")', 3], ['=COUNTIF(B1:B4,"apple")', 2], ['=COUNTIF(B1:B4,"?????")', 2], ['=COUNTIF(B1:B5,"")', 1],
  ['=COUNTIF(A1:A5,"<>30")', 4], ['=COUNTIF(C1:C5,TRUE)', 1], ['=COUNTIFS(A1:A5,">10",B1:B5,"apple")', 1], ['=COUNTIF(A1:A5,A2)', 1], ['=COUNTIF(C1:C5,"7")', 1],
  ['=MAX(A1:A5)', 50], ['=MIN(A1:A5)', 10], ['=MAX(B1:B4)', 0], ['=MAX(1,"5",TRUE)', 5], ['=MIN(G1:G5)', -100], ['=MEDIAN(A1:A5)', 30], ['=MEDIAN(1,2,3,4)', 2.5], ['=MODE(1,2,2,3)', 2],
  ['=MODE(1,2,3)', '#N/A'], ['=ROUND(STDEV(A1:A5),6)', 15.811388], ['=ROUND(STDEVP(A1:A5),6)', 14.142136], ['=VAR(A1:A5)', 250], ['=VARP(A1:A5)', 200], ['=VAR.S(1)', '#DIV/0!'],
  ['=LARGE(A1:A5,2)', 40], ['=SMALL(A1:A5,2)', 20], ['=LARGE(A1:A5,6)', '#NUM!'], ['=RANK(30,A1:A5)', 3], ['=RANK(30,A1:A5,1)', 3], ['=RANK(10,A1:A5)', 5], ['=RANK(11,A1:A5)', '#N/A'],
  ['=PERCENTILE(A1:A5,0.5)', 30], ['=PERCENTILE(A1:A5,0.9)', 46], ['=QUARTILE(A1:A5,1)', 20], ['=QUARTILE(A1:A5,5)', '#NUM!'], ['=CORREL(A1:A5,E1:E5)', 1], ['=SLOPE(A1:A4,E1:E4)', 5],
  ['=INTERCEPT(A1:A4,E1:E4)', 5], ['=FORECAST(9,A1:A4,E1:E4)', 50], ['=RSQ(A1:A4,E1:E4)', 1], ['=MAXIFS(A1:A5,A1:A5,"<45")', 40], ['=MINIFS(A1:A5,A1:A5,">15")', 20],
  ['=AVERAGEIF(A1:A5,">20")', 40], ['=AVERAGEIFS(A1:A5,A1:A5,">20",A1:A5,"<50")', 35], ['=AVERAGEIF(A1:A5,">99")', '#DIV/0!'], ['=GEOMEAN(2,8)', 4], ['=HARMEAN(1,1)', 1],
  ['=DEVSQ(1,2,3)', 2], ['=AVEDEV(1,2,3)', 2 / 3],
  // ---- 文本（Unicode）
  ['=LEN("hello")', 5], ['=LEN(H1)', 7], ['=LEN(H3)', 4], ['=LEN(123)', 3], ['=LEFT("hello",2)', 'he'], ['=LEFT(H1,3)', '日本語'], ['=LEFT(H3,1)', '😀'], ['=RIGHT(H3,1)', 'x'],
  ['=LEFT("abc")', 'a'], ['=LEFT("abc",10)', 'abc'], ['=LEFT("abc",-1)', '#VALUE!'], ['=RIGHT("hello",3)', 'llo'], ['=MID("hello",2,3)', 'ell'], ['=MID(H2,2,2)', '文文'], ['=MID("abc",0,1)', '#VALUE!'],
  ['=UPPER("aBc")', 'ABC'], ['=LOWER("aBc")', 'abc'], ['=PROPER("hello wORLD")', 'Hello World'], ['=TRIM("  a   b  ")', 'a b'], ['=CLEAN("a"&CHAR(7)&"b")', 'ab'],
  ['=SUBSTITUTE("a-b-c","-","+")', 'a+b+c'], ['=SUBSTITUTE("a-b-c","-","+",2)', 'a-b+c'], ['=SUBSTITUTE("aaa","a","b",4)', 'aaa'], ['=REPLACE("abcdef",2,3,"X")', 'aXef'],
  ['=FIND("b","abc")', 2], ['=FIND("B","abc")', '#VALUE!'], ['=FIND("語",H1)', 3], ['=SEARCH("B","abc")', 2], ['=SEARCH("b?d","abcd")', 2], ['=SEARCH("c*","abcd")', 3], ['=FIND("a","banana",3)', 4],
  ['=REPT("ab",3)', 'ababab'], ['=REPT("a",0)', ''], ['=CONCAT("a",1,TRUE)', 'a1TRUE'], ['=CONCAT(B1:B2)', 'appleBanana'], ['=CONCATENATE("a","b")', 'ab'], ['=TEXTJOIN(",",TRUE,B1:B5)', 'apple,Banana,cherry,apple'],
  ['=TEXTJOIN("-",FALSE,"a","","b")', 'a--b'], ['=EXACT("a","A")', false], ['=EXACT("a","a")', true], ['=CHAR(65)', 'A'], ['=CODE("A")', 65], ['=UNICHAR(128512)', '😀'], ['=UNICODE("😀")', 128512],
  ['=UNICODE("日")', 26085], ['=T("x")', 'x'], ['=T(1)', ''], ['=VALUE("12.5")', 12.5], ['=VALUE("abc")', '#VALUE!'], ['=VALUE("50%")', 0.5], ['=VALUE("$1,234.50")', 1234.5], ['=NUMBERVALUE("1.234,5",",",".")', 1234.5],
  ['=FIXED(1234.567,1)', '1,234.6'], ['=FIXED(1234.567,1,TRUE)', '1234.6'], ['=DOLLAR(1234.5)', '$1,234.50'], ['=TEXT(1234.5,"#,##0.00")', '1,234.50'], ['=TEXT(0.256,"0.0%")', '25.6%'],
  ['=TEXT(45306,"yyyy-mm-dd")', '2024-01-15'], ['=TEXT(45306,"mmm d, yyyy")', 'Jan 15, 2024'], ['=TEXT(0.75,"h:mm AM/PM")', '6:00 PM'], ['=TEXT(5,"000")', '005'], ['=TEXT(-5,"0;(0)")', '(5)'],
  ['=TEXT(1234567,"0.00E+00")', '1.23E+06'], ['=TEXT("abc","@@")', 'abcabc'], ['=TEXT(0.5,"# ?/?")', '1/2'], ['=TEXTBEFORE("a-b-c","-")', 'a'], ['=TEXTAFTER("a-b-c","-",2)', 'c'], ['=TEXTAFTER("abc","x")', '#N/A'],
  ['=LEN(TRIM(" 全角　空格 "))', 5], ['=1&""', '1'], ['=0.1+0.2&""', '0.3'], ['=1/3&""', '0.333333333333333'], ['=1E+20&""', '1E+20'], ['=TRUE&""', 'TRUE'],
  // ---- 逻辑
  ['=IF(1,"y","n")', 'y'], ['=IF(0,"y","n")', 'n'], ['=IF(FALSE,1)', false], ['=IF("true",1,2)', 1], ['=IF("x",1,2)', '#VALUE!'], ['=IF(A1>5,A1*2,0)', 20], ['=IFS(FALSE,1,TRUE,2)', 2], ['=IFS(FALSE,1)', '#N/A'],
  ['=AND(TRUE,TRUE)', true], ['=AND(1,0)', false], ['=OR(FALSE,0,1)', true], ['=OR(B1:B3)', '#VALUE!'], ['=AND(A1:A5)', true], ['=NOT(TRUE)', false], ['=NOT(0)', true], ['=XOR(TRUE,TRUE)', false], ['=XOR(TRUE,FALSE,FALSE)', true],
  ['=SWITCH(2,1,"a",2,"b","z")', 'b'], ['=SWITCH(9,1,"a","z")', 'z'], ['=SWITCH(9,1,"a")', '#N/A'], ['=CHOOSE(2,"a","b","c")', 'b'], ['=CHOOSE(4,"a")', '#VALUE!'], ['=TRUE()', true], ['=FALSE()', false],
  // ---- 信息
  ['=ISBLANK(Z1)', true], ['=ISBLANK(A1)', false], ['=ISBLANK("")', false], ['=ISNUMBER(A1)', true], ['=ISNUMBER("1")', false], ['=ISTEXT(B1)', true], ['=ISNONTEXT(1)', true], ['=ISLOGICAL(C3)', true],
  ['=ISEVEN(4)', true], ['=ISODD(-3)', true], ['=ISFORMULA(C5)', true], ['=ISFORMULA(A1)', false], ['=N("x")', 0], ['=N(TRUE)', 1], ['=TYPE(1)', 1], ['=TYPE("a")', 2], ['=TYPE(TRUE)', 4], ['=TYPE(1/0)', 16], ['=TYPE({1,2})', 64],
  // ---- 查找
  ['=VLOOKUP(3,E1:F4,2,FALSE)', 'three'], ['=VLOOKUP(4,E1:F4,2,FALSE)', '#N/A'], ['=VLOOKUP(4,E1:F4,2)', 'three'], ['=VLOOKUP(4,E1:F4,2,TRUE)', 'three'], ['=VLOOKUP(0,E1:F4,2)', '#N/A'], ['=VLOOKUP(99,E1:F4,2)', 'seven'],
  ['=VLOOKUP(3,E1:F4,3,FALSE)', '#REF!'], ['=VLOOKUP(3,E1:F4,0,FALSE)', '#VALUE!'], ['=VLOOKUP("BANANA",B1:C4,2,FALSE)', '7'], ['=VLOOKUP("ch*",B1:C4,2,FALSE)', true], ['=VLOOKUP(3,E:F,2,FALSE)', 'three'],
  ['=HLOOKUP(2,{1,2,3;"a","b","c"},2,FALSE)', 'b'], ['=HLOOKUP(2.5,{1,2,3;"a","b","c"},2)', 'b'], ['=MATCH(5,E1:E4,0)', 3], ['=MATCH(4,E1:E4)', 2], ['=MATCH(4,E1:E4,1)', 2], ['=MATCH(0,E1:E4,1)', '#N/A'],
  ['=MATCH(4,{7,5,3,1},-1)', 2], ['=MATCH("cherry",B1:B4,0)', 3], ['=MATCH("b*",B1:B4,0)', 2], ['=MATCH(6,E1:E4,0)', '#N/A'], ['=INDEX(A1:A5,3)', 30], ['=INDEX(E1:F4,2,2)', 'three'], ['=INDEX(E1:F4,5,1)', '#REF!'],
  ['=INDEX({1,2,3},2)', 2], ['=SUM(INDEX(E1:F4,0,1))', 16], ['=INDEX(A1:A5,MATCH("cherry",B1:B5,0))', 30], ['=XLOOKUP(5,E1:E4,F1:F4)', 'five'], ['=XLOOKUP(6,E1:E4,F1:F4)', '#N/A'], ['=XLOOKUP(6,E1:E4,F1:F4,"none")', 'none'],
  ['=XLOOKUP(6,E1:E4,F1:F4,,-1)', 'five'], ['=XLOOKUP(6,E1:E4,F1:F4,,1)', 'seven'], ['=XLOOKUP("apple",B1:B4,A1:A4,,0,-1)', 40], ['=XLOOKUP("c*",B1:B4,A1:A4,,2)', 30], ['=XMATCH(7,E1:E4)', 4],
  ['=LOOKUP(4,E1:E4,F1:F4)', 'three'], ['=LOOKUP(4,E1:F4)', 'three'], ['=SUM(OFFSET(A1,1,0,3,1))', 90], ['=OFFSET(A1,2,0)', 30], ['=OFFSET(A1,-1,0)', '#REF!'], ['=INDIRECT("A"&2)', 20], ['=SUM(INDIRECT("A1:A3"))', 60],
  ['=INDIRECT("Sheet1!A5")', 50], ['=INDIRECT("zzz!!")', '#REF!'], ['=ROW(A7)', 7], ['=COLUMN(C1)', 3], ['=ROW()', 99], ['=COLUMN()', 26], ['=ROWS(A1:C5)', 5], ['=COLUMNS(A1:C5)', 3], ['=ROWS(A:A)', 1048576],
  ['=ADDRESS(1,1)', '$A$1'], ['=ADDRESS(2,3,4)', 'C2'], ['=ADDRESS(1,1,1,TRUE,"My Sheet")', "'My Sheet'!$A$1"], ['=HYPERLINK("http://x","label")', 'label'], ['=HYPERLINK("http://x")', 'http://x'],
  // ---- 数组（取左上角或聚合）
  ['=SUM(SEQUENCE(4))', 10], ['=SUM(SEQUENCE(2,3,10,5))', 135], ['=INDEX(SORT({3;1;2}),1)', 1], ['=INDEX(SORT({3;1;2},1,-1),1)', 3], ['=SUM(FILTER(A1:A5,A1:A5>25))', 120], ['=FILTER(A1:A5,A1:A5>99)', '#N/A'],
  ['=FILTER(A1:A5,A1:A5>99,"none")', 'none'], ['=ROWS(UNIQUE(B1:B4))', 3], ['=COLUMNS(TRANSPOSE(A1:A5))', 5], ['=INDEX(TRANSPOSE({1,2;3,4}),1,2)', 3], ['=SUM(A1:A5*2)', 300], ['=SUM(IF(A1:A5>20,1,0))', 3],
  ['=INDEX(SORTBY(B1:B3,A1:A3,-1),1)', 'cherry'], ['=SUM({1,2,3}+{10;20})', 102], ['=COLUMNS(TEXTSPLIT("a,b,c",","))', 3], ['=SUM(LEN(B1:B4))', 22], ['=SEQUENCE(0)', '#VALUE!'], ['=SUM(SEQUENCE(1000,1000))', 500000500000],
  // ---- 日期（1900 系统）
  ['=DATE(1900,1,1)', 1], ['=DATE(1900,2,28)', 59], ['=DATE(1900,2,29)', 60], ['=DATE(1900,3,1)', 61], ['=DATE(2024,1,15)', 45306], ['=DATE(2024,2,29)', 45351], ['=DATE(2023,13,1)', 45292], ['=DATE(2024,3,0)', 45351],
  ['=DATE(124,1,1)', 45292], ['=DATE(10000,1,1)', '#NUM!'], ['=DATE(9999,12,31)', 2958465], ['=YEAR(45306)', 2024], ['=MONTH(45306)', 1], ['=DAY(45306)', 15], ['=DAY(60)', 29], ['=MONTH(60)', 2], ['=YEAR(1)', 1900], ['=DAY(0)', 0],
  ['=YEAR(-1)', '#NUM!'], ['=WEEKDAY(1)', 1], ['=WEEKDAY(45306)', 2], ['=WEEKDAY(45306,2)', 1], ['=WEEKDAY(45306,3)', 0], ['=WEEKDAY(61)', 5], ['=HOUR(0.75)', 18], ['=MINUTE(0.5104166667)', 15], ['=SECOND(1/86400*59)', 59],
  ['=TIME(12,0,0)', 0.5], ['=TIME(25,0,0)', 1 / 24], ['=EDATE(D1,1)', 45337], ['=EDATE(DATE(2024,1,31),1)', 45351], ['=EOMONTH(D1,0)', 45322], ['=EOMONTH(D1,1)', 45351], ['=EOMONTH(D1,-1)', 45291],
  ['=DAYS(D2,D1)', 45], ['=D2-D1', 45], ['=DATEDIF(D3,D2,"D")', 60], ['=DATEDIF(D3,D2,"M")', 1], ['=DATEDIF(DATE(2000,2,29),DATE(2024,2,28),"Y")', 23], ['=DATEDIF(D2,D1,"D")', '#NUM!'], ['=DATEDIF(D1,D2,"YM")', 1], ['=DATEDIF(D1,D2,"MD")', 14],
  ['=NETWORKDAYS(D1,D2)', 34], ['=NETWORKDAYS(DATE(2024,1,1),DATE(2024,1,7))', 5], ['=NETWORKDAYS(DATE(2024,1,1),DATE(2024,1,7),DATE(2024,1,1))', 4], ['=WORKDAY(DATE(2024,1,5),1)', 45299], ['=WORKDAY(DATE(2024,1,8),-1)', 45296],
  ['=WEEKNUM(D1)', 3], ['=WEEKNUM(DATE(2024,1,1))', 1], ['=ISOWEEKNUM(DATE(2024,1,1))', 1], ['=ISOWEEKNUM(DATE(2021,1,1))', 53], ['=DATEVALUE("2024-01-15")', 45306], ['=DATEVALUE("1/15/2024")', 45306], ['=DATEVALUE("x")', '#VALUE!'],
  ['=TIMEVALUE("6:00 PM")', 0.75], ['=TIMEVALUE("12:30")', 12.5 / 24], ['=TODAY()', 45458], ['=INT(NOW())', 45458], ['=ROUND(MOD(NOW(),1)*24,2)', 12.5], ['=YEARFRAC(DATE(2024,1,1),DATE(2024,7,1))', 0.5], ['=DAYS360(DATE(2024,1,1),DATE(2024,12,31))', 360],
  ['=YEAR(DATE(2024,12,31)+1)', 2025], ['=TEXT(DATE(1900,2,29),"yyyy-mm-dd")', '1900-02-29'], ['=TEXT(1,"yyyy-mm-dd dddd")', '1900-01-01 Sunday'], ['=TEXT(D1,"ddd")', 'Mon'],
  // ---- 财务
  ['=ROUND(PMT(0.05/12,60,10000),2)', -188.71], ['=ROUND(PMT(0,10,1000),2)', -100], ['=ROUND(PMT(0.1,2,1000,0,1),2)', -523.81], ['=ROUND(FV(0.06/12,120,-100),2)', 16387.93], ['=ROUND(PV(0.08/12,240,-500),2)', 59777.15],
  ['=ROUND(NPV(0.1,-10000,3000,4200,6800),2)', 1188.44], ['=ROUND(IRR(G1:G5),6)', 0.153221], ['=IRR({1,2,3})', '#NUM!'], ['=ROUND(NPER(0.01,-100,1000),4)', 10.5886], ['=ROUND(RATE(12,-100,1000),6)', 0.029229],
  ['=ROUND(IPMT(0.1,1,2,1000),2)', -100], ['=ROUND(PPMT(0.1,1,2,1000),2)', -476.19], ['=ROUND(IPMT(0.1,2,2,1000)+PPMT(0.1,2,2,1000),2)', -576.19], ['=SLN(10000,1000,5)', 1800], ['=SYD(10000,1000,5,1)', 3000], ['=ROUND(DDB(10000,1000,5,1),2)', 4000],
  ['=ROUND(MIRR({-100,60,60},0.1,0.1),6)', 0.122497],
];

test('函数总数 ≥ 120', () => { assert.ok(FUNCS.size >= 120, String(FUNCS.size)); });

test(`公式用例表（${CASES.length} 条）`, async (t) => {
  for (const [f, want] of CASES) {
    await t.test(f, () => {
      const got = b.calc(f);
      assert.ok(near(got, want), `${f} → ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`);
    });
  }
});
