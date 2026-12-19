import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))


@pytest.fixture(autouse=True)
def _reset_language():
    """每个用例结束后把界面语言还原成中文，避免用例之间互相影响。"""
    from logsentinel import i18n
    yield
    i18n.set_lang("zh")
