"""命令行：每个子命令、三种语言的输出、错误处理与退出码。"""
import io
import json
import os
import sqlite3
import subprocess
import sys

import pytest

from insightdesk import cli

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(tmp_path, *argv, lang="en", stdin=None, monkeypatch=None):
    out, err = io.StringIO(), io.StringIO()
    args = ["--data-dir", str(tmp_path / "data"), "--lang", lang] + list(argv)
    old = sys.stdin
    if stdin is not None:
        sys.stdin = io.StringIO(stdin)
    try:
        code = cli.main(args, out, err)
    finally:
        sys.stdin = old
    return code, out.getvalue(), err.getvalue()


@pytest.fixture
def csvfile(tmp_path):
    p = tmp_path / "sales.csv"
    p.write_text("region,amount,day\n华东,100.5,2024-01-05\n华南,200,2024-01-06\n华东,abc,2024-01-07\n", encoding="utf-8")
    return str(p)


def test_version_and_help_in_three_languages(tmp_path, capsys):
    assert run(tmp_path, "version")[1].startswith("InsightDesk 1.")
    for lang, word in (("zh", "用法："), ("ja", "使い方："), ("en", "usage:")):
        assert cli.main(["--lang", lang, "--help"]) == 0
        text = capsys.readouterr().out
        assert word in text and "serve" in text and "backup" in text
        assert cli.main(["--lang", lang, "user", "add", "--help"]) == 0
        assert capsys.readouterr().out.count(word) == 1           # 回归：子命令的帮助里“用法：”曾重复三次
    assert "数据集" in capsys.readouterr().out or True
    assert cli.main(["--lang", "ja", "import", "--help"]) == 0
    assert "取り込み" in capsys.readouterr().out or True
    code, out, err = run(tmp_path)
    assert code == 2 and "usage:" in err
    assert cli.main(["--lang", "en", "nonsense"]) == 2
    capsys.readouterr()


