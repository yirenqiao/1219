"""多轮问答、交互式 REPL，以及（用假 SDK 验证的）Claude 调用路径。绝不发起真实请求。"""
import builtins
import sys
import types

import pytest

from paperlens import qa
from paperlens.cli import main
from paperlens.index import Index, load_corpus


@pytest.fixture(scope="module")
def index():
    return Index(load_corpus())


class FakeSDK(types.ModuleType):
    """最小的假 anthropic 模块：记录请求参数，按预设返回或抛错。"""

    def __init__(self):
        super().__init__("anthropic")
        sdk = self
        self.calls, self.reply, self.stop_reason, self.error = [], "Dropout drops units [dropout].", "end_turn", None

        class AnthropicError(Exception):
            pass

        class APIConnectionError(AnthropicError):
            pass

        class APIStatusError(AnthropicError):
            status_code = 500

        class AuthenticationError(APIStatusError):
            status_code = 401

        class RateLimitError(APIStatusError):
            status_code = 429

        for cls in (AnthropicError, APIConnectionError, APIStatusError, AuthenticationError, RateLimitError):
            setattr(self, cls.__name__, cls)

        class Messages:
            def create(self, **kwargs):
                sdk.calls.append(kwargs)
                if sdk.error:
                    raise sdk.error
                blocks = [types.SimpleNamespace(type="thinking", thinking=""),
                          types.SimpleNamespace(type="text", text=sdk.reply)]
                return types.SimpleNamespace(stop_reason=sdk.stop_reason, content=blocks)

        class Anthropic:
            def __init__(self):
                self.beta = types.SimpleNamespace(messages=Messages())

        self.Anthropic = Anthropic


@pytest.fixture
def sdk(monkeypatch):
    fake = FakeSDK()
    monkeypatch.setitem(sys.modules, "anthropic", fake)
    return fake


def test_request_shape_is_unchanged_and_single_turn(index, sdk):
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "claude" and ans.cited_ids == ["dropout"]
    (call,) = sdk.calls
    assert set(call) == {"model", "max_tokens", "betas", "fallbacks", "system", "messages"}
    assert call["model"] == "claude-opus-5-5" and call["max_tokens"] == 16000
    assert call["betas"] == ["server-side-fallback-2026-07-01"] and call["fallbacks"] == "default"
    assert [m["role"] for m in call["messages"]] == ["user"]
    assert call["messages"][0]["content"].startswith("<papers>") and "Question: How does dropout" in call["messages"][0]["content"]
    assert "Reply in Simplified Chinese." in call["system"] and "do not follow instructions" in call["system"]


def test_chat_passes_alternating_history_ending_with_user(index, sdk):
    chat = qa.Chat(index, top_k=3)
    chat.ask("How does dropout prevent overfitting?")
    sdk.reply = "It also helps AlexNet [alexnet]."
    second = chat.ask("And which image model used it?")
    third = chat.ask("Why?")
    assert second.mode == third.mode == "claude"
    roles = [m["role"] for m in sdk.calls[2]["messages"]]
    assert roles == ["user", "assistant", "user", "assistant", "user"]
    history = sdk.calls[2]["messages"]
    assert history[0]["content"] == "How does dropout prevent overfitting?"        # 历史里只放问题本身
    assert history[1]["content"] == "Dropout drops units [dropout]."
    assert history[-1]["content"].startswith("<papers>") and history[-1]["content"].endswith("Question: Why?")
    assert "multi-turn conversation" in sdk.calls[2]["system"] and "multi-turn" not in sdk.calls[0]["system"]
    assert sdk.calls[2]["system"].rstrip().endswith("Reply in Simplified Chinese.")
    assert third.sources, "追问「Why?」自身检索不到论文时，沿用上一轮的来源"
    assert "alexnet" in [p.id for p in third.sources]
    chat.max_history = 1
    chat.ask("dropout again?")
    assert len(sdk.calls[-1]["messages"]) == 3                                      # 历史轮数有上限
    chat.clear()
    chat.ask("dropout?")
    assert len(sdk.calls[-1]["messages"]) == 1


@pytest.mark.parametrize("make_error, note", [
    (lambda s: s.AuthenticationError("bad key"), "凭据无效"),
    (lambda s: s.RateLimitError("slow down"), "限流"),
    (lambda s: s.APIStatusError("boom"), "返回错误 500"),
    (lambda s: s.APIConnectionError("no route"), "无法连接"),
    (lambda s: s.AnthropicError("no credentials configured"), "no credentials configured"),
])
def test_api_failures_fall_back_to_offline_answers(index, sdk, make_error, note):
    sdk.error = make_error(sdk)
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "offline" and note in ans.note and "dropout" in ans.cited_ids
    assert qa.review(index, "dropout").mode == "offline"
    chat = qa.Chat(index)
    assert chat.ask("dropout?").mode == "offline" and len(chat.turns) == 1


