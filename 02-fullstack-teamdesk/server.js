'use strict';
const { createApp } = require('./src/app');
const { loadConfig } = require('./src/config');

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  console.error(`[teamdesk] 配置错误：${err.message}`);
  process.exit(1);
}
config.warnings.forEach((w) => console.warn(`[teamdesk] ${w}`));

const app = createApp({
  dbPath: config.dbPath,
  secret: config.secret,
  allowSignup: config.allowSignup,
  trustProxy: config.trustProxy,
  log: config.accessLog ? console.log : null,
});

app.server.on('error', (err) => {
  console.error(`[teamdesk] 无法监听端口：${err.message}`);
  process.exit(1);
});
app.server.listen(config.port, config.host, () => {
  console.log(`[teamdesk] http://localhost:${app.server.address().port}`);
});

// 优雅停机：容器编排（SIGTERM）或 Ctrl+C（SIGINT）时先处理完进行中的请求再退出
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) process.exit(1); // 第二次信号：立即退出
    stopping = true;
    console.log(`[teamdesk] 收到 ${signal}，正在停止…`);
    app.close().then(() => {
      console.log('[teamdesk] 已停止');
      process.exit(0);
    });
  });
}