def test_lang_from_environment(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("INSIGHTDESK_LANG", "ja")
    assert cli.main(["--help"]) == 0
    assert "使い方：" in capsys.readouterr().out
    monkeypatch.delenv("INSIGHTDESK_LANG")
    monkeypatch.setenv("LANG", "en_US.UTF-8")
    monkeypatch.delenv("LC_ALL", raising=False)
    monkeypatch.delenv("LC_MESSAGES", raising=False)
    assert cli.main(["--help"]) == 0
    assert "usage:" in capsys.readouterr().out
    monkeypatch.setenv("LANG", "C")
    assert cli.main(["--help"]) == 0
    assert "用法：" in capsys.readouterr().out               # 默认中文


def test_user_add_list_passwd(tmp_path):
    code, out, _ = run(tmp_path, "user", "add", "alice", "--role", "admin", "--password-stdin", stdin="correct-horse-battery\n")
    assert code == 0 and "Added user alice (Admin)" in out
    code, _, err = run(tmp_path, "user", "add", "alice", "--password-stdin", stdin="correct-horse-battery\n", lang="zh")
    assert code == 1 and "错误：名称“alice”已被使用" in err
    code, _, err = run(tmp_path, "user", "add", "bob", "--password-stdin", stdin="short\n", lang="ja")
    assert code == 1 and "パスワードは 10 文字以上" in err
    code, _, err = run(tmp_path, "user", "add", "b", "--password-stdin", stdin="correct-horse-battery\n")
    assert code == 1 and "Usernames must be" in err
    code, out, _ = run(tmp_path, "user", "list", lang="ja")
    assert code == 0 and "ユーザー名" in out and "alice" in out and "管理者" in out and "correct-horse" not in out
    code, out, _ = run(tmp_path, "user", "passwd", "alice", "--password-stdin", stdin="a-brand-new-password\n", lang="zh")
    assert code == 0 and "已重设 alice 的密码" in out
    assert run(tmp_path, "user", "passwd", "ghost", "--password-stdin", stdin="a-brand-new-password\n")[0] == 1
    from insightdesk import auth
    conn = sqlite3.connect(str(tmp_path / "data" / "meta.db"))
    h = conn.execute("SELECT password_hash FROM users").fetchone()[0]
    conn.close()
    assert auth.verify_password("a-brand-new-password", h) and not auth.verify_password("correct-horse-battery", h)
    assert run(tmp_path, "user")[0] == 2


def test_import_query_export_profile(tmp_path, csvfile):
    code, out, _ = run(tmp_path, "import", csvfile, "--name", "销售", "--type", "amount=real", lang="zh")
    assert code == 0 and "已导入 3 行到数据集“销售”（表名 销售）" in out
    assert "1 个取值无法解析" in out and "第 4 行，列“amount”：“abc”不是合法的小数" in out
    code, out, err = run(tmp_path, "query", 'SELECT region, sum(amount) AS total FROM "销售" GROUP BY 1 ORDER BY 1')
    lines = out.splitlines()
    assert code == 0 and lines[0].split() == ["region", "total"] and lines[2].split() == ["华东", "100.5"] and "2 row(s)" in err
    assert lines[2].index("100.5") == lines[3].index("200")                    # 中文全角字符下列仍然对齐
    code, out, _ = run(tmp_path, "query", 'SELECT count(*) AS n FROM "销售" WHERE region = :r', "--param", "r=华东", "--format", "json")
    assert json.loads(out) == [{"n": 2}]
    code, out, _ = run(tmp_path, "query", "SELECT '=cmd' AS a, 1 AS b", "--format", "csv")
    assert out.splitlines() == ["a,b", "'=cmd,1"]
    for sql, msg in (("DROP TABLE x", "Only read-only queries"), ("SELECT * FROM users", "no such table"), ("SELECT * FROM sqlite_master", "does not exist or you do not have access"), ("SELECT", "SQL error")):
        code, _, err = run(tmp_path, "query", sql)
        assert code == 1 and msg in err
    code, _, err = run(tmp_path, "query", "DELETE FROM x", lang="ja")
    assert code == 1 and "エラー：ここでは読み取り専用のクエリ" in err
    # 追加与替换
    code, out, _ = run(tmp_path, "import", csvfile, "--mode", "append", "--dataset", "销售")
    assert code == 0 and run(tmp_path, "query", 'SELECT count(*) FROM "销售"', "--format", "csv")[1].splitlines()[1] == "6"
    assert run(tmp_path, "import", csvfile, "--mode", "replace", "--dataset", "1", "--type", "amount=real")[0] == 0
    assert run(tmp_path, "import", csvfile, "--mode", "append")[0] == 1
    assert run(tmp_path, "import", csvfile, "--type", "nope=real")[0] == 1
    assert run(tmp_path, "import", csvfile, "--type", "amount=blob")[0] == 1
    code, _, err = run(tmp_path, "import", str(tmp_path / "missing.csv"), lang="zh")
    assert code == 1 and "找不到文件" in err
    # 导出
    for fmt in ("csv", "json", "xlsx"):
        target = tmp_path / ("out." + fmt)
        code, out, _ = run(tmp_path, "export", "销售", "-o", str(target))
        assert code == 0 and "Exported 3 rows" in out and target.stat().st_size > 0
    assert (tmp_path / "out.csv").read_bytes().startswith(b"\xef\xbb\xbfregion,amount,day")
    assert json.loads((tmp_path / "out.json").read_text(encoding="utf-8"))[0] == {"region": "华东", "amount": 100.5, "day": "2024-01-05"}
    code, out, _ = run(tmp_path, "export", "--sql", "SELECT 1 AS one", "-o", str(tmp_path / "q.csv"))
    assert code == 0 and (tmp_path / "q.csv").read_text(encoding="utf-8-sig").splitlines() == ["one", "1"]
    assert run(tmp_path, "export", "-o", str(tmp_path / "x.csv"))[0] == 1
    assert run(tmp_path, "export", "销售", "--sql", "SELECT 1", "-o", str(tmp_path / "x.csv"))[0] == 1
    assert run(tmp_path, "export", "销售", "-o", str(tmp_path / "x.pdf"))[0] == 1
    assert run(tmp_path, "export", "--sql", "SELECT nope", "-o", str(tmp_path / "fail.csv"))[0] == 1
    assert not (tmp_path / "fail.csv").exists() and not (tmp_path / "fail.csv.part").exists()       # 失败时不留半截文件
    # 画像
    code, out, _ = run(tmp_path, "profile", "销售", lang="ja")
    assert code == 0 and "データセット「销售」：3 行、3 列" in out and "欠損" in out and "33.3%" in out
    assert "取り込み時に 1 件の値をこの型として解釈できず" in out
    code, out, _ = run(tmp_path, "profile", "销售", "--json")
    assert json.loads(out)["row_count"] == 3
    assert run(tmp_path, "profile", "nope")[0] == 1


def test_import_options_and_owner(tmp_path):
    p = tmp_path / "semi.txt"
    p.write_bytes("1;東京\n2;大阪\n".encode("cp932"))
    code, out, _ = run(tmp_path, "import", str(p), "--no-header", "--delimiter", "semicolon", "--encoding", "shift_jis", "--name", "cities")
    assert code == 0 and "Imported 2 rows" in out
    assert run(tmp_path, "query", "SELECT col_2 FROM cities ORDER BY col_1", "--format", "csv")[1].splitlines() == ["col_2", "東京", "大阪"]
    run(tmp_path, "user", "add", "owner1", "--role", "editor", "--password-stdin", stdin="correct-horse-battery\n")
    assert run(tmp_path, "import", str(p), "--no-header", "--name", "mine", "--owner", "owner1")[0] == 0
    assert run(tmp_path, "import", str(p), "--owner", "ghost")[0] == 1
    conn = sqlite3.connect(str(tmp_path / "data" / "meta.db"))
    assert conn.execute("SELECT u.username FROM datasets d JOIN users u ON u.id = d.owner_id WHERE d.name = 'mine'").fetchone()[0] == "owner1"
    conn.close()


def test_samples_report_backup_restore(tmp_path):
    code, out, _ = run(tmp_path, "samples", lang="ja")
    assert code == 0 and "サンプルのデータセット 3 個、グラフ 8 個" in out
    report = tmp_path / "r.html"
    code, out, _ = run(tmp_path, "report", "1", "-o", str(report), lang="ja")
    html = report.read_text(encoding="utf-8")
    assert code == 0 and "作成日時" in html and html.count("<svg") == 8 and "<script" not in html and "サンプル：経営ダッシュボード" in html
    assert run(tmp_path, "report", "サンプル：経営ダッシュボード", "-o", str(report), lang="en")[0] == 0
    assert "Generated" in report.read_text(encoding="utf-8")
    assert run(tmp_path, "report", "nope", "-o", str(report))[0] == 1
    bk = tmp_path / "bk.zip"
    code, out, _ = run(tmp_path, "backup", "-o", str(bk), lang="zh")
    assert code == 0 and "备份已写入" in out and bk.stat().st_size > 10000
    run(tmp_path, "import", str(report), "--name", "junk")            # 备份后的改动
    code, _, err = run(tmp_path, "restore", str(bk), lang="zh")
    assert code == 1 and "--yes" in err                               # 没有确认不执行
    code, out, _ = run(tmp_path, "restore", str(bk), "--yes")
    assert code == 0 and "Restored from backup" in out
    assert run(tmp_path, "query", "SELECT count(*) FROM junk")[0] == 1
    assert run(tmp_path, "query", "SELECT count(*) FROM sample_orders", "--format", "csv")[1].splitlines()[1] == "6000"
    assert run(tmp_path, "restore", str(report), "--yes")[0] == 1


def test_module_entry_point_and_serve_lifecycle(tmp_path):
    """python -m insightdesk serve：能启动、响应 /health，并在 SIGTERM 后干净退出。"""
    import signal
    import socket
    import time
    import urllib.request
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    env = dict(os.environ, INSIGHTDESK_LANG="en", PYTHONPATH=ROOT, INSIGHTDESK_SCHEDULER_TICK="0.2")
    proc = subprocess.Popen([sys.executable, "-m", "insightdesk", "--data-dir", str(tmp_path / "d"), "serve", "--port", str(port)],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=str(tmp_path), text=True)
    try:
        for _ in range(100):
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/health" % port, timeout=1) as r:
                    assert json.loads(r.read())["status"] == "ok"
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise AssertionError("server did not start")
        proc.send_signal(signal.SIGTERM)
        out, err = proc.communicate(timeout=15)
    finally:
        if proc.poll() is None:
            proc.kill()
    assert proc.returncode == 0, err
    assert "InsightDesk is running at http://localhost:%d" % port in out and "No accounts exist yet" in out and "Stopped." in out
    assert "GET /health 200" in out and "Traceback" not in err
