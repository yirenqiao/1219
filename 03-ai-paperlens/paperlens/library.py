"""论文库：数据模型、校验、读写（原子写入 + 文件锁）与路径解析。

论文库就是一个 JSON 文件：论文对象的数组，字段为 id title authors year venue abstract cites，
另有可选的 doi、url；其余未知字段会原样保留。
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

from .i18n import t
from .text import STOPWORDS, normalize

BUILTIN_CORPUS = Path(__file__).resolve().parent / "data" / "papers.json"
DEFAULT_CORPUS = BUILTIN_CORPUS  # 兼容旧名称
ENV_LIBRARY = "PAPERLENS_LIBRARY"
MAX_LIBRARY_BYTES = 256 * 1024 * 1024

# id 会出现在 [id] 引用、XML 属性、URL 与 BibTeX 键里：不允许空白、括号、引号、逗号、斜杠等
ID_PATTERN = re.compile(r"[^\W_][\w.:+\-]{0,79}")
_KNOWN = ("id", "title", "authors", "year", "venue", "abstract", "cites", "doi", "url")


class LibraryError(ValueError):
    """论文库相关的、面向用户的错误（消息已本地化）。"""


@dataclass
class Paper:
    id: str
    title: str
    authors: list[str]
    year: int | None
    venue: str
    abstract: str
    cites: list[str] = field(default_factory=list)
    doi: str = ""
    url: str = ""
    extra: dict = field(default_factory=dict, repr=False, compare=False)

    @property
    def text(self) -> str:
        return f"{self.title}. {self.abstract}"

    @property
    def first_author(self) -> str:
        return self.authors[0] if self.authors else t("out.anonymous")

    @property
    def year_text(self) -> str:
        return str(self.year) if self.year is not None else t("out.no_year")

    @property
    def label(self) -> str:
        return f"{self.first_author} ({self.year_text}) {self.title}"

    def to_dict(self) -> dict:
        row = {"id": self.id, "title": self.title, "authors": list(self.authors), "year": self.year,
               "venue": self.venue, "cites": list(self.cites), "abstract": self.abstract}
        if self.doi:
            row["doi"] = self.doi
        if self.url:
            row["url"] = self.url
        for key, value in self.extra.items():
            row.setdefault(key, value)
        return row


# ---------------------------------------------------------------- 校验

def _clean(value, where: str, name: str) -> str:
    if value is None:
        return ""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str):
        raise LibraryError(t("err.field_type", where=where, field=name))
    return " ".join(strip_control(value).split())


def strip_control(text: str) -> str:
    """去掉控制字符（保留换行与制表符）：论文字段会直接打印到终端，不能夹带 ESC 等转义序列。"""
    if text.isprintable():
        return text
    return "".join(ch for ch in text if ch in "\n\t" or unicodedata.category(ch) not in ("Cc", "Cf", "Cs", "Co", "Cn")
                   or ch in "\u200d\u200c")


def parse_year(value, where: str = "") -> int | None:
    """年份必须是整数（或可解析为整数的字符串）；缺省为 None。"""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, bool):
        raise LibraryError(t("err.year", where=where, value=value))
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, str) and re.fullmatch(r"[+-]?\d{1,6}", value.strip()):
        value = int(value.strip())
    if not isinstance(value, int):
        raise LibraryError(t("err.year", where=where, value=value))
    if not 1 <= value <= 9999:
        raise LibraryError(t("err.year_range", where=where, value=value))
    return value


def _str_list(value, where: str, name: str, split: str | None = None) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        value = re.split(split, value) if split else [value]
    if not isinstance(value, (list, tuple)):
        raise LibraryError(t("err.field_type", where=where, field=name))
    out = []
    for item in value:
        item = _clean(item, where, name)
        if item and item not in out:
            out.append(item)
    return out


def valid_id(value: str) -> bool:
    return bool(ID_PATTERN.fullmatch(value))


def paper_from_dict(row, where: str = "") -> Paper:
    """把一条原始记录校验并转换为 Paper。where 用于在错误消息里定位（如「第 3 条」）。"""
    if not isinstance(row, dict):
        raise LibraryError(t("err.not_object", where=where))
    pid = _clean(row.get("id"), where, "id")
    if not pid:
        raise LibraryError(t("err.no_id", where=where))
    if not valid_id(pid):
        raise LibraryError(t("err.bad_id", where=where, id=pid[:80]))
    where = where or f"[{pid}]"
    title = _clean(row.get("title"), where, "title")
    if not title:
        raise LibraryError(t("err.no_title", where=where))
    abstract = row.get("abstract")
    if abstract is not None and not isinstance(abstract, str):
        raise LibraryError(t("err.field_type", where=where, field="abstract"))
    cites = _str_list(row.get("cites"), where, "cites", r"[,;\s]+")
    return Paper(
        id=pid, title=title,
        authors=_str_list(row.get("authors"), where, "authors", r"\s*;\s*|\s+and\s+"),
        year=parse_year(row.get("year"), where),
        venue=_clean(row.get("venue"), where, "venue"),
        abstract=strip_control((abstract or "").replace("\r\n", "\n").replace("\r", "\n")).strip(),
        cites=cites,
        doi=_clean(row.get("doi"), where, "doi"), url=_clean(row.get("url"), where, "url"),
        extra={k: v for k, v in row.items() if k not in _KNOWN},
    )


def papers_from_rows(rows) -> list[Paper]:
    if isinstance(rows, dict) and isinstance(rows.get("papers"), list):
        rows = rows["papers"]
    if not isinstance(rows, list):
        raise LibraryError(t("err.not_list"))
    papers, seen = [], set()
    for n, row in enumerate(rows, 1):
        paper = paper_from_dict(row, t("err.where", n=n))
        if paper.id in seen:
            raise LibraryError(t("err.duplicate_id", id=paper.id))
        seen.add(paper.id)
        papers.append(paper)
    return papers


# ---------------------------------------------------------------- 读写

def read_text(path: Path) -> str:
    """读取文本文件：UTF-8（容忍 BOM）；统一换行符。"""
    data = Path(path).read_bytes()
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as err:
        raise LibraryError(t("err.encoding", path=path)) from err
    return text.replace("\r\n", "\n").replace("\r", "\n")


def load_corpus(path: str | Path = BUILTIN_CORPUS) -> list[Paper]:
    """读取并校验论文库。指向库外 id 的引用会保留，由图计算时忽略。"""
    path = Path(path)
    try:
        if path.stat().st_size > MAX_LIBRARY_BYTES:
            raise LibraryError(t("err.too_large", path=path))
        text = read_text(path)
    except FileNotFoundError as err:
        raise LibraryError(t("err.no_file", path=path)) from err
    except IsADirectoryError as err:
        raise LibraryError(t("err.is_dir", path=path)) from err
    except PermissionError as err:
        raise LibraryError(t("err.permission", path=path)) from err
    if not text.strip():
        return []
    try:
        rows = json.loads(text)
    except (json.JSONDecodeError, RecursionError) as err:
        raise LibraryError(t("err.bad_json", path=path, detail=err)) from err
    return papers_from_rows(rows)


def atomic_write(path: Path, text: str) -> None:
    """先写同目录临时文件并落盘，再 os.replace 覆盖：任何时刻读到的都是完整文件。
    新文件的权限遵循 umask（与普通方式创建的文件一致）；覆盖已有文件时沿用原权限。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        if path.exists():
            with contextlib.suppress(OSError):
                os.chmod(tmp, path.stat().st_mode & 0o777)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def dump_papers(papers: list[Paper]) -> str:
    return json.dumps([p.to_dict() for p in papers], ensure_ascii=False, indent=1) + "\n"


