# InsightDesk：只依赖 Python 标准库，镜像里不需要安装任何第三方包。
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    INSIGHTDESK_DATA=/data \
    INSIGHTDESK_HOST=0.0.0.0 \
    INSIGHTDESK_PORT=8600

WORKDIR /app
COPY pyproject.toml README.md ./
COPY insightdesk ./insightdesk
RUN pip install --no-cache-dir --no-deps . \
    && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin insightdesk \
    && mkdir -p /data && chown insightdesk:insightdesk /data

# 以非 root 用户运行；数据（两个 SQLite 文件、上传暂存、报告）都在 /data 卷里
USER insightdesk
VOLUME ["/data"]
EXPOSE 8600

# 容器内监听 0.0.0.0，因此必须通过 INSIGHTDESK_ALLOWED_HOSTS 指明对外的域名，并放在 HTTPS 反向代理之后
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8600/health', timeout=4).status == 200 else 1)"

STOPSIGNAL SIGTERM
CMD ["insightdesk", "serve"]
