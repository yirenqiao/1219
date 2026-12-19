import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    """测试绝不触碰真实的 ~/.paperlens，也不受外部语言 / 论文库环境变量影响。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for name in ("PAPERLENS_LIBRARY", "PAPERLENS_LANG", "PAPERLENS_DEBUG"):
        monkeypatch.delenv(name, raising=False)
    from paperlens import cli, i18n

    cli._notice_shown = False
    i18n.set_lang("zh")
    yield home
    i18n.set_lang("zh")
