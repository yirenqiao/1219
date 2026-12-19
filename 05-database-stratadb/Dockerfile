# 多阶段构建：第一阶段编译，第二阶段只带编译好的二进制，以非 root 用户运行。
FROM rust:1.89-slim AS build
WORKDIR /src
COPY Cargo.toml rustfmt.toml ./
COPY src ./src
COPY web ./web
# 没有任何第三方依赖，所以构建不需要联网
RUN cargo build --release --offline && strip target/release/stratadb

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin stratadb \
    && mkdir -p /data /backups && chown stratadb:stratadb /data /backups && chmod 700 /data /backups
COPY --from=build /src/target/release/stratadb /usr/local/bin/stratadb
USER stratadb
WORKDIR /data
VOLUME ["/data", "/backups"]
EXPOSE 6380 6381
# 容器里必须监听 0.0.0.0，所以必须通过 STRATADB_REQUIREPASS 提供至少 12 个字符的口令，否则拒绝启动。
ENV STRATADB_DIR=/data \
    STRATADB_BACKUP_DIR=/backups \
    STRATADB_BIND=0.0.0.0 \
    STRATADB_ADMIN_BIND=0.0.0.0 \
    STRATADB_LANG=zh
# 健康检查：用环境变量里的口令发一个 PING（口令只写在配置文件里时请自行覆盖这条检查）
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD STRATADB_PASSWORD="$STRATADB_REQUIREPASS" stratadb cli -p "${STRATADB_PORT:-6380}" PING >/dev/null 2>&1 || exit 1
STOPSIGNAL SIGTERM
ENTRYPOINT ["stratadb"]
CMD ["server"]
