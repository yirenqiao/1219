package pulsewatch.core;

/** 带稳定错误码的业务异常；message 由 i18n 表按语言生成（键为 "error." + code）。 */
public final class ApiError extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public final int status;
    public final String code;
    public final String field;
    public final transient Object[] args;

    public ApiError(int status, String code, String field, Object... args) {
        super(code);
        this.status = status;
        this.code = code;
        this.field = field;
        this.args = args;
    }

    public static ApiError bad(String code, String field, Object... args) { return new ApiError(400, code, field, args); }
    public static ApiError notFound() { return new ApiError(404, "not_found", null); }
    public static ApiError forbidden() { return new ApiError(403, "forbidden", null); }
    public static ApiError unauthorized() { return new ApiError(401, "unauthorized", null); }
    public static ApiError conflict() { return new ApiError(409, "conflict", null); }
}
