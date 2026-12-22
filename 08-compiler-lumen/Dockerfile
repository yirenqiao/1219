# 多阶段构建：第一阶段编译，第二阶段只带运行所需的二进制，并以非 root 用户运行
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev make \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Makefile ./
COPY src ./src
COPY tools ./tools
COPY web ./web
COPY examples ./examples
RUN make build CFLAGS="-O2"

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --create-home --home-dir /home/lumen lumen
COPY --from=build /src/lumen /usr/local/bin/lumen
COPY --from=build /src/examples /usr/share/lumen/examples
USER lumen
WORKDIR /home/lumen
ENV LUMEN_LANG=zh
EXPOSE 3900
# 容器内需要监听 0.0.0.0，宿主机上再决定是否对外暴露端口
CMD ["lumen", "serve", "--host", "0.0.0.0", "--port", "3900"]
