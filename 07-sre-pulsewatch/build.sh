#!/usr/bin/env bash
# PulseWatch 构建脚本：只用 JDK 自带的 javac 和 jar，不需要 Maven / Gradle。
# 用法：./build.sh [build|test|clean]
set -euo pipefail
cd "$(dirname "$0")"

JAVAC_FLAGS=(-Xlint:all -Werror -encoding UTF-8 --release 21)

build() {
  rm -rf build/classes
  mkdir -p build/classes
  # shellcheck disable=SC2046
  javac "${JAVAC_FLAGS[@]}" -d build/classes $(find src/main/java -name '*.java' | sort)
  cp -R src/main/resources/. build/classes/
  printf 'Main-Class: pulsewatch.Main\nImplementation-Title: PulseWatch\n' > build/manifest.mf
  jar --create --file build/pulsewatch.jar --manifest build/manifest.mf -C build/classes .
  echo "built build/pulsewatch.jar"
}

test_all() {
  build
  rm -rf build/test-classes build/test-tmp
  mkdir -p build/test-classes build/test-tmp
  # shellcheck disable=SC2046
  javac "${JAVAC_FLAGS[@]}" -cp build/classes -d build/test-classes $(find src/test/java -name '*.java' | sort)
  java -Dstdout.encoding=UTF-8 -Dpulsewatch.pbkdf2.iterations=2000 -Dsun.net.httpserver.maxReqTime=3 -Dpulsewatch.quiet=true -Dpulsewatch.test.tmp=build/test-tmp \
       -Dpulsewatch.src=src -cp build/classes:build/test-classes pulsewatch.test.TestRunner "$@"
}

case "${1:-build}" in
  build) build ;;
  test) shift; test_all "$@" ;;
  clean) rm -rf build data e2e/.tmp ;;
  *) echo "usage: $0 [build|test|clean]" >&2; exit 64 ;;
esac
