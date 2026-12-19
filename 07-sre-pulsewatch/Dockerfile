# PulseWatch 镜像：多阶段构建，运行阶段只带 JRE，使用非 root 用户。
# 构建：docker build -t pulsewatch .
# 运行：docker run -d -p 127.0.0.1:3800:3800 -v pulsewatch-data:/data pulsewatch

FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY build.sh ./
COPY src ./src
RUN chmod +x build.sh && ./build.sh build

FROM eclipse-temurin:21-jre
RUN groupadd --system --gid 10001 pulsewatch \
 && useradd --system --uid 10001 --gid pulsewatch --home-dir /data --shell /usr/sbin/nologin pulsewatch \
 && mkdir -p /data && chown pulsewatch:pulsewatch /data
COPY --from=build /src/build/pulsewatch.jar /opt/pulsewatch/pulsewatch.jar
USER pulsewatch
WORKDIR /data
# 容器内必须监听 0.0.0.0 才能被端口映射访问；对外暴露范围由 docker run -p 决定（示例只映射到宿主机回环地址）
ENV PULSEWATCH_HOST=0.0.0.0 \
    PULSEWATCH_PORT=3800 \
    PULSEWATCH_DATA_DIR=/data \
    JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75"
EXPOSE 3800
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["java", "-cp", "/opt/pulsewatch/pulsewatch.jar", "pulsewatch.cli.HealthProbe"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["java", "-jar", "/opt/pulsewatch/pulsewatch.jar"]
CMD ["serve"]
