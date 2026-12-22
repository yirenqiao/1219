# Lumen 构建脚本：只依赖 C11 编译器、libc / POSIX 与 GNU make
CC ?= cc
PREFIX ?= /usr/local
WARN := -std=c11 -Wall -Wextra -Wpedantic -Werror
DEFS := -D_XOPEN_SOURCE=700
CFLAGS ?= -O2
LDLIBS := -lm

SRCS := $(wildcard src/*.c)
HDRS := $(wildcard src/*.h)
WEB := $(sort $(wildcard web/*) $(wildcard examples/*.lm) $(wildcard examples/*.json) $(wildcard examples/lib/*.lm))
OBJS := $(patsubst src/%.c,build/release/%.o,$(SRCS)) build/release/web_assets.o
ASAN_OBJS := $(patsubst src/%.c,build/asan/%.o,$(SRCS)) build/asan/web_assets.o
ASAN_FLAGS := -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -fno-omit-frame-pointer
LIB_SRCS := $(filter-out src/main.c,$(SRCS))
FUZZ_OBJS := $(patsubst src/%.c,build/asan/%.o,$(LIB_SRCS)) build/asan/web_assets.o

.PHONY: all build test e2e asan fuzz valgrind bench clean install uninstall embed-demo

all: build

build: lumen

lumen: $(OBJS)
	$(CC) $(CFLAGS) -o $@ $(OBJS) $(LDLIBS)

build/release/%.o: src/%.c $(HDRS)
	@mkdir -p build/release
	$(CC) $(WARN) $(DEFS) $(CFLAGS) -DNDEBUG -c -o $@ $<

build/release/web_assets.o: build/web_assets.c
	@mkdir -p build/release
	$(CC) $(WARN) $(DEFS) $(CFLAGS) -Isrc -c -o $@ $<

# 把 web/ 下的文件嵌入二进制
build/embed: tools/embed.c
	@mkdir -p build
	$(CC) $(WARN) $(DEFS) -O1 -o $@ $<

build/web_assets.c: build/embed $(WEB)
	build/embed web examples:/examples > $@

build/asan/%.o: src/%.c $(HDRS)
	@mkdir -p build/asan
	$(CC) $(WARN) $(DEFS) $(ASAN_FLAGS) -c -o $@ $<

build/asan/web_assets.o: build/web_assets.c
	@mkdir -p build/asan
	$(CC) $(WARN) $(DEFS) $(ASAN_FLAGS) -Isrc -c -o $@ $<

build/asan/lumen: $(ASAN_OBJS)
	$(CC) $(ASAN_FLAGS) -o $@ $(ASAN_OBJS) $(LDLIBS)

build/fuzz: tools/fuzz.c $(FUZZ_OBJS)
	$(CC) $(WARN) $(DEFS) $(ASAN_FLAGS) -Isrc -o $@ tools/fuzz.c $(FUZZ_OBJS) $(LDLIBS)

LIB_OBJS := $(patsubst src/%.c,build/release/%.o,$(LIB_SRCS)) build/release/web_assets.o

build/unit_tests: tools/unit_test.c $(LIB_OBJS)
	$(CC) $(WARN) $(DEFS) $(CFLAGS) -Isrc -o $@ tools/unit_test.c $(LIB_OBJS) $(LDLIBS)

build/asan/unit_tests: tools/unit_test.c $(FUZZ_OBJS)
	$(CC) $(WARN) $(DEFS) $(ASAN_FLAGS) -Isrc -o $@ tools/unit_test.c $(FUZZ_OBJS) $(LDLIBS)

# 嵌入示例：把解释器链接进自己的 C 程序
build/embed_demo: examples/embedding/host.c $(LIB_OBJS)
	$(CC) $(WARN) $(DEFS) $(CFLAGS) -Isrc -o $@ examples/embedding/host.c $(LIB_OBJS) $(LDLIBS)

embed-demo: build/embed_demo
	build/embed_demo

# 全部测试：正常模式 + GC 压力模式
test: lumen build/unit_tests build/embed_demo
	sh tests/run.sh ./lumen
	@if command -v node > /dev/null 2>&1; then node tests/web_unit.test.js && node tests/server.test.js ./lumen; else echo "node not found: skipping web/server tests"; fi

# AddressSanitizer + UndefinedBehaviorSanitizer 下跑全部测试
asan: build/asan/lumen build/asan/unit_tests
	ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 build/asan/unit_tests > /dev/null
	ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 SKIP_C_UNIT=1 sh tests/run.sh build/asan/lumen
	@if command -v node > /dev/null 2>&1; then ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 node tests/server.test.js build/asan/lumen; else echo "node not found: skipping server tests"; fi

# 模糊测试（ASan 构建）；可用 FUZZ_ITERS 与 FUZZ_SEED 调整
FUZZ_ITERS ?= 20000
FUZZ_SEED ?= 1
fuzz: build/fuzz
	ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 build/fuzz $(FUZZ_ITERS) $(FUZZ_SEED) tests examples

valgrind: lumen
	sh tests/valgrind.sh ./lumen

e2e: lumen
	sh tests/e2e.sh

bench: lumen
	sh bench/run.sh

install: lumen
	install -d $(DESTDIR)$(PREFIX)/bin
	install -m 755 lumen $(DESTDIR)$(PREFIX)/bin/lumen

uninstall:
	rm -f $(DESTDIR)$(PREFIX)/bin/lumen

clean:
	rm -rf build lumen