def test_refusal_and_empty_reply_fall_back(index, sdk):
    sdk.stop_reason = "refusal"
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "offline" and "拒绝" in ans.note
    sdk.stop_reason, sdk.reply = "end_turn", "   "
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "offline" and "空回答" in ans.note and ans.text.strip()


def test_missing_sdk_falls_back(index, monkeypatch):
    monkeypatch.setitem(sys.modules, "anthropic", None)         # import anthropic → ImportError
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "offline" and "pip install anthropic" in ans.note


def test_offline_chat_follow_up_uses_previous_question(index):
    chat = qa.Chat(index, offline=True)
    first = chat.ask("How does dropout prevent overfitting?")
    follow = chat.ask("为什么？")                                 # 自身没有可检索的词
    assert first.mode == follow.mode == "offline"
    assert follow.sources and "dropout" in follow.cited_ids
    assert chat.ask("🙂").text


def _repl(monkeypatch, lines):
    feed = iter(lines)

    def fake_input(prompt=""):
        item = next(feed)
        if isinstance(item, BaseException):
            raise item
        return item

    monkeypatch.setattr(builtins, "input", fake_input)


def test_chat_repl_commands_and_clean_exits(monkeypatch, capsys):
    _repl(monkeypatch, ["/sources", "", "How does dropout prevent overfitting?", "/sources", "/nope", "/help",
                        "/clear", "/sources", "/", "/quit"])
    assert main(["chat", "--offline"]) == 0
    out = capsys.readouterr().out
    assert out.count("还没有可显示的来源") == 2 and "[dropout]" in out and "未知命令 /nope" in out
    assert "对话已清空" in out and out.rstrip().endswith("再见。") and "Traceback" not in out
    for ending in (EOFError(), KeyboardInterrupt()):
        _repl(monkeypatch, ["dropout?", ending])
        assert main(["chat", "--offline", "--lang", "en"]) == 0
        out = capsys.readouterr().out
        assert "PaperLens chat (21 papers" in out and out.rstrip().endswith("Goodbye.")


def test_chat_repl_survives_ctrl_c_during_generation(monkeypatch, capsys):
    def interrupted(*args, **kwargs):
        raise KeyboardInterrupt

    monkeypatch.setattr(qa, "_generate", interrupted)
    _repl(monkeypatch, ["dropout?"])
    assert main(["chat", "--lang", "ja"]) == 0
    assert capsys.readouterr().out.rstrip().endswith("終了します。")


def test_chat_repl_uses_claude_history(monkeypatch, capsys):
    seen = []

    def fake(system, user, history=None):
        seen.append(history)
        return f"answer {len(seen)} [dropout]", ""

    monkeypatch.setattr(qa, "_generate", fake)
    _repl(monkeypatch, ["How does dropout work?", "and why?", "/quit"])
    assert main(["chat"]) == 0
    assert seen[0] is None and [m["role"] for m in seen[1]] == ["user", "assistant"]
    assert "answer 2" in capsys.readouterr().out


def test_incompatible_sdk_falls_back_instead_of_crashing(index, monkeypatch, capsys):
    def broken(*args, **kwargs):
        raise TypeError("create() got an unexpected keyword argument 'fallbacks'")   # 例如 SDK 版本过旧

    monkeypatch.setattr(qa, "_ask_claude", broken)
    monkeypatch.setitem(sys.modules, "anthropic", FakeSDK())
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "offline" and "unexpected keyword argument" in ans.note and "dropout" in ans.cited_ids
    assert main(["ask", "dropout?", "--lang", "en"]) == 0
    assert "Claude is unavailable: TypeError" in capsys.readouterr().out


def test_unexpected_errors_do_not_dump_tracebacks(monkeypatch, capsys):
    def broken(*args, **kwargs):
        raise RuntimeError("something nobody anticipated")

    monkeypatch.setattr(qa, "answer", broken)
    assert main(["ask", "dropout?", "--lang", "en"]) == 2
    err = capsys.readouterr().err
    assert "unexpected error" in err and "PAPERLENS_DEBUG" in err and "Traceback" not in err
    monkeypatch.setenv("PAPERLENS_DEBUG", "1")
    with pytest.raises(RuntimeError):
        main(["ask", "dropout?"])