def save_corpus(path: Path, papers: list[Paper]) -> None:
    atomic_write(path, dump_papers(papers))


@contextlib.contextmanager
def locked(path: Path):
    """跨进程互斥锁（<库文件>.lock）：保证并发的「读—改—写」不会互相覆盖。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(f"{path}.lock", "a+b") as fh:
        try:
            import fcntl
        except ImportError:  # Windows
            import msvcrt
            import time
            fh.seek(0)
            deadline = time.monotonic() + 30
            while True:
                try:
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(0.05)
            try:
                yield
            finally:
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(fh, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)


@contextlib.contextmanager
def edit(path: Path, create: bool = False):
    """在锁内读取论文库，交给调用方修改列表，正常退出时原子写回。"""
    path = Path(path)
    ensure_writable(path)
    if not create and not path.exists():      # 不为一个不存在的库创建目录和锁文件
        raise LibraryError(t("err.no_library", path=path))
    with locked(path):
        if path.exists():
            papers = load_corpus(path)
        elif create:
            papers = []
        else:
            raise LibraryError(t("err.no_library", path=path))
        yield papers
        ids = [p.id for p in papers]
        if len(set(ids)) != len(ids):
            dup = next(i for i in ids if ids.count(i) > 1)
            raise LibraryError(t("err.duplicate_id", id=dup))
        save_corpus(path, papers)


def ensure_writable(path: Path) -> None:
    try:
        if Path(path).resolve() == BUILTIN_CORPUS.resolve():
            raise LibraryError(t("err.builtin_readonly"))
    except OSError:
        pass
    if Path(path).is_dir():
        raise LibraryError(t("err.is_dir", path=path))


# ---------------------------------------------------------------- 路径

def user_library_path() -> Path:
    return Path.home() / ".paperlens" / "library.json"


def resolve(explicit: str | None = None) -> tuple[Path, str]:
    """返回 (路径, 来源)。来源：flag（--corpus）/ env / user（默认用户库）/ builtin（内置演示语料）。
    读操作在用户库不存在时退回内置语料；写操作使用 resolve_writable。"""
    if explicit:
        return Path(explicit).expanduser(), "flag"
    env = os.environ.get(ENV_LIBRARY, "").strip()
    if env:
        return Path(env).expanduser(), "env"
    user = user_library_path()
    if user.exists():
        return user, "user"
    return BUILTIN_CORPUS, "builtin"


def resolve_writable(explicit: str | None = None) -> Path:
    path, source = resolve(explicit)
    return user_library_path() if source == "builtin" else path


# ---------------------------------------------------------------- id 生成

def _slug(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    return re.sub(r"[^\w]+|_", "", normalize(text))


def make_id(title: str, authors: list[str], year: int | None, taken) -> str:
    """生成形如 vaswani2017attention 的 id；与已有 id 冲突时追加 -2、-3……"""
    surname = ""
    if authors:
        name = authors[0].split(",")[0] if "," in authors[0] else authors[0]
        parts = name.split()
        surname = _slug(parts[-1] if "," not in authors[0] and parts else name)
    word = ""
    for raw in re.findall(r"[^\W_]+", normalize(title)):
        if raw not in STOPWORDS:
            word = raw if raw.isascii() else raw[:4]
            break
    base = f"{surname[:20]}{year or ''}{word[:20]}" or "paper"
    if not valid_id(base):
        base = "paper"
    base = base[:60]
    candidate, n = base, 1
    while candidate in taken:
        n += 1
        candidate = f"{base}-{n}"
    return candidate


def sanitize_id(raw: str) -> str:
    """把外部键（如 BibTeX 的 DBLP:conf/nips/X17）整理成合法 id；无法整理时返回空串。"""
    cleaned = re.sub(r"[^\w.:+\-]+", "-", unicodedata.normalize("NFKC", raw.strip())).strip("-_.:+")
    cleaned = cleaned[:80]
    return cleaned if valid_id(cleaned) else ""
