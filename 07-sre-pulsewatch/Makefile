# PulseWatch —— 只依赖 JDK 21（javac / jar）。e2e 额外需要 Node.js 和已安装的 Playwright。
.PHONY: build test e2e run demo clean

build:
	./build.sh build

test:
	./build.sh test

e2e: build
	node e2e/e2e.test.js

run: build
	java -jar build/pulsewatch.jar serve

demo: build
	java -jar build/pulsewatch.jar serve --demo

clean:
	./build.sh clean
