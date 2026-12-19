# FlowForge 构建脚本。只需要 Go 1.24+；端到端测试另需本机可用的 Node 与 Playwright（没有则自动跳过）。
BINARY  ?= flowforge
VERSION ?= 1.0.0
LDFLAGS := -s -w -X flowforge/internal/cli.Version=$(VERSION)

.PHONY: all build test test-short lint fmt e2e check clean run docker

all: lint test build

build: ## 编译单文件二进制（界面已内嵌）
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o $(BINARY) .

test: ## 单元测试与集成测试（开启竞态检测）
	go test -race ./...

test-short: ## 跳过耗时用例（1 GB 输出、需要编译二进制的集成测试等）
	go test -race -short ./...

lint: ## 静态检查
	go vet ./...
	@test -z "$$(gofmt -l .)" || { echo "以下文件需要 gofmt:"; gofmt -l .; exit 1; }

fmt:
	gofmt -w .

e2e: ## 浏览器端到端测试（Playwright 不可用时全部跳过）
	node --test test/e2e.test.js

check: lint test e2e ## 提交前的完整检查

run: build ## 用示例工作流启动
	./$(BINARY) server --workflows examples

docker: ## 构建容器镜像
	docker build -t flowforge:$(VERSION) --build-arg VERSION=$(VERSION) .

clean:
	rm -f $(BINARY)
