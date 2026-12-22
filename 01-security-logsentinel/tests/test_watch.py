"""watch：跟随增长的文件、截断与轮转、半行、Ctrl-C 干净退出。"""
import io
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from helpers import line, run_cli
from logsentinel import i18n
from logsentinel.detectors import Engine
from logsentinel.parser import MAX_LINE_BYTES
from logsentinel.watch import follow, format_alert, run_watch

ROOT = Path(__file__).resolve().parents[1]
ATTACK = "/?x=${jndi:ldap://e/a}"


class Watcher:
    """在后台线程里跑 run_watch，测试线程往文件里写内容并等待输出。"""

    def __init__(self, path, **kw):
        self.out, self.err, self.stop = io.StringIO(), io.StringIO(), threading.Event()
        self.stats = None
        kw.setdefault("interval", 0.02)
        self.thread = threading.Thread(target=self._run, args=(str(path),), kwargs=kw, daemon=True)
        self.thread.start()
        self.wait(lambda: self.err.getvalue() != "")

    def _run(self, path, **kw):
        self.stats = run_watch(path, Engine(store_alerts=False), out=self.out, err=self.err, stop=self.stop, **kw)

    def wait(self, condition, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.01)
        raise AssertionError(f"timed out; out={self.out.getvalue()!r} err={self.err.getvalue()!r}")

    def lines(self):
        return self.out.getvalue().splitlines()

    def finish(self):
        self.stop.set()
        self.thread.join(5)
        assert not self.thread.is_alive()
        return self.stats


def append(path, *rows, newline=True):
    with open(path, "ab") as fh:
        fh.write("\n".join(rows).encode() + (b"\n" if newline else b""))


def test_watch_prints_only_new_alerts_and_stops_cleanly(tmp_path):
    i18n.set_lang("en")
    log = tmp_path / "access.log"
    append(log, line("/.env", status=404, ip="9.9.9.9"))                 # 启动前已有的内容不应输出
    w = Watcher(log)
    time.sleep(0.1)
    assert w.lines() == []
    append(log, line("/"), line(ATTACK, ip="203.0.113.7"), "garbage")
    w.wait(lambda: len(w.lines()) == 1)
    row = w.lines()[0]
    assert "[critical] RCE-002 Log4Shell (CVE-2021-44228) | 203.0.113.7 | ${jndi:" in row and row.startswith("2026-12-01 09:00:00+0000")
    stats = w.finish()
    assert stats == {"lines": 3, "unparsed": 1, "alerts": 1}
    assert "Watching" in w.err.getvalue() and "Stopped: 3 lines processed (1 unparsable), 1 alerts printed." in w.err.getvalue()


def test_watch_from_start_and_partial_lines(tmp_path):
    log = tmp_path / "access.log"
    append(log, line("/.env", status=404))
    w = Watcher(log, from_start=True)
    w.wait(lambda: len(w.lines()) == 1)
    row = line("/p?id=1%20UNION%20SELECT%201")
    append(log, row[:40], newline=False)                                  # 只写了半行
    time.sleep(0.15)
    assert len(w.lines()) == 1
    append(log, row[40:])
    w.wait(lambda: len(w.lines()) == 2)
    assert "SQLI-001" in w.lines()[1]
    w.finish()


def test_watch_survives_truncation_and_rename_rotation(tmp_path):
    log = tmp_path / "access.log"
    append(log, *[line("/") for _ in range(50)])
    w = Watcher(log)
    append(log, line("/.env", status=404))
    w.wait(lambda: len(w.lines()) == 1)
    with open(log, "wb"):                                                  # copytruncate
        pass
    time.sleep(0.1)
    append(log, line("/.git/config", status=404))
    w.wait(lambda: len(w.lines()) == 2)
    os.rename(log, tmp_path / "access.log.1")                              # 改名 + 新建
    time.sleep(0.1)                                                        # 文件暂时不存在时不能崩
    append(tmp_path / "access.log.1", line("/wp-config.php", status=404))  # 轮转瞬间写进旧文件的行也要读到
    append(log, line("/backup.sql", status=404))
    w.wait(lambda: len(w.lines()) == 4)
    evidence = " ".join(w.lines())
    for needle in ("/.env", "/.git/config", "/wp-config.php", "/backup.sql"):
        assert needle in evidence
    assert w.finish()["lines"] == 4


