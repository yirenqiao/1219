# 多阶段构建：第一阶段编译出静态二进制（界面和时区数据都已内嵌），第二阶段只带运行任务所需的最小环境。
FROM golang:1.24-alpine AS build
ARG VERSION=1.0.0
WORKDIR /src
COPY go.mod ./
COPY main.go ./
COPY internal ./internal
COPY web ./web
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X flowforge/internal/cli.Version=${VERSION}" -o /out/flowforge .

FROM alpine:3.21
# tini 作为 1 号进程负责转发信号并回收孤儿进程；curl 等工具供 shell 任务使用，可按需增减
RUN apk add --no-cache tini ca-certificates curl \
    && addgroup -S flowforge && adduser -S -G flowforge -h /home/flowforge flowforge \
    && mkdir -p /data /workflows && chown flowforge:flowforge /data /workflows
COPY --from=build /out/flowforge /usr/local/bin/flowforge
COPY --chown=flowforge:flowforge examples /workflows

# 容器内必须监听所有地址才能被端口映射访问，因此必须通过 -e FLOWFORGE_TOKEN=... 显式提供令牌，否则拒绝启动
ENV FLOWFORGE_ADDR=0.0.0.0:3500 \
    FLOWFORGE_DATA=/data \
    FLOWFORGE_WORKFLOWS=/workflows \
    FLOWFORGE_LANG=zh
USER flowforge
WORKDIR /workflows
VOLUME ["/data", "/workflows"]
EXPOSE 3500

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3500/api/health || exit 1

ENTRYPOINT ["/sbin/tini", "--", "flowforge"]
CMD ["server"]
