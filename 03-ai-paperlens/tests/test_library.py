"""论文库管理、导入导出与命令行脚本化输出。"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

from paperlens import bibtex, exchange, library
from paperlens.cli import main
from paperlens.index import Index, load_corpus
from paperlens.library import LibraryError, Paper

ROOT = Path(__file__).resolve().parents[1]


def run(*argv):
    return main(list(argv))


def lib(home) -> Path:
    return home / ".paperlens" / "library.json"


# ---------------------------------------------------------------- 路径解析与提示

def test_builtin_corpus_used_and_announced_once(isolated_home, capsys):
    assert run("list") == 0
    out = capsys.readouterr()
    assert "[lstm" in out.out and "内置演示语料" in out.err
    assert run("list") == 0
    assert "内置演示语料" not in capsys.readouterr().err        # 每个进程只提示一次
    assert not lib(isolated_home).exists()                    # 只读命令不会创建任何文件


def test_library_resolution_order(isolated_home, tmp_path, monkeypatch, capsys):
    env_lib, flag_lib = tmp_path / "env.json", tmp_path / "flag.json"
    env_lib.write_text('[{"id": "e1", "title": "Env paper"}]', encoding="utf-8")
    flag_lib.write_text('[{"id": "f1", "title": "Flag paper"}]', encoding="utf-8")
    assert run("init") == 0 and run("add", "--title", "User paper", "--id", "u1") == 0
    capsys.readouterr()
    assert run("list") == 0 and "[u1" in capsys.readouterr().out
    monkeypatch.setenv("PAPERLENS_LIBRARY", str(env_lib))
    assert run("list") == 0 and "[e1" in capsys.readouterr().out
    assert run("--corpus", str(flag_lib), "list") == 0 and "[f1" in capsys.readouterr().out
    assert run("list", "--corpus", str(flag_lib)) == 0 and "[f1" in capsys.readouterr().out   # 放在子命令后也可以
    assert run("--corpus", str(tmp_path / "missing.json"), "list") == 1
    assert "文件不存在" in capsys.readouterr().err


def test_init_add_remove_roundtrip(isolated_home, capsys):
    assert run("init") == 0
    assert run("init") == 1 and "已存在" in capsys.readouterr().err
    assert run("add", "--title", "Attention Is All You Need", "--authors", "A. Vaswani", "N. Shazeer",
               "--year", "2017", "--venue", "NeurIPS", "--abstract", "Self-attention replaces recurrence.") == 0
    assert "[vaswani2017attention]" in capsys.readouterr().out
    # 同名同年同作者：自动生成的 id 不冲突
    assert run("add", "--title", "Attention Is All You Need", "--authors", "A. Vaswani", "--year", "2017") == 0
    assert "[vaswani2017attention-2]" in capsys.readouterr().out
    assert run("add", "--title", "Follow-up", "--id", "follow_UP-1", "--cites", "vaswani2017attention,ghost") == 0
    assert "ghost" in capsys.readouterr().err                 # 指向库外的引用：保留并提示
    papers = load_corpus(lib(isolated_home))
    assert [p.id for p in papers] == ["vaswani2017attention", "vaswani2017attention-2", "follow_UP-1"]
    assert papers[2].cites == ["vaswani2017attention", "ghost"]
    assert run("remove", "vaswani2017attention") == 0
    assert "仍有 1 篇" in capsys.readouterr().err
    assert run("remove", "nope") == 1 and "nope" in capsys.readouterr().err
    assert len(load_corpus(lib(isolated_home))) == 2


def test_remove_without_a_library_has_no_side_effects(isolated_home, capsys):
    assert run("--lang", "en", "remove", "lstm") == 1
    assert "paperlens init" in capsys.readouterr().err
    assert not (isolated_home / ".paperlens").exists()         # 不留下空目录或锁文件


def test_add_creates_library_without_init(isolated_home, capsys):
    assert run("add", "--title", "First paper", "--authors", "张三", "--year", "2020") == 0
    err = capsys.readouterr().err
    assert "已创建论文库" in err and lib(isolated_home).exists()
    assert load_corpus(lib(isolated_home))[0].id == "张三2020first"


@pytest.mark.parametrize("argv, message", [
    (["add", "--title", "   "], "缺少标题"),
    (["add", "--title", "T", "--year", "20x7"], "年份必须是整数"),
    (["add", "--title", "T", "--year", "0"], "年份超出范围"),
    (["add", "--title", "T", "--id", "bad id"], "id 不合法"),
    (["add", "--title", "T", "--id", "a]b"], "id 不合法"),
    (["add", "--title", "T", "--id", "dup"], "论文 id 重复"),
    (["remove", "x"], "没有这些 id"),
])
def test_validation_errors_are_localized(isolated_home, capsys, argv, message):
    assert run("add", "--title", "Existing", "--id", "dup") == 0
    before = lib(isolated_home).read_text(encoding="utf-8")
    capsys.readouterr()
    assert run(*argv) == 1
    assert message in capsys.readouterr().err
    assert lib(isolated_home).read_text(encoding="utf-8") == before      # 出错时文件原样不动


def test_builtin_corpus_is_never_written(capsys):
    before = library.BUILTIN_CORPUS.read_bytes()
    assert run("--corpus", str(library.BUILTIN_CORPUS), "add", "--title", "X") == 1
    assert "只读" in capsys.readouterr().err
    assert run("--corpus", str(library.BUILTIN_CORPUS), "remove", "lstm") == 1
    assert run("--corpus", str(library.BUILTIN_CORPUS), "init", "--force") == 1
    assert run("export", "-o", str(library.BUILTIN_CORPUS)) == 1
    assert library.BUILTIN_CORPUS.read_bytes() == before


@pytest.mark.parametrize("content, message", [
    ("{not json", "不是合法的 JSON"),
    ('{"a": 1}', "JSON 数组"),
    ('[1, 2]', "不是一个对象"),
    ('[{"title": "no id"}]', "缺少 id"),
    ('[{"id": "a", "title": "A"}, {"id": "a", "title": "B"}]', "论文 id 重复: a"),
    ('[{"id": "a"}]', "缺少标题"),
    ('[{"id": "a", "title": "A", "year": "next year"}]', "年份必须是整数"),
    ('[{"id": "a", "title": "A", "year": 2020.5}]', "年份必须是整数"),
    ('[{"id": "a", "title": "A", "year": true}]', "年份必须是整数"),
    ('[{"id": "a", "title": "A", "authors": 5}]', "字段 authors"),
    ('[{"id": "a", "title": "A", "abstract": ["x"]}]', "字段 abstract"),
    ('[{"id": "a", "title": {"x": 1}}]', "字段 title"),
])
def test_malformed_library_files(tmp_path, capsys, content, message):
    path = tmp_path / "lib.json"
    path.write_text(content, encoding="utf-8")
    for command in (["list"], ["search", "x"], ["rank"], ["export"]):
        assert run("--corpus", str(path), *command) == 1
        assert message in capsys.readouterr().err


def test_library_tolerates_bom_missing_fields_and_unknown_keys(tmp_path):
    path = tmp_path / "lib.json"
    path.write_bytes(b"\xef\xbb\xbf" + json.dumps(
        [{"id": "a", "title": "Only a title", "tags": ["keep-me"], "year": "2019", "authors": "X; Y and Z"}]).encode())
    (paper,) = load_corpus(path)
    assert (paper.year, paper.authors, paper.abstract, paper.cites) == (2019, ["X", "Y", "Z"], "", [])
    library.save_corpus(path, [paper])
    assert json.loads(path.read_text(encoding="utf-8"))[0]["tags"] == ["keep-me"]     # 未知字段不丢
    path.write_bytes(b"\xff\xfe\x00bad")
    with pytest.raises(LibraryError, match="UTF-8"):
        load_corpus(path)
    path.write_text("", encoding="utf-8")
    assert load_corpus(path) == []
    with pytest.raises(LibraryError):
        load_corpus(tmp_path)                                  # 目录


def test_atomic_write_leaves_no_partial_file(tmp_path, monkeypatch):
    path = tmp_path / "store" / "lib.json"
    library.save_corpus(path, [Paper("a", "A", [], 2000, "", "")])
    before = path.read_bytes()

    def boom(*_):
        raise OSError("disk full")

    monkeypatch.setattr(library.os, "replace", boom)
    with pytest.raises(OSError):
        library.save_corpus(path, [Paper("b", "B", [], 2001, "", "")])
    assert path.read_bytes() == before
    assert [p.name for p in path.parent.iterdir()] == ["lib.json"]          # 临时文件已清理


def test_concurrent_adds_do_not_lose_papers(tmp_path):
    path = tmp_path / "lib.json"
    procs = [subprocess.Popen([sys.executable, "-m", "paperlens", "--corpus", str(path), "add", "--title",
                               f"Concurrent paper {i}", "--id", f"c{i}"], cwd=ROOT,
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) for i in range(12)]
    for proc in procs:
        assert proc.wait(timeout=60) == 0, proc.stderr.read().decode()
        proc.stderr.close()
    assert sorted(p.id for p in load_corpus(path)) == sorted(f"c{i}" for i in range(12))


# ---------------------------------------------------------------- BibTeX

BIB = r"""
% a stray comment line
@comment{ignored @article{nope, title = {No}} }
@string{nips = "Advances in " # {Neural Information Processing Systems}}
@InProceedings{vaswani2017attention,
  title     = {Attention Is {All} You Need: {\"U}ber na\"{\i}ve \'etudes \& 50\% more},
  author    = {Vaswani, Ashish and Shazeer, Noam and {Google Brain Team} and
               Sch{\"o}lkopf, Bernhard and others},
  booktitle = nips,
  year      = 2017
  abstract  = "A multi-line
               abstract with {nested {braces}} inside",
}
@article(lecun1998, title = "Gradient-Based Learning", author = "Yann LeCun", date = {1998-11-01},
  journal = {Proc. IEEE}, cites = {vaswani2017attention, missing-key})
@misc{DBLP:conf/nips/X17, title = {Key with slashes}, year = {in press}}
@article{notitle, author = {Nobody}}
"""


def test_bibtex_parsing_handles_real_world_syntax():
    papers: list[Paper] = []
    result = exchange.import_text(BIB, "bibtex", papers)
    by_id = {p.id: p for p in papers}
    v = by_id["vaswani2017attention"]
    assert v.title == "Attention Is All You Need: Über naïve études & 50% more"
    assert v.authors == ["Ashish Vaswani", "Noam Shazeer", "Google Brain Team", "Bernhard Schölkopf", "et al."]
    assert (v.year, v.venue) == (2017, "Advances in Neural Information Processing Systems")
    assert v.abstract == "A multi-line abstract with nested braces inside"
    lecun = by_id["lecun1998"]
    assert (lecun.year, lecun.venue, lecun.cites) == (1998, "Proc. IEEE", ["vaswani2017attention", "missing-key"])
    slashed = by_id["DBLP:conf-nips-X17"]                      # 键被整理成合法 id
    assert slashed.year is None and slashed.abstract == ""
    assert len(result.added) == 3 and len(result.skipped) == 1 and "缺少标题" in result.skipped[0]


def test_bibtex_malformed_input_is_contained():
    text = ("\ufeff@article{good1, title = {First}, year = 2001}\r\n"
            "@article{broken, title = {Unbalanced {brace},\r\n  year = {2002}\r\n"
            "@article{good2,\r\n  title = {Second}\r\n  author = {No Comma Here}\r\n  year = 2003,\r\n}\r\n"
            "@article{trailing, title = {Never closed")
    papers: list[Paper] = []
    result = exchange.import_text(text, "bibtex", papers)
    assert [p.id for p in papers] == ["good1", "good2"]
    assert papers[1].authors == ["No Comma Here"] and papers[1].year == 2003
    assert len(result.skipped) == 2 and all("无法解析" in s for s in result.skipped)
    for garbage in ("", "@", "@article", "@article{", "@article{,}", "}}}}{{{{", "@article{k, title = }",
                    "@string{x = }", '@article{k, title = "unterminated', "@article{k, = {v}}", "@@@{{{" * 500):
        entries, _ = bibtex.parse(garbage)
        assert isinstance(entries, list)                       # 任何输入都不抛异常


def test_bibtex_export_roundtrip_preserves_everything():
    tricky = Paper("smith-2020_x.v2", "100% {Braces} & under_scores \\ back~slash a--b $x$ #1",
                   ["Doe, Jane", "Research and Development Team", "李雷"], 2020, "J. of R&D",
                   "Abstract with } unbalanced { braces.\nSecond line.", ["other-1", "ghost"],
                   doi="10.1/x_y", url="https://example.org/a_b?c=1&d=2")
    plain = Paper("other-1", "No extras", [], None, "", "")
    text = exchange.export_text([tricky, plain], "bibtex")
    papers: list[Paper] = []
    result = exchange.import_text(text, "bibtex", papers)
    assert not result.skipped
    back = papers[0]
    assert (back.id, back.title, back.authors, back.year, back.venue, back.cites, back.doi, back.url) == (
        tricky.id, tricky.title, tricky.authors, 2020, tricky.venue, tricky.cites, tricky.doi, tricky.url)
    assert back.abstract == "Abstract with } unbalanced { braces. Second line."
    assert papers[1].year is None


def test_import_command_bibtex_non_utf8_and_conflicts(isolated_home, tmp_path, capsys):
    bib = tmp_path / "refs.bib"
    bib.write_bytes("@article{muller, title = {Gr\xfc\xdfe aus M\xfcnchen}, author = {M\xfcller, J.}, year = 2001}\n"
                    .encode("latin-1"))
    assert run("import", str(bib)) == 0
    out = capsys.readouterr()
    assert "新增 1 篇" in out.out and "latin-1" in out.err
    assert load_corpus(lib(isolated_home))[0].title == "Grüße aus München"
    assert run("import", str(bib)) == 1                        # 全部已存在 → 跳过，退出码非零
    assert "已存在" in capsys.readouterr().err
    assert run("import", str(bib), "--update", "--encoding", "latin-1") == 0
    assert "更新 1 篇" in capsys.readouterr().out
    assert run("import", str(bib), "--encoding", "no-such-codec") == 1
    assert run("import", str(tmp_path / "nope.bib")) == 1
    assert run("import", str(tmp_path / "refs.xyz")) == 1 and "--format" in capsys.readouterr().err
    sjis = tmp_path / "ja.bib"
    sjis.write_bytes("@article{ja1, title = {深層学習による画像認識}, year = 2020}".encode("shift_jis"))
    assert run("import", str(sjis), "--encoding", "shift_jis", "--dry-run") == 0
    assert "试运行" in capsys.readouterr().out
    assert len(load_corpus(lib(isolated_home))) == 1           # dry-run 不写入


def test_import_csv_with_quoted_newlines_and_bom(isolated_home, tmp_path, capsys):
    csv_file = tmp_path / "papers.csv"
    csv_file.write_bytes(
        b"\xef\xbb\xbfTitle,Author,Year,Journal,Abstract,Cites,Key\r\n"
        b'"A title, with comma","Smith, John; Doe, Jane",2019,"J. Tests","First line.\r\nSecond ""quoted"" line.",,k1\r\n'
        b"Second paper,A. One and B. Two,2020,,,k1 ghost,\r\n"
        b",,,,,,\r\n"
        b"Bad year,,soon,,,,k3\r\n")
    assert run("import", str(csv_file)) == 0
    out = capsys.readouterr()
    assert "新增 2 篇" in out.out and "跳过 1 条" in out.out and "CSV 第 5 行" in out.err
    first, second = load_corpus(lib(isolated_home))
    assert (first.id, first.title, first.authors, first.venue) == ("k1", "A title, with comma", ["Smith, John", "Doe, Jane"], "J. Tests")
    assert first.abstract == 'First line.\nSecond "quoted" line.'
    assert second.authors == ["A. One", "B. Two"] and second.cites == ["k1", "ghost"] and second.id == "one2020second"
    headless = tmp_path / "bad.csv"
    headless.write_text("just,some,cells\n1,2,3\n", encoding="utf-8")
    assert run("import", str(headless)) == 1 and "title" in capsys.readouterr().err


def test_import_json_and_export_formats(isolated_home, tmp_path, capsys):
    src = tmp_path / "in.json"
    src.write_text(json.dumps({"papers": [
        {"id": "a", "title": "Alpha <b>bold</b> | pipes_", "authors": ["A"], "year": 2001, "abstract": "x", "cites": ["b"]},
        {"title": "No id here", "authors": ["Zed, Q."], "year": 2002},
        {"id": "bad id!", "title": "Sanitized"},
        "not an object"]}), encoding="utf-8")
    assert run("import", str(src)) == 0
    capsys.readouterr()
    ids = [p.id for p in load_corpus(lib(isolated_home))]
    assert ids == ["a", "zed2002id", "bad-id"]
    for fmt, needle in (("json", '"id": "a"'), ("bibtex", "@article{a,"), ("markdown", "## Alpha \\<b\\>bold\\</b\\> \\| pipes\\_")):
        assert run("export", "--format", fmt) == 0
        assert needle in capsys.readouterr().out
    target = tmp_path / "out" / "library.md"                   # 目录不存在时自动创建；格式按扩展名推断
    assert run("export", "-o", str(target)) == 0
    assert target.read_text(encoding="utf-8").startswith("# 论文库")
    exported = tmp_path / "roundtrip.json"
    assert run("export", "-o", str(exported)) == 0
    assert [p.id for p in load_corpus(exported)] == ids


# ---------------------------------------------------------------- 脚本化输出

def test_json_output_for_every_reporting_command(capsys):
    def js(*argv):
        assert run(*argv) == 0
        return json.loads(capsys.readouterr().out)

    hits = js("search", "diffusion image synthesis", "-k", "2", "--json")
    assert hits["results"][0]["id"] == "ddpm" and len(hits["results"]) == 2 and "score" in hits["results"][0]
    shown = js("show", "rag", "--json")
    assert shown["similar"][0]["id"] == "dpr" and shown["key_points"] and shown["keywords"]
    assert {c["id"] for c in shown["cites"]} <= {p.id for p in load_corpus()}
    ranked = js("rank", "--json", "-n", "3")
    assert len(ranked) == 3 and ranked[0]["pagerank"] >= ranked[1]["pagerank"]
    topics = js("topics", "-k", "3", "--json")
    assert sum(t["size"] for t in topics) == 21
    report = js("eval", "--json")
    assert report["queries_used"] == 20 and report["metrics"]["bm25"]["recall@3"] >= 0.975
    assert report["metrics"]["bm25"]["mrr"] == 1.0
    ans = js("ask", "--offline", "--json", "How does dropout prevent overfitting?")
    assert ans["mode"] == "offline" and "dropout" in ans["cited"] and ans["sources"]
    assert js("review", "--offline", "--json", "attention")["sources"]
    assert js("info", "--json")["papers"] == 21
    assert len(js("list", "--json")) == 21


def test_graph_export_dot_and_html(tmp_path, capsys):
    evil = tmp_path / "evil.json"
    evil.write_text(json.dumps([
        {"id": "a", "title": 'Quote " and \\ backslash\nnewline </script><script>alert(1)</script>', "cites": ["b", "a", "zz"]},
        {"id": "b", "title": "<img src=x onerror=alert(1)>", "cites": ["a"]}]), encoding="utf-8")
    assert run("--corpus", str(evil), "graph") == 0
    dot = capsys.readouterr().out
    assert dot.startswith("digraph paperlens {") and '"a" -> "b";' in dot and '"b" -> "a";' in dot
    assert '"a" -> "a"' not in dot and "zz" not in dot         # 自引与库外引用不进图
    assert 'Quote \\" and \\\\ backslash newline' in dot
    out = tmp_path / "g.html"
    assert run("--corpus", str(evil), "--lang", "en", "graph", "-o", str(out)) == 0
    html = out.read_text(encoding="utf-8")
    assert "PaperLens citation graph" in html and "2 papers, 2 citations" in html
    assert "<img src=x" not in html and "</script><script>alert" not in html     # 数据以 \u003c 形式嵌入
    assert "innerHTML" not in html and "http://" not in html and "https://" not in html   # 自包含、无外链
    data = html.split('id="graph-data">')[1].split("</script>")[0]
    assert {n["id"] for n in json.loads(data)["nodes"]} == {"a", "b"}
    assert run("--lang", "en", "graph", "--format", "html", "--max-nodes", "5") == 0
    assert "showing the top 5 of 21 papers" in capsys.readouterr().out


def test_review_output_file(tmp_path, capsys):
    out = tmp_path / "review.md"
    assert run("review", "attention in machine translation", "--offline", "-o", str(out), "--lang", "ja") == 0
    text = out.read_text(encoding="utf-8")
    assert text.startswith("# 文献レビュー：attention in machine translation") and "## 参考文献" in text
    assert "[bahdanau]" in text and "オフライン抽出モード" in text
    assert capsys.readouterr().out == ""                        # 写文件时正文不再打印到标准输出


def test_version_and_localized_usage_errors(capsys):
    with pytest.raises(SystemExit) as exc:
        run("--version")
    assert exc.value.code == 0 and capsys.readouterr().out.startswith("paperlens ")
    for lang, words in (("zh", ("用法:", "必须是正整数")), ("ja", ("使い方:", "正の整数")), ("en", ("usage:", "positive integer"))):
        with pytest.raises(SystemExit) as exc:
            run("--lang", lang, "search", "x", "-k", "0")
        err = capsys.readouterr().err
        assert exc.value.code == 2 and all(w in err for w in words) and err.count(words[0]) == 1
    with pytest.raises(SystemExit):
        run("--lang", "ja", "search")
    assert "必須の引数がありません" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        run("--lang", "zh", "search", "x", "--method", "nope")
    assert "无效的取值" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        run("--lang", "en", "--help")
    assert "start the local web UI" in capsys.readouterr().out


def test_installed_entry_point_matches_pyproject():
    import tomllib
    meta = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8")) if sys.version_info >= (3, 11) else None
    if meta:
        assert meta["project"]["scripts"]["paperlens"] == "paperlens.cli:main"
        assert meta["project"]["dependencies"] == []
    out = subprocess.run([sys.executable, "-m", "paperlens", "--version"], cwd=ROOT, capture_output=True, text=True)
    assert out.returncode == 0 and out.stdout.strip().startswith("paperlens ")