def test_watch_behavior_alerts_min_severity_and_json_output(tmp_path):
    log = tmp_path / "access.log"
    log.write_bytes(b"")
    w = Watcher(log, min_severity="high", output_format="json")
    rows = [line("/api/login", method="POST", status=401, ts=f"01/Dec/2026:09:00:{i:02d} +0000") for i in range(10)]
    append(log, line("/.env", status=404), *rows)                          # PROBE-001 是 medium，被过滤
    w.wait(lambda: len(w.lines()) == 1)
    alert = json.loads(w.lines()[0])
    assert alert["rule_id"] == "BRUTE-001" and alert["severity"] == "high" and alert["count"] == 8
    assert w.finish()["alerts"] == 1


def test_watch_skips_oversized_lines(tmp_path):
    log = tmp_path / "access.log"
    log.write_bytes(b"")
    w = Watcher(log)
    with open(log, "ab") as fh:
        fh.write(b"A" * (2 * MAX_LINE_BYTES + 5) + b"\n")
    append(log, line(ATTACK))
    w.wait(lambda: len(w.lines()) == 1)
    assert w.finish()["lines"] == 1


def test_follow_generator_closes_its_file(tmp_path):
    log = tmp_path / "a.log"
    log.write_bytes(b"one\ntwo\n")
    stop = threading.Event()
    gen = follow(str(log), 0.01, from_start=True, stop=stop)
    assert [next(gen), next(gen)] == [b"one\n", b"two\n"]
    stop.set()
    assert list(gen) == []


def test_watch_alert_text_is_localized_and_has_no_raw_control_characters(tmp_path):
    from logsentinel.detectors import analyze
    from logsentinel.parser import parse_lines
    for lang, word in (("zh", "[严重]"), ("ja", "[緊急]"), ("en", "[critical]")):
        i18n.set_lang(lang)
        alert = analyze(parse_lines([line(ATTACK)])).alerts[0]
        assert word in format_alert(alert) and "\x1b" not in format_alert(alert)
        assert "\x1b[1;31m" in format_alert(alert, color=True)


def test_watch_cli_errors(tmp_path):
    code, _, err = run_cli("watch", tmp_path / "nope.log", "--lang", "en")
    assert code == 3 and "file not found" in err
    import gzip
    with gzip.open(tmp_path / "a.gz", "wb") as fh:
        fh.write(b"x\n")
    code, _, err = run_cli("watch", tmp_path / "a.gz", "--lang", "en")
    assert code == 3 and "cannot follow a compressed file" in err
    code, _, err = run_cli("watch", tmp_path / "a.gz", "--interval", "0", "--lang", "en")
    assert code == 64


def test_watch_stdin_reads_until_eof():
    code, out, err = run_cli("watch", "-", "--lang", "en", stdin=(line(ATTACK) + "\n" + line("/") + "\n").encode())
    assert code == 0 and "RCE-002" in out and "2 lines processed" in err


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
def test_watch_subprocess_exits_cleanly_on_signal(tmp_path, sig):
    log = tmp_path / "access.log"
    log.write_bytes(b"")
    proc = subprocess.Popen([sys.executable, "-u", "-m", "logsentinel", "watch", str(log), "--interval", "0.05", "--lang", "en"],
                            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert "Watching" in proc.stderr.readline()
        append(log, line(ATTACK, ip="203.0.113.99"))
        assert "203.0.113.99" in proc.stdout.readline()
        proc.send_signal(sig)
        out, err = proc.communicate(timeout=10)
    finally:
        if proc.poll() is None:
            proc.kill()
    assert proc.returncode == 0 and "Stopped: 1 lines processed" in err and "Traceback" not in err


@pytest.mark.parametrize("from_start", [True, False])
def test_copytruncate_regrows_before_next_poll(tmp_path, from_start):
    log = tmp_path / "access.log"
    log.write_bytes(b"old1\nold2\n")
    stream = follow(str(log), interval=0.01, from_start=from_start)
    try:
        if from_start:
            assert [next(stream), next(stream)] == [b"old1\n", b"old2\n"]
        log.write_bytes(b"new1\nnew2\nnew3\n")
        assert next(stream) == b"new1\n"
        assert next(stream) == b"new2\n"
        assert next(stream) == b"new3\n"
    finally:
        stream.close()
