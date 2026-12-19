# StrataDB —— 常用任务。只需要 Rust 工具链（>= 1.89）；e2e 另需 Node 和本机已安装的 Playwright。
CARGO ?= cargo
BIN := target/release/stratadb

.PHONY: all build test test-quick lint fmt e2e bench check clean docker help

all: build

help:
	@echo "make build       编译发布版二进制 ($(BIN))"
	@echo "make test        全部单元测试与集成测试（含崩溃、规模、压力测试，约 3 分钟）"
	@echo "make test-quick  缩短随机测试与崩溃测试的轮数"
	@echo "make lint        格式检查 + clippy（没有 clippy 时退化为把警告当错误编译）"
	@echo "make e2e         浏览器端到端测试（没有 Playwright 时自动跳过）"
	@echo "make check       lint + test + e2e"
	@echo "make bench       启动临时服务端并压测三种落盘策略"
	@echo "make docker      构建容器镜像"

build:
	$(CARGO) build --release

test:
	$(CARGO) test

test-quick:
	STRATADB_MODEL_OPS=20000 STRATADB_CRASH_ROUNDS=6 $(CARGO) test

lint:
	@if $(CARGO) fmt --version >/dev/null 2>&1; then $(CARGO) fmt --check; else echo "未安装 rustfmt，跳过格式检查"; fi
	@if $(CARGO) clippy --version >/dev/null 2>&1; then \
		$(CARGO) clippy --all-targets -- -D warnings; \
	else \
		echo "未安装 clippy，改为把警告当错误编译"; \
		RUSTFLAGS="-D warnings" $(CARGO) build --all-targets; \
	fi

fmt:
	$(CARGO) fmt

e2e: build
	node --test test/e2e.test.js

check: lint test e2e

bench: build
	sh scripts/bench.sh

docker:
	docker build -t stratadb .

clean:
	$(CARGO) clean
