// 生成日语版项目介绍 PDF：node docs/build_pdf.js
// 依赖预装的 Playwright（Chromium）把 HTML 打印成 A4 PDF。
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const projects = JSON.parse(fs.readFileSync(path.join(__dirname, 'projects.ja.json'), 'utf8'));
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const code = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const list = a => '<ul>' + a.map(x => `<li>${code(x)}</li>`).join('') + '</ul>';

const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>
@page { size: A4; margin: 16mm 15mm 16mm 15mm; }
body { font-family: "IPAGothic", "IPAゴシック", sans-serif; font-size: 10.5pt; line-height: 1.65; color: #111; }
h1 { font-size: 22pt; margin: 0 0 4mm; }
h2 { font-size: 15pt; margin: 0 0 1mm; border-bottom: 2px solid #111; padding-bottom: 1.5mm; }
h3 { font-size: 10.5pt; margin: 3.5mm 0 0.5mm; }
p { margin: 1mm 0; }
ul { margin: 0.5mm 0; padding-left: 5mm; }
li { margin: 0.3mm 0; }
code { font-family: "IPAGothic", monospace; background: #eee; padding: 0 1mm; font-size: 9.5pt; }
pre { font-family: "IPAGothic", monospace; background: #eee; padding: 2mm 3mm; font-size: 9pt; white-space: pre-wrap; word-break: break-all; margin: 1mm 0; }
table { border-collapse: collapse; width: 100%; font-size: 9.5pt; margin-top: 3mm; }
th, td { border: 1px solid #555; padding: 1.5mm 2mm; text-align: left; vertical-align: top; }
th { background: #ddd; }
.meta { color: #333; font-size: 9.5pt; margin-bottom: 2mm; }
.project { page-break-before: always; }
.lead { font-size: 11pt; }
.note { font-size: 9.5pt; color: #333; }
</style></head><body>
<h1>ソフトウェア作品集 ― プロジェクト紹介</h1>
<p class="meta">リポジトリ：yirenqiao/1219（ブランチ claude/festive-goldberg-vlyf4g）　作成日：2026年12月</p>
<p class="lead">コンピュータ業界の職種ごとに、実際に動く完成したソフトウェアを 1 本ずつ作成した作品集です。全 ${projects.length} 本に共通する方針は次のとおりです。</p>
${list([
  '外部ライブラリに依存しない：各言語の標準機能だけで実装しており、取得してすぐに実行・テストできます。',
  '3 言語対応：すべてのソフトで中国語・日本語・英語を切り替えられます。',
  'テスト済み：通常のテストに加えて、わざと壊そうとするテストを行い、見つかった不具合は修正して再発防止のテストを追加しました。',
  '限界も明記：各プロジェクトについて、未対応の点と確認できていない点を正直に記載しています。',
])}
<table><tr><th>#</th><th>分野</th><th>プロジェクト</th><th>言語</th><th>ひとことで言うと</th></tr>
${projects.map(p => `<tr><td>${p.no}</td><td>${esc(p.field)}</td><td>${esc(p.name)}</td><td>${esc(p.lang)}</td><td>${esc(p.oneLine)}</td></tr>`).join('\n')}
</table>
<p class="note">※ 性能の数値は開発時に 4 コアの仮想マシン上で測ったもので、実機では変わります。</p>
${projects.map(p => `<section class="project">
<h2>${p.no}　${esc(p.name)} ― ${esc(p.title)}</h2>
<p class="meta">分野：${esc(p.field)}　／　実装：${esc(p.stack)}　／　フォルダ：<code>${esc(p.dir)}</code></p>
<h3>概要</h3><p>${code(p.summary)}</p>
<h3>主な機能</h3>${list(p.features)}
<h3>起動方法</h3><pre>${esc(p.run)}</pre>${p.runNote ? `<p class="note">${code(p.runNote)}</p>` : ''}
<h3>言語の切り替え</h3><p>${code(p.i18n)}</p>
<h3>テスト結果</h3><p>${code(p.tests)}</p>
<h3>未対応・未確認の点</h3>${list(p.limits)}
</section>`).join('\n')}
</body></html>`;

(async () => {
  const out = path.join(__dirname, 'portfolio-ja.pdf');
  const b = await chromium.launch();
  const page = await b.newPage();
  await page.setContent(html, { waitUntil: 'load' });
  await page.pdf({
    path: out, format: 'A4', printBackground: true, displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate: '<div style="font-size:8pt;width:100%;text-align:center;font-family:IPAGothic"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    margin: { top: '16mm', bottom: '16mm', left: '15mm', right: '15mm' },
  });
  await b.close();
  console.log('wrote', out);
})();
