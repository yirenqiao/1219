// Service Worker：预缓存全部静态资源，使应用可完全离线加载与运行。
// 策略：缓存优先 + 后台更新（stale-while-revalidate）；只处理同源 GET 请求，绝不请求第三方地址。
const CACHE = 'gridcraft-v2';
const ASSETS = [
  './', 'index.html', 'manifest.webmanifest',
  'css/app.css', 'css/print.css', 'css/print-portrait.css', 'css/print-landscape.css',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
  'src/main.js', 'src/worker.js',
  'src/i18n/index.js', 'src/i18n/zh.js', 'src/i18n/ja.js', 'src/i18n/en.js',
  'src/ui/actions.js', 'src/ui/app.js', 'src/ui/chartlayer.js', 'src/ui/clipboard.js', 'src/ui/dialogs.js', 'src/ui/dom.js', 'src/ui/editor.js', 'src/ui/grid.js', 'src/ui/menus.js', 'src/ui/storage.js', 'src/ui/welcome.js',
  'src/core/chart.js', 'src/core/commands.js', 'src/core/csv.js', 'src/core/datatools.js', 'src/core/dates.js', 'src/core/docformat.js', 'src/core/fill.js', 'src/core/history.js', 'src/core/htmltable.js', 'src/core/layout.js', 'src/core/locale.js',
  'src/core/model.js', 'src/core/numfmt.js', 'src/core/parseinput.js', 'src/core/refadjust.js', 'src/core/refs.js', 'src/core/templates.js', 'src/core/values.js', 'src/core/xlsx.js', 'src/core/xml.js', 'src/core/zip.js',
  'src/core/formula/engine.js', 'src/core/formula/eval.js', 'src/core/formula/lexer.js', 'src/core/formula/parser.js',
  'src/core/formula/functions/index.js', 'src/core/formula/functions/util.js', 'src/core/formula/functions/math.js', 'src/core/formula/functions/stat.js', 'src/core/formula/functions/text.js',
  'src/core/formula/functions/logic.js', 'src/core/formula/functions/lookup.js', 'src/core/formula/functions/datefn.js', 'src/core/formula/functions/fin.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await cache.match('index.html') : undefined);
    const refresh = fetch(req).then((res) => { if (res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {}); return res; });
    if (cached) { refresh.catch(() => {}); return cached; }
    return refresh.catch(() => new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } }));
  })());
});
