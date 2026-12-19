"""统一的业务异常：携带稳定的错误码、HTTP 状态码和用于本地化文案的参数。"""
from __future__ import annotations

# 错误码 → HTTP 状态码（未列出的默认 400）
STATUS = {
    "unauthorized": 401, "bad_credentials": 401, "session_expired": 401,
    "forbidden": 403, "csrf_failed": 403, "account_disabled": 403, "bad_origin": 403, "bad_host": 403,
    "setup_done": 403, "share_not_found": 404,
    "not_found": 404, "method_not_allowed": 405,
    "conflict": 409, "name_taken": 409, "dataset_in_use": 409, "last_admin": 409, "setup_required": 409,
    "import_busy": 409,
    "length_required": 411, "payload_too_large": 413, "unsupported_media_type": 415,
    "rate_limited": 429, "internal": 500, "query_timeout": 408,
}


class AppError(Exception):
    def __init__(self, code: str, status: int | None = None, **params):
        super().__init__(code)
        self.code = code
        self.status = status or STATUS.get(code, 400)
        self.params = params

    def message(self, lang: str) -> str:
        from .i18n import t
        return t("err." + self.code, lang, **self.params)
