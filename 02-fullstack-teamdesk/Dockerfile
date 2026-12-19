# TeamDesk 没有任何 npm 依赖，镜像里只需要 Node 运行时和源码。
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    TEAMDESK_DB=/data/teamdesk.db

WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY public ./public

# 数据库放在独立的卷里，以非 root 用户运行
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# 直接以 node 作为 1 号进程启动（不经过 npm），SIGTERM 才能送达并触发优雅停机
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
