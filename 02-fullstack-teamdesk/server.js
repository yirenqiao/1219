'use strict';
const { createApp } = require('./src/app');

const port = Number(process.env.PORT) || 3000;
const secret = process.env.TEAMDESK_SECRET;
if (!secret) console.warn('[teamdesk] 未设置 TEAMDESK_SECRET，使用随机密钥（重启后登录态失效）');

const { server } = createApp({ dbPath: process.env.TEAMDESK_DB || 'teamdesk.db', secret });
server.listen(port, () => console.log(`[teamdesk] http://localhost:${port}`));
